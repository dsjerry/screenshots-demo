import './index.css';
import type {
  AppSettings,
  DelayStatePayload,
  HistoryActionKind,
  HistoryEntryInfo,
  HistoryRetention,
  HistorySnapshot,
} from './shared/types';
import { HistoryViewSync } from './shared/history-sync';
import { acceleratorFromKey, formatAccelerator } from './shared/hotkey';
import { hudPolicySummary, historyUsageDetail, sourceLabel } from './shared/history-view';
import { truncateMiddle } from './shared/text';
import { createIcon, mountIcon } from './shared/icons';
import { createFeedback } from './shared/feedback';
import type { FeedbackTone } from './shared/feedback';

/**
 * HUD 主面板（§5.2）：首页（主操作 + 最近四张）与同窗口设置二级页。
 *
 * 窗口高度由当前页内容决定：每次切页 / 内容变化后把内容高度上报给主进程
 * （app.resizeHud），由它调整窗口并按托盘重新锚定；隐藏时主进程不重排，
 * 本页在 visibilitychange 里把状态重置回首页。
 */

// ---------------------------------------------------------------- 元素

const pageHome = document.getElementById('page-home') as HTMLDivElement;
const pageSettings = document.getElementById('page-settings') as HTMLDivElement;
const openSettingsBtn = document.getElementById('open-settings') as HTMLButtonElement;
const backHomeBtn = document.getElementById('back-home') as HTMLButtonElement;

const startBtn = document.getElementById('start') as HTMLButtonElement;
const startLabel = document.getElementById('start-label') as HTMLSpanElement;
const startHotkey = document.getElementById('start-hotkey') as HTMLElement;
const snipMenuBtn = document.getElementById('snip-menu-btn') as HTMLButtonElement;
const snipMenu = document.getElementById('snip-menu') as HTMLDivElement;
const snipDelayBtns = [3, 5, 10].map((sec) => document.getElementById(`snip-delay-${sec}`) as HTMLButtonElement);
const snipLastSelectionBtn = document.getElementById('snip-last-selection') as HTMLButtonElement;
const snipLastSelectionSep = document.getElementById('snip-last-selection-sep') as HTMLDivElement;
const recordBtn = document.getElementById('record') as HTMLButtonElement;
const pinClipboardBtn = document.getElementById('pin-clipboard') as HTMLButtonElement;
const delayBar = document.getElementById('delay-bar') as HTMLDivElement;
const delayCount = document.getElementById('delay-count') as HTMLSpanElement;
const delayCancelBtn = document.getElementById('delay-cancel') as HTMLButtonElement;

const homeStatusEl = document.getElementById('home-status') as HTMLParagraphElement;
const settingsStatusEl = document.getElementById('settings-status') as HTMLParagraphElement;

const recentStrip = document.getElementById('recent-strip') as HTMLDivElement;
const openHistoryBtn = document.getElementById('open-history') as HTMLButtonElement;
const recentPolicyEl = document.getElementById('recent-policy') as HTMLSpanElement;
const manageHistoryBtn = document.getElementById('manage-history') as HTMLButtonElement;

const hotkeyBtn = document.getElementById('hotkey') as HTMLButtonElement;
const hotkeyNote = document.getElementById('hotkey-note') as HTMLParagraphElement;
const autostartInput = document.getElementById('autostart') as HTMLInputElement;
const savedirBtn = document.getElementById('savedir') as HTMLButtonElement;
const formatSelect = document.getElementById('format') as HTMLSelectElement;
const historyRetentionSelect = document.getElementById('history-retention') as HTMLSelectElement;
const historyUsageEl = document.getElementById('history-usage') as HTMLParagraphElement;
const appearanceGroup = document.getElementById('appearance-group') as HTMLElement;
const glassTransparencyInput = document.getElementById('glass-transparency') as HTMLInputElement;
const glassTransparencyValue = document.getElementById('glass-transparency-value') as HTMLOutputElement;

const isMac = /mac/i.test(navigator.platform);

// ---------------------------------------------------------------- 图标

openSettingsBtn.prepend(createIcon('settings'));
backHomeBtn.prepend(createIcon('chevronLeft'));
mountIcon(snipMenuBtn, 'chevronDown');
recordBtn.prepend(createIcon('video'));
pinClipboardBtn.prepend(createIcon('clipboard'));

