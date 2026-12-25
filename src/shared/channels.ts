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
  /** HUD「录制」按钮：进入现有 startRecordFlow（框选后移交录制） */
  appStartRecord: 'app:startRecord',
  /** 延迟截图（HUD 下拉与托盘共用；工作包 4 在此扩展为可取消倒计时） */
  appSnipDelay: 'app:snipDelay',
  /** 当前全局快捷键是否真正注册成功（设置页未生效提示用） */
  appHotkeyStatus: 'app:hotkeyStatus',
  /** HUD 页面高度变化：主进程调整窗口高度并按托盘重新锚定 */
  hudResize: 'hud:resize',
} as const;
