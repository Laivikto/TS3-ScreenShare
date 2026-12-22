'use strict';
// TS3 ScreenShare Linux 辅助程序：Electron 主进程（对应 Windows 版 MainForm.cs + HostConfig.cs + Logger.cs + RelayWindow.cs）
const {
  app, BrowserWindow, Menu, dialog, ipcMain, session, protocol,
  desktopCapturer, shell, net
} = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawnSync } = require('child_process');

const logger = require('./lib/logger');
const { HostConfig, VERSION } = require('./lib/config');
const { PipeClient } = require('./lib/pipe-client');
const {
  RELAY_URL, RELAY_BASE_PATH, RELAY_KEY_RE, isPortalUrl, isPortalPageUrl, isPortalOrigin, parseRelayAddress
} = require('./lib/relay-config');

const LOCAL_URL = 'app://ts3ss/index.html';

const APP_DIR = __dirname;
const WEB_ROOT = fs.existsSync(path.join(APP_DIR, 'web', 'wwwroot'))
  ? path.join(APP_DIR, 'web', 'wwwroot')
  : path.join(APP_DIR, '..', 'app', 'wwwroot');

// ---- 命令行参数 ----
function parseArgs(argv) {
  const opts = { pipe: '', ts3pid: 0, background: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--pipe' && i + 1 < argv.length) opts.pipe = argv[++i];
    else if (a.startsWith('--pipe=')) opts.pipe = a.slice(7);
    else if (a === '--ts3pid' && i + 1 < argv.length) opts.ts3pid = Number(argv[++i]) || 0;
    else if (a.startsWith('--ts3pid=')) opts.ts3pid = Number(a.slice(9)) || 0;
    else if (a === '--background') opts.background = true;
  }
  return opts;
}
const opts = parseArgs(process.argv.slice(1));

// 单实例：同一用户只保留一个辅助程序，避免手动启动/插件拉起并发时争抢同一个 TS3 Socket。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => { showFromBackground(); });
}

// ---- Linux/Electron 启动开关（必须在 ready 前设置） ----
if (process.platform === 'linux') {
  app.commandLine.appendSwitch('enable-features', 'WebRTCPipeWireCapturer');
  app.commandLine.appendSwitch('ozone-platform-hint', 'auto');
  // 注意：以 root 运行 Electron 需在命令行显式传 --no-sandbox（Chromium 在主进程 JS 执行前就会检查）
}
app.commandLine.appendSwitch('class', 'ts3-screenshare');
app.commandLine.appendSwitch('autoplay-policy', 'no-user-gesture-required');
app.commandLine.appendSwitch('password-store', 'basic');

// 自定义安全协议 app://ts3ss/ 映射到本地 wwwroot（对应 WebView2 的 ts3ss.local 虚拟主机）
protocol.registerSchemesAsPrivileged([{
  scheme: 'app',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true }
}]);

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm'
};

let mainWin = null;
let relayWin = null;
let relayViewWC = null;
let relayKey = null;
let config = null;
let pipe = null;
let webReady = false;
let closing = false;
let closingNotified = false;
let preReady = [];
let lastMinimizedSent = true;
let playerPrevMaximized = false;
let shutdownTimer = null;
let pickerWin = null;
let pickerCb = null;
let pickerNative = new Map();
let pickerRefreshSeq = 0;

// 主窗口消息发送（ready 前排队，对应 C# PostToJs）
function postToJs(json) {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (!webReady) {
    if (preReady.length >= 512) preReady.shift();
    preReady.push(json);
    return;
  }
  try { mainWin.webContents.send('webview-message', json); } catch (e) { /* ignore */ }
}

function sendConfig() {
  postToJs('{"type":"config","config":' + config.toJson() + '}');
}

function sendAppInfo() {
  const arch = process.arch === 'x64' ? 'x64' : (process.arch === 'arm64' ? 'arm64' : process.arch);
  const info = {
    version: VERSION,
    pipeConnected: !!(pipe && pipe.connected),
    ts3Pid: opts.ts3pid,
    appDataDir: logger.appDataDir(),
    localDataDir: logger.localDataDir(),
    logDir: logger.logDir(),
    webView2Version: '',
    dotnetVersion: '',
    topMost: !!(mainWin && mainWin.isAlwaysOnTop()),
    background: opts.background,
    platform: 'Linux ' + arch,
    runtimeName: 'Electron',
    runtimeVersion: process.versions.electron || '',
    audioSupported: false
  };
  postToJs(JSON.stringify({ type: 'app_info', info }));
}

function postPipeStatus(connected) {
  postToJs('{"type":"pipe_status","connected":' + (connected ? 'true' : 'false') + '}');
}

function isLocalOrigin(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'app:' && u.host === 'ts3ss' && u.port === '' &&
      !u.username && !u.password && (u.pathname === '' || u.pathname === '/' || u.pathname === '/index.html') &&
      !u.search && !u.hash;
  } catch (e) { return false; }
}

function isLocalPage(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'app:' && u.host === 'ts3ss' && u.port === '' &&
      !u.username && !u.password && u.pathname === '/index.html' && !u.search && !u.hash;
  } catch (e) { return false; }
}

function isRelayShellUrl(raw) {
  try {
    const expected = pathToFileURL(path.join(APP_DIR, 'relay-shell.html')).toString();
    return raw === expected;
  } catch (e) { return false; }
}

