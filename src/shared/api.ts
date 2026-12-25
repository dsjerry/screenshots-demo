import type {
  AppNoticePayload,
  AppSettings,
  ClipboardPinResult,
  DelayStatePayload,
  HistoryActionKind,
  HistoryActionResult,
  HistoryChangePayload,
  HistoryPreviewPayload,
  HistoryPreviewResult,
  HistorySnapshot,
  HotkeyStatusPayload,
  LastSelectionStatePayload,
  RecordActionPayload,
  RecordActionResult,
  RecordClickPayload,
  RecordExportPayload,
  RecordBrushPayload,
  RecordFormat,
  RecordFramePayload,
  RecordInkInputPayload,
  RecordStatusPayload,
  RecordTimelinePayload,
  SettingsPatch,
  Shape,
} from './types';

/** preload 暴露给渲染进程的 API 形状，主窗口 / overlay / pin 三个窗口共用。 */
export interface ScreenshotsApi {
  recorder: {
    /** 主进程推来的一帧录制画面（按选区裁好的 RGBA，尺寸恒定） */
    frame(cb: (payload: RecordFramePayload) => void): () => void;
    /** 状态推进（帧数 / 时长 / 阶段） */
    status(cb: (payload: RecordStatusPayload) => void): () => void;
    /** 暂停 / 继续 / 停止 / 取消 */
    action(payload: RecordActionPayload): Promise<RecordActionResult>;
    /** 切换输出格式（编码在控制条里做，主进程只记一份给状态用） */
    format(payload: { format: RecordFormat }): Promise<RecordActionResult>;
    /** 录制期间在画面上叠加的标注（本窗口 DIP，主进程按收到时刻记进时间轴） */
    shapes(payload: { shapes: Shape[] }): Promise<void>;
    /** 点击涟漪事件（相对录制起点的毫秒 + 录制区域内的 DIP 坐标） */
    click(payload: RecordClickPayload): Promise<void>;
    /** 标注层是否接管指针：true = 覆盖层收指针画标注；false = 点击穿透 */
    ink(active: boolean): Promise<void>;
    /** 标注层：指针接管状态的主进程回执（本窗口据此切换指针事件） */
    inkActive(cb: (payload: { active: boolean }) => void): () => void;
    /** 标注层：压笔 / 移动 / 抬笔（Windows 由主进程按全局光标下发，本窗口自身收不到指针） */
    inkInput(cb: (payload: RecordInkInputPayload) => void): () => void;
    /** 标注层：接收工具条窗口下发的笔刷 / 编辑命令 */
    brush(cb: (payload: RecordBrushPayload) => void): () => void;
    /** 工具条窗口：把当前笔刷（或历史命令）推给标注层 */
    brushSet(payload: RecordBrushPayload): Promise<void>;
    /** 编码前取走时间轴（标注快照 / 点击涟漪 / 区域）；会话已结束返回 null */
    timeline(): Promise<RecordTimelinePayload | null>;
    /** 导出（复制 = 路径进剪贴板；保存 = 弹目录选择） */
    export(payload: RecordExportPayload): Promise<RecordActionResult>;
    /** 在系统文件管理器中显示已导出的文件 / 帧序列目录 */
    reveal(path: string): Promise<RecordActionResult>;
    /** 控制条收到系统关闭请求（Alt+F4 等）：渲染进程弹「继续 / 放弃录制」确认 */
    closeRequest(cb: () => void): () => void;
  };
  history: {
    /** 拉取历史快照（条目元数据 + 版本号 + 异常提示）；加载完成前会等待初始化 */
    boot(): Promise<HistorySnapshot>;
    /** 单条缩略图（dataURL），按需拉取 */
    thumb(id: number): Promise<string>;
    /** 按预览区尺寸取适配位图（长图按宽度适配，可滚动查看）；关闭预览后渲染端释放 */
    preview(payload: HistoryPreviewPayload): Promise<HistoryPreviewResult>;
    /** 复制 / 贴图 / 另存 / 删除 / 继续标注（edit）；失败经 HistoryActionResult 返回 */
    action(payload: { kind: HistoryActionKind; id: number }): Promise<HistoryActionResult>;
    /** 打开（或聚焦）历史窗口（面板「查看全部」） */
    open(): Promise<void>;
    /** 订阅历史变更（只含版本与受影响 ID）；返回取消订阅 */
    onChanged(cb: (payload: HistoryChangePayload) => void): () => void;
  };
  settings: {
    get(): Promise<AppSettings>;
    set(patch: SettingsPatch): Promise<AppSettings>;
    /** 系统目录选择对话框；取消返回 null */
    pickDir(): Promise<string | null>;
  };
  app: {
    state(cb: (payload: { snipping: boolean }) => void): () => void;
    /** 应用级提示（如历史写入失败），渲染端显示在可见的 status 区 */
    notice(cb: (payload: AppNoticePayload) => void): () => void;
    startSnip(): Promise<void>;
    /** 带上次选区开始截图（HUD 截图菜单「上次选区」）；无有效值时回退普通框选 */
    startSnipWithLastSelection(): Promise<void>;
    /** 当前是否存有上次选区（HUD 显示 / 聚焦时刷新截图菜单项） */
    lastSelectionState(): Promise<LastSelectionStatePayload>;
    /** 订阅上次选区状态变化（首次成功导出 / 布局变化清除）；返回取消订阅 */
    onLastSelectionChanged(cb: (payload: LastSelectionStatePayload) => void): () => void;
    /** HUD「录制」：框选选区后移交录制流程（正在录制时只聚焦控制条） */
    startRecord(): Promise<void>;
    /** 延迟截图（毫秒）；HUD 下拉与托盘共用同一可取消任务 */
    snipDelay(ms: number): Promise<void>;
    /** 当前延迟截图状态（HUD 重新打开 / 重新可见时查询）；无任务返回 null */
    delayState(): Promise<DelayStatePayload | null>;
    /** 取消等待中的延迟截图（传当前任务编号，过期的取消不会杀掉新任务） */
    cancelDelay(taskId?: number): Promise<boolean>;
    /** 订阅延迟截图状态变化（开始 / 替换 / 取消 / 到期）；返回取消订阅 */
    onDelayChanged(cb: (state: DelayStatePayload | null) => void): () => void;
    /** 从剪贴板贴图：主进程读取剪贴板后交给贴图窗口，结果作为 HUD 动作反馈 */
    pinClipboard(): Promise<ClipboardPinResult>;
    /** 当前全局快捷键是否真正注册成功 */
    hotkeyStatus(): Promise<HotkeyStatusPayload>;
    /** 报告 HUD 当前页高度（DIP）：主进程调整窗口高度并在可见时按托盘重新锚定 */
    resizeHud(height: number): Promise<void>;
  };
}
