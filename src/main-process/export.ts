import { app, BrowserWindow, clipboard, ClipboardItem, dialog, nativeImage } from 'electron';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { toBlob } from 'electron-snip/utils';
import type { SaveFormat } from '../shared/types';
import { getSettings } from './settings';
import { notifyAppNotice } from './notice';

/** 导出动作成功后记入历史；失败单独提示用户，不吞掉 pushHistory 的结果。 */
async function recordHistory(png: Uint8Array, sourceApp: string | undefined, actionLabel: string): Promise<void> {
  const { pushHistory } = await import('./history');
  const result = await pushHistory(png, sourceApp);
  if (!result.ok) {
    notifyAppNotice({
      level: 'error',
      message: `${actionLabel}，历史保存失败：${result.error ?? '未知错误'}`,
    });
  }
}

/** 复制图片到剪贴板，并记入截图历史（按保留策略决定是否真正落盘）。 */
export async function copyPng(png: Uint8Array, sourceApp?: string): Promise<void> {
  if (png.byteLength === 0) throw new Error('图片数据为空');
  await clipboard.write([new ClipboardItem({ 'image/png': toBlob(png, 'image/png') })]);
  // 用户已经拿到图片，历史失败不回滚复制，但要单独提示
  await recordHistory(png, sourceApp, '图片已复制');
}

/** 写入剪贴板文本（放大镜的复制颜色值）。 */
export async function copyText(text: string): Promise<void> {
  if (!text) throw new Error('文本为空');
  clipboard.writeText(text);
}

export interface SavePngOptions {
  /**
   * 「来自历史」来源标志：历史窗口的另存只是把原图导出到用户选择的位置，
   * 不重复写入历史（不新增记录，原条目保留）。
   */
  fromHistory?: boolean;
}

export async function savePng(
  win: BrowserWindow | null,
  png: Uint8Array,
  suggestedName: string,
  sourceApp?: string,
  options: SavePngOptions = {},
): Promise<string | null> {
  // 只有**可见**的置顶窗口才需要先降级（否则对话框被它盖住）；
  // 顺带也别动隐藏窗口的层级 —— 遮罩是 screen-saver，降完再恢复成
  // floating 的话，下次复用就压不住任务栏了。
  const owner = win && !win.isDestroyed() && win.isVisible() ? win : null;
  const wasOnTop = !!owner && owner.isAlwaysOnTop();
  if (owner && wasOnTop) owner.setAlwaysOnTop(false);
  try {
    const settings = await getSettings();
    const opts = {
      title: '保存截图',
      defaultPath: path.join(settings.saveDir || app.getPath('pictures'), suggestedName),
      filters: [
        { name: 'PNG 图片', extensions: ['png'] },
        { name: 'JPEG 图片', extensions: ['jpg', 'jpeg'] },
      ],
    };
    const { canceled, filePath } = owner ? await dialog.showSaveDialog(owner, opts) : await dialog.showSaveDialog(opts);
    if (canceled || !filePath) return null;
    let data: Buffer = Buffer.from(png);
    let target = filePath;
    if (/\.jpe?g$/i.test(target)) {
      // JPG 走原生编码器（PNG 保存原始字节，避免重编码损失）
      data = nativeImage.createFromBuffer(data).toJPEG(92);
    } else if (!/\.png$/i.test(target)) {
      target += '.png';
    }
    await fs.writeFile(target, data);
    // 保存成功后把文件路径放进剪贴板，方便直接粘贴分享
    clipboard.writeText(target);
    if (!options.fromHistory) {
      await recordHistory(png, sourceApp, '图片已保存');
    }
    return target;
  } finally {
    if (owner && wasOnTop) owner.setAlwaysOnTop(true, 'floating');
  }
}

/** 默认文件名 snip_YYYY-MM-DD_HH-mm-ss-SSS.png（毫秒级，同秒多次保存不互相覆盖） */
export function defaultSnipName(format: SaveFormat = 'png'): string {
  const now = new Date();
  const p = (n: number) => String(n).padStart(2, '0');
  const ms = String(now.getMilliseconds()).padStart(3, '0');
  return (
    `snip_${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}` +
    `_${p(now.getHours())}-${p(now.getMinutes())}-${p(now.getSeconds())}-${ms}.${format}`
  );
}
