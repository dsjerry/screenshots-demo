import type { HistoryActionKind, HistoryEntryInfo, HistorySnapshot } from '../shared/types';
import { HistoryViewSync } from '../shared/history-sync';

/**
 * 截图历史窗口：列表 + 每条的 复制 / 贴图 / 保存 / 删除。
 * 缩略图按条目按需拉取（dataURL），操作走 history:action。
 * 列表按天分组（今天 / 昨天 / 日期），条目带尺寸、时间与来源应用。
 *
 * 与 HUD 最近四张订阅同一个 history:changed（版本 + 受影响 ID）：收到变更后
 * 重拉元数据快照，并用 HistoryViewSync 丢弃过期快照 / 过期缩略图返回值。
 */

const listEl = document.getElementById('list') as HTMLDivElement;
const emptyEl = document.getElementById('empty') as HTMLDivElement;
const skeletonEl = document.getElementById('skeleton') as HTMLDivElement;
const statusEl = document.getElementById('status') as HTMLParagraphElement;

const sync = new HistoryViewSync();
let loadedOnce = false;
let lastNotice = '';

function setStatus(msg: string): void {
  statusEl.textContent = msg;
}

function button(label: string, cls = ''): HTMLButtonElement {
  const b = document.createElement('button');
  b.type = 'button';
  b.textContent = label;
  if (cls) b.className = cls;
  return b;
}

function dayLabel(time: number): string {
  const d = new Date(time);
  const today = new Date();
  const yesterday = new Date();
  yesterday.setDate(today.getDate() - 1);
  const same = (a: Date, b: Date) => a.toDateString() === b.toDateString();
  if (same(d, today)) return '今天';
  if (same(d, yesterday)) return '昨天';
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

function runAction(kind: HistoryActionKind, id: number): void {
  void window.api.history.action({ kind, id }).then((result) => {
    if (result.ok) return;
    setStatus(result.error ?? '操作失败');
  });
}

function renderEntries(entries: HistoryEntryInfo[], seq: number): void {
  emptyEl.hidden = entries.length > 0;
  const nodes: Node[] = [];
  let lastDay = '';
  for (const entry of entries) {
    const day = dayLabel(entry.time);
    if (day !== lastDay) {
      // 按天分组：跨天时插一条组头
      lastDay = day;
      const header = document.createElement('div');
      header.className = 'day-header';
      header.textContent = day;
      nodes.push(header);
    }

    const item = document.createElement('div');
    item.className = 'item';

    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    void window.api.history.thumb(entry.id).then((url) => {
      // 旧轮次 / 已清空：丢弃返回值，防止关闭历史后旧缩略图回填
      if (!sync.current(seq) || !url) return;
      img.src = url;
    });
    item.append(img);

    const meta = document.createElement('div');
    meta.className = 'meta';
    const dims = document.createElement('span');
    dims.className = 'dims';
    dims.textContent = `${entry.width} × ${entry.height}`;
    const time = document.createElement('span');
    time.className = 'time';
    time.textContent = (entry.app ? `${entry.app} · ` : '') + new Date(entry.time).toLocaleTimeString();
    meta.append(dims, time);
    item.append(meta);

    const ops = document.createElement('div');
    ops.className = 'ops';
    const copy = button('复制');
    copy.addEventListener('click', () => runAction('copy', entry.id));
    const pin = button('贴图');
    pin.addEventListener('click', () => runAction('pin', entry.id));
    const save = button('保存');
    save.addEventListener('click', () => runAction('save', entry.id));
    const del = button('删除', 'danger');
    del.addEventListener('click', () => {
      // 删除成功由 history:changed 触发刷新；失败在状态区提示
      runAction('delete', entry.id);
    });
    ops.append(copy, pin, save, del);
    item.append(ops);

    nodes.push(item);
  }
  listEl.replaceChildren(...nodes);
}

async function refresh(): Promise<void> {
  const seq = sync.begin();
  if (!loadedOnce) {
    // 首次加载（含持久化索引恢复）期间显示骨架屏
    skeletonEl.hidden = false;
    emptyEl.hidden = true;
  }
  let snapshot: HistorySnapshot;
  try {
    snapshot = await window.api.history.boot();
  } catch (err) {
    if (!sync.current(seq)) return;
    loadedOnce = true;
    skeletonEl.hidden = true;
    setStatus(err instanceof Error ? err.message : String(err));
    return;
  }
  // 丢弃过期请求 / 版本倒退的旧快照
  if (!sync.accept(seq, snapshot.version)) return;
  loadedOnce = true;
  skeletonEl.hidden = true;

  const notice = snapshot.notice ?? '';
  if (notice) {
    lastNotice = notice;
    setStatus(notice);
  } else if (lastNotice && statusEl.textContent === lastNotice) {
    // 异常解除（例如切换策略清空后）：清掉旧提示
    lastNotice = '';
    setStatus('');
  }
  renderEntries(snapshot.entries, seq);
}

window.api.history.onChanged(() => {
  void refresh();
});

window.api.app.notice(({ message }) => {
  setStatus(message);
});

void refresh();
