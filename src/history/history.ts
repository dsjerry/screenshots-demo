import './history.css';
import type {
  HistoryActionKind,
  HistoryActionResult,
  HistoryEntryInfo,
  HistoryPreviewResult,
  HistorySnapshot,
  HistoryStats,
} from '../shared/types';
import { HistoryViewSync } from '../shared/history-sync';
import {
  dimensionLabel,
  filterHistory,
  groupByDay,
  historyPolicySummary,
  selectionAfterDelete,
  sourceLabel,
  stepSelection,
} from '../shared/history-view';
import type { HistoryDateRange, HistoryFilter } from '../shared/history-view';
import { truncateMiddle } from '../shared/text';
import { createIcon, ICONS, mountIcon } from '../shared/icons';
import { createFeedback } from '../shared/feedback';

/**
 * 截图历史窗口（§5.3 + §4.A）：
 * - 顶栏搜索来源应用 / 日期筛选（全部 · 今天 · 近 7 天）+ 保留策略与用量摘要；
 * - 列表按本地日期分组（组头吸顶），缩略图按需加载（IntersectionObserver · 可见项 + 下一屏）；
 * - 选中行主操作 + 更多菜单（另存为 / 删除，删除在末尾），删除前带缩略图确认；
 * - 键盘：上下键选图、Enter 复制、Space 开关预览（输入框内保留文字编辑语义）；
 * - 预览按需取适配图（长图按宽度适配可滚动），关闭时释放；继续标注走 history:action('edit')。
 *
 * 与 HUD 共用 history:changed（版本 + 受影响 ID）与 HistoryViewSync：
 * 旧快照 / 旧缩略图 / 旧预览返回值一律丢弃；切到「不保留」时立即清空缩略图与预览。
 */

// ---------------------------------------------------------------- 元素

const policyEl = document.getElementById('policy') as HTMLParagraphElement;
const statusEl = document.getElementById('status') as HTMLParagraphElement;
const searchInput = document.getElementById('search') as HTMLInputElement;
const searchClearBtn = document.getElementById('search-clear') as HTMLButtonElement;
const dateButtons = [...document.querySelectorAll<HTMLButtonElement>('.date-btn')];
const listPane = document.getElementById('list-pane') as HTMLElement;
const listEl = document.getElementById('list') as HTMLDivElement;
const skeletonEl = document.getElementById('skeleton') as HTMLDivElement;
const emptyEl = document.getElementById('empty') as HTMLDivElement;
const emptyIcon = document.getElementById('empty-icon') as HTMLSpanElement;
const emptyTitleEl = document.getElementById('empty-title') as HTMLParagraphElement;
const emptyDescEl = document.getElementById('empty-desc') as HTMLParagraphElement;
const clearFilterBtn = document.getElementById('clear-filter') as HTMLButtonElement;

const previewEl = document.getElementById('preview') as HTMLElement;
const previewSourceEl = document.getElementById('preview-source') as HTMLSpanElement;
const previewDetailEl = document.getElementById('preview-detail') as HTMLSpanElement;
const previewCloseBtn = document.getElementById('preview-close') as HTMLButtonElement;
const previewBody = document.getElementById('preview-body') as HTMLDivElement;
const previewStateEl = document.getElementById('preview-state') as HTMLDivElement;
const previewStateIcon = document.getElementById('preview-state-icon') as HTMLSpanElement;
const previewStateText = document.getElementById('preview-state-text') as HTMLParagraphElement;
const previewImg = document.getElementById('preview-img') as HTMLImageElement;

const selectionInfoEl = document.getElementById('selection-info') as HTMLSpanElement;
const selPinBtn = document.getElementById('sel-pin') as HTMLButtonElement;
const selEditBtn = document.getElementById('sel-edit') as HTMLButtonElement;
const selCopyBtn = document.getElementById('sel-copy') as HTMLButtonElement;

const rowMenu = document.getElementById('row-menu') as HTMLDivElement;
const menuSaveBtn = document.getElementById('menu-save') as HTMLButtonElement;
const menuDeleteBtn = document.getElementById('menu-delete') as HTMLButtonElement;

