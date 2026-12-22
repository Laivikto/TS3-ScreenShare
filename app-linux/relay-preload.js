'use strict';
// 中转页 preload：兼容 relay-web/page.js 调用的 window.chrome.webview.postMessage(address)
const { contextBridge, ipcRenderer, webFrame } = require('electron');

const api = {
  webview: {
    postMessage: (message) => {
      try {
        if (typeof message === 'string') ipcRenderer.send('relay-message', message);
      } catch (e) { /* ignore */ }
    }
  }
};
try {
  contextBridge.exposeInMainWorld('__ts3ssRelay', api);
} catch (e) { /* ignore */ }
try {
  contextBridge.exposeInMainWorld('chrome', api);
} catch (e) { /* ignore */ }
// Chromium 自带只读 window.chrome，若 expose 失败则把 webview 挂到现有 chrome 对象上（主世界）
webFrame.executeJavaScript(`(() => {
  try {
    const c = window.chrome || (window.chrome = {});
    if (!c.webview) c.webview = window.__ts3ssRelay.webview;
  } catch (e) {}
})();`).catch(() => {});