// ---------------------------------------------------------------- 反馈区

const homeFeedback = createFeedback(homeStatusEl);
const settingsFeedback = createFeedback(settingsStatusEl);

/** Electron invoke 错误去掉前缀，直接给用户看原因 */
function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
}

// ---------------------------------------------------------------- 页面与高度

type HudPage = 'home' | 'settings';
let currentPage: HudPage = 'home';

/** shell 的上下内边距 + 边框（16 × 2 + 1 × 2）：内容高度加上它才是窗口高度 */
const HUD_SHELL_CHROME = 34;
let lastReportedHeight = 0;
let heightFrame = 0;

/**
 * 上报当前页内容高度。用 scrollHeight 而不是 offsetHeight：
 * 工作区不足时窗口被钳制、页面内部滚动，scrollHeight 仍是完整内容高度，
 * 不会越报越小；切回较矮的页面时也能把多出来的窗口高度收回去。
 */
function syncHudHeightNow(): void {
  const page = currentPage === 'settings' ? pageSettings : pageHome;
  const content = Math.ceil(page.scrollHeight);
  if (content <= 0) return;
  const desired = content + HUD_SHELL_CHROME;
  if (desired === lastReportedHeight) return;
  lastReportedHeight = desired;
  void window.api.app.resizeHud(desired);
}

function scheduleHudHeightSync(): void {
  // 隐藏时 rAF 不再触发：直接同步上报，主进程在隐藏状态只改高度不重排，
  // 下次弹出时按新高度锚定托盘 —— 避免显示出错位后再跳一下
  if (document.hidden) {
    syncHudHeightNow();
    return;
  }
  if (heightFrame) return;
  heightFrame = requestAnimationFrame(() => {
    heightFrame = 0;
    syncHudHeightNow();
  });
}

const pageObserver = new ResizeObserver(() => scheduleHudHeightSync());
pageObserver.observe(pageHome);
pageObserver.observe(pageSettings);

function showPage(page: HudPage, focus = true): void {
  currentPage = page;
  pageHome.hidden = page !== 'home';
  pageSettings.hidden = page !== 'settings';
  if (page === 'settings') {
    void enterSettings();
    if (focus) backHomeBtn.focus();
  }
  scheduleHudHeightSync();
}

// ---------------------------------------------------------------- 应用状态

let snipping = false;

window.api.app.state(({ snipping: next }) => {
  snipping = next;
  startBtn.disabled = next;
  recordBtn.disabled = next;
  startLabel.textContent = next ? '截图中…' : '开始截图';
  if (next) {
    homeFeedback.set('拖动鼠标框选，松开即完成；单击选整屏（Enter 确认），Esc 取消', 'info');
  } else if (homeFeedback.tone() === 'info') {
    homeFeedback.clear();
  }
});

// 历史写入失败等应用级提示：显示在当前能看到的那一页
window.api.app.notice(({ message, level }) => {
  const tone: FeedbackTone = level === 'error' ? 'danger' : level === 'warn' ? 'warning' : 'info';
  (currentPage === 'settings' ? settingsFeedback : homeFeedback).set(message, tone);
});

// ---------------------------------------------------------------- 主操作

startBtn.addEventListener('click', () => {
  if (snipping) return;
  homeFeedback.clear();
  void window.api.app.startSnip().catch((err: unknown) => homeFeedback.set(errorMessage(err), 'danger'));
});

recordBtn.addEventListener('click', () => {
  if (snipping) return;
  homeFeedback.clear();
  // 进入现有 startRecordFlow（框选后移交录制）；录制中主进程只聚焦控制条
  void window.api.app.startRecord().catch((err: unknown) => homeFeedback.set(errorMessage(err), 'danger'));
});

// 从剪贴板贴图：读取与贴图都在主进程，这里只发起动作并把结果就近显示在 HUD
pinClipboardBtn.addEventListener('click', () => {
  homeFeedback.clear();
  void window.api.app
    .pinClipboard()
    .then((result) => {
      // 用户取消（超大图片对话框点了取消）不算失败，也不弹提示
      if (result.canceled) return;
      homeFeedback.set(result.message, result.tone);
    })
    .catch((err: unknown) => homeFeedback.set(errorMessage(err), 'danger'));
});

// ---------------------------------------------------------------- 延迟截图倒计时