const confirmEl = document.getElementById('confirm') as HTMLDivElement;
const confirmThumb = document.getElementById('confirm-thumb') as HTMLImageElement;
const confirmDesc = document.getElementById('confirm-desc') as HTMLParagraphElement;
const confirmCancelBtn = document.getElementById('confirm-cancel') as HTMLButtonElement;
const confirmDeleteBtn = document.getElementById('confirm-delete') as HTMLButtonElement;

const statusFeedback = createFeedback(statusEl);

// 图标（装饰性，语义由文本 / aria-label 承担）
mountIcon(document.getElementById('search-icon') as HTMLElement, 'search');
mountIcon(searchClearBtn, 'x');
mountIcon(previewCloseBtn, 'x');
emptyIcon.innerHTML = ICONS.image;

// ---------------------------------------------------------------- 状态

const sync = new HistoryViewSync();
const filterState: HistoryFilter = { query: '', range: 'all' };

let loadedOnce = false;
let snapshot: HistorySnapshot | null = null;
let entriesById = new Map<number, HistoryEntryInfo>();
/** 当前筛选后可见的条目 ID（按时间倒序，键盘导航与删除后选中的依据） */
let visibleIds: number[] = [];
let selectedId: number | null = null;
/** 删除成功后希望选中的下一项：刷新兑现在 render 的 reconcileSelection 里 */
let desiredSelectionId: number | null = null;
/** 当前已应用快照的序号（缩略图 / 预览回调据此丢弃旧轮次） */
let activeSeq = 0;
let lastNotice = '';

// 缩略图缓存与按需加载
const thumbCache = new Map<number, string>();
const thumbPromises = new Map<number, Promise<string>>();
const invalidIds = new Set<number>();
const itemEls = new Map<number, HTMLElement>();
let observer: IntersectionObserver | null = null;

// 预览
let previewId: number | null = null;
let previewToken = 0;

// 行菜单 / 删除确认
let menuTargetId: number | null = null;
let menuAnchor: HTMLElement | null = null;
let pendingDeleteId: number | null = null;

// ---------------------------------------------------------------- 小工具

function errorMessage(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return raw.replace(/^Error invoking remote method '[^']+':\s*(Error:\s*)?/, '');
}