function sanitizeLogText(text) {
  return String(text || '')
    .replace(/([?&#]watch=)[A-Za-z0-9_-]{8,}/g, '$1***')
    .replace(/("key"\s*:\s*")[A-Za-z0-9_-]{8,}(")/g, '$1***$2')
    .replace(/(#watch=)[A-Za-z0-9_-]{8,}/g, '$1***');
}

function closeRelayWindow() {
  if (relayWin && !relayWin.isDestroyed()) {
    try { relayWin.close(); } catch (e) { /* ignore */ }
  }
}

function createMainWindow() {
  const iconPath = path.join(WEB_ROOT, 'cast.png');
  mainWin = new BrowserWindow({
    width: 1180,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    backgroundColor: '#161a22',
    title: 'TS3 ScreenShare',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    show: !opts.background,
    skipTaskbar: opts.background,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(APP_DIR, 'preload-main.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      backgroundThrottling: false,
      webviewTag: false
    }
  });

  mainWin.webContents.on('will-navigate', (event, url) => {
    if (!isLocalPage(url)) { event.preventDefault(); return; }
    webReady = false;
  });
  mainWin.webContents.on('will-frame-navigate', (event, url) => {
    if (!isLocalPage(url)) event.preventDefault();
  });
  mainWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWin.webContents.on('devtools-opened', () => { try { mainWin.webContents.closeDevTools(); } catch (e) { /* ignore */ } });
  mainWin.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '');
    if (key === 'F12' || key === 'F5' || key === 'F11' && false) { event.preventDefault(); return; }
    if (input.control && ['+', '-', '=', '0', 'r', 'R'].includes(key)) event.preventDefault();
    if (input.control && input.shift && ['I', 'i', 'J', 'j', 'C', 'c'].includes(key)) event.preventDefault();
  });
  mainWin.webContents.on('did-fail-load', (_e, code, desc, url) => {
    logger.error('页面加载失败: ' + code + ' ' + desc + ' ' + url);
  });

  mainWin.on('minimize', () => {
    if (lastMinimizedSent) return;
    lastMinimizedSent = true;
    postToJs('{"type":"window_state","minimized":true}');
  });
  mainWin.on('restore', () => {
    if (!lastMinimizedSent) return;
    lastMinimizedSent = false;
    postToJs('{"type":"window_state","minimized":false}');
  });
  mainWin.on('close', (event) => {
    if (closing) return;
    event.preventDefault();
    forceExit();
  });
  mainWin.on('closed', () => { mainWin = null; });

  mainWin.loadURL(LOCAL_URL).catch((err) => logger.error('加载本地页面失败: ' + (err && err.message)));
}

function showFromBackground() {
  if (!mainWin || mainWin.isDestroyed()) return;
  if (closing) return;
  try {
    mainWin.setSkipTaskbar(false);
    if (mainWin.isMinimized()) mainWin.restore();
    if (!mainWin.isVisible()) mainWin.show();
    mainWin.focus();
  } catch (e) { /* ignore */ }
}

function forceExit() {
  if (closing) return;
  closing = true;
  logger.info('页面请求退出/窗口关闭');
  closeRelayWindow();
  closePickerWindow();
  if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
  if (discoverTimer) { clearTimeout(discoverTimer); discoverTimer = null; }
  if (forcedReconnectTimer) { clearTimeout(forcedReconnectTimer); forcedReconnectTimer = null; }
  if (ts3WatchTimer) { clearInterval(ts3WatchTimer); ts3WatchTimer = null; }
  releaseHelperLock();
  const finish = () => {
    if (closingNotified) return;
    closingNotified = true;
    try { if (pipe) pipe.stop(); } catch (e) { /* ignore */ }
    logger.info('辅助程序退出');
    try { app.exit(0); } catch (e) { /* ignore */ }
  };
  let done = false;
  const once = () => { if (!done) { done = true; finish(); } };
  try {
    if (pipe && pipe.connected) pipe.write('{"type":"closing"}').then(once, once);
    else once();
  } catch (e) { once(); }
  setTimeout(once, 300);
}

// ---- 主窗口消息处理（对应 C# OnWebMessageReceived） ----
function handleWebMessage(raw) {
  if (typeof raw !== 'string' || !raw || raw.length > 262144) return;
  let msg;
  try { msg = JSON.parse(raw); } catch (e) { return; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  const type = typeof msg.type === 'string' ? msg.type : '';
  switch (type) {
    case 'save_relay':
      postToJs(JSON.stringify({type:'relay_config',url:RELAY_URL,error:'Linux 开发版请设置 TS3SS_RELAY_HOST 后重启 TS3。'}));
      break;
    case 'ready': {
      webReady = true;
      postToJs(JSON.stringify({type:'relay_config',url:RELAY_URL}));
      if (mainWin && !mainWin.isDestroyed()) {
        while (preReady.length > 0) {
          try { mainWin.webContents.send('webview-message', preReady.shift()); } catch (e) { /* ignore */ }
        }
        sendConfig();
        const notice = config.consumeNotice();
        if (notice) postToJs('{"type":"notice","code":' + JSON.stringify(notice) + '}');
        sendAppInfo();
        postPipeStatus(!!(pipe && pipe.connected));
        const min0 = mainWin.isMinimized();
        lastMinimizedSent = min0;
        postToJs('{"type":"window_state","minimized":' + (min0 ? 'true' : 'false') + '}');
      }
      break;
    }
    case 'config_get': sendConfig(); break;
    case 'config_set':
      if (msg.config && typeof msg.config === 'object') {
        const merged = config.mergeFromJson(JSON.stringify(msg.config));
        postToJs('{"type":"config","config":' + merged + '}');
      }
      break;
    case 'app_info': sendAppInfo(); break;
    case 'log': {
      const level = msg.level === 'error' ? 'error' : 'info';
      let text = typeof msg.msg === 'string' ? msg.msg : '';
      if (text.length > 2000) text = text.slice(0, 2000);
      text = sanitizeLogText(text);
      if (level === 'error') logger.error('page: ' + text); else logger.info('page: ' + text);
      break;
    }
    case 'pipe':
      if (msg.message !== undefined && msg.message !== null) {
        try { if (pipe) pipe.write(JSON.stringify(msg.message)); } catch (e) { logger.info('发送到插件失败: ' + (e && e.message)); }
      }
      break;
    case 'window': {
      const action = typeof msg.action === 'string' ? msg.action : '';
      if (!mainWin || mainWin.isDestroyed()) break;
      if (action === 'minimize') mainWin.minimize();
      else if (action === 'close') { logger.info('页面请求关闭窗口'); mainWin.close(); }
      else if (action === 'show') showFromBackground();
      else if (action === 'maximize_player') {
        playerPrevMaximized = mainWin.isMaximized();
        mainWin.maximize();
      } else if (action === 'restore_player') {
        if (playerPrevMaximized) mainWin.unmaximize();
        else if (mainWin.isMaximized()) mainWin.unmaximize();
        playerPrevMaximized = false;
      } else if (action === 'topmost') {
        const value = !!msg.value;
        mainWin.setAlwaysOnTop(value);
        sendAppInfo();
      }
      break;
    }
    case 'exit_now':
      logger.info('页面请求退出');
      forceExit();
      break;
    case 'open_relay': {
      let relayK = null;
      if (msg.key !== undefined && msg.key !== null && msg.key !== '') {
        if (typeof msg.key !== 'string' || !RELAY_KEY_RE.test(msg.key)) { logger.info('拒绝格式非法的中转邀请参数'); break; }
        relayK = msg.key;
      }
      showRelayWindow(relayK);
      break;
    }
    case 'close_relay': closeRelayWindow(); break;
    case 'open_logs':
      shell.openPath(logger.logDir()).then((err) => { if (err) logger.error('打开日志目录失败: ' + err); });
      break;
  }
}

// ---- 中转窗口（对应 C# RelayWindow） ----
function guardRelayWebContents(wc) {
  const check = (event, url) => {
    if (!isPortalPageUrl(url)) { event.preventDefault(); return; }
    if (relayKey != null && parseRelayAddress(url) !== relayKey) { event.preventDefault(); return; }
    // 导航开始：清空地址栏（对应 C# NavigationStarting）
    if (relayWin && !relayWin.isDestroyed() && relayKey == null) {
      relayWin.webContents.send('relay-address', '');
      postToJs('{"type":"cast_address","key":""}');
    }
  };
  wc.on('will-navigate', check);
  wc.on('will-redirect', check);
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-attach-webview', (event) => { event.preventDefault(); });
  wc.on('devtools-opened', () => { try { wc.closeDevTools(); } catch (e) { /* ignore */ } });
}

function showRelayWindow(key) {
  if (!RELAY_URL) { postToJs('{"type":"cast_closed"}'); return; }
  if (relayWin && !relayWin.isDestroyed()) {
    if (relayWin.isMinimized()) relayWin.restore();
    relayWin.show();
    relayWin.focus();
    return;
  }
  if (key != null && !RELAY_KEY_RE.test(key)) return;
  relayKey = key;
  relayViewWC = null;
  const shellPreload = path.join(APP_DIR, 'relay-shell-preload.js');
  const relayPreload = path.join(APP_DIR, 'relay-preload.js');
  relayWin = new BrowserWindow({
    width: 1040,
    height: 780,
    title: key == null ? 'TS3 ScreenShare · 服务器转发' : 'TS3 ScreenShare · 观看投屏',
    backgroundColor: '#101a28',
    autoHideMenuBar: true,
    webPreferences: {
      preload: shellPreload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: true,
      backgroundThrottling: false
    }
  });
  if (key != null) relayWin.maximize();
  relayWin.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    // 强制 webview 使用本程序受控 preload 与隔离设置
    delete webPreferences.preloadURL;
    webPreferences.preload = relayPreload;
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    if (!isPortalPageUrl(params.src)) { event.preventDefault(); return; }
    if (key != null && parseRelayAddress(params.src) !== key) { event.preventDefault(); return; }
  });
  relayWin.webContents.on('did-attach-webview', (_event, wc) => {
    relayViewWC = wc;
    guardRelayWebContents(wc);
  });
  relayWin.webContents.on('will-navigate', (event, url) => {
    if (url !== pathToFileURL(path.join(APP_DIR, 'relay-shell.html')).toString()) event.preventDefault();
  });
  relayWin.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  relayWin.webContents.on('did-finish-load', () => {
    if (!relayWin || relayWin.isDestroyed()) return;
    const init = {
      url: key == null ? RELAY_URL : RELAY_URL + '#watch=' + key,
      showBar: key == null
    };
    relayWin.webContents.send('relay-init', init);
  });
  relayWin.on('closed', () => {
    relayWin = null;
    relayViewWC = null;
    relayKey = null;
    if (!closing) postToJs('{"type":"cast_closed"}');
  });
  relayWin.loadFile(path.join(APP_DIR, 'relay-shell.html')).catch((err) => logger.error('加载中转窗口失败: ' + (err && err.message)));
}

ipcMain.on('relay-home', (event) => {
  if (!relayWin || relayWin.isDestroyed() || event.sender !== relayWin.webContents) return;
  if (!relayViewWC || relayViewWC.isDestroyed()) return;
  relayViewWC.loadURL(RELAY_URL).catch((err) => logger.error('返回转发页失败: ' + (err && err.message)));
});

ipcMain.on('relay-message', (event, address) => {
  if (!relayViewWC || relayViewWC.isDestroyed() || event.sender !== relayViewWC) return;
  if (typeof address !== 'string' || address.length > 250) return;
  if (!isPortalPageUrl(relayViewWC.getURL())) return;
  if (relayKey != null) return; // 观看窗口中不接受地址回传
  let key = '';
  if (address !== '') {
    const parsed = parseRelayAddress(address);
    if (!parsed) return;
    key = parsed;
  }
  if (relayWin && !relayWin.isDestroyed()) relayWin.webContents.send('relay-address', address);
  postToJs('{"type":"cast_address","key":' + JSON.stringify(key) + '}');
});

// ---- 权限与屏幕共享 ----
function pickerFileUrl() {
  return pathToFileURL(path.join(APP_DIR, 'picker.html')).toString();
}

function closePickerWindow() {
  pickerRefreshSeq++;
  const cb = pickerCb;
  pickerCb = null;
  pickerNative = new Map();
  const w = pickerWin;
  pickerWin = null;
  if (w && !w.isDestroyed()) { try { w.close(); } catch (e) { /* ignore */ } }
  if (cb) { try { cb(null); } catch (e) { /* ignore */ } }
}

function settlePicker(source) {
  pickerRefreshSeq++;
  const cb = pickerCb;
  pickerCb = null;
  pickerNative = new Map();
  const w = pickerWin;
  pickerWin = null;
  if (w && !w.isDestroyed()) { try { w.close(); } catch (e) { /* ignore */ } }
  if (cb) cb(source || null);
}

async function refreshPickerSources() {
  const w = pickerWin;
  if (!w || w.isDestroyed()) return;
  const wc = w.webContents;
  const seq = ++pickerRefreshSeq;
  try {
    // 低分辨率缩略图 + 全量返回（不截断为 16 项），由选择器界面滚动展示
    const sources = await desktopCapturer.getSources({
      types: ['screen', 'window'],
      thumbnailSize: { width: 320, height: 180 },
      fetchWindowIcons: true
    });
    if (seq !== pickerRefreshSeq || !pickerWin || pickerWin !== w || pickerWin.isDestroyed() || pickerWin.webContents !== wc) return;
    const map = new Map();
    const list = sources.map((s) => {
      const id = String(s.id);
      map.set(id, s);
      const isScreen = id.startsWith('screen:');
      return {
        id,
        name: String(s.name || id),
        type: isScreen ? 'screen' : 'window',
        thumbnail: (s.thumbnail && !s.thumbnail.isEmpty()) ? s.thumbnail.toDataURL() : '',
        icon: (s.appIcon && !s.appIcon.isEmpty()) ? s.appIcon.toDataURL() : ''
      };
    }).sort((a, b) => (a.type === b.type ? 0 : (a.type === 'screen' ? -1 : 1)));
    pickerNative = map;
    wc.send('picker-sources', { sources: list });
  } catch (err) {
    logger.error('获取屏幕/窗口列表失败: ' + (err && err.message));
    if (seq === pickerRefreshSeq && pickerWin === w && !pickerWin.isDestroyed() && pickerWin.webContents === wc) {
      wc.send('picker-sources', { sources: [], error: '无法读取屏幕/窗口列表，请重试或检查桌面环境权限。' });
    }
  }
}

function showPickerWindow() {
  if (pickerWin && !pickerWin.isDestroyed()) {
    if (pickerWin.isMinimized()) pickerWin.restore();
    pickerWin.show();
    pickerWin.focus();
    refreshPickerSources();
    return;
  }
  let parent = null;
  if (relayWin && !relayWin.isDestroyed() && relayWin.isFocused()) parent = relayWin;
  else if (mainWin && !mainWin.isDestroyed()) parent = mainWin;
  if (parent === mainWin && mainWin && !mainWin.isVisible()) showFromBackground();
  const iconPath = path.join(APP_DIR, 'web', 'wwwroot', 'cast.png');
  pickerWin = new BrowserWindow({
    width: 940,
    height: 680,
    minWidth: 760,
    minHeight: 520,
    parent: parent || undefined,
    modal: !!parent,
    show: false,
    title: '选择要共享的屏幕或窗口',
    backgroundColor: '#161a22',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(APP_DIR, 'picker-preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webviewTag: false,
      backgroundThrottling: false
    }
  });
  const shellUrl = pickerFileUrl();
  const wc = pickerWin.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event, url) => { if (url !== shellUrl) event.preventDefault(); });
  wc.on('will-attach-webview', (event) => event.preventDefault());
  wc.on('devtools-opened', () => { try { wc.closeDevTools(); } catch (e) { /* ignore */ } });
  wc.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '');
    if (key === 'F12' || key === 'F5') { event.preventDefault(); return; }
    if (input.control && ['+', '-', '=', '0', 'r', 'R'].includes(key)) event.preventDefault();
    if (input.control && input.shift && ['I', 'i', 'J', 'j', 'C', 'c'].includes(key)) event.preventDefault();
  });
  pickerWin.on('closed', () => {
    if (pickerWin && pickerWin.isDestroyed && !pickerWin.isDestroyed()) return;
    pickerRefreshSeq++;
    pickerNative.clear();
    pickerWin = null;
    pickerNative = new Map();
    if (pickerCb) { const cb = pickerCb; pickerCb = null; try { cb(null); } catch (e) { /* ignore */ } }
  });
  pickerWin.once('ready-to-show', () => {
    if (!pickerWin || pickerWin.isDestroyed()) return;
    pickerWin.show();
    refreshPickerSources();
  });
  pickerWin.loadFile(path.join(APP_DIR, 'picker.html')).catch((err) => {
    logger.error('加载屏幕选择器失败: ' + (err && err.message));
    if (pickerCb) { const cb = pickerCb; pickerCb = null; cb(null); }
  });
}

