import { createToolbar, drawShape, Editor } from 'electron-snip/annotations';
import type { ToolbarAction } from 'electron-snip/annotations';
import 'electron-snip/annotations.css';
import { toClamped } from 'electron-snip/utils';
import { buildMp4 } from 'electron-snip/record/mp4';
import { encodeGif } from '../shared/gif';
import { capacityAdvice, retainedSpan, stopReasonLabel } from '../shared/record-budget';
import { truncateMiddle } from '../shared/text';
import { mountIcon } from '../shared/icons';
import { dedupeFrames, quantize } from './quantize';
import type {
  Point,
  RecordActionResult,
  RecordFormat,
  RecordFramePayload,
  RecordInkInputPayload,
  RecordPhase,
  RecordStatusPayload,
  Shape,
  ToolId,
} from '../shared/types';
import './record.css';

/**
 * 录制控制条（`#bar`）、标注层（`#ink`）与标注工具条（`#toolbar`）——
 * **同一个 renderer 入口的三个角色**。
 *
 * 角色由 URL hash 决定（见 `record-capture.ts` 的 `loadRecordPage`）：
 * - `bar`：录制期间唯一常驻可交互的自家窗口 —— 计时、暂停 / 停止 / 取消、
 *   标注开关与导出面板；
 * - `ink`：与录制区域同形的透明覆盖层，平时整窗鼠标穿透，只把标注画在画面
 *   之上（不会被录进帧 —— 独立窗口且开了内容保护）；绘制输入见下；
 * - `toolbar`：标注工具条，贴在控制条上方的独立小窗（控制条只有一条的高度，
 *   两行工具条塞不下）。只负责改笔刷和发撤销 / 清空命令 —— 真正的编辑器
 *   状态在标注层，这里全是遥控。
 *
 * 绘制输入按平台分两路（主进程 `onRecordInk` 决定）：
 * - Windows：覆盖层保持穿透，主进程轮询全局光标 + 按键状态，合成
 *   pointer 事件喂给标注层（`recorder:inkInput`）—— 边操作边标注；
 * - macOS / Linux：没有公开的全局按键查询，改为模态 —— 标注模式开启时
 *   覆盖层收真实指针事件（窗口不抢键盘焦点），「完成」后恢复穿透。
 *
 * 两个窗口都开了 `setContentProtection`，因此**不会**出现在自己的录像里 ——
 * 这也是控件能与录制区域重叠的前提。
 *
 * 编码队列：主进程按固定帧率推 RGBA 帧，这里按到达顺序收着。导出时按格式分流：
 * GIF（本地 encodeGif）、MP4（electron-snip/record/mp4 的 buildMp4）、PNG 序列
 * （`encode()`，屏幕帧 + 当时生效的标注；也是编码器不可用时的无损兜底）。
 */

const ROLE: 'bar' | 'ink' | 'toolbar' =
  location.hash === '#ink' ? 'ink' : location.hash === '#toolbar' ? 'toolbar' : 'bar';

/** 一帧录制画面（原始 RGBA，尺寸恒定） */
interface Frame {
  pixels: Uint8ClampedArray<ArrayBuffer>;
  width: number;
  height: number;
  /** 抓帧时刻（相对录制起点毫秒，主进程时钟；暂停期间冻结） */
  at: number;
}

/**
 * 待编码队列。容量由主进程的预算闸门控制（满额自动停止并进入导出页），
 * 渲染端**不再**静默丢弃最早帧 —— 那会把开头悄悄截掉。
 */
const queue: Frame[] = [];

let phase: RecordPhase = 'recording';
let elapsed = 0;
let status: RecordStatusPayload | null = null;

