'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('picker', {
  action(type, payload) {
    if (typeof type !== 'string' || !type) return;
    const msg = Object.assign({}, payload && typeof payload === 'object' ? payload : {}, { type });
    ipcRenderer.send('picker-action', msg);
  },
  onSources(callback) {
    if (typeof callback !== 'function') return () => {};
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('picker-sources', handler);
    return () => ipcRenderer.removeListener('picker-sources', handler);
  }
});
