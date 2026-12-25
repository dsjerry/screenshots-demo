import type { RecordBudgetInfo, RecordStopReason } from './types';

/**
 * 录制容量预算 —— **纯逻辑**（主进程闸门、控制条提示、验证脚本共用）。
 *
 * 为什么按原始帧字节数做预算：录制的每一帧都是整屏裁剪出来的 RGBA 位图，
 * 控制条队列里存一份、编码时再渲染一份拷贝、量化/封装还会各占一份，
 * 实测（Apple M6 / 16 GiB，Node 模拟控制条 encodeGifBytes 管线）峰值约为
 * 原始帧字节数的 **2.5–2.7 倍**（1080p 60 帧：474.6 MiB 原始 → 1189 MiB
 * 峰值增量；720p 60 帧：210.9 MiB → 564 MiB）。加上 Electron 渲染进程的
 * 画布 backing、IPC 结构化克隆与 GC 余量，按 **≈ 3.5 倍** 估算。
 *
 * 选 768 MiB 原始帧预算：1080p（7.91 MiB/帧）≈ 97 帧 ≈ 9.7 秒，
 * 720p ≈ 218 帧 ≈ 21.8 秒，480×360 ≈ 1200 帧（帧数上限）≈ 120 秒 ——
 * 第一版接受更短、但**可预测**的时长；大选区在控制条上直接给出预计秒数
 * 与缩小选区的建议，不再静默丢开头。
 */
export const RECORD_FPS = 10;
export const RECORD_MAX_RAW_BYTES = 768 * 1024 * 1024;
export const RECORD_MAX_FRAMES = 1200;
export const RECORD_MAX_DURATION_MS = 120_000;
/** 达到该比例提示「即将达到容量上限」 */
export const RECORD_NEAR_LIMIT_RATIO = 0.8;
/** 预计容量低于该值时，控制条给出缩小选区的建议 */
export const RECORD_SHORT_CAPACITY_MS = 15_000;

export interface RecordBudgetLimits {
  maxBytes: number;
  maxFrames: number;
  maxDurationMs: number;
  fps: number;
}

const DEFAULT_LIMITS: RecordBudgetLimits = {
  maxBytes: RECORD_MAX_RAW_BYTES,
  maxFrames: RECORD_MAX_FRAMES,
  maxDurationMs: RECORD_MAX_DURATION_MS,
  fps: RECORD_FPS,
};

/** 单帧原始 RGBA 字节数（物理像素，宽 × 高 × 4） */
export function frameBytesFor(width: number, height: number): number {
  return Math.max(1, Math.round(width)) * Math.max(1, Math.round(height)) * 4;
}

/** 按实际像素数算出一场录制的预算（开始前算好，主进程逐帧闸门用） */
export function computeRecordBudget(frameBytes: number, limits: Partial<RecordBudgetLimits> = {}): RecordBudgetInfo {
  const merged: RecordBudgetLimits = { ...DEFAULT_LIMITS, ...limits };
  const safeFrameBytes = Math.max(1, Math.round(frameBytes));
  const capacityFrames = Math.max(0, Math.min(merged.maxFrames, Math.floor(merged.maxBytes / safeFrameBytes)));
  const estimatedMs = Math.max(0, Math.min(merged.maxDurationMs, Math.round((capacityFrames * 1000) / merged.fps)));
  return {
    frameBytes: safeFrameBytes,
    maxBytes: merged.maxBytes,
    maxFrames: merged.maxFrames,
    maxDurationMs: merged.maxDurationMs,
    capacityFrames,
    estimatedFrames: capacityFrames,
    estimatedMs,
  };
}

export type BudgetStopReason = Extract<RecordStopReason, 'budget-bytes' | 'budget-frames' | 'budget-duration'>;

export interface BudgetGate {
  allowed: boolean;
  /** 不允许时的停止原因 */
  reason?: BudgetStopReason;
  /** 距离下一条限额还剩多少毫秒（按帧率折算，80% 提示用） */
  remainingMs: number;
  /** 当前占用比例（0–1） */
  ratio: number;
}

/** 帧数上限是否由字节预算而不是帧数上限决定（用于区分停止原因） */
function bytesLimited(budget: RecordBudgetInfo): boolean {
  const byBytes = Math.floor(budget.maxBytes / Math.max(1, budget.frameBytes));
  return byBytes < budget.maxFrames;
}

