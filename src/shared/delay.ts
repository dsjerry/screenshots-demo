import type { DelayStatePayload } from './types';

/**
 * 延迟截图的状态机（纯逻辑，不依赖 Electron，便于单独验证）。
 *
 * 设计要点：
 * - **单一截止时间 + 任务编号**：同一时刻只允许一个等待中的任务；再次选择延迟会
 *   替换旧任务、递增编号。旧 timer 的回调即使晚到，也因编号不匹配被忽略；
 * - **到期重新检查忙碌**：到点时再问一次宿主有没有活动会话（截图 / 录制），
 *   忙就取消并说明原因，绝不抢会话；
 * - **休眠错过截止时间**：系统休眠会冻结 / 推迟 timer，唤醒瞬间如果照常抓屏，
 *   用户会看到一张完全意料之外的遮罩 —— 迟到超过宽限期就放弃并提示重新开始。
 */

/** 触发时比截止时间晚超过该毫秒数，就认为电脑休眠错过了倒计时 */
export const DELAY_MISSED_GRACE_MS = 2000;

/** 休眠错过倒计时的固定文案（主进程与验证脚本共用） */
export const DELAY_MISSED_MESSAGE = '电脑休眠错过了倒计时，请重新开始';

/** 时间与定时器的最小抽象：测试用假时钟替换 */
export interface DelayClock {
  now(): number;
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const defaultClock: DelayClock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export type DelayAbortReason = 'busy' | 'missed';

export interface DelaySchedulerDeps {
  clock?: DelayClock;
  /** 到期时检查是否有活动会话：返回原因字符串表示忙，null 表示可以截图 */
  busyReason?: () => string | null;
  /** 状态变化（开始 / 替换 / 取消 / 到期清除）；null 表示当前无任务 */
  onChange?: (state: DelayStatePayload | null) => void;
  /** 到期且不忙：真正触发截图 */
  onFire?: () => void;
  /** 到期但被取消：busy 用宿主给的原因，missed 用固定文案 */
  onAbort?: (reason: DelayAbortReason, detail: string) => void;
}

interface DelayTask {
  id: number;
  deadline: number;
  totalMs: number;
  handle: unknown;
}

export class DelayScheduler {
  private readonly clock: DelayClock;
  private readonly deps: DelaySchedulerDeps;
  private task: DelayTask | null = null;
  private seq = 0;

  constructor(deps: DelaySchedulerDeps = {}) {
    this.deps = deps;
    this.clock = deps.clock ?? defaultClock;
  }

  /** 设置（或替换）延迟任务，返回新任务的快照 */
  schedule(totalMs: number): DelayStatePayload {
    const ms = Math.max(0, Math.round(totalMs));
    if (this.task) this.clock.clearTimeout(this.task.handle);
    const id = ++this.seq;
    const deadline = this.clock.now() + ms;
    const handle = this.clock.setTimeout(() => this.handleDue(id), ms);
    this.task = { id, deadline, totalMs: ms, handle };
    const snapshot = this.snapshot();
    if (snapshot) this.deps.onChange?.(snapshot);
    return snapshot as DelayStatePayload;
  }

  /**
   * 取消当前任务。传入 expectedId 时只在编号匹配时取消 ——
   * 渲染端 / 托盘拿着过期的任务编号来取消，不能把新任务误杀。
   */
  cancel(expectedId?: number): boolean {
    const task = this.task;
    if (!task) return false;
    if (expectedId !== undefined && expectedId !== task.id) return false;
    this.clock.clearTimeout(task.handle);
    this.task = null;
    this.deps.onChange?.(null);
    return true;
  }

  /** 当前状态快照（按当前时钟算剩余时间）；无任务返回 null */
  snapshot(): DelayStatePayload | null {
    const task = this.task;
    if (!task) return null;
    return {
      taskId: task.id,
      remainingMs: Math.max(0, task.deadline - this.clock.now()),
      totalMs: task.totalMs,
    };
  }

  /** 进程退出：只清掉定时器与内部状态，不再触发任何回调 */
  dispose(): void {
    if (!this.task) return;
    this.clock.clearTimeout(this.task.handle);
    this.task = null;
  }

  /** timer 回调：先校验任务编号，旧 timer 晚到直接丢弃 */
  private handleDue(id: number): void {
    const task = this.task;
    if (!task || task.id !== id) return;
    this.task = null;
    const lateBy = this.clock.now() - task.deadline;
    this.deps.onChange?.(null);
    if (lateBy > DELAY_MISSED_GRACE_MS) {
      this.deps.onAbort?.('missed', DELAY_MISSED_MESSAGE);
      return;
    }
    const busy = this.deps.busyReason?.() ?? null;
    if (busy) {
      this.deps.onAbort?.('busy', busy);
      return;
    }
    this.deps.onFire?.();
  }
}

/** 托盘菜单 / HUD 共用的倒计时文案：向上取整到秒 */
export function delaySecondsLeft(remainingMs: number): number {
  return Math.max(0, Math.ceil(remainingMs / 1000));
}
