'use strict';
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('relayShell', {
  onInit: (cb) => ipcRenderer.on('relay-init', (_e, init) => { try { cb(init); } catch (e) { /* ignore */ } }),
  onAddress: (cb) => ipcRenderer.on('relay-address', (_e, addr) => { try { cb(addr); } catch (e) { /* ignore */ } }),
  goHome: () => ipcRenderer.send('relay-home')
});
