import { clipboard, dialog, nativeImage } from 'electron';
import type { BrowserWindow } from 'electron';
import type { ClipboardPinResult } from '../shared/types';
import {
  CLIPBOARD_IMAGE_BUDGET,
  exceedsClipboardBudget,
  looksAnimatedClipboardFormat,
  pickClipboardImageType,
  shrinkClipboardTarget,
} from '../shared/clipboard-image';
import type { ClipboardImageInfo } from '../shared/clipboard-image';
import { getSnipper, isSnipActive } from './snip';
import { isRecording } from './record-capture';

/**
 * 从剪贴板贴图（§4.B）：托盘右键与 HUD 按钮共用的主进程处理函数。
 *
 * 约束：
 * - **只在用户触发时读剪贴板**，读完不改写剪贴板、不写历史（用户之后在贴图里
 *   显式复制 / 保存才走既有导出策略）；
 * - 纯文本 / 文件路径 / 不可解码内容：拿不到可解码位图即判不可用，提示后结束；
 * - 超大图片先问用户：「取消 / 缩小并贴图」，缩小只影响这次贴图，不写回剪贴板；
 * - 与截图 / 录制互斥：会话进行中直接给出可读反馈，不让 pinImage 的异常裸奔。
 */

export interface PinClipboardOptions {
  /** 对话框的父窗口（HUD 触发时传 HUD；托盘触发时无父窗口） */
  parentWindow?: BrowserWindow | null;
  /**
   * 对话框打开 / 关闭时回调。HUD 是失焦自动收起的浮窗，模态框抢焦点会触发
   * blur，必须让宿主在弹窗期间暂停收起，否则父窗口被藏、对话框跟着消失。
   */
  onModalActive?(active: boolean): void;
}

function fail(message: string, tone: ClipboardPinResult['tone'] = 'warning'): ClipboardPinResult {
  return { ok: false, tone, message };
}

/** ClipboardItem.getType 返回 Blob（Node / Electron 的 Blob 都带 arrayBuffer） */
async function blobToBuffer(payload: unknown): Promise<Buffer | null> {
  const holder = payload as { arrayBuffer?: () => Promise<ArrayBuffer> } | null;
  if (!holder || typeof holder.arrayBuffer !== 'function') return null;
  try {
    return Buffer.from(await holder.arrayBuffer());
  } catch {
    return null;
  }
}

interface ClipboardImageRead {
  /** 剪贴板里声明的格式列表（用于动图判定） */
  formats: string[];
  /** 解码好的位图；不可用时为 null */
  image: Electron.NativeImage | null;
}

/**
 * 只读剪贴板：收集格式名、挑一个可解码的位图并返回 nativeImage。
 * Electron 44 的 clipboard 是异步 ClipboardItem 接口（clipboard.read()），
 * 不再有 readImage() / availableFormats()；这里按 MIME 前缀挑图。
 */
async function readClipboardImage(): Promise<ClipboardImageRead> {
  const formats: string[] = [];
  let items: Electron.ClipboardItem[] = [];
  try {
    items = (await clipboard.read()) ?? [];
  } catch (err) {
    console.warn('[clipboard-pin] 读取剪贴板失败', err);
    return { formats, image: null };
  }
  for (const item of items) {
    for (const type of item.types ?? []) formats.push(type);
  }
  const picked = pickClipboardImageType(formats);
  if (!picked) return { formats, image: null };
  const item = items.find((entry) => entry.types?.includes(picked));
  if (!item) return { formats, image: null };
  let bytes: Buffer | null = null;
  try {
    bytes = await blobToBuffer(await item.getType(picked));
  } catch (err) {
    console.warn('[clipboard-pin] 读取剪贴板图片数据失败', err);
  }
  if (!bytes || bytes.byteLength === 0) return { formats, image: null };
  const image = nativeImage.createFromBuffer(bytes);
  if (image.isEmpty()) {
    // 拿到字节但解码不出位图（文件路径 / 不支持的编码）：按不可用处理
    console.warn(`[clipboard-pin] 剪贴板图片不可解码（${picked}，${bytes.byteLength} 字节）`);
    return { formats, image: null };
  }
  return { formats, image };
}