/**
 * 倒计时状态由主进程时钟决定；HUD 只拿一份剩余毫秒在本地走秒（每 200ms 重算
 * 向上取整的秒数），隐藏后重新打开时再主动查一次，保证看到的是真实剩余。
 */
let delayTaskId: number | null = null;
let delayDeadline = 0;
let delayTick: number | null = null;

function stopDelayTick(): void {
  if (delayTick !== null) {
    window.clearInterval(delayTick);
    delayTick = null;
  }
}

function renderDelayCount(): void {
  if (delayTaskId === null) return;
  const remaining = Math.max(0, delayDeadline - Date.now());
  delayCount.textContent = String(Math.max(0, Math.ceil(remaining / 1000)));
}

function applyDelayState(state: DelayStatePayload | null): void {
  if (!state) {
    delayTaskId = null;
    delayBar.hidden = true;
    stopDelayTick();
    scheduleHudHeightSync();
    return;
  }
  delayTaskId = state.taskId;
  delayDeadline = Date.now() + state.remainingMs;
  delayBar.hidden = false;
  renderDelayCount();
  if (delayTick === null && !document.hidden) {
    delayTick = window.setInterval(renderDelayCount, 200);
  }
  scheduleHudHeightSync();
}

async function refreshDelayState(): Promise<void> {
  try {
    applyDelayState(await window.api.app.delayState());
  } catch {
    // 查询失败不影响首页其它功能
  }
}

window.api.app.onDelayChanged((state) => applyDelayState(state));

delayCancelBtn.addEventListener('click', () => {
  const taskId = delayTaskId;
  homeFeedback.clear();
  void window.api.app
    .cancelDelay(taskId ?? undefined)
    .then((canceled) => {
      if (canceled) homeFeedback.set('已取消延迟截图', 'success');
    })
    .catch((err: unknown) => homeFeedback.set(errorMessage(err), 'danger'));
});

// ---------------------------------------------------------------- 上次选区

/**
 * 主进程只在成功复制 / 保存 / 钉住后保留上次选区（仅内存，重启清空）。
 * HUD 只关心「有没有」：截图下拉菜单里的「上次选区」随之显示 / 隐藏。
 * 打开 / 聚焦时主动查一次，主进程也会广播状态变化。
 */
function applyLastSelectionState(available: boolean): void {
  snipLastSelectionBtn.hidden = !available;
  snipLastSelectionBtn.disabled = !available;
  snipLastSelectionSep.hidden = !available;
}

async function refreshLastSelectionState(): Promise<void> {
  try {
    const state = await window.api.app.lastSelectionState();
    applyLastSelectionState(state.available);
  } catch {
    // 查询失败不影响首页其它功能
  }
}

window.api.app.onLastSelectionChanged((state) => applyLastSelectionState(state.available));

// ---------------------------------------------------------------- 截图下拉菜单

function openSnipMenu(): void {
  snipMenu.hidden = false;
  snipMenuBtn.setAttribute('aria-expanded', 'true');
  snipDelayBtns[0]?.focus();
}

function closeSnipMenu(focusButton = false): void {
  if (snipMenu.hidden) return;
  snipMenu.hidden = true;
  snipMenuBtn.setAttribute('aria-expanded', 'false');
  if (focusButton) snipMenuBtn.focus();
}

snipMenuBtn.addEventListener('click', () => {
  if (snipMenu.hidden) openSnipMenu();
  else closeSnipMenu();
});

snipMenu.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    // 菜单先收，不让全局 Esc 把整个 HUD 收起
    event.preventDefault();
    event.stopPropagation();
    closeSnipMenu(true);
  }
});

document.addEventListener('click', (event) => {
  if (snipMenu.hidden) return;
  const target = event.target as Node;
  if (!snipMenu.contains(target) && !snipMenuBtn.contains(target)) closeSnipMenu();
});

// 3 / 5 / 10 秒三个选项共用主进程的可取消任务；选择后先收 HUD 再倒计时
const DELAY_OPTIONS = [3, 5, 10] as const;
for (const sec of DELAY_OPTIONS) {
  const btn = document.getElementById(`snip-delay-${sec}`) as HTMLButtonElement;
  btn.addEventListener('click', () => {
    closeSnipMenu();
    homeFeedback.clear();
    void window.api.app
      .snipDelay(sec * 1000)
      .then(() => {
        window.close();
      })
      .catch((err: unknown) => homeFeedback.set(errorMessage(err), 'danger'));
  });
}