ipcMain.on('picker-action', (event, msg) => {
  if (!pickerWin || pickerWin.isDestroyed() || event.sender !== pickerWin.webContents) return;
  try {
    const frame = event.senderFrame;
    if (!frame || frame.url !== pickerFileUrl()) return;
  } catch (e) { return; }
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
  if (msg.type === 'refresh') { refreshPickerSources(); return; }
  if (msg.type === 'cancel') { settlePicker(null); return; }
  if (msg.type === 'select' && typeof msg.id === 'string') {
    const s = pickerNative.get(msg.id);
    if (s) settlePicker(s);
  }
});

function setupCaptureHandler(ses, guard) {
  // 屏幕采集优先交给系统选择器（Wayland + xdg-desktop-portal + PipeWire）；
  // 系统选择器不可用（X11 / 无 portal）时回退到本程序的可滚动选择界面。
  ses.setDisplayMediaRequestHandler((request, callback) => {
    let done = false;
    const finish = (val) => { if (done) return; done = true; callback(val); };
    try {
      if (!guard(request)) { logger.info('拒绝屏幕捕获请求：来源、窗口或采集类型不符合策略'); finish(null); return; }
      logger.info('getDisplayMedia 请求：打开屏幕/窗口选择器');
      if (pickerCb) { const prev = pickerCb; pickerCb = null; try { prev(null); } catch (e) { /* ignore */ } }
      pickerCb = (source) => {
        if (!source) { finish(null); return; }
        const type = String(source.id).startsWith('screen:') ? 'screen' : 'window';
        logger.info('已选择屏幕共享源 type=' + type);
        finish({ video: source });
      };
      showPickerWindow();
    } catch (err) {
      logger.info('屏幕选择失败或已取消: ' + (err && err.message));
      finish(null);
    }
  }, { useSystemPicker: true });
}

