const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('avernaDesktop', {
  minimize: () => ipcRenderer.invoke('window:minimize'),
  toggleMaximize: () => ipcRenderer.invoke('window:toggle-maximize'),
  close: () => ipcRenderer.invoke('window:close'),

  back: () => ipcRenderer.invoke('nav:back'),
  forward: () => ipcRenderer.invoke('nav:forward'),
  reload: () => ipcRenderer.invoke('nav:reload'),
  home: () => ipcRenderer.invoke('nav:home'),
  goto: (subPath) => ipcRenderer.invoke('nav:goto', subPath),
  retry: () => ipcRenderer.invoke('nav:retry'),

  zoomIn: () => ipcRenderer.invoke('zoom:step', 0.1),
  zoomOut: () => ipcRenderer.invoke('zoom:step', -0.1),
  zoomReset: () => ipcRenderer.invoke('zoom:reset'),

  setOverlay: (visible) => ipcRenderer.invoke('overlay:set', visible),
  setDrawer: (open) => ipcRenderer.invoke('drawer:set', open),

  enterExamMode: (options) => ipcRenderer.invoke('exam:enter', options),
  exitExamMode: (pin) => ipcRenderer.invoke('exam:exit', pin),
  getState: () => ipcRenderer.invoke('shell:get-state'),

  loadNotes: () => ipcRenderer.invoke('notes:load'),
  saveNotes: (text) => ipcRenderer.invoke('notes:save', text),
  updatePrefs: (patch) => ipcRenderer.invoke('prefs:update', patch),

  checkUpdates: (manual) => ipcRenderer.invoke('updates:check', manual),
  openReleaseUrl: (url) => ipcRenderer.invoke('updates:open', url),
  showNotification: (title, body) => ipcRenderer.invoke('notify:show', { title, body }),

  onNavState: (cb) => ipcRenderer.on('shell:nav-state', (_e, data) => cb(data)),
  onLoading: (cb) => ipcRenderer.on('shell:loading', (_e, loading) => cb(loading)),
  onOffline: (cb) => ipcRenderer.on('shell:offline', (_e, data) => cb(data)),
  onToast: (cb) => ipcRenderer.on('shell:toast', (_e, msg) => cb(msg)),
  onOpenExamSetup: (cb) => ipcRenderer.on('shell:open-exam-setup', () => cb()),
  onOpenExamUnlock: (cb) => ipcRenderer.on('shell:open-exam-unlock', () => cb()),
});
