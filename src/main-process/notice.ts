import { BrowserWindow } from 'electron';
import { CH } from '../shared/channels';
import type { AppNoticePayload } from '../shared/types';

/**
 * 应用级提示（历史写入失败等）的统一出口。
 * 广播给所有窗口的渲染端显示在 status 区；错误且当前没有可见的自家窗口时，
 * 通过 hooks 让 HUD 面板弹出来承载错误文案（不能让失败只落在看不见的窗口里）。
 */
export interface NoticeHooks {
  /** 弹出主面板（HUD）展示提示 */
  reveal: () => void;
  /** 当前是否有可见的主面板或历史窗口（能看到提示的窗口） */
  hasVisibleWindow: () => boolean;
}

let hooks: NoticeHooks | null = null;

export function setNoticeHooks(next: NoticeHooks): void {
  hooks = next;
}

export function notifyAppNotice(payload: AppNoticePayload): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      win.webContents.send(CH.appNotice, payload);
    } catch {
      // 窗口正在销毁：忽略
    }
  }
  if (payload.level === 'error' && hooks && !hooks.hasVisibleWindow()) {
    hooks.reveal();
  }
}