function setupPermissions(ses, mode) {
  const trustedMain = (wc) => mode === 'default' && !!wc && !!mainWin && !mainWin.isDestroyed() &&
    wc === mainWin.webContents && isLocalPage(wc.getURL());
  const trustedShell = (wc) => mode === 'default' && !!wc && !!relayWin && !relayWin.isDestroyed() &&
    wc === relayWin.webContents && isRelayShellUrl(wc.getURL());
  const trustedPortal = (wc) => mode === 'portal' && !!wc && wc === relayViewWC && !wc.isDestroyed() &&
    isPortalPageUrl(wc.getURL());
  // 允许屏幕采集的两个受控文档：主界面 index.html；服务器转发页仅在“共享者”窗口（无 watch key）。
  // 观看窗口 relayKey 非空，永远不能采集；页面内摄像头/麦克风 getUserMedia 也永远不采集。
  const trustedCapture = (wc) => {
    if (mode === 'default') return trustedMain(wc);
    return trustedPortal(wc) && relayKey === null;
  };
  const mainFrameOk = (details) => !details || details.isMainFrame !== false;
  const requestOriginOk = (pageUrl, wc) => {
    if (mode === 'default') return trustedMain(wc);
    return trustedPortal(wc) && (relayKey === null) && isPortalPageUrl(pageUrl);
  };

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    const pageUrl = wc && wc.getURL ? wc.getURL() : '';
    let allowed = false;
    if (permission === 'clipboard-sanitized-write') {
      allowed = trustedMain(wc) || trustedShell(wc) || trustedPortal(wc);
    } else if (permission === 'autoplay' || permission === 'fullscreen') {
      allowed = trustedMain(wc) || trustedPortal(wc);
    } else if (permission === 'media') {
      // 实测 Electron 38 Linux：getDisplayMedia 的权限请求是 media 且 details.mediaTypes=[]；
      // getUserMedia 摄像头/麦克风则是 mediaTypes=["video"]/["audio"]（或两者）。只放行屏幕采集，
      // 摄像头/麦克风一律默认拒绝。display-capture 是独立的屏幕采集权限，同样只允许受控页面。
      const kinds = details && Array.isArray(details.mediaTypes) ? details.mediaTypes : null;
      allowed = mainFrameOk(details) && requestOriginOk(pageUrl, wc) && kinds !== null && kinds.length === 0;
    } else if (permission === 'display-capture') {
      allowed = mainFrameOk(details) && trustedCapture(wc);
    }
    // 其余权限（clipboard-read、geolocation、notifications、midi、hid、serial 等）默认拒绝。
    logger.info('权限请求 permission=' + permission + ' allowed=' + allowed +
      (permission === 'media' ? ' mediaTypes=' + JSON.stringify((details && details.mediaTypes) || []) : ''));
    callback(allowed);
  });

  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const frameOk = mainFrameOk(details);
    if (permission === 'clipboard-sanitized-write') {
      return frameOk && (trustedMain(wc) || trustedShell(wc) || trustedPortal(wc));
    }
    if (permission === 'autoplay' || permission === 'fullscreen') {
      return frameOk && (trustedMain(wc) || trustedPortal(wc));
    }
    if (permission === 'display-capture') {
      return frameOk && trustedCapture(wc);
    }
    if (permission === 'media') {
      // 权限检查对摄像头和麦克风都返回 false。Electron 对 getDisplayMedia 会继续走
      // setDisplayMediaRequestHandler；屏幕画面只由该受控 handler 的用户选择结果授予。
      return false;
    }
    // clipboard-read 及其他权限一律拒绝。第三方/跨域子帧不满足 trusted* 的 webContents 与主帧校验。
    return false;
  });

  setupCaptureHandler(ses, (request) => {
    const requester = request && request.frame ? request.frame : null;
    const target = mode === 'default'
      ? (mainWin && !mainWin.isDestroyed() ? mainWin.webContents : null)
      : (trustedPortal(relayViewWC) && relayKey === null ? relayViewWC : null);
    if (!target || !trustedCapture(target)) return false;
    if (!requester || requester !== target.mainFrame) return false;
    if (request && (request.videoRequested !== true || request.audioRequested !== false)) return false;
    return true;
  });
}
function setupSession() {
  setupPermissions(session.defaultSession, 'default');
  // 中转页在独立 persist:relay 分区里运行，权限必须单独声明
  setupPermissions(session.fromPartition('persist:relay'), 'portal');
}