/** 当前预算占用比例（字节 / 帧数 / 时长三者取最大） */
export function budgetUsageRatio(budget: RecordBudgetInfo, framesSent: number, elapsedMs: number): number {
  const frames = Math.max(0, framesSent);
  const ratios = [
    (frames * budget.frameBytes) / Math.max(1, budget.maxBytes),
    frames / Math.max(1, budget.maxFrames),
    Math.max(0, elapsedMs) / Math.max(1, budget.maxDurationMs),
  ];
  return Math.max(...ratios);
}

export function isNearLimit(budget: RecordBudgetInfo, framesSent: number, elapsedMs: number): boolean {
  return budgetUsageRatio(budget, framesSent, elapsedMs) >= RECORD_NEAR_LIMIT_RATIO;
}

/**
 * 发送下一帧之前的闸门：**预留在途帧空间**。
 *
 * `inFlight` 是已开始抓取但还没计入 `framesSent` 的帧数（主进程的 `busy`）。
 * 检查时把在途帧一起算进去，避免「上一帧还在路上，下一帧又放行」导致超发。
 */
export function checkRecordBudget(
  budget: RecordBudgetInfo,
  framesSent: number,
  elapsedMs: number,
  inFlight = 0,
  fps: number = RECORD_FPS,
): BudgetGate {
  const pending = Math.max(0, Math.round(inFlight));
  const ratio = budgetUsageRatio(budget, framesSent, elapsedMs);
  if (elapsedMs >= budget.maxDurationMs) {
    return { allowed: false, reason: 'budget-duration', remainingMs: 0, ratio };
  }
  const committed = Math.max(0, framesSent) + pending;
  if (committed >= budget.capacityFrames) {
    return {
      allowed: false,
      reason: bytesLimited(budget) ? 'budget-bytes' : 'budget-frames',
      remainingMs: 0,
      ratio,
    };
  }
  const remainingFrames = budget.capacityFrames - committed;
  const remainingMs = Math.max(
    0,
    Math.min(budget.maxDurationMs - elapsedMs, Math.round((remainingFrames * 1000) / Math.max(1, fps))),
  );
  return { allowed: true, remainingMs, ratio };
}

/** 预计容量偏小时的缩小选区建议（正常容量返回 null） */
export function capacityAdvice(budget: RecordBudgetInfo): string | null {
  if (budget.estimatedMs > RECORD_SHORT_CAPACITY_MS) return null;
  const seconds = Math.max(1, Math.round(budget.estimatedMs / 1000));
  return `预计仅可录 ${seconds} 秒，缩小选区可延长`;
}

/**
 * 有效录制时长（毫秒）：暂停期间冻结。
 *
 * 帧的 `at`、标注快照与点击涟漪的时间戳全部用它 —— 暂停时间同时从画面与
 * 标注时间轴扣除，恢复后的帧不会把暂停时长算进去。
 */
export function effectiveElapsedMs(startedAt: number, pausedAt: number, pausedTotal: number, now: number): number {
  const cursor = pausedAt > 0 ? pausedAt : now;
  return Math.max(0, Math.round(cursor - startedAt - pausedTotal));
}

/** 实际保留时段：首帧时刻 → 末帧时刻 + 一个帧间隔（暂停时间已从 at 里扣除） */
export function retainedSpan(
  frames: readonly { at: number }[],
  fps: number = RECORD_FPS,
): { startMs: number; endMs: number; durationMs: number } {
  if (frames.length === 0) return { startMs: 0, endMs: 0, durationMs: 0 };
  const sorted = frames.map((f) => Math.round(f.at)).sort((a, b) => a - b);
  const startMs = Math.max(0, sorted[0]);
  const endMs = Math.max(startMs, sorted[sorted.length - 1]) + Math.round(1000 / Math.max(1, fps));
  return { startMs, endMs, durationMs: endMs - startMs };
}

/** 停止原因的中文说明（结果页显示；提前停止必须有可见原因） */
export function stopReasonLabel(reason: RecordStopReason | undefined): string {
  switch (reason) {
    case 'budget-bytes':
      return '达到容量上限';
    case 'budget-frames':
      return '达到帧数上限';
    case 'budget-duration':
      return '达到时长上限';
    case 'display-lost':
      return '显示器已断开';
    case 'capture-failed':
      return '连续抓帧失败';
    case 'user':
    default:
      return '手动停止';
  }
}
