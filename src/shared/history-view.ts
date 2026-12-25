import type { HistoryEntryInfo, HistoryStats } from './types';

/**
 * 历史视图的纯逻辑（筛选、日期分组、策略摘要、选择移动、预览尺寸）。
 * 渲染端与 /tmp 验证脚本共用；不依赖 DOM / Electron。
 */

/** 没有来源应用的条目统一归入「未知来源」 */
export const UNKNOWN_SOURCE = '未知来源';

export function sourceLabel(entry: Pick<HistoryEntryInfo, 'app'>): string {
  const app = entry.app?.trim();
  return app ? app : UNKNOWN_SOURCE;
}

// ------------------------------------------------------------ 筛选

export type HistoryDateRange = 'all' | 'today' | '7d';

export interface HistoryFilter {
  /** 来源应用搜索词（空 = 不过滤） */
  query: string;
  range: HistoryDateRange;
}

/** 本地时区当天 00:00 的时间戳 */
export function startOfLocalDay(time: number): number {
  const d = new Date(time);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** 本地时区「N 天前」当天 00:00（用日历日回退，跨夏令时不偏移） */
export function localDayStartDaysAgo(now: number, days: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - days);
  return d.getTime();
}

/**
 * 按来源应用 + 日期范围过滤（保持传入的倒序）。
 * 首版对至多 200 条元数据在渲染端做，够快也不牵扯主进程。
 */
export function filterHistory(
  entries: readonly HistoryEntryInfo[],
  filter: HistoryFilter,
  now: number,
): HistoryEntryInfo[] {
  const q = filter.query.trim().toLowerCase();
  const todayStart = startOfLocalDay(now);
  const weekStart = localDayStartDaysAgo(now, 6);
  return entries.filter((entry) => {
    if (q && !sourceLabel(entry).toLowerCase().includes(q)) return false;
    if (filter.range === 'all') return true;
    const day = startOfLocalDay(entry.time);
    if (filter.range === 'today') return day === todayStart;
    return day >= weekStart && day <= todayStart;
  });
}

// ------------------------------------------------------------ 日期分组

export interface HistoryDayGroup {
  /** 本地日 00:00 的时间戳（稳定 key） */
  key: string;
  label: string;
  entries: HistoryEntryInfo[];
}

export function dayLabel(time: number, now: number): string {
  const day = startOfLocalDay(time);
  const today = startOfLocalDay(now);
  if (day === today) return '今天';
  if (day === localDayStartDaysAgo(now, 1)) return '昨天';
  const d = new Date(time);
  return `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日`;
}

/** 按本地日期分组（输入已按时间倒序，相邻同一天归一组） */
export function groupByDay(entries: readonly HistoryEntryInfo[], now: number): HistoryDayGroup[] {
  const groups: HistoryDayGroup[] = [];
  for (const entry of entries) {
    const key = String(startOfLocalDay(entry.time));
    const last = groups[groups.length - 1];
    if (last && last.key === key) last.entries.push(entry);
    else groups.push({ key, label: dayLabel(entry.time, now), entries: [entry] });
  }
  return groups;
}

// ------------------------------------------------------------ 尺寸 / 长图

/** 高 ≥ 宽 × 2.5 视为长图（滚动长图常见比例，普通截图远低于此） */
export const LONG_IMAGE_RATIO = 2.5;

export function isLongImage(width: number, height: number): boolean {
  return width > 0 && height >= width * LONG_IMAGE_RATIO;
}

/** 列表里展示的尺寸文案：长图额外注明是长图（完整尺寸仍给出） */
export function dimensionLabel(width: number, height: number): string {
  return isLongImage(width, height) ? `长图 · ${width} × ${height}` : `${width} × ${height}`;
}

// ------------------------------------------------------------ 策略与用量

