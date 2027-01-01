import type { IpcMain } from 'electron';
import path from 'node:path';
import type { SnipAction, SnipActionContext, SnipExportEvent, SnipStartOptions, Snipper } from 'electron-snip';
import { installScroll, startScrollCapture, stopScrollCapture } from 'electron-snip/scroll';
import type { ScrollFinish } from 'electron-snip/scroll';
import { recognizeImagePng } from 'electron-snip/ocr';
import scanTextSvg from 'lucide-static/icons/scan-text.svg?raw';
import galleryVerticalSvg from 'lucide-static/icons/gallery-vertical.svg?raw';
import { copyPng, savePng, defaultSnipName } from './export';
import { getSettings } from './settings';
import { cancelRecording, isRecording, startRecording } from './record-capture';
import { cancelDelayedSnip } from './delayed-snip';
import { isScrollRegionTooSmall, MIN_SCROLL_REGION_DIP } from '../shared/selection';
import { clearLastSelection, getLastSelection, hasLastSelection, rememberLastSelection } from './last-selection';

export { hasLastSelection };

/**
 * 截图模块的应用侧适配：初始化 electron-snip，并把长图 / 录屏 / OCR 注册为它的动作。
 * 长图与 OCR 的实现来自 electron-snip 子路径；录屏仍在应用内（带标注与点击涟漪，包里尚未提供）。
 * 复制 / 保存 / 历史写入 / 贴图这类应用策略留在这里。
 */

export interface SnipHostHooks {
  isMainWindow(win: Electron.BrowserWindow): boolean;
  broadcastAppState(snipping: boolean): void;
  /** 广播「上次选区」可用状态（HUD 截图菜单项显隐用） */
  broadcastLastSelection(available: boolean): void;
  focusMainWindow(): void;
}

let snipper: Snipper | null = null;
let hostHooks: SnipHostHooks | null = null;
/** 长图开始时的来源应用，导出长图时沿用（会话结束后就拿不到了） */
let scrollSourceApp: string | undefined;
/** 当前是否有活动中的截图会话（含录制移交前的 pick 阶段） */
let snipActive = false;

/** 截图会话（含框选移交录制）是否正在进行：剪贴板贴图 / 延迟截图到期都要看它 */
export function isSnipActive(): boolean {
  return snipActive;
}

/** 必须在 app ready 之后、注册 IPC 之前调用。 */
export async function initSnip(hooks: SnipHostHooks): Promise<Snipper> {
  hostHooks = hooks;
  const pkg = await import('electron-snip');
  snipper = pkg.createSnipper({
    preloadPath: require.resolve('electron-snip/preload'),
    rendererDir: path.dirname(require.resolve('electron-snip/renderer/overlay.html')),
    actions: hostActions(),
    onExport: exportSnip,
    // 复制 / 保存 / 钉住成功后记下选区与显示器布局（「上次选区」）；只存主进程内存
    onSuccess: (event) => {
      const hadSelection = hasLastSelection();
      if (!rememberLastSelection(event.selection, event.layout)) {
        console.warn(`[snip] 忽略无效的上次选区（${event.action}）`);
        return;
      }
      // HUD 菜单项只看「有没有」：从无到有才需要广播
      if (!hadSelection) hooks.broadcastLastSelection(true);
    },
    // 选区变化：使在途 OCR 结果失效（不能把旧结果贴给新选区）
    onSelectionChange: () => {
      invalidateOcr();
    },
    onCancel: () => {
      // 收场时停掉应用侧的附属进程：录制控制条、长图滚动
      if (isRecording()) cancelRecording();
      stopScrollCapture();
      // 会话结束：使仍在途的 OCR 结果失效（不能把旧结果贴到下一次会话的新选区）
      invalidateOcr();
    },
    keepHiddenAfterPin: (win) => hooks.isMainWindow(win),
    onStateChange: (snipping) => {
      snipActive = snipping;
      hooks.broadcastAppState(snipping);
    },
    focusHost: () => hooks.focusMainWindow(),
  });
  return snipper;
}

export function getSnipper(): Snipper {
  if (!snipper) throw new Error('截图模块尚未初始化');
  return snipper;
}

/** 注册长图控制条的 IPC 通道（由 electron-snip/scroll 处理，导出结果回到这里决定去向）。 */
export function installScrollAction(ipcMain: IpcMain): () => void {
  return installScroll(ipcMain, scrollHooks);
}