/** 超过预算时询问用户：取消（返回 null）或返回缩放后的 PNG */
async function resolveOversize(
  image: Electron.NativeImage,
  info: ClipboardImageInfo,
  opts: PinClipboardOptions,
): Promise<Uint8Array | null> {
  const target = shrinkClipboardTarget(info, CLIPBOARD_IMAGE_BUDGET);
  let current = image;
  let currentSize = { width: info.width, height: info.height };
  let png: Buffer = current.toPNG();
  if (!target) return png;
  const sizeMb = (info.pngBytes / (1024 * 1024)).toFixed(1);
  const maxMb = Math.round(CLIPBOARD_IMAGE_BUDGET.maxBytes / (1024 * 1024));
  const box: Electron.MessageBoxOptions = {
    type: 'question',
    title: '从剪贴板贴图',
    message: `剪贴板图片较大（${info.width} × ${info.height}，PNG 约 ${sizeMb} MB）`,
    detail:
      `贴图预算为 ${Math.round(CLIPBOARD_IMAGE_BUDGET.maxPixels / 1_000_000)} 百万像素、${maxMb} MB。` +
      `缩小后贴图尺寸约 ${target.width} × ${target.height}；取消则本次不贴图，剪贴板内容不受影响。`,
    buttons: ['取消', '缩小并贴图'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
  const parent = opts.parentWindow;
  opts.onModalActive?.(true);
  let response = 0;
  try {
    const result =
      parent && !parent.isDestroyed() ? await dialog.showMessageBox(parent, box) : await dialog.showMessageBox(box);
    response = result.response;
  } finally {
    opts.onModalActive?.(false);
  }
  if (response !== 1) return null;

  // 字节数只是按面积近似缩放：缩一次后仍超预算就再迭代（最多两轮，避免无限缩）
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const next = shrinkClipboardTarget({ ...currentSize, pngBytes: png.byteLength }, CLIPBOARD_IMAGE_BUDGET);
    if (!next || (next.width >= currentSize.width && next.height >= currentSize.height)) break;
    current = current.resize({ width: next.width, height: next.height, quality: 'best' });
    currentSize = next;
    png = current.toPNG();
  }
  return png;
}

export async function pinClipboardImage(opts: PinClipboardOptions = {}): Promise<ClipboardPinResult> {
  // 互斥：录制优先给出具体原因（录制期间截图会话也还挂着，先看更具体的那个）
  if (isRecording()) {
    return fail('正在录制，结束或停止录制后再从剪贴板贴图');
  }
  if (isSnipActive()) {
    return fail('截图进行中，无法从剪贴板贴图，请先完成或取消当前截图');
  }

  const { formats, image } = await readClipboardImage();
  if (!image) return fail('剪贴板中没有可用图片');
  const size = image.getSize();
  if (size.width <= 0 || size.height <= 0) return fail('剪贴板中没有可用图片');

  const animated = looksAnimatedClipboardFormat(formats);
  let png: Buffer;
  try {
    png = image.toPNG();
  } catch (err) {
    console.warn('[clipboard-pin] 剪贴板图片转 PNG 失败', err);
    return fail('剪贴板中没有可用图片');
  }
  if (png.byteLength === 0) return fail('剪贴板中没有可用图片');

  const info: ClipboardImageInfo = { width: size.width, height: size.height, pngBytes: png.byteLength };
  const oversized = exceedsClipboardBudget(info, CLIPBOARD_IMAGE_BUDGET);
  let outSize = size;
  if (oversized) {
    const resized = await resolveOversize(image, info, opts);
    if (resized === null) return { ok: false, canceled: true, tone: 'info', message: '' };
    png = Buffer.from(resized);
    const decoded = nativeImage.createFromBuffer(png);
    if (!decoded.isEmpty()) outSize = decoded.getSize();
  }

  try {
    // 多屏时优先贴在光标所在屏的工作区（§4.B）；包侧按该屏 70% 适配显示尺寸，
    // 但保留传入 PNG 的原分辨率给导出
    await getSnipper().pinImage(new Uint8Array(png), { placement: 'cursor' });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    console.warn('[clipboard-pin] 贴图失败', err);
    // 包在截图会话进行中会抛「截图会话进行中…」：翻译成用户能照着做的提示
    if (/会话/.test(raw)) {
      return fail('当前截图会话尚未结束，无法贴图，请完成或取消后重试');
    }
    return fail(`贴图失败：${raw}`, 'danger');
  }

  const notes: string[] = [];
  if (animated) notes.push('动图只取首帧');
  if (oversized) notes.push(`已缩小为 ${outSize.width} × ${outSize.height}`);
  if (notes.length > 0) {
    return { ok: true, tone: 'warning', message: `已从剪贴板贴到桌面（${notes.join('，')}）` };
  }
  return { ok: true, tone: 'success', message: '已从剪贴板贴到桌面' };
}
