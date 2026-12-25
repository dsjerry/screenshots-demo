import { contextBridge, ipcRenderer } from 'electron';
import { CH } from './shared/channels';
import type { ScreenshotsApi } from './shared/api';
import type { SettingsPatch } from './shared/types';

function on<T>(channel: string, cb: (payload: T) => void): () => void {
  const handler = (_event: unknown, payload: T) => cb(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const api: ScreenshotsApi = {
  recorder: {
    frame: (cb) => on(CH.recordFrame, cb),
    status: (cb) => on(CH.recordStatus, cb),
    action: (payload) => ipcRenderer.invoke(CH.recordAction, payload),
    shapes: (payload) => ipcRenderer.invoke(CH.recordShapes, payload),
    click: (payload) => ipcRenderer.invoke(CH.recordClick, payload),
    ink: (active) => ipcRenderer.invoke(CH.recordInk, { active }),
    inkActive: (cb) => on(CH.recordInk, cb),
    inkInput: (cb) => on(CH.recordInkInput, cb),
    brush: (cb) => on(CH.recordBrush, cb),
    brushSet: (payload) => ipcRenderer.invoke(CH.recordBrushSet, payload),
    timeline: () => ipcRenderer.invoke(CH.recordTimeline),
    format: (payload) => ipcRenderer.invoke(CH.recordAction, { kind: 'format', format: payload.format }),
    export: (payload) => ipcRenderer.invoke(CH.recordExport, payload),
    reveal: (target) => ipcRenderer.invoke(CH.recordReveal, { path: target }),
    closeRequest: (cb) => on(CH.recordCloseRequest, () => cb()),
  },
  history: {
    boot: () => ipcRenderer.invoke(CH.historyBoot),
    thumb: (id) => ipcRenderer.invoke(CH.historyThumb, id),
    preview: (payload) => ipcRenderer.invoke(CH.historyPreview, payload),
    action: (payload) => ipcRenderer.invoke(CH.historyAction, payload),
    open: () => ipcRenderer.invoke(CH.historyOpen),
    onChanged: (cb) => on(CH.historyChanged, cb),
  },
  settings: {
    get: () => ipcRenderer.invoke(CH.settingsGet),
    set: (patch: SettingsPatch) => ipcRenderer.invoke(CH.settingsSet, patch),
    pickDir: () => ipcRenderer.invoke(CH.settingsPickDir),
  },
  app: {
    state: (cb) => on(CH.appState, cb),
    notice: (cb) => on(CH.appNotice, cb),
    startSnip: () => ipcRenderer.invoke(CH.appStartSnip),
    startSnipWithLastSelection: () => ipcRenderer.invoke(CH.appStartSnipLastSelection),
    lastSelectionState: () => ipcRenderer.invoke(CH.appLastSelection),
    onLastSelectionChanged: (cb) => on(CH.appLastSelectionChanged, cb),
    startRecord: () => ipcRenderer.invoke(CH.appStartRecord),
    snipDelay: (ms) => ipcRenderer.invoke(CH.appSnipDelay, ms),
    delayState: () => ipcRenderer.invoke(CH.appDelayState),
    cancelDelay: (taskId) => ipcRenderer.invoke(CH.appDelayCancel, taskId),
    onDelayChanged: (cb) => on(CH.appDelayChanged, cb),
    pinClipboard: () => ipcRenderer.invoke(CH.appPinClipboard),
    hotkeyStatus: () => ipcRenderer.invoke(CH.appHotkeyStatus),
    resizeHud: (height) => ipcRenderer.invoke(CH.hudResize, height),
  },
};

contextBridge.exposeInMainWorld('api', api);
