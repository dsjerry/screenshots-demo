import { app, BrowserWindow, globalShortcut, nativeImage, nativeTheme, screen, shell } from 'electron';
import path from 'node:path';
import started from 'electron-squirrel-startup';
import { CH } from './shared/channels';
import { registerIpc } from './main-process/ipc';
import { forwardRendererLogs } from './main-process/renderer-log';
import {
  beginSnip,
  cancelSnip,
  ensureScreenAccess,
  getSnipper,
  initSnip,
  isSnipActive,
  startRecordFlow,
} from './main-process/snip';
import { cancelRecording, focusRecordingBar, isRecording } from './main-process/record-capture';
import { createTray, destroyTray, getTrayBounds } from './main-process/tray';
import { hideHudCatchers, setHudDismissCallback, showHudCatchers } from './main-process/hud-catcher';
import { getSettings } from './main-process/settings';
import { initHistory, isHistoryWindowVisible, openHistoryWindow } from './main-process/history';
import { notifyAppNotice, setNoticeHooks } from './main-process/notice';
import { pinClipboardImage } from './main-process/clipboard-pin';
import {
  cancelDelayedSnip,
  disposeDelayedSnip,
  getDelayedSnipState,
  initDelayedSnip,
  scheduleDelayedSnip,
} from './main-process/delayed-snip';
import type { ClipboardPinResult, DelayStatePayload, LastSelectionStatePayload } from './shared/types';

// macOS：纯菜单栏应用（Shottr 形态）—— 无 Dock 图标、不占 Cmd+Tab。
// 必须在 ready 之前声明 accessory：ready（didFinishLaunching）之后再调
// dock.hide()，激活策略改了但 Dock 图标可能赖着不走。
if (process.platform === 'darwin' && app.dock) {
  app.dock.hide();
}

// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (started) {
  app.quit();
}

let mainWindow: BrowserWindow | null = null;
let isQuitting = false;
let devtoolsOpened = false;
let mainWindowReady = false;
let pendingMainWindowShow = false;
/** 面板刚因失焦自动收起的时刻：托盘点击会先夺走焦点，用它区分「再点一下 = 收起」 */
let lastBlurHideAt = 0;
/** 剪贴板贴图的超大图片对话框打开期间：HUD 失焦不自动收起，否则模态框会跟着父窗一起消失 */
let hudModalActive = false;

/** HUD 首屏高度（DIP）：实际高度由渲染端按当前页内容上报（见 resizeHud） */
const HUD_WIDTH = 400;
const HUD_MIN_HEIGHT = 240;
let hudHeight = 336;

const isDev = !!MAIN_WINDOW_VITE_DEV_SERVER_URL;

type NativeLiquidGlass = {
  addView: (handle: Buffer, options?: { cornerRadius?: number; tintColor?: string; opaque?: boolean }) => number;
};

function applyMacLiquidGlass(win: BrowserWindow, transparency: number): void {
  try {
    // 这是原生 NSGlassEffectView 扩展，不要与 BrowserWindow vibrancy 同时启用。
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const liquidGlass = require('electron-liquid-glass') as NativeLiquidGlass;
    // 烟熏玻璃：染色用深色，透明度越高 alpha 越小（100 = 几乎全透）。
    // 系统玻璃的模糊由 NSGlassEffectView 固定，能调的只有 tint 的色与浓度。
    const smoke = (100 - Math.max(0, Math.min(100, transparency))) / 100;
    const alpha = Math.round(smoke * 0x70)
      .toString(16)
      .padStart(2, '0');
    const glassId = liquidGlass.addView(win.getNativeWindowHandle(), {
      cornerRadius: 16,
      tintColor: `#0a1220${alpha}`,
    });
    if (glassId >= 0) {
      console.info(`[app] macOS Liquid Glass 已启用（view=${glassId}）`);
      return;
    }
  } catch (error) {
    console.warn('[app] 原生 Liquid Glass 加载失败，回退到系统 HUD 模糊', error);
  }

  // 老系统或原生二进制不可用时保留原有模糊效果，不让面板变成透明空窗。
  win.setVibrancy('hud');
}

