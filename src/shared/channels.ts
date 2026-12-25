/**
 * IPC 通道名的唯一来源 —— 任何地方都不允许写字符串字面量。
 *
 * 覆盖层与贴图的通道已迁入 electron-snip（`snip:` 前缀，见包的 channels.ts），
 * 这里只保留应用自己的通道：设置、历史、录屏、长图、启动截图等。
 * 通道名不允许写字符串字面量。
 */
export const CH = {
  recordFrame: 'record:frame',
  recordStatus: 'record:status',
  recordExport: 'record:export',
  recordAction: 'record:action',
  recordInk: 'record:ink',
  recordInkInput: 'record:inkInput',
  recordBrush: 'record:brush',
  recordBrushSet: 'record:brushSet',
  recordShapes: 'record:shapes',
  recordClick: 'record:click',
  recordTimeline: 'record:timeline',
  recordReveal: 'record:reveal',
  recordCloseRequest: 'record:closeRequest',

  settingsGet: 'settings:get',
  settingsSet: 'settings:set',
  settingsPickDir: 'settings:pickDir',
  historyBoot: 'history:boot',
  historyThumb: 'history:thumb',
  historyPreview: 'history:preview',
  historyAction: 'history:action',
  historyOpen: 'history:open',
  historyChanged: 'history:changed',

  appState: 'app:state',
  appNotice: 'app:notice',
  appStartSnip: 'app:startSnip',
  /** HUD 截图菜单「上次选区」：带上内存里的上次选区启动截图 */
  appStartSnipLastSelection: 'app:startSnipLastSelection',
  /** 查询主进程是否存有上次选区（HUD 打开 / 聚焦时刷新菜单项） */
  appLastSelection: 'app:lastSelection',
  /** 主进程广播：上次选区从无到有 / 被清除（布局变化或区域无效） */
  appLastSelectionChanged: 'app:lastSelectionChanged',
  /** HUD「录制」按钮：进入现有 startRecordFlow（框选后移交录制） */
  appStartRecord: 'app:startRecord',
  /** 延迟截图（HUD 下拉与托盘共用同一可取消任务） */
  appSnipDelay: 'app:snipDelay',
  /** 查询当前延迟截图倒计时状态（HUD 重新打开时拉一次） */
  appDelayState: 'app:delayState',
  /** 取消等待中的延迟截图（带任务编号校验） */
  appDelayCancel: 'app:delayCancel',
  /** 主进程广播：延迟截图倒计时开始 / 替换 / 取消 / 到期 */
  appDelayChanged: 'app:delayChanged',
  /** 从剪贴板贴图（HUD 按钮入口；托盘入口走同一主进程处理函数） */
  appPinClipboard: 'app:pinClipboard',
  /** 当前全局快捷键是否真正注册成功（设置页未生效提示用） */
  appHotkeyStatus: 'app:hotkeyStatus',
  /** HUD 页面高度变化：主进程调整窗口高度并按托盘重新锚定 */
  hudResize: 'hud:resize',
} as const;