// 上次选区：带上次成功导出的范围重新抓取并预选；同样先收 HUD（window.close 模式）
snipLastSelectionBtn.addEventListener('click', () => {
  closeSnipMenu();
  homeFeedback.clear();
  void window.api.app
    .startSnipWithLastSelection()
    .then(() => {
      window.close();
    })
    .catch((err: unknown) => homeFeedback.set(errorMessage(err), 'danger'));
});

// ---------------------------------------------------------------- 设置页

let currentSettings: AppSettings | null = null;
let latestSnapshot: HistorySnapshot | null = null;

/** 保存目录按钮：中间省略 + 悬停看完整路径 */
function renderSaveDir(dir: string): void {
  savedirBtn.textContent = truncateMiddle(dir, 30);
  savedirBtn.title = dir;
  savedirBtn.setAttribute('aria-label', `保存目录：${dir}（点击更改）`);
}

/**
 * 透明度 → 网页层玻璃染色。
 * 对比度约束：纯白壁纸上深色底需要 alpha ≥ 0.70 才能让主文字保持 ≥ 4.5:1、
 * 焦点环保持 ≥ 3:1，所以滑块只在 0.70–0.78 之间微调页面烟熏浓度，其余交给原生玻璃染色。
 */
function updateGlassTransparencyPreview(transparency: number): void {
  const normalized = Math.max(0, Math.min(100, Math.round(transparency)));
  const smoke = 1 - normalized / 100;
  const root = document.documentElement;
  root.style.setProperty('--glass-wash', `rgba(10, 18, 32, ${(0.7 + smoke * 0.08).toFixed(3)})`);
  root.style.setProperty('--glass-highlight', `rgba(255, 255, 255, ${(0.04 + (1 - smoke) * 0.14).toFixed(3)})`);
  glassTransparencyInput.style.setProperty('--range-progress', `${normalized}%`);
  glassTransparencyValue.value = `${normalized}%`;
}

function applySettings(s: AppSettings): void {
  currentSettings = s;
  const hotkeyLabel = formatAccelerator(s.hotkey, isMac);
  if (!hotkeyListening) hotkeyBtn.textContent = hotkeyLabel;
  startHotkey.textContent = hotkeyLabel;
  autostartInput.checked = s.autoStart;
  renderSaveDir(s.saveDir);
  formatSelect.value = s.saveFormat;
  historyRetentionSelect.value = s.historyRetention;
  glassTransparencyInput.value = String(s.glassTransparency);
  updateGlassTransparencyPreview(s.glassTransparency);
  // 玻璃透明度只在 macOS 有意义（原生 NSGlassEffectView 染色）
  appearanceGroup.hidden = !isMac;
}

function renderHistoryUsage(stats: HistorySnapshot['stats']): void {
  historyUsageEl.textContent = historyUsageDetail(stats);
}

async function loadSettings(): Promise<void> {
  try {
    applySettings(await window.api.settings.get());
  } catch (err) {
    settingsFeedback.set(errorMessage(err), 'danger');
  }
  await refreshHotkeyStatus();
}

async function enterSettings(): Promise<void> {
  await loadSettings();
  if (latestSnapshot) renderHistoryUsage(latestSnapshot.stats);
  else void refreshRecent();
  scheduleHudHeightSync();
}

// ---------------------------------------------------------------- 快捷键录制

type HotkeyNoteKind = 'hint' | 'inactive' | 'error';

let hotkeyListening = false;
let hotkeyCleanup: (() => void) | null = null;

function setHotkeyNote(text: string, tone: 'warning' | 'danger', kind: HotkeyNoteKind): void {
  hotkeyNote.textContent = text;
  hotkeyNote.dataset.tone = tone;
  hotkeyNote.dataset.kind = kind;
  hotkeyNote.hidden = false;
}

function hideHotkeyNote(): void {
  hotkeyNote.hidden = true;
  hotkeyNote.textContent = '';
  delete hotkeyNote.dataset.tone;
  delete hotkeyNote.dataset.kind;
}