function clockLabel(time: number): string {
  const d = new Date(time);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fullTimeLabel(time: number): string {
  const d = new Date(time);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function entryContext(entry: HistoryEntryInfo): string {
  return `${sourceLabel(entry)} · ${clockLabel(entry.time)}`;
}

// ---------------------------------------------------------------- 筛选 UI

function syncFilterUi(): void {
  searchClearBtn.hidden = filterState.query.length === 0;
  for (const btn of dateButtons) {
    btn.setAttribute('aria-pressed', btn.dataset.range === filterState.range ? 'true' : 'false');
  }
}

function setQuery(query: string): void {
  filterState.query = query;
  searchInput.value = query;
  syncFilterUi();
  // 只重绘列表：搜索框不重建，焦点与输入法状态保持在输入框里
  render();
}

function clearFilters(): void {
  filterState.query = '';
  filterState.range = 'all';
  searchInput.value = '';
  syncFilterUi();
  render();
  searchInput.focus();
}

searchInput.addEventListener('input', () => {
  filterState.query = searchInput.value;
  syncFilterUi();
  render();
});

searchClearBtn.addEventListener('click', () => {
  setQuery('');
  searchInput.focus();
});

for (const btn of dateButtons) {
  btn.addEventListener('click', () => {
    const range = btn.dataset.range as HistoryDateRange;
    if (filterState.range === range) return;
    filterState.range = range;
    syncFilterUi();
    render();
  });
}

clearFilterBtn.addEventListener('click', clearFilters);

// ---------------------------------------------------------------- 缩略图（按需）

function clearThumbCaches(): void {
  thumbCache.clear();
  thumbPromises.clear();
  invalidIds.clear();
}

function pruneCaches(snap: HistorySnapshot): void {
  const keep = new Set(snap.entries.map((entry) => entry.id));
  for (const id of [...thumbCache.keys()]) if (!keep.has(id)) thumbCache.delete(id);
  for (const id of [...thumbPromises.keys()]) if (!keep.has(id)) thumbPromises.delete(id);
  for (const id of [...invalidIds]) if (!keep.has(id)) invalidIds.delete(id);
}

function applyThumbToItem(el: HTMLElement, url: string): void {
  el.classList.remove('is-invalid');
  const thumb = el.querySelector<HTMLButtonElement>('.item-thumb');
  if (!thumb || thumb.dataset.loaded === '1') return;
  thumb.dataset.loaded = '1';
  const img = document.createElement('img');
  img.alt = '';
  img.src = url;
  thumb.replaceChildren(img);
}

function applyInvalidToItem(el: HTMLElement): void {
  el.classList.add('is-invalid');
  const thumb = el.querySelector<HTMLButtonElement>('.item-thumb');
  if (!thumb) return;
  const badge = document.createElement('span');
  badge.className = 'thumb-invalid';
  badge.append(createIcon('imageOff'), document.createTextNode('文件已失效'));
  thumb.replaceChildren(badge);
}

/** 所有条目都失效时在状态区说明（与行内「文件已失效」标记互补） */
function reportAllInvalid(): void {
  if (!snapshot || snapshot.entries.length === 0) return;
  if (!snapshot.entries.every((entry) => invalidIds.has(entry.id))) return;
  statusFeedback.set('历史图片文件均已失效，无法预览或导出；可删除这些记录。', 'danger');
}

/**
 * 请求单条缩略图（同一条只发一次 IPC）。
 * 回调按发起时的快照序号校验：旧轮次直接丢弃，但 promise 留在缓存里供新轮次复用。
 */
function requestThumb(id: number): Promise<string> {
  let promise = thumbPromises.get(id);
  if (!promise) {
    promise = window.api.history.thumb(id).catch(() => '');
    thumbPromises.set(id, promise);
  }
  const seq = activeSeq;
  void promise.then((url) => {
    if (!sync.current(seq)) return;
    if (!url) {
      invalidIds.add(id);
      const el = itemEls.get(id);
      if (el) applyInvalidToItem(el);
      reportAllInvalid();
      return;
    }
    thumbCache.set(id, url);
    const el = itemEls.get(id);
    if (el) applyThumbToItem(el, url);
  });
  return promise;
}

/** IntersectionObserver：只为可见项与「下一屏」（rootMargin 100%）发缩略图请求 */
function attachThumbObserver(): void {
  const local = new IntersectionObserver(
    (records) => {
      for (const record of records) {
        if (!record.isIntersecting) continue;
        const el = record.target as HTMLElement;
        local.unobserve(el);
        const id = Number(el.dataset.id);
        if (!Number.isFinite(id)) continue;
        const cached = thumbCache.get(id);
        if (cached) {
          applyThumbToItem(el, cached);
          continue;
        }
        if (invalidIds.has(id)) {
          applyInvalidToItem(el);
          continue;
        }
        void requestThumb(id);
      }
    },
    { root: listPane, rootMargin: '0px 0px 100% 0px', threshold: 0 },
  );
  observer = local;
  for (const [id, el] of itemEls) {
    const cached = thumbCache.get(id);
    if (cached) {
      applyThumbToItem(el, cached);
      continue;
    }
    if (invalidIds.has(id)) {
      applyInvalidToItem(el);
      continue;
    }
    local.observe(el);
  }
}

// ---------------------------------------------------------------- 行渲染

function renderItem(entry: HistoryEntryInfo): HTMLElement {
  const context = entryContext(entry);
  const item = document.createElement('div');
  item.className = 'item';
  item.dataset.id = String(entry.id);
  item.id = `hist-item-${entry.id}`;
  item.setAttribute('role', 'option');
  item.setAttribute('aria-selected', 'false');

  const thumb = document.createElement('button');
  thumb.type = 'button';
  thumb.className = 'item-thumb';
  thumb.title = '展开预览';
  thumb.setAttribute('aria-label', `展开预览：${context}`);
  thumb.addEventListener('click', (event) => {
    event.stopPropagation();
    selectEntry(entry.id, { focusList: false });
    void togglePreview(entry.id);
  });
  item.append(thumb);

  const meta = document.createElement('div');
  meta.className = 'item-meta';
  const line = document.createElement('div');
  line.className = 'item-line';
  const source = document.createElement('span');
  source.className = 'item-source';
  source.textContent = sourceLabel(entry); // 来源优先于尺寸
  const time = document.createElement('span');
  time.className = 'item-time';
  time.textContent = clockLabel(entry.time);
  line.append(source, time);
  const dims = document.createElement('span');
  dims.className = 'item-dims';
  dims.textContent = dimensionLabel(entry.width, entry.height); // 长图注明完整尺寸
  meta.append(line, dims);
  item.append(meta);

  const ops = document.createElement('div');
  ops.className = 'item-ops';
  const copy = document.createElement('button');
  copy.type = 'button';
  copy.className = 'ui-btn item-copy';
  copy.textContent = '复制';
  copy.tabIndex = -1; // 选中行才进 Tab 顺序（roving tabindex）
  copy.setAttribute('aria-label', `复制到剪贴板：${context}`);
  copy.addEventListener('click', (event) => {
    event.stopPropagation();
    selectEntry(entry.id, { focusList: false });
    void copyEntry(entry.id);
  });
  const more = document.createElement('button');
  more.type = 'button';
  more.className = 'ui-icon-btn item-more';
  more.tabIndex = -1;
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', 'false');
  more.setAttribute('aria-label', `更多操作：${context}`);
  more.append(createIcon('moreHorizontal'));
  more.addEventListener('click', (event) => {
    event.stopPropagation();
    openRowMenu(entry.id, more);
  });
  ops.append(copy, more);
  item.append(ops);

  item.addEventListener('click', () => selectEntry(entry.id, { focusList: true }));

  itemEls.set(entry.id, item);
  return item;
}

function renderEmpty(kind: 'closed' | 'none' | 'nomatch', stats: HistoryStats): void {
  listEl.hidden = true;
  emptyEl.hidden = false;
  clearFilterBtn.hidden = true;
  if (kind === 'closed') {
    emptyIcon.innerHTML = ICONS.imageOff;
    emptyTitleEl.textContent = '历史已关闭';
    emptyDescEl.textContent =
      '当前保留策略为「不保留」，不会保存任何截图。可在设置中改为「仅本次运行」或「持久化到本地」。';
    return;
  }
  if (kind === 'none') {
    emptyIcon.innerHTML = ICONS.image;
    emptyTitleEl.textContent = '还没有截图';
    emptyDescEl.textContent =
      stats.retention === 'persistent'
        ? `复制或保存截图后会自动收录到这里；持久化保留最近 ${stats.maxEntries} 张（上限 ${Math.round(stats.maxBytes / (1024 * 1024))} MiB），超出后淘汰最旧。`
        : `复制或保存截图后会自动收录到这里；仅本次运行保留最近 ${stats.maxEntries} 张，退出后清空。`;
    return;
  }
  emptyIcon.innerHTML = ICONS.search;
  emptyTitleEl.textContent = '没有匹配结果';
  emptyDescEl.textContent = '没有符合当前来源或日期筛选的截图。';
  clearFilterBtn.hidden = false;
}

function render(): void {
  const snap = snapshot;
  if (!snap) return;
  syncFilterUi();
  observer?.disconnect();
  observer = null;
  itemEls.clear();

  const filtered = snap.stats.retention === 'off' ? [] : filterHistory(snap.entries, filterState, Date.now());
  visibleIds = filtered.map((entry) => entry.id);

  if (snap.stats.retention === 'off') {
    listEl.replaceChildren();
    renderEmpty('closed', snap.stats);
  } else if (snap.entries.length === 0) {
    listEl.replaceChildren();
    renderEmpty('none', snap.stats);
  } else if (filtered.length === 0) {
    listEl.replaceChildren();
    renderEmpty('nomatch', snap.stats);
  } else {
    emptyEl.hidden = true;
    listEl.hidden = false;
    const now = Date.now();
    const nodes: HTMLElement[] = [];
    for (const group of groupByDay(filtered, now)) {
      const header = document.createElement('div');
      header.className = 'day-header';
      header.textContent = group.label;
      header.setAttribute('role', 'presentation');
      nodes.push(header);
      for (const entry of group.entries) nodes.push(renderItem(entry));
    }
    listEl.replaceChildren(...nodes);
    attachThumbObserver();
  }

  // 正在预览的条目已不可见（被筛选掉 / 删除 / 历史关闭）：关闭并释放大图
  if (previewId !== null && !visibleIds.includes(previewId)) closePreview();
  reconcileSelection();
}

// ---------------------------------------------------------------- 选中态

function syncSelectionUi(): void {
  for (const [id, el] of itemEls) {
    const selected = id === selectedId;
    el.classList.toggle('is-selected', selected);
    el.setAttribute('aria-selected', selected ? 'true' : 'false');
    // roving tabindex：只有选中行的主操作 / 更多按钮进 Tab 顺序（避免 200 行 × 2 个停靠点）
    for (const btn of el.querySelectorAll<HTMLButtonElement>('.item-copy, .item-more')) {
      btn.tabIndex = selected ? 0 : -1;
    }
  }
  if (selectedId !== null) listEl.setAttribute('aria-activedescendant', `hist-item-${selectedId}`);
  else listEl.removeAttribute('aria-activedescendant');
  const has = selectedId !== null;
  selectionInfoEl.textContent = has ? '已选 1 张' : '未选择';
  selPinBtn.disabled = !has;
  selEditBtn.disabled = !has;
  selCopyBtn.disabled = !has;
}

function selectEntry(id: number, opts: { focusList?: boolean; scroll?: boolean } = {}): void {
  if (!visibleIds.includes(id)) return;
  selectedId = id;
  syncSelectionUi();
  if (opts.scroll) itemEls.get(id)?.scrollIntoView({ block: 'nearest' });
  if (opts.focusList) listEl.focus({ preventScroll: true });
  // 预览开着时跟随选中项（Space 是开关，移动选择即换图）
  if (previewId !== null && previewId !== id) void openPreview(id);
}

function reconcileSelection(): void {
  let next: number | null;
  if (desiredSelectionId !== null) {
    next = visibleIds.includes(desiredSelectionId) ? desiredSelectionId : (visibleIds[0] ?? null);
    desiredSelectionId = null;
  } else if (selectedId !== null && visibleIds.includes(selectedId)) {
    next = selectedId;
  } else {
    next = visibleIds[0] ?? null;
  }
  selectedId = next;
  syncSelectionUi();
}

// ---------------------------------------------------------------- 历史动作

/** 统一动作出口：失败保留错误，成功 2 秒淡出 */
async function runEntryAction(
  kind: HistoryActionKind,
  id: number,
  successMessage: string,
): Promise<HistoryActionResult | null> {
  statusFeedback.clear();
  let result: HistoryActionResult;
  try {
    result = await window.api.history.action({ kind, id });
  } catch (err) {
    statusFeedback.set(errorMessage(err), 'danger');
    return null;
  }
  if (!result.ok) {
    statusFeedback.set(result.error ?? '操作失败', 'danger');
    return result;
  }
  if (!result.canceled) statusFeedback.set(successMessage, 'success');
  return result;
}

async function copyEntry(id: number): Promise<void> {
  await runEntryAction('copy', id, '已复制到剪贴板');
}

async function pinEntry(id: number): Promise<void> {
  await runEntryAction('pin', id, '已贴到桌面');
}

async function editEntry(id: number): Promise<void> {
  // 继续标注：主进程取完整 PNG 用 pinImage({ editMode: true }) 打开贴图编辑
  await runEntryAction('edit', id, '已在新贴图中打开，可继续标注');
}

async function saveEntry(id: number): Promise<void> {
  statusFeedback.clear();
  let result: HistoryActionResult;
  try {
    result = await window.api.history.action({ kind: 'save', id });
  } catch (err) {
    statusFeedback.set(errorMessage(err), 'danger');
    return;
  }
  if (!result.ok) {
    statusFeedback.set(result.error ?? '另存失败', 'danger');
    return;
  }
  if (result.canceled) {
    statusFeedback.set('已取消另存', 'info');
    return;
  }
  statusFeedback.set(`已另存为：${truncateMiddle(result.path ?? '', 52)}`, 'success');
}

selCopyBtn.addEventListener('click', () => {
  if (selectedId !== null) void copyEntry(selectedId);
});
selPinBtn.addEventListener('click', () => {
  if (selectedId !== null) void pinEntry(selectedId);
});
selEditBtn.addEventListener('click', () => {
  if (selectedId !== null) void editEntry(selectedId);
});

// ---------------------------------------------------------------- 更多菜单

function openRowMenu(id: number, anchor: HTMLElement): void {
  closeRowMenu(false);
  menuTargetId = id;
  menuAnchor = anchor;
  selectEntry(id, { focusList: false });
  anchor.setAttribute('aria-expanded', 'true');
  rowMenu.hidden = false;
  rowMenu.style.left = '0px';
  rowMenu.style.top = '0px';
  const menuWidth = rowMenu.offsetWidth;
  const menuHeight = rowMenu.offsetHeight;
  const rect = anchor.getBoundingClientRect();
  const below = rect.bottom + 4;
  const top = below + menuHeight > window.innerHeight - 8 ? Math.max(8, rect.top - menuHeight - 4) : below;
  const left = Math.max(8, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 8));
  rowMenu.style.top = `${Math.round(top)}px`;
  rowMenu.style.left = `${Math.round(left)}px`;
  menuSaveBtn.focus();
}

function closeRowMenu(restoreFocus = false): void {
  if (rowMenu.hidden) return;
  rowMenu.hidden = true;
  const anchor = menuAnchor;
  anchor?.setAttribute('aria-expanded', 'false');
  menuAnchor = null;
  menuTargetId = null;
  if (restoreFocus && anchor && anchor.isConnected) anchor.focus();
}

document.addEventListener('click', (event) => {
  if (rowMenu.hidden) return;
  const target = event.target as Node;
  if (!rowMenu.contains(target) && !menuAnchor?.contains(target)) closeRowMenu();
});

menuSaveBtn.addEventListener('click', () => {
  const id = menuTargetId;
  closeRowMenu();
  if (id !== null) void saveEntry(id);
});

menuDeleteBtn.addEventListener('click', () => {
  const id = menuTargetId;
  closeRowMenu();
  if (id !== null) openDeleteConfirm(id);
});

// ---------------------------------------------------------------- 删除确认

function openDeleteConfirm(id: number): void {
  const entry = entriesById.get(id);
  if (!entry) return;
  selectEntry(id, { focusList: false });
  pendingDeleteId = id;
  confirmThumb.removeAttribute('src');
  const cached = thumbCache.get(id);
  if (cached) {
    confirmThumb.src = cached;
  } else {
    void requestThumb(id).then((url) => {
      if (pendingDeleteId === id && url) confirmThumb.src = url;
    });
  }
  const missing = invalidIds.has(id) ? ' · 图片文件已失效' : '';
  confirmDesc.textContent = `${sourceLabel(entry)} · ${dimensionLabel(entry.width, entry.height)} · ${fullTimeLabel(entry.time)}${missing}`;
  confirmEl.hidden = false;
  confirmCancelBtn.focus();
}

function closeDeleteConfirm(restoreFocus = true): void {
  const id = pendingDeleteId;
  pendingDeleteId = null;
  confirmEl.hidden = true;
  confirmThumb.removeAttribute('src');
  if (restoreFocus && id !== null && selectedId === id) {
    const el = itemEls.get(id);
    (el?.querySelector<HTMLButtonElement>('.item-more') ?? listEl).focus();
  }
}

async function deleteEntry(id: number): Promise<void> {
  // 先记下「删除后选中下一项」：删除触发的历史广播可能早于 invoke 返回
  desiredSelectionId = selectionAfterDelete(visibleIds, id);
  statusFeedback.clear();
  let result: HistoryActionResult;
  try {
    result = await window.api.history.action({ kind: 'delete', id });
  } catch (err) {
    desiredSelectionId = null;
    statusFeedback.set(errorMessage(err), 'danger');
    void refresh();
    return;
  }
  if (!result.ok) {
    desiredSelectionId = null;
    statusFeedback.set(result.error ?? '删除失败', 'danger');
    void refresh();
    return;
  }
  statusFeedback.set('已删除', 'success');
  await refresh();
}

confirmCancelBtn.addEventListener('click', () => closeDeleteConfirm());
confirmDeleteBtn.addEventListener('click', () => {
  const id = pendingDeleteId;
  if (id === null) return;
  pendingDeleteId = null;
  confirmEl.hidden = true;
  confirmThumb.removeAttribute('src');
  void deleteEntry(id);
});

confirmEl.addEventListener('click', (event) => {
  // 点击遮罩空白处 = 取消
  if (event.target === confirmEl) closeDeleteConfirm();
});

// ---------------------------------------------------------------- 预览

function releasePreviewImage(): void {
  previewImg.removeAttribute('src');
  previewImg.hidden = true;
  previewImg.alt = '';
  previewImg.title = '';
}

function closePreview(): void {
  if (previewEl.hidden && previewId === null) return;
  // 递增 token：在途预览请求返回后直接丢弃，不把大图留在页面里
  previewToken += 1;
  previewId = null;
  releasePreviewImage();
  previewStateEl.hidden = true;
  previewEl.hidden = true;
}

function showPreviewError(message: string): void {
  releasePreviewImage();
  previewStateIcon.innerHTML = ICONS.imageOff;
  previewStateText.textContent = message;
  previewStateEl.hidden = false;
}

function measurePreviewBox(): { width: number; height: number } {
  const rect = previewBody.getBoundingClientRect();
  const width = Math.round(rect.width - 24);
  const height = Math.round(rect.height - 24);
  return {
    width: width >= 120 ? width : Math.max(240, Math.round(window.innerWidth * 0.6)),
    height: height >= 120 ? height : Math.max(200, Math.round(window.innerHeight - 180)),
  };
}

async function openPreview(id: number): Promise<void> {
  const entry = entriesById.get(id);
  if (!entry) return;
  const token = ++previewToken;
  previewId = id;
  releasePreviewImage();
  previewStateEl.hidden = true;
  previewEl.hidden = false;
  previewSourceEl.textContent = sourceLabel(entry);
  previewDetailEl.textContent = `${dimensionLabel(entry.width, entry.height)} · ${fullTimeLabel(entry.time)}`;
  const box = measurePreviewBox();

  let result: HistoryPreviewResult;
  try {
    result = await window.api.history.preview({ id, maxWidth: box.width, maxHeight: box.height });
  } catch (err) {
    if (token !== previewToken || previewId !== id) return;
    showPreviewError(errorMessage(err));
    return;
  }
  // 已关闭 / 已切换到别的条目：丢弃返回值（不把旧大图塞回预览区）
  if (token !== previewToken || previewId !== id) return;
  if (!result.ok || !result.url) {
    invalidIds.add(id);
    const el = itemEls.get(id);
    if (el) applyInvalidToItem(el);
    reportAllInvalid();
    showPreviewError(result.error ?? '图片文件已失效');
    return;
  }
  previewImg.alt = `${sourceLabel(entry)} 的截图预览`;
  previewImg.title = `完整尺寸 ${result.width} × ${result.height}`;
  previewImg.src = result.url;
  previewImg.hidden = false;
}

// dataURL 解码失败（极少数损坏文件）：按「文件已失效」展示而不留空白预览区
previewImg.addEventListener('error', () => {
  const id = previewId;
  if (id === null) return;
  invalidIds.add(id);
  const el = itemEls.get(id);
  if (el) applyInvalidToItem(el);
  reportAllInvalid();
  showPreviewError('图片文件已失效');
});

async function togglePreview(id: number): Promise<void> {
  if (previewId === id && !previewEl.hidden) {
    closePreview();
    return;
  }
  await openPreview(id);
}

previewCloseBtn.addEventListener('click', () => {
  const id = previewId;
  closePreview();
  if (id !== null) (itemEls.get(id)?.querySelector<HTMLButtonElement>('.item-thumb') ?? listEl).focus();
  else listEl.focus();
});

// 窗口尺寸变化：重新按新预览区取适配图（避免旧位图横向溢出）
let resizeTimer: number | null = null;
window.addEventListener('resize', () => {
  if (previewId === null) return;
  if (resizeTimer !== null) window.clearTimeout(resizeTimer);
  resizeTimer = window.setTimeout(() => {
    resizeTimer = null;
    if (previewId !== null) void openPreview(previewId);
  }, 150);
});

// ---------------------------------------------------------------- 刷新

async function refresh(): Promise<void> {
  const seq = sync.begin();
  if (!loadedOnce) {
    // 首次加载（含持久化索引恢复）期间显示骨架屏
    skeletonEl.hidden = false;
    emptyEl.hidden = true;
  }
  let snap: HistorySnapshot;
  try {
    snap = await window.api.history.boot();
  } catch (err) {
    if (!sync.current(seq)) return;
    loadedOnce = true;
    skeletonEl.hidden = true;
    statusFeedback.set(errorMessage(err), 'danger');
    return;
  }
  // 丢弃过期请求 / 版本倒退的旧快照
  if (!sync.accept(seq, snap.version)) return;
  activeSeq = seq;
  loadedOnce = true;
  skeletonEl.hidden = true;
  snapshot = snap;
  entriesById = new Map(snap.entries.map((entry) => [entry.id, entry]));

  policyEl.textContent = historyPolicySummary(snap.stats);

  // 切到不保留 / 历史被清空：立即释放缩略图与预览，不残留旧图
  if (snap.stats.retention === 'off' || snap.entries.length === 0) {
    clearThumbCaches();
    closePreview();
  } else {
    pruneCaches(snap);
  }

  const notice = snap.notice ?? '';
  if (notice) {
    lastNotice = notice;
    statusFeedback.set(notice, 'warning');
  } else if (lastNotice && statusFeedback.text() === lastNotice) {
    lastNotice = '';
    statusFeedback.clear();
  }

  render();
}

window.api.history.onChanged(() => {
  void refresh();
});

window.api.app.notice(({ message, level }) => {
  const tone = level === 'error' ? 'danger' : level === 'warn' ? 'warning' : 'info';
  statusFeedback.set(message, tone);
});

// ---------------------------------------------------------------- 键盘

/** 目标是否是可编辑控件（输入框里保留文字输入语义，不抢按键） */
function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.tagName === 'INPUT' ||
    target.tagName === 'TEXTAREA' ||
    target.tagName === 'SELECT' ||
    target.isContentEditable
  );
}

