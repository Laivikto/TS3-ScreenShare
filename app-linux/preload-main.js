'use strict';
// 主窗口 preload：向页面注入最小宿主桥接（等价 WebView2 的 window.chrome.webview）
const { contextBridge, ipcRenderer } = require('electron');

const listeners = new Map();

contextBridge.exposeInMainWorld('ts3ssHost', {
  postMessage: (message) => {
    try {
      const raw = typeof message === 'string' ? message : JSON.stringify(message);
      ipcRenderer.send('webview-message', raw);
    } catch (e) { /* ignore */ }
  },
  addEventListener: (type, cb) => {
    if (type !== 'message' || typeof cb !== 'function') return;
    const handler = (_event, data) => {
      try { cb({ data }); } catch (e) { /* ignore */ }
    };
    listeners.set(cb, handler);
    ipcRenderer.on('webview-message', handler);
  },
  removeEventListener: (type, cb) => {
    const handler = listeners.get(cb);
    if (handler) {
      ipcRenderer.removeListener('webview-message', handler);
      listeners.delete(cb);
    }
  }
});