/** 启动 / 修改后查询主进程：注册失败（如被占用）时在快捷键行下方给出可见入口 */
async function refreshHotkeyStatus(): Promise<void> {
  if (hotkeyListening) return;
  try {
    const status = await window.api.app.hotkeyStatus();
    if (!status.active) {
      const label = formatAccelerator(status.hotkey, isMac);
      setHotkeyNote(
        `当前快捷键 ${label} 未生效（可能已被其他程序占用），请点击右侧按钮重新设置。`,
        'danger',
        'inactive',
      );
    } else if (hotkeyNote.dataset.kind === 'inactive') {
      hideHotkeyNote();
    }
  } catch {
    // 状态查询失败不影响设置页其它功能
  }
}

function stopHotkeyListening(restoreLabel: boolean): void {
  hotkeyCleanup?.();
  hotkeyCleanup = null;
  hotkeyListening = false;
  hotkeyBtn.classList.remove('listening');
  hotkeyBtn.removeAttribute('aria-pressed');
  if (restoreLabel && currentSettings) hotkeyBtn.textContent = formatAccelerator(currentSettings.hotkey, isMac);
  if (hotkeyNote.dataset.kind === 'hint') hideHotkeyNote();
}

async function applyHotkeyChange(acc: string): Promise<void> {
  try {
    const next = await window.api.settings.set({ hotkey: acc });
    applySettings(next);
    settingsFeedback.set(`快捷键已设为 ${formatAccelerator(next.hotkey, isMac)}`, 'success');
    hideHotkeyNote();
    await refreshHotkeyStatus();
  } catch (err) {
    // 主进程已回滚设置并恢复旧键：保留旧值并给出可见提示（不收起面板）
    await loadSettings();
    setHotkeyNote(`快捷键未更改：${errorMessage(err)}`, 'danger', 'error');
  }
}

function startHotkeyListening(): void {
  if (hotkeyListening) return;
  hotkeyListening = true;
  hotkeyBtn.textContent = '按下新快捷键…';
  hotkeyBtn.classList.add('listening');
  hotkeyBtn.setAttribute('aria-pressed', 'true');
  setHotkeyNote(
    isMac ? '按下组合键（需含 ⌘ / ⌃ / ⌥），Esc 取消' : '按下组合键（需含 Ctrl / Alt / Win），Esc 取消',
    'warning',
    'hint',
  );

  const onKey = (event: KeyboardEvent): void => {
    event.preventDefault();
    event.stopPropagation();
    // 录制中 Esc 先取消监听，绝不收起 HUD（捕获阶段拦下，不冒泡到全局 Esc）
    if (event.key === 'Escape') {
      stopHotkeyListening(true);
      hideHotkeyNote();
      return;
    }
    const acc = acceleratorFromKey(event);
    if (!acc) {
      setHotkeyNote(isMac ? '需包含 ⌘ / ⌃ / ⌥ 等修饰键' : '需包含 Ctrl / Alt / Win 等修饰键', 'warning', 'hint');
      return;
    }
    stopHotkeyListening(true);
    hideHotkeyNote();
    void applyHotkeyChange(acc);
  };
  hotkeyCleanup = () => window.removeEventListener('keydown', onKey, true);
  window.addEventListener('keydown', onKey, true);
}

hotkeyBtn.addEventListener('click', () => startHotkeyListening());

// ---------------------------------------------------------------- 其它设置项

autostartInput.addEventListener('change', () => {
  settingsFeedback.clear();
  void window.api.settings
    .set({ autoStart: autostartInput.checked })
    .then((s) => {
      applySettings(s);
      settingsFeedback.set(s.autoStart ? '已开启开机自启' : '已关闭开机自启', 'success');
    })
    .catch((err: unknown) => {
      settingsFeedback.set(errorMessage(err), 'danger');
      void loadSettings();
    });
});

formatSelect.addEventListener('change', () => {
  settingsFeedback.clear();
  void window.api.settings
    .set({ saveFormat: formatSelect.value as 'png' | 'jpg' })
    .then((s) => {
      applySettings(s);
      settingsFeedback.set(`默认格式已设为 ${s.saveFormat.toUpperCase()}`, 'success');
    })
    .catch((err: unknown) => {
      settingsFeedback.set(errorMessage(err), 'danger');
      void loadSettings();
    });
});

const RETENTION_LABEL: Record<HistoryRetention, string> = {
  off: '不保留',
  session: '仅本次运行',
  persistent: '持久化到本地',
};

