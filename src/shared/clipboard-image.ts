/**
 * 从剪贴板贴图的判定逻辑（纯函数，不依赖 Electron，便于单独验证）。
 *
 * 预算依据：
 * - electron-snip 的贴图窗口会把整张 PNG 原样保留（导出保留原分辨率），
 *   同时解码一份 RGBA 位图（4 字节 / 像素）；40 MP 对应约 160 MiB 位图内存，
 *   已远超常见截图（4K = 8.3 MP），再大就该先问用户；
 * - PNG 字节上限 32 MiB 兜住「像素不算多但编码体积异常大」的图，
 *   避免主进程 → 渲染进程的一次性 IPC 传输把窗口卡住。
 * 超过任一上限就弹「取消 / 缩小并贴图」，不静默丢弃、也不静默缩图。
 */

export interface ClipboardImageBudget {
  /** 像素数上限（宽 × 高） */
  maxPixels: number;
  /** PNG 字节数上限 */
  maxBytes: number;
}

export const CLIPBOARD_IMAGE_BUDGET: ClipboardImageBudget = {
  maxPixels: 40_000_000,
  maxBytes: 32 * 1024 * 1024,
};

export interface ClipboardImageInfo {
  width: number;
  height: number;
  /** 编码成 PNG 后的字节数 */
  pngBytes: number;
}

/** 图片是否超过贴图预算（像素数或 PNG 字节数任一超限） */
export function exceedsClipboardBudget(
  info: ClipboardImageInfo,
  budget: ClipboardImageBudget = CLIPBOARD_IMAGE_BUDGET,
): boolean {
  const pixels = Math.max(0, info.width) * Math.max(0, info.height);
  return pixels > budget.maxPixels || info.pngBytes > budget.maxBytes;
}

/**
 * 计算缩小后的目标尺寸：未超预算返回 null。
 * 同时按像素上限与字节上限取更严格的比例（字节数按面积近似线性缩放，
 * 与实际 PNG 编码大小不会完全一致，调用方缩完仍超时再迭代一次）。
 */
export function shrinkClipboardTarget(
  info: ClipboardImageInfo,
  budget: ClipboardImageBudget = CLIPBOARD_IMAGE_BUDGET,
): { width: number; height: number } | null {
  if (!exceedsClipboardBudget(info, budget)) return null;
  const pixels = Math.max(1, info.width * info.height);
  const pixelScale = Math.sqrt(budget.maxPixels / pixels);
  const byteScale = info.pngBytes > budget.maxBytes ? Math.sqrt(budget.maxBytes / info.pngBytes) : 1;
  const scale = Math.min(1, pixelScale, byteScale);
  return {
    width: Math.max(1, Math.floor(info.width * scale)),
    height: Math.max(1, Math.floor(info.height * scale)),
  };
}

/**
 * 剪贴板格式列表里是否可能带动态图（GIF）。
 * Electron 的剪贴板接口只给出 MIME 列表，拿不到帧数；多数浏览器 / 聊天
 * 软件复制动图时会直接摊平成静态位图（只剩 PNG / TIFF），所以这里只能做到
 * 「格式名里带 gif 就提示」，检测不到的情况见报告说明。
 */
export function looksAnimatedClipboardFormat(formats: readonly string[]): boolean {
  return formats.some((format) => /gif/i.test(format));
}

/** 选图时的优先顺序：PNG 无损优先，其余常见位图依次退让 */
export const CLIPBOARD_IMAGE_MIME_PREFERENCE: readonly string[] = [
  'image/png',
  'image/jpeg',
  'image/jpg',
  'image/webp',
  'image/tiff',
  'image/bmp',
  'image/gif',
];

/**
 * 从剪贴板声明的格式里挑一个位图 MIME；没有位图（纯文本 / 文件路径等）返回 null。
 * 先按常见 MIME 优先级挑，认不出来时退回第一个 image/* 类型。
 */
export function pickClipboardImageType(formats: readonly string[]): string | null {
  const unique = [...new Set(formats)];
  const preferred = CLIPBOARD_IMAGE_MIME_PREFERENCE.find((type) => unique.includes(type));
  if (preferred) return preferred;
  return unique.find((type) => /^image\//i.test(type)) ?? null;
}
