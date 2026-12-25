import { BrowserWindow, dialog, ipcMain } from 'electron';
import { CH } from '../shared/channels';
import type {
  AppSettings,
  ClipboardPinResult,
  DelayStatePayload,
  RecordActionPayload,
  RecordBrushPayload,
  RecordClickPayload,
  RecordExportPayload,
  HistoryActionKind,
  HistoryPreviewPayload,
  HotkeyStatusPayload,
  LastSelectionStatePayload,
  SettingsPatch,
  Shape,
} from '../shared/types';
import { getSettings, setSettings } from './settings';
import * as history from './history';
import {
  beginSnip,
  beginSnipWithLastSelection,
  getSnipper,
  hasLastSelection,
  installScrollAction,
  startRecordFlow,
} from './snip';
import {
  onRecordAction,
  onRecordClick,
  onRecordExport,
  onRecordBrush,
  onRecordInk,
  onRecordShapes,
  focusRecordingBar,
  isRecording,
  revealRecordPath,
  takeTimeline,
} from './record-capture';

export interface AppContext {
  /** 应用新的全局快捷键；失败（被占用等）返回 false */
  applyHotkey(acc: string): boolean;
  /** 应用 Liquid Glass 染色强度 */
  applyGlassTransparency(transparency: number): void;
  /** 当前全局快捷键是否真的注册成功（启动 / 修改失败要让用户看得见） */
  getHotkeyStatus(): Promise<HotkeyStatusPayload>;
  /** HUD 页面高度变化：调整主窗口高度并在可见时按托盘重新锚定（隐藏时不重排） */
  resizeHud(win: BrowserWindow, height: number): void;
  /** 延迟 N 毫秒后截图（HUD 下拉与托盘共用同一可取消任务）；当前有活动会话时抛错 */
  snipDelayed(ms: number): void;
  /** 取消等待中的延迟截图（传 expectedId 时校验任务编号） */
  cancelDelayedSnip(expectedId?: number): boolean;
  /** 当前延迟截图倒计时状态（HUD 重新打开时查一次） */
  getDelayedSnipState(): DelayStatePayload | null;
  /** 从剪贴板贴图（托盘与 HUD 共用同一处理函数） */
  pinClipboard(parent: BrowserWindow | null): Promise<ClipboardPinResult>;
}