historyRetentionSelect.addEventListener('change', () => {
  const requested = historyRetentionSelect.value as HistoryRetention;
  settingsFeedback.clear();
  void window.api.settings
    .set({ historyRetention: requested })
    .then((s) => {
      applySettings(s);
      if (s.historyRetention !== requested) {
        // 主进程在确认框取消时保留原策略：回写真实值
        settingsFeedback.set('已取消切换，保留原有历史保留策略', 'info');
      } else {
        settingsFeedback.set(`截图历史已改为「${RETENTION_LABEL[s.historyRetention]}」`, 'success');
      }
      void refreshRecent();
    })
    .catch((err: unknown) => {
      settingsFeedback.set(errorMessage(err), 'danger');
      void loadSettings();
    });
});

glassTransparencyInput.addEventListener('input', () => {
  updateGlassTransparencyPreview(Number(glassTransparencyInput.value));
});

glassTransparencyInput.addEventListener('change', () => {
  settingsFeedback.clear();
  void window.api.settings.set({ glassTransparency: Number(glassTransparencyInput.value) }).catch((err: unknown) => {
    settingsFeedback.set(errorMessage(err), 'danger');
    void loadSettings();
  });
});

savedirBtn.addEventListener('click', () => {
  settingsFeedback.clear();
  void window.api.settings
    .pickDir()
    .then((dir) => {
      if (!dir) return;
      return window.api.settings.set({ saveDir: dir }).then((s) => {
        applySettings(s);
        settingsFeedback.set('已更新保存目录', 'success');
      });
    })
    .catch((err: unknown) => settingsFeedback.set(errorMessage(err), 'danger'));
});

// ---------------------------------------------------------------- 最近截图

/** 面板里展示的最近条数 —— 更多浏览走「查看全部」的历史窗口 */
const RECENT_COUNT = 4;
const recentSync = new HistoryViewSync();
const recentThumbCache = new Map<number, string>();
let recentLoadedOnce = false;
let lastNotice = '';

function renderRecentSkeleton(): void {
  recentPolicyEl.textContent = '';
  recentStrip.hidden = false;
  recentStrip.replaceChildren(
    ...Array.from({ length: RECENT_COUNT }, () => {
      const cell = document.createElement('div');
      cell.className = 'thumb-cell skeleton';
      cell.setAttribute('aria-hidden', 'true');
      return cell;
    }),
  );
}

/** 历史操作统一出口：失败保留错误提示，成功后 2 秒淡出（另存取消不算失败） */
function runHistoryAction(kind: HistoryActionKind, id: number, successMessage: string): void {
  homeFeedback.clear();
  void window.api.history
    .action({ kind, id })
    .then((result) => {
      if (!result.ok) homeFeedback.set(result.error ?? '操作失败', 'danger');
      else if (!result.canceled) homeFeedback.set(successMessage, 'success');
    })
    .catch((err: unknown) => homeFeedback.set(errorMessage(err), 'danger'));
}

function renderThumbCell(entry: HistoryEntryInfo, seq: number): HTMLElement {
  const source = sourceLabel(entry);
  const time = new Date(entry.time).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  const context = `${source} · ${time}`;

  const cell = document.createElement('div');
  cell.className = 'thumb-cell';

  const main = document.createElement('button');
  main.type = 'button';
  main.className = 'thumb-main';
  main.title = `贴到桌面：${context}`;
  main.setAttribute('aria-label', `贴到桌面：${context}`);

  const img = document.createElement('img');
  img.alt = '';
  const cached = recentThumbCache.get(entry.id);
  if (cached) {
    img.src = cached;
  } else {
    void window.api.history.thumb(entry.id).then((url) => {
      // 旧轮次 / 已切换到新版本：丢弃返回值，防止关闭历史后旧缩略图回填
      if (!url || !recentSync.current(seq)) return;
      recentThumbCache.set(entry.id, url);
      img.src = url;
    });
  }
  main.append(img);
  main.addEventListener('click', () => runHistoryAction('pin', entry.id, '已贴到桌面'));

  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'thumb-copy';
  copy.title = `复制到剪贴板：${context}`;
  copy.setAttribute('aria-label', `复制到剪贴板：${context}`);
  copy.append(createIcon('copy'));
  copy.addEventListener('click', (event) => {
    event.stopPropagation();
    runHistoryAction('copy', entry.id, '已复制到剪贴板');
  });

  cell.append(main, copy);
  return cell;
}