/** 启动时引导屏幕录制权限（包的同名检查，经动态导入避免 CJS 打包时静态引用 ESM）。 */
export async function ensureScreenAccess(): Promise<boolean> {
  const { ensureScreenCaptureAccess } = await import('electron-snip');
  return ensureScreenCaptureAccess();
}

function startSnipSession(options?: SnipStartOptions): Promise<void> {
  // 新截图开始：等待中的延迟任务作废（延迟到期自己走这里时已清过，无副作用）
  cancelDelayedSnip();
  invalidateOcr();
  return getSnipper().start(options);
}

export function beginSnip(): Promise<void> {
  return startSnipSession();
}

/**
 * 带「上次选区」开始截图（HUD 截图菜单项）：预选上次成功导出时的 DIP 范围。
 * 显示器布局变化 / 区域无效时包侧自动回退普通框选并在遮罩提示，宿主清掉内存值；
 * 内存里没有可用值（菜单陈旧）时直接按普通截图启动。
 */
export function beginSnipWithLastSelection(): Promise<void> {
  const initialSelection = getLastSelection();
  if (!initialSelection) return startSnipSession();
  return startSnipSession({
    initialSelection,
    onInitialSelectionIgnored: (reason) => {
      const hadSelection = hasLastSelection();
      clearLastSelection();
      if (hadSelection) hostHooks?.broadcastLastSelection(false);
      console.warn(`[snip] 上次选区已失效（${reason}），已回退普通框选`);
    },
  });
}

export function cancelSnip(reason?: string): void {
  getSnipper().cancel(reason);
}

/** 复制 / 保存：包已先收场，这里只负责进剪贴板或落盘（并写历史）。 */
async function exportSnip(e: SnipExportEvent): Promise<boolean | void> {
  if (e.kind === 'copy') {
    await copyPng(e.png, e.sourceApp);
    return;
  }
  const settings = await getSettings();
  const saved = await savePng(null, e.png, defaultSnipName(settings.saveFormat), e.sourceApp);
  return saved !== null;
}

// ---------------------------------------------------------------- 长图

function scrollConfig(): { preloadPath: string; rendererDir: string } {
  return {
    preloadPath: require.resolve('electron-snip/preload'),
    rendererDir: path.dirname(require.resolve('electron-snip/renderer/scroll.html')),
  };
}

/**
 * 长图结束的去向。包已先收起长图窗口；这里先结束截图会话（恢复被隐藏的窗口），
 * 再决定进剪贴板、存盘，或送进贴图编辑。
 */
const scrollHooks = {
  async onFinish({ kind, png }: ScrollFinish): Promise<void> {
    if (kind === 'edit') {
      getSnipper().cancel('scroll-edit');
      void getSnipper().pinImage(png, { editMode: true });
      return;
    }
    const sourceApp = scrollSourceApp;
    getSnipper().cancel(kind === 'copy' ? 'scroll-copy' : 'scroll-save');
    try {
      if (kind === 'copy') {
        await copyPng(png, sourceApp);
        console.log(`[scroll] 长图已复制 ${png.byteLength} 字节`);
      } else {
        const settings = await getSettings();
        await savePng(null, png, defaultSnipName(settings.saveFormat), sourceApp);
      }
    } catch (err) {
      console.error('[scroll] 导出失败', err);
    }
  },
  onCancel(reason: string): void {
    getSnipper().cancel(reason);
  },
};

/** 长图最小边长：小于它滚不出重叠区域，直接不启动。 */
function runScroll(ctx: SnipActionContext): void {
  // 跨屏选区：先提示回到单屏，保留手柄与已画标注
  if (!ctx.isSingleDisplay()) {
    ctx.showResult({ state: 'error', error: '请把选区移到同一块屏幕' });
    return;
  }
  const pick = ctx.pickSingleDisplay();
  if (!pick) {
    ctx.showResult({ state: 'error', error: '选区不在任何屏幕上，请重新框选' });
    return;
  }
  if (isScrollRegionTooSmall(pick.region, MIN_SCROLL_REGION_DIP)) {
    ctx.showResult({ state: 'error', error: '请将选区扩大到至少 64 × 64' });
    return;
  }
  scrollSourceApp = ctx.sourceApp;
  // 遮罩**先不收**：长图的轮廓窗（选区框）显示出来之后再收 —— 两者边框样式
  // 一致，无缝接力；先收遮罩的话中间会有几十毫秒空档，看起来就是“选区跳了一下”。
  if (!startScrollCapture(pick.shot, pick.region, { ...scrollConfig(), onOutlineReady: () => ctx.hideOverlays() })) {
    ctx.showResult({ state: 'error', error: '长图启动失败，请等当前长图结束后重试' });
  }
}