function mibValue(bytes: number): string {
  const mib = Number.isFinite(bytes) ? Math.max(0, bytes) / (1024 * 1024) : 0;
  // 10 MiB 以下保留一位小数（小占用也能看出变化），以上取整（与 183 / 500 MiB 一致）
  return mib >= 10 ? String(Math.round(mib)) : mib.toFixed(1);
}

/** 历史窗口顶栏：持久化 · N / 200 张 · X / 500 MiB（会话 / 关闭各按策略说明） */
export function historyPolicySummary(stats: HistoryStats): string {
  switch (stats.retention) {
    case 'off':
      return '历史已关闭';
    case 'session':
      return `仅本次运行 · ${stats.count} / ${stats.maxEntries} 张`;
    case 'persistent':
      return `持久化 · ${stats.count} / ${stats.maxEntries} 张 · ${mibValue(stats.usedBytes)} / ${mibValue(stats.maxBytes)} MiB`;
  }
}

/** HUD 最近截图区底部：反映当前策略（如「仅本次运行 · 4 张」） */
export function hudPolicySummary(stats: HistoryStats): string {
  switch (stats.retention) {
    case 'off':
      return '历史已关闭';
    case 'session':
      return `仅本次运行 · ${stats.count} 张`;
    case 'persistent':
      return `持久化 · ${stats.count} / ${stats.maxEntries} 张`;
  }
}

/** 设置页历史保留说明：持久化时给出已用张数与容量 */
export function historyUsageDetail(stats: HistoryStats): string {
  switch (stats.retention) {
    case 'off':
      return '历史已关闭：不会保存任何截图。';
    case 'session':
      return `仅本次运行：最多保留 ${stats.maxEntries} 张（当前 ${stats.count} 张），退出后清空。`;
    case 'persistent':
      return `已用 ${stats.count} / ${stats.maxEntries} 张 · ${mibValue(stats.usedBytes)} / ${mibValue(stats.maxBytes)} MiB`;
  }
}

// ------------------------------------------------------------ 键盘选择

/**
 * 上下键选图：在当前可见列表里移动一步；到头停住（不循环，避免看起来像跳回开头）。
 * 无当前选中时：向下选第一项，向上选最后一项。
 */
export function stepSelection(ids: readonly number[], currentId: number | null, delta: number): number | null {
  if (ids.length === 0) return null;
  if (currentId === null) return delta >= 0 ? ids[0] : ids[ids.length - 1];
  const index = ids.indexOf(currentId);
  if (index < 0) return delta >= 0 ? ids[0] : ids[ids.length - 1];
  const next = Math.max(0, Math.min(ids.length - 1, index + delta));
  return ids[next];
}

/** 删除后选中下一项：被删项的下一项还在就选它，否则退回上一项（列表空则 null） */
export function selectionAfterDelete(ids: readonly number[], deletedId: number): number | null {
  const index = ids.indexOf(deletedId);
  if (index < 0) return ids[0] ?? null;
  return ids[index + 1] ?? ids[index - 1] ?? null;
}

// ------------------------------------------------------------ 预览尺寸

export interface Size {
  width: number;
  height: number;
}

/** 长图按宽度适配后允许的最长边（超出仍用完整尺寸显示，只是限制预览位图） */
export const PREVIEW_MAX_LONG_EDGE = 16000;

/**
 * 预览位图尺寸：普通图按预览区等比缩到合适大小；长图按宽度适配、高度不限
 * （交给预览区纵向滚动看完整内容，而不是压成一条看不清的细线）。
 */
export function fitPreviewSize(width: number, height: number, boxWidth: number, boxHeight: number): Size {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const boxW = Math.max(64, Math.round(boxWidth));
  const boxH = Math.max(64, Math.round(boxHeight));
  if (isLongImage(w, h)) {
    let scale = Math.min(1, boxW / w);
    if (h * scale > PREVIEW_MAX_LONG_EDGE) scale = PREVIEW_MAX_LONG_EDGE / h;
    return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
  }
  const scale = Math.min(1, boxW / w, boxH / h);
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) };
}