// ---- 插件 Unix Socket 客户端 ----
// 插件在每个用户私有目录 /tmp/ts3ss-<uid>/ 下按 TS3 进程 PID 创建 s-<pid>.sock。
// 插件自动拉起辅助程序时会传 --pipe；用户手动启动时这里自动发现最新的 socket。
const forcedPipe = opts.pipe || '';
let discoverTimer = null;
let discoverDelay = 500;
let helperLockFile = '';
let helperLockAcquired = false;
let forcedReconnectTimer = null;
let ts3WatchTimer = null;
let connectedTs3Pid = 0;
let maintenanceMode = '';
let maintenanceBusy = false;
let discoverDeadline = 0;
const DISCOVERY_WINDOW_MS = 30000;

function clearDiscovery() {
  if (discoverTimer) { clearTimeout(discoverTimer); discoverTimer = null; }
  discoverDeadline = 0;
  discoverDelay = 500;
}

function startTs3Watch() {
  if (!forcedPipe || !(opts.ts3pid > 0) || ts3WatchTimer) return;
  const watchedPid = opts.ts3pid > 0 ? opts.ts3pid : ts3PidFromSocket(forcedPipe);
  if (!(watchedPid > 0)) return;
  ts3WatchTimer = setInterval(() => {
    if (closing || maintenanceMode) return;
    if (!pidAlive(watchedPid)) {
      logger.info('TS3 进程已退出，关闭插件启动的辅助程序 ts3pid=' + watchedPid);
      forceExit();
    }
  }, 2000);
  if (ts3WatchTimer.unref) ts3WatchTimer.unref();
}

function helperLockPath(ts3pid) {
  const uid = process.getuid ? process.getuid() : 0;
  const key = Number.isInteger(ts3pid) && ts3pid > 0 ? ts3pid : 0;
  return path.join('/tmp', 'ts3ss-' + uid, 'helper-' + key + '.lock');
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return err && err.code === 'EPERM'; }
}

function acquireHelperLock(ts3pid) {
  releaseHelperLock();
  const p = helperLockPath(ts3pid);
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(p, 'wx', 0o600);
      try { fs.writeSync(fd, String(process.pid)); } finally { fs.closeSync(fd); }
      helperLockFile = p;
      helperLockAcquired = true;
      return true;
    } catch (err) {
      if (!err || err.code !== 'EEXIST') {
        logger.info('创建辅助程序实例锁失败: ' + (err && err.message));
        return false;
      }
      let other = 0;
      try { other = parseInt(fs.readFileSync(p, 'utf8').trim(), 10); } catch (e) { /* ignore */ }
      if (pidAlive(other) && other !== process.pid) {
        logger.info('同一 TS3 的辅助程序已在运行 pid=' + other + '，本实例退出');
        return false;
      }
      try { fs.unlinkSync(p); } catch (e) { /* ignore */ }
    }
  }
  return true;
}