export function registerIpc(ctx: AppContext): void {
  getSnipper().install(ipcMain);
  installScrollAction(ipcMain);

  // ---------------------------------------------------------- 应用设置
  ipcMain.handle(CH.settingsGet, () => getSettings());
  ipcMain.handle(CH.settingsSet, async (event, patch: SettingsPatch): Promise<AppSettings> => {
    const prev = await getSettings();
    const targetRetention = patch.historyRetention;

    let capturePaused = false;
    if (targetRetention !== undefined && targetRetention !== prev.historyRetention) {
      if (prev.historyRetention === 'persistent' && targetRetention !== 'persistent') {
        // 切出持久化前先确认：清理范围仅限应用历史目录，用户另存文件不受影响
        const count = await history.countEntries();
        const win = BrowserWindow.fromWebContents(event.sender);
        const confirmed = await confirmClearHistory(win, count);
        if (!confirmed) return prev;
      }
      // 清理 / 迁移期间暂停采录，事务完成并更新设置后再恢复
      history.pauseCapture();
      capturePaused = true;
      try {
        await history.commitRetentionSwitch(prev.historyRetention, targetRetention);
      } catch (err) {
        history.resumeCapture();
        capturePaused = false;
        throw new Error(`切换历史保留策略失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    try {
      const next = await setSettings(patch);
      if (patch.hotkey !== undefined && patch.hotkey !== prev.hotkey && !ctx.applyHotkey(next.hotkey)) {
        // 新快捷键注册失败：回滚设置并恢复旧键，渲染进程据此提示
        await setSettings({ hotkey: prev.hotkey });
        ctx.applyHotkey(prev.hotkey);
        throw new Error(`快捷键 ${patch.hotkey} 注册失败，可能已被其他程序占用`);
      }
      if (patch.glassTransparency !== undefined && patch.glassTransparency !== prev.glassTransparency) {
        ctx.applyGlassTransparency(next.glassTransparency);
      }
      return next;
    } finally {
      if (capturePaused) history.resumeCapture();
    }
  });

  // -------------------------------------------------------- 截图历史
  ipcMain.handle(CH.historyBoot, () => history.historySnapshot());
  ipcMain.handle(CH.historyThumb, (_event, id: number) => history.thumb(id));
  ipcMain.handle(CH.historyPreview, (_event, payload: HistoryPreviewPayload) => history.preview(payload));
  ipcMain.handle(CH.historyAction, (_event, payload: { kind: HistoryActionKind; id: number }) =>
    history.runAction(payload),
  );
  ipcMain.handle(CH.historyOpen, () => history.openHistoryWindow());

  // -------------------------------------------------------- 保存目录
  ipcMain.handle(CH.settingsPickDir, async (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    const opts: Electron.OpenDialogOptions = {
      properties: ['openDirectory', 'createDirectory'],
    };
    const { canceled, filePaths } =
      win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
    return canceled ? null : (filePaths[0] ?? null);
  });

  // ---------------------------------------------------------- 截图会话
  ipcMain.handle(CH.appStartSnip, () => {
    // 立即截图与延迟截图互斥：先清掉等待中的倒计时任务
    ctx.cancelDelayedSnip();
    // 录制 / 未导出内容存在时不新开截图会话（会把录制取消掉），只聚焦控制条
    if (isRecording()) {
      focusRecordingBar();
      return;
    }
    return beginSnip();
  });

  // HUD 截图菜单「上次选区」：带内存里的上次选区启动；无有效值（菜单陈旧 / 已清）时
  // 宿主自己回退普通框选（不接受任何渲染端参数）
  ipcMain.handle(CH.appStartSnipLastSelection, () => {
    ctx.cancelDelayedSnip();
    if (isRecording()) {
      focusRecordingBar();
      return;
    }
    return beginSnipWithLastSelection();
  });

  // HUD 打开 / 聚焦时查询「上次选区」是否可用（仅内存，重启清空）
  ipcMain.handle(CH.appLastSelection, (): LastSelectionStatePayload => ({ available: hasLastSelection() }));

  // HUD「录制」：直接进入现有 startRecordFlow（框选后移交录制），录制中只聚焦控制条
  ipcMain.handle(CH.appStartRecord, () => {
    ctx.cancelDelayedSnip();
    if (isRecording()) {
      focusRecordingBar();
      return;
    }
    startRecordFlow();
  });

  // 延迟截图：只接受界面提供的 3 / 5 / 10 秒，避免渲染端传入任意值
  ipcMain.handle(CH.appSnipDelay, (_event, ms: number) => {
    const delay = Number(ms);
    if (delay !== 3000 && delay !== 5000 && delay !== 10000) {
      console.warn(`[app] 忽略不支持的延迟截图时长：${String(ms)}`);
      return;
    }
    ctx.snipDelayed(delay);
  });

  ipcMain.handle(CH.appDelayState, () => ctx.getDelayedSnipState());

  // 取消延迟截图：HUD 带上它看到的 taskId，过期编号（已被新任务替换）不会误杀新任务
  ipcMain.handle(CH.appDelayCancel, (_event, taskId?: number) => {
    const expected = typeof taskId === 'number' && Number.isFinite(taskId) ? taskId : undefined;
    return ctx.cancelDelayedSnip(expected);
  });

  // 从剪贴板贴图：渲染端只发起动作，读剪贴板 / 弹窗 / pinImage 全在主进程
  ipcMain.handle(CH.appPinClipboard, (event) => ctx.pinClipboard(BrowserWindow.fromWebContents(event.sender)));

  ipcMain.handle(CH.appHotkeyStatus, () => ctx.getHotkeyStatus());

  // HUD 高度变化：只接受主窗口自己上报
  ipcMain.handle(CH.hudResize, (event, height: number) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (win) ctx.resizeHud(win, height);
  });

  // -------------------------------------------------------- 录屏 / GIF
  // 控制条与标注层共用同一份 record.html：动作按 webContents.id 校验归属，
  // 非控制条的窗口（覆盖层）发来的动作一律拒绝
  ipcMain.handle(CH.recordAction, (event, payload: RecordActionPayload) => onRecordAction(event.sender.id, payload));
  ipcMain.handle(CH.recordInk, (event, payload: { active: boolean }) => onRecordInk(event.sender.id, payload.active));
  // 控制条改笔刷：主进程只转发给标注层，不做解释
  ipcMain.handle(CH.recordBrushSet, (_event, payload: RecordBrushPayload) => onRecordBrush(payload));
  ipcMain.handle(CH.recordShapes, (event, payload: { shapes: Shape[] }) =>
    onRecordShapes(event.sender.id, payload.shapes),
  );
  ipcMain.handle(CH.recordClick, (event, payload: RecordClickPayload) => onRecordClick(event.sender.id, payload));
  ipcMain.handle(CH.recordTimeline, (event) => takeTimeline(event.sender.id));
  ipcMain.handle(CH.recordExport, (event, payload: RecordExportPayload) => onRecordExport(event.sender.id, payload));
  ipcMain.handle(CH.recordReveal, (event, payload: { path: string }) =>
    revealRecordPath(event.sender.id, payload.path),
  );

  // -------------------------------------------------------- 滚动截长图
}

/** 切出持久化前的确认框：取消时保留原策略（返回 false） */
async function confirmClearHistory(win: BrowserWindow | null, count: number): Promise<boolean> {
  const opts: Electron.MessageBoxOptions = {
    type: 'warning',
    title: '截图历史',
    message: `将清除本机历史中的 ${count} 张图`,
    detail: '清除范围仅限应用历史目录（userData/shot-history），已另存到其他位置的文件不受影响。',
    buttons: ['取消', '清除并切换'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const { response } =
    win && !win.isDestroyed() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
  return response === 1;
}