function fmt(ms: number): string {
  const total = Math.floor(ms / 1000);
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** 录制边框配色：与 ui.css 的 --tone-danger / --tone-warning 一致（画布读不到 CSS 变量，直接写常量） */
const BORDER_COLOR = '#ff5f57';
const BORDER_PAUSED_COLOR = '#ffd078';
const BORDER_FONT = '600 12px -apple-system, "PingFang SC", "Microsoft YaHei", "Segoe UI", sans-serif';

/**
 * 在标注层画布上画录制区域边框（贴着选区四边，全部画在画布内，不被窗口边缘裁）。
 *
 * 为什么画在标注层而不是控制条：选区确认后遮罩收起，#ink 是与录制区同形、
 * 内容保护的唯一覆盖层 —— 它永不会进导出帧（帧来自主进程抓屏）。边框在
 * `editor.renderInto()` 之后绘制，因此压在标注之上，不影响标注输入与显示。
 * 录制中只有红色细框 + 四角角标（「正在录制」由控制条红点承担，不遮画面）；
 * 暂停换虚线警告色 + 左上角「已暂停」；导出页（stopped）不画。
 */
function drawRecordBorder(ctx: CanvasRenderingContext2D, width: number, height: number, phase: RecordPhase): void {
  if (phase === 'stopped') return;
  if (width < 4 || height < 4) return;
  const paused = phase === 'paused';
  const color = paused ? BORDER_PAUSED_COLOR : BORDER_COLOR;
  const glow = paused ? 'rgba(255, 208, 120, 0.5)' : 'rgba(255, 95, 87, 0.55)';
  // 描边中心内缩 2px、线宽 2px：覆盖 1–3px，贴着选区四边又不会被窗口边缘裁
  const inset = 2;

  ctx.save();
  ctx.strokeStyle = color;
  ctx.fillStyle = color;
  ctx.lineJoin = 'miter';

  // 轻微外发光 + 2px 内描边（暂停时改虚线）
  ctx.save();
  ctx.shadowColor = glow;
  ctx.shadowBlur = 8;
  ctx.lineWidth = 2;
  ctx.lineCap = 'butt';
  if (paused) ctx.setLineDash([10, 7]);
  ctx.strokeRect(inset, inset, width - inset * 2, height - inset * 2);
  ctx.restore();

  // 四角 L 形角标（略粗，压在描边上）；小选区时缩短，避免两条边在中间叠在一起
  const c = 3;
  const corner = Math.max(
    4,
    Math.min(Math.min(Math.max(Math.min(width, height) * 0.12, 12), 24), Math.min(width, height) / 2 - c - 2),
  );
  ctx.lineWidth = 3.5;
  ctx.lineCap = 'round';
  ctx.beginPath();
  // 左上
  ctx.moveTo(c, c + corner);
  ctx.lineTo(c, c);
  ctx.lineTo(c + corner, c);
  // 右上
  ctx.moveTo(width - c - corner, c);
  ctx.lineTo(width - c, c);
  ctx.lineTo(width - c, c + corner);
  // 右下
  ctx.moveTo(width - c, height - c - corner);
  ctx.lineTo(width - c, height - c);
  ctx.lineTo(width - c - corner, height - c);
  // 左下
  ctx.moveTo(c + corner, height - c);
  ctx.lineTo(c, height - c);
  ctx.lineTo(c, height - c - corner);
  ctx.stroke();

  if (paused) {
    const label = '已暂停';
    ctx.font = BORDER_FONT;
    const padX = 8;
    const boxW = ctx.measureText(label).width + padX * 2;
    const boxH = 22;
    const bx = 10;
    const by = 10;
    ctx.fillStyle = 'rgba(18, 20, 24, 0.86)';
    ctx.beginPath();
    if (typeof ctx.roundRect === 'function') ctx.roundRect(bx, by, boxW, boxH, 6);
    else ctx.rect(bx, by, boxW, boxH);
    ctx.fill();
    ctx.fillStyle = color;
    ctx.textBaseline = 'middle';
    ctx.fillText(label, bx + padX, by + boxH / 2 + 0.5);
  }
  ctx.restore();
}

// ============================================================== 标注层窗口

/**
 * 标注层：一张透明画布 + 真正的标注引擎（与遮罩同一份 `Editor`）。
 *
 * Windows：本窗口整窗穿透、拿不到 `pointerdown` —— 压笔 / 移动 / 抬笔由主进程
 * 轮询全局光标驱动（合成的 pointer 事件）；macOS：标注模式开启时主进程把窗口
 * 切成收指针，真实 pointer 事件直达画布（画布的 `pointer-events` 由
 * `recorder:inkActive` 切换）。工具与属性由工具条窗口经 `recorder:brush` 下发。
 */
function startInkLayer(): void {
  // 控制条那套 UI 在本窗口没有意义：整块藏掉
  document.querySelector('.bar')?.setAttribute('hidden', '');
  document.querySelector('.result')?.setAttribute('hidden', '');
  const canvas = document.getElementById('ink') as HTMLCanvasElement;
  canvas.hidden = false;
  const textEditor = document.getElementById('text-editor') as HTMLTextAreaElement;
  const ctx = canvas.getContext('2d');

  let editor: Editor | null = null;
  let drawing = false;
  let lastPoint: Point = { x: 0, y: 0 };
  /** 上一次绘制边框时的阶段：尺寸不变时 syncCanvas 不重绘，阶段变化必须自己触发 */
  let paintedPhase: RecordPhase | null = null;

  const paint = (): void => {
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const dpr = window.devicePixelRatio || 1;
    ctx.scale(dpr, dpr);
    editor?.renderInto(ctx);
    // 标注画完再画边框（边框在标注之上）；画布 CSS 尺寸 ≡ 录制区域 DIP
    if (status) {
      // 编辑器可能改过变换 / 虚线状态：重设后再画，边框永远贴着选区四边
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.scale(dpr, dpr);
      drawRecordBorder(ctx, canvas.width / dpr, canvas.height / dpr, phase);
    }
    paintedPhase = status ? phase : null;
  };

  const syncCanvas = (): void => {
    if (!status) return;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(status.region.width));
    const h = Math.max(1, Math.round(status.region.height));
    const bw = Math.round(w * dpr);
    const bh = Math.round(h * dpr);
    if (canvas.width === bw && canvas.height === bh) return;
    canvas.width = bw;
    canvas.height = bh;
    canvas.style.width = `${w}px`;
    canvas.style.height = `${h}px`;
    paint();
  };

  window.api.recorder.status((payload) => {
    status = payload;
    phase = payload.phase;
    syncCanvas();
    // 尺寸没变时 syncCanvas 不会重绘：阶段变化（暂停 / 继续 / 停止）刷新边框
    if (paintedPhase !== phase) paint();
  });

  const pointerEvent = (point: Point, buttons: number): PointerEvent =>
    new PointerEvent('pointermove', {
      clientX: point.x,
      clientY: point.y,
      buttons,
      button: buttons ? 0 : -1,
      bubbles: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    });

  const downEvent = (point: Point): PointerEvent =>
    new PointerEvent('pointerdown', {
      clientX: point.x,
      clientY: point.y,
      buttons: 1,
      button: 0,
      bubbles: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    });

  const upEvent = (point: Point): PointerEvent =>
    new PointerEvent('pointerup', {
      clientX: point.x,
      clientY: point.y,
      buttons: 0,
      button: 0,
      bubbles: true,
      pointerId: 1,
      pointerType: 'mouse',
      isPrimary: true,
    });

  const makeEditor = (): Editor => {
    const instance = new Editor(canvas, textEditor, {
      repaint: paint,
      // 本窗口 CSS px ≡ 录制区域 DIP，与遮罩的 'css' 档一致
      coords: 'css',
      onTextEdit: () => {},
    });
    // 每次历史变化把整份快照回传主进程：导出时按时间轴把标注合进帧
    instance.onHistoryChange = () => {
      void window.api.recorder.shapes({ shapes: instance.getShapes() });
    };
    return instance;
  };

  window.api.recorder.inkInput((payload: RecordInkInputPayload) => {
    const { point, kind } = payload;
    lastPoint = point;
    if (kind === 'down') {
      editor ??= makeEditor();
      drawing = true;
      canvas.dispatchEvent(downEvent(point));
      return;
    }
    if (kind === 'move') {
      if (!drawing) return;
      canvas.dispatchEvent(pointerEvent(point, 1));
      paint();
      return;
    }
    if (kind === 'up') {
      if (!drawing) return;
      canvas.dispatchEvent(upEvent(point));
      drawing = false;
      paint();
    }
  });

  // 指针接管开关的主进程回执：mac 路径据此让画布吃得到真实点击
  window.api.recorder.inkActive(({ active }) => {
    canvas.style.pointerEvents = active ? 'auto' : 'none';
    if (!active && drawing) {
      // 模式被关掉时一笔还没画完：就地抬笔，别把草稿悬着
      canvas.dispatchEvent(upEvent(lastPoint));
      drawing = false;
      paint();
    }
  });

  // 工具 / 属性 / 历史命令由工具条窗口下发
  window.api.recorder.brush((payload) => {
    editor ??= makeEditor();
    const instance = editor;
    if (payload.cmd) {
      // 遥控：撤销 / 重做 / 清空 / 删除选中（工具条窗口的按钮与快捷键都汇到这里）
      if (payload.cmd === 'undo') instance.undo();
      else if (payload.cmd === 'redo') instance.redo();
      else if (payload.cmd === 'clear') instance.clear();
      else instance.deleteSelected();
      return;
    }
    // 值没变就别调：setTool 会清草稿与选中，每次广播都调会把正在画的笔画清掉
    if (payload.tool && instance.currentTool !== payload.tool) instance.setTool(payload.tool);
    if (payload.color && instance.colorValue !== payload.color) instance.setColor(payload.color);
    if (payload.width && instance.widthValue !== payload.width) instance.setWidth(payload.width);
    if (payload.arrowHead && instance.arrowHeadValue !== payload.arrowHead) instance.setArrowHead(payload.arrowHead);
    if (payload.fontSize && instance.fontSizeValue !== payload.fontSize) instance.setFontSize(payload.fontSize);
    if (payload.mosaicMode && instance.mosaicModeValue !== payload.mosaicMode)
      instance.setMosaicMode(payload.mosaicMode);
  });

  console.log('[record-ink] 标注层就绪');
}

