const { contextBridge, ipcRenderer } = require('electron');

// Only pages from studifyca.github.io can load in this window (see main.js),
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
  focusWindow: () => ipcRenderer.invoke('studify:focus')
});
