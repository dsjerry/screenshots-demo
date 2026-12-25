import { app, clipboard, nativeImage, BrowserWindow } from 'electron';
import path from 'node:path';
import { toBlob } from 'electron-snip/utils';
import { forwardRendererLogs } from './renderer-log';
import { getSettings } from './settings';
import { HistoryStore, PERSIST_MAX_BYTES, PERSIST_MAX_ENTRIES, SESSION_MAX } from './history-core';
import type { HistoryActionResult, HistorySnapshotData, HistoryWriteResult } from './history-core';
import { fitPreviewSize } from '../shared/history-view';
import { CH } from '../shared/channels';
import type {
  HistoryActionKind,
  HistoryChangePayload,
  HistoryEntryInfo,
  HistoryPreviewPayload,
  HistoryPreviewResult,
  HistoryRetention,
  HistorySnapshot,
  HistoryStats,
} from '../shared/types';

/**
 * 截图历史，按保留策略（settings.historyRetention）分三种形态：
 * - off：不记录；
 * - session（默认）：内存环形缓冲 20 张，重启即没，零磁盘痕迹；
 * - persistent：落盘 userData/shot-history/（index.json + images/<id>.png），
 *   上限 200 张 / 500MB，超限淘汰最旧，重启还在。
 *
 * 历史是「便利贴」不是「档案库」：切到 off/session 时**删掉已落盘内容**
 * （用户说不留就不留）；切到 persistent 时把内存条目迁去落盘，不丢。
 * 采录点在导出路径（copyPng / savePng），不主动记录。
 *
 * 存储细节（加载、写队列、编号分配、原子索引、损坏恢复）在 history-core.ts；
 * 本模块负责 Electron 侧适配：初始化 Promise、策略切换编排、变更广播与窗口动作。
 */

let store: HistoryStore | null = null;
let initPromise: Promise<void> | null = null;

/** 策略切换 / 清理期间暂停采录：新的 pushHistory 等切换完成后再按新策略落库 */
let capturePaused = false;
let resumeWaiters: (() => void)[] = [];

function storeDir(): string {
  return path.join(app.getPath('userData'), 'shot-history');
}

function getStore(): HistoryStore {
  if (!store) {
    store = new HistoryStore({
      rootDir: storeDir(),
      onChange: broadcastChange,
    });
  }
  return store;
}

function broadcastChange(payload: HistoryChangePayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(CH.historyChanged, payload);
    } catch {
      // 窗口正在销毁：忽略
    }
  }
}

/**
 * 初始化历史：启动、列表读取与首次写入共用同一个 Promise。
 * 持久化策略下恢复索引（含损坏恢复 / 残留文件识别）；非持久化策略启动即清盘。
 * 加载完成（或已按损坏保护流程处理）后才 resolve，渲染端在等待期间显示骨架屏。
 */
export function initHistory(): Promise<void> {
  if (!initPromise) {
    initPromise = (async () => {
      try {
        const policy = (await getSettings()).historyRetention;
        const core = getStore();
        if (policy === 'persistent') {
          await core.loadPersistent();
        } else {
          await core.initNonPersistent();
        }
      } catch (err) {
        console.error('[history] 初始化失败', err);
      }
    })();
  }
  return initPromise;
}

// -------------------------------------------------------- 采录暂停（策略切换）

export function pauseCapture(): void {
  capturePaused = true;
}

export function resumeCapture(): void {
  capturePaused = false;
  const waiters = resumeWaiters;
  resumeWaiters = [];
  for (const resolve of waiters) resolve();
}

async function waitCaptureResume(): Promise<void> {
  while (capturePaused) {
    await new Promise<void>((resolve) => resumeWaiters.push(resolve));
  }
}

/** 读当前策略；若读取期间正好开始策略切换，等切换完成后再按新策略继续 */
async function resolveCapturePolicy(): Promise<HistoryRetention> {
  for (;;) {
    await waitCaptureResume();
    const policy = (await getSettings()).historyRetention;
    if (!capturePaused) return policy;
  }
}