// ============================================================== 控制条窗口

/**
 * 控制条：计时 + 动作 + 标注工具条 + 导出面板。
 *
 * 编码（首版是 PNG 序列）在这里做 —— 主进程是所有窗口的事件循环所在，
 * 一帧 PNG 编码卡在那里会让遮罩、托盘、录制一起停顿。
 */
function startBar(): void {
  const timeEl = document.getElementById('time') as HTMLSpanElement;
  const phaseLabelEl = document.getElementById('phase-label') as HTMLSpanElement;
  const dimsEl = document.getElementById('dims') as HTMLSpanElement;
  const hintEl = document.getElementById('hint') as HTMLSpanElement;
  const noticeEl = document.getElementById('notice') as HTMLDivElement;
  const statusEl = document.querySelector('.bar .status') as HTMLDivElement;
  const barEl = document.querySelector('.bar') as HTMLDivElement;
  const pauseBtn = document.getElementById('pause') as HTMLButtonElement;
  const zoomBtn = document.getElementById('zoom') as HTMLButtonElement;
  const stopBtn = document.getElementById('stop') as HTMLButtonElement;
  const moreBtn = document.getElementById('more') as HTMLButtonElement;
  const barMenu = document.getElementById('bar-menu') as HTMLDivElement;
  const cancelBtn = document.getElementById('cancel') as HTMLButtonElement;
  const cancelIconEl = document.getElementById('cancel-icon') as HTMLSpanElement;
  mountIcon(moreBtn, 'ellipsis');
  mountIcon(cancelIconEl, 'trash2');

  const resultEl = document.getElementById('result') as HTMLDivElement;
  const resultTitleEl = document.getElementById('result-title') as HTMLSpanElement;
  const resultInfoEl = document.getElementById('result-info') as HTMLSpanElement;
  const resultRetainedEl = document.getElementById('result-retained') as HTMLSpanElement;
  const resultMsgEl = document.getElementById('result-msg') as HTMLDivElement;
  const revealBtn = document.getElementById('reveal') as HTMLButtonElement;
  const revealIconEl = document.getElementById('reveal-icon') as HTMLSpanElement;
  mountIcon(revealIconEl, 'folderOpen');
  const formatGroup = document.getElementById('format') as HTMLDivElement;
  const formatButtons = Array.from(formatGroup.querySelectorAll<HTMLButtonElement>('.segmented-item'));
  const copyBtn = document.getElementById('copy') as HTMLButtonElement;
  const saveBtn = document.getElementById('save') as HTMLButtonElement;
  const closeBtn = document.getElementById('close') as HTMLButtonElement;

  const confirmEl = document.getElementById('confirm') as HTMLDivElement;
  const confirmTitleEl = document.getElementById('confirm-title') as HTMLDivElement;
  const confirmDescEl = document.getElementById('confirm-desc') as HTMLDivElement;
  const confirmIconEl = document.getElementById('confirm-icon') as HTMLSpanElement;
  mountIcon(confirmIconEl, 'alertTriangle');
  const confirmContinueBtn = document.getElementById('confirm-continue') as HTMLButtonElement;
  const confirmDiscardBtn = document.getElementById('confirm-discard') as HTMLButtonElement;

  // 图标按钮：静态图标先挂上，暂停 / 继续的图标随阶段在 renderStatus 里切换
  let pauseIcon: 'pause' | 'play' = 'pause';
  mountIcon(pauseBtn, 'pause');
  mountIcon(zoomBtn, 'pencil');
  mountIcon(stopBtn, 'square');

  // ---------------------------------------------------------------- 状态

  /** 标注模式开关。工具条本体在另一个窗口（`#toolbar` 角色），这里只是开关。 */
  let inking = false;
  /** 编码 / 落盘进行中：禁止重复提交、切换格式或改结果区 */
  let exporting = false;
  /** 结果区的基础信息只写一次（后续导出提示不覆盖保留时段 / 停止原因） */
  let resultRendered = false;
  /** 最近一次成功落盘的路径（「打开所在文件夹」用） */
  let lastPath: string | null = null;
  /**
   * 是否成功导出过至少一次（任意格式、任意方式，含「已复制，另存失败」——复制已成功）。
   * 成功一次后关闭出口不再弹「放弃这段录制？」确认：内容已经交付给用户了；
   * 之后换格式再导出失败也不影响这个标记（已经成功导出过一次）。
   */
  let exportedOk = false;
  /** 确认弹层是否打开 */
  let confirming = false;
  /** 打开确认弹层前的焦点：返回时归还给原控件 */
  let confirmReturnFocus: HTMLElement | null = null;
  /** 当前输出格式（自定义分段控件替代了原生 select） */
  let format: RecordFormat = 'gif';

  const FORMAT_LABEL: Record<RecordFormat, string> = {
    gif: 'GIF 动图',
    mp4: 'MP4 视频',
    'png-sequence': 'PNG 序列',
  };

  const currentFormat = (): RecordFormat => format;

  const setTone = (tone: 'info' | 'ok' | 'warn' | 'error'): void => {
    resultEl.dataset.tone = tone;
  };

  const setReveal = (target: string | null): void => {
    lastPath = target;
    revealBtn.hidden = !target;
  };

  const syncFormatUi = (): void => {
    // 分段控件：选中项高亮 + 漫游 tabindex（键盘 Tab 只停一次，方向键在组内切）
    for (const btn of formatButtons) {
      const active = btn.dataset.format === format;
      btn.classList.toggle('is-on', active);
      btn.setAttribute('aria-checked', String(active));
      btn.tabIndex = active ? 0 : -1;
    }
    const sequence = format === 'png-sequence';
    copyBtn.textContent = sequence ? '保存序列并复制目录' : '复制并另存';
    copyBtn.title = sequence
      ? '逐帧 PNG 与 frames.json 清单写入所选目录，并把目录路径复制到剪贴板'
      : '复制到剪贴板，并另存一份到设置的保存目录';
    saveBtn.title = sequence ? '把逐帧 PNG 与 frames.json 清单写入所选目录' : '弹出保存对话框';
  };

  const capacityNotice = (s: RecordStatusPayload | null): string => {
    const parts: string[] = ['仅录制单块屏幕'];
    if (s?.budget) {
      const advice = capacityAdvice(s.budget);
      if (advice) parts.push(advice);
    }
    return parts.join(' · ');
  };

  const renderStatus = (): void => {
    timeEl.textContent = fmt(elapsed);
    statusEl.classList.toggle('is-recording', phase === 'recording');
    statusEl.classList.toggle('is-paused', phase === 'paused');
    // 第一行：状态红点 + 计时；第二行：尺寸 + 帧数 / 提示（窄空间优先省略尺寸，见 record.css 容器查询）
    phaseLabelEl.textContent = phase === 'recording' ? '录制中' : phase === 'paused' ? '已暂停' : '已停止';
    dimsEl.textContent = status && status.width > 0 ? `${status.width} × ${status.height}` : '';
    if (phase === 'paused') {
      hintEl.textContent = '暂停不计入时长';
    } else if (phase === 'stopped') {
      hintEl.textContent = '录制已停止';
    } else if (status?.nearLimit) {
      const remain = Math.max(1, Math.ceil((status.remainingMs ?? 0) / 1000));
      hintEl.textContent = `即将达到容量上限（剩 ${remain} 秒）`;
    } else if ((status?.frames ?? 0) === 0) {
      hintEl.textContent = '准备录制…';
    } else {
      const cap = status?.budget ? ` · 上限 ${fmt(status.budget.estimatedMs)}` : '';
      hintEl.textContent = `${status?.frames ?? 0} 帧${cap}`;
    }
    // 说明行：单屏限制 + 预计容量偏小时的缩小选区建议
    const notice = phase === 'stopped' ? '' : capacityNotice(status);
    noticeEl.textContent = notice;
    noticeEl.hidden = notice.length === 0;
    // 图标按钮状态：暂停 / 继续图标与 title 随阶段切换，停止后全部禁用
    const paused = phase === 'paused';
    const stopped = phase === 'stopped';
    const nextIcon: 'pause' | 'play' = paused ? 'play' : 'pause';
    if (pauseIcon !== nextIcon) {
      pauseIcon = nextIcon;
      mountIcon(pauseBtn, nextIcon);
    }
    const pauseLabel = paused ? '继续录制' : '暂停录制';
    pauseBtn.classList.toggle('is-paused', paused);
    pauseBtn.title = `${pauseLabel}（Ctrl+Shift+P）`;
    pauseBtn.setAttribute('aria-label', pauseLabel);
    pauseBtn.disabled = stopped;
    zoomBtn.disabled = stopped;
    stopBtn.disabled = stopped;
    moreBtn.disabled = stopped;
  };

  window.api.recorder.status((payload) => {
    status = payload;
    phase = payload.phase;
    elapsed = payload.elapsed;
    // 首次收到状态时把分段控件同步成主进程记的格式（默认 GIF）
    if (!resultRendered && payload.format && format !== payload.format) {
      format = payload.format;
      syncFormatUi();
    }
    renderStatus();
    if (payload.phase === 'stopped') showResult();
  });

  // ---------------------------------------------------------------- 收帧

  window.api.recorder.frame((payload: RecordFramePayload) => {
    if (phase !== 'recording') return;
    // 容量由主进程预算闸门控制（满额即停）；这里不再丢弃最早帧
    queue.push({
      // ImageData 要求可转移的 ArrayBuffer（IPC 过来是 ArrayBufferLike），复制一份最稳
      pixels: toClamped(payload.pixels),
      width: payload.width,
      height: payload.height,
      at: payload.at,
    });
  });

  // ---------------------------------------------------------------- 动作

  const act = async (payload: { kind: 'pause' | 'resume' | 'stop' | 'cancel' }): Promise<void> => {
    const res = await window.api.recorder.action(payload);
    if (!res.ok && res.error) hintEl.textContent = res.error;
  };

  pauseBtn.addEventListener('click', () => void act({ kind: phase === 'paused' ? 'resume' : 'pause' }));
  stopBtn.addEventListener('click', () => void act({ kind: 'stop' }));

  // ---------------------------------------------------------- 误取消确认

  const openConfirm = (): void => {
    if (confirming) return;
    confirming = true;
    confirmReturnFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const stopped = phase === 'stopped';
    confirmTitleEl.textContent = stopped ? '放弃这段录制？' : '放弃正在进行的录制？';
    confirmDescEl.textContent = stopped
      ? '未导出的内容将丢失；也可以返回导出页再保存或复制。'
      : `已录制 ${fmt(elapsed)}，放弃后不会保留任何内容。`;
    confirmContinueBtn.textContent = stopped ? '返回导出' : '继续录制';
    // 弹层盖住了控制条与导出页：置 inert，Tab 不会跑到后面的按钮上
    barEl.inert = true;
    resultEl.inert = true;
    confirmEl.hidden = false;
    confirmContinueBtn.focus();
  };

  const closeConfirm = (restoreFocus = true): void => {
    if (!confirming) return;
    confirming = false;
    confirmEl.hidden = true;
    barEl.inert = false;
    resultEl.inert = false;
    const back = confirmReturnFocus;
    confirmReturnFocus = null;
    if (restoreFocus && back && back.isConnected && !(back instanceof HTMLButtonElement && back.disabled)) back.focus();
  };

  confirmContinueBtn.addEventListener('click', () => closeConfirm());
  confirmDiscardBtn.addEventListener('click', () => {
    // 放弃后续窗口就销毁了，不必把焦点还回去
    closeConfirm(false);
    void act({ kind: 'cancel' });
  });
  /**
   * 关闭出口（导出页「关闭」/ Esc / 系统关闭请求）的统一处理：
   * 成功导出过就直接结束录制（无内容可丢），否则弹确认。
   */
  const requestClose = (): void => {
    if (exportedOk) {
      // 直接取消会话即可，窗口销毁后不必归还焦点
      closeConfirm(false);
      void act({ kind: 'cancel' });
      return;
    }
    openConfirm();
  };

  closeBtn.addEventListener('click', () => requestClose());

  // ---------------------------------------------------------- 更多菜单
  // 「放弃录制」收在这里，避免与停止并排误触；菜单浮在控制条内（窗口只有 96px 高）
  const openBarMenu = (): void => {
    if (!barMenu.hidden) return;
    barMenu.hidden = false;
    moreBtn.setAttribute('aria-expanded', 'true');
    cancelBtn.focus();
  };

  const closeBarMenu = (restoreFocus = false): void => {
    if (barMenu.hidden) return;
    barMenu.hidden = true;
    moreBtn.setAttribute('aria-expanded', 'false');
    if (restoreFocus) moreBtn.focus();
  };

  moreBtn.addEventListener('click', () => {
    if (barMenu.hidden) openBarMenu();
    else closeBarMenu();
  });

  cancelBtn.addEventListener('click', () => {
    closeBarMenu();
    openConfirm();
  });

  // 点控制条其它位置先收菜单（不直接触发放弃，放弃仍走菜单项 + 确认弹层）
  barEl.addEventListener('pointerdown', (event) => {
    if (barMenu.hidden) return;
    const target = event.target as Node;
    if (!barMenu.contains(target) && !moreBtn.contains(target)) closeBarMenu();
  });

  // 系统关闭请求（Alt+F4 等）：主进程拦下后转到这里，同样先确认
  window.api.recorder.closeRequest(() => {
    closeBarMenu();
    requestClose();
  });

  window.addEventListener('keydown', (event) => {
    // 文字输入框在打字时不吃快捷键（与遮罩工具条同一规则）
    if (event.target instanceof HTMLTextAreaElement) return;
    const mod = event.ctrlKey || event.metaKey;
    if (event.key === 'Escape') {
      event.preventDefault();
      // 菜单 > 确认弹层 > 标注模式 > 放弃确认，逐层收
      if (!barMenu.hidden) {
        closeBarMenu(true);
        return;
      }
      if (confirming) {
        closeConfirm();
        return;
      }
      // 标注模式开着时 Esc 只退出标注，别把整段录制一起带走
      if (inking) {
        void setInking(false);
        return;
      }
      // 其余情况：成功导出过就直接结束录制，没成功导出过先弹「继续 / 放弃录制」确认
      requestClose();
      return;
    }
    if (confirming) return;
    if (mod && event.shiftKey && event.key.toLowerCase() === 'p') {
      event.preventDefault();
      pauseBtn.click();
      return;
    }
    if (mod && event.key === 'Enter') {
      event.preventDefault();
      if (phase !== 'stopped') stopBtn.click();
    }
  });

  // -------------------------------------------------------------- 实时标注

  const setInking = async (next: boolean): Promise<void> => {
    inking = next;
    zoomBtn.classList.toggle('is-on', inking);
    zoomBtn.setAttribute('aria-pressed', String(inking));
    await window.api.recorder.ink(next);
  };

  // 工具条窗口的「完成」也会关标注：主进程回发开关状态，这里跟着收敛
  window.api.recorder.inkActive(({ active }) => {
    inking = active;
    zoomBtn.classList.toggle('is-on', active);
    zoomBtn.setAttribute('aria-pressed', String(active));
  });

  zoomBtn.addEventListener('click', () => void setInking(!inking));

  // ------------------------------------------------------------------ 导出

  const showResult = (): void => {
    resultEl.hidden = false;
    closeBarMenu();
    if (inking) void setInking(false);
    if (resultRendered) return;
    resultRendered = true;
    const frames = queue.length;
    const span = retainedSpan(queue);
    const dims = status && status.width > 0 ? `${status.width} × ${status.height}` : '';
    resultTitleEl.textContent = '录制完成';
    // 标题行：时长 · 帧数 · 尺寸；保留时段与停止原因在下一行
    resultInfoEl.textContent = [fmt(elapsed), `${frames} 帧`, dims].filter(Boolean).join(' · ');
    resultInfoEl.title = `时长 ${fmt(elapsed)}，共 ${frames} 帧${dims ? `，${dims} 像素` : ''}`;
    const reason = stopReasonLabel(status?.stopReason);
    resultRetainedEl.textContent = `保留 ${fmt(span.startMs)}–${fmt(span.endMs)} · ${reason}`;
    resultRetainedEl.title = `实际保留 ${span.startMs}–${span.endMs} 毫秒，停止原因：${reason}`;
    syncFormatUi();
    setReveal(null);
    if (frames === 0) {
      setTone('error');
      resultMsgEl.textContent = '没有采集到任何帧，无法导出。';
      copyBtn.disabled = true;
      saveBtn.disabled = true;
      closeBtn.focus({ preventScroll: true });
      return;
    }
    if (status?.stopReason && status.stopReason !== 'user') {
      setTone('warn');
      resultMsgEl.textContent = `已自动停止（${reason}），已保留的内容仍可导出。`;
    } else {
      setTone('info');
      resultMsgEl.textContent = '选择格式后复制或保存。';
    }
    // 导出页弹出后把焦点放到主操作上，键盘直接可用
    copyBtn.focus({ preventScroll: true });
  };

  /**
   * 一帧 RGBA 画进离屏画布，叠上**当时生效**的标注。
   *
   * 标注坐标是录制区域 DIP（与标注层同一空间），帧是物理像素 —— 按宽度比值
   * 缩放 ctx 后再画，retina 屏上才不会缩成一角。
   */
  const frameCanvas = (frame: Frame, shapes: Shape[], scale: number): HTMLCanvasElement => {
    const canvas = document.createElement('canvas');
    canvas.width = frame.width;
    canvas.height = frame.height;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      ctx.putImageData(new ImageData(frame.pixels, frame.width, frame.height), 0, 0);
      ctx.scale(scale, scale);
      for (const shape of shapes) drawShape(ctx, shape);
    }
    return canvas;
  };

  const canvasToPng = async (canvas: HTMLCanvasElement): Promise<Uint8Array> => {
    const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('导出 PNG 失败');
    return new Uint8Array(await blob.arrayBuffer());
  };

  /**
   * PNG 序列编码：每帧逐张编成 PNG 交给主进程落盘（写 frames.json 清单）。
   *
   * GIF / MP4 已各自接入（encodeGifBytes / encodeMp4Bytes）；这条路径保留，
   * 一是完整无损、任何环境都可用，二是「帧序列 + 标注时间轴」的原始形态
   * 方便逐帧排查合成问题。
   */
  const encode = async (): Promise<Uint8Array[]> => {
    if (queue.length === 0) throw new Error('没有采集到任何帧');
    const timeline = await window.api.recorder.timeline();
    if (!timeline) throw new Error('录制会话已结束，无法导出');
    // 标注快照按帧时刻取「已生效的最新一份」：第 5 秒画的箭头不该出现在前 5 秒
    const snapshots = timeline.snapshots;
    const scale = timeline.region.width > 0 ? queue[0].width / timeline.region.width : 1;
    const files: Uint8Array[] = [];
    let si = -1; // 当前帧之前最新快照的下标（-1 = 该帧时刻还没有任何标注）
    for (const frame of queue) {
      while (si + 1 < snapshots.length && snapshots[si + 1].at <= frame.at) si += 1;
      const shapes = si >= 0 ? snapshots[si].shapes : [];
      files.push(await canvasToPng(frameCanvas(frame, shapes, scale)));
      // 编码是 CPU 活，让出一拍，别把控制条的计时显示整个卡死
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    return files;
  };

  /**
   * 把队列里的帧编成 GIF。
   *
   * 三步：① 每帧叠上「那一刻已生效的标注」画进画布 → ② 全片共用一套调色板
   * 量化（`quantize.ts`）→ ③ 合并连续相同帧再交给 `encodeGif`。
   *
   * 中间要 yield 给事件循环：量化 + 编码是纯 CPU 活，一口气跑会把控制条
   * （含计时显示与「正在导出」提示）冻住，看起来像卡死。
   */
  const encodeGifBytes = async (): Promise<Uint8Array> => {
    if (queue.length === 0) throw new Error('没有采集到任何帧');
    const timeline = await window.api.recorder.timeline();
    if (!timeline) throw new Error('录制会话已结束，无法导出');
    const snapshots = timeline.snapshots;
    const scale = timeline.region.width > 0 ? queue[0].width / timeline.region.width : 1;

    // ① 逐帧渲染成 RGBA（含当时的标注）
    const width = queue[0].width;
    const height = queue[0].height;
    const pixels: Uint8ClampedArray<ArrayBuffer>[] = [];
    const intervals: number[] = [];
    let si = -1;
    for (let i = 0; i < queue.length; i++) {
      const frame = queue[i];
      while (si + 1 < snapshots.length && snapshots[si + 1].at <= frame.at) si += 1;
      const shapes = si >= 0 ? snapshots[si].shapes : [];
      const canvas = frameCanvas(frame, shapes, scale);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('无法读取画布像素');
      pixels.push(toClamped(new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer)));
      // 帧间隔取「下一帧时刻 - 本帧时刻」，最后一帧沿用一个平均间隔
      const next = queue[i + 1];
      intervals.push(next ? Math.max(10, next.at - frame.at) : 100);
      if (i % 10 === 0) {
        resultMsgEl.textContent = `正在渲染帧（${i + 1}/${queue.length}）…`;
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    resultMsgEl.textContent = '正在量化颜色…';
    await new Promise((resolve) => setTimeout(resolve, 0));
    const quantized = quantize(pixels, width, height, 256);
    const merged = dedupeFrames(quantized.frames, intervals);

    resultMsgEl.textContent = `正在编码 GIF（${merged.length} 帧）…`;
    await new Promise((resolve) => setTimeout(resolve, 0));
    const gif = encodeGif(width, height, { size: quantized.size, rgb: quantized.rgb }, merged);
    return new Uint8Array(gif.buffer, gif.byteOffset, gif.byteLength);
  };

  /**
   * 把队列里的帧编成 MP4（编码器来自 electron-snip/record/mp4）。
   *
   * 与 GIF 同一预处理：每帧叠上「那一刻已生效的标注」再交给编码器 —— 但不
   * 合并相同帧（H.264 帧间压缩本来就几乎不占体积，合并只会让时间戳跳变）。
   */
  const encodeMp4Bytes = async (): Promise<Uint8Array> => {
    if (queue.length === 0) throw new Error('没有采集到任何帧');
    const timeline = await window.api.recorder.timeline();
    if (!timeline) throw new Error('录制会话已结束，无法导出');
    const snapshots = timeline.snapshots;
    const scale = timeline.region.width > 0 ? queue[0].width / timeline.region.width : 1;
    const width = queue[0].width;
    const height = queue[0].height;

    const frames: { pixels: Uint8ClampedArray<ArrayBuffer>; at: number }[] = [];
    let si = -1;
    for (let i = 0; i < queue.length; i++) {
      const frame = queue[i];
      while (si + 1 < snapshots.length && snapshots[si + 1].at <= frame.at) si += 1;
      const shapes = si >= 0 ? snapshots[si].shapes : [];
      const canvas = frameCanvas(frame, shapes, scale);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) throw new Error('无法读取画布像素');
      frames.push({
        pixels: toClamped(new Uint8Array(ctx.getImageData(0, 0, width, height).data.buffer)),
        at: frame.at,
      });
      if (i % 10 === 0) {
        resultMsgEl.textContent = `正在渲染帧（${i + 1}/${queue.length}）…`;
        // 与 GIF 同一理由：渲染 + 编码是 CPU 活，让出一拍保住控制条的计时显示
        await new Promise((resolve) => setTimeout(resolve, 0));
      }
    }

    resultMsgEl.textContent = '正在编码 MP4…';
    await new Promise((resolve) => setTimeout(resolve, 0));
    // 最后一帧的显示时长沿用 GIF 的口径：平均帧间隔
    const endAt = frames[frames.length - 1].at + 100;
    return await buildMp4(width, height, frames, endAt);
  };

  /** 编码失败时列出其它可用格式（MP4 需 WebCodecs，不可用时不再推荐） */
  const alternativeFormats = (format: RecordFormat): string => {
    const list: RecordFormat[] = (['gif', 'mp4', 'png-sequence'] as RecordFormat[]).filter(
      (f) => f !== format && (f !== 'mp4' || typeof VideoEncoder !== 'undefined'),
    );
    return list.map((f) => FORMAT_LABEL[f]).join(' 或 ');
  };

  const setExportBusy = (busy: boolean): void => {
    // 编码中锁定格式切换（分段按钮禁用，selectFormat 里再兜一层）
    for (const btn of formatButtons) btn.disabled = busy;
    copyBtn.disabled = busy || queue.length === 0;
    saveBtn.disabled = busy || queue.length === 0;
  };

  /** 展示导出结果（复制 / 保存 / PNG 序列语义分流，落盘失败但复制成功如实提示） */
  const applyExportResult = (kind: 'copy' | 'save', format: RecordFormat, res: RecordActionResult): void => {
    if (res.canceled) {
      // 用户自己取消了保存对话框：不是错误，内容仍在内存里，允许重试
      setTone('warn');
      resultMsgEl.textContent = '已取消保存，录制内容仍保留在内存中，可重新点击保存或复制重试。';
      resultMsgEl.title = '';
      return;
    }
    if (!res.ok) throw new Error(res.error ?? '导出失败');
    // 走到这里说明导出成功（含「已复制，另存失败」——复制已成功）：
    // 内容已交付给用户，之后的关闭不再弹「放弃这段录制？」确认
    exportedOk = true;
    const path = res.path ? truncateMiddle(res.path, 46) : '';
    resultMsgEl.title = res.path ?? '';
    if (format === 'png-sequence') {
      setTone('ok');
      const count = res.frames ?? queue.length;
      resultMsgEl.textContent = `已生成 ${count} 帧 PNG 与 frames.json 清单，并复制目录：${path}`;
      setReveal(res.path ?? null);
      return;
    }
    if (kind === 'copy') {
      if (res.saved === false) {
        // 复制成功但另存失败：保留剪贴板结果，明确说明另存失败
        setTone('warn');
        resultMsgEl.textContent = '已复制，另存失败：复制已进剪贴板，写入保存目录失败（请检查目录权限或磁盘空间）。';
        setReveal(null);
      } else {
        setTone('ok');
        resultMsgEl.textContent = `已复制并另存：${path}`;
        setReveal(res.path ?? null);
      }
      return;
    }
    setTone('ok');
    resultMsgEl.textContent = `已保存：${path}`;
    setReveal(res.path ?? null);
  };

  const exportRecording = async (kind: 'copy' | 'save'): Promise<void> => {
    if (exporting) return;
    exporting = true;
    setExportBusy(true);
    const format = currentFormat();
    const label = FORMAT_LABEL[format];
    setTone('info');
    resultMsgEl.title = '';
    resultMsgEl.textContent = format === 'png-sequence' ? '正在生成帧文件…' : `正在编码 ${label}…`;
    try {
      if (format === 'mp4' && typeof VideoEncoder === 'undefined') {
        throw new Error('当前环境不支持 MP4 编码');
      }
      const res =
        format === 'gif'
          ? await window.api.recorder.export({ kind, format, data: await encodeGifBytes() })
          : format === 'mp4'
            ? await window.api.recorder.export({ kind, format, data: await encodeMp4Bytes() })
            : await window.api.recorder.export({ kind, format: 'png-sequence', files: await encode() });
      applyExportResult(kind, format, res);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const others = alternativeFormats(format);
      setTone('error');
      resultMsgEl.textContent = `${label} 导出失败：${message}${others ? `。可改用 ${others} 重试` : ''}`;
      resultMsgEl.title = message;
    } finally {
      exporting = false;
      setExportBusy(false);
      if (queue.length === 0) {
        copyBtn.disabled = true;
        saveBtn.disabled = true;
      }
    }
  };

  copyBtn.addEventListener('click', () => void exportRecording('copy'));
  saveBtn.addEventListener('click', () => void exportRecording('save'));
  revealBtn.addEventListener('click', () => {
    if (!lastPath) return;
    void window.api.recorder.reveal(lastPath).then((res) => {
      if (!res.ok && res.error) {
        setTone('error');
        resultMsgEl.textContent = `打开所在文件夹失败：${res.error}`;
      }
    });
  });

  /** 切换输出格式（点击或方向键）；编码中禁止切换，焦点跟随选中项 */
  const selectFormat = (next: RecordFormat, focusButton = false): void => {
    if (exporting) return;
    if (next !== format) {
      format = next;
      syncFormatUi();
      setTone('info');
      resultMsgEl.textContent = `已选择 ${FORMAT_LABEL[format]}，点击复制或保存开始导出。`;
      resultMsgEl.title = '';
      void window.api.recorder.format({ format });
    }
    if (focusButton) formatButtons.find((btn) => btn.dataset.format === format)?.focus();
  };

  for (const btn of formatButtons) {
    btn.addEventListener('click', () => selectFormat(btn.dataset.format as RecordFormat));
  }

  // 分段控件键盘：方向键在格式间循环，Home / End 跳首尾（Enter / Space 走按钮默认 click）
  formatGroup.addEventListener('keydown', (event) => {
    const keys = ['ArrowRight', 'ArrowDown', 'ArrowLeft', 'ArrowUp', 'Home', 'End'];
    if (!keys.includes(event.key)) return;
    event.preventDefault();
    if (exporting) return;
    const current = Math.max(
      0,
      formatButtons.findIndex((btn) => btn.dataset.format === format),
    );
    let nextIndex = current;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      nextIndex = (current + 1) % formatButtons.length;
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      nextIndex = (current - 1 + formatButtons.length) % formatButtons.length;
    } else if (event.key === 'Home') {
      nextIndex = 0;
    } else if (event.key === 'End') {
      nextIndex = formatButtons.length - 1;
    }
    const next = formatButtons[nextIndex]?.dataset.format as RecordFormat | undefined;
    if (next) selectFormat(next, true);
  });

  syncFormatUi();
  renderStatus();
}