// ---------------------------------------------------------------- OCR

let ocrSeq = 0;

/** 使仍在途的 OCR 结果失效（选区/会话改变时不能把旧结果贴给新选区） */
function invalidateOcr(): void {
  ocrSeq += 1;
}

/**
 * OCR：识别选区合成后的未加标注像素，遮罩不收起。结果经通用面板显示。
 *
 * 单屏限制用 `ctx.isSingleDisplay()`（跨屏提示回到同一块屏幕，保留遮罩与标注）；
 * 识别像素取自 `ctx.composeSelection()`（完整选区、未加标注，缺屏时提示重新框选），
 * 不再由宿主 `cropShot` 裁单屏。
 * 不用「忙」标志：识别可能卡住，裸布尔会跨会话残留。改用序号，只认最新一次的结果。
 *
 * 旧结果失效依赖 `ocrSeq`：新的识别请求、选区变化（onSelectionChange）、
 * 会话结束（onCancel）都会递增它。
 */
async function runOcr(ctx: SnipActionContext): Promise<void> {
  const seq = ++ocrSeq;
  if (!ctx.isSingleDisplay()) {
    ctx.showResult({ state: 'error', error: '请把选区移到同一块屏幕' });
    return;
  }
  ctx.showResult({ state: 'loading' });
  try {
    // 完整选区、未加标注的 PNG（包侧合成，不再由宿主 cropShot 裁单屏）
    const comp = await ctx.composeSelection();
    if (seq !== ocrSeq) return;
    if (comp.missingDisplayIds.length > 0) {
      ctx.showResult({ state: 'error', error: '有屏幕未能抓取，请重新框选' });
      return;
    }
    const text = await recognizeImagePng(comp.png);
    if (seq !== ocrSeq) return;
    if (!text.trim()) {
      ctx.showResult({ state: 'error', error: '未识别到文字，试试放大选区' });
      return;
    }
    ctx.showResult({ state: 'ok', text });
  } catch (err) {
    console.error('[ocr] 识别失败', err);
    if (seq !== ocrSeq) return;
    const message = err instanceof Error ? err.message : String(err);
    ctx.showResult({ state: 'error', error: `识别失败：${message}。可再次点击「提取文字」重试` });
  }
}

// ---------------------------------------------------------------- 录屏（应用内实现）

// ---------------------------------------------------------------- 录制（框选后移交）

/**
 * 录制入口：框选后不进工具条，确认选区直接开始录制（托盘「录制」触发）。
 * 录制结束（取消或控制条被关）时释放移交的会话，恢复被隐藏的窗口。
 */
export function startRecordFlow(): void {
  if (isRecording()) {
    console.warn('[record] 已在录制中，忽略新的录制请求');
    return;
  }
  // 开始录制与延迟截图互斥：清除等待中的任务，避免倒计时到点又弹遮罩
  cancelDelayedSnip();
  getSnipper().pick({
    // 录制只支持单屏：跨屏时包侧在确认前高亮实际可录范围并拦下确认，
    // onPick 拿到的始终是单屏内的区域，直接移交录制
    singleDisplay: true,
    // 遮罩确认条的主按钮文案：pick 模式没有工具条，需给用户一个可点的「开始录制」
    confirmLabel: '开始录制',
    onPick({ shot, region, sourceApp }) {
      const ok = startRecording({
        shot,
        region,
        format: 'gif',
        sourceApp,
        onEnd: () => getSnipper().release(),
      });
      if (!ok) {
        console.warn('[record] 启动失败，结束移交');
        getSnipper().release();
      }
    },
  });
}

// ---------------------------------------------------------------- 动作注册

function hostActions(): SnipAction[] {
  return [
    { id: 'ocr', label: '提取文字', icon: scanTextSvg, run: runOcr },
    { id: 'scroll', label: '长图', icon: galleryVerticalSvg, run: runScroll },
  ];
}
