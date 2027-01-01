import alertTriangleSvg from 'lucide-static/icons/alert-triangle.svg?raw';
import chevronDownSvg from 'lucide-static/icons/chevron-down.svg?raw';
import chevronLeftSvg from 'lucide-static/icons/chevron-left.svg?raw';
import circleAlertSvg from 'lucide-static/icons/circle-alert.svg?raw';
import circleCheckSvg from 'lucide-static/icons/circle-check.svg?raw';
import clipboardSvg from 'lucide-static/icons/clipboard.svg?raw';
import copySvg from 'lucide-static/icons/copy.svg?raw';
import ellipsisSvg from 'lucide-static/icons/ellipsis.svg?raw';
import folderOpenSvg from 'lucide-static/icons/folder-open.svg?raw';
import imageOffSvg from 'lucide-static/icons/image-off.svg?raw';
import imageSvg from 'lucide-static/icons/image.svg?raw';
import infoSvg from 'lucide-static/icons/info.svg?raw';
import moreHorizontalSvg from 'lucide-static/icons/more-horizontal.svg?raw';
import pauseSvg from 'lucide-static/icons/pause.svg?raw';
import pencilSvg from 'lucide-static/icons/pencil.svg?raw';
import pinSvg from 'lucide-static/icons/pin.svg?raw';
import playSvg from 'lucide-static/icons/play.svg?raw';
import saveSvg from 'lucide-static/icons/save.svg?raw';
import searchSvg from 'lucide-static/icons/search.svg?raw';
import settingsSvg from 'lucide-static/icons/settings.svg?raw';
import squareSvg from 'lucide-static/icons/square.svg?raw';
import trash2Svg from 'lucide-static/icons/trash-2.svg?raw';
import videoSvg from 'lucide-static/icons/video.svg?raw';
import xSvg from 'lucide-static/icons/x.svg?raw';

/**
 * 三个渲染入口共用的 Lucide 图标（`?raw` 原样进包，内联 SVG 继承 currentColor）。
 * 图标只作视觉辅助（外层 span aria-hidden），语义由按钮的文本 / aria-label 承担。
 */
export const ICONS = {
  alertTriangle: alertTriangleSvg,
  chevronDown: chevronDownSvg,
  chevronLeft: chevronLeftSvg,
  circleAlert: circleAlertSvg,
  circleCheck: circleCheckSvg,
  clipboard: clipboardSvg,
  copy: copySvg,
  ellipsis: ellipsisSvg,
  folderOpen: folderOpenSvg,
  imageOff: imageOffSvg,
  image: imageSvg,
  info: infoSvg,
  moreHorizontal: moreHorizontalSvg,
  pause: pauseSvg,
  pencil: pencilSvg,
  pin: pinSvg,
  play: playSvg,
  save: saveSvg,
  search: searchSvg,
  settings: settingsSvg,
  square: squareSvg,
  trash2: trash2Svg,
  video: videoSvg,
  x: xSvg,
} as const;

export type IconName = keyof typeof ICONS;

/** 生成一个装饰性图标 span（调用方负责插入 DOM） */
export function createIcon(name: IconName, cls = 'ui-icon'): HTMLSpanElement {
  const span = document.createElement('span');
  span.className = cls;
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = ICONS[name];
  return span;
}

/** 把图标塞进已存在的元素（事先清空），用于 HTML 里预留的图标按钮 */
export function mountIcon(el: HTMLElement, name: IconName, cls = 'ui-icon'): void {
  el.replaceChildren(createIcon(name, cls));
}