// ============================================================ 工具条窗口

/** 录制标注能用的工具：剔除 hand / text / mosaic（原因见 toolbar.ts 的 tools 注释） */
const RECORD_TOOLS: ToolId[] = ['arrow', 'line', 'rect', 'ellipse', 'pen', 'marker', 'counter'];

/**
 * 标注工具条窗口：贴在控制条上方的独立小窗，只有标注模式开启时可见。
 *
 * 编辑器状态（标注 / 历史）全在标注层窗口里，这里是一块**遥控器**：
 * - 工具 / 颜色 / 线宽等属性变化 → `recorder:brushSet` 整份下发给标注层；
 * - 撤销 / 重做 / 清空 / 删除（按钮和快捷键）→ 覆盖掉本窗口 1×1 假编辑器的
 *   对应方法，换成发同一条命令 —— 假编辑器只是让工具条有地方挂。
 */
function startToolbarWindow(): void {
  // 控制条那套 UI 在本窗口没有意义：整块藏掉，只留工具条
  document.querySelector('.bar')?.setAttribute('hidden', '');
  document.querySelector('.result')?.setAttribute('hidden', '');
  const toolbarEl = document.getElementById('toolbar') as HTMLDivElement;
  toolbarEl.hidden = false;

  // 工具条需要一个编辑器实例；这块画布不画东西（真正的绘制在标注层）
  const scratch = document.createElement('canvas');
  scratch.width = 1;
  scratch.height = 1;
  const textEditor = document.createElement('textarea');
  const brush = new Editor(scratch, textEditor, { repaint: () => {}, coords: 'css' });
  // 默认手型在录制里没有意义（无窗口可拖），落成画笔；放在 createToolbar 之前，
  // 工具条初始就按画笔渲染（选中态 + 属性行），不用等用户先点一下
  brush.setTool('pen');

  const confirmAction: ToolbarAction = {
    id: 'confirm',
    label: '完成',
    primary: true,
    // 关标注走同一条 record:ink：主进程收工具条、恢复穿透，控制条跟着收敛高亮
    run: () => void window.api.recorder.ink(false),
  };

  const handles = createToolbar(toolbarEl, brush, {
    actions: [confirmAction],
    tools: RECORD_TOOLS,
    // 工具条窗口贴着控制条：紧凑一档，名称提示向下弹，整行作为窗口拖拽区
    density: 'compact',
    tooltipPlacement: 'bottom',
    dragRegion: true,
  });
  // 假编辑器没有历史，同步上来的按钮会一直禁用 —— 改成由标注层实际执行
  handles.undo.disabled = false;
  handles.redo.disabled = false;
  brush.undo = () => void window.api.recorder.brushSet({ cmd: 'undo' });
  brush.redo = () => void window.api.recorder.brushSet({ cmd: 'redo' });
  brush.clear = () => void window.api.recorder.brushSet({ cmd: 'clear' });
  brush.deleteSelected = () => void window.api.recorder.brushSet({ cmd: 'delete' });

  const pushBrush = (): void => {
    void window.api.recorder.brushSet({
      tool: brush.currentTool,
      color: brush.colorValue,
      width: brush.widthValue,
      arrowHead: brush.arrowHeadValue,
      fontSize: brush.fontSizeValue,
      mosaicMode: brush.mosaicModeValue,
    });
  };
  const prevTool = brush.onToolChange;
  brush.onToolChange = (tool) => {
    prevTool?.(tool);
    pushBrush();
  };
  brush.onAttrsChange = pushBrush;
  // 把初始笔刷（画笔 + 默认色 / 线宽）推给标注层
  pushBrush();
}

// 角色分发放在文件末尾：各角色用到的 const（如 RECORD_TOOLS）声明在上面的代码之后，
// 提前调用会踩到暂时性死区（ReferenceError），工具条窗口因此整块启动失败。
if (ROLE === 'ink') startInkLayer();
else if (ROLE === 'toolbar') startToolbarWindow();
else startBar();