function releaseHelperLock() {
  if (!helperLockAcquired || !helperLockFile) { helperLockAcquired = false; helperLockFile = ''; return; }
  const p = helperLockFile;
  helperLockAcquired = false;
  helperLockFile = '';
  try {
    const cur = parseInt(fs.readFileSync(p, 'utf8').trim(), 10);
    if (cur === process.pid) fs.unlinkSync(p);
  } catch (e) { /* ignore */ }
}

function ts3PidFromSocket(sockPath) {
  const m = /s-(\d+)\.sock$/.exec(String(sockPath || ''));
  return m ? parseInt(m[1], 10) : 0;
}

function validSocketDir(dir) {
  try {
    const uid = process.getuid ? process.getuid() : 0;
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (st.uid !== uid) return false;
    if ((st.mode & 0o077) !== 0) return false;
    return true;
  } catch (e) { return false; }
}

function findPluginSocket() {
  try {
    const uid = process.getuid ? process.getuid() : 0;
    const dir = path.join('/tmp', 'ts3ss-' + uid);
    if (!validSocketDir(dir)) return null;
    if (opts.ts3pid > 0) {
      const exact = path.join(dir, 's-' + opts.ts3pid + '.sock');
      try {
        const st = fs.lstatSync(exact);
        if (st.isSocket() && st.uid === uid) return exact;
      } catch (e) { /* 精确 PID 的 socket 不存在则退回按最新 socket 发现 */ }
    }
    const files = fs.readdirSync(dir).filter((f) => /^s-\d+\.sock$/.test(f));
    let best = null;
    let bestM = -1;
    for (const f of files) {
      try {
        const full = path.join(dir, f);
        const st = fs.lstatSync(full);
        if (st.isSocket() && st.uid === uid && st.mtimeMs >= bestM) { bestM = st.mtimeMs; best = full; }
      } catch (err) { /* ignore */ }
    }
    return best;
  } catch (err) { return null; }
}

function scheduleDiscover(delay) {
  if (closing || discoverTimer) return;
  if (forcedPipe) return;
  if (!discoverDeadline) discoverDeadline = Date.now() + DISCOVERY_WINDOW_MS;
  discoverDelay = delay;
  discoverTimer = setTimeout(() => {
    discoverTimer = null;
    if (closing) return;
    if (Date.now() > discoverDeadline) {
      logger.info('TS3 未运行或插件未加载，停止自动发现 Socket（重新聚焦窗口时再试）');
      clearDiscovery();
      postPipeStatus(false);
      return;
    }
    const p = findPluginSocket();
    if (p) {
      // 保留本轮发现窗口与当前退避值：若连接到陈旧 socket 失败，
      // connect-failed 会按剩余窗口继续退避，不能在每次失败后重置为无限 30 秒。
      opts.pipe = p;
      startPipe();
    } else {
      scheduleDiscover(Math.min(discoverDelay * 2, 3000));
    }
  }, discoverDelay);
}

function startPipe() {
  if (!forcedPipe) {
    const found = findPluginSocket();
    if (!found) {
      if (discoverDelay === 500) {
        logger.info('未发现 TS3 插件 Socket，等待插件加载（/tmp/ts3ss-' + (process.getuid ? process.getuid() : 0) + '/s-*.sock）');
      }
      scheduleDiscover(discoverDelay);
      return;
    }
    opts.pipe = found;
  }
  const lockPid = opts.ts3pid > 0 ? opts.ts3pid : ts3PidFromSocket(opts.pipe);
  if (!acquireHelperLock(lockPid)) {
    closing = true;
    try { app.exit(0); } catch (e) { /* ignore */ }
    return;
  }
  if (forcedPipe) startTs3Watch();
  connectPipe(opts.pipe);
}

function connectPipe(sockPath) {
  const lockPid = opts.ts3pid > 0 ? opts.ts3pid : ts3PidFromSocket(sockPath);
  const client = new PipeClient(sockPath, VERSION);
  pipe = client;
  client.on('no-pipe', () => {
    logger.error('未指定 --pipe 参数，无法连接 TS3 插件');
    postPipeStatus(false);
  });
  client.on('connected', () => {
    if (pipe !== client) return;
    discoverDelay = 500;
    discoverDeadline = 0;
    connectedTs3Pid = lockPid > 0 ? lockPid : ts3PidFromSocket(sockPath);
    logger.info('已连接 TS3 插件通道 ' + sockPath);
    postPipeStatus(true);
  });
  client.on('connect-failed', (why) => {
    if (pipe !== client) return;
    logger.info('连接 TS3 插件通道失败: ' + (why && why.message ? why.message : String(why)));
    try { client.stop(); } catch (err) { /* ignore */ }
    pipe = null;
    if (closing) return;
    if (forcedPipe) { forceExit(); return; }
    releaseHelperLock();
    opts.pipe = '';
    if (!discoverDeadline) discoverDeadline = Date.now() + DISCOVERY_WINDOW_MS;
    // 陈旧 socket 仍在磁盘时会反复被 findPluginSocket 找到；失败重试同样指数退避并受同一截止时间约束。
    scheduleDiscover(Math.min(Math.max(discoverDelay * 2, 1000), 3000));
  });
  client.on('disconnected', (why) => {
    if (pipe !== client) return;
    if (!closing) logger.info('插件连接中断: ' + (why && why.message ? why.message : String(why)));
    postPipeStatus(false);
    if (closing) return;
    try { client.stop(); } catch (err) { /* ignore */ }
    pipe = null;
    if (forcedPipe && maintenanceMode) {
      logger.info('维护流程进行中，保持辅助程序运行以完成退出/修复/卸载引导');
      return;
    }
    if (forcedPipe) {
      // 插件拉起的辅助程序：TS3 退出/插件卸载后不应残留后台进程。
      // 先等 1.5 秒尝试重新连接（插件重载或 TS3 短暂重连），仍失败则退出。
      if (forcedReconnectTimer) clearTimeout(forcedReconnectTimer);
      forcedReconnectTimer = setTimeout(() => {
        forcedReconnectTimer = null;
        if (closing) return;
        let alive = false;
        try { const st = fs.lstatSync(sockPath); alive = st.isSocket(); } catch (e) { alive = false; }
        if (!alive) { forceExit(); return; }
        if (!pidAlive(lockPid)) { forceExit(); return; }
        if (!acquireHelperLock(lockPid)) { forceExit(); return; }
        const retry = new PipeClient(sockPath, VERSION);
        pipe = retry;
        let won = false;
        retry.on('connected', () => { won = true; discoverDelay = 500; connectedTs3Pid = lockPid > 0 ? lockPid : ts3PidFromSocket(sockPath); logger.info('已重新连接 TS3 插件通道 ' + sockPath); postPipeStatus(true); });
        retry.on('no-pipe', () => { forceExit(); });
        retry.on('connect-failed', (w) => {
          if (pipe !== retry) return;
          logger.info('重新连接 TS3 插件通道失败: ' + (w && w.message ? w.message : String(w)));
          pipe = null;
          try { retry.stop(); } catch (e) { /* ignore */ }
          if (!closing) forceExit();
        });
        retry.on('disconnected', (w) => {
          if (pipe !== retry) return;
          logger.info('插件连接再次中断: ' + (w && w.message ? w.message : String(w)));
          postPipeStatus(false);
          if (!closing) forceExit();
        });
        retry.on('line', (line) => handlePipeLine(line));
        retry.start();
        setTimeout(() => { if (!closing && !won && pipe === retry) { try { retry.stop(); } catch (e) { /* ignore */ } forceExit(); } }, 3000);
      }, 1500);
      return;
    }
    releaseHelperLock();
    opts.pipe = '';
    discoverDelay = 500;
    discoverDeadline = Date.now() + DISCOVERY_WINDOW_MS;
    scheduleDiscover(500);
  });
  client.on('line', (line) => handlePipeLine(line));
  client.start();
}

