import { createIcon } from './icons';
import type { IconName } from './icons';

/**
 * 动作附近的反馈控制器（HUD 与历史窗口共用）。
 *
 * - 成功 2 秒后淡出（提示要能看见，但不能长久占位）；
 * - 错误 / 警告保留到下一次操作（新动作先 clear，不会自己消失）；
 * - 空内容不占高度（配合 `ui.css` 的 `.ui-feedback:empty`）。
 */
export type FeedbackTone = 'info' | 'success' | 'warning' | 'danger';

export interface Feedback {
  set(message: string, tone?: FeedbackTone): void;
  clear(): void;
  tone(): FeedbackTone | null;
  text(): string;
}

const TONE_ICON: Record<FeedbackTone, IconName> = {
  info: 'info',
  success: 'circleCheck',
  warning: 'alertTriangle',
  danger: 'circleAlert',
};

/** 成功提示停留时长（毫秒） */
export const SUCCESS_FADE_MS = 2000;
/** 淡出过渡时长（与 ui.css 的 --motion-page 对齐） */
const FADE_MS = 200;

export function createFeedback(el: HTMLElement): Feedback {
  let tone: FeedbackTone | null = null;
  let text = '';
  let timer: number | null = null;

  const killTimer = (): void => {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  };

  const reset = (): void => {
    killTimer();
    el.replaceChildren();
    el.classList.remove('is-fading');
    delete el.dataset.tone;
    tone = null;
    text = '';
  };

  return {
    set(message, nextTone = 'info') {
      killTimer();
      tone = nextTone;
      text = message;
      el.classList.remove('is-fading');
      el.dataset.tone = nextTone;
      el.replaceChildren(createIcon(TONE_ICON[nextTone]), document.createTextNode(message));
      if (nextTone === 'success') {
        timer = window.setTimeout(() => {
          timer = null;
          el.classList.add('is-fading');
          timer = window.setTimeout(reset, FADE_MS);
        }, SUCCESS_FADE_MS);
      }
    },
    clear: reset,
    tone: () => tone,
    text: () => text,
  };
}