function createMainWindow(): void {
  const isMac = process.platform === 'darwin';
  // macOS 的玻璃由原生扩展绘制；Windows 继续用 DWM Acrylic。
  const glass = isMac
    ? {
        transparent: true,
        backgroundColor: '#00000000',
      }
    : process.platform === 'win32'
      ? {
          transparent: true,
          backgroundMaterial: 'acrylic' as const,
          backgroundColor: '#00000000',
        }
      : { backgroundColor: '#16181d' };

  mainWindow = new BrowserWindow({
    width: HUD_WIDTH,
    height: hudHeight,
    show: false,
    title: '截图工具',
    resizable: false,
    // HUD 形态：无框、不进任务栏，贴托盘弹出、失焦自动收起（见 blur 处理）
    frame: false,
    skipTaskbar: true,
    ...glass,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindowReady = false;
  pendingMainWindowShow = false;
  mainWindow.webContents.once('did-finish-load', async () => {
    const win = mainWindow;
    if (!win || win.isDestroyed()) return;
    try {
      const settings = await getSettings();
      if (isMac) applyMacLiquidGlass(win, settings.glassTransparency);
    } catch (error) {
      console.warn('[app] 读取设置失败，使用默认 HUD 模糊', error);
      if (isMac) win.setVibrancy('hud');
    }
    if (mainWindow !== win || win.isDestroyed()) return;
    mainWindowReady = true;
    if (pendingMainWindowShow) {
      pendingMainWindowShow = false;
      presentMainWindow();
    }
  });

  if (isDev) {
    mainWindow.loadURL(MAIN_WINDOW_VITE_DEV_SERVER_URL);
  } else {
    mainWindow.loadFile(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`));
  }
  forwardRendererLogs(mainWindow, 'main-window');
  // HUD 面板永不进截图（自家与第三方都算）：hide 与抓屏在窗口服务器上是
  // 异步合成的，macOS 27 移除窗口还有淡出动画 —— 只靠隐藏会抓到半透明残影
  mainWindow.setContentProtection(true);

  // 托盘应用：启动保持静默，不自动弹主窗口 —— 托盘左键 / 右键菜单才显示
  // （dev 的 DevTools 也推迟到首次显示时再开，见 showMainWindow）

  // 托盘应用：关掉主窗口只是隐藏，进程继续留在托盘里
  mainWindow.on('close', (event) => {
    if (isQuitting) return;
    event.preventDefault();
    mainWindow?.hide();
  });

  // HUD 交互：点击面板外（焦点离开）自动收起。dev 下 DevTools 聚焦不算失焦；
  // 托盘点击夺走焦点导致的收起由 toggleMainWindow 的 lastBlurHideAt 抑制
  mainWindow.on('blur', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (hudModalActive) return;
    if (isDev && mainWindow.webContents.isDevToolsFocused()) return;
    if (!mainWindow.isVisible()) return;
    lastBlurHideAt = Date.now();
    hideMainWindow();
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

/** 面板贴托盘弹出：水平对准托盘图标并夹进工作区；托盘在顶部就挂其下，否则贴工作区底部。 */
function positionNearTray(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const trayBounds = getTrayBounds();
  if (!trayBounds || trayBounds.width === 0) return;
  const { width, height } = mainWindow.getBounds();
  const display = trayDisplay(trayBounds) ?? screen.getPrimaryDisplay();
  const wa = display.workArea;
  let x = Math.round(trayBounds.x + trayBounds.width / 2 - width / 2);
  x = Math.max(wa.x, Math.min(x, wa.x + wa.width - width));
  // mac 菜单栏 / 顶部任务栏的图标整体在 workArea 上方；Windows 任务栏默认在底部
  const trayAtTop = trayBounds.y + trayBounds.height <= wa.y + 2;
  const y = trayAtTop ? wa.y : wa.y + wa.height - height;
  mainWindow.setPosition(x, Math.max(wa.y, y), false);
}

/** 托盘图标所在的显示器（拿不到托盘位置时返回 null） */
function trayDisplay(trayBounds: Electron.Rectangle | null): Electron.Display | null {
  if (!trayBounds || trayBounds.width === 0) return null;
  return screen.getDisplayNearestPoint({
    x: trayBounds.x + Math.round(trayBounds.width / 2),
    y: trayBounds.y + Math.round(trayBounds.height / 2),
  });
}

/**
 * HUD 高度变化（首页 / 设置页切换或内容增删）：只改窗口高度与锚点。
 * 隐藏时不重新定位 —— 否则下次弹出前的预排会因托盘位置变化而「弹跳」；
 * 真正显示时 presentMainWindow 会再按托盘位置锚一次。
 */
function resizeHud(win: BrowserWindow, rawHeight: number): void {
  if (win !== mainWindow || !Number.isFinite(rawHeight)) return;
  const trayBounds = getTrayBounds();
  const wa = (trayDisplay(trayBounds) ?? screen.getPrimaryDisplay()).workArea;
  // 最多占满可用工作区（上下各留 8px 余量），超出部分由页面内部滚动
  const maxHeight = Math.max(HUD_MIN_HEIGHT, wa.height - 16);
  const height = Math.min(Math.max(HUD_MIN_HEIGHT, Math.round(rawHeight)), maxHeight);
  hudHeight = height;
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const bounds = mainWindow.getBounds();
  if (bounds.height !== height) mainWindow.setBounds({ ...bounds, height }, false);
  if (mainWindow.isVisible()) positionNearTray();
}

function showMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) createMainWindow();
  if (!mainWindowReady) {
    pendingMainWindowShow = true;
    return;
  }
  presentMainWindow();
}

function presentMainWindow(): void {
  positionNearTray();
  if (process.platform === 'darwin' && mainWindow && !mainWindow.isDestroyed()) {
    // 必须在 show() **之前**设置：先上屏再改 collection behavior，面板拿不到
    // key window，点击面板外就不会触发 blur 收起（探针 A/B 变体实测）
    mainWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  }
  mainWindow?.show();
  mainWindow?.focus();
  // accessory 应用不会被自动激活：托盘点击场景下 show+focus 常拿不到 key，
  // 点面板外就永远不触发 blur 收起 —— 显式抢激活（Spotlight 同款做法）
  if (process.platform === 'darwin') {
    app.focus({ steal: true });
  }
  showHudCatchers();
  // dev：DevTools 跟随主窗口首次显示再打开，启动阶段保持零窗口
  if (isDev && !devtoolsOpened && mainWindow && !mainWindow.isDestroyed()) {
    devtoolsOpened = true;
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

function hideMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  // 不能调 setVisibleOnWorkspaces(false)：accessory 应用上这次调用会把应用
  // 重新激活，Dock 图标跟着复活 —— 隐藏窗口带着 CanJoinAllSpaces 无副作用
  mainWindow.hide();
  hideHudCatchers();
}

/** 托盘左键：面板可见则收起；刚被本次点击的失焦收起过就保持收起（否则永远关不上）。 */
function toggleMainWindow(): void {
  if (mainWindow?.isVisible()) {
    hideMainWindow();
  } else if (Date.now() - lastBlurHideAt > 250) {
    showMainWindow();
  }
}

const GITHUB_URL = 'https://github.com/dsjerry/screenshots-demo';

let aboutWin: BrowserWindow | null = null;

/** 关于页 logo 的兜底：代码绘制的取景框 SVG（应用图标缺失 / 损坏时用 ——
 *  空 logo 等于没有门面，与托盘 buildTrayImage 的兜底哲学一致）。 */
const FALLBACK_LOGO_SVG =
  '<svg width="40" height="40" viewBox="0 0 16 16"><rect width="16" height="16" rx="4" fill="#2f6fed"/><path d="M3 5.5V3h2.5 M10.5 3H13v2.5 M13 10.5V13h-2.5 M5.5 13H3v-2.5" stroke="#fff" stroke-width="1.6" fill="none" stroke-linecap="round"/><circle cx="8" cy="8" r="1.4" fill="#fff"/></svg>';

/**
 * 关于页的真实应用图标：与托盘（`tray.ts`）同一套路径规则 —— extraResource
 * 随包直达，dev 走仓库路径。data URL 页面引用不了外部文件，只能把 PNG
 * base64 内嵌；原图约 1MB，用 nativeImage 缩到 128px（40px @3x 足够清晰）
 * 再编码，内嵌体积从 1.4MB 降到几十 KB。
 */
function aboutLogoHtml(): string {
  const p = app.isPackaged
    ? path.join(process.resourcesPath, 'app.png')
    : path.join(app.getAppPath(), 'resources', 'icons', 'app.png');
  const source = nativeImage.createFromPath(p);
  if (source.isEmpty()) return FALLBACK_LOGO_SVG;
  const png = source.resize({ width: 128 }).toPNG();
  return `<img width="40" height="40" src="data:image/png;base64,${png.toString('base64')}" alt="">`;
}

/** 关于页（data URL 静态页）：与 HUD 同一套玻璃视觉，链接行转系统浏览器打开。 */
function aboutHtml(): string {
  const logo = aboutLogoHtml();
  return `<!doctype html><html><head><meta charset="utf-8"><style>
* { box-sizing: border-box; }
body { margin:0; height:100vh; display:flex; flex-direction:column; align-items:center;
  background:rgba(22,24,29,0.5); color:#e8eaed; user-select:none; position:relative;
  font-family:-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei',sans-serif;
  -webkit-font-smoothing:antialiased; }
.close { position:absolute; top:10px; right:10px; width:22px; height:22px; line-height:20px;
  text-align:center; border-radius:6px; color:#a2a7ae; cursor:pointer; font-size:13px;
  border:1px solid transparent; background:transparent; }
.close:hover { background:rgba(255,255,255,0.08); color:#e8eaed; }
.logo { margin-top:24px; }
.name { margin-top:10px; font-size:15px; font-weight:600; }
.ver { font-size:11px; color:#a2a7ae; background:rgba(255,255,255,0.08);
  border-radius:999px; padding:1px 8px; margin-left:6px; }
.desc { margin-top:8px; font-size:12px; line-height:1.7; color:#a2a7ae; text-align:center; }
.rows { margin-top:14px; width:calc(100% - 48px); }
.rows a { display:flex; justify-content:space-between; align-items:center;
  padding:9px 12px; border-radius:8px; text-decoration:none; font-size:12px;
  color:#d5d8dd; background:rgba(255,255,255,0.06);
  border:1px solid rgba(255,255,255,0.1); margin-bottom:8px; }
.rows a:hover { background:rgba(255,255,255,0.1); color:#fff; }
.rows .arr { color:#6d727b; }
.foot { margin-top:auto; padding-bottom:12px; font-size:11px; color:#6d727b; }
</style></head><body>
<button class="close" title="关闭 (Esc)" onclick="window.close()">✕</button>
<div class="logo">${logo}</div>
<div class="name">截图工具<span class="ver">v${app.getVersion()}</span></div>
<div class="desc">Electron 跨屏截图工具<br>框选标注 · 贴图 · 滚动长图 · OCR</div>
<div class="rows">
  <a href="${GITHUB_URL}"><span>GitHub 项目地址</span><span class="arr">↗</span></a>
  <a href="${GITHUB_URL}/blob/master/LICENSE"><span>MIT 开源协议</span><span class="arr">↗</span></a>
</div>
<div class="foot">基于 Electron 构建 · MIT License</div>
<script>document.addEventListener('keydown',function(e){if(e.key==='Escape')window.close()});</script>
</body></html>`;
}

/** 关于窗口：自绘小面板（液态玻璃），GitHub / 协议行可直接点击打开浏览器。 */
function showAbout(): void {
  if (aboutWin && !aboutWin.isDestroyed()) {
    aboutWin.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 300,
    height: 330,
    show: false,
    frame: false,
    resizable: false,
    skipTaskbar: true,
    // linux 无玻璃材质，退化为不透明深色
    transparent: process.platform !== 'linux',
    backgroundColor: process.platform === 'linux' ? '#1d2026' : '#00000000',
    webPreferences: { contextIsolation: true }, // 纯静态页，无 preload
  });
  aboutWin = win;
  win.once('ready-to-show', () => win.show());
  win.on('closed', () => {
    if (aboutWin === win) aboutWin = null;
  });
  // 页内链接不放行导航：一律转交系统浏览器
  win.webContents.on('will-navigate', (event, url) => {
    event.preventDefault();
    if (url.startsWith('https://')) void shell.openExternal(url);
  });
  win.webContents.setWindowOpenHandler(({ url }) => {
    void shell.openExternal(url);
    return { action: 'deny' };
  });
  void win.loadURL(`data:text/html,${encodeURIComponent(aboutHtml())}`);
  if (process.platform === 'darwin') {
    win.webContents.once('did-finish-load', async () => {
      if (win.isDestroyed()) return;
      applyMacLiquidGlass(win, (await getSettings()).glassTransparency);
    });
  } else if (process.platform === 'win32') {
    win.setBackgroundMaterial('acrylic');
  }
}

// 单实例锁：双开会出现两个托盘图标、两份全局快捷键。拿不到锁说明已有
// 实例在跑 —— 那边会收到 second-instance 并弹出主窗口，这边直接退出。
// 注意 dev（npm start）与打包产物共用 userData（app.name 都是
// "screenshots"），dev 开着时打包 exe 会直接退出，属预期。
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => showMainWindow());
}

function broadcastAppState(snipping: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(CH.appState, { snipping });
}

/** 延迟截图倒计时状态变化：推给 HUD（隐藏时也收，重新打开会再查一次） */
function broadcastDelayState(state: DelayStatePayload | null): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(CH.appDelayChanged, state);
}

/** 「上次选区」可用状态变化：推给 HUD 刷新截图菜单项（隐藏时也收，打开时会再查一次） */
function broadcastLastSelection(available: boolean): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send(CH.appLastSelectionChanged, { available } satisfies LastSelectionStatePayload);
}

function focusMainWindow(): void {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) {
    mainWindow.focus();
  }
}

/** 当前生效的全局快捷键（accelerator 字符串） */
let currentHotkey = '';

/**
 * 请求开始截图 / 把焦点还给录制控制条。
 *
 * 正在录制或还有未导出的内容时，**绝不取消录制** —— 只把焦点还给控制条，
 * 避免误按截图键把整段录制干掉；其余情况才重启截图会话。
 */
function requestSnip(restart: boolean): void {
  // 立即截图与延迟截图互斥：清掉等待中的倒计时任务（正在录制时也一样）
  cancelDelayedSnip();
  if (isRecording()) {
    focusRecordingBar();
    return;
  }
  if (restart) cancelSnip('shortcut-restart');
  void beginSnip();
}

/** 注册（替换）全局截图快捷键；失败返回 false 且保持原键不变。 */
function applyHotkey(acc: string): boolean {
  if (currentHotkey) globalShortcut.unregister(currentHotkey);
  const ok = globalShortcut.register(acc, () => requestSnip(true));
  if (!ok) {
    console.warn(`[app] 全局快捷键 ${acc} 注册失败，可能已被其他程序占用`);
    if (currentHotkey) globalShortcut.register(currentHotkey, () => requestSnip(true));
    return false;
  }
  currentHotkey = acc;
  return true;
}

/** 当前全局快捷键是否真的生效（启动注册失败 / 被其他程序占用时为 false） */
async function getHotkeyStatus(): Promise<{ hotkey: string; active: boolean }> {
  const settings = await getSettings();
  const active = !!currentHotkey && currentHotkey === settings.hotkey && globalShortcut.isRegistered(currentHotkey);
  return { hotkey: settings.hotkey, active };
}

/**
 * 延迟截图：托盘「5 秒后截图」与 HUD 下拉共用。
 * 状态机在 `main-process/delayed-snip.ts`（单一截止时间 + 任务编号 + 可取消）：
 * 到期前再查一次忙碌，休眠错过截止时间不抓屏，只提示重新开始。
 * 当前正有录制 / 截图会话时直接报错（HUD 端就地展示，不用等 N 秒才知道）。
 */
function startDelayedSnip(ms: number): void {
  if (isRecording()) throw new Error('正在录制，结束或停止录制后再使用延迟截图');
  if (isSnipActive()) throw new Error('截图进行中，请先完成或取消当前截图');
  scheduleDelayedSnip(ms);
}

/** 托盘菜单入口：延迟被拒时没有可返回的调用方，改用应用级提示承载原因 */
function startDelayedSnipFromTray(ms: number): void {
  try {
    startDelayedSnip(ms);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(`[delay] 无法开始延迟截图：${message}`);
    notifyAppNotice({ message, level: 'error' });
  }
}

/**
 * 从剪贴板贴图：托盘与 HUD 按钮共用。
 * HUD 触发时把结果交给渲染端就近展示；托盘触发没有可返回的调用方，改用应用级提示
 * （错误 / 警告在无可见窗口时由 notifyAppNotice 弹出 HUD 承载）。
 */
async function pinClipboardFrom(parent: BrowserWindow | null): Promise<ClipboardPinResult> {
  return pinClipboardImage({
    parentWindow: parent,
    onModalActive: (active) => {
      hudModalActive = active;
    },
  });
}

function pinClipboardFromTray(): void {
  void pinClipboardFrom(null)
    .then((result) => {
      if (result.canceled) return;
      // 失败用 error 级别才会在无可见窗口时把 HUD 弹出来承载文案；
      // 已贴成功但带提醒（动图首帧 / 缩小）用 warn，不额外弹面板打断
      const level =
        !result.ok && (result.tone === 'danger' || result.tone === 'warning')
          ? 'error'
          : result.tone === 'warning'
            ? 'warn'
            : 'info';
      notifyAppNotice({ message: result.message, level });
    })
    .catch((err: unknown) => {
      console.error('[clipboard-pin] 托盘入口异常', err);
      notifyAppNotice({ message: '从剪贴板贴图失败，请重试', level: 'error' });
    });
}

app.whenReady().then(async () => {
  // 双开的那个实例：等待退出的过程中不再创建任何窗口 / 托盘
  if (!gotLock) return;

  // 全应用是固定暗色 UI：原生控件的弹层（select 下拉菜单等）跟系统
  // prefers-color-scheme 走，浅色系统的 Windows 上会渲染成白底 ——
  // 强制声明 dark，弹层才是暗色。
  nativeTheme.themeSource = 'dark';

  // 面板打开期间铺透明点击盾（见 hud-catcher.ts），盾上点击 → 收起面板
  setHudDismissCallback(() => hideMainWindow());

  await initSnip({
    isMainWindow: (win) => win === mainWindow,
    broadcastAppState,
    broadcastLastSelection,
    focusMainWindow,
  });

  // 延迟截图状态机：到期重新检查忙碌；休眠错过截止时间只提示不抓屏
  // （先于 registerIpc 初始化，避免渲染端在它就绪前查询倒计时状态）
  initDelayedSnip({
    onChange: broadcastDelayState,
    onFire: () => requestSnip(false),
    onAbort: (_reason, detail) => {
      console.warn(`[delay] 延迟截图已取消：${detail}`);
      notifyAppNotice({ message: detail, level: 'error' });
    },
    busyReason: () => {
      if (isRecording()) return '正在录制，已取消延迟截图';
      if (isSnipActive()) return '截图进行中，已取消延迟截图';
      return null;
    },
  });

  registerIpc({
    applyHotkey,
    applyGlassTransparency: (transparency) => {
      if (process.platform !== 'darwin' || !mainWindow || mainWindow.isDestroyed() || !mainWindowReady) return;
      applyMacLiquidGlass(mainWindow, transparency);
    },
    getHotkeyStatus,
    resizeHud,
    snipDelayed: startDelayedSnip,
    cancelDelayedSnip: (expectedId) => cancelDelayedSnip(expectedId),
    getDelayedSnipState,
    pinClipboard: pinClipboardFrom,
  });

  // 错误提示没有可见窗口承载时弹主面板显示；历史窗口打开时由历史窗口显示
  setNoticeHooks({
    reveal: () => showMainWindow(),
    hasVisibleWindow: () =>
      (!!mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible()) || isHistoryWindowVisible(),
  });

  // 历史初始化尽早开始（启动 / 列表读取 / 首次写入共用同一个 Promise）
  const historyReady = initHistory();

  createMainWindow();

  createTray({
    onSnip: () => requestSnip(false),
    onSnipDelay: (ms) => startDelayedSnipFromTray(ms),
    onRecord: () => startRecordFlow(),
    onPinClipboard: () => pinClipboardFromTray(),
    getDelayState: () => getDelayedSnipState(),
    onCancelSnipDelay: () => {
      cancelDelayedSnip();
    },
    onShowMain: () => showMainWindow(),
    onToggleMain: () => toggleMainWindow(),
    onHistory: () => openHistoryWindow(),
    onCloseAllPins: () => getSnipper().closePins(),
    onRestorePins: () => getSnipper().setPinsMouseIgnore(false),
    onAbout: () => showAbout(),
    getMainWindow: () => mainWindow,
  });

  // 设置里的全局快捷键（注册失败时 applyHotkey 内部回退旧键并告警）
  const settings = await getSettings();
  applyHotkey(settings.hotkey);
  // 历史策略与磁盘对齐（非持久化启动即清盘；持久化恢复索引/残留文件）已在 initHistory 中排队
  await historyReady;

  // macOS 没有「屏幕录制」权限时启动即引导授权，别等第一次截图截出壁纸才失败
  void ensureScreenAccess();
});

app.on('before-quit', () => {
  isQuitting = true;
  // 退出清理延迟任务：做到点不会在退出过程中又弹一次遮罩
  disposeDelayedSnip();
  // 先于窗口关闭阶段销毁：盾的 close 事件带 preventDefault，会卡住 quit
  hideHudCatchers();
  // 录制中途退出：控制条与标注层都是置顶窗，留着会变成关不掉的黑框
  cancelRecording();
});

app.on('will-quit', () => {
  globalShortcut.unregisterAll();
  destroyTray();
});

// 托盘应用必须在零窗口时也活着 —— 不能在这里 app.quit()
app.on('window-all-closed', () => {
  /* 保持运行 */
});

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) {
    createMainWindow();
  } else {
    showMainWindow();
  }
});
