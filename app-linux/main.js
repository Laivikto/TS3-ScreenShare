'use strict';
// TS3 ScreenShare Linux 辅助程序：Electron 主进程（对应 Windows 版 MainForm.cs + HostConfig.cs + Logger.cs + RelayWindow.cs）
const {
  app, BrowserWindow, Menu, dialog, ipcMain, session, protocol,
  desktopCapturer, shell, net
} = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { spawn } = require('child_process');

const logger = require('./lib/logger');
const { HostConfig, VERSION } = require('./lib/config');
const { PipeClient } = require('./lib/pipe-client');
const {
  RELAY_KEY_RE, normalizeRelayUrl, isPortalPageUrl, isPortalOrigin, isWatchUrl, isAllowedPortalNavigation, parseRelayAddress,
  siteForUrl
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
// Do not contact Chromium background services (component updates, variations, etc.).
// A relay server is contacted only after the user has saved its address.
app.commandLine.appendSwitch('disable-background-networking');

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
let relaySite = null;
let relaySession = null;
let relayActivity = false;
let relayViewCleanup = [];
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
  // Logs/reports must never include configured server addresses, invite keys, tokens or credentials.
  return String(text || '')
    .replace(/\bhttps?:\/\/[^\s\"'<>]+/gi, '[URL 已隐藏]')
    .replace(/[?&#](?:watch|invite|key|token|access_token|password)=[^\s&]+/gi, '[敏感参数已隐藏]')
    .replace(/("(?:key|invite|token|password|secret|authorization)"\s*:\s*")[^"]+(")/gi, '$1***$2')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[JWT 已隐藏]');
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
    case 'relay_activity':
      if (typeof msg.active === 'boolean') relayActivity = msg.active;
      break;
    case 'save_relay': {
      const display = (r) => postToJs(JSON.stringify({ type: 'relay_config', url: r.url, saved: !!r.saved, error: r.error || '' }));
      const current = config.getRelayUrl();
      if (relayActivity || (relayWin && !relayWin.isDestroyed())) {
        display({ url: current, saved: false, error: '请先结束共享、观看或待处理的申请，再修改转发地址。' });
        break;
      }
      const old = current;
      const result = config.setRelayUrl(msg.url);
      if (!result.ok) {
        logger.info('转发地址保存被拒绝：格式无效或写入失败');
        display({ url: current, saved: false, error: result.error });
        break;
      }
      if (old !== result.url) {
        // Address changed or cleared: close the old window, reject handlers and wipe only that origin's login cache.
        deactivateRelaySite();
        logger.info('自建转发设置已更新 configured=' + (result.url ? 'yes' : 'no'));
      } else {
        logger.info('自建转发设置已保存 configured=' + (result.url ? 'yes' : 'no'));
      }
      display({ url: result.url, saved: true, error: '' });
      break;
    }
    case 'ready': {
      webReady = true;
      postToJs(JSON.stringify({type:'relay_config',url:config.getRelayUrl(),saved:false,error:''}));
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
        if (typeof msg.key !== 'string' || !RELAY_KEY_RE.test(msg.key)) { logger.info('拒绝格式非法的转发邀请参数'); break; }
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

// ---- 中继窗口：按规范化站点隔离会话，权限/导航/IPC 全部绑定到当前站点和角色 ----
// No relay URL is read from the environment or has a default. Only the saved user setting is used.
function sameSession(a, b) {
  return !!a && !!b && (a === b || (a.storagePath && b.storagePath && a.storagePath === b.storagePath));
}

function clearRelayViewCleanup() {
  for (const [wc, event, fn] of relayViewCleanup) {
    try { wc.removeListener(event, fn); } catch (e) { /* wc may be gone */ }
  }
  relayViewCleanup = [];
}

function closeRelayWindow() {
  clearRelayViewCleanup();
  const win = relayWin;
  if (win && !win.isDestroyed()) { try { win.close(); } catch (e) { try { win.destroy(); } catch (ee) { /* ignore */ } } }
}

function revokeRelaySession(ses) {
  if (!ses) return;
  for (const method of ['setPermissionRequestHandler', 'setPermissionCheckHandler', 'setDisplayMediaRequestHandler']) {
    try { if (typeof ses[method] === 'function') ses[method](null); } catch (e) { /* best effort */ }
  }
  // Changing/clearing the saved site invalidates that site's login cache. The session is origin-isolated,
  // so data belonging to any other site is not touched.
  try { Promise.resolve(ses.clearStorageData()).catch(() => {}); } catch (e) { /* ignore */ }
  try { Promise.resolve(ses.clearCache()).catch(() => {}); } catch (e) { /* ignore */ }
}

function deactivateRelaySite() {
  const hadWindow = !!(relayWin && !relayWin.isDestroyed());
  closeRelayWindow();
  clearRelayViewCleanup();
  relayViewWC = null;
  const oldSession = relaySession;
  relaySite = null;
  relaySession = null;
  revokeRelaySession(oldSession);
  if (hadWindow && !closing) postToJs('{"type":"cast_closed"}');
}

function activateRelaySite() {
  const configured = normalizeRelayUrl(config ? config.getRelayUrl() : '');
  if (!configured) {
    if (relaySite || relaySession || relayWin) deactivateRelaySite();
    return null;
  }
  if (relaySite && relaySession && relaySite.url === configured) return { site: relaySite, ses: relaySession };
  if (relaySite || relaySession || relayWin) deactivateRelaySite();
  const site = siteForUrl(configured);
  if (!site) return null;
  const ses = session.fromPartition(site.partition);
  relaySite = site;
  relaySession = ses;
  setupPermissions(ses, 'portal', site);
  return { site, ses };
}

function addRelayViewListener(wc, event, fn) {
  wc.on(event, fn);
  relayViewCleanup.push([wc, event, fn]);
}

function guardRelayWebContents(wc, site, roleKey, win) {
  const current = () => relaySite === site && sameSession(relaySession, wc.session) &&
    relayWin === win && !win.isDestroyed() && relayViewWC === wc && !wc.isDestroyed();
  const clearSharedAddress = () => {
    if (roleKey !== null) return;
    if (relayWin && !relayWin.isDestroyed()) relayWin.webContents.send('relay-address', '');
    if (!closing) postToJs('{"type":"cast_address","key":""}');
  };
  const checkMainNavigation = (event, url) => {
    if (!current() || !isAllowedPortalNavigation(url, site.url, roleKey)) { event.preventDefault(); return; }
    clearSharedAddress();
  };
  addRelayViewListener(wc, 'will-navigate', checkMainNavigation);
  addRelayViewListener(wc, 'will-redirect', checkMainNavigation);
  addRelayViewListener(wc, 'will-frame-navigate', (event, url, _inPlace, isMainFrame) => {
    if (!current()) { event.preventDefault(); return; }
    if (isMainFrame !== false) { if (!isAllowedPortalNavigation(url, site.url, roleKey)) event.preventDefault(); return; }
    // Login forms may use same-origin frames; third-party frames must never inherit the portal preload/session.
    let origin = '';
    try { const u = new URL(url); if (u.protocol === 'https:' && !u.username && !u.password) origin = u.origin; } catch (e) { /* invalid */ }
    if (origin !== site.origin) event.preventDefault();
  });
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  addRelayViewListener(wc, 'will-attach-webview', (event) => { event.preventDefault(); });
  addRelayViewListener(wc, 'before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    const key = String(input.key || '');
    if (key === 'F12' || key === 'F5') { event.preventDefault(); return; }
    if (input.control && ['+', '-', '=', '0', 'r', 'R'].includes(key)) event.preventDefault();
    if (input.control && input.shift && ['I', 'i', 'J', 'j', 'C', 'c'].includes(key)) event.preventDefault();
  });
  addRelayViewListener(wc, 'devtools-opened', () => { try { wc.closeDevTools(); } catch (e) { /* ignore */ } });
  addRelayViewListener(wc, 'destroyed', () => {
    if (relayViewWC === wc) relayViewWC = null;
    if (relaySite === site) clearRelayViewCleanup();
  });
}

function showRelayWindow(key) {
  const activated = activateRelaySite();
  if (!activated) {
    logger.info('未配置自建转发地址，拒绝打开服务器转发窗口');
    postToJs('{"type":"cast_closed"}');
    return;
  }
  const { site, ses } = activated;
  const roleKey = key == null ? null : key;
  if (roleKey !== null && (typeof roleKey !== 'string' || !RELAY_KEY_RE.test(roleKey))) return;
  if (relayWin && !relayWin.isDestroyed()) {
    if (relaySite === site && relayKey === roleKey) {
      if (relayWin.isMinimized()) relayWin.restore();
      relayWin.show();
      relayWin.focus();
      return;
    }
    closeRelayWindow();
  }
  relayKey = roleKey;
  relayViewWC = null;
  clearRelayViewCleanup();
  const shellPreload = path.join(APP_DIR, 'relay-shell-preload.js');
  const relayPreload = path.join(APP_DIR, 'relay-preload.js');
  const shellUrl = pathToFileURL(path.join(APP_DIR, 'relay-shell.html')).toString();
  const win = new BrowserWindow({
    width: 1040,
    height: 780,
    title: roleKey === null ? 'TS3 ScreenShare · 服务器转发' : 'TS3 ScreenShare · 观看投屏',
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
  relayWin = win;
  if (roleKey !== null) win.maximize();
  win.webContents.on('will-attach-webview', (event, webPreferences, params) => {
    if (relayWin !== win || relaySite !== site || relaySession !== ses) { event.preventDefault(); return; }
    // Force the controlled preload and sandbox; the guest is pinned to this exact origin and role.
    delete webPreferences.preloadURL;
    webPreferences.preload = relayPreload;
    webPreferences.nodeIntegration = false;
    webPreferences.nodeIntegrationInSubFrames = false;
    webPreferences.contextIsolation = true;
    webPreferences.sandbox = true;
    webPreferences.webSecurity = true;
    webPreferences.allowRunningInsecureContent = false;
    webPreferences.webviewTag = false;
    if (!params || params.partition !== site.partition) { event.preventDefault(); return; }
    if (roleKey === null) {
      if (!isPortalPageUrl(params.src, site.url)) { event.preventDefault(); return; }
    } else if (!isWatchUrl(params.src, site.url, roleKey)) { event.preventDefault(); return; }
  });
  win.webContents.on('did-attach-webview', (_event, wc) => {
    if (relayWin !== win || relaySite !== site || !sameSession(wc.session, ses)) {
      try { wc.destroy(); } catch (e) { /* ignore */ }
      return;
    }
    relayViewWC = wc;
    guardRelayWebContents(wc, site, roleKey, win);
  });
  win.webContents.on('will-navigate', (event, url) => { if (url !== shellUrl) event.preventDefault(); });
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('did-finish-load', () => {
    if (relayWin !== win || win.isDestroyed() || relaySite !== site) return;
    win.webContents.send('relay-init', {
      url: roleKey === null ? site.url : site.url + '#watch=' + roleKey,
      showBar: roleKey === null,
      partition: site.partition
    });
  });
  win.on('closed', () => {
    if (relayWin !== win) return;
    clearRelayViewCleanup();
    relayWin = null;
    relayViewWC = null;
    relayKey = null;
    if (!closing) postToJs('{"type":"cast_closed"}');
  });
  win.loadFile(path.join(APP_DIR, 'relay-shell.html')).catch(() => logger.error('加载转发窗口失败'));
}

ipcMain.on('relay-home', (event) => {
  if (!relayWin || relayWin.isDestroyed() || !relaySite || !relayViewWC || relayViewWC.isDestroyed()) return;
  if (event.sender !== relayWin.webContents || event.senderFrame !== relayWin.webContents.mainFrame) return;
  if (relayKey !== null || !sameSession(relayViewWC.session, relaySession)) return;
  relayViewWC.loadURL(relaySite.url).catch(() => logger.error('返回转发页失败'));
});

ipcMain.on('relay-message', (event, address) => {
  if (!relaySite || !relaySession || !relayWin || relayWin.isDestroyed()) return;
  if (!relayViewWC || relayViewWC.isDestroyed() || event.sender !== relayViewWC || event.senderFrame !== relayViewWC.mainFrame) return;
  if (!sameSession(relayViewWC.session, relaySession) || relayKey !== null) return;
  if (typeof address !== 'string' || address.length > 400) return;
  // A guest on a login/other page may not publish an invite. Only the exact configured share page may.
  if (!isPortalPageUrl(relayViewWC.getURL(), relaySite.url)) return;
  let key = '';
  if (address !== '') {
    key = parseRelayAddress(address, relaySite.url);
    if (!key) return;
  }
  relayWin.webContents.send('relay-address', address);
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

function setupPermissions(ses, mode, site) {
  const activeSite = () => mode === 'portal' && !!site && relaySite === site && sameSession(relaySession, ses);
  const trustedMain = (wc) => mode === 'default' && !!wc && !!mainWin && !mainWin.isDestroyed() &&
    wc === mainWin.webContents && isLocalPage(wc.getURL());
  const trustedShell = (wc) => mode === 'default' && !!wc && !!relayWin && !relayWin.isDestroyed() &&
    wc === relayWin.webContents && isRelayShellUrl(wc.getURL());
  const trustedPortal = (wc) => activeSite() && !!wc && wc === relayViewWC && !wc.isDestroyed() &&
    sameSession(wc.session, ses) && isAllowedPortalNavigation(wc.getURL(), site.url, relayKey);
  // Only two controlled documents may capture: the local main page, or the exact share page for the active site
  // opened in the sharer window (no watch key). Viewers/login pages can never capture; camera/mic are always denied.
  const trustedCapture = (wc) => {
    if (mode === 'default') return trustedMain(wc);
    return trustedPortal(wc) && relayKey === null && isPortalPageUrl(wc.getURL(), site.url);
  };
  const mainFrameOk = (details) => !details || details.isMainFrame !== false;
  const portalOriginOk = (origin) => activeSite() && isPortalOrigin(origin, site.url);

  ses.setPermissionRequestHandler((wc, permission, callback, details) => {
    let allowed = false;
    if (permission === 'clipboard-sanitized-write') {
      allowed = trustedMain(wc) || trustedShell(wc) || trustedPortal(wc);
    } else if (permission === 'autoplay' || permission === 'fullscreen') {
      allowed = trustedMain(wc) || trustedPortal(wc);
    } else if (permission === 'media') {
      // Electron 38 Linux: getDisplayMedia emits mediaTypes=[]; getUserMedia emits non-empty audio/video kinds.
      // Empty kinds alone are not consent: require the exact local main frame or the exact sharer portal page.
      const kinds = details && Array.isArray(details.mediaTypes) ? details.mediaTypes : null;
      const page = wc && wc.getURL ? wc.getURL() : '';
      allowed = mainFrameOk(details) && kinds !== null && kinds.length === 0 &&
        (mode === 'default' ? trustedMain(wc) : (trustedCapture(wc) && isPortalPageUrl(page, site.url)));
    } else if (permission === 'display-capture') {
      allowed = mainFrameOk(details) && trustedCapture(wc);
    }
    // clipboard-read, camera, microphone, geolocation, notifications, USB/serial/HID etc. are denied by default.
    logger.info('权限请求 permission=' + permission + ' allowed=' + allowed +
      (permission === 'media' ? ' mediaTypes=' + JSON.stringify((details && details.mediaTypes) || []) : ''));
    callback(allowed);
  });

  ses.setPermissionCheckHandler((wc, permission, requestingOrigin, details) => {
    const frameOk = mainFrameOk(details);
    const originOk = mode === 'default' ? true : portalOriginOk(requestingOrigin);
    if (!frameOk || !originOk) return false;
    if (permission === 'clipboard-sanitized-write') {
      return trustedMain(wc) || trustedShell(wc) || trustedPortal(wc);
    }
    if (permission === 'autoplay' || permission === 'fullscreen') {
      return trustedMain(wc) || trustedPortal(wc);
    }
    if (permission === 'display-capture') return trustedCapture(wc);
    // Camera/mic and all other checks are denied. getDisplayMedia proceeds to the controlled capture handler.
    return false;
  });

  setupCaptureHandler(ses, (request) => {
    if (!activeSite() && mode === 'portal') return false;
    const requester = request && request.frame ? request.frame : null;
    const target = mode === 'default'
      ? (mainWin && !mainWin.isDestroyed() ? mainWin.webContents : null)
      : (trustedCapture(relayViewWC) ? relayViewWC : null);
    if (!target || !trustedCapture(target) || !requester || requester !== target.mainFrame) return false;
    if (request && (request.videoRequested !== true || request.audioRequested !== false)) return false;
    return true;
  });
}
function setupSession() {
  setupPermissions(session.defaultSession, 'default');
  // Portal sessions are created lazily per normalized origin when a relay window opens; no pre-connection.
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
let maintenanceProc = null;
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
          if (!closing && !maintenanceMode) forceExit();
        });
        retry.on('disconnected', (w) => {
          if (pipe !== retry) return;
          logger.info('插件连接再次中断: ' + (w && w.message ? w.message : String(w)));
          postPipeStatus(false);
          if (!closing && !maintenanceMode) forceExit();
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

function findDialogTool() {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const name of ['kdialog', 'zenity', 'xmessage']) {
    for (const dir of dirs) {
      try {
        const st = fs.statSync(path.join(dir, name));
        if (st.isFile() && (st.mode & 0o111)) return name;
      } catch (e) { /* next */ }
    }
  }
  return '';
}

function runMaintenance(action) {
  if (maintenanceBusy || closing) return;
  if (action !== 'repair_install' && action !== 'uninstall_plugin') return;
  const isRepair = action === 'repair_install';
  maintenanceBusy = true;
  maintenanceMode = action;
  showFromBackground();
  logger.info('维护命令 action=' + action);
  const script = isRepair ? '/usr/bin/ts3-screenshare-install-plugin' : '/usr/bin/ts3-screenshare-uninstall-plugin';
  const finish = () => {
    maintenanceBusy = false;
    maintenanceMode = '';
    if (forcedPipe && !maintenanceTs3Running()) setImmediate(() => { try { forceExit(); } catch (e) { /* ignore */ } });
  };
  if (process.getuid && process.getuid() === 0) {
    logger.info('拒绝以 root 身份维护普通用户的插件');
    maintenanceDialog({ type: 'error', title: 'TS3 ScreenShare', message: '请不要以 root 运行维护流程', detail: '请从实际运行 TeamSpeak 3 的普通桌面用户启动本程序，再通过菜单执行修复或卸载。', buttons: ['确定'] }).then(finish, finish);
    return;
  }
  if (!findDialogTool()) {
    logger.error('缺少图形对话框工具，无法显示维护确认');
    maintenanceDialog({ type: 'error', title: 'TS3 ScreenShare · 无法显示维护确认', message: '系统中未找到 kdialog、zenity 或 xmessage', detail: '请安装 zenity 或 kdialog 后重试，例如：sudo apt install zenity\n也可以在终端运行：\n' + script + ' --gui', buttons: ['确定'] }).then(finish, finish);
    return;
  }
  if (!fs.existsSync(script)) {
    logger.error('缺少维护脚本 ' + script);
    maintenanceDialog({ type: 'error', title: 'TS3 ScreenShare', message: isRepair ? '缺少插件安装脚本' : '缺少卸载脚本', detail: '未找到 ' + script + '。\n\n请重新安装 ts3-screenshare 软件包：\nsudo apt install --reinstall ./ts3-screenshare_' + VERSION + '-1_amd64.deb', buttons: ['确定'] }).then(finish, finish);
    return;
  }
  const maintScript = path.join(APP_DIR, 'maintenance.js');
  if (!fs.existsSync(maintScript)) {
    logger.error('缺少独立维护进程脚本');
    maintenanceDialog({ type: 'error', title: 'TS3 ScreenShare', message: '缺少维护组件', detail: '未找到 ' + maintScript + '。请重新安装 ts3-screenshare_' + VERSION + '-1_amd64.deb。', buttons: ['确定'] }).then(finish, finish);
    return;
  }
  // Independent ordinary-user process: it owns all confirmation dialogs and may outlive both TS3 and this companion.
  // No blocking dialog/spawnSync is used here; the main process event loop stays responsive.
  let child;
  try {
    child = spawn(process.execPath, [maintScript, '--action', action, '--version', VERSION, '--ts3pid', String(maintenanceTs3Pid()), '--log', path.join(logger.logDir(), 'maintenance.log')], {
      detached: true,
      stdio: 'ignore',
      env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' })
    });
  } catch (err) {
    logger.error('启动独立维护进程失败: ' + (err && err.code ? err.code : String(err)));
    maintenanceDialog({ type: 'error', title: 'TS3 ScreenShare', message: '无法启动维护流程', detail: '请检查安装完整性，或在终端运行 ' + script + ' --gui。', buttons: ['确定'] }).then(finish, finish);
    return;
  }
  maintenanceProc = child;
  child.once('error', (err) => {
    logger.error('独立维护进程错误: ' + (err && err.message ? err.message : String(err)));
    if (maintenanceProc === child) maintenanceProc = null;
    finish();
  });
  child.once('exit', (code) => {
    logger.info('独立维护进程结束 code=' + code);
    if (maintenanceProc === child) maintenanceProc = null;
    finish();
  });
  child.unref();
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
    if (!mainWin || mainWin.isDestroyed() || !mainWin.webContents || event.sender !== mainWin.webContents) return;
    // Only the local top-level UI may change configuration. Subframes, relay portals and other windows are rejected.
    let frameOk = false;
    try { frameOk = event.senderFrame === mainWin.webContents.mainFrame && isLocalPage(event.senderFrame.url); } catch (e) { frameOk = false; }
    if (!frameOk) return;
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