function maintenanceDialog(options) {
  return new Promise((resolve) => {
    const opts2 = Object.assign({ noLink: false }, options);
    let result;
    try {
      if (mainWin && !mainWin.isDestroyed()) {
        if (!mainWin.isVisible()) showFromBackground();
        result = dialog.showMessageBox(mainWin, opts2);
      } else {
        result = dialog.showMessageBox(opts2);
      }
    } catch (err) {
      logger.error('维护对话框失败: ' + (err && err.message ? err.message : String(err)));
      resolve({ response: opts2.cancelId != null ? opts2.cancelId : 1 });
      return;
    }
    Promise.resolve(result).then(resolve, (err) => {
      logger.error('维护对话框失败: ' + (err && err.message ? err.message : String(err)));
      resolve({ response: opts2.cancelId != null ? opts2.cancelId : 1 });
    });
  });
}

function maintenanceTs3Pid() {
  return connectedTs3Pid > 0 ? connectedTs3Pid : (opts.ts3pid > 0 ? opts.ts3pid : ts3PidFromSocket(forcedPipe || opts.pipe || ''));
}

function maintenanceTs3Running() {
  const pid = maintenanceTs3Pid();
  return pid > 0 && pidAlive(pid);
}

async function runMaintenance(action) {
  if (maintenanceBusy || closing) return;
  const isRepair = action === 'repair_install';
  maintenanceBusy = true;
  maintenanceMode = action;
  showFromBackground();
  logger.info('维护命令 action=' + action);
  try {
    if (!isRepair) {
      let r = await maintenanceDialog({
        type: 'warning',
        title: '卸载 TS3 ScreenShare 插件',
        message: '请先退出 TeamSpeak 3，再确认卸载插件',
        detail: '卸载顺序：\n1. 完全退出 TeamSpeak 3（Connections → Quit，不是只关闭窗口）\n2. 点击“继续卸载插件”，在确认框中确认移除当前用户的插件\n3. 可选：在终端卸载系统辅助程序：sudo apt remove ts3-screenshare\n\n只移除插件时，你的配置、日志、缓存和旧版本备份都会保留。\n本程序不会强制结束 TeamSpeak 3。',
        buttons: ['继续卸载插件…', '取消'],
        defaultId: 1,
        cancelId: 1
      });
      if (r.response !== 0) { logger.info('用户取消卸载插件引导'); return; }
      while (maintenanceTs3Running()) {
        r = await maintenanceDialog({
          type: 'warning',
          title: '请退出 TeamSpeak 3',
          message: '检测到 TeamSpeak 3 仍在运行',
          detail: '请在 TeamSpeak 3 中选择 Connections → Quit 完全退出，然后点击“重新检测”。\n为避免损坏正在加载的插件，本程序不会强制结束 TeamSpeak 3。',
          buttons: ['重新检测', '取消'],
          defaultId: 0,
          cancelId: 1
        });
        if (r.response !== 0) { logger.info('用户取消等待 TS3 退出'); return; }
      }
      const script = '/usr/bin/ts3-screenshare-uninstall-plugin';
      if (!fs.existsSync(script)) {
        await maintenanceDialog({ type: 'error', title: 'TS3 ScreenShare', message: '缺少卸载脚本', detail: '未找到 ' + script + '。请重新安装 ts3-screenshare 软件包后在终端运行 ts3-screenshare-uninstall-plugin。', buttons: ['确定'] });
        return;
      }
      // 脚本自己使用 kdialog/zenity 显示独立确认框；--yes 不在这里使用，必须让用户确认。
      const result = spawnSync(script, ['--gui'], { stdio: 'ignore', timeout: 300000 });
      if (result && result.error) logger.error('启动卸载脚本失败: ' + result.error.message);
      else logger.info('卸载脚本退出 status=' + (result ? result.status : 'unknown'));
      if (result && result.status === 0) {
        await maintenanceDialog({
          type: 'info',
          title: 'TS3 ScreenShare',
          message: '当前用户的插件已卸载',
          detail: '配置、日志、缓存和旧版本备份均已保留，其他 TS3 插件未受影响。\n\n如需继续卸载辅助程序与系统软件包，请在终端运行：\n\nsudo apt remove ts3-screenshare\n\n该命令不会删除 ~/.config/TS3ScreenShare、日志、缓存或备份。',
          buttons: ['完成']
        });
      }
    } else {
      const r = await maintenanceDialog({
        type: 'info',
        title: '修复安装 TS3 ScreenShare',
        message: '修复安装说明',
        detail: '修复不会删除配置、日志与备份。\n\n① 重新安装当前用户的 TS3 插件（无需 root，需要先完全退出 TeamSpeak 3）：\n点击“重新安装插件…”，程序会检测 TS3 是否已退出，再调用 ts3-screenshare-install-plugin。\n\n② 重新安装系统辅助程序（本地 .deb 重装）：在终端进入 .deb 所在目录后运行：\n\nsudo apt install --reinstall ./ts3-screenshare_1.2.4-1_amd64.deb\n\n重装完成后如插件未自动更新，请重新启动一次本程序。',
        buttons: ['重新安装插件…', '取消'],
        defaultId: 1,
        cancelId: 1
      });
      if (r.response !== 0) { logger.info('用户取消修复插件'); return; }
      while (maintenanceTs3Running()) {
        const w = await maintenanceDialog({
          type: 'warning',
          title: '请退出 TeamSpeak 3',
          message: '检测到 TeamSpeak 3 仍在运行',
          detail: '请选择 Connections → Quit 完全退出 TeamSpeak 3，然后点击“重新检测”。\n为避免替换正在加载的共享库，本程序不会强制结束 TeamSpeak 3。',
          buttons: ['重新检测', '取消'],
          defaultId: 0,
          cancelId: 1
        });
        if (w.response !== 0) { logger.info('用户取消等待 TS3 退出'); return; }
      }
      const script = '/usr/bin/ts3-screenshare-install-plugin';
      if (!fs.existsSync(script)) {
        await maintenanceDialog({ type: 'error', title: 'TS3 ScreenShare', message: '缺少插件安装脚本', detail: '未找到 ' + script + '。请先执行 sudo apt install --reinstall ./ts3-screenshare_1.2.4-1_amd64.deb 重新安装软件包。', buttons: ['确定'] });
        return;
      }
      const result = spawnSync(script, ['--gui'], { stdio: 'ignore', timeout: 300000 });
      if (result && result.error) logger.error('启动插件安装脚本失败: ' + result.error.message);
      else logger.info('安装脚本退出 status=' + (result ? result.status : 'unknown'));
    }
  } catch (err) {
    logger.error('维护流程异常: ' + (err && err.message ? err.message : String(err)));
  } finally {
    maintenanceBusy = false;
    maintenanceMode = '';
    if (forcedPipe && !maintenanceTs3Running()) setImmediate(() => { try { forceExit(); } catch (e) { /* ignore */ } });
  }
}
function handlePipeLine(line) {
  if (typeof line !== 'string' || !line || line.length > 262144) return;
  let type = '';
  let commandAction = '';
  let obj = null;
  try {
    obj = JSON.parse(line);
    if (!obj || typeof obj !== 'object') return;
    type = typeof obj.type === 'string' ? obj.type : '';
    if (type === 'command' && typeof obj.action === 'string') commandAction = obj.action;
  } catch (e) { return; }
  if (type === 'command' && (commandAction === 'repair_install' || commandAction === 'uninstall_plugin')) {
    runMaintenance(commandAction);
    return;
  }
  if (type !== 'ts3_state') logger.info('插件: ' + type);
  postToJs('{"type":"plugin","message":' + line + '}');
  if (type === 'command' || type === 'incoming_watch') {
    showFromBackground();
  } else if (type === 'shutdown') {
    if (!shutdownTimer) {
      shutdownTimer = setTimeout(() => {
        shutdownTimer = null;
        if (!closing) {
          logger.info('等待页面清理超时，关闭窗口');
          forceExit();
        }
      }, 1500);
    }
  }
}