/** 目标是否是按钮 / 菜单项（Enter / Space 交给控件自己的默认行为） */
function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return !!target.closest('button, a, input, textarea, select, [role="menuitem"]');
}

document.addEventListener('keydown', (event) => {
  // 确认弹层打开时只响应 Esc（其余交给弹层里的按钮）
  if (!confirmEl.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDeleteConfirm();
    }
    return;
  }

  if (!rowMenu.hidden) {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      closeRowMenu(true);
    }
    return;
  }

  // 输入框编辑时保留文字输入语义：只接管 Esc（清空搜索）
  if (isEditableTarget(event.target)) {
    if (event.key === 'Escape' && event.target === searchInput && searchInput.value.length > 0) {
      event.preventDefault();
      setQuery('');
    }
    return;
  }

  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    if (visibleIds.length === 0) return;
    event.preventDefault();
    const next = stepSelection(visibleIds, selectedId, event.key === 'ArrowDown' ? 1 : -1);
    if (next !== null) selectEntry(next, { scroll: true });
    return;
  }

  if (event.key === 'Enter') {
    if (isInteractiveTarget(event.target)) return;
    if (selectedId !== null && visibleIds.includes(selectedId)) {
      event.preventDefault();
      void copyEntry(selectedId);
    }
    return;
  }

  if (event.key === ' ' || event.key === 'Spacebar') {
    if (isInteractiveTarget(event.target)) return;
    if (selectedId !== null && visibleIds.includes(selectedId)) {
      event.preventDefault();
      void togglePreview(selectedId);
    }
    return;
  }

  if (event.key === 'Delete' || event.key === 'Backspace') {
    if (isInteractiveTarget(event.target)) return;
    if (selectedId !== null && visibleIds.includes(selectedId)) {
      event.preventDefault();
      openDeleteConfirm(selectedId);
    }
    return;
  }

  if (event.key === 'Escape') {
    if (previewId !== null) {
      event.preventDefault();
      closePreview();
    }
  }
});

// ---------------------------------------------------------------- 初始化

void refresh();
