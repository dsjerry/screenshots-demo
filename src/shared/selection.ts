import type { Rect } from './types';

/**
 * 选区几何辅助 —— 纯逻辑（宿主侧的长图 / OCR / 录制动作共用）。
 *
 * 跨屏判断已交给 electron-snip（`SnipActionContext.isSingleDisplay()` /
 * `PickOptions.singleDisplay`）：宿主不再自己比较原选区与 `pickSingleDisplay()`
 * 裁后区域的四条边。这里只剩长图最小尺寸与录制帧盒换算。
 */

/** 长图最小边长（DIP）：小于它滚不出重叠区域 */
export const MIN_SCROLL_REGION_DIP = 64;

/** 长图选区是否满足最小边长（宽或高不足则拦截） */
export function isScrollRegionTooSmall(region: Rect, min = MIN_SCROLL_REGION_DIP): boolean {
  return region.width < min || region.height < min;
}

/**
 * 按选区裁出物理像素帧矩形（与 electron-snip 的 cropShot 同一套四舍五入规则）：
 * 预算按**实际像素数**算，retina / 高 DPI 屏的帧字节数翻四倍。
 */
export function frameBoxFor(
  shot: { bounds: Rect; scaleX: number; scaleY: number; imageWidth: number; imageHeight: number },
  region: Rect,
): { x0: number; y0: number; width: number; height: number } {
  const x0 = Math.max(0, Math.round((region.x - shot.bounds.x) * shot.scaleX));
  const y0 = Math.max(0, Math.round((region.y - shot.bounds.y) * shot.scaleY));
  const x1 = Math.min(shot.imageWidth, Math.round((region.x + region.width - shot.bounds.x) * shot.scaleX));
  const y1 = Math.min(shot.imageHeight, Math.round((region.y + region.height - shot.bounds.y) * shot.scaleY));
  return { x0, y0, width: Math.max(1, x1 - x0), height: Math.max(1, y1 - y0) };
}

/** 按选区裁出的物理像素帧尺寸 */
export function frameSizeFor(
  shot: { bounds: Rect; scaleX: number; scaleY: number; imageWidth: number; imageHeight: number },
  region: Rect,
): { width: number; height: number } {
  const box = frameBoxFor(shot, region);
  return { width: box.width, height: box.height };
}