// ---- 应用启动 ----
if (gotSingleInstanceLock) app.whenReady().then(() => {
  logger.init(opts.ts3pid);
  config = new HostConfig();
  logger.info('TS3 ScreenShare Linux 启动 version=' + VERSION + ' ts3pid=' + opts.ts3pid + ' background=' + opts.background + ' electron=' + process.versions.electron);
  if (!fs.existsSync(WEB_ROOT)) logger.error('wwwroot 目录不存在: ' + WEB_ROOT);

  protocol.handle('app', (request) => {
    let p;
    try { p = decodeURIComponent(new URL(request.url).pathname); } catch (e) { return new Response('Bad Request', { status: 400 }); }
    if (!p || p === '/') p = '/index.html';
    const filePath = path.normalize(path.join(WEB_ROOT, p));
    if (filePath !== WEB_ROOT && !filePath.startsWith(WEB_ROOT + path.sep)) return new Response('Forbidden', { status: 403 });
    try {
      const data = fs.readFileSync(filePath);
      const type = MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream';
      return new Response(data, { status: 200, headers: { 'content-type': type, 'cache-control': 'no-store' } });
    } catch (e) {
      return new Response('Not Found', { status: 404 });
    }
  });

  Menu.setApplicationMenu(null);
  setupSession();
  createMainWindow();

  ipcMain.on('webview-message', (event, raw) => {
    if (!mainWin || mainWin.isDestroyed() || event.sender !== mainWin.webContents) return;
    handleWebMessage(raw);
  });

  startPipe();
});

app.on('window-all-closed', () => {
  app.quit();
});

app.on('browser-window-focus', () => {
  if (closing || forcedPipe || pipe || discoverTimer) return;
  // 用户重新聚焦窗口时允许再尝试发现一轮，窗口空闲时不保留轮询定时器。
  discoverDeadline = Date.now() + DISCOVERY_WINDOW_MS;
  discoverDelay = 500;
  scheduleDiscover(500);
});

app.on('will-quit', () => {
  if (ts3WatchTimer) { clearInterval(ts3WatchTimer); ts3WatchTimer = null; }
  releaseHelperLock();
});

process.on('uncaughtException', (err) => {
  try { logger.error('uncaughtException: ' + (err && err.stack ? err.stack : String(err))); } catch (e) { /* ignore */ }
  try { forceExit(); } catch (e) { /* ignore */ }
});
process.on('unhandledRejection', (err) => {
  try { logger.error('unhandledRejection: ' + (err && err.stack ? err.stack : String(err))); } catch (e) { /* ignore */ }
});
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => { try { forceExit(); } catch (e) { try { app.exit(0); } catch (ee) { /* ignore */ } } });
}