function renderRecent(snapshot: HistorySnapshot, seq: number): void {
  const stats = snapshot.stats;
  recentPolicyEl.textContent = hudPolicySummary(stats);
  // 历史已关闭：给「管理历史」入口（跳设置页）；重新开启后隐藏
  manageHistoryBtn.hidden = stats.retention !== 'off';

  const recent = snapshot.entries.slice(0, RECENT_COUNT);
  const keep = new Set(snapshot.entries.map((entry) => entry.id));
  for (const id of [...recentThumbCache.keys()]) {
    if (!keep.has(id)) recentThumbCache.delete(id);
  }
  if (stats.retention === 'off') recentThumbCache.clear();

  // 无最近记录（或历史已关闭）时压缩该区域：不渲染缩略图条，不留空白占位
  if (recent.length === 0) {
    recentStrip.hidden = true;
    recentStrip.replaceChildren();
    return;
  }
  recentStrip.hidden = false;
  recentStrip.replaceChildren(...recent.map((entry) => renderThumbCell(entry, seq)));
}

/**
 * 面板每次弹出（focus）都重拉一次，并订阅历史变更（新增/删除/淘汰/关闭策略）。
 * 序号 / 版本闸门：变化后立即作废在途缩略图请求，旧返回值不会污染新列表。
 */
async function refreshRecent(): Promise<void> {
  const seq = recentSync.begin();
  if (!recentLoadedOnce) renderRecentSkeleton();
  let snapshot: HistorySnapshot;
  try {
    snapshot = await window.api.history.boot();
  } catch (err) {
    if (!recentSync.current(seq)) return;
    recentLoadedOnce = true;
    recentStrip.hidden = true;
    recentStrip.replaceChildren();
    homeFeedback.set(errorMessage(err), 'danger');
    return;
  }
  if (!recentSync.accept(seq, snapshot.version)) return;
  recentLoadedOnce = true;
  latestSnapshot = snapshot;

  const notice = snapshot.notice ?? '';
  if (notice) {
    lastNotice = notice;
    homeFeedback.set(notice, 'warning');
  } else if (lastNotice && homeFeedback.text() === lastNotice) {
    lastNotice = '';
    homeFeedback.clear();
  }

  renderRecent(snapshot, seq);
  renderHistoryUsage(snapshot.stats);
  scheduleHudHeightSync();
}

openHistoryBtn.addEventListener('click', () => {
  void window.api.history.open();
});

manageHistoryBtn.addEventListener('click', () => {
  showPage('settings');
  historyRetentionSelect.focus();
});

window.api.history.onChanged(() => {
  void refreshRecent();
});

// ---------------------------------------------------------------- 页面导航与收场

openSettingsBtn.addEventListener('click', () => showPage('settings'));

backHomeBtn.addEventListener('click', () => {
  showPage('home', false);
  openSettingsBtn.focus();
});

// Esc：先在捕获阶段处理快捷键录制（见 startHotkeyListening），这里只处理菜单 / 收起 HUD
window.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return;
  if (!snipMenu.hidden) {
    closeSnipMenu(true);
    return;
  }
  // window.close → 主进程 close → hideMainWindow，与托盘开关、外部点击同一条收场路径
  window.close();
});

// 隐藏时重置：重新打开默认回到首页（设置页状态不跨次弹出保留），并清理临时提示
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopHotkeyListening(true);
    hideHotkeyNote();
    homeFeedback.clear();
    settingsFeedback.clear();
    closeSnipMenu();
    stopDelayTick();
    if (currentPage !== 'home') showPage('home', false);
    return;
  }
  void refreshRecent();
  // 重新打开 HUD：倒计时可能已开始 / 被替换 / 已取消，重查一次再续本地走秒
  void refreshDelayState();
  // 上次选区可能在截图会话里成功导出或被清除
  void refreshLastSelectionState();
});

window.addEventListener('focus', () => {
  void refreshRecent();
  void refreshDelayState();
  void refreshLastSelectionState();
});

// ---------------------------------------------------------------- 初始化

void loadSettings();
void refreshRecent();
void refreshDelayState();
void refreshLastSelectionState();
updateGlassTransparencyPreview(35);