// -------------------------------------------------------- 写入 / 策略切换

/**
 * 新增一条历史。失败返回 { ok:false, error }，调用方（export.ts）据此提示
 * 「图片已复制，历史保存失败」，不再吞掉结果。
 */
export async function pushHistory(png: Uint8Array, sourceApp?: string): Promise<HistoryWriteResult> {
  await initHistory();
  try {
    const policy = await resolveCapturePolicy();
    if (policy === 'off') return { ok: true, skipped: true };
    if (png.byteLength === 0) return { ok: false, error: '图片数据为空' };
    const buf = Buffer.from(png);
    const img = nativeImage.createFromBuffer(buf);
    if (img.isEmpty()) return { ok: false, error: '图片数据无法解析' };
    const { width, height } = img.getSize();
    return await getStore().add(
      { png: buf, width, height, time: Date.now(), app: sourceApp },
      policy === 'persistent' ? 'persistent' : 'session',
    );
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/** 当前本机历史里的图片数量（切出持久化前的确认文案用） */
export async function countEntries(): Promise<number> {
  await initHistory();
  return getStore().count();
}

/**
 * 策略切换的历史侧事务：在设置落地前执行（调用方负责 pauseCapture/resumeCapture
 * 与错误提示）。切到 persistent 迁移会话条目；切到 off/session 清理目录并清空内存。
 * 失败时抛出，历史侧保持原状（允许重试）。
 */
export async function commitRetentionSwitch(prev: HistoryRetention, next: HistoryRetention): Promise<void> {
  await initHistory();
  if (prev === next) return;
  const core = getStore();
  if (next === 'persistent') {
    const result = await core.migrateToPersistent();
    if (!result.ok) throw new Error(result.error ?? '迁移历史到本地失败');
    return;
  }
  const result = await core.clearForPolicy();
  if (!result.ok) throw new Error(result.error ?? '清除本机历史失败');
}

// -------------------------------------------------------- 读取

export async function historySnapshot(): Promise<HistorySnapshot> {
  await initHistory();
  const data = await getStore().snapshot();
  const policy = (await getSettings()).historyRetention;
  const snapshot: HistorySnapshot = {
    version: data.version,
    entries: data.entries,
    stats: toStats(policy, data),
  };
  if (data.notice !== undefined) snapshot.notice = data.notice;
  return snapshot;
}

/** 按当前保留策略 + 已存储量拼出统计（上限常量与存储核心同源） */
function toStats(policy: HistoryRetention, data: HistorySnapshotData): HistoryStats {
  const count = data.entries.length;
  if (policy === 'off') {
    return { retention: 'off', count, maxEntries: 0, usedBytes: data.totalBytes, maxBytes: 0 };
  }
  if (policy === 'session') {
    return { retention: 'session', count, maxEntries: SESSION_MAX, usedBytes: data.totalBytes, maxBytes: 0 };
  }
  return {
    retention: 'persistent',
    count,
    maxEntries: PERSIST_MAX_ENTRIES,
    usedBytes: data.totalBytes,
    maxBytes: PERSIST_MAX_BYTES,
  };
}

/** 列表（兼容旧调用）：返回快照里的条目数组 */
export async function listEntries(): Promise<HistoryEntryInfo[]> {
  return (await historySnapshot()).entries;
}

export async function thumb(id: number): Promise<string> {
  await initHistory();
  const found = await getStore().getEntry(id);
  if (!found || found.png.byteLength === 0) return '';
  const img = nativeImage.createFromBuffer(found.png);
  if (img.isEmpty()) return '';
  return img.resize({ width: Math.min(360, found.entry.width) }).toDataURL();
}

/**
 * 按预览区尺寸取适配图（dataURL）。
 * 长图按宽度适配、不压高度，交给渲染端在预览区里滚动看完整内容；
 * 普通图等比缩进预览区。失败时给出可区分原因（历史已删 / 图片文件已失效）。
 */
export async function preview(payload: HistoryPreviewPayload): Promise<HistoryPreviewResult> {
  await initHistory();
  const found = await getStore().getEntry(payload.id);
  if (!found) return { ok: false, width: 0, height: 0, error: '历史记录已不存在' };
  const { entry, png } = found;
  if (!png || png.byteLength === 0) {
    return { ok: false, width: entry.width, height: entry.height, error: '图片文件已失效' };
  }
  const img = nativeImage.createFromBuffer(png);
  if (img.isEmpty()) {
    return { ok: false, width: entry.width, height: entry.height, error: '图片文件已失效' };
  }
  const target = fitPreviewSize(entry.width, entry.height, payload.maxWidth, payload.maxHeight);
  const out =
    target.width === entry.width && target.height === entry.height
      ? img
      : img.resize({ width: target.width, height: target.height, quality: 'good' });
  return { ok: true, url: out.toDataURL(), width: entry.width, height: entry.height };
}

let historyWindow: BrowserWindow | null = null;

export function isHistoryWindowVisible(): boolean {
  return !!historyWindow && !historyWindow.isDestroyed() && historyWindow.isVisible();
}

/** 打开（或聚焦）截图历史窗口。 */
export function openHistoryWindow(): void {
  if (historyWindow && !historyWindow.isDestroyed()) {
    historyWindow.focus();
    return;
  }
  historyWindow = new BrowserWindow({
    width: 780,
    height: 560,
    minWidth: 460,
    minHeight: 360,
    title: '截图历史',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });
  forwardRendererLogs(historyWindow, 'history');
  historyWindow.on('closed', () => {
    historyWindow = null;
  });
  void loadHistoryWindow(historyWindow);
}

async function loadHistoryWindow(win: BrowserWindow): Promise<void> {
  if (HISTORY_VITE_DEV_SERVER_URL) {
    await win.loadURL(`${HISTORY_VITE_DEV_SERVER_URL}/history.html`);
  } else {
    await win.loadFile(path.join(__dirname, `../renderer/${HISTORY_VITE_NAME}/history.html`));
  }
}

export async function runAction(payload: { kind: HistoryActionKind; id: number }): Promise<HistoryActionResult> {
  await initHistory();
  try {
    if (payload.kind === 'delete') {
      return await getStore().remove(payload.id);
    }
    const found = await getStore().getEntry(payload.id);
    if (!found) return { ok: false, error: '历史记录已不存在' };
    const { entry, png } = found;
    if (png.byteLength === 0) return { ok: false, error: '图片文件已失效' };
    switch (payload.kind) {
      case 'copy':
        clipboard.write([
          new ClipboardItem({
            'image/png': toBlob(png, 'image/png'),
          }) as unknown as Electron.ClipboardItem,
        ]);
        return { ok: true };
      case 'save': {
        // 惰性 import：export / snip 也引用本模块（pushHistory），避免环
        const { savePng, defaultSnipName } = await import('./export');
        const settings = await getSettings();
        // 历史另存：沿用当前默认保存格式，且不重复入库（原条目保留）
        const target = await savePng(null, new Uint8Array(png), defaultSnipName(settings.saveFormat), entry.app, {
          fromHistory: true,
        });
        if (!target) return { ok: true, canceled: true };
        return { ok: true, path: target };
      }
      case 'pin': {
        const { getSnipper } = await import('./snip');
        await getSnipper().pinImage(new Uint8Array(png));
        return { ok: true };
      }
      case 'edit': {
        // 继续标注：复用长图的独立图片贴图 + 编辑模式（原标注已烘进像素，只能追加新图形）。
        // 直接在主进程取完整 PNG，不经渲染端中转；取消编辑不影响原图与记录数，
        // 再导出时按当前保留策略新增一条（原图仍可找回）。
        const { getSnipper } = await import('./snip');
        await getSnipper().pinImage(new Uint8Array(png), { editMode: true });
        return { ok: true };
      }
    }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}
