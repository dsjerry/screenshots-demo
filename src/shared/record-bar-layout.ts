import type { Rect } from './types';

/**
 * 录制控制条窗口的几何 —— **纯逻辑**（主进程摆放与验证脚本共用）。
 *
 * 控制条窗口比可视区大 8px（body padding，见 record.css），给圆角与投影留
 * 呼吸空间。进入导出页时窗口要加高：`enableLargerThanScreen: true` 的窗口
 * 一旦越出所在屏就只剩一半可见，所以所有落位都必须夹回所在屏 bounds 内。
 */
export const RECORD_BAR_W = 440;
export const RECORD_BAR_H = 96;
/**
 * 导出页（停止后）的窗口高度：标题 / 保留时段 / 结果信息（最多 3 行）/
 * 格式分段控件 / 操作行 + 内边距，留一点余量不溢出。
 */
export const RECORD_BAR_RESULT_H = 232;

/** 与所在屏边缘的最小间距（DIP） */
const SCREEN_MARGIN = 8;
/** 控制条与录制区域之间的间距（DIP） */
const REGION_GAP = 12;

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * 初始落位：优先贴选区下方，放不下翻到上方，再不行贴屏底。
 * 水平方向以选区中心对齐，并夹回屏内 8px 内边距。
 */
export function barBoundsFor(region: Rect, display: Rect, height: number = RECORD_BAR_H): Rect {
  const x = clamp(
    Math.round(region.x + region.width / 2 - RECORD_BAR_W / 2),
    display.x + SCREEN_MARGIN,
    display.x + display.width - RECORD_BAR_W - SCREEN_MARGIN,
  );
  let y = Math.round(region.y + region.height + REGION_GAP);
  // 下方放不下就翻到选区上方；仍然越出屏顶时贴底留 8px
  if (y + height > display.y + display.height - SCREEN_MARGIN) {
    y = Math.round(region.y - height - REGION_GAP);
  }
  if (y < display.y + SCREEN_MARGIN) {
    y = display.y + display.height - height - SCREEN_MARGIN;
  }
  // 选区占满整屏 / 屏幕比窗口还矮：最后兜底夹回屏内
  const minY = display.y + SCREEN_MARGIN;
  const maxY = Math.max(minY, display.y + display.height - height - SCREEN_MARGIN);
  return { x, y: clamp(y, minY, maxY), width: RECORD_BAR_W, height };
}

/**
 * 进入导出页时把窗口加高：
 * - 控制条在选区下方且加高后仍放得下：保持顶边，向下长；
 * - 控制条在选区上方（贴底时向上长）：保持底边，向上长；
 * - 两侧都不合适（或已经越界）：退回 `barBoundsFor` 重新落位。
 * 最终结果一律夹回所在屏内，避免加高后一半跑到屏外。
 */
export function resizedBarBounds(prev: Rect, region: Rect, display: Rect, height: number): Rect {
  const minY = display.y + SCREEN_MARGIN;
  const maxY = Math.max(minY, display.y + display.height - height - SCREEN_MARGIN);
  const fits = (y: number): boolean => y >= minY && y <= maxY;
  const below = prev.y >= region.y + region.height;
  const above = prev.y + prev.height <= region.y + REGION_GAP;

  let y: number;
  if (below && fits(prev.y)) {
    y = prev.y;
  } else if (above) {
    y = prev.y + prev.height - height;
  } else {
    y = barBoundsFor(region, display, height).y;
  }
  return { x: prev.x, y: clamp(y, minY, maxY), width: prev.width, height };
}
