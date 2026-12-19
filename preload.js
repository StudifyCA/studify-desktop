const { contextBridge, ipcRenderer } = require('electron');

// Only pages from studify.studifyca-official.workers.dev can load in this window (see main.js),
// so only the Studify CA app can use this bridge.
contextBridge.exposeInMainWorld('studifyDesktop', {
  isDesktop: true,
  version: '1.0.0',
  onActive: (cb) => {
    ipcRenderer.removeAllListeners('studify:active');
    ipcRenderer.on('studify:active', (_e, a) => { try { cb(a); } catch (e) {} });
  },
  getUsage: () => ipcRenderer.invoke('studify:usage'),
  notify: (title, body) => ipcRenderer.invoke('studify:notify', String(title || ''), String(body || '')),
  setAutoStart: (v) => ipcRenderer.invoke('studify:setauto', !!v),
  getAutoStart: () => ipcRenderer.invoke('studify:getauto'),
  focusWindow: () => ipcRenderer.invoke('studify:focus'),
  showBlocker: (opts) => ipcRenderer.invoke('studify:block', opts || {}),
  hideBlocker: () => ipcRenderer.invoke('studify:unblock'),
  minimizeWindow: (hwnd) => ipcRenderer.invoke('studify:minwin', hwnd),
  closeApp: (proc) => ipcRenderer.invoke('studify:closeapp', String(proc || '')),
  checkUpdate: () => ipcRenderer.invoke('studify:checkupdate'),
  installUpdate: (force) => ipcRenderer.invoke('studify:installupdate', !!force),
  onUpdateProgress: (cb) => {
    ipcRenderer.removeAllListeners('studify:update');
    ipcRenderer.on('studify:update', (_e, u) => { try { cb(u); } catch (e) {} });
  }
});
