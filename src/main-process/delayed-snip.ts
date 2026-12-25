import { DelayScheduler } from '../shared/delay';
import type { DelayAbortReason } from '../shared/delay';
import type { DelayStatePayload } from '../shared/types';

/**
 * 延迟截图的宿主侧单例（托盘「5 秒后截图」/ HUD 下拉 / 取消入口共用）。
 *
 * 真正的状态机在 `shared/delay.ts`（纯逻辑）；这里只负责把它接到应用的
 * 副作用上：广播倒计时状态、到期触发截图、到期遇忙 / 休眠错过时给出提示。
 * 抽成独立模块是为了让 main.ts / ipc.ts / snip.ts 都能清理等待中的任务，
 * 而不必互相引用。
 */

export interface DelayedSnipHooks {
  /** 状态变化（开始 / 替换 / 取消 / 到期）：主进程据此广播给 HUD */
  onChange(state: DelayStatePayload | null): void;
  /** 到期且不忙：走现有截图入口 */
  onFire(): void;
  /** 到期但被取消：给用户一个可读的原因 */
  onAbort(reason: DelayAbortReason, detail: string): void;
  /** 到期时检查有没有活动会话：返回原因表示忙，null 表示空闲 */
  busyReason(): string | null;
}

let scheduler: DelayScheduler | null = null;

export function initDelayedSnip(hooks: DelayedSnipHooks): DelayScheduler {
  scheduler = new DelayScheduler({
    busyReason: hooks.busyReason,
    onChange: hooks.onChange,
    onFire: hooks.onFire,
    onAbort: hooks.onAbort,
  });
  return scheduler;
}

function requireScheduler(): DelayScheduler {
  if (!scheduler) throw new Error('延迟截图调度器尚未初始化');
  return scheduler;
}

/** 设置或替换延迟任务（再次选择延迟会顶掉旧任务） */
export function scheduleDelayedSnip(ms: number): DelayStatePayload {
  return requireScheduler().schedule(ms);
}

/**
 * 清除等待中的延迟截图（立即截图 / 启动录制 / 用户取消 / 退出）。
 * 传 expectedId 时只在编号匹配时清除。
 */
export function cancelDelayedSnip(expectedId?: number): boolean {
  return scheduler ? scheduler.cancel(expectedId) : false;
}

export function getDelayedSnipState(): DelayStatePayload | null {
  return scheduler ? scheduler.snapshot() : null;
}

/** 退出（before-quit）：只拆定时器，不再广播也不再触发任何回调 */
export function disposeDelayedSnip(): void {
  scheduler?.dispose();
  scheduler = null;
}
