'use strict';
// TS3 ScreenShare Linux 辅助程序：Electron 主进程（对应 Windows 版 MainForm.cs + HostConfig.cs + Logger.cs + RelayWindow.cs）
const {
  app, BrowserWindow, Menu, dialog, ipcMain, session, protocol,
  desktopCapturer, shell, net
} = require('electron');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');

const logger = require('./lib/logger');
const { HostConfig, VERSION } = require('./lib/config');
const { PipeClient } = require('./lib/pipe-client');

const RELAY_URL = 'https://laavikto.online/ts-share/';
const RELAY_ORIGIN = 'https://laavikto.online';
const RELAY_KEY_RE = /^[A-Za-z0-9_-]{32}$/;
const RELAY_ADDRESS_RE = /^https:\/\/laavikto\.online\/ts-share\/#watch=[A-Za-z0-9_-]{32}$/;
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

function isLocalPage(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'app:' && u.host === 'ts3ss' && u.pathname === '/index.html';
  } catch (e) { return false; }
}

function isPortalUrl(raw) {
  try {
    const u = new URL(raw);
    return u.protocol === 'https:' && u.host === 'laavikto.online' && u.port === '' && !u.username && !u.password;
  } catch (e) { return false; }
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
  if (shutdownTimer) { clearTimeout(shutdownTimer); shutdownTimer = null; }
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
    case 'ready': {
      webReady = true;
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
      const level = typeof msg.level === 'string' ? msg.level : 'info';
      let text = typeof msg.msg === 'string' ? msg.msg : '';
      if (text.length > 2000) text = text.slice(0, 2000);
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
      const relayK = (typeof msg.key === 'string' && msg.key) ? msg.key : null;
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
    if (!isPortalUrl(url)) { event.preventDefault(); return; }
    if (relayKey != null) {
      try { if (new URL(url).pathname !== '/ts-share/') { event.preventDefault(); return; } } catch (e) { event.preventDefault(); }
    }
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
    if (!isPortalUrl(params.src)) { event.preventDefault(); return; }
    if (key != null) {
      try { if (new URL(params.src).pathname !== '/ts-share/') { event.preventDefault(); return; } } catch (e) { event.preventDefault(); }
    }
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

function isPortalPageUrl(raw) {
  if (!isPortalUrl(raw)) return false;
  try { return new URL(raw).pathname === '/ts-share/'; } catch (e) { return false; }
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
  if (address !== '' && !RELAY_ADDRESS_RE.test(address)) return;
  if (relayWin && !relayWin.isDestroyed()) relayWin.webContents.send('relay-address', address);
  const key = address ? address.slice(-32) : '';
  postToJs('{"type":"cast_address","key":' + JSON.stringify(key) + '}');
});

// ---- 权限与屏幕共享 ----
function setupSession() {
  const ses = session.defaultSession;
  // 注意：主进程是 Node 环境，new URL('app://ts3ss/x').origin 会得到 'null'（Node 不知道自定义 scheme 已注册为 standard），
  // 因此这里用字符串前缀判断来源，不依赖 URL.origin。
  const trustedUrl = (u) => { const s = String(u || ''); return s === 'app://ts3ss' || s.startsWith('app://ts3ss/') || s === 'https://laavikto.online' || s.startsWith('https://laavikto.online/'); };
  ses.setPermissionRequestHandler((wc, permission, callback) => {
    logger.info('权限请求 permission=' + permission);
    const pageUrl = wc.getURL();
    const allowed = ['fullscreen', 'clipboard-sanitized-write', 'clipboard-read', 'media', 'display-capture'];
    if (permission === 'clipboard-sanitized-write') return callback(true);
    if (trustedUrl(pageUrl) && allowed.includes(permission)) return callback(true);
    if (permission === 'autoplay') return callback(true);
    logger.info('权限被拒绝 permission=' + permission + ' url=' + pageUrl);
    callback(false);
  });
  ses.setPermissionCheckHandler((wc, permission, requestingOrigin) => {
    const allowed = ['fullscreen', 'clipboard-sanitized-write', 'clipboard-read', 'autoplay', 'media', 'display-capture'];
    if (!allowed.includes(permission)) return false;
    if (permission === 'autoplay' || permission === 'clipboard-sanitized-write') return true;
    return trustedUrl(requestingOrigin);
  });
  // 屏幕采集：Wayland 下优先使用系统选择器（xdg-desktop-portal + PipeWire）；不可用时用本程序选择框
  ses.setDisplayMediaRequestHandler(async (request, callback) => {
    try {
      logger.info('getDisplayMedia 请求：打开屏幕/窗口选择器');
      const sources = await desktopCapturer.getSources({
        types: ['screen', 'window'],
        thumbnailSize: { width: 0, height: 0 },
        fetchWindowIcons: false
      });
      if (!sources || !sources.length) { callback(null); return; }
      const list = sources.slice(0, 16);
      const buttons = list.map((s) => (String(s.id).startsWith('screen:') ? '屏幕：' : '窗口：') + String(s.name || s.id));
      buttons.push('取消');
      const parent = relayWin && !relayWin.isDestroyed() && relayWin.isFocused() ? relayWin : (mainWin && !mainWin.isDestroyed() ? mainWin : undefined);
      const opts = { type: 'question', title: 'TS3 ScreenShare', message: '选择要共享的屏幕或窗口', buttons, defaultId: 0, cancelId: buttons.length - 1, noLink: true };
      const res = parent ? await dialog.showMessageBox(parent, opts) : await dialog.showMessageBox(opts);
      if (res.response < 0 || res.response >= list.length) { callback(null); return; }
      const source = list[res.response];
      logger.info('已选择屏幕共享源 type=' + (String(source.id).startsWith('screen:') ? 'screen' : 'window'));
      callback({ video: source });
    } catch (err) {
      logger.info('屏幕选择失败或已取消: ' + (err && err.message));
      callback(null);
    }
  }, { useSystemPicker: true });
}

// ---- 插件 Unix Socket 客户端 ----
// 插件在每个用户私有目录 /tmp/ts3ss-<uid>/ 下按 TS3 进程 PID 创建 s-<pid>.sock。
// 插件自动拉起辅助程序时会传 --pipe；用户手动启动时这里自动发现最新的 socket。
const forcedPipe = opts.pipe || '';
let discoverTimer = null;

function findPluginSocket() {
  try {
    const uid = process.getuid ? process.getuid() : 0;
    const dir = path.join('/tmp', 'ts3ss-' + uid);
    const files = fs.readdirSync(dir).filter((f) => /^s-\d+\.sock$/.test(f));
    let best = null;
    let bestM = -1;
    for (const f of files) {
      try {
        const st = fs.statSync(path.join(dir, f));
        if (st.isSocket() && st.mtimeMs >= bestM) { bestM = st.mtimeMs; best = path.join(dir, f); }
      } catch (err) { /* ignore */ }
    }
    return best;
  } catch (err) { return null; }
}

function startPipe() {
  if (!forcedPipe) {
    const found = findPluginSocket();
    if (!found) {
      if (!discoverTimer) {
        logger.info('未发现 TS3 插件 Socket，等待插件加载（/tmp/ts3ss-' + (process.getuid ? process.getuid() : 0) + '/s-*.sock）');
        discoverTimer = setInterval(() => {
          if (closing) { clearInterval(discoverTimer); discoverTimer = null; return; }
          const p = findPluginSocket();
          if (p) {
            clearInterval(discoverTimer); discoverTimer = null;
            opts.pipe = p;
            connectPipe(p);
          }
        }, 1000);
      }
      return;
    }
    opts.pipe = found;
  }
  connectPipe(opts.pipe);
}

function connectPipe(sockPath) {
  pipe = new PipeClient(sockPath, VERSION);
  pipe.on('no-pipe', () => {
    logger.error('未指定 --pipe 参数，无法连接 TS3 插件');
    postPipeStatus(false);
  });
  pipe.on('connected', () => {
    logger.info('已连接 TS3 插件通道 ' + sockPath);
    postPipeStatus(true);
  });
  pipe.on('disconnected', (why) => {
    if (!closing) logger.info('插件连接中断: ' + (why && why.message ? why.message : String(why)));
    postPipeStatus(false);
    // 自动发现模式下，原 TS3 进程可能已退出：重新扫描新的 socket
    if (!closing && !forcedPipe && pipe) {
      try { pipe.stop(); } catch (err) { /* ignore */ }
      pipe = null;
      opts.pipe = '';
      startPipe();
    }
  });
  pipe.on('line', (line) => handlePipeLine(line));
  pipe.start();
}

function showMaintenanceInfo(action) {
  const isRepair = action === 'repair_install';
  const detail = isRepair
    ? 'Linux 版使用系统包管理器维护，请执行：\n\nsudo apt install --reinstall ts3-screenshare\n\n插件文件位于 ~/.ts3client/plugins/libTS3ScreenShare_linux64.so，可运行 ts3-screenshare-install-plugin 重新安装。'
    : 'Linux 版卸载方式：\n\nsudo apt remove ts3-screenshare\n\n若插件仍在 TS3 插件目录中，请运行 ts3-screenshare-uninstall-plugin 移除 ~/.ts3client/plugins/libTS3ScreenShare_linux64.so。';
  const options = { type: 'info', title: 'TS3 ScreenShare', message: isRepair ? '修复安装' : '卸载插件', detail, buttons: ['确定'] };
  try {
    if (mainWin && !mainWin.isDestroyed()) dialog.showMessageBox(mainWin, options);
    else dialog.showMessageBox(options);
  } catch (e) { /* ignore */ }
  logger.info('维护命令（Linux 无独立维护程序）action=' + action);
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
    showMaintenanceInfo(commandAction);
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
app.whenReady().then(() => {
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

process.on('uncaughtException', (err) => {
  try { logger.error('uncaughtException: ' + (err && err.stack ? err.stack : String(err))); } catch (e) { /* ignore */ }
});
process.on('unhandledRejection', (err) => {
  try { logger.error('unhandledRejection: ' + (err && err.stack ? err.stack : String(err))); } catch (e) { /* ignore */ }
});
