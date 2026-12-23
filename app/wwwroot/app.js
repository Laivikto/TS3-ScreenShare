/* TS3 ScreenShare V1.2.5 本地界面逻辑（WebView2 内运行）
 * 信令方式：TS3 插件消息（定向分片传输、同频道授权；不访问自建信令服务）
 * 媒体：直连 P2P（公共 STUN，无 TURN）或仅在用户显式配置可信站点后，经该站点 LiveKit SFU 转发（默认关闭）
 * 新协议（双方 proto>=3）：Trickle ICE，SDP 立即交换，候选批量增量发送；
 * 旧对方（proto=2）：自动退回“收集完成后发送完整 SDP”的兼容模式。
 */
(() => {
  'use strict';
  const NC = window.NetCore;
  if (!NC) throw new Error('net-core.js 未加载');

  // ============================================================
  // 基础工具
  // ============================================================
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  // 宿主桥接：Windows WebView2 提供 window.chrome.webview；Linux Electron 版由 preload 注入 window.ts3ssHost
  const hostWebview = (window.chrome && window.chrome.webview) || window.ts3ssHost || { postMessage() {}, addEventListener() {} };
  const post = (msg) => {
    try { hostWebview.postMessage(JSON.stringify(msg)); } catch (e) { /* ignore */ }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const randomHex = (bytes = 16) => {
    const a = new Uint8Array(bytes);
    crypto.getRandomValues(a);
    return Array.from(a, (b) => b.toString(16).padStart(2, '0')).join('');
  };
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const clampNum = (v, def, lo, hi) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return Math.min(hi, Math.max(lo, Math.round(n)));
  };
  const t = (s) => (state.localeDict && state.localeDict[s]) || s;
  const fmtDuration = (sec) => {
    sec = Math.max(0, Math.floor(sec));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    const mm = String(m).padStart(2, '0'), ss = String(s).padStart(2, '0');
    return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
  };
  const fmt256 = (v) => {
    if (v == null || !Number.isFinite(Number(v))) return t('不可用');
    const n = Number(v);
    if (n >= 1024 * 1024) return (n / 1024 / 1024).toFixed(2) + ' MB/s';
    if (n >= 1024) return (n / 1024).toFixed(1) + ' MB';
    return Math.round(n) + ' B';
  };

  function toast(msg, kind = 'info', ms = 4200) {
    const box = $('#toasts');
    if (!box) return;
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = t(msg);
    box.appendChild(el);
    setTimeout(() => { el.style.opacity = '0'; el.style.transition = 'opacity .25s'; setTimeout(() => el.remove(), 260); }, ms);
  }

  // ============================================================
  // 常量与状态
  // ============================================================
  const DEFAULT_CONFIG = {
    quality: 'standard',
    custom: { width: 1280, height: 720, fps: 30, maxKbps: 2500 },
    shareAudio: false,
    // 空数组 = 自动公共 STUN 池；非空 = 用户自定义（可选，最多 8 个）
    stunServers: [],
    connectTimeoutSec: 12,
    maxViewers: 3,
    autoAccept: false,
    locale: 'zh-CN',
    theme: 'dark'
  };
  const ICE_GATHER_TIMEOUT_MS = 6500; // 仅旧版整 SDP 兼容模式使用
  const LEGACY_PROTO = 2;
  const MAX_DIAG_EVENTS = 80;

  const PRESETS = {
    low: { name: '省流模式', width: 854, height: 480, fps: 15, maxKbps: 800 },
    standard: { name: '标准模式', width: 1280, height: 720, fps: 30, maxKbps: 2500 },
    hd: { name: '高清模式', width: 1920, height: 1080, fps: 30, maxKbps: 4500 },
    smooth: { name: '流畅模式', width: 1920, height: 1080, fps: 60, maxKbps: 8000 },
    custom: { name: '自定义模式' }
  };
  const PRESET_ORDER = ['low', 'standard', 'hd', 'smooth', 'custom'];

  const defaultShare = () => ({
    phase: 'idle', // idle | active | paused
    stream: null, videoTrack: null, audioTrack: null,
    sourceLabel: '', title: '',
    sid: '', roomKey: '', token: '', hostPeerId: '',
    mode: 'ts3',          // 实际使用的信令模式：ts3 | ws
    gen: 1,               // 协商代次（每次新观看者/重协商递增）
    ws: null, wsReconnecting: false,
    wsFailCount: 0,
    viewers: new Map(), admitted: new Map(), removed: new Set(),
    removedUids: new Set(),
    startedAt: 0, sch: null, channelId: null, preset: null,
    stats: { actualWidth: null, actualHeight: null, actualFps: null, kbps: null, limitation: '', viewers: 0 },
    stopping: false
  });

  const defaultWatch = () => ({
    phase: 'idle', // idle | requesting | connecting | watching | reconnecting | error
    reqId: '', peerId: '', target: null,
    mode: 'ts3',
    gen: 1,
    peerProto: LEGACY_PROTO,
    trickle: false,       // 双方 proto>=3 才启用 Trickle ICE
    ws: null, pc: null, remoteStream: null,
    hostPeerId: '', pendingIce: [], preIce: {},
    localCtrl: null, remoteIce: null, remoteComplete: false, remoteDiag: null, remoteState: '',
    stunUrls: [], stunProfile: 'primary', pendingProfile: 'primary',
    recovery: { history: [], current: null, episode: 0, lastCause: '', lastReason: '' },
    rebuildPending: false,
    signalRetries: 0, awaitingOffer: false, signalFailed: false, signalError: '', legacyRetry: 0,
    offerGen: 0, connectedOnce: false, gotFrames: false, startedThisPc: false, lastInbound: null, decodeError: '', connectionPath: '',
    stats: {}, error: '', retries: 0, finalDiag: null,
    reqTimer: null, retryTimer: null, recoveryTimer: null, diagTimer: null, firstFrameTimer: null, disconnectTimer: null,
    offerTimer: null, noFrameTimer: null, connectTimer: null,
    stopping: false, stoppedNotified: false,
    muted: false, volume: 1, connectedAt: 0,
    prevStats: null, statsTimer: null
  });

  const state = {
    config: JSON.parse(JSON.stringify(DEFAULT_CONFIG)),
    appInfo: { version: '1.2.5', pipeConnected: false, ts3Pid: 0, logDir: '', appDataDir: '', webView2Version: '', dotnetVersion: '', topMost: false, platform: '', runtimeName: '', runtimeVersion: '', audioSupported: true },
    pipeConnected: false,
    ts3: { connections: [], shares: [], own: { active: false, paused: false, sch: 0, sid: '', title: '', viewers: 0 } },
    activeSch: null,
    view: 'home',
    locale: 'zh-CN',
    localeDict: {},
    source: null, // 预览/待确认的共享源 { stream, videoTrack, audioTrack, label, isSwitch }
    share: defaultShare(),
    watch: defaultWatch(),
    incoming: [],
    net: { pool: [], health: NC.newHealth(), lastDetectAt: 0, detecting: false, detectPromise: null, lastResult: null },
    diag: { events: [], lastCause: null },
    ui: { qualityPreset: 'standard', diagResult: null, diagPending: false, started: false, detecting: false, minimized: false },
    fullscreen: false
  };

  function logDiagEvent(kind, detail) {
    try {
      const ev = { t: new Date().toISOString().slice(11, 19), kind: String(kind || ''), detail: NC.redactSensitive(typeof detail === 'string' ? detail : JSON.stringify(detail || {})) };
      state.diag.events.push(ev);
      if (state.diag.events.length > MAX_DIAG_EVENTS) state.diag.events.shift();
    } catch (e) { /* ignore */ }
  }

  // ============================================================
  // 配置与连接状态
  // ============================================================
  /* V1.2.5：信令仅走 TS3 插件消息，不使用 TURN 或自建信令地址。
   * 旧 TURN/WS 字段即使残余也不会启用；系统转发的可选地址单独保存到 relayUrl，默认为空。 */
  function normalizeSignalMode() { return 'ts3'; }
  function effectiveSignalMode() { return 'ts3'; }
  function isLoopbackSignalUrl() { return true; }
  function migrateSignalConfig(merged) {
    delete merged.signalMode; delete merged.signalUrl; delete merged.turnUrl; delete merged.turnUser; delete merged.turnPass; delete merged.allowP2P;
    return merged;
  }
  async function resolveSignalMode() { return { mode: 'ts3', reason: '' }; } // 不再访问任何 HTTP/WS 信令服务

  function ensureStunPool() {
    const custom = NC.normalizeCustomStun(state.config.stunServers);
    state.config.stunServers = custom;
    state.net.pool = NC.buildPool(custom);
    return state.net.pool;
  }

  function applyConfig(cfg) {
    const merged = Object.assign({}, JSON.parse(JSON.stringify(DEFAULT_CONFIG)), cfg || {});
    migrateSignalConfig(merged);
    if (!merged.custom || typeof merged.custom !== 'object') merged.custom = { width: 1280, height: 720, fps: 30, maxKbps: 2500 };
    merged.stunServers = NC.normalizeCustomStun(merged.stunServers);
    merged.maxViewers = clampNum(merged.maxViewers, 3, 1, 4);
    merged.connectTimeoutSec = clampNum(merged.connectTimeoutSec, 12, 5, 60);
    merged.autoAccept = false;
    merged.shareAudio = !!merged.shareAudio;
    state.config = merged;
    ensureStunPool();
    state.ui.qualityPreset = merged.quality || 'standard';
    if (state.view === 'quality') fillQualityForm();
    if (state.view === 'network') { fillNetworkForm(); renderNetworkStatus(); }
    if (merged.locale && merged.locale !== state.locale) loadLocale(merged.locale);
    renderAll();
  }

  function saveConfig(patch) {
    const prevStun = JSON.stringify(state.config.stunServers || []);
    const next = Object.assign({}, state.config, patch);
    // 乐观更新本地配置，宿主返回 config 后再次同步（宿主只接受白名单字段）
    state.config = Object.assign({}, state.config, patch);
    state.config.stunServers = NC.normalizeCustomStun(state.config.stunServers);
    ensureStunPool();
    if (prevStun !== JSON.stringify(state.config.stunServers)) {
      // STUN 节点列表变化：只清除检测缓存，下次按需重新检测（空闲不检测）
      state.net.lastDetectAt = 0; state.net.lastResult = null;
    }
    post({ type: 'config_set', config: next });
  }

  function activeConn() {
    const cons = state.ts3.connections || [];
    return cons.find((c) => c.sch === state.activeSch && c.status === 'connected')
      || cons.find((c) => c.status === 'connected')
      || null;
  }

  function maxViewers() { return clampNum(state.config.maxViewers, 3, 1, 4); }

  function getPreset(id) {
    const key = id || state.config.quality || 'standard';
    if (key === 'custom') {
      const cu = state.config.custom || {};
      return {
        id: 'custom', name: PRESETS.custom.name,
        width: clampNum(cu.width, 1280, 320, 3840),
        height: clampNum(cu.height, 720, 240, 2160),
        fps: clampNum(cu.fps, 30, 1, 60),
        maxKbps: clampNum(cu.maxKbps, 2500, 200, 20000)
      };
    }
    const p = PRESETS[key] || PRESETS.standard;
    return { id: PRESETS[key] ? key : 'standard', name: p.name, width: p.width, height: p.height, fps: p.fps, maxKbps: p.maxKbps };
  }

  /* ---------------- 多 STUN 池：按需探测、临时降级、自动恢复 ---------------- */
  function probeStunNode(url) {
    return new Promise((resolve) => {
      const t0 = performance.now();
      let srflx4 = 0, srflx6 = 0, pc = null, done = false, lastErr = '';
      const finish = (reason) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try { if (pc) pc.close(); } catch (e) { /* ignore */ }
        resolve({ url, srflx4, srflx6, ms: Math.round(performance.now() - t0), reason, error: lastErr });
      };
      const timer = setTimeout(() => finish('timeout'), NC.PROBE_TIMEOUT_MS);
      try { pc = new RTCPeerConnection({ iceServers: [{ urls: url }] }); }
      catch (e) { lastErr = e.message; finish('error'); return; }
      try { pc.createDataChannel('stun-probe'); } catch (e) { /* ignore */ }
      pc.onicecandidate = (e) => {
        if (!e.candidate) { finish('complete'); return; }
        const c = e.candidate;
        if (c.type === 'srflx') {
          if (/:/.test(c.address || '')) srflx6++; else srflx4++;
        }
      };
      pc.onicecandidateerror = (e) => {
        // 701 可能只是 IPv6 解析失败；是否可用只以是否收到 srflx 候选为准
        if (!lastErr) lastErr = (e.errorCode || 0) + (e.errorText ? ' ' + String(e.errorText).slice(0, 60) : '');
      };
      pc.createOffer().then((o) => pc.setLocalDescription(o)).catch((e) => { lastErr = e.message; finish('error'); });
    });
  }

  async function detectStunNodes(scope) {
    ensureStunPool();
    if (state.net.detecting && state.net.detectPromise) return state.net.detectPromise;
    const pool = state.net.pool.slice();
    const targets = scope === 'all' ? pool : pool.filter((p) => p.custom || (p.primary || 99) <= 8);
    state.net.detecting = true;
    state.ui.detecting = true;
    const promise = (async () => {
      const results = new Array(targets.length);
      let idx = 0;
      const workers = Array.from({ length: Math.min(NC.PROBE_CONCURRENCY, Math.max(1, targets.length)) }, async () => {
        for (;;) {
          const i = idx++;
          if (i >= targets.length) break;
          const node = targets[i];
          const r = await probeStunNode(node.url);
          const ok = (r.srflx4 + r.srflx6) > 0;
          const error = ok ? '' : (r.reason === 'timeout' ? '超时未返回反射候选' : (r.error || '未取得反射候选'));
          NC.recordProbe(state.net.health, node.url, { srflx4: r.srflx4, srflx6: r.srflx6, ms: r.ms, error }, Date.now());
          const rec = state.net.health[node.url];
          results[i] = {
            url: node.url, label: node.custom ? '自定义' : node.label, custom: !!node.custom, group: node.group,
            ok, srflx4: r.srflx4, srflx6: r.srflx6, ms: r.ms, error,
            cooldownUntil: rec ? rec.cooldownUntil : 0
          };
        }
      });
      await Promise.all(workers);
      const nodes = results.filter(Boolean);
      const healthy = nodes.filter((x) => x.ok).length;
      state.net.lastDetectAt = Date.now();
      state.net.lastResult = { at: state.net.lastDetectAt, scope, nodes, healthy, total: nodes.length };
      logDiagEvent('stun_probe', `scope=${scope} healthy=${healthy}/${nodes.length} ` + nodes.map((n) => `${NC.formatStunHost(n.url)}=${n.ok ? 'OK' : 'FAIL'}(${n.srflx4 + n.srflx6})`).join(' '));
      return state.net.lastResult;
    })();
    state.net.detectPromise = promise;
    try {
      return await promise;
    } finally {
      state.net.detecting = false;
      state.ui.detecting = false;
      state.net.detectPromise = null;
      renderNetworkStatus();
      if (state.view === 'diag') renderDiag();
      renderAll();
    }
  }

  /** 开播/观看/重建前调用：只按需检测（缓存 10 分钟），空闲时绝不探测。
   * 主用节点全部失败时再扩大探测备用节点；冷却到期的节点会自动重新纳入。 */
  async function prepareNetwork(opts = {}) {
    ensureStunPool();
    const now = Date.now();
    const healthy = Object.keys(state.net.health).filter((u) => NC.stunHealthy(state.net.health[u]));
    const fresh = state.net.lastDetectAt && (now - state.net.lastDetectAt) < NC.STUN_CACHE_MS;
    if (!opts.force && fresh && healthy.length > 0) return state.net.lastResult;
    let res = await detectStunNodes(opts.scope === 'all' ? 'all' : 'primary');
    if (!res || !res.healthy) res = await detectStunNodes('all');
    return res;
  }

  function selectStunUrls(profile, opts = {}) {
    ensureStunPool();
    return NC.selectStunServers(state.net.pool, state.net.health, profile || 'primary', Date.now(), { exclude: opts.exclude });
  }
  function makeIceServers(profile, opts = {}) {
    return NC.iceServersFromUrls(selectStunUrls(profile || 'primary', opts));
  }
  function makePcConfig(profile, opts = {}) {
    // 仅公共 STUN；无 TURN 或 ICE 服务器端转发策略；不限制网络接口；此配置只用于直连 P2P
    return { iceServers: makeIceServers(profile || 'primary', opts) };
  }
  function makePcConfigForUrls(urls) {
    return { iceServers: NC.iceServersFromUrls(urls || []) };
  }
  function precheckNetwork() {
    ensureStunPool();
    if (typeof RTCPeerConnection === 'undefined') return t('当前运行环境不支持 WebRTC');
    return '';
  }

  // ============================================================
  // 视图与国际化
  // ============================================================
  function applyI18n() {
    $$('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
    document.documentElement.lang = state.locale;
  }
  async function loadLocale(locale) {
    state.locale = locale || 'zh-CN';
    state.localeDict = {};
    if (state.locale !== 'zh-CN') {
      try {
        const r = await fetch(`locales/${state.locale}.json`, { cache: 'no-store' });
        if (r.ok) state.localeDict = await r.json();
      } catch (e) { /* 回退到中文 */ }
    }
    applyI18n();
    renderAll();
  }

  function showView(name) {
    const el = document.getElementById('view-' + name);
    if (!el) return;
    if (state.fullscreen && name !== 'player') exitPlayerFullscreen();
    state.view = name;
    $('.content').scrollTop = 0;
    $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
    $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
    if (name === 'quality') fillQualityForm();
    if (name === 'network') fillNetworkForm();
    if (name === 'diag') renderDiag();
    if (name === 'player') { renderPlayer(); requestAnimationFrame(() => { const v = $('#remote-video'); if (v && v.srcObject) v.play().catch(() => {}); }); }
    syncMonitor();
    updateTicker();
    if (name === 'home') renderHome();
    if (name === 'about') renderAbout();
    if (name === 'share') renderShareControl();
    if (name === 'members') renderMembers();
  }

  // ============================================================
  // 与宿主/插件通信
  // ============================================================
  function toPlugin(obj) { post({ type: 'pipe', message: obj }); }

  function sendShareState() {
    const sh = state.share;
    if (!sh.sid || sh.sch == null) return;
    const st = sh.phase === 'paused' ? 'paused' : (sh.phase === 'active' ? 'active' : 'stopped');
    // 暂停/恢复/停止/观看者变化时同步给插件，由插件广播同频道
    const viewers = sh.viewers ? approvedCount(sh) : 0;
    toPlugin({ type: 'share_state', sch: sh.sch, sid: sh.sid, state: st, title: sh.title, viewers, sigMode: sh.mode || 'ts3' });
  }

  // Channel announcements carry a random session id. Only the approved client receives the invite.
  let hosting = null, viewing = null, pendingCast = null, hostChannel = null;
  let castQueue = [];
  let relayUrl = '', relayUiError = '', relayActivitySent = null;
  let pendingP2PWatch = null;
  const castSeen = new Set();
  const castMember = (origin) => state.ts3.connections.find(c => c.status === 'connected' &&
    c.sch === origin.sch && c.channelId === origin.channelId)?.members?.find(m => m.id === origin.id && m.uid === origin.uid);
  const channelOf = c => ({ sch:c.sch, channelId:c.channelId });
  const castIcons = (m, live) =>
    (m.plugin ? '<img class="cast-icon" src="cast.png" alt="投屏插件" title="已启用 TS3 ScreenShare">' : '') +
    (live ? '<span class="cast-live" title="正在投屏" aria-label="正在投屏"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="3" width="20" height="14" rx="2"/><path d="M12 17v4M7 21h10"/><path fill="currentColor" stroke="none" d="M10 6v8l6-4z"/></svg></span>' : '');

  function relayBusy() {
    return state.share.phase !== 'idle' || !!state.source || !!state.watch.target || state.incoming.length > 0 ||
      !!(hosting || viewing || pendingCast || hostChannel) || castQueue.length > 0 ||
      !$('#modal-share').classList.contains('hidden') || !$('#modal-p2p').classList.contains('hidden');
  }
  // The host owns the authoritative lock too; this mirror explains the block and updates on state changes only.
  function syncRelayActivity() {
    const active = relayBusy();
    if (active === relayActivitySent) return;
    relayActivitySent = active;
    post({ type: 'relay_activity', active });
  }
  function renderRelayStatus() {
    const el = $('#relay-status');
    if (el) el.textContent = relayUiError || (relayUrl ? '已配置 · ' + relayUrl : '未配置，服务器转发已关闭');
    const input = $('#relay-url');
    if (input && document.activeElement !== input && relayUrl && input.value !== relayUrl && !relayUiError) input.value = relayUrl;
  }
  function updateCastPrompt() {
    castQueue = castQueue.filter(r => hosting && r.sid === hosting.sid && castMember(r) && r.until > Date.now());
    $('#cast-prompt').classList.toggle('hidden', !castQueue.length);
    if (castQueue.length) $('#cast-request').textContent = castMember(castQueue[0]).name + ' 申请观看你的服务器投屏。';
    syncRelayActivity();
  }
  function revokeCastAnnouncement() {
    if (hosting) toPlugin({...channelOf(hosting),type:'cast_send',action:'CAST_STATUS',sid:''});
    hosting = null; castQueue = [];
  }
  function decideCast(allow) {
    const req = castQueue.shift();
    if (req && hosting && hosting.sid === req.sid && req.until > Date.now() && castMember(req)) {
      toPlugin({...req, type:'cast_send', action:allow ? 'CAST_GRANT':'CAST_DENY', key:allow ? hosting.key:''});
    }
    updateCastPrompt();
  }
  function requireRelay() {
    if (relayUrl && !relayUiError) return true;
    showView('network');
    const input = $('#relay-url'); if (input) input.focus();
    toast(relayUiError || '请先填写频道管理员提供的转发页面地址。','info');
    return false;
  }
  function requestCast(c,m) {
    if (!requireRelay()) return;
    if (!m?.cast || c.selfId === m.id || viewing || hostChannel || pendingCast) return;
    pendingCast = {...channelOf(c),id:m.id,uid:m.uid,sid:m.cast,until:Date.now()+60000};
    castSeen.add(m.cast);
    toPlugin({...pendingCast,type:'cast_send',action:'CAST_ASK'});
    renderAll(); syncRelayActivity();
  }
  function syncCast() {
    const valid = r => castMember(r)?.cast === r.sid;
    if (hostChannel && !state.ts3.connections.some(c => c.status==='connected' &&
        c.sch===hostChannel.sch && c.channelId===hostChannel.channelId)) {
      hostChannel=null; hosting=null; castQueue=[];
      post({type:'close_relay'});
    }
    if (viewing && !valid(viewing)) { viewing=null; post({type:'close_relay'}); }
    if (pendingCast && (!valid(pendingCast) || pendingCast.until<Date.now())) pendingCast=null;
    if (!relayUrl && (pendingCast || viewing || hostChannel)) {
      revokeCastAnnouncement(); viewing=null; pendingCast=null; hostChannel=null; post({type:'close_relay'});
    }
    updateCastPrompt();
    const c=activeConn();
    const live=c?.members?.filter(m => m.cast && m.id !== c.selfId) || [];
    for (const sid of castSeen) if (!live.some(m=>m.cast===sid)) castSeen.delete(sid);
    if (relayUrl && !relayUiError && live.length===1 && !castSeen.has(live[0].cast) && $('#cast-auto').checked &&
        !state.watch.target && state.share.phase==='idle') requestCast(c,live[0]);
  }
  function castMessage(msg) {
    if (!castMember(msg)) return;
    const {sch,channelId,id,uid,sid}=msg;
    if (msg.action==='CAST_ASK') {
      if (!relayUrl || relayUiError || !hosting || hosting.sid!==sid || hosting.sch!==sch || hosting.channelId!==channelId ||
          castQueue.some(r=>r.uid===uid) || castQueue.length>=16) return;
      castQueue.push({sch,channelId,id,uid,sid,until:Date.now()+60000});
      updateCastPrompt();
      post({type:'window',action:'show'});
      return;
    }
    if (!pendingCast || ['sch','channelId','id','uid','sid'].some(k=>pendingCast[k]!==msg[k]) ||
        pendingCast.until<Date.now() || castMember(msg).cast!==sid) return;
    if (msg.action==='CAST_GRANT' && /^[a-zA-Z0-9_-]{32}$/.test(msg.key)) {
      if (relayUrl && !relayUiError) {
        viewing=pendingCast;
        post({type:'open_relay',key:msg.key});
      } else {
        toast('转发页面地址尚未配置或未保存成功。请先到网络设置填写可信的 HTTPS 地址；不会自动改用直连。','warn',6500);
      }
    } else toast('共享者拒绝了观看请求','warn');
    pendingCast=null;
    renderAll(); syncRelayActivity();
  }
  function castAddress(key) {
    revokeCastAnnouncement(); updateCastPrompt();
    if (relayUrl && !relayUiError && hostChannel && /^[a-zA-Z0-9_-]{32}$/.test(key)) {
      hosting={...hostChannel,sid:randomHex(16),key};
      toPlugin({...hostChannel,type:'cast_send',action:'CAST_STATUS',sid:hosting.sid});
    }
    renderAll(); syncRelayActivity();
  }
  function castAction(c,m) {
    if (m.id===c.selfId) return '<button class="btn btn-ghost btn-sm" data-action="cast-open">投屏窗口</button>';
    if (m.cast===viewing?.sid) return '<button class="btn btn-ghost btn-sm" data-action="cast-open">打开画面</button>';
    if (m.cast===pendingCast?.sid) return '<span class="muted">等待允许…</span>';
    return '<button class="btn btn-primary btn-sm" data-action="cast-ask" data-client="'+m.id+'" '+
      ((hostChannel||viewing||pendingCast)?'disabled':'')+'>申请观看</button>';
  }

  function handleHostMessage(m) {
    if (!m || typeof m !== 'object') return;
    switch (m.type) {
      case 'plugin': handlePluginMessage(m.message); break;
      case 'cast_address': castAddress(m.key); break;
      case 'relay_config': {
        if (m.error) {
          relayUiError = String(m.error);
          $('#relay-url').value = relayUrl;
          toast(relayUiError, 'error', 6500);
        } else {
          const next = typeof m.url === 'string' ? m.url : '';
          if (next !== relayUrl) {
            // Settings are changed only while idle. Revoke the old announcement and close old sessions.
            revokeCastAnnouncement(); hosting=null; viewing=null; hostChannel=null; pendingCast=null;
            castQueue=[]; castSeen.clear(); post({type:'close_relay'});
          }
          relayUrl = next; relayUiError = '';
          $('#relay-url').value = relayUrl;
          if (m.saved) toast(relayUrl ? '已保存转发地址' : '已清除转发地址，服务器转发已关闭', 'info');
        }
        renderAll(); syncRelayActivity();
        break;
      }
      case 'cast_closed': hostChannel=null; viewing=null; pendingCast=null; castAddress(''); break;
      case 'config': applyConfig(m.config); break;
      case 'notice':
        /* 来自宿主的迁移/首次运行提示（只提示一次，不阻塞使用） */
        if (m.code === 'first_run_ts3' || m.code === 'migrated_ts3') {
          toast(t('当前为 TS3 插件消息信令模式；默认仅直连 P2P + 免费公共 STUN。自建服务器转发须另行保存可信 HTTPS 地址。'), 'info', 8000);
        } else if (m.code === 'migrated_v112') {
          toast(t('已升级到 V1.2.5：旧 TURN/自建信令配置已移除，个人画质/观看/自定义 STUN 已保留。自建服务器转发默认关闭，不会继承旧地址，请按需填写可信 HTTPS 地址。'), 'info', 9000);
        }
        break;
      case 'app_info':
        state.appInfo = Object.assign(state.appInfo, m.info || {});
        state.pipeConnected = !!state.appInfo.pipeConnected;
        renderAll();
        break;
      case 'pipe_status':
        state.pipeConnected = !!m.connected;
        state.appInfo.pipeConnected = state.pipeConnected;
        if (!m.connected && (hosting || viewing || hostChannel || pendingCast)) {
          hosting=null; viewing=null; hostChannel=null; pendingCast=null; castQueue=[];
          updateCastPrompt(); post({type:'close_relay'});
        }
        if (!m.connected && (state.share.phase !== 'idle' || state.watch.target)) {
          // 辅助程序与插件断开：保守处理，停止本机共享与观看
          toast(t('与 TS3 插件的连接已断开，已停止共享与观看'), 'warn');
          cleanupAll();
        }
        renderAll();
        break;
      case 'window_state':
        state.ui.minimized = !!m.minimized;
        syncRenderThrottle();
        break;
    }
  }
  function handlePluginMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    switch (msg.type) {
      case 'welcome': break;
      case 'cast_message': castMessage(msg); break;
      case 'ts3_state': onTs3State(msg); break;
      case 'peer_share': onPeerShare(msg); break;
      case 'command': onCommand(msg); break;
      case 'watch_result': onWatchResult(msg); break;
      case 'incoming_watch': onIncomingWatch(msg); break;
      case 'incoming_watch_cancel': onIncomingCancel(msg); break;
      case 'connection_lost': onConnectionLost(msg); break;
      case 'channel_changed': onChannelChanged(); break;
      case 'sig_ready': onSigReady(msg); break;
      case 'sig_data': onSigData(msg); break;
      case 'sig_failed': onSigFailed(msg); break;
      case 'sig_cancel': onSigCancel(msg); break;
      case 'sig_peer_bye': onSigPeerBye(msg); break;
      case 'shutdown':
        cleanupAll();
        post({ type: 'exit_now' });
        break;
    }
  }

  /** TS3 信令：共享者收到观看者 READY → 创建/发送 OFFER */
  function onSigReady(msg) {
    const sh = state.share;
    if (sh.phase === 'idle' || sh.mode !== 'ts3') return;
    if (sh.sch !== msg.sch || sh.sid !== msg.sid || !msg.peer) return;
    if (sh.removed.has(msg.peer) || !msg.reqId) return;
    const adm = sh.admitted.get(msg.peer);
    if (!adm || adm.reqId !== msg.reqId) return;
    const old = sh.viewers.get(msg.peer);
    if (old) {
      if (old.reqId === msg.reqId) {
        if (old.state === 'preparing') return; // 重复 READY，正在创建
        const pcs = old.pc ? old.pc.connectionState : 'closed';
        if (!['failed', 'closed'].includes(pcs)) return; // 重复 READY 且连接仍有效
      }
      closeViewerPeer(msg.peer, false);
    }
    adm.gen = msg.gen || adm.gen || 1;
    sh.gen = Math.max(sh.gen || 1, adm.gen);
    createOfferForViewer(msg.peer);
  }

  /** 收到经插件重组完成的 TS3 信令载荷（按 k 与方向分发） */
  function onSigData(msg) {
    if (!msg || !msg.k || !msg.p) return;
    let text = '';
    try { text = utf8Decode(b64urlDecode(msg.p)); } catch (e) { logDiagEvent('sig_decode_failed', ''); return; }
    if (!text) return;
    const sh = state.share;
    const w = state.watch;
    const k = msg.k;
    const entry = (sh.phase !== 'idle' && sh.mode === 'ts3' && msg.sch === sh.sch && msg.sid === sh.sid) ? sh.viewers.get(msg.peer) : null;
    const hostMatch = !!(entry && entry.reqId === msg.reqId);
    const viewerMatch = !!(w.target && w.mode === 'ts3' && msg.sch === w.target.sch && msg.sid === w.target.sid && msg.peer === w.peerId && msg.reqId === w.reqId);

    if (k === 'o') {
      if (!viewerMatch) return;
      if (!['connecting', 'watching', 'reconnecting'].includes(w.phase)) return;
      if (msg.gen && w.gen && msg.gen < w.gen) return;
      const gen = msg.gen || w.gen || 1;
      if (gen > w.gen) w.gen = gen;
      if (w.awaitingOffer) { w.awaitingOffer = false; clearTimeout(w.offerTimer); w.offerTimer = null; }
      if (w.recovery.current && w.recovery.current.action === 'signal_resync') w.recovery.current = null;
      const reuse = !!(w.trickle && w.pc && w.pc.signalingState === 'stable' && w.pc.connectionState !== 'closed');
      handleRemoteOffer(text, w.hostPeerId || (w.target ? w.target.clientUid : ''), gen, { reuse });
      return;
    }
    if (k === 'a') {
      if (!hostMatch) return;
      if (msg.gen !== entry.gen || !entry.pc || entry.pc.signalingState !== 'have-local-offer') return;
      handleHostAnswer(entry, { sdp: text, gen: msg.gen });
      return;
    }
    if (k === 'r') {
      if (!hostMatch || !entry.trickle) return;
      const obj = parseSigObj(text);
      if (!obj) return;
      handleHostRestartRequest(entry, obj);
      return;
    }
    if (k === 'c') {
      const obj = parseSigObj(text);
      if (!obj || !Array.isArray(obj.cands)) return;
      const g = Number(obj.gen) || 0;
      if (viewerMatch && w.trickle) {
        if (g < w.gen) return;
        if (w.remoteIce && w.remoteIce.gen === g && w.pc) {
          addRemoteCandidates(w, w.pc, g, obj.cands);
        } else {
          // 候选先于 OFFER 到达（乱序/批量并发）：按代次缓存，设置远端描述前先入队，随后 flush
          w.preIce = w.preIce || {};
          const buf = w.preIce[g] || [];
          for (const c of obj.cands.slice(0, 16)) buf.push(c);
          w.preIce[g] = buf.slice(-64);
        }
      } else if (hostMatch && entry.trickle) {
        if (g !== entry.gen || !entry.remoteIce || entry.remoteIce.gen !== entry.gen) return;
        addRemoteCandidates(entry, entry.pc, entry.gen, obj.cands);
      }
      return;
    }
    if (k === 'd') {
      const obj = parseSigObj(text);
      if (!obj) return;
      if (viewerMatch && w.trickle) {
        if (Number(obj.gen) !== w.gen || !w.remoteIce || w.remoteIce.gen !== w.gen) return;
        applyIceComplete(w, obj);
        w.remoteComplete = true;
        logDiagEvent('remote_ice_complete', `gen=${obj.gen} total=${w.remoteIce.summary.total} srflx=${w.remoteIce.summary.srflx} host=${w.remoteIce.summary.host} mdns=${w.remoteIce.summary.mdns} srflx6=${w.remoteIce.summary.srflx6} errors=${(obj.errors || []).length}`);
      } else if (hostMatch && entry.trickle) {
        if (Number(obj.gen) !== entry.gen || !entry.remoteIce || entry.remoteIce.gen !== entry.gen) return;
        applyIceComplete(entry, obj);
        entry.remoteComplete = true;
        logDiagEvent('viewer_ice_complete', `gen=${obj.gen} total=${entry.remoteIce.summary.total} srflx=${entry.remoteIce.summary.srflx} host=${entry.remoteIce.summary.host}`);
      }
      return;
    }
    if (k === 's') {
      const obj = parseSigObj(text);
      if (!obj) return;
      if (viewerMatch && w.trickle) {
        const gen = Number(obj.gen) || 0;
        if (gen && gen < w.gen) return;
        w.remoteState = String(obj.state || '');
        w.remoteDiag = {
          gen, state: w.remoteState, ice: String(obj.ice || ''), counts: summaryFromCounts(obj.counts),
          recovery: Array.isArray(obj.recovery) ? obj.recovery.slice(0, 8) : [], stunProfile: String(obj.stunProfile || ''), diag: !!obj.diag
        };
        if (obj.error === 'duplicate_strategy') {
          logDiagEvent('duplicate_strategy', 'host');
          if (w.recovery.current) {
            clearTimeout(w.recoveryTimer); w.recoveryTimer = null;
            const c = w.recovery.current.cause || 'ice';
            w.recovery.current = null;
            beginWatchRecovery(w, c, '共享者拒绝重复恢复策略');
          }
          return;
        }
        if (w.recovery.current && w.recovery.current.action === 'diagnose' && obj.diag) {
          finalizeWatchDiagnosis(w, obj);
          return;
        }
        if ((w.remoteState === 'failed' || w.remoteState === 'disconnected') && ['watching', 'connecting'].includes(w.phase)) {
          onWatchLost(w.remoteState === 'failed' ? '对端报告 ICE 连接失败' : '对端报告连接中断', 'ice');
        }
      } else if (hostMatch && entry.trickle) {
        if (obj.gen && Number(obj.gen) < entry.gen) return;
        entry.remoteState = String(obj.state || '');
        entry.remoteDiag = { counts: summaryFromCounts(obj.counts), state: entry.remoteState, ice: String(obj.ice || '') };
      }
      return;
    }
    if (k === 'x') {
      const obj = parseSigObj(text) || {};
      if (viewerMatch && w.trickle) {
        const gen = Number(obj.gen) || w.gen;
        if (gen < w.gen) return;
        if (w.pc && w.pc.remoteDescription && w.offerGen === gen) return; // 该代次 OFFER 已处理
        if (gen > w.gen) w.gen = gen;
        destroyWatchPc(w);
        w.awaitingOffer = true;
        w.remoteComplete = false;
        logDiagEvent('remote_close', `reason=${obj.reason || ''} gen=${gen}`);
      } else if (hostMatch) {
        if (obj.reason === 'final') {
          entry.remoteState = 'closed';
          closeViewerPeer(entry.peerId, false);
          sh.admitted.delete(entry.peerId);
          logDiagEvent('viewer_final', '');
        }
      }
    }
  }

  function onSigFailed(msg) {
    const reason = msg.reason || 'unknown';
    const text = reason === 'send_timeout' ? t('TS3 信令分片发送超时（可能被服务器限制或被丢弃）')
      : (reason === 'reasm_timeout' ? t('TS3 信令分片重组超时（缺片未补齐）')
        : (reason === 'queue_failed' ? t('TS3 信令发送队列失败（可能排队过多）') : t('TS3 信令失败')));
    toast(text, 'error');
    logDiagEvent('sig_failed', `reason=${reason} k=${msg.k || ''} gen=${msg.gen || 0}`);
    const w = state.watch;
    if (!w.target || w.mode !== 'ts3' || !['connecting', 'watching', 'reconnecting'].includes(w.phase)) return;
    // 仅处理本机（观看者）发出的可靠信令失败：SDP ANSWER 或恢复请求丢失会阻断媒体，需要进入下一阶段
    if (msg.k === 'a' && w.pc) {
      onWatchLost('TS3 信令 ANSWER 发送失败', 'ice');
    } else if (msg.k === 'r' && w.recovery.current && w.recovery.current.expectsOffer) {
      clearTimeout(w.recoveryTimer); w.recoveryTimer = null;
      const c = w.recovery.current.cause || 'ice';
      w.recovery.current = null;
      beginWatchRecovery(w, c, 'TS3 信令请求发送失败');
    }
  }

  function onSigCancel(msg) {
    if (state.watch.target && state.watch.mode === 'ts3' && state.watch.target.sch === msg.sch) {
      /* 客户端相关取消：仅当观看目标已不匹配时停止 */
      const conn = activeConn();
      const tgt = state.watch.target;
      const still = (state.ts3.shares || []).some((s) => s.sch === tgt.sch && s.sid === tgt.sid && s.clientUid === tgt.clientUid);
      if (!still) stopWatching({ notifyPlugin: false, message: '共享已结束或共享者已离开频道' });
    }
  }

  /** TS3 信令：对端发来 bye（共享者移除观看者/停止共享，或观看者退出） */
  function onSigPeerBye(msg) {
    if (msg.role === 2) {
      /* 本机是观看者：共享者终止了给本机的观看 */
      const w = state.watch;
      if (!w.target) return;
      if (msg.sch !== w.target.sch) return;
      if (msg.sid && w.target.sid && msg.sid !== w.target.sid) return;
      if (msg.peer && w.peerId && msg.peer !== w.peerId) return;
      stopWatching({ notifyPlugin: false, message: '共享者已拒绝、结束观看或申请已过期' });
    } else if (msg.role === 1) {
      /* 本机是共享者：观看者已退出/重连换会话，关闭对应连接 */
      const sh = state.share;
      if (sh.phase === 'idle') return;
      if (msg.sch !== sh.sch || msg.sid !== sh.sid) return;
      if (msg.peer) sh.admitted.delete(msg.peer);
      if (msg.peer && sh.viewers.has(msg.peer)) closeViewerPeer(msg.peer, false);
    }
  }

  function onTs3State(msg) {
    const prev = state.ts3;
    state.ts3 = {
      connections: Array.isArray(msg.connections) ? msg.connections : [],
      shares: Array.isArray(msg.shares) ? msg.shares : [],
      own: msg.own || { active: false, paused: false, sch: 0, sid: '', title: '', viewers: 0 }
    };
    for (const e of state.share.viewers.values()) {
      if (!sameMember(state.share, e.uid, e.clientId)) closeViewerPeer(e.peerId, true);
    }
    // 选择当前活跃连接
    const conns = state.ts3.connections;
    if (state.activeSch == null || !conns.some((c) => c.sch === state.activeSch && c.status === 'connected')) {
      const connected = conns.find((c) => c.status === 'connected');
      state.activeSch = connected ? connected.sch : (conns[0] ? conns[0].sch : null);
    }
    syncCast();
    // 如果正在观看的共享已不在列表中（用户离开频道/共享停止/过期），自动断开
    if (state.watch.target && ['watching', 'connecting', 'reconnecting', 'requesting'].includes(state.watch.phase)) {
      const still = state.ts3.shares.find((s) => s.sid === state.watch.target.sid && s.sch === state.watch.target.sch);
      if (!still) stopWatching({ notifyPlugin: false, message: '共享已结束或共享者已离开频道' });
    }
    renderAll();
  }

  function onPeerShare(msg) {
    const sh = msg.share;
    if (!sh) return;
    const shares = state.ts3.shares || [];
    const idx = shares.findIndex((s) => s.sch === sh.sch && s.sid === sh.sid && s.clientUid === sh.clientUid);
    if (msg.action === 'remove') {
      if (idx >= 0) shares.splice(idx, 1);
      if (state.watch.target && state.watch.target.sid === sh.sid) {
        stopWatching({ notifyPlugin: false, message: '共享已结束或共享者已停止共享' });
      }
    } else {
      if (idx >= 0) shares[idx] = sh; else shares.push(sh);
    }
    renderAll();
  }

  function onConnectionLost(msg) {
    toast('与 TS3 服务器的连接已断开', 'warn');
    if (state.share.phase !== 'idle' && state.share.sch === msg.sch) stopSharing('已与服务器断开连接，停止共享', { skipPluginNotify: true });
    if (state.watch.target && state.watch.target.sch === msg.sch) stopWatching({ notifyPlugin: false, message: '已与服务器断开连接，停止观看' });
  }
  function onChannelChanged() {
    if (state.share.phase !== 'idle') stopSharing('已切换频道，停止共享', { skipPluginNotify: true });
    if (state.watch.target) stopWatching({ notifyPlugin: false, message: '已切换频道，停止观看' });
  }

  function onCommand(msg) {
    const action = msg.action || '';
    switch (action) {
      case 'open': showView('home'); break;
      case 'start_share':
        if (state.share.phase !== 'idle') showView('share');
        else openShareFlow(false);
        break;
      case 'stop_share':
        if (msg.reason === 'channel_changed' || msg.reason === 'disconnected') {
          if (state.watch.target) stopWatching({ notifyPlugin: false, message: msg.reason === 'channel_changed' ? '已切换频道，停止观看' : '已与服务器断开连接，停止观看' });
        }
        if (state.share.phase !== 'idle') stopSharing(msg.reason === 'channel_changed' ? '已切换频道，停止共享' : (msg.reason === 'disconnected' ? '已与服务器断开连接，停止共享' : '已停止共享'), { skipPluginNotify: msg.reason === 'channel_changed' || msg.reason === 'disconnected' });
        else if (msg.reason === 'channel_changed' || msg.reason === 'disconnected') showView('home');
        break;
      case 'pause_resume': togglePause(); break;
      case 'open_members': showView('members'); break;
      case 'open_player': showView('player'); break;
      case 'open_settings': showView('quality'); break;
      case 'network_diag': showView('diag'); break;
      case 'about': showView('about'); break;
      case 'fullscreen': togglePlayerFullscreen(); break;
      case 'watch': {
        const conn = activeConn();
        const sch = conn ? conn.sch : msg.sch;
        const target = {
          sch, sid: msg.sid || '', clientUid: msg.targetUid || '', clientName: msg.name || '',
          clientId: msg.clientId || 0, channelId: msg.channelId || (conn ? conn.channelId : 0)
        };
        if (!target.sid) { toast('该成员当前没有共享屏幕', 'warn'); break; }
        askP2PWatch(target);
        break;
      }
      case 'stop_watch':
        if (state.watch.target) stopWatching({ notifyPlugin: true, message: '已停止观看' });
        break;
      case 'watch_status': {
        const conn = activeConn();
        const share = (state.ts3.shares || []).find((s) => s.sch === (conn ? conn.sch : null) && s.clientUid === msg.clientUid);
        if (share) {
          toast(`${msg.name || share.clientName} 正在共享屏幕（${share.title || '屏幕'}，观看者 ${share.viewers || 0} 人）`, 'info');
          showView('members');
        } else {
          toast(`${msg.name || '该用户'} 当前没有共享屏幕`, 'info');
        }
        break;
      }
    }
  }

  // ============================================================
  // 共享流程（本机共享）
  // ============================================================
  // 本次选项独立于默认设置，取消时直接丢弃。
  let picking = 0, monitorHidden = false;
  function setSessionPreset(p) {
    const size = $('#session-size'), value = p.width + ' × ' + p.height;
    if (![...size.options].some(o => o.value === value)) size.add(new Option(value));
    size.value = value;
    $('#session-preset').value = p.id;
    $('#session-fps').value = p.fps;
    $('#session-rate').value = p.maxKbps;
  }
  function sessionPreset() {
    for (const el of $$('#session-quality input')) {
      if (!el.reportValidity()) throw Error('请检查帧率和码率范围');
    }
    const [width,height] = $('#session-size').value.split(' × ').map(Number);
    const id = $('#session-preset').value;
    return {id, name:PRESETS[id].name, width,height, fps:$('#session-fps').valueAsNumber, maxKbps:$('#session-rate').valueAsNumber};
  }
  function syncMonitor() {
    const sh = state.share, v = $('#monitor-video');
    const active = sh.phase === 'active' && state.view === 'share';
    const visible = active && !monitorHidden && !document.hidden && $('#modal-share').classList.contains('hidden');
    $('#monitor').classList.toggle('hidden', !active);
    v.classList.toggle('hidden', !visible);
    $('#monitor-full').disabled = !visible;
    $('#monitor-toggle').textContent = monitorHidden ? '显示预览' : '隐藏预览';
    const stream = visible ? sh.stream : null;
    if (stream !== v.srcObject) {
      if (!stream && document.fullscreenElement === v) document.exitFullscreen().catch(()=>{});
      v.srcObject = stream;
      if (stream) { v.muted = true; v.play().catch(()=>{}); }
      else { v.pause(); $('#monitor-size').textContent = ''; }
    }
  }

  function openShareFlow(isSwitch) {
    if (!isSwitch) {
      if (state.share.phase !== 'idle') { showView('share'); return; }
      const conn = activeConn();
      if (!conn || !conn.channelId) { toast('请先连接到 TS3 服务器并加入频道后再开始共享', 'warn'); showView('home'); return; }
      const netErr = precheckNetwork();
      if (netErr) { toast(netErr, 'warn'); return; }
      if (!navigator.mediaDevices || !navigator.mediaDevices.getDisplayMedia) {
        toast('当前环境不支持屏幕采集（getDisplayMedia 不可用），请确认运行环境支持屏幕采集', 'error');
        return;
      }
    } else if (state.share.phase === 'idle') {
      openShareFlow(false); return;
    }
    stopPendingSource();
    state.source = null;
    $('#share-modal-title').textContent = isSwitch ? t('切换共享源') : t('开始共享屏幕');
    $('#btn-share-confirm').textContent = isSwitch ? t('确认切换') : t('开始共享');
    $('#share-modal-error').classList.add('hidden');
    $('#share-pick-area').classList.remove('hidden');
    $('#share-preview-area').classList.add('hidden');
    $('#btn-pick-source').classList.remove('hidden');
    $('#btn-pick-again').classList.add('hidden');
    $('#btn-share-confirm').classList.add('hidden');
    $('#btn-pick-source').disabled = false;
    previewVideo().srcObject = null;
    const conn = activeConn();
    $('#preview-channel').textContent = conn ? `${conn.serverName || ''} / ${conn.channelName || ''}`.trim() : '—';
    $('#modal-share').dataset.mode = isSwitch ? 'switch' : 'new';
    setSessionPreset(isSwitch && state.share.preset || getPreset());
    $('#modal-share').classList.remove('hidden');
    syncMonitor();
    syncRelayActivity();
  }
  function closeShareModal() {
    ++picking;
    $('#modal-share').classList.add('hidden');
    stopPendingSource();
    state.source = null;
    previewVideo().srcObject = null;
    syncMonitor();
    syncRelayActivity();
  }
  function previewVideo() { return $('#preview-video'); }
  function stopPendingSource() {
    if (state.source && state.source.stream) {
      try { state.source.stream.getTracks().forEach((tr) => tr.stop()); } catch (e) { /* ignore */ }
    }
  }
  function showShareModalError(msg) {
    const el = $('#share-modal-error');
    el.textContent = msg;
    el.classList.toggle('hidden', !msg);
  }
  function renderPreviewMeta() {
    const src = state.source;
    const conn = activeConn();
    if (!src) return;
    $('#preview-source-label').textContent = src.label || '屏幕/窗口';
    $('#preview-channel').textContent = conn ? `${conn.serverName || ''} / ${conn.channelName || ''}`.trim() : '—';
    $('#preview-audio').textContent = src.audioTrack ? t('已采集到系统/窗口声音') : (state.appInfo.audioSupported === false ? t('未开启（Linux 版暂不支持共享系统声音）') : (state.config.shareAudio ? t('未采集到声音（系统或浏览器不支持）') : t('未开启（默认关闭）')));
  }
  function captureLabel(track) {
    const label = track.label || '';
    if (label && !/^(window|screen|monitor):/i.test(label) && !/^[a-z0-9+/=]{32,}$/i.test(label)) return label;
    const type = track.getSettings().displaySurface;
    return ({window:'应用窗口',monitor:'显示器',browser:'浏览器标签页'})[type] || (label.startsWith('window:') ? '应用窗口' : '屏幕 / 窗口');
  }
  async function pickSource() {
    const isSwitch = $('#modal-share').dataset.mode === 'switch';
    showShareModalError('');
    const ticket = ++picking;
    const btn = $('#btn-pick-source');
    $('#btn-pick-again').classList.add('hidden');
    $('#btn-share-confirm').classList.add('hidden');
    $('#share-preview-area').classList.add('hidden');
    $('#share-pick-area').classList.remove('hidden');
    previewVideo().srcObject = null;
    btn.disabled = true;
    btn.textContent = t('等待选择…');
    stopPendingSource();
    state.source = null;
    try {
      const wantAudio = state.appInfo.audioSupported !== false && !!state.config.shareAudio;
      const stream = await navigator.mediaDevices.getDisplayMedia({
        video: { width: {ideal: 960, max: 960}, height: {ideal: 540, max: 540}, frameRate: {ideal: 15, max: 15} },
        audio: wantAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : false
      });
      if (ticket !== picking || !stream.getVideoTracks().length) {
        stream.getTracks().forEach(track => track.stop());
        if (ticket !== picking) return;
        throw Error('未选择视频共享源');
      }
      const videoTrack = stream.getVideoTracks()[0];

      const audioTrack = stream.getAudioTracks()[0] || null;
      state.source = { stream, videoTrack, audioTrack, label: captureLabel(videoTrack), isSwitch, endedHandled: false };
      videoTrack.addEventListener('ended', () => onPreviewSourceEnded(stream));
      const pv = previewVideo();
      pv.srcObject = stream;
      pv.play().catch(() => {});
      $('#share-pick-area').classList.add('hidden');
      $('#share-preview-area').classList.remove('hidden');
      $('#btn-pick-again').classList.remove('hidden');
      $('#btn-share-confirm').classList.remove('hidden');
      $('#btn-share-confirm').disabled = false;
      renderPreviewMeta();
      syncRelayActivity();
    } catch (err) {
      if (ticket !== picking) return;
      const name = err && err.name;
      if (name === 'NotAllowedError' || name === 'AbortError') {
        showShareModalError(t('未选择共享源或已取消。'));
      } else if (name === 'NotFoundError') {
        showShareModalError(t('没有可用的屏幕或窗口源。'));
      } else {
        showShareModalError(t('屏幕采集失败：') + (err && err.message ? err.message : String(err)));
      }
    } finally {
      btn.disabled = false;
      btn.textContent = t('选择屏幕或窗口');
      const src = state.source;
      if (src) {
        $('#share-pick-area').classList.add('hidden');
        $('#btn-pick-again').classList.remove('hidden');
        $('#btn-share-confirm').classList.remove('hidden');
      }
    }
  }
  function onPreviewSourceEnded(stream) {
    const src = state.source;
    if (!src || src.stream !== stream) return;
    // 预览阶段源被关闭
    stopPendingSource();
    state.source = null;
    previewVideo().srcObject = null;
    $('#share-preview-area').classList.add('hidden');
    $('#share-pick-area').classList.remove('hidden');
    $('#btn-pick-again').classList.add('hidden');
    $('#btn-share-confirm').classList.add('hidden');
    showShareModalError(t('共享源已关闭，请重新选择。'));
    syncRelayActivity();
  }

  async function applyVideoConstraints(track, p) {
    if (!track) return;
    try {
      await track.applyConstraints({
        width: { ideal: p.width, max: p.width }, height: { ideal: p.height, max: p.height },
        frameRate: { ideal: p.fps, max: p.fps }
      });
    } catch (e) {
      try { await track.applyConstraints({width:{ideal:p.width},height:{ideal:p.height},frameRate:{ideal:p.fps}}); }
      catch { toast('采集源未接受画质设置，请查看实际参数', 'warn'); }
    }
  }
  async function applySenderParams(sender, p) {
    if (!sender) return;
    try {
      const params = sender.getParameters();
      if (!params.encodings || params.encodings.length === 0) params.encodings = [{}];
      params.encodings[0].maxBitrate = p.maxKbps * 1000;
      params.encodings[0].maxFramerate = p.fps;
      if ('degradationPreference' in params) params.degradationPreference = 'balanced';
      await sender.setParameters(params);
    } catch (e) { /* 编码器可能不支持参数调整 */ }
  }
  function applyShareVideoParamsToSenders(entry, p) {
    if (!entry) return;
    for (const item of entry.senders) {
      if (item.kind === 'video') applySenderParams(item.sender, p);
    }
  }
  async function applyQualityToActiveShare() {
    if (state.share.phase === 'idle') return;
    const p = getPreset();
    state.share.preset = p;
    if (state.share.videoTrack) await applyVideoConstraints(state.share.videoTrack, p);
    for (const entry of state.share.viewers.values()) {
      for (const item of entry.senders) {
        if (item.kind === 'video') await applySenderParams(item.sender, p);
      }
    }
    renderShareControl();
  }

  async function confirmShareModal() {
    const src = state.source;
    if (!src) return;
    const isSwitch = src.isSwitch;
    const btn = $('#btn-share-confirm');
    btn.disabled = true;
    $('#btn-pick-again').disabled = true;
    btn.textContent = t('正在启动…');
    showShareModalError('');
    try {
      if (isSwitch) await switchSourceConfirm();
      else await startNewShareConfirm();
    } catch (err) {
      const msg = err && err.message ? err.message : String(err);
      showShareModalError(msg);
      btn.disabled = false;
      btn.textContent = isSwitch ? t('确认切换') : t('开始共享');
    } finally {
      $('#btn-pick-again').disabled = false;
    }
  }

  async function startNewShareConfirm() {
    const src = state.source;
    const conn = activeConn();
    if (!src || !conn) throw new Error(t('当前没有可用的 TS3 频道'));
    const p = sessionPreset();
    const sid = randomHex(16), gen = 1;
    ensureStunPool(); // 只构建 STUN 节点列表，不发起探测；空闲时不进行任何网络检测
    await applyVideoConstraints(src.videoTrack, p);
    if (state.source !== src || src.videoTrack.readyState === 'ended') {
      throw Error('共享源已取消或关闭');
    }

    // 初始化共享状态：V1.2.5 仅 TS3 插件消息信令 + 纯 P2P
    const sh = state.share;
    monitorHidden = false;
    sh.phase = 'active';
    sh.stream = src.stream;
    sh.videoTrack = src.videoTrack;
    sh.audioTrack = src.audioTrack;
    sh.sourceLabel = src.label;
    sh.title = src.label;
    sh.sid = sid;
    sh.mode = 'ts3';
    sh.gen = gen;
    sh.roomKey = ''; sh.token = ''; sh.hostPeerId = '';
    sh.ws = null; sh.wsReconnecting = false;
    sh.viewers = new Map(); sh.admitted = new Map(); sh.removed = new Set();
    sh.removedUids = new Set();
    sh.startedAt = Date.now();
    sh.sch = conn.sch; sh.channelId = conn.channelId;
    sh.preset = p;
    sh.stopping = false;
    sh.stats = { actualWidth: null, actualHeight: null, actualFps: null, kbps: null, limitation: '', viewers: 0 };
    sh.pendingSwitchSource = null;

    bindShareTrackHandlers(src);

    state.source = null; // 所有权移交给共享状态
    closeShareModalSilent();
    sendShareState();
    showView('share');
    toast('已开始共享（TS3 插件消息信令 · 纯 P2P）', 'success');
    renderAll();
  }

  /* ============================================================
   * TS3 插件消息信令（经插件分片可靠传输；proto>=3 为 Trickle ICE，proto=2 为整 SDP 兼容）
   * ============================================================ */
  function b64urlEncode(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
  }
  function b64urlDecode(str) {
    const pad = '='.repeat((4 - (str.length % 4)) % 4);
    const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }
  function utf8Encode(s) { return new TextEncoder().encode(s); }
  function utf8Decode(u8) { return new TextDecoder('utf-8').decode(u8); }

  /** 通过插件分片发送 SDP 文本（k: 'o' | 'a'）。消息 ID 由页面生成，插件负责实际分片与限速。 */
  function ts3SignalSendText(sch, reqId, peer, k, gen, text) {
    if (!text || !sch) return false;
    const bytes = utf8Encode(text);
    const id = randomHex(12); // 24 位十六进制
    const p = b64urlEncode(bytes);
    toPlugin({
      type: 'sig_send', sch, reqId, peer, k, gen, id,
      len: bytes.length, p
    });
    return true;
  }

  /** 非 trickle ICE：设置本地描述后等待收集完成，返回完整 SDP；超时/失败抛出错误。
   * 注意：必须在 waitIceGatheringComplete 返回后读取 pc.localDescription.sdp（而非 createOffer 的旧值）。 */
  function waitIceGatheringComplete(pc, timeoutMs) {
    return new Promise((resolve, reject) => {
      if (!pc || !pc.localDescription) { reject(new Error('本地描述尚未设置')); return; }
      if (pc.iceGatheringState === 'complete') {
        resolve(pc.localDescription.sdp);
        return;
      }
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        pc.removeEventListener('icegatheringstatechange', onChange);
        reject(new Error('ICE 候选收集超时'));
      }, timeoutMs || ICE_GATHER_TIMEOUT_MS);
      function onChange() {
        if (pc.iceGatheringState === 'complete') {
          if (done) return;
          done = true;
          clearTimeout(timer);
          pc.removeEventListener('icegatheringstatechange', onChange);
          resolve(pc.localDescription ? pc.localDescription.sdp : '');
        }
      }
      pc.addEventListener('icegatheringstatechange', onChange);
    });
  }

  async function gatherAndReadLocalSdp(pc, timeoutMs) {
    try {
      return await waitIceGatheringComplete(pc, timeoutMs);
    } catch (e) {
      // 超时：若已有本地描述，则用当前收集到的候选完成发送（明确标注不完整）；否则抛错
      if (pc && pc.localDescription && pc.localDescription.sdp) {
        const hasCand = /candidate:/.test(pc.localDescription.sdp);
        if (hasCand) {
          logPage('ICE 收集超时，使用当前已收集候选发送（可能是部分候选）');
          return pc.localDescription.sdp;
        }
      }
      throw e;
    }
  }

  /* ============================================================
   * Trickle ICE 公共逻辑（V1.2.5，双方 proto>=3）
   * ============================================================ */
  function ts3SignalSendJson(sch, reqId, peer, k, gen, obj) {
    try { return ts3SignalSendText(sch, reqId, peer, k, gen, JSON.stringify(obj)); }
    catch (e) { return false; }
  }

  function summaryFromCounts(src) {
    const base = NC.emptySummary();
    if (!src || typeof src !== 'object') return base;
    for (const k of Object.keys(base)) {
      const v = Number(src[k]);
      if (Number.isFinite(v) && v >= 0) base[k] = Math.floor(v);
    }
    return base;
  }

  /** 发送端 ICE 候选控制器：
   * - 去重、按批次（≤8 条 / ≤2400 字节）发送 k='c'；
   * - 立即发送 SDP 后 arm()，候选随收集增量发出；收集完成/超时发 k='d'（ICE_COMPLETE）；
   * - gen 变化时 reset()，旧代次候选不会发出；stop() 释放所有定时器。 */
  function createLocalIceController(ctx) {
    const c = {
      active: true, armed: false, gen: ctx.gen || 1, seen: new Set(), accepted: [], pending: [],
      flushTimer: null, gatherTimer: null, completeSent: false, startedAt: Date.now(),
      counts: NC.emptySummary(), errors: [], limited: false, sentBatches: 0, sentCandidates: 0
    };
    function summaryObj(extra) {
      return Object.assign({ gen: c.gen, completed: c.completeSent, errors: c.errors.slice(0, 8), at: Date.now() }, c.counts, extra || {});
    }
    function flush() {
      if (!c.active || !c.armed || !c.pending.length) return;
      const list = c.pending.splice(0);
      for (const batch of NC.packCandidateBatches(list, NC.MAX_BATCH_CANDIDATES, NC.MAX_BATCH_BYTES)) {
        if (!c.active) break;
        const ok = ctx.send('c', JSON.stringify({ gen: c.gen, cands: batch }), c.gen);
        if (ok) { c.sentBatches++; c.sentCandidates += batch.length; }
      }
    }
    function schedule(delay) {
      if (!c.active || c.flushTimer) return;
      c.flushTimer = setTimeout(() => { c.flushTimer = null; flush(); }, delay);
    }
    c.summary = () => summaryObj();
    c.onCandidate = (cand) => {
      if (!c.active || !cand) return;
      const added = NC.appendCandidates(c.seen, [cand]);
      if (!added.length) return;
      for (const a of added) {
        if (c.accepted.length >= NC.MAX_CANDIDATES_PER_GEN) { c.limited = true; continue; }
        c.accepted.push(a); c.pending.push(a);
      }
      c.counts = NC.summarizeCandidates(c.accepted);
      if (c.armed) schedule(70);
    };
    c.complete = (extra) => {
      if (!c.active || c.completeSent) return;
      if (c.flushTimer) { clearTimeout(c.flushTimer); c.flushTimer = null; }
      flush();
      c.completeSent = true;
      if (c.gatherTimer) { clearTimeout(c.gatherTimer); c.gatherTimer = null; }
      ctx.send('d', JSON.stringify(summaryObj(Object.assign({ limited: c.limited }, extra || {}))), c.gen);
      if (ctx.onSummary) ctx.onSummary(summaryObj());
    };
    c.arm = () => {
      if (!c.active) return;
      c.armed = true;
      if (c.pending.length) schedule(40);
      if (!c.completeSent && !c.gatherTimer) {
        c.gatherTimer = setTimeout(() => {
          c.gatherTimer = null;
          if (c.active && !c.completeSent) c.complete({ gathering: 'timeout' });
        }, 4500);
      }
    };
    c.reset = (gen) => {
      if (c.flushTimer) clearTimeout(c.flushTimer); c.flushTimer = null;
      if (c.gatherTimer) clearTimeout(c.gatherTimer); c.gatherTimer = null;
      c.gen = gen; c.seen = new Set(); c.accepted = []; c.pending = []; c.completeSent = false; c.armed = false;
      c.counts = NC.emptySummary(); c.errors = []; c.limited = false; c.sentBatches = 0; c.sentCandidates = 0;
      c.startedAt = Date.now(); c.active = true;
    };
    c.stop = () => {
      c.active = false;
      if (c.flushTimer) clearTimeout(c.flushTimer); c.flushTimer = null;
      if (c.gatherTimer) { clearTimeout(c.gatherTimer); c.gatherTimer = null; }
      c.pending = [];
    };
    c.recordError = (e) => {
      if (!c.active) return;
      const host = e && e.url ? NC.formatStunHost(e.url) : '';
      const item = (e && e.errorCode ? e.errorCode : 'error') + (host ? '@' + host : '');
      if (c.errors.length < 8 && c.errors.indexOf(item) < 0) c.errors.push(item);
    };
    c.summaryObj = summaryObj;
    return c;
  }

  function newRemoteIce(gen) {
    return { gen, seen: new Set(), list: [], pending: [], summary: NC.emptySummary(), complete: false, errors: [], gather: '' };
  }
  function ensureRemoteIce(holder, gen) {
    if (!holder.remoteIce || holder.remoteIce.gen !== gen) holder.remoteIce = newRemoteIce(gen);
    return holder.remoteIce;
  }
  /** 添加对端候选（乱序/重复安全）：remoteDescription 尚未就绪时排队，就绪后 flush。 */
  async function addRemoteCandidates(holder, pc, gen, cands) {
    const ri = holder.remoteIce;
    if (!ri || ri.gen !== gen) return false; // 旧代次/未初始化：丢弃
    const added = NC.appendCandidates(ri.seen, Array.isArray(cands) ? cands.slice(0, 16) : []);
    if (!added.length) return true;
    for (const a of added) ri.list.push(a);
    ri.summary = NC.summarizeCandidates(ri.list);
    for (const a of added) {
      if (pc && pc.remoteDescription && pc.remoteDescription.type) {
        try { await pc.addIceCandidate(a); } catch (e) {
          if (ri.errors.length < 4) ri.errors.push('addIceCandidate 失败');
        }
      } else ri.pending.push(a);
    }
    return true;
  }
  async function flushRemoteCandidates(holder, pc) {
    const ri = holder.remoteIce;
    if (!ri || !pc || !pc.remoteDescription) return;
    const list = ri.pending.splice(0);
    for (const a of list) {
      try { await pc.addIceCandidate(a); } catch (e) {
        if (ri.errors.length < 4) ri.errors.push('addIceCandidate 失败');
      }
    }
  }
  function applyIceComplete(holder, obj) {
    const ri = holder.remoteIce;
    if (!ri) return false;
    if (obj && obj.gen != null && Number(obj.gen) !== ri.gen) return false;
    ri.complete = true;
    ri.summary = summaryFromCounts(obj && obj.counts ? obj.counts : obj);
    ri.gather = String((obj && obj.gathering) || 'complete');
    ri.errors = Array.isArray(obj && obj.errors) ? obj.errors.slice(0, 8).map((x) => String(x).slice(0, 40)) : [];
    return true;
  }

  function bindShareTrackHandlers(src) {
    const vt = src.videoTrack;
    vt.onended = () => {
      if (state.share.videoTrack === vt && state.share.phase !== 'idle') {
        stopSharing('共享源已关闭或消失，已安全停止共享');
      }
    };
    vt.onmute = () => {
      if (state.share.videoTrack === vt && state.share.phase !== 'idle') toast('共享源暂时不可用（可能已锁屏或窗口被关闭/最小化）', 'warn');
    };
    vt.onunmute = () => {
      if (state.share.videoTrack === vt && state.share.phase !== 'idle') toast('共享源已恢复', 'info');
    };
  }

  function closeShareModalSilent() {
    ++picking;
    $('#modal-share').classList.add('hidden');
    $('#preview-video').srcObject = null;
    if (state.source && state.source.stream) {
      try { state.source.stream.getTracks().forEach((tr) => tr.stop()); } catch (e) {}
    }
    state.source = null;
  }

  async function handleHostAnswer(entry, msg) {
    try {
      if (!msg || !msg.sdp || !entry || !entry.pc) return;
      if (entry.pc.signalingState !== 'have-local-offer') return;
      await entry.pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp });
      if (!entry.trickle) {
        // 旧版兼容：完整 SDP 里已带候选
        ensureRemoteIce(entry, entry.gen);
        entry.remoteIce.complete = true;
        entry.remoteIce.summary = NC.summarizeSdpCandidates(msg.sdp);
      }
      entry.state = entry.pc.connectionState || 'connecting';
      await flushRemoteCandidates(entry, entry.pc);
    } catch (e) {
      logDiagEvent('host_answer_failed', String((e && e.message) || e));
    }
  }
  function hostLocalSummary(entry) {
    const ctrl = entry.localCtrl && entry.localCtrl.counts ? entry.localCtrl.counts : null;
    if (ctrl && ctrl.total > 0) return ctrl;
    if (entry.pc && entry.pc.localDescription) return NC.summarizeSdpCandidates(entry.pc.localDescription.sdp);
    return ctrl || NC.emptySummary();
  }

  function clearHostTimers(entry) {
    if (!entry) return;
    clearTimeout(entry.handshakeTimer); entry.handshakeTimer = null;
    clearTimeout(entry.idleGuardTimer); entry.idleGuardTimer = null;
  }
  function resetHostHandshake(entry, ms) {
    clearTimeout(entry.handshakeTimer);
    entry.handshakeTimer = setTimeout(() => {
      if (state.share.viewers.get(entry.peerId) === entry && entry.pc && entry.pc.connectionState !== 'connected')
        closeViewerPeer(entry.peerId, false);
    }, ms || 45000);
  }
  function sendHostState(entry, st, extra) {
    const sh = state.share;
    if (!entry || !entry.trickle || sh.phase === 'idle' || sh.mode !== 'ts3') return;
    const obj = Object.assign({ gen: entry.gen, state: st, ice: entry.pc ? entry.pc.iceConnectionState : '' }, extra || {});
    if (extra && extra.diag) {
      obj.diag = true; obj.trickle = true;
      obj.counts = hostLocalSummary(entry);
      obj.remoteCounts = entry.remoteIce ? entry.remoteIce.summary : null;
      obj.stunProfile = entry.stunProfile;
      obj.recovery = entry.recovery ? entry.recovery.history.slice() : [];
    }
    ts3SignalSendJson(sh.sch, entry.reqId, entry.peerId, 's', entry.gen, obj);
  }
  function attachHostPcHandlers(entry, pc) {
    pc.onicecandidate = (e) => {
      if (entry.pc !== pc || !entry.trickle || !entry.localCtrl) return;
      if (!e.candidate) entry.localCtrl.complete();
      else entry.localCtrl.onCandidate(e.candidate.toJSON());
    };
    pc.onicecandidateerror = (e) => { if (entry.pc === pc && entry.localCtrl) entry.localCtrl.recordError(e); };
    pc.onconnectionstatechange = () => onHostPcState(entry, pc);
    pc.oniceconnectionstatechange = () => {
      if (entry.pc === pc) logDiagEvent('host_ice', `gen=${entry.gen} ${pc.iceConnectionState}`);
    };
  }
  function detachHostPc(entry) {
    clearGate(entry);
    const pc = entry.pc;
    entry.pc = null;
    if (entry.localCtrl) { entry.localCtrl.stop(); entry.localCtrl = null; }
    if (pc) {
      try { pc.onicecandidate = null; pc.onicecandidateerror = null; pc.onconnectionstatechange = null; pc.oniceconnectionstatechange = null; pc.ontrack = null; pc.close(); } catch (e) { /* ignore */ }
    }
  }
  function onHostPcState(entry, pc) {
    if (state.share.viewers.get(entry.peerId) !== entry || entry.pc !== pc) return;
    const prev = entry.state;
    entry.state = pc.connectionState || 'connecting';
    if (entry.state !== prev || entry.state === 'failed' || entry.state === 'connected') {
      logDiagEvent('host_state', `gen=${entry.gen} ${prev}->${entry.state} ice=${pc.iceConnectionState}`);
    }
    if (entry.state === 'connected') {
      clearTimeout(entry.handshakeTimer); entry.handshakeTimer = null;
      clearTimeout(entry.idleGuardTimer); entry.idleGuardTimer = null;
      if (entry.recovery) entry.recovery.history = [];
    } else if (entry.state === 'failed') {
      // 不立即销毁：等待观看者发起 ICE Restart / 重建；长时间无动作再释放
      clearTimeout(entry.idleGuardTimer);
      entry.idleGuardTimer = setTimeout(() => {
        if (state.share.viewers.get(entry.peerId) === entry) closeViewerPeer(entry.peerId, false);
      }, 90000);
    }
    if (entry.trickle) sendHostState(entry, entry.state);
    renderShareControl();
  }
  // TS3 watch_decision only opens signaling. Approval belongs to this live connection.
  function sameMember(sh, uid, id) {
    return !!uid && !!id && state.ts3.connections.some(c => c.status === 'connected' &&
      c.sch === sh.sch && c.channelId === sh.channelId &&
      c.members?.some(m => m.id === id && m.uid === uid));
  }
  function approvedCount(sh) {
    return Array.from(sh.viewers.values()).filter(e => e.approved).length;
  }
  function clearGate(entry) {
    clearTimeout(entry.gateTimer);
    entry.gate = null;
    state.incoming = state.incoming.filter(r => r.entry !== entry);
    showIncomingModal();
  }
  function hostGate(entry, sh, pc) {
    const dc = entry.gate = pc.createDataChannel('watch-v1', { negotiated: true, id: 0 });
    const live = () => state.share === sh && sh.viewers.get(entry.peerId) === entry &&
      entry.pc === pc && entry.gate === dc;
    dc.onopen = () => {
      if (!live()) return;
      if (!sameMember(sh, entry.uid, entry.clientId)) return closeViewerPeer(entry.peerId, true);
      dc.send('ready');
      entry.gateTimer = setTimeout(() => {
        if (live() && !entry.approved) closeViewerPeer(entry.peerId, true);
      }, 60000);
    };
    dc.onclose = () => { if (live() && !entry.approved) closeViewerPeer(entry.peerId, true); };
    dc.onmessage = ({ data }) => {
      if (!live() || entry.approved || data !== 'apply' || state.incoming.some(r => r.entry === entry)) return;
      if (!sameMember(sh, entry.uid, entry.clientId)) return closeViewerPeer(entry.peerId, true);
      state.incoming.push({ entry, dc, peer: entry.peerId, reqId: entry.reqId, fromName: entry.name, fromUid: entry.uid });
      showIncomingModal();
      renderShareControl();
    };
  }
  async function decideMedia(req, allow) {
    if (!state.incoming.includes(req)) return;
    const { entry, dc } = req;
    const sh = state.share;
    if (sh.viewers.get(req.peer) !== entry || entry.gate !== dc) return;
    if (!allow || dc.readyState !== 'open' || !sameMember(sh, entry.uid, entry.clientId) ||
        !['active','paused'].includes(sh.phase)) return closeViewerPeer(req.peer, true);
    clearTimeout(entry.gateTimer);
    state.incoming = state.incoming.filter(r => r !== req);
    showIncomingModal();
    entry.approved = true;
    try {
      dc.send('approved');
      for (const item of entry.senders) {
        if (entry.gate !== dc || sh.phase !== 'active') break;
        await item.sender.replaceTrack(item.track);
      }
      if (entry.gate !== dc) return;
      applyShareVideoParamsToSenders(entry, sh.preset || getPreset());
      sendShareState();
      renderShareControl();
    } catch {
      if (entry.gate === dc) closeViewerPeer(req.peer, true);
    }
  }
  function viewerGate(w, pc) {
    const dc = w.gate = pc.createDataChannel('watch-v1', { negotiated: true, id: 0 });
    w.access = 'testing';
    dc.onmessage = ({ data }) => {
      if (state.watch !== w || w.pc !== pc || w.gate !== dc) return;
      if (data === 'ready' && w.access === 'testing') {
        w.access = 'ready';
        clearTimeout(w.recoveryTimer);
        w.recovery.current = null;
        w.phase = 'connecting';
        w.error = '';
        clearTimeout(w.gateTimer);
        w.gateTimer = setTimeout(() => {
          if (state.watch === w && w.gate === dc && w.access !== 'approved')
            stopWatching({notifyPlugin:true, message:'申请已超时，请重新测试连接'});
        }, 60000);
      } else if (data === 'approved' && w.access === 'pending') {
        clearTimeout(w.gateTimer);
        w.access = 'approved';
        startNoFrameTimer(w, pc);
        scheduleWatchPlaybackCheck(w, pc);
      }
      renderPlayer();
    };
  }
  function applyForView() {
    const w = state.watch;
    if (w.access !== 'ready' || w.gate?.readyState !== 'open' || w.pc?.connectionState !== 'connected') return;
    w.gate.send('apply');
    w.access = 'pending';
    renderPlayer();
  }

  async function addHostTracks(entry, sh, pc) {
    entry.approved = false;
    hostGate(entry, sh, pc);
    entry.senders = [];
    for (const track of sh.stream.getTracks()) {
      if (track.readyState !== 'live') continue;
      try {
        const { sender } = pc.addTransceiver(track.kind, { direction: 'sendonly', streams: [sh.stream] });
        entry.senders.push({ sender, kind: track.kind, track });

      } catch (e) { logDiagEvent('host_add_track_failed', String(e.message || e)); }
    }
  }

  /** 共享端发起协商：Trickle 模式立即发送 OFFER，再增量发送候选；
   * 旧版模式等待收集完成后发送完整 SDP（兼容 proto=2 对端）。 */
  async function startHostNegotiation(entry, pc, opt = {}) {
    const sh = state.share;
    if (!entry || entry.pc !== pc || state.share !== sh || sh.phase === 'idle' || sh.viewers.get(entry.peerId) !== entry) return false;
    entry.remoteIce = newRemoteIce(entry.gen);
    entry.remoteComplete = false; entry.remoteState = ''; entry.remoteDiag = null;
    if (opt.sendClose) {
      ts3SignalSendText(sh.sch, entry.reqId, entry.peerId, 'x', entry.gen, JSON.stringify({ gen: entry.gen, reason: opt.sendClose }));
    }
    if (!entry.trickle) {
      let fullSdp = '';
      try {
        const offer = await pc.createOffer();
        if (entry.pc !== pc || state.share !== sh || sh.phase === 'idle' || sh.viewers.get(entry.peerId) !== entry) return false;
        await pc.setLocalDescription(offer);
        fullSdp = await gatherAndReadLocalSdp(pc, ICE_GATHER_TIMEOUT_MS);
      } catch (e) {
        logDiagEvent('host_gather_failed', String(e.message || e));
        closeViewerPeer(entry.peerId, false);
        return false;
      }
      if (entry.pc !== pc || state.share !== sh || sh.phase === 'idle' || sh.viewers.get(entry.peerId) !== entry) return false;
      if (!fullSdp || !/candidate:/.test(fullSdp)) {
        logDiagEvent('host_no_candidates', '旧版兼容模式未收集到 ICE 候选');
        closeViewerPeer(entry.peerId, false);
        return false;
      }
      ts3SignalSendText(sh.sch, entry.reqId, entry.peerId, 'o', entry.gen, fullSdp);
    } else {
      if (entry.localCtrl) entry.localCtrl.stop();
      entry.localCtrl = createLocalIceController({
        role: 'host', gen: entry.gen,
        send: (k, text, g) => ts3SignalSendText(sh.sch, entry.reqId, entry.peerId, k, g, text)
      });
      try {
        const offer = await pc.createOffer(opt.iceRestart ? { iceRestart: true } : undefined);
        if (entry.pc !== pc || state.share !== sh || sh.phase === 'idle' || sh.viewers.get(entry.peerId) !== entry) { entry.localCtrl.stop(); return false; }
        await pc.setLocalDescription(offer);
        if (entry.pc !== pc || state.share !== sh || sh.phase === 'idle' || sh.viewers.get(entry.peerId) !== entry) { entry.localCtrl.stop(); return false; }
      } catch (e) {
        logDiagEvent('host_offer_failed', String(e.message || e));
        entry.localCtrl.stop();
        if (entry.trickle) sendHostState(entry, 'failed', { error: 'offer_failed' });
        return false;
      }
      ts3SignalSendText(sh.sch, entry.reqId, entry.peerId, 'o', entry.gen, pc.localDescription.sdp);
      entry.localCtrl.arm();
    }
    entry.state = 'connecting';
    resetHostHandshake(entry, 45000);
    return true;
  }

  async function performHostRebuild(entry, profile, refresh, op) {
    const sh = state.share;
    if (!entry || state.share !== sh || sh.phase === 'idle' || sh.viewers.get(entry.peerId) !== entry) return;
    entry.op = op != null ? op : (entry.op || 0) + 1;
    const myOp = entry.op;
    const oldUrls = Array.isArray(entry.stunUrls) ? entry.stunUrls.slice() : [];
    // 用已有的 STUN 健康记录选择候选，远端已开始等待应答。
    if (state.share !== sh || sh.phase === 'idle' || sh.viewers.get(entry.peerId) !== entry || entry.op !== myOp) return;
    detachHostPc(entry);
    entry.senders = [];
    entry.gen = (entry.gen || 1) + 1;
    sh.gen = Math.max(sh.gen || 1, entry.gen);
    entry.stunProfile = profile === 'reserve' ? 'reserve' : (profile === 'primary' ? 'primary' : 'alternate');
    entry.stunUrls = selectStunUrls(entry.stunProfile, { exclude: oldUrls });
    let pc;
    try {
      pc = new RTCPeerConnection(makePcConfigForUrls(entry.stunUrls));
      entry.pc = pc;
      attachHostPcHandlers(entry, pc);
      await addHostTracks(entry, sh, pc);
    } catch (e) {
      logDiagEvent('host_rebuild_failed', String(e.message || e));
      detachHostPc(entry);
      closeViewerPeer(entry.peerId, false);
      return;
    }
    if (state.share !== sh || sh.phase === 'idle' || sh.viewers.get(entry.peerId) !== entry || entry.op !== myOp) return;
    const ok = await startHostNegotiation(entry, pc, { sendClose: entry.trickle ? 'rebuild' : '' });
    if (ok) applyShareVideoParamsToSenders(entry, sh.preset || getPreset());
    logDiagEvent('host_rebuild', `profile=${entry.stunProfile} gen=${entry.gen} ok=${ok} nodes=${entry.stunUrls.map((u) => NC.formatStunHost(u)).join(',')}`);
    renderShareControl();
  }

  function parseSigObj(text) {
    try {
      const o = JSON.parse(text);
      return o && typeof o === 'object' ? o : null;
    } catch (e) { return null; }
  }

  /** 观看者发来的恢复/诊断请求（k='r'）。共享端只按观看者请求动作，自己不循环重试；
   * 同一阶段 key 在同一代协商内只执行一次，防止重复失败循环。 */
  async function handleHostRestartRequest(entry, obj) {
    const sh = state.share;
    if (!entry || !obj || typeof obj !== 'object') return;
    if (sh.phase === 'idle' || sh.mode !== 'ts3' || sh.viewers.get(entry.peerId) !== entry) return;
    const action = String(obj.action || '');
    if (!['restart_ice', 'rebuild', 'diagnose', 'resync', 'close'].includes(action)) return;
    if (action === 'close') { closeViewerPeer(entry.peerId, false); sh.admitted.delete(entry.peerId); return; }
    const stageKey = action === 'diagnose' ? 'diagnose'
      : (typeof obj.stageKey === 'string' && /^[a-z_]{1,32}$/.test(obj.stageKey) ? obj.stageKey : action + ':' + String(obj.profile || ''));
    // ICE Restart 可保持 connected，不能依赖状态变化清空上一代的去重记录。
    const requestGen = Number(obj.gen);
    if (!Number.isSafeInteger(requestGen) || requestGen < 1 || requestGen > entry.gen) return;
    if (requestGen < entry.gen && action === 'restart_ice') return;
    if (entry.recovery.requestGen !== requestGen) {
      if (requestGen < entry.recovery.requestGen) return;
      entry.recovery.requestGen = requestGen;
      entry.recovery.history = [];
    }
    if (entry.recovery.history.indexOf(stageKey) >= 0) {
      logDiagEvent('duplicate_strategy', stageKey);
      sendHostState(entry, entry.pc ? (entry.pc.connectionState || entry.state) : entry.state, { error: 'duplicate_strategy' });
      return;
    }
    entry.recovery.history.push(stageKey);
    entry.recovery.last = stageKey;
    clearTimeout(entry.idleGuardTimer); entry.idleGuardTimer = null;
    resetHostHandshake(entry, 45000);
    logDiagEvent('host_restart', `action=${action} stage=${stageKey} profile=${obj.profile || ''} gen=${entry.gen}`);
    if (action === 'restart_ice') {
      entry.op = (entry.op || 0) + 1;
      const op = entry.op;
      if (!entry.trickle || !entry.pc || entry.pc.signalingState !== 'stable') {
        // 无法做 ICE Restart（旧版或协商未稳定）：自动改用重建连接，避免无意义重复
        await performHostRebuild(entry, 'alternate', true, op);
        return;
      }
      entry.gen = (entry.gen || 1) + 1;
      sh.gen = Math.max(sh.gen || 1, entry.gen);
      const ok = await startHostNegotiation(entry, entry.pc, { iceRestart: true });
      if (!ok) logDiagEvent('host_restart_ice_failed', stageKey);
      renderShareControl();
      return;
    }
    if (action === 'rebuild') {
      entry.op = (entry.op || 0) + 1;
      const op = entry.op;
      const profile = obj.profile === 'reserve' ? 'reserve' : (obj.profile === 'primary' ? 'primary' : 'alternate');
      await performHostRebuild(entry, profile, obj.refresh != null ? !!obj.refresh : true, op);
      return;
    }
    if (action === 'diagnose' || action === 'resync') {
      sendHostState(entry, entry.pc ? (entry.pc.connectionState || entry.state) : entry.state, { diag: true });
    }
  }

  async function createOfferForViewer(peerId) {
    const sh = state.share;
    if (sh.phase === 'idle' || !sh.stream) return;
    if (sh.mode !== 'ts3') return; // V1.2.5 仅支持 TS3 插件消息信令
    const info = sh.admitted.get(peerId);
    if (!info || sh.viewers.has(peerId) || sh.removed.has(peerId) || (info.uid && sh.removedUids.has(info.uid))) return;
    if (sh.viewers.size >= maxViewers()) {
      toPlugin({ type: 'sig_ctrl', sch: sh.sch, sid: sh.sid, reqId: info.reqId, peer: peerId, ctrl: 'bye', gen: info.gen || sh.gen || 1 });
      return;
    }
    const gen = info.gen || sh.gen || 1;
    const entry = {
      pc: null, peerId, name: info.name || peerId.slice(0, 8), uid: info.uid || '', clientId: info.clientId || 0,
      state: 'preparing', pendingIce: [], senders: [], joinedAt: Date.now(),
      gen, reqId: info.reqId || '', mode: 'ts3', proto: info.peerProto || 1, trickle: (info.peerProto || 1) >= 3,
      remoteIce: null, remoteComplete: false, remoteState: '', remoteDiag: null, localCtrl: null,
      stunUrls: [], stunProfile: 'primary', recovery: { history: [], last: '' },
      handshakeTimer: null, idleGuardTimer: null, op: 0
    };
    sh.viewers.set(peerId, entry);
    renderShareControl();
    try { await prepareNetwork({ force: false }); } catch (e) { logDiagEvent('stun_prepare_failed', String(e.message || e)); }
    if (state.share !== sh || sh.phase === 'idle' || state.share.viewers.get(peerId) !== entry) return;
    try {
      entry.stunUrls = selectStunUrls('primary');
      const pc = new RTCPeerConnection(makePcConfigForUrls(entry.stunUrls));
      entry.pc = pc;
      attachHostPcHandlers(entry, pc);
      await addHostTracks(entry, sh, pc);
      if (state.share !== sh || sh.phase === 'idle' || state.share.viewers.get(peerId) !== entry) { detachHostPc(entry); return; }
      const ok = await startHostNegotiation(entry, pc, {});
      if (ok) {
        applyShareVideoParamsToSenders(entry, state.share.preset || getPreset());
        logDiagEvent('host_offer', `trickle=${entry.trickle} proto=${entry.proto} gen=${gen} nodes=${entry.stunUrls.map((u) => NC.formatStunHost(u)).join(',')}`);
      }
    } catch (e) {
      logDiagEvent('host_create_failed', String(e.message || e));
      if (state.share.viewers.get(peerId) === entry) closeViewerPeer(peerId, false);
      return;
    }
    renderShareControl();
    renderMembers();
    renderHome();
  }

  async function renegotiateViewer(entry) {
    const sh = state.share;
    if (!entry || !entry.pc || entry.pc.signalingState !== 'stable') return;
    try {
      entry.gen = (entry.gen || 1) + 1;
      sh.gen = Math.max(sh.gen || 1, entry.gen);
      const ok = await startHostNegotiation(entry, entry.pc, {});
      if (ok) applyShareVideoParamsToSenders(entry, sh.preset || getPreset());
    } catch (e) { logDiagEvent('host_renegotiate_failed', String(e.message || e)); }
  }

  function closeViewerPeer(peerId, sendBye) {
    const sh = state.share;
    const entry = sh.viewers.get(peerId);
    if (!entry) return;
    if (sendBye) {
      toPlugin({ type: 'sig_ctrl', sch: sh.sch, sid: sh.sid, reqId: entry.reqId || '', peer: peerId, ctrl: 'bye', gen: entry.gen || sh.gen || 1 });
    }
    // 只释放该观看者的 PeerConnection/定时器；共享采集流与共享者画面不受影响
    clearHostTimers(entry);
    detachHostPc(entry);
    entry.remoteIce = null;
    sh.viewers.delete(peerId);
    sh.admitted.delete(peerId);
    renderShareControl(); renderMembers(); renderHome();
    if (sh.phase !== 'idle') sendShareState();
  }

  function removeViewer(peerId) {
    const sh = state.share;
    const entry = sh.viewers.get(peerId);
    sh.removed.add(peerId);
    if (entry && entry.uid) { sh.removedUids.add(entry.uid); }
    closeViewerPeer(peerId, true);
    sh.admitted.delete(peerId);
    toast('已移除该观看者', 'info');
    renderShareControl();
  }

  async function togglePause() {
    const sh = state.share;
    if (sh.phase !== 'active' && sh.phase !== 'paused') return;
    const pause = sh.phase === 'active';
    if (pause) {
      for (const entry of sh.viewers.values()) {
        for (const item of entry.senders) {
          try { await item.sender.replaceTrack(null); } catch (e) {}
        }
      }
      if (sh.stream) sh.stream.getTracks().forEach((tr) => { tr.enabled = false; });
      sh.phase = 'paused';
    } else {
      if (sh.stream) sh.stream.getTracks().forEach((tr) => { tr.enabled = true; });
      for (const entry of sh.viewers.values()) {
        for (const item of entry.senders) {
          if (entry.approved && item.track && item.track.readyState === 'live') {
            try { await item.sender.replaceTrack(item.track); } catch (e) {}
          }
        }
        applyShareVideoParamsToSenders(entry, state.share.preset || getPreset());
      }
      sh.phase = 'active';
    }
    sendShareState();
    toast(pause ? '已暂停共享，远端不再接收实时画面' : '已恢复共享', 'success');
    renderAll();
  }

  async function switchSourceConfirm() {
    const src = state.source;
    const sh = state.share;
    if (!src || sh.phase === 'idle') throw new Error(t('当前没有正在进行的共享'));
    const p = sessionPreset();
    await applyVideoConstraints(src.videoTrack, p);
    if (state.source !== src || src.videoTrack.readyState === 'ended') {
      throw Error('共享源已取消或关闭');
    }
    if (sh !== state.share || sh.phase === 'idle') throw Error('共享已结束');
    if (sh.phase === 'paused') src.stream.getTracks().forEach(tr => tr.enabled = false);
    const oldStream = sh.stream;
    const oldVideo = sh.videoTrack;
    const oldAudio = sh.audioTrack;
    // 替换所有观看者连接上的轨道
    for (const entry of sh.viewers.values()) {
      let needOffer = false;
      for (const item of entry.senders) {
        if (item.kind === 'video') {
          try { if (entry.approved && sh.phase === 'active') await item.sender.replaceTrack(src.videoTrack); item.track = src.videoTrack; } catch (e) {}
        } else if (item.kind === 'audio') {
          if (src.audioTrack) {
            try { if (entry.approved && sh.phase === 'active') await item.sender.replaceTrack(src.audioTrack); item.track = src.audioTrack; } catch (e) {}
          } else {
            try { entry.pc.removeTrack(item.sender); } catch (e) {}
            item.removed = true; needOffer = true;
          }
        }
      }
      if (src.audioTrack && !oldAudio) {
        try {
          const { sender } = entry.pc.addTransceiver(entry.approved && sh.phase === 'active' ? src.audioTrack : 'audio', { direction: 'sendonly', streams: [src.stream] });
          entry.senders.push({ sender, kind: 'audio', track: src.audioTrack });
          needOffer = true;
        } catch (e) {}
      }
      entry.senders = entry.senders.filter((i) => !i.removed);
      if (sh.phase === 'paused') {
        for (const item of entry.senders) { try { await item.sender.replaceTrack(null); } catch (e) {} }
      }
      if (needOffer) await renegotiateViewer(entry);
    }
    // 更新共享状态中的轨道引用
    sh.stream = src.stream;
    sh.videoTrack = src.videoTrack;
    sh.audioTrack = src.audioTrack;
    sh.sourceLabel = src.label;
    sh.title = src.label;
    sh.paused = sh.phase === 'paused';
    sh.preset = p;
    for (const entry of sh.viewers.values()) applyShareVideoParamsToSenders(entry,p);
    bindShareTrackHandlers(src);
    if (oldVideo) { try { oldVideo.onended = null; oldVideo.onmute = null; oldVideo.onunmute = null; } catch (e) {} }
    if (oldStream) {
      for (const tr of oldStream.getTracks()) {
        if (tr !== src.videoTrack && tr !== src.audioTrack) { try { tr.stop(); } catch (e) {} }
      }
    }
    state.source = null;
    closeShareModalSilent();
    sendShareState();
    toast('已切换共享源', 'success');
    renderAll();
  }

  async function stopSharing(message, opts = {}) {
    const sh = state.share;
    if (sh.phase === 'idle' && !sh.stream) {
      if (message) toast(message, 'info');
      return;
    }
    sh.stopping = true;
    if ($('#modal-share').dataset.mode === 'switch') closeShareModal();
    const prevSid = sh.sid, prevSch = sh.sch, prevGen = sh.gen || 1;
    const prevViewers = Array.from(sh.viewers.keys());
    const stream = sh.stream, videoTrack = sh.videoTrack;
    // 先逐个释放观看者连接并定向通知（不中断共享者采集源/预览），再广播共享停止
    for (const peer of prevViewers) {
      const entry = sh.viewers.get(peer);
      if (!entry) continue;
      if (prevSid && prevSch != null) {
        toPlugin({ type: 'sig_ctrl', sch: prevSch, sid: prevSid, reqId: entry.reqId || '', peer, ctrl: 'bye', gen: entry.gen || prevGen });
      }
      clearHostTimers(entry);
      detachHostPc(entry);
      sh.viewers.delete(peer);
    }
    if (prevSid && prevSch != null && !opts.skipPluginNotify) {
      toPlugin({ type: 'share_state', sch: prevSch, sid: prevSid, state: 'stopped', title: sh.title, viewers: 0 });
    }
    if (videoTrack) { try { videoTrack.onended = null; videoTrack.onmute = null; videoTrack.onunmute = null; } catch (e) {} }
    if (stream) { try { stream.getTracks().forEach((tr) => tr.stop()); } catch (e) {} }
    // 清理待确认的请求与授权/信令状态
    state.incoming = [];
    $('#modal-incoming').classList.add('hidden');
    state.share = defaultShare();
    if (message) toast(message, 'info');
    renderAll();
  }

  function cleanupAll() {
    try { stopPendingSource(); } catch (e) {}
    state.source = null;
    try { if ($('#modal-share')) closeShareModalSilent(); } catch (e) {}
    try { if (state.share.phase !== 'idle') stopSharing(null, { skipPluginNotify: true }); } catch (e) {}
    try { if (state.watch.target) stopWatching({ notifyPlugin: false }); } catch (e) {}
  }

  // ============================================================
  // 观看流程
  // ============================================================
  function reasonText(reason) {
    switch (reason) {
      case 'not_sharing': return '对方当前没有在共享屏幕';
      case 'rejected': return '共享者拒绝了观看请求';
      case 'max_viewers': return '已达到该共享的最大观看人数';
      case 'removed': return '你已被共享者移出观看';
      case 'internal_error': return '共享者端内部错误';
      case 'timeout': return '请求超时';
      default: return reason ? `观看请求失败（${reason}）` : '观看请求失败';
    }
  }

  // Direct P2P is a separate, explicitly confirmed action. It never falls back to or from configured relay.
  function askP2PWatch(target) {
    if (!target) return;
    pendingP2PWatch = target;
    $('#modal-p2p').classList.remove('hidden');
    syncRelayActivity();
  }
  function startWatch(target) {
    const w = state.watch;
    const conn = activeConn();
    if (!conn) { toast('请先连接到 TS3 服务器', 'warn'); showView('home'); return; }
    if (!target || !target.sid) { toast('该成员当前没有共享屏幕', 'warn'); return; }
    const netErr = precheckNetwork();
    if (netErr) { toast(netErr, 'warn'); return; }
    const share = (state.ts3.shares || []).find((s) => s.sid === target.sid && s.sch === (target.sch != null ? target.sch : conn.sch));
    if (!share) {
      // 插件菜单可能在状态同步前触发，容错：构造目标继续请求，由共享者插件最终校验
      if (!target.clientUid) { toast('该成员当前没有共享屏幕', 'warn'); return; }
    }
    const sch = target.sch != null ? target.sch : conn.sch;
    if (sch !== conn.sch) { toast('只能观看当前服务器连接中的共享', 'warn'); return; }
    if (target.channelId != null && target.channelId !== conn.channelId) { toast('只能观看当前频道内的共享', 'warn'); return; }
    if (target.clientUid && target.clientUid === conn.selfUid) {
      toast('不能通过此入口观看自己的共享，请使用“共享控制”', 'warn');
      return;
    }
    if (w.phase !== 'idle') {
      if (w.phase !== 'error' && w.target && w.target.sid === target.sid && w.target.clientUid === target.clientUid) {
        showView('player'); return;
      }
      stopWatching({ notifyPlugin: true, silent: true });
    }
    stopWatchMedia();
    state.watch = defaultWatch();
    state.watch.target = {
      sch, sid: target.sid, clientUid: target.clientUid || '',
      clientName: target.clientName || '', clientId: target.clientId || 0,
      channelId: target.channelId != null ? target.channelId : conn.channelId
    };
    state.watch.gen = 1;
    state.watch.reqId = randomHex(8);
    state.watch.peerId = randomHex(16);
    state.watch.phase = 'requesting';
    showView('player');
    sendWatchRequest();
    renderPlayer();
    syncRelayActivity();
  }

  // 一轮恢复可能先后排队发送请求和 OFFER。原生层每条消息最长保留 15 秒。
  const SIGNAL_ROUND_TRIP_MS = 35000;
  const ICE_SIGNAL_GRACE_MS = 20000;
  function watchTimeoutMs() { return clampNum(state.config.connectTimeoutSec, 12, 5, 60) * 1000; }

  function sendWatchRequest() {
    const w = state.watch;
    const tgt = w.target;
    if (!tgt) return;
    if (w.phase !== 'reconnecting') w.phase = 'requesting';
    clearTimeout(w.reqTimer);
    w.reqTimer = setTimeout(() => {
      const cur = state.watch;
      if (cur !== w) return;
      if (cur.phase !== 'requesting' && cur.phase !== 'reconnecting') return;
      if (cur.recovery.current && cur.recovery.current.action !== 'signal_resync') return; // 媒体恢复由对应阶段计时器管理
      if (cur.pc && !cur.awaitingOffer) return;
      if (cur.signalRetries < 2) {
        cur.signalRetries++;
        cur.phase = 'reconnecting';
        cur.error = '观看请求超时，正在重试 TS3 信令';
        renderPlayer();
        clearTimeout(cur.retryTimer);
        cur.retryTimer = setTimeout(() => {
          if (state.watch === cur && cur.phase === 'reconnecting' && cur.target && (!cur.recovery.current || cur.recovery.current.action === 'signal_resync')) sendWatchRequest();
        }, 1200);
      } else {
        finishWatchFailure(cur, '等待共享者授权/应答超时', 'signal');
      }
    }, watchTimeoutMs());
    w.awaitingOffer = false;
    toPlugin({ type: 'watch_request', sch: tgt.sch, sid: tgt.sid, reqId: w.reqId, peer: w.peerId, targetUid: tgt.clientUid, targetClientId: tgt.clientId });
  }

  function onWatchResult(msg) {
    const w = state.watch;
    if (!w.target) return;
    if (!msg || msg.reqId !== w.reqId) return;
    if (!['requesting', 'reconnecting', 'connecting'].includes(w.phase)) return;
    clearTimeout(w.reqTimer); w.reqTimer = null;
    if (!msg.accepted) {
      clearWatchTimers(w);
      destroyWatchPc(w);
      w.phase = 'error';
      w.error = msg.rejReason === 'need_upgrade'
        ? t('共享者插件版本过旧，不支持 TS3 免后台信令；请双方升级到 V1.2.5')
        : reasonText(msg.reason);
      w.finalDiag = NC.diagnoseCause({ pipeOk: state.pipeConnected, authRejected: true });
      logDiagEvent('watch_rejected', `reason=${msg.reason || msg.rejReason || ''}`);
      renderPlayer();
      toast(w.error, 'warn');
      return;
    }
    if (msg.mode !== 'ts3') {
      clearWatchTimers(w); destroyWatchPc(w);
      w.phase = 'error';
      w.error = '共享者返回了不受支持的信令方式（V1.2.5 只允许 TS3 插件消息）';
      w.finalDiag = NC.diagnoseCause({ pipeOk: state.pipeConnected, signalOk: false, signalError: w.error });
      renderPlayer();
      return;
    }
    if ((msg.proto || 1) < 2) {
      clearWatchTimers(w); destroyWatchPc(w);
      w.phase = 'error';
      w.error = t('共享者插件版本过旧，不支持 TS3 免后台信令；请双方升级到 V1.2.5');
      w.finalDiag = NC.diagnoseCause({ pipeOk: state.pipeConnected, signalOk: false, signalError: w.error });
      renderPlayer();
      return;
    }
    w.mode = 'ts3';
    w.peerProto = Number(msg.proto) || 2;
    w.trickle = w.peerProto >= 3;
    w.gen = Number(msg.gen) || 1;
    w.signalFailed = false;
    w.awaitingOffer = true;
    w.phase = 'connecting';
    w.hostPeerId = w.target.clientUid || '';
    w.pendingProfile = 'primary'; w.stunProfile = 'primary';
    clearTimeout(w.offerTimer);
    // OFFER 超时：不重复等待同一失败，转为信令重同步
    w.offerTimer = setTimeout(() => {
      if (state.watch !== w || w.phase !== 'connecting' || !w.awaitingOffer) return;
      if (w.trickle) beginSignalResync(w, '等待共享者 OFFER 超时');
      else finishWatchFailure(w, '等待共享者发送连接信息超时', 'signal');
    }, w.trickle ? Math.max(SIGNAL_ROUND_TRIP_MS, watchTimeoutMs()) : Math.max(30000, watchTimeoutMs()));
    if (!w.trickle) {
      // 旧版兼容模式（proto=2）：沿用 30 秒首帧保护与完整 SDP
      clearTimeout(w.firstFrameTimer);
      w.firstFrameTimer = setTimeout(() => {
        if (state.watch !== w || w.phase !== 'connecting') return;
        onWatchLost(w.pc ? '等待视频首帧超时' : '等待共享者发送连接信息超时');
      }, 30000);
    }
    logDiagEvent('probe_accepted', `proto=${w.peerProto} trickle=${w.trickle} gen=${w.gen}`);
    renderPlayer();
  }

  /* ---------------- 观看端 PeerConnection / 定时器 / 诊断 ---------------- */
  function clearWatchTimers(w) {
    clearTimeout(w.reqTimer); w.reqTimer = null;
    clearTimeout(w.retryTimer); w.retryTimer = null;
    clearTimeout(w.recoveryTimer); w.recoveryTimer = null;
    clearTimeout(w.diagTimer); w.diagTimer = null;
    clearTimeout(w.firstFrameTimer); w.firstFrameTimer = null;
    clearTimeout(w.noFrameTimer); w.noFrameTimer = null;
    clearTimeout(w.disconnectTimer); w.disconnectTimer = null;
    clearTimeout(w.offerTimer); w.offerTimer = null;
    clearTimeout(w.connectTimer); w.connectTimer = null;
  }

  /** 只销毁本地观看 PeerConnection 与解码侧媒体，保留 target/授权/恢复历史。 */
  function destroyWatchPc(w) {
    clearTimeout(w.gateTimer); w.gateTimer = null; w.gate = null; w.access = '';
    const pc = w.pc;
    if (w.localCtrl) { w.localCtrl.stop(); w.localCtrl = null; }
    const player = $('#remote-video');
    if (player) {
      if (w.frameCallback != null) player.cancelVideoFrameCallback?.(w.frameCallback);
      player.onplaying = null;
      if (player.srcObject) { try { player.pause(); } catch (e) { /* ignore */ } player.srcObject = null; }
    }
    w.frameCallback = null;
    try { if (w.ws) { w.ws.onclose = null; w.ws.onmessage = null; w.ws.close(); } } catch (e) { /* ignore */ }
    w.ws = null;
    if (pc) {
      try {
        pc.onicecandidate = null; pc.onicecandidateerror = null; pc.ontrack = null;
        pc.onconnectionstatechange = null; pc.oniceconnectionstatechange = null;
        pc.close();
      } catch (e) { /* ignore */ }
    }
    w.pc = null; w.remoteStream = null; w.pendingIce = [];
    w.remoteIce = null; w.remoteComplete = false; w.rebuildPending = false;
    w.stats = {}; w.prevStats = null; w.lastInbound = null;
    w.connectedOnce = false; w.gotFrames = false; w.startedThisPc = false;
    w.remoteState = ''; w.remoteDiag = null; w.connectionPath = '';
    w.stunUrls = [];
    clearTimeout(w.connectTimer); w.connectTimer = null;
    clearTimeout(w.noFrameTimer); w.noFrameTimer = null;
    clearTimeout(w.disconnectTimer); w.disconnectTimer = null;
  }

  async function getWatchInbound(pc) {
    try {
      const report = await pc.getStats();
      let inbound = null;
      report.forEach((r) => { if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inbound = r; });
      return inbound;
    } catch (e) { return null; }
  }

  function startNoFrameTimer(w, pc) {
    clearTimeout(w.noFrameTimer);
    if (!w.trickle || w.access !== 'approved' || w.phase === 'watching') return;
    w.noFrameTimer = setTimeout(async () => {
      if (state.watch !== w || w.pc !== pc || w.phase === 'watching' || pc.connectionState !== 'connected') return;
      const inbound = await getWatchInbound(pc);
      if (state.watch !== w || w.pc !== pc || w.phase === 'watching') return;
      if (inbound) {
        w.lastInbound = {
          framesDecoded: inbound.framesDecoded || 0, framesReceived: inbound.framesReceived || 0,
          packetsReceived: inbound.packetsReceived || 0, framesDropped: inbound.framesDropped || 0
        };
      }
      const gotPkts = !!(inbound && (inbound.packetsReceived || 0) > 0);
      const gotFrames = !!(inbound && (inbound.framesDecoded || 0) > 0);
      const cause = gotPkts && !gotFrames ? 'decode' : 'no_frames';
      if (cause === 'decode') w.decodeError = '收到视频数据包但解码帧数为 0';
      onWatchLost(cause === 'decode' ? '连接已建立但视频解码失败' : '连接成功但未收到视频画面', cause);
    }, 12000);
  }

  function sendViewerState(w, st) {
    if (!w.trickle || !w.target || state.watch !== w) return;
    const local = (w.localCtrl && w.localCtrl.counts && w.localCtrl.counts.total > 0) ? w.localCtrl.counts
      : (w.pc && w.pc.localDescription ? NC.summarizeSdpCandidates(w.pc.localDescription.sdp) : NC.emptySummary());
    ts3SignalSendJson(w.target.sch, w.reqId, w.peerId, 's', w.gen, { gen: w.gen, state: st, ice: w.pc ? w.pc.iceConnectionState : '', counts: local });
  }

  /** 标记观看成功并结束当前恢复周期（首个视频帧或恢复后画面恢复都走这里）。 */
  function markWatchWatching(w, pc) {
    if (w.access !== 'approved') return;
    if (state.watch !== w || w.pc !== pc) return;
    if (!['connecting', 'reconnecting', 'watching'].includes(w.phase)) return;
    if (w.recovery.current?.expectsOffer && (!w.recovery.current.applied || w.offerGen !== w.gen)) return;
    if (w.phase === 'watching' && !w.recovery.current) return; // 已稳定观看且不在恢复周期
    w.startedThisPc = true;
    clearTimeout(w.firstFrameTimer); w.firstFrameTimer = null;
    clearTimeout(w.noFrameTimer); w.noFrameTimer = null;
    clearTimeout(w.connectTimer); w.connectTimer = null;
    clearTimeout(w.offerTimer); w.offerTimer = null;
    clearTimeout(w.recoveryTimer); w.recoveryTimer = null;
    clearTimeout(w.diagTimer); w.diagTimer = null;
    w.recovery.current = null; w.recovery.history = []; w.recovery.lastCause = ''; w.recovery.lastReason = '';
    w.retries = 0; w.signalRetries = 0; w.signalFailed = false; w.awaitingOffer = false;
    w.error = ''; w.decodeError = ''; w.phase = 'watching'; w.connectedAt = Date.now(); w.connectedOnce = true; w.gotFrames = true;
    logDiagEvent('watch_first_frame', `gen=${w.gen}`);
    toast('已收到共享画面', 'success');
    renderPlayer();
  }

  /** 恢复/重连复用同一 PC 时不会再次触发 ontrack：连接可用且视频已有有效画面时主动恢复“观看中”。 */
  function scheduleWatchPlaybackCheck(w, pc) {
    if (state.watch !== w || w.pc !== pc) return;
    const video = $('#remote-video');
    const generation = w.gen, recovery = w.recovery.current;
    const check = () => {
      if (state.watch !== w || w.pc !== pc || generation !== w.gen || recovery !== w.recovery.current) return;
      if (!['connecting', 'reconnecting'].includes(w.phase)) return;
      if (pc.connectionState !== 'connected') return;
      if (!video || !video.videoWidth || video.paused) return;
      markWatchWatching(w, pc);
    };
    if (video && video.requestVideoFrameCallback) {
      try { video.requestVideoFrameCallback(check); } catch (e) { /* ignore */ }
    }
    setTimeout(check, 250);
    setTimeout(check, 800);
  }

  function onWatchPcState(w, pc) {
    if (state.watch !== w || w.pc !== pc) return;
    if (pc.connectionState === 'connected' && w.access === 'testing' && !w.gateTimer) {
      w.gateTimer = setTimeout(() => {
        if (state.watch === w && w.pc === pc && w.access === 'testing')
          stopWatching({notifyPlugin:true, message:'未收到测试应答，请确认双方已升级'});
      }, 12000);
    }
    const st = pc.connectionState;
    logDiagEvent('viewer_pc_state', `gen=${w.gen} ${st} ice=${pc.iceConnectionState}`);
    if (st === 'connected') {
      clearTimeout(w.connectTimer); w.connectTimer = null;
      clearTimeout(w.disconnectTimer); w.disconnectTimer = null;
      w.connectedOnce = true;
      sendViewerState(w, 'connected');
      startNoFrameTimer(w, pc);
      scheduleWatchPlaybackCheck(w, pc);
    } else if (st === 'failed') {
      sendViewerState(w, 'failed');
      onWatchLost('视频连接失败（ICE 候选对未成功）', 'ice');
    } else if (st === 'disconnected') {
      sendViewerState(w, 'disconnected');
      clearTimeout(w.disconnectTimer);
      w.disconnectTimer = setTimeout(() => {
        if (state.watch === w && w.pc === pc && pc.connectionState === 'disconnected' && ['watching', 'connecting', 'reconnecting'].includes(w.phase)) {
          onWatchLost('视频连接中断', 'ice');
        }
      }, 3500);
    }
  }

  function attachViewerPcHandlers(w, pc) {
    viewerGate(w, pc);
    pc.ontrack = (e) => {
      if (state.watch !== w || w.pc !== pc) return;
      const stream = e.streams && e.streams[0] ? e.streams[0] : null;
      if (!w.remoteStream) w.remoteStream = new MediaStream();
      const remoteStream = w.remoteStream;
      if (stream) {
        for (const tr of stream.getTracks()) {
          if (!remoteStream.getTracks().some((x) => x.id === tr.id)) remoteStream.addTrack(tr);
        }
      } else if (!remoteStream.getTracks().some((x) => x.id === e.track.id)) {
        remoteStream.addTrack(e.track);
      }
      const video = $('#remote-video');
      if (video && video.srcObject !== remoteStream) {
        video.srcObject = remoteStream;
        video.muted = state.watch.muted;
        video.volume = state.watch.volume;
        video.play().catch(() => {});
      }
      if (e.track.kind !== 'video') { renderPlayer(); return; }
      const started = () => markWatchWatching(w, pc);
      if (video) {
        if (video.requestVideoFrameCallback) w.frameCallback = video.requestVideoFrameCallback(started);
        video.onplaying = () => { if (video.videoWidth) started(); };
        if (!video.paused && video.videoWidth) started();
      }
      renderPlayer();
    };
    pc.onicecandidate = (e) => {
      if (state.watch !== w || w.pc !== pc || !w.trickle || !w.localCtrl) return;
      if (!e.candidate) w.localCtrl.complete();
      else w.localCtrl.onCandidate(e.candidate.toJSON());
    };
    pc.onicecandidateerror = (e) => { if (state.watch === w && w.pc === pc && w.localCtrl) w.localCtrl.recordError(e); };
    pc.onconnectionstatechange = () => onWatchPcState(w, pc);
    pc.oniceconnectionstatechange = () => {
      if (state.watch === w && w.pc === pc) logDiagEvent('viewer_ice', `gen=${w.gen} ${pc.iceConnectionState}`);
    };
  }

  function buildWatchFacts(w, reason, cause) {
    const ctrl = w.localCtrl && w.localCtrl.counts ? w.localCtrl.counts : null;
    const local = (ctrl && ctrl.total > 0) ? ctrl
      : (w.pc && w.pc.localDescription ? NC.summarizeSdpCandidates(w.pc.localDescription.sdp) : (ctrl || NC.emptySummary()));
    const remote = w.remoteIce ? w.remoteIce.summary : (w.remoteDiag ? w.remoteDiag.counts : null);
    const framesDecoded = w.lastInbound ? (w.lastInbound.framesDecoded || 0) : (w.gotFrames ? 1 : 0);
    const framesReceived = w.lastInbound ? (w.lastInbound.framesReceived || 0) : 0;
    const decodeError = (framesReceived > 0 && framesDecoded === 0) ? '收到视频数据但解码帧数为 0' : (w.decodeError || '');
    ensureStunPool();
    const stunHealthy = state.net.pool.filter((p) => NC.stunHealthy(state.net.health[p.url])).length;
    const stunDetected = !!(state.net.lastDetectAt && state.net.lastDetectAt > 0);
    const remoteComplete = !!(w.remoteComplete || (w.remoteIce && w.remoteIce.complete));
    return {
      pipeOk: state.pipeConnected,
      signalOk: !(cause === 'signal' || w.signalFailed),
      signalError: cause === 'signal' ? (w.signalError || reason) : '',
      authRejected: false,
      local, remote, remoteMissing: !(remote && remote.total > 0), remoteComplete,
      stunDetected, stunHealthy,
      connected: !!w.connectedOnce, frames: framesDecoded, decodeError,
      icePath: w.stats && w.stats.connType ? w.stats.connType : (w.connectionPath || ''),
      error: reason
    };
  }

  function publishWatchFailure(w, diag, reason) {
    state.diag.lastCause = diag;
    w.finalDiag = diag; w.recovery.current = null;
    const tgt = w.target;
    if (w.mode === 'ts3' && w.trickle && tgt) {
      // 明确告知共享者释放该观看连接（不使用 bye，避免回传 sig_peer_bye 覆盖错误界面）
      ts3SignalSendJson(tgt.sch, w.reqId, w.peerId, 'x', w.gen, { gen: w.gen, reason: 'final', cause: diag.code });
    }
    clearWatchTimers(w);
    destroyWatchPc(w);
    w.phase = 'error';
    w.error = diag.title + '：' + diag.detail + (reason ? '（' + reason + '）' : '');
    logDiagEvent('watch_final', `cause=${diag.code} reason=${reason}`);
    renderPlayer();
    if (state.view === 'diag') renderDiag();
    toast(diag.title, 'error', 6500);
  }

  function finishWatchFailure(w, reason, cause) {
    if (state.watch !== w || !w.target) return;
    const diag = NC.diagnoseCause(buildWatchFacts(w, reason, cause || 'ice'));
    publishWatchFailure(w, diag, reason);
  }

  /** 阶段3：双方候选完整性检查后给出最终诊断并停止重试。 */
  async function finalizeWatchDiagnosis(w, remoteObj) {
    if (state.watch !== w || !w.target || w.phase === 'error') return;
    const inbound = (w.pc && w.pc.connectionState === 'connected') ? await getWatchInbound(w.pc) : null;
    if (state.watch !== w) return;
    if (inbound) w.lastInbound = { framesDecoded: inbound.framesDecoded || 0, framesReceived: inbound.framesReceived || 0, packetsReceived: inbound.packetsReceived || 0 };
    const cause = (w.recovery && w.recovery.lastCause) || 'ice';
    const facts = buildWatchFacts(w, w.recovery && w.recovery.lastReason ? w.recovery.lastReason : '候选完整性检查完成', cause);
    if (remoteObj && remoteObj.counts) {
      facts.remote = summaryFromCounts(remoteObj.counts);
      facts.remoteComplete = true; // 共享者已明确回应诊断，候选收集结果已知（可能为 0）
      facts.remoteMissing = !(facts.remote.total > 0);
    }
    const diag = NC.diagnoseCause(facts);
    publishWatchFailure(w, diag, w.recovery && w.recovery.lastReason ? w.recovery.lastReason : '');
  }

  function onRecoveryTimeout(w, cause, reason) {
    if (state.watch !== w || !w.target || w.phase === 'error' || w.phase === 'idle') return;
    if (w.recovery.current) return;
    logDiagEvent('recovery_timeout', `${reason} cause=${cause || 'ice'}`);
    beginWatchRecovery(w, cause || 'ice', reason);
  }

  /** 旧版协议（proto=2）兼容：只做有限次的重新请求（最多 2 次），不做新协议消息。 */
  function legacyWatchLost(w, reason) {
    if (!w.target || !['connecting', 'watching', 'reconnecting'].includes(w.phase)) return;
    if (w.phase === 'error' || w.phase === 'idle') return;
    if (w.retries >= 2) { finishWatchFailure(w, (reason || '连接失败') + '（旧版兼容模式重试失败）', 'ice'); return; }
    w.retries = (w.retries || 0) + 1;
    const tgt = w.target; const oldReq = w.reqId; const oldPeer = w.peerId;
    clearWatchTimers(w);
    try {
      toPlugin({ type: 'sig_ctrl', sch: tgt.sch, sid: tgt.sid, reqId: oldReq, peer: oldPeer, ctrl: 'bye', gen: w.gen || 1 });
      toPlugin({ type: 'watch_stop', sch: tgt.sch, sid: tgt.sid, peer: oldPeer });
    } catch (e) { /* ignore */ }
    destroyWatchPc(w);
    w.phase = 'reconnecting'; w.error = reason || '连接中断'; w.awaitingOffer = false;
    w.reqId = randomHex(8); w.peerId = randomHex(16); w.gen = Math.max(1, w.gen || 1);
    renderPlayer();
    toast(`${reason || '连接中断'}，正在以旧版兼容模式重新连接（第 ${w.retries} 次）…`, 'warn');
    w.retryTimer = setTimeout(() => {
      if (state.watch === w && w.phase === 'reconnecting' && w.target) sendWatchRequest();
    }, 1500);
  }

  /** 信令层失败（请求/OFFER 超时、会话丢失）：换新 reqId/peerId 重新请求，
   * 新连接需要重新申请。最多重同步一次。 */
  function beginSignalResync(w, reason) {
    if (state.watch !== w || !w.target) return;
    if (w.phase === 'error' || w.phase === 'idle' || w.phase === 'requesting') return;
    if (w.recovery.current) {
      if (w.recovery.current.action === 'signal_resync') { finishWatchFailure(w, reason, 'signal'); return; }
      return;
    }
    if (w.recovery.history.indexOf('signal_resync') >= 0) { finishWatchFailure(w, reason, 'signal'); return; }
    w.recovery.history.push('signal_resync');
    w.recovery.episode++;
    w.recovery.current = { key: 'signal_resync', action: 'signal_resync', profile: 'none', cause: 'signal', startedAt: Date.now(), expectsOffer: false, applied: false };
    w.recovery.lastCause = 'signal'; w.recovery.lastReason = reason;
    w.signalFailed = false;
    w.phase = 'reconnecting'; w.error = '信令异常，正在重新请求（保留观看授权）'; w.awaitingOffer = false;
    clearWatchTimers(w);
    const tgt = w.target; const oldReq = w.reqId; const oldPeer = w.peerId;
    if (w.mode === 'ts3') {
      try {
        toPlugin({ type: 'sig_ctrl', sch: tgt.sch, sid: tgt.sid, reqId: oldReq, peer: oldPeer, ctrl: 'bye', gen: w.gen || 1 });
        toPlugin({ type: 'watch_stop', sch: tgt.sch, sid: tgt.sid, peer: oldPeer });
      } catch (e) { /* ignore */ }
    }
    destroyWatchPc(w);
    w.reqId = randomHex(8); w.peerId = randomHex(16); w.signalRetries = 0; w.gen = Math.max(1, w.gen || 1);
    w.remoteState = '';
    if (state.config) w.legacyRetry = 0;
    logDiagEvent('signal_resync', reason);
    renderPlayer();
    w.retryTimer = setTimeout(() => {
      if (state.watch === w && w.phase === 'reconnecting' && w.target && w.recovery.current && w.recovery.current.action === 'signal_resync') sendWatchRequest();
    }, 900);
  }

  /** 观看端媒体恢复主状态机（按顺序且每个阶段只执行一次）：
   * 初始正常收集 → ICE Restart 真重收集 → 重建 PC + 备用 STUN 组合 → 备用节点轮换 → 候选完整性诊断 → 停止并给出准确原因。 */
  function beginWatchRecovery(w, cause, reason) {
    if (state.watch !== w || !w.target) return;
    if (!['connecting', 'watching', 'reconnecting'].includes(w.phase) || w.phase === 'error' || w.phase === 'idle') return;
    if (!w.trickle) { legacyWatchLost(w, reason); return; }
    if (cause === 'signal') {
      if (w.recovery.history.indexOf('signal_resync') >= 0) finishWatchFailure(w, reason, 'signal');
      else beginSignalResync(w, reason);
      return;
    }
    if (w.recovery.current) return;
    const stage = NC.nextRecoveryStage(w.recovery.history, cause);
    if (!stage) { finishWatchFailure(w, reason, cause); return; }
    w.recovery.history.push(stage.key);
    w.recovery.lastCause = cause; w.recovery.lastReason = reason; w.recovery.episode++;
    w.recovery.current = { key: stage.key, action: stage.action, profile: stage.profile, cause, startedAt: Date.now(), gen: w.gen, expectsOffer: stage.action === 'restart_ice' || stage.action === 'rebuild', applied: false };
    w.startedThisPc = false; // 允许 ICE Restart 复用同一 PC 后由画面恢复再次标记观看成功
    w.error = stage.label; w.phase = 'reconnecting'; w.awaitingOffer = w.recovery.current.expectsOffer;
    clearTimeout(w.recoveryTimer); w.recoveryTimer = null; clearTimeout(w.diagTimer); w.diagTimer = null;
    clearTimeout(w.disconnectTimer); clearTimeout(w.noFrameTimer); clearTimeout(w.retryTimer);
    clearTimeout(w.connectTimer); clearTimeout(w.offerTimer);
    logDiagEvent('recovery_stage', `stage=${stage.key} action=${stage.action} profile=${stage.profile} gen=${w.gen} cause=${cause} reason=${reason}`);
    renderPlayer();
    toast(`${reason}：${stage.label}`, 'warn', 3200);

    const attempt = w.recovery.current;
    function waitForRecoveryOffer(reason) {
      w.recoveryTimer = setTimeout(() => {
        if (state.watch !== w || w.recovery.current !== attempt) return;
        w.recovery.current = null;
        onRecoveryTimeout(w, attempt.cause || 'ice', reason);
      }, SIGNAL_ROUND_TRIP_MS);
    }
    if (stage.action === 'restart_ice') {
      // 阶段1：同一 PeerConnection 发起真 ICE Restart（由共享者重新 offer + iceRestart），保留轨道/解码对象
      const ok = ts3SignalSendJson(w.target.sch, w.reqId, w.peerId, 'r', w.gen, { action: 'restart_ice', stageKey: stage.key, profile: 'keep', gen: w.gen, cause, reason });
      if (!ok) logDiagEvent('recovery_send_failed', stage.key);
      waitForRecoveryOffer('等待 ICE Restart 应答超时');
      return;
    }
    if (stage.action === 'rebuild') {
      // 阶段2/备用：先清理旧 PC/候选/定时器/凭据，再用新 STUN 组合重建
      destroyWatchPc(w);
      (async () => {
        try {
          const stale = !state.net.lastDetectAt || (Date.now() - state.net.lastDetectAt) > 60000;
          await prepareNetwork({ force: stale, scope: 'all' });
        } catch (e) { logDiagEvent('stun_prepare_failed', String(e.message || e)); }
        if (state.watch !== w || w.recovery.current !== attempt) return;
        w.pendingProfile = stage.profile; w.stunProfile = stage.profile;
        const ok = ts3SignalSendJson(w.target.sch, w.reqId, w.peerId, 'r', w.gen, { action: 'rebuild', stageKey: stage.key, profile: stage.profile, gen: w.gen, cause, reason, refresh: 1 });
        if (!ok) logDiagEvent('recovery_send_failed', stage.key);
        waitForRecoveryOffer('等待共享方重建连接应答超时');
        renderPlayer();
      })();
      return;
    }
    if (stage.action === 'diagnose') {
      // 阶段3：请求共享者候选摘要，结合本机候选做完整性检查；不再盲目重建
      w.recoveryTimer = setTimeout(() => {
        if (state.watch === w && w.recovery.current && w.recovery.current.key === 'diagnose') {
          finishWatchFailure(w, '诊断请求超时', w.recovery.lastCause || 'ice');
        }
      }, 4000);
      ts3SignalSendJson(w.target.sch, w.reqId, w.peerId, 'r', w.gen, { action: 'diagnose', stageKey: 'diagnose', profile: 'none', gen: w.gen, cause, reason });
      return;
    }
    if (stage.action === 'signal_resync') { beginSignalResync(w, reason); }
  }

  function onWatchLost(reason, cause = 'ice') {
    const w = state.watch;
    if (!w.target) return;
    if (!['connecting', 'watching', 'reconnecting'].includes(w.phase)) return;
    if (w.phase === 'error' || w.phase === 'idle') return;
    if (!w.trickle) { legacyWatchLost(w, reason); return; }
    logDiagEvent('watch_lost', `${reason} cause=${cause} phase=${w.phase} gen=${w.gen} pc=${w.pc ? (w.pc.connectionState || '-') : '-'}`);
    if (w.recovery.current) {
      if (!w.recovery.current.applied) {
        // 还在等待共享者新 OFFER：不因旧连接事件提前跳到下一阶段，由阶段计时器控制
        logDiagEvent('stage_event_wait', reason);
        return;
      }
      const c = cause !== 'ice' ? cause : (w.recovery.current.cause || cause);
      clearTimeout(w.recoveryTimer); w.recoveryTimer = null;
      clearTimeout(w.diagTimer); w.diagTimer = null;
      w.recovery.current = null;
      beginWatchRecovery(w, c, reason);
      return;
    }
    beginWatchRecovery(w, cause, reason);
  }

  async function handleRemoteOffer(sdp, from, gen, opts = {}) {
    const w = state.watch;
    if (!sdp || state.watch !== w || !w.target) return;
    if (!w.trickle || !/^m=application /m.test(sdp)) {
      stopWatching({ notifyPlugin:true, message:'共享端不支持观看审批，请双方升级到 V1.2.5' });
      return;
    }
    const trickle = !!w.trickle;
    if (gen && w.gen && gen < w.gen) return;
    if (gen) w.gen = gen;
    const reuse = !!(opts.reuse && w.pc && w.pc.signalingState === 'stable' && w.pc.connectionState !== 'closed');
    if (!reuse) destroyWatchPc(w);
    if (from) w.hostPeerId = from;
    let pc = w.pc;
    if (!pc) {
      try {
        const profile = w.pendingProfile || 'primary';
        const urls = selectStunUrls(profile);
        w.stunUrls = urls; w.stunProfile = profile;
        pc = new RTCPeerConnection(makePcConfigForUrls(urls));
      } catch (e) {
        logDiagEvent('viewer_pc_create_failed', String(e.message || e));
        onWatchLost('创建视频连接失败', 'ice');
        return;
      }
      w.pc = pc;
      w.remoteStream = new MediaStream();
      attachViewerPcHandlers(w, pc);
    }
    if (trickle) {
      if (!reuse || !w.remoteIce || w.remoteIce.gen !== w.gen) w.remoteIce = newRemoteIce(w.gen);
      if (w.preIce && w.preIce[w.gen]) {
        const pre = w.preIce[w.gen];
        delete w.preIce[w.gen];
        if (pre.length) await addRemoteCandidates(w, pc, w.gen, pre);
      }
      if (w.localCtrl) w.localCtrl.stop();
      w.localCtrl = createLocalIceController({
        role: 'viewer', gen: w.gen,
        send: (k, text, g) => ts3SignalSendText(w.target.sch, w.reqId, w.peerId, k, g, text)
      });
      if (w.recovery.current && w.recovery.current.action !== 'diagnose') w.recovery.current.applied = true;
    } else {
      w.remoteIce = ensureRemoteIce(w, w.gen);
      w.remoteIce.summary = NC.summarizeSdpCandidates(sdp);
      w.remoteIce.complete = true;
    }
    updateTicker();
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp });
      if (state.watch !== w || w.pc !== pc) return;
      await flushRemoteCandidates(w, pc);
      for (const transceiver of pc.getTransceivers()) {
        transceiver.direction = 'recvonly';
      }
      const answer = await pc.createAnswer();
      if (state.watch !== w || w.pc !== pc) return;
      await pc.setLocalDescription(answer);
      if (state.watch !== w || w.pc !== pc) return;
      w.offerGen = w.gen;
      if (trickle) {
        ts3SignalSendText(w.target.sch, w.reqId, w.peerId, 'a', w.gen, pc.localDescription.sdp);
        w.localCtrl.arm();
        clearTimeout(w.recoveryTimer); w.recoveryTimer = null;
        if (pc.connectionState === 'connected') {
          scheduleWatchPlaybackCheck(w, pc);
          startNoFrameTimer(w, pc);
        }
        clearTimeout(w.connectTimer);
        w.connectTimer = setTimeout(() => {
          if (state.watch === w && w.pc === pc && pc.connectionState !== 'connected' && ['connecting', 'watching', 'reconnecting'].includes(w.phase)) {
            onWatchLost('ICE 连接超时', 'ice');
          }
        }, Math.max(ICE_SIGNAL_GRACE_MS, watchTimeoutMs()));
      } else {
        const fullSdp = await gatherAndReadLocalSdp(pc, ICE_GATHER_TIMEOUT_MS);
        if (state.watch !== w || w.pc !== pc || w.phase === 'idle') return;
        if (!fullSdp || !/candidate:/.test(fullSdp)) {
          logDiagEvent('viewer_no_candidates', '旧版兼容模式未收集到 ICE 候选');
          onWatchLost('本地 ICE 候选收集失败', 'ice');
          return;
        }
        ts3SignalSendText(w.target.sch, w.reqId, w.peerId, 'a', w.gen, fullSdp);
      }
      logDiagEvent('viewer_offer_applied', `gen=${w.gen} trickle=${trickle} reuse=${reuse} nodes=${w.stunUrls.map((u) => NC.formatStunHost(u)).join(',')}`);
      renderPlayer();
    } catch (e) {
      logDiagEvent('viewer_offer_failed', String((e && e.message) || e));
      if (state.watch !== w || w.pc !== pc) return;
      if (w.recovery.current && w.recovery.current.applied) {
        clearTimeout(w.recoveryTimer); w.recoveryTimer = null;
        const c = w.recovery.current.cause || 'ice';
        w.recovery.current = null;
        beginWatchRecovery(w, c, '处理共享者 OFFER 失败');
      } else if (!w.recovery.current) {
        onWatchLost('处理共享者 OFFER 失败', 'ice');
      }
    }
  }

  function stopWatchMediaKeepWatch(w) {
    clearWatchTimers(w);
    destroyWatchPc(w);
    clearTimeout(w.retryTimer); w.retryTimer = null;
    w.hostPeerId = ''; w.preIce = {};
    w.awaitingOffer = false; w.signalRetries = 0;
    w.recovery.current = null; w.recovery.history = []; w.recovery.lastCause = ''; w.recovery.lastReason = '';
    w.decodeError = '';
    w.finalDiag = null;
    /* 重置代次：重新请求/重试时开启新的协商代次，旧分片按代次被插件丢弃 */
    w.gen = (w.gen || 1) + 1;
  }

  function stopWatchMedia() {
    const w = state.watch;
    clearTimeout(w.reqTimer); w.reqTimer = null;
    clearTimeout(w.retryTimer); w.retryTimer = null;
    stopWatchMediaKeepWatch(w);
  }

  function stopWatching(opts = {}) {
    const w = state.watch;
    if (!w.target && w.phase === 'idle') return;
    const tgt = w.target;
    const peer = w.peerId;
    if (opts.notifyPlugin !== false && tgt && tgt.sid && tgt.sch != null) {
      if (w.mode === 'ts3' && w.phase !== 'requesting') {
        toPlugin({ type: 'sig_ctrl', sch: tgt.sch, sid: tgt.sid, reqId: w.reqId, peer, ctrl: 'bye', gen: w.gen || 1 });
      }
      toPlugin({ type: 'watch_stop', sch: tgt.sch, sid: tgt.sid, peer });
    }
    w.stopping = true;
    stopWatchMedia();
    state.watch = defaultWatch();
    renderAll();
    if (opts.message) toast(opts.message, opts.kind || 'info');
  }

  function requestWatchAgain() {
    const w = state.watch;
    if (!w.target) return;
    const tgt = w.target;
    // 通知旧会话结束（换新 peerId/reqId 后旧会话的 bye 不会被误认作当前连接）
    if (w.mode === 'ts3' && w.peerId && w.phase !== 'requesting') {
      try {
        toPlugin({ type: 'sig_ctrl', sch: tgt.sch, sid: tgt.sid, reqId: w.reqId, peer: w.peerId, ctrl: 'bye', gen: w.gen || 1 });
        toPlugin({ type: 'watch_stop', sch: tgt.sch, sid: tgt.sid, peer: w.peerId });
      } catch (e) { /* ignore */ }
    }
    stopWatchMedia();
    const nw = defaultWatch();
    nw.target = tgt;
    nw.phase = 'requesting';
    nw.reqId = randomHex(8);
    nw.peerId = randomHex(16);
    nw.signalRetries = 0;
    state.watch = nw;
    showView('player');
    sendWatchRequest();
    renderPlayer();
  }

  // 共享者处理观看请求
  function viewerCapacityAllows(cur, msg) {
    if (cur.viewers.size < maxViewers()) return true;
    const uid = msg.fromUid || '';
    if (!uid) return false;
    // 同一已授权客户端的重连替换自己旧的失效连接，不额外占用名额
    const others = Array.from(cur.viewers.values()).filter((e) => e.uid !== uid);
    return others.length < maxViewers();
  }
  function onIncomingWatch(msg) {
    const cur = state.share;
    if (!cur.sid || cur.sid !== msg.sid || cur.phase === 'idle') return;
    const uid = msg.fromUid || '';
    if (cur.removed.has(msg.peer) || (uid && cur.removedUids.has(uid))) { rejectWatch(msg, 'removed'); return; }
    if (!(Number(msg.proto) >= 3)) return rejectWatch(msg, 'need_upgrade');
    if (!sameMember(cur, uid, msg.fromClientId)) return rejectWatch(msg, 'not_in_channel');
    const prior = cur.admitted.get(msg.peer);
    if (prior && (prior.uid !== uid || prior.clientId !== msg.fromClientId || prior.reqId !== msg.reqId))
      return rejectWatch(msg, 'rejected');
    openProbe(msg);
  }
  function onIncomingCancel(msg) {
    const cur = state.share;
    if (!cur.sid || cur.sid !== msg.sid) return;
    state.incoming = state.incoming.filter((r) => r.peer !== msg.peer);
    showIncomingModal();
    cur.admitted.delete(msg.peer);
    if (cur.viewers.has(msg.peer)) closeViewerPeer(msg.peer, false);
  }
  function openProbe(msg) {
    const cur = state.share;

    if (cur.phase === 'idle' || cur.sid !== msg.sid || cur.sch !== msg.sch) { rejectWatch(msg, 'not_sharing'); return; }
    const uid = msg.fromUid || '';
    if (cur.removed.has(msg.peer) || (uid && cur.removedUids.has(uid))) { rejectWatch(msg, 'removed'); return; }
    // 同一客户端 UID 的旧失效连接：关闭并释放，随后由新的连接替换
    if (uid) {
      for (const [pid, e] of Array.from(cur.viewers.entries())) {
        if (e.uid === uid && pid !== msg.peer) closeViewerPeer(pid, true);
      }
    }
    if (!viewerCapacityAllows(cur, msg)) { rejectWatch(msg, 'max_viewers'); return; }
    const gen = (cur.gen = (cur.gen || 0) + 1);

    cur.admitted.set(msg.peer, {
      name: msg.fromName || '', uid, clientId: msg.fromClientId || 0,
      gen, reqId: msg.reqId || '', peerProto: Number(msg.proto) || 1
    });
    // V1.2.5 仅使用 TS3 插件消息信令
    toPlugin({ type: 'watch_decision', sch: msg.sch, reqId: msg.reqId, sid: msg.sid, peer: msg.peer, accept: true, mode: 'ts3', gen });
    showIncomingModal();
    renderShareControl();
  }
  function rejectWatch(msg, reason) {
    toPlugin({ type: 'watch_decision', sch: msg.sch, reqId: msg.reqId, sid: msg.sid, peer: msg.peer, accept: false, reason: reason || 'rejected' });

    showIncomingModal();
  }
  function showIncomingModal() {
    const modal = $('#modal-incoming');
    const req = state.incoming[0];
    if (!req) { modal.classList.add('hidden'); syncRelayActivity(); return; }
    $('#incoming-text').textContent = `${req.fromName || req.fromUid || '未知用户'} 请求观看你的屏幕共享（剩余 ${state.incoming.length} 个请求）。`;
    modal.classList.remove('hidden');
    syncRelayActivity();
  }

  // ============================================================
  // 全屏
  // ============================================================
  function togglePlayerFullscreen() {
    if (state.fullscreen) exitPlayerFullscreen(); else enterPlayerFullscreen();
  }
  function enterPlayerFullscreen() {
    if (state.watch.phase !== 'watching') { toast('收到画面后可最大化观看', 'info'); return; }
    state.fullscreen = true;
    const vp = $('#view-player');
    vp.classList.add('player-fullscreen');
    document.body.classList.add('player-fullscreen-active');
    post({type:'window',action:'maximize_player'});
    renderPlayer();
  }
  function exitPlayerFullscreen() {
    state.fullscreen = false;
    const vp = $('#view-player');
    vp.classList.remove('player-fullscreen');
    post({type:'window',action:'restore_player'});
    renderPlayer();
  }
  function toggleTopMost() {
    const next = !state.appInfo.topMost;
    post({ type: 'window', action: 'topmost', value: next });
    state.appInfo.topMost = next;
    renderPlayer();
    toast(next ? '观看窗口已置顶' : '已取消窗口置顶', 'info');
  }

  // ============================================================
  // 统计
  // ============================================================
  function statItem(k, v, sub) {
    return `<div class="stat"><div class="stat-k">${esc(k)}</div><div class="stat-v" data-stat="${esc(k)}">${esc(v)}</div>${sub ? `<div class="stat-sub">${esc(sub)}</div>` : ''}</div>`;
  }

  function unavailableOr(v) { return v == null || v === '' ? t('不可用') : v; }

  function renderPlayerStats() {
    const w = state.watch;
    const s = w.stats || {};
    const st = w.phase;
    const connName = st === 'watching' ? '已连接' : (st === 'connecting' ? '正在连接' : (st === 'reconnecting' ? '正在重连' : (st === 'requesting' ? '正在请求观看' : (st === 'error' ? '连接失败' : '空闲'))));
    const items = [
      ['共享者昵称', unavailableOr(w.target ? w.target.clientName : null)],
      ['当前频道', unavailableOr(w.target ? s.channelName : null)],
      ['信令方式', w.target ? (w.mode === 'ts3' ? (w.trickle ? 'TS3 插件消息（Trickle ICE）' : 'TS3 插件消息（旧版整 SDP 兼容）') : t('不可用')) : t('不可用')],
      ['实际视频分辨率', unavailableOr(s.resolution)],
      ['实际接收帧率', s.fps != null ? `${s.fps} FPS` : t('不可用'), '来自 inbound-rtp'] ,
      ['实际接收码率', s.kbps != null ? `${Math.round(s.kbps)} Kbps` : t('不可用')],
      ['网络往返延迟 RTT', s.rttMs != null ? `${Math.round(s.rttMs)} ms` : t('不可用'), 'ICE 候选对 RTT，不等同画面延迟'],
      ['丢包率', s.lossPct != null ? `${s.lossPct.toFixed(2)} %` : t('不可用')],
      ['当前连接方式', unavailableOr(s.connType)],
      ['当前视频编码格式', unavailableOr(s.codec)],
      ['连接状态', connName, s.pcState ? `PC: ${s.pcState}` : '']
    ];
    const html = items.map((it) => statItem(it[0], it[1], it[2])).join('');
    const a = $('#player-stats');
    if (a) a.innerHTML = html;
    const d = $('#diag-stats');
    if (d) d.innerHTML = html + (state.share.phase !== 'idle' ? shareStatsHtml() : '');
  }

  function shareStatsHtml() {
    const sh = state.share;
    const s = sh.stats || {};
    const p = sh.preset || getPreset();
    const items = [
      ['实际发送分辨率', s.actualWidth ? `${s.actualWidth}×${s.actualHeight}` : t('不可用')],
      ['实际发送帧率', s.actualFps != null ? `${s.actualFps} FPS` : t('不可用')],
      ['实际发送码率', s.kbps != null ? `${Math.round(s.kbps)} Kbps` : t('不可用'), s.limitation ? `限流原因: ${s.limitation}` : ''],
      ['目标参数（参考）', `${p.width}×${p.height} @ ${p.fps} FPS / ${p.maxKbps} Kbps`, '目标值不等于实际运行值'],
      ['当前观看人数', `${approvedCount(sh)} / ${maxViewers()}`]
    ];
    return items.map((it) => statItem(it[0], it[1], it[2])).join('');
  }

  // 每 1 秒采样真实 WebRTC 统计
  async function sampleStats() {
    // 观看端统计
    const w = state.watch;
    if (state.view !== 'share' && w.pc && ['watching', 'connecting', 'reconnecting'].includes(w.phase)) {
      try {
        const report = await w.pc.getStats();
        if (state.watch !== w) return;
        let inbound = null, pair = null, localCand = null, remoteCand = null, codec = null;
        const byId = new Map();
        report.forEach((r) => byId.set(r.id, r));
        report.forEach((r) => {
          if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) inbound = r;
        });
        let transport = null;
        report.forEach((r) => { if (r.type === 'transport') transport = r; });
        const pairId = (transport && transport.selectedCandidatePairId)
          || Array.from(byId.values()).filter((r) => r.type === 'candidate-pair' && (r.nominated || r.selected) && r.state === 'succeeded').map((r) => r.id)[0];
        if (pairId) pair = byId.get(pairId);
        if (pair) {
          localCand = byId.get(pair.localCandidateId);
          remoteCand = byId.get(pair.remoteCandidateId);
        }
        if (inbound && inbound.codecId) codec = byId.get(inbound.codecId);
        const now = performance.now();
        const prev = w.prevStats;
        let kbps = null;
        if (inbound) {
          if (prev && inbound.bytesReceived != null && prev.bytes != null) {
            const dt = (now - prev.at) / 1000;
            if (dt > 0.2) kbps = Math.max(0, ((inbound.bytesReceived - prev.bytes) * 8) / 1000 / dt);
          }
        }
        let lossPct = null;
        if (inbound && inbound.packetsLost != null && inbound.packetsReceived != null) {
          const lost = Math.max(0, inbound.packetsLost);
          if (prev && prev.lost != null && prev.recv != null) {
            const dl = Math.max(0, inbound.packetsLost - prev.lost);
            const dr = Math.max(0, inbound.packetsReceived - prev.recv);
            lossPct = (dl + dr) > 0 ? (dl / (dl + dr)) * 100 : 0;
          } else {
            lossPct = (lost + inbound.packetsReceived) > 0 ? (lost / (lost + inbound.packetsReceived)) * 100 : 0;
          }
        }
        const rtt = pair && pair.currentRoundTripTime != null ? pair.currentRoundTripTime * 1000 : null;
        let connType = null;
        if (pair) {
          const ct = remoteCand ? remoteCand.candidateType : null;
          if (ct === 'relay' || ct === 'host' || ct === 'srflx' || ct === 'prflx') {
            const label = { host: '直连（局域网/主机候选）', srflx: 'P2P 直连（STUN 反射）', prflx: 'P2P 直连（对端反射）', relay: 'TURN 中继' }[ct];
            connType = label;
            if (ct === 'relay' && remoteCand.relayProtocol) connType += ` / ${remoteCand.relayProtocol}`;
          }
        }
        const res = inbound && inbound.frameWidth && inbound.frameHeight ? `${inbound.frameWidth}×${inbound.frameHeight}` : null;
        const chan = activeConn();
        if (inbound) {
          w.lastInbound = {
            framesDecoded: inbound.framesDecoded || 0, framesReceived: inbound.framesReceived || 0,
            packetsReceived: inbound.packetsReceived || 0, framesDropped: inbound.framesDropped || 0
          };
          let recvFps = inbound.framesPerSecond != null ? inbound.framesPerSecond : null;
          if (recvFps == null && prev && prev.framesDecoded != null && inbound.framesDecoded != null) {
            const dt2 = (now - prev.at) / 1000;
            if (dt2 > 0.2) recvFps = Math.max(0, (inbound.framesDecoded - prev.framesDecoded) / dt2);
          }
          if (inbound.framesReceived > 0 && (inbound.framesDecoded || 0) === 0 && inbound.packetsReceived > 0) {
            w.decodeError = '收到视频数据但解码帧数为 0';
          }
          w.stats = Object.assign({}, w.stats, { recvFps, framesDecoded: inbound.framesDecoded || 0, framesReceived: inbound.framesReceived || 0, framesDropped: inbound.framesDropped || 0 });
          w.stats.fps = recvFps != null ? recvFps : w.stats.fps;
        }
        const candInfo = (c) => c ? { type: c.candidateType || '', protocol: c.protocol || '', network: c.networkType || '', family: /:/.test(c.address || '') ? 'IPv6' : (/\.local$/i.test(c.address || '') ? 'mDNS' : 'IPv4') } : null;
        const li = candInfo(localCand), ri = candInfo(remoteCand);
        w.connectionPath = connType || '';
        w.stats = Object.assign({}, w.stats, {
          resolution: res,
          fps: inbound && inbound.framesPerSecond != null ? inbound.framesPerSecond : (w.stats.fps != null ? w.stats.fps : null),
          kbps,
          rttMs: rtt,
          lossPct,
          connType,
          codec: codec && codec.mimeType ? codec.mimeType : null,
          channelName: chan ? chan.channelName : null,
          pcState: w.pc.connectionState,
          iceState: w.pc.iceConnectionState || '',
          pathLocal: li ? `${li.type}/${li.protocol}/${li.family}` : null,
          pathRemote: ri ? `${ri.type}/${ri.protocol}/${ri.family}` : null,
          pathNetwork: li ? li.network : ''
        });
        w.prevStats = inbound ? { at: now, bytes: inbound.bytesReceived, lost: inbound.packetsLost, recv: inbound.packetsReceived, framesDecoded: inbound.framesDecoded || 0 } : null;
      } catch (e) { /* 忽略瞬时统计错误 */ }
    }
    // 共享端统计
    const sh = state.share;
    if (state.view !== 'player' && sh.phase !== 'idle' && sh.videoTrack) {
      try {
        let width = null, height = null, kbps = null, fps = null, limitation = '';
        let firstPc = null;
        for (const entry of sh.viewers.values()) { if (entry.pc && entry.pc.connectionState !== 'closed') { firstPc = entry.pc; break; } }
        if (firstPc) {
          const report = await firstPc.getStats();
          if (state.share !== sh) return;
          report.forEach((r) => {
            if (r.type === 'outbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) {
              if (r.frameWidth && r.frameHeight) { width = r.frameWidth; height = r.frameHeight; }
              if (r.framesPerSecond != null) fps = Math.round(r.framesPerSecond);
              if (r.qualityLimitationReason) limitation = r.qualityLimitationReason;
              if (r.bytesSent != null) {
                const now = performance.now();
                if (sh._prevOut && sh._prevOut.pc === firstPc && sh._prevOut.bytes != null) {
                  const dt = (now - sh._prevOut.at) / 1000;
                  if (dt > 0.2) kbps = Math.max(0, ((r.bytesSent - sh._prevOut.bytes) * 8) / 1000 / dt);
                }
                sh._prevOut = { pc: firstPc, at: now, bytes: r.bytesSent };
              }
            }
          });
        }
        sh.stats = {
          actualWidth: width, actualHeight: height,
          actualFps: fps, kbps, limitation,
          viewers: approvedCount(sh)
        };
      } catch (e) { /* ignore */ }
    }
    renderStatsUi();
  }

  function renderStatsUi() {
    const w = state.watch;
    if (state.view === 'player' && ['watching','connecting','reconnecting'].includes(w.phase)) {
      const sub = $('#player-sub');
      if (sub) {
        const dur = w.connectedAt ? ` · 已观看 ${fmtDuration((Date.now() - w.connectedAt) / 1000)}` : '';
        sub.textContent = `${w.target ? w.target.clientName : ''}${w.stats && w.stats.channelName ? ' · ' + w.stats.channelName : ''}${dur}`;
      }
      renderPlayerStats();
    } else if (state.view === 'share' || state.view === 'home') {
      updateShareStatsDom();
    }
    if (state.view === 'diag') { renderDiag(); }
  }

  function updateShareStatsDom() {
    const sh = state.share;
    const s = sh.stats || {};
    const p = sh.preset || getPreset();
    const setTxt = (id, v) => { const el = document.getElementById(id); if (el && el.textContent !== v) el.textContent = v; };
    setTxt('share-target-params', `${p.width}×${p.height} @ ${p.fps} FPS / ${p.maxKbps} Kbps（目标）`);
    setTxt('share-actual-res', s.actualWidth ? `${s.actualWidth}×${s.actualHeight}` : t('不可用'));
    setTxt('share-actual-fps', s.actualFps != null ? `${s.actualFps} FPS` : t('不可用'));
    setTxt('share-actual-kbps', s.kbps != null ? `${Math.round(s.kbps)} Kbps` : t('不可用'));
    setTxt('share-actual-limit', s.limitation ? `限流原因: ${s.limitation}` : '');
    setTxt('share-timer', fmtDuration(sh.startedAt ? (Date.now() - sh.startedAt) / 1000 : 0));
    setTxt('share-viewer-count', `${approvedCount(sh)} / ${maxViewers()}`);
    setTxt('share-viewer-count2', approvedCount(state.share) + ' / ' + maxViewers());
  }

  // ============================================================
  // 渲染：顶部/侧边栏/首页/成员列表/共享控制/观看
  // ============================================================
  function renderTop() {
    const conn = activeConn();
    const pipeOk = state.pipeConnected;
    $('#side-pipe-dot').className = 'dot ' + (pipeOk ? 'green' : 'red');
    $('#side-pipe-text').textContent = pipeOk ? t('插件通道：已连接') : t('插件通道：未连接');
    const ts3Ok = !!conn;
    $('#side-ts3-dot').className = 'dot ' + (ts3Ok ? 'green' : 'gray');
    $('#side-ts3-text').textContent = ts3Ok ? t('TS3：已连接') : t('TS3：未连接');
    $('#top-conn').textContent = conn
      ? `TS3：${conn.serverName || '服务器'} / ${conn.channelName || '频道'} · ${conn.selfName || ''}`
      : t('TS3：未连接（请先在 TeamSpeak 3 中连接服务器并加入频道）');
    const sharing = state.share.phase === 'active' || state.share.phase === 'paused';
    $('#share-badge').classList.toggle('hidden', !sharing);
    $('#share-badge').textContent = state.share.phase === 'paused' ? '● 共享已暂停' : '● 正在共享';
    $('#share-badge').className = 'badge ' + (state.share.phase === 'paused' ? 'badge-amber' : 'badge-blue') + (sharing ? '' : ' hidden');
    $('#btn-stop-share-top').classList.toggle('hidden', !sharing);
    const watching = ['watching', 'connecting', 'requesting', 'reconnecting'].includes(state.watch.phase);
    $('#watch-badge').classList.toggle('hidden', !watching);
  }

  function syncVersionLabels() {
    const v = state.appInfo && state.appInfo.version ? String(state.appInfo.version) : '';
    if (!v) return;
    const bv = document.getElementById('brand-ver');
    if (bv) bv.textContent = 'V' + v;
    const an = document.getElementById('about-name');
    if (an) an.textContent = 'TS3 ScreenShare V' + v;
  }

  function renderAll() {
    syncVersionLabels();
    renderTop();
    syncMonitor();
    updateTicker();
    if (state.view === 'home') renderHome();
    if (state.view === 'share') renderShareControl();
    if (state.view === 'members') renderMembers();
    if (state.view === 'player') renderPlayer();
    if (state.view === 'quality') renderQualityPresets();
    if (state.view === 'diag') renderDiag();
    if (state.view === 'about') renderAbout();
    renderRelayStatus();
    syncRelayActivity();
  }

  function shareRowHtml(share, opts = {}) {
    const w = state.watch;
    const isWatching = w.target && w.target.sid === share.sid && ['watching', 'connecting', 'requesting', 'reconnecting'].includes(w.phase);
    const isOwn = activeConn() && share.clientUid === activeConn().selfUid;
    const stateLabel = share.state === 'paused' ? '已暂停' : '共享中';
    const watchBtn = isOwn
      ? `<button class="btn btn-ghost btn-sm" data-action="go-share">共享控制</button>`
      : (isWatching
        ? `<button class="btn btn-danger btn-sm" data-action="stop-watch">停止观看</button>`
        : `<button class="btn btn-primary btn-sm" data-action="watch" data-sid="${esc(share.sid)}" data-uid="${esc(share.clientUid)}" data-clientid="${esc(share.clientId)}" data-name="${esc(share.clientName)}" data-sch="${esc(share.sch)}" data-channelid="${esc(share.channelId)}" data-title="${esc(share.title || '')}">测试连接</button>`);
    return `<div class="list-row">
      <div class="avatar">${esc((share.clientName || '?').slice(0, 1).toUpperCase())}</div>
      <div class="grow"><div class="name">${esc(share.clientName || '未知')} ${isOwn ? '<span class="badge badge-blue">我</span>' : ''} <span class="badge ${share.state === 'paused' ? 'badge-amber' : 'badge-green'}">${t(stateLabel)}</span></div>
      <div class="desc">${esc(share.title || '屏幕共享')} · ${t('观看者')} ${esc(share.viewers || 0)}/${maxViewers()} · ${esc(share.sid.slice(0, 8))}…</div></div>
      <div class="list-actions">${watchBtn}</div></div>`;
  }

  function connShares() {
    const conn = activeConn();
    if (!conn) return [];
    return (state.ts3.shares || []).filter((s) => s.sch === conn.sch && s.channelId === conn.channelId && (s.state === 'active' || s.state === 'paused'));
  }

  function renderHome() {
    const conn = activeConn();
    const ts3El = $('#home-ts3');
    if (ts3El) {
      if (!conn) {
        ts3El.innerHTML = `<div class="kv-k">状态</div><div class="kv-v">${esc(t('未连接到 TS3 服务器。请先在 TeamSpeak 3 中连接服务器并加入频道。'))}</div>
          <div class="kv-k">插件通道</div><div class="kv-v">${state.pipeConnected ? t('已连接') : t('未连接')}</div>`;
      } else {
        ts3El.innerHTML = `
          <div class="kv-k">${esc(t('服务器'))}</div><div class="kv-v">${esc(conn.serverName || '—')}</div>
          <div class="kv-k">${esc(t('当前频道'))}</div><div class="kv-v">${esc(conn.channelName || '—')}</div>
          <div class="kv-k">${esc(t('我的昵称'))}</div><div class="kv-v">${esc(conn.selfName || '—')}</div>
          <div class="kv-k">${esc(t('频道成员'))}</div><div class="kv-v">${esc(conn.members ? conn.members.length : 0)} ${esc(t('人'))}</div>
          <div class="kv-k">${esc(t('插件通道'))}</div><div class="kv-v">${state.pipeConnected ? esc(t('已连接')) : esc(t('未连接'))}</div>`;
      }
    }
    const ov = $('#home-overview');
    if (ov) {
      const parts = [];
      if (state.share.phase !== 'idle') {
        parts.push(`<div class="share-banner ${state.share.phase === 'paused' ? 'paused' : ''}">
          <div><div class="share-banner-title">${state.share.phase === 'paused' ? t('共享已暂停') : t('正在共享')} · ${esc(state.share.title || '')}</div>
          <div class="muted small">${esc(t('观看者'))} ${approvedCount(state.share)}/${maxViewers()} · ${esc(t('目标参数'))} ${esc((state.share.preset || getPreset()).width)}×${esc((state.share.preset || getPreset()).height)} @ ${esc((state.share.preset || getPreset()).fps)} FPS</div></div>
          <div class="share-actions"><button class="btn btn-ghost btn-sm" data-action="go-share">${t('共享控制')}</button><button class="btn btn-danger btn-sm" data-action="stop-share">${t('停止共享')}</button></div></div>`);
      }
      if (state.watch.target) {
        const w = state.watch;
        const st = w.phase === 'watching' ? t('正在观看') : (w.phase === 'error' ? t('连接失败') : t('连接中'));
        parts.push(`<div class="list-row"><div class="avatar">${esc((w.target.clientName || '?').slice(0, 1).toUpperCase())}</div>
          <div class="grow"><div class="name">${esc(w.target.clientName || '共享者')} <span class="badge ${w.phase === 'watching' ? 'badge-green' : (w.phase === 'error' ? 'badge-red' : 'badge-amber')}">${esc(st)}</span></div>
          <div class="desc">${w.phase === 'error' ? esc(w.error || '') : esc(t('观看窗口'))}</div></div>
          <div class="list-actions"><button class="btn btn-ghost btn-sm" data-action="go-player">${t('打开观看窗口')}</button><button class="btn btn-danger btn-sm" data-action="stop-watch">${t('停止观看')}</button></div></div>`);
      }
      ov.innerHTML = parts.length ? `<div class="list">${parts.join('')}</div>` : `<div class="empty-tip">${esc(t('当前没有进行中的共享或观看。'))}</div>`;
    }
    const shares = connShares();
    const hs = $('#home-shares');
    if (hs) {
      hs.innerHTML = shares.length ? `<div class="list">${shares.map((s) => shareRowHtml(s)).join('')}</div>` : `<div class="empty-tip">${esc(t('当前频道暂时没有人共享屏幕。'))}</div>`;
    }
    const casts = conn?.members?.filter(m=>m.cast) || [];
    if (hs && casts.length) {
      if (!shares.length) hs.innerHTML='';
      hs.insertAdjacentHTML('afterbegin','<div class="list">'+casts.map(m=>
        '<div class="list-row"><div class="grow"><div class="name">'+esc(m.name)+castIcons(m,true)+'</div><div class="desc">服务器投屏 · 最多 4 人观看</div></div>'+castAction(conn,m)+'</div>').join('')+'</div>');
    }
    const hc = $('#home-share-count');
    if (hc) hc.textContent = shares.length+casts.length ? `${shares.length+casts.length} ${t('人正在共享')}` : '';
  }

  function renderMembers() {
    const conn = activeConn();
    const list = $('#members-list');
    const label = $('#members-channel-label');
    if (!list) return;
    if (label) label.textContent = conn ? `${conn.serverName || ''} / ${conn.channelName || ''} · ${conn.members ? conn.members.length : 0} ${t('人')}` : t('当前频道成员');
    if (!conn) {
      list.innerHTML = `<div class="empty-tip">${esc(t('尚未连接到 TS3 服务器。请先在 TeamSpeak 3 中连接并加入频道。'))}</div>`;
      return;
    }
    const shares = connShares();
    const byUid = new Map(shares.map((s) => [s.clientUid, s]));
    const members = conn.members || [];
    const rows = members.map((m) => {
      const share = byUid.get(m.uid);
      const isSelf = m.id === conn.selfId;
      const w = state.watch;
      const isWatching = w.target && share && w.target.sid === share.sid && ['watching', 'connecting', 'requesting', 'reconnecting'].includes(w.phase);
      let desc = isSelf ? t('这是我') : '';
      let action = '';
      if (m.cast) {
        desc='服务器投屏 · 最多 4 人观看';
        action=castAction(conn,m);
      } else if (share) {
        desc = `${share.state === 'paused' ? t('共享已暂停') : t('正在共享屏幕')} · ${share.title || ''} · ${t('观看者')} ${share.viewers || 0}/${maxViewers()}`;
        if (isSelf) action = `<button class="btn btn-ghost btn-sm" data-action="go-share">${t('共享控制')}</button>`;
        else if (isWatching) action = `<button class="btn btn-danger btn-sm" data-action="stop-watch">${t('停止观看')}</button>`;
        else action = `<button class="btn btn-primary btn-sm" data-action="watch" data-sid="${esc(share.sid)}" data-uid="${esc(share.clientUid)}" data-clientid="${esc(share.clientId)}" data-name="${esc(share.clientName)}" data-sch="${esc(share.sch)}" data-channelid="${esc(share.channelId)}" data-title="${esc(share.title || '')}">${t('测试连接')}</button>`;
      } else if (!isSelf) {
        action = `<span class="muted small">${esc(t('未共享'))}</span>`;
      }
      return `<div class="list-row">
        <div class="avatar">${esc((m.name || '?').slice(0, 1).toUpperCase())}</div>
        <div class="grow"><div class="name">${esc(m.name || '未知')}${castIcons(m,m.cast||share)} ${isSelf ? `<span class="badge badge-blue">${esc(t('我'))}</span>` : ''} ${share ? `<span class="badge ${share.state === 'paused' ? 'badge-amber' : 'badge-green'}">${share.state === 'paused' ? esc(t('已暂停')) : esc(t('共享中'))}</span>` : ''}</div>
        <div class="desc">${esc(desc)}</div></div>
        <div class="list-actions">${action}</div></div>`;
    });
    // 共享者可能不在当前成员列表中（极端时序），补充展示
    for (const share of shares) {
      if (!members.some((m) => m.uid === share.clientUid)) rows.push(shareRowHtml(share));
    }
    list.innerHTML = rows.length ? `<div class="list">${rows.join('')}</div>` : `<div class="empty-tip">${esc(t('当前频道没有成员。'))}</div>`;
  }

  function renderShareControl() {
    syncMonitor(); updateTicker();
    const root = $('#share-control-root');
    if (!root) return;
    const sh = state.share;
    if (sh.phase === 'idle') {
      const conn = activeConn();
      root.innerHTML = `<div class="card">
        <div class="card-title">${esc(t('当前未共享屏幕'))}</div>
        <p class="muted">${esc(t('开始共享前需要先选择共享源并确认预览；同频道成员可测试直连，双方可能获知对方 IP。只有你允许后才会发送画面。'))}</p>
        <button class="btn btn-primary" id="btn-share-start-main" ${conn ? '' : 'disabled'}>▶ ${esc(t('开始共享'))}</button>
        ${conn ? '' : `<p class="hint">${esc(t('请先连接到 TS3 服务器并加入频道。'))}</p>`}
      </div>${renderPendingIncomingHtml()}`;
      const b = $('#btn-share-start-main');
      if (b) b.onclick = () => openShareFlow(false);
      return;
    }
    const paused = sh.phase === 'paused';
    const p = sh.preset || getPreset();
    const viewers = Array.from(sh.viewers.values());
    const viewersHtml = viewers.length ? `<div class="list">${viewers.map((v) => `
      <div class="list-row">
        <div class="avatar">${esc((v.name || '?').slice(0, 1).toUpperCase())}</div>
        <div class="grow"><div class="name">${esc(v.name || t('观看者'))} <span class="badge ${v.state === 'connected' ? 'badge-green' : (v.state === 'failed' ? 'badge-red' : 'badge-amber')}">${esc(!v.approved ? '测试中 / 未授权' : v.state === 'connected' ? t('已连接') : (v.state === 'failed' ? t('连接失败') : t('连接中')))}</span></div>
        <div class="desc">${esc(v.peerId.slice(0, 12))}…</div></div>
        <div class="list-actions"><button class="btn btn-danger btn-sm" data-action="remove-viewer" data-peer="${esc(v.peerId)}">${esc(t('移除观看'))}</button></div>
      </div>`).join('')}</div>` : `<div class="empty-tip">${esc(t('当前还没有观看者。同频道成员可从“共享成员”或 TS3 右键菜单观看。'))}</div>`;

    root.innerHTML = `
      <div class="share-banner ${paused ? 'paused' : ''}">
        <div class="share-live-title"><span class="pulse-dot ${paused ? 'paused' : ''}"></span>
          <span>${paused ? esc(t('共享已暂停')) : esc(t('正在共享'))}</span>
          <span class="muted small" id="share-timer">${esc(fmtDuration(sh.startedAt ? (Date.now() - sh.startedAt) / 1000 : 0))}</span>
        </div>
        <div class="share-actions">
          <button class="btn ${paused ? 'btn-primary' : 'btn-ghost'} btn-sm" id="btn-share-pause">${paused ? esc(t('恢复共享')) : esc(t('暂停共享'))}</button>
          <button class="btn btn-ghost btn-sm" id="btn-share-switch">${esc(t('切换共享源'))}</button>
          <button class="btn btn-danger btn-sm" id="btn-share-stop">${esc(t('停止共享'))}</button>
        </div>
      </div>
      <div class="card">
        <div class="card-title">${esc(t('共享状态'))}</div>
        <div class="kv-list">
          <div class="kv-k">${esc(t('共享源'))}</div><div class="kv-v">${esc(sh.sourceLabel || sh.title || '—')}</div>
          <div class="kv-k">${esc(t('当前 TS3 频道'))}</div><div class="kv-v">${esc(activeConn() ? `${activeConn().serverName || ''} / ${activeConn().channelName || ''}` : '—')}</div>
          <div class="kv-k">${esc(t('信令方式'))}</div><div class="kv-v">${esc(t('TS3 插件消息；直连 P2P/公共 STUN 或用户配置的可信服务器转发（二者不自动回退）'))}</div>
          <div class="kv-k">${esc(t('共享状态提示'))}</div><div class="kv-v">${paused ? esc(t('已暂停：远端不会收到实时桌面内容')) : esc(t('共享中：仅向已允许的同频道成员发送画面'))}</div>
          <div class="kv-k">${esc(t('目标参数'))}</div><div class="kv-v" id="share-target-params">${esc(`${p.width}×${p.height} @ ${p.fps} FPS / ${p.maxKbps} Kbps`)}（${esc(t('目标'))}）</div>
        </div>
      </div>
      <div class="card">
        <div class="card-title">${esc(t('实际运行统计'))} <span class="muted small">${esc(t('来自编码器/WebRTC 实时统计，目标值不等于实际值'))}</span></div>
        <div class="stat-grid" id="share-stats-grid" data-built="1">
          ${statItem(t('实际发送分辨率'), t('不可用')).replace('data-stat="实际发送分辨率"', 'id="share-actual-res"')}
          ${statItem(t('实际发送帧率'), t('不可用')).replace('data-stat="实际发送帧率"', 'id="share-actual-fps"')}
          ${statItem(t('实际发送码率'), t('不可用')).replace('data-stat="实际发送码率"', 'id="share-actual-kbps"')}
          <div class="stat"><div class="stat-k">${esc(t('当前观看人数'))}</div><div class="stat-v" id="share-viewer-count">${approvedCount(sh)} / ${maxViewers()}</div><div class="stat-sub" id="share-actual-limit"></div></div>
        </div>
        <p class="hint">${esc(t('共享期间请保持本窗口或共享状态提示可见；可随时点击“停止共享”。'))}</p>
      </div>
      <div class="card">
        <div class="card-title">${esc(t('观看成员'))}<span class="muted small" id="share-viewer-count2">${approvedCount(sh)} / ${maxViewers()}</span></div>
        ${viewersHtml}
      </div>
      ${renderPendingIncomingHtml()}`;
    const bp = $('#btn-share-pause'); if (bp) bp.onclick = () => togglePause();
    const bs = $('#btn-share-switch'); if (bs) bs.onclick = () => openShareFlow(true);
    const bx = $('#btn-share-stop'); if (bx) bx.onclick = () => stopSharing('已停止共享');
    updateShareStatsDom();
  }

  function renderPendingIncomingHtml() {
    if (!state.incoming.length) return '';
    return `<div class="card"><div class="card-title">${esc(t('待处理的观看请求'))}</div>
      <div class="list">${state.incoming.map((r) => `<div class="list-row"><div class="avatar">${esc((r.fromName || '?').slice(0, 1).toUpperCase())}</div>
      <div class="grow"><div class="name">${esc(r.fromName || '未知用户')}</div><div class="desc">${esc(t('请求观看你的屏幕共享'))}</div></div>
      <div class="list-actions"><button class="btn btn-ghost btn-sm" data-action="reject-incoming" data-peer="${esc(r.peer)}" data-reqid="${esc(r.reqId)}">${esc(t('拒绝'))}</button>
      <button class="btn btn-primary btn-sm" data-action="accept-incoming" data-peer="${esc(r.peer)}" data-reqid="${esc(r.reqId)}">${esc(t('允许观看'))}</button></div></div>`).join('')}</div></div>`;
  }

  function renderPlayer() {
    updateTicker();
    const w = state.watch;
    const empty = $('#player-empty');
    const status = $('#player-status');
    const stage = $('#player-stage');
    const stopBtns = [$('#btn-player-stop'), $('#btn-player-stop2')];
    const active = !!w.target;
    const isWatching = w.phase === 'watching';
    const gateStatus = w.access === 'ready' ? '直连测试通过，申请后请等待共享者允许（限时 60 秒）'
      : w.access === 'pending' ? '已申请，正在等待共享者允许…'
      : w.access === 'approved' ? '共享者已允许，正在等待画面…' : '正在测试直连，尚未申请观看…';
    $('#btn-player-apply').classList.toggle('hidden', !active || w.phase !== 'connecting' || w.access !== 'ready');
    empty.classList.toggle('hidden', active);
    status.classList.toggle('hidden', !active || isWatching);
    stage.classList.toggle('hidden', !active || !isWatching);
    stopBtns.forEach((b) => { if (b) b.classList.toggle('hidden', !active); });
    const sub = $('#player-sub');
    if (!active) {
      sub.textContent = t('尚未观看任何共享');
    } else if (w.phase === 'watching') {
      const dur = w.connectedAt ? ` · ${t('已观看')} ${fmtDuration((Date.now() - w.connectedAt) / 1000)}` : '';
      sub.textContent = `${w.target.clientName || ''}${w.stats && w.stats.channelName ? ' · ' + w.stats.channelName : ''}${dur}`;
    } else {
      sub.textContent = `${w.target.clientName || ''} · ${w.phase === 'requesting' ? t('正在测试连接…') : (w.phase === 'connecting' ? t('正在连接共享者…') : (w.phase === 'reconnecting' ? t('正在重新连接…') : t('连接失败')))}`;
    }
    if (active && !isWatching) {
      const txt = $('#player-status-text');
      const errActions = $('#player-error-actions');
      if (w.phase === 'error') {
        txt.textContent = w.error || t('连接失败');
        errActions.classList.remove('hidden');
      } else {
        txt.textContent = w.phase === 'requesting' ? t('正在通过 TS3 联系共享者，测试能否直连…')
          : (w.phase === 'connecting' ? gateStatus
            : (w.phase === 'reconnecting' ? `${w.error || t('连接中断')}，${t('正在重新连接…')}（${w.retries}/3）` : t('正在连接…')));
        errActions.classList.add('hidden');
      }
    }
    const badge = $('#player-state-badge');
    if (badge) badge.textContent = w.phase === 'watching' ? t('● 观看中') : (w.phase === 'reconnecting' ? t('● 重连中') : t('● 连接中'));
    const overlay = $('#player-sharer-overlay');
    if (overlay) overlay.textContent = w.target ? `${w.target.clientName || ''}` : '';
    const topBtn = $('#btn-player-topmost');
    if (topBtn) topBtn.textContent = state.appInfo.topMost ? t('取消置顶') : t('窗口置顶');
    const muteBtn = $('#btn-player-mute');
    if (muteBtn) muteBtn.textContent = w.muted ? '🔇' : '🔊';
    const vol = $('#player-volume');
    if (vol && document.activeElement !== vol) vol.value = String(w.volume);
    const volLabel = $('#player-volume-label');
    if (volLabel) volLabel.textContent = `${Math.round(w.volume * 100)}%`;
    renderPlayerStats();
  }

  function renderQualityPresets() {
    const box = $('#quality-presets');
    if (!box) return;
    const sel = state.ui.qualityPreset || state.config.quality || 'standard';
    box.innerHTML = PRESET_ORDER.map((id) => {
      const p = id === 'custom' ? getPreset('custom') : PRESETS[id];
      const spec = id === 'custom'
        ? `${p.width}×${p.height} · ${p.fps} FPS · ${p.maxKbps} Kbps`
        : `${p.width}×${p.height} · ${p.fps} FPS · ${p.maxKbps} Kbps`;
      return `<div class="preset-card ${id === sel ? 'selected' : ''}" data-preset="${id}">
        <div class="preset-name">${esc(t(p.name))}</div>
        <div class="preset-spec">${esc(spec)}</div>
        ${id === sel ? `<span class="badge badge-blue preset-tag">${esc(t('已选择'))}</span>` : ''}
      </div>`;
    }).join('');
    $$('.preset-card', box).forEach((card) => {
      card.onclick = () => {
        state.ui.qualityPreset = card.dataset.preset;
        renderQualityPresets();
        const cc = $('#quality-custom-card');
        if (cc) cc.style.opacity = state.ui.qualityPreset === 'custom' ? '1' : '0.6';
      };
    });
  }

  // ============================================================
  // 设置表单
  // ============================================================
  function fillQualityForm() {
    state.ui.qualityPreset = state.config.quality || 'standard';
    renderQualityPresets();
    const cu = state.config.custom || {};
    $('#q-width').value = cu.width || 1280;
    $('#q-height').value = cu.height || 720;
    $('#q-fps').value = cu.fps || 30;
    $('#q-kbps').value = cu.maxKbps || 2500;
    const audioSupported = state.appInfo.audioSupported !== false;
    const audioCard = $('#quality-audio-card');
    if (audioCard) audioCard.classList.toggle('hidden', !audioSupported);
    if (!audioSupported) {
      $('#q-audio').checked = false;
      $('#q-audio').disabled = true;
    } else {
      $('#q-audio').checked = !!state.config.shareAudio;
    }
    $('#q-locale').value = state.config.locale || 'zh-CN';
    const cc = $('#quality-custom-card');
    if (cc) cc.style.opacity = state.ui.qualityPreset === 'custom' ? '1' : '0.65';
  }

  function readQualityForm() {
    const preset = state.ui.qualityPreset || 'standard';
    const custom = {
      width: clampNum($('#q-width').value, 1280, 320, 3840),
      height: clampNum($('#q-height').value, 720, 240, 2160),
      fps: clampNum($('#q-fps').value, 30, 1, 60),
      maxKbps: clampNum($('#q-kbps').value, 2500, 200, 20000)
    };
    if (preset === 'custom') {
      if (custom.width % 2) custom.width -= 1;
      if (custom.height % 2) custom.height -= 1;
    }
    const audioSupported = state.appInfo.audioSupported !== false;
    return { quality: preset, custom, shareAudio: audioSupported && $('#q-audio').checked };
  }

  function fillNetworkForm() {
    const c = state.config;
    const tEl = $('#n-timeout'); if (tEl) tEl.value = c.connectTimeoutSec || 12;
    const mEl = $('#n-maxviewers'); if (mEl) mEl.value = c.maxViewers || 3;
    const stun = $('#n-stun'); if (stun) stun.value = Array.isArray(c.stunServers) ? c.stunServers.join('\n') : (c.stunServers || '');
    renderNetworkStatus();
  }

  function renderNetworkStatus() {
    ensureStunPool();
    const pool = state.net.pool;
    const health = state.net.health;
    const healthy = pool.filter((p) => NC.stunHealthy(health[p.url])).length;
    const customCount = NC.normalizeCustomStun(state.config.stunServers).length;
    const autoCount = pool.length - customCount;
    const last = state.net.lastResult;
    const detecting = state.net.detecting;
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const summary = detecting
      ? '正在并行检测 STUN 节点…（限时、不使用 TURN）'
      : (last
        ? `最近检测：${new Date(last.at).toLocaleTimeString()} · 可用 ${healthy}/${pool.length} 个节点（自动 ${autoCount} + 自定义 ${customCount}）`
        : `自动公共 STUN ${autoCount} 个${customCount ? ' + 自定义 ' + customCount + ' 个' : ''} · 尚未检测（开始共享/观看时按需检测，空闲时不探测）`);
    set('net-stun-status', summary);
    set('net-detect-result', summary);
    const list = $('#net-stun-list');
    if (list) {
      if (!last || !last.nodes || !last.nodes.length) list.innerHTML = '';
      else list.innerHTML = last.nodes.map((n) => {
        const host = esc(NC.formatStunHost(n.url));
        const label = esc(n.custom ? '自定义' : NC.poolLabel(n.url));
        let st;
        if (n.ok) st = `可用 · 反射候选 ${n.srflx4 + n.srflx6}（IPv4 ${n.srflx4} / IPv6 ${n.srflx6}）· ${n.ms} ms`;
        else {
          const rec = health[n.url];
          const left = rec && rec.cooldownUntil > Date.now() ? Math.ceil((rec.cooldownUntil - Date.now()) / 1000) : 0;
          st = `不可用（${n.error || '无反射候选'}）${left > 0 ? ' · 临时跳过，' + left + ' 秒后自动重试' : ''}`;
        }
        return `<div class="kv-k">${label} · ${host}</div><div class="kv-v ${n.ok ? 'ok-text' : 'warn-text'}">${esc(st)}</div>`;
      }).join('');
    }
    const btnN = $('#btn-net-detect');
    if (btnN) { btnN.disabled = detecting; btnN.textContent = detecting ? '检测中…' : (last ? '重新检测网络' : '网络检测'); }
    const btnD = $('#btn-diag-detect');
    if (btnD) { btnD.disabled = detecting; btnD.textContent = detecting ? '检测中…' : (last ? '重新检测网络' : '网络检测'); }
  }

  async function runNetworkDetection() {
    if (state.net.detecting) return;
    toast('正在检测公共 STUN 节点（并行、限时，不使用 TURN）…', 'info', 2500);
    try {
      const r = await detectStunNodes('all');
      toast(`网络检测完成：可用 ${r ? r.healthy : 0}/${r ? r.total : 0} 个 STUN 节点`, r && r.healthy ? 'success' : 'warn', 4500);
    } catch (e) {
      toast('网络检测失败：' + ((e && e.message) || e), 'error');
    }
    renderNetworkStatus();
    if (state.view === 'diag') renderDiag();
  }

  function readNetworkForm() {
    const rawStun = String($('#n-stun') ? $('#n-stun').value : '');
    const lines = rawStun.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    if (lines.length > NC.MAX_CUSTOM_STUN) toast(`自定义 STUN 最多 ${NC.MAX_CUSTOM_STUN} 个，多余的已忽略`, 'warn');
    const valid = [];
    for (const s of lines) {
      const u = NC.normalizeStunUrl(s);
      if (!u) { toast('STUN 地址格式无效（需以 stun: 或 stuns: 开头，仅可包含字母、数字和 . - [ ] :）：' + s.slice(0, 40), 'warn'); return null; }
      if (valid.indexOf(u) < 0) valid.push(u);
      if (valid.length >= NC.MAX_CUSTOM_STUN) break;
    }
    return {
      connectTimeoutSec: clampNum($('#n-timeout').value, 12, 5, 60),
      maxViewers: clampNum($('#n-maxviewers').value, 3, 1, 4),
      stunServers: valid
    };
  }

  function resetNetworkDefaults() {
    // 只恢复网络相关默认：自动 STUN 池、无需填写地址；保留画质/语言/主题等个人设置
    state.net.health = NC.newHealth();
    state.net.lastDetectAt = 0;
    state.net.lastResult = null;
    saveConfig({ connectTimeoutSec: 12, maxViewers: 3, stunServers: [] });
    fillNetworkForm();
    renderNetworkStatus();
    if (state.view === 'diag') renderDiag();
    toast('已恢复默认网络设置：TS3 插件信令、自动 STUN 池、自动 IPv6/优化/重连', 'success');
  }

  // ============================================================
  // 诊断与关于
  // ============================================================
  function candidateSummaryText(s) {
    if (!s) return '无';
    return `total=${s.total} host=${s.host} host4=${s.host4} host6=${s.host6} mdns=${s.mdns} srflx=${s.srflx} srflx4=${s.srflx4} srflx6=${s.srflx6} prflx=${s.prflx} udp=${s.udp} tcp=${s.tcp}`;
  }

  /** 脱敏诊断报告：不写入完整公网/局域网 IP、SDP、候选地址、ICE/TURN 凭据、Token、SID/UID、
   * 服务器/频道名称、昵称与本机用户名。可安全发给共享者/维护者。 */
  function diagTextReport() {
    const conn = activeConn();
    ensureStunPool();
    const lines = [];
    const pool = state.net.pool; const health = state.net.health;
    lines.push('TS3 ScreenShare V' + (state.appInfo.version || '1.2.5') + ' 诊断报告（已脱敏）');
    lines.push('生成时间: ' + new Date().toISOString());
    const ai = state.appInfo;
    const runtimeVer = ai.runtimeVersion || ai.webView2Version || '未知';
    lines.push('平台: ' + (ai.platform || 'Windows x64') + ' / ' + (ai.runtimeName || 'WebView2') + ' ' + runtimeVer + (ai.dotnetVersion ? ' / .NET ' + ai.dotnetVersion : ''));
    lines.push('TS3 插件通道: ' + (state.pipeConnected ? '已连接' : '未连接'));
    lines.push('TS3 连接: ' + (conn ? `已连接（sch=${conn.sch}，频道成员 ${conn.members ? conn.members.length : 0} 人；服务器/频道名称与昵称不写入报告）` : '未连接'));
    lines.push('信令方式: TS3 插件消息（仅走 TS3；不使用 TURN 或自建信令服务器）');
    lines.push('媒体路线: 直连 P2P 使用公共 STUN、无 TURN；服务器转发为可选，仅在保存可信站点后显式使用，失败不自动回退');
    lines.push('Trickle ICE: ' + (state.watch.target
      ? (state.watch.trickle ? '已启用（新协议 proto=3，SDP 立即交换 + 候选增量批量）' : '仅旧版整 SDP 兼容（proto=2）')
      : (state.share.phase !== 'idle' ? (Array.from(state.share.viewers.values()).some((e) => e.trickle) ? '已启用（观看者 proto=3）' : '尚无新协议观看者（旧版兼容）') : '—')));
    lines.push('当前共享: ' + (state.share.phase !== 'idle' ? `phase=${state.share.phase} viewers=${approvedCount(state.share)} max=${maxViewers()}` : '无'));
    lines.push('当前观看: ' + (state.watch.target ? `phase=${state.watch.phase} proto=${state.watch.peerProto} trickle=${state.watch.trickle}` : '无'));
    const okNodes = pool.filter((p) => NC.stunHealthy(health[p.url]));
    lines.push(`STUN: 自动+自定义共 ${pool.length} 个，当前可用 ${okNodes.length} 个（检测缓存 ${state.net.lastDetectAt ? new Date(state.net.lastDetectAt).toLocaleString() : '尚未检测'}）；TURN：不使用`);
    lines.push('STUN 节点状态: ' + pool.map((p) => {
      const r = health[p.url];
      const st = !r ? '未检测' : (NC.stunHealthy(r) ? `可用(IPv4 ${r.srflx4}/IPv6 ${r.srflx6}, ${r.lastMs}ms)` : `不可用(临时跳过至 ${new Date(r.cooldownUntil).toLocaleTimeString()})`);
      return `${NC.formatStunHost(p.url)}=${st}`;
    }).join('; '));
    lines.push('IPv4/IPv6: 自动（同时收集 host/srflx IPv4 与 IPv6；保持 WebView2 默认 mDNS 隐私与 IP handling，不关闭安全机制）');
    lines.push('当前共享 STUN 组合: ' + ((state.share.phase !== 'idle' && approvedCount(state.share))
      ? Array.from(state.share.viewers.values()).map((e) => `${e.stunProfile}:[${(e.stunUrls || []).map((u) => NC.formatStunHost(u)).join('+')}]`).join(' | ') : '—'));
    lines.push('当前观看 STUN 组合: ' + (state.watch.target ? `${state.watch.stunProfile}:[${(state.watch.stunUrls || []).map((u) => NC.formatStunHost(u)).join('+')}]` : '—'));
    if (state.share.phase !== 'idle') {
      const sh = state.share; const s = sh.stats || {};
      lines.push(`共享状态: phase=${sh.phase} viewers=${approvedCount(sh)} 发送=${s.actualWidth || '?'}x${s.actualHeight || '?'} @ ${s.actualFps != null ? s.actualFps : '?'}fps ${s.kbps != null ? Math.round(s.kbps) : '?'}kbps limit=${s.limitation || '—'}`);
      for (const e of sh.viewers.values()) {
        const local = hostLocalSummary(e); const remote = e.remoteIce ? e.remoteIce.summary : null;
        lines.push(`观看者连接: state=${e.pc ? e.pc.connectionState : e.state} ice=${e.pc ? e.pc.iceConnectionState : '—'} gen=${e.gen} proto=${e.proto} trickle=${e.trickle} 对端收集完成=${!!e.remoteComplete} 本地候选[${candidateSummaryText(local)}] 对端候选[${remote ? candidateSummaryText(remote) : '未收到'}]`);
      }
    }
    if (state.watch.target) {
      const w = state.watch; const s = w.stats || {};
      const local = (w.localCtrl && w.localCtrl.counts && w.localCtrl.counts.total > 0) ? w.localCtrl.counts
        : (w.pc && w.pc.localDescription ? NC.summarizeSdpCandidates(w.pc.localDescription.sdp) : NC.emptySummary());
      const remote = w.remoteIce ? w.remoteIce.summary : (w.remoteDiag ? w.remoteDiag.counts : null);
      lines.push(`观看状态: phase=${w.phase} proto=${w.peerProto} trickle=${w.trickle} gen=${w.gen} pc=${w.pc ? w.pc.connectionState : '—'} ice=${w.pc ? w.pc.iceConnectionState : '—'} 已连接过=${!!w.connectedOnce} 视频帧解码=${w.lastInbound ? (w.lastInbound.framesDecoded || 0) : 0} 帧接收=${w.lastInbound ? (w.lastInbound.framesReceived || 0) : 0}`);
      lines.push(`观看候选: 本地[${candidateSummaryText(local)}] 对端[${remote ? candidateSummaryText(remote) : '未收到'}] 对端收集完成=${!!w.remoteComplete} 对端状态=${w.remoteState || '—'}`);
      lines.push(`观看媒体: ${s.resolution || '不可用'} @ ${s.fps != null ? Number(s.fps).toFixed(1) : '不可用'}fps ${s.kbps != null ? Math.round(s.kbps) : '不可用'}kbps RTT=${s.rttMs != null ? Math.round(s.rttMs) : '不可用'}ms 丢包=${s.lossPct != null ? Number(s.lossPct).toFixed(2) : '不可用'}% 路径=${s.connType || '不可用'} 本地=${s.pathLocal || '—'} 对端=${s.pathRemote || '—'} 协议=${s.pathProtocol || '—'} 网络=${s.pathNetwork || '—'} 编码=${s.codec || '不可用'}`);
      lines.push(`恢复历史: [${(w.recovery.history || []).join(' -> ') || '无'}] 当前=${w.recovery.current ? w.recovery.current.key : '无'} 已用代次=${w.recovery.episode || 0}`);
      if (w.finalDiag) lines.push(`最终诊断: ${w.finalDiag.code} / ${w.finalDiag.title} — ${w.finalDiag.detail}`);
    }
    if (state.diag.lastCause) lines.push(`最近诊断结论: ${state.diag.lastCause.code} / ${state.diag.lastCause.title}`);
    lines.push('脱敏说明: 本报告不包含完整 IP 地址、SDP、ICE 候选、ICE/TURN 凭据、Token、SID/UID、服务器/频道名称、昵称或本机用户名。');
    if (state.diag.events.length) {
      lines.push('--- 最近脱敏事件 ---');
      for (const e of state.diag.events.slice(-30)) lines.push(`[${e.t}] ${e.kind}: ${e.detail}`);
    }
    return lines.join('\n');
  }

  function renderAbout() {
    const info = $('#about-info');
    if (info) {
      const rows = [
        ['应用名称', 'TS3 ScreenShare'],
        ['应用版本', state.appInfo.version || '1.2.5'],
        ['插件版本 / API', (state.appInfo.pluginVersion || state.appInfo.version || '1.2.5') + ' / 26'],
        ['目标平台', state.appInfo.platform || 'Windows 10 / 11 x64'],
        ['界面语言', state.locale === 'en-US' ? 'English (预览)' : '简体中文'],
        [state.appInfo.runtimeName || 'WebView2 Runtime', state.appInfo.runtimeVersion || state.appInfo.webView2Version || '未知'],
        ...(state.appInfo.dotnetVersion ? [['.NET 运行时', state.appInfo.dotnetVersion]] : []),
        ['控制协议', 'TSS1 / 协议版本 3（TS3 插件消息信令 + Trickle ICE；兼容 proto=2 旧版）'],
        ['信令模式', 'TS3 插件消息（仅走 TS3；不访问 TURN / 独立信令服务）'],
        ['服务器转发设置', (relayUrl && !relayUiError) ? '已配置可信 HTTPS 站点（内容已脱敏；仅显式选择时使用）' : '未配置（服务器转发关闭）'],
        ['媒体传输', '直连：WebRTC P2P（DTLS-SRTP，免费公共 STUN，无 TURN）；服务器转发：仅使用用户配置的可信自建页面与 LiveKit SFU（可选）']
      ];
      info.innerHTML = rows.map((r) => `<div class="kv-k">${esc(r[0])}</div><div class="kv-v">${esc(r[1])}</div>`).join('');
    }
    const lic = $('#about-licenses');
    if (lic) {
      const isWindows = !state.appInfo.platform || /Windows/i.test(state.appInfo.platform);
      lic.innerHTML = (isWindows ? [
        'Microsoft Edge WebView2 Runtime / WebView2 SDK —— 系统运行时与微软许可（用于本地界面与 WebRTC）',
        '.NET 8 / Windows Forms —— MIT License',
        'TeamSpeak 3 Client Plugin SDK —— 由 TeamSpeak Systems GmbH 发布（仅编译期使用头文件，不修改其代码）',
        'MinGW-w64 / GCC —— 插件 DLL 编译工具链（GPL 例外条款，运行时仅依赖 Windows 系统 DLL）',
        '直连 P2P：仅使用公开免费 STUN 节点，不使用 TURN；P2P 可能暴露对端网络地址。软件不内建公共转发；服务器转发是可选功能，仅在用户保存可信 HTTPS 站点后显式使用，视频经由该自建站点，转发方可接触视频。',
        '本程序未使用任何付费商业音视频 SDK，未捆绑广告或遥测组件。'
      ] : [
        'Electron / Chromium —— MIT License / BSD 风格许可（用于 Linux 本地界面与 WebRTC）',
        'GCC —— 插件 .so 编译工具链',
        'TeamSpeak 3 Client Plugin SDK —— 由 TeamSpeak Systems GmbH 发布（仅编译期使用头文件，不修改其代码）',
        '直连 P2P：仅使用公开免费 STUN 节点，不使用 TURN；P2P 可能暴露对端网络地址。软件不内建公共转发；服务器转发是可选功能，仅在用户保存可信 HTTPS 站点后显式使用，视频经由该自建站点，转发方可接触视频。',
        'Linux 首版仅支持画面共享，暂不采集系统声音；TS3 原有语音聊天保持不变。',
        '本程序未使用任何付费商业音视频 SDK，未捆绑广告或遥测组件。'
      ]).map((s) => `<li>${esc(s)}</li>`).join('');
    }
    const paths = $('#about-paths');
    if (paths) {
      const rows = [
        ['应用数据目录', state.appInfo.appDataDir || '—'],
        ['缓存/临时目录', state.appInfo.localDataDir || '—'],
        ['日志目录', state.appInfo.logDir || '—'],
        ['配置', 'TS3ScreenShare/config.json（个人画质/观看/自定义 STUN 设置及可信转发地址；转发地址默认留空）'],
        ['TS3 插件消息', '同频道发现/授权/信令分片（经 TS3 服务器定向传输；媒体不经 TS3，直连 P2P 或可选自建转发）']
      ];
      paths.innerHTML = rows.map((r) => `<div class="kv-k">${esc(r[0])}</div><div class="kv-v mono">${esc(r[1])}</div>`).join('');
    }
  }

  function renderDiag() {
    const conn = activeConn();
    ensureStunPool();
    const pool = state.net.pool;
    const healthyCount = pool.filter((p) => NC.stunHealthy(state.net.health[p.url])).length;
    const w = state.watch; const sh = state.share;
    const kv = (k, v) => `<div class="kv-k">${esc(k)}</div><div class="kv-v">${esc(v)}</div>`;
    const signalState = w.target
      ? `TS3 插件消息 · ${w.trickle ? 'Trickle ICE（新协议）' : '旧版整 SDP 兼容（proto=2）'} · ${w.phase}`
      : (sh.phase !== 'idle' ? `TS3 插件消息 · 观看者 ${approvedCount(sh)}：${Array.from(sh.viewers.values()).map((e) => e.trickle ? 'Trickle' : '旧版整 SDP').join('、') || '等待观看者'}` : 'TS3 插件消息（未共享）');
    const st = $('#diag-state');
    if (st) {
      const rows = [
        ['插件通道', state.pipeConnected ? '已连接' : '未连接'],
        ['TS3 服务器', conn ? conn.serverName : '未连接'],
        ['TS3 频道', conn ? conn.channelName : '—'],
        ['我的昵称', conn ? conn.selfName : '—'],
        ['频道成员数', conn ? String(conn.members ? conn.members.length : 0) : '0'],
        ['TS3 进程 PID', String(state.appInfo.ts3Pid || '—')],
        [state.appInfo.runtimeName || 'WebView2 Runtime', state.appInfo.runtimeVersion || state.appInfo.webView2Version || '未知'],
        ...(state.appInfo.dotnetVersion ? [['.NET 运行时', state.appInfo.dotnetVersion]] : []),
        ['信令方式', 'TS3 插件消息（仅走 TS3；无 TURN / 独立信令服务器）'],
        ['信令状态', signalState],
        ['STUN 自动', `${healthyCount}/${pool.length} 个节点当前可用（自动池 + 自定义）` + (state.net.detecting ? ' · 检测中…' : '')],
        ['IPv6', '自动（host / srflx 双栈收集，保持系统默认，不改网卡/路由/防火墙）'],
        ['网络优化', '自动（多网卡候选、去重、增量批量发送、并行收集）'],
        ['自动重连', '开启（ICE Restart → 重建 + 备用 STUN → 备用节点轮换 → 诊断）']
      ];
      st.innerHTML = rows.map((r) => kv(r[0], r[1])).join('');
    }
    const ice = $('#diag-ice');
    if (ice) {
      const rows = [];
      if (w.target) {
        const local = (w.localCtrl && w.localCtrl.counts && w.localCtrl.counts.total > 0) ? w.localCtrl.counts
          : (w.pc && w.pc.localDescription ? NC.summarizeSdpCandidates(w.pc.localDescription.sdp) : NC.emptySummary());
        const remote = w.remoteIce ? w.remoteIce.summary : (w.remoteDiag ? w.remoteDiag.counts : null);
        const s = w.stats || {};
        rows.push(['当前观看 ICE', `${w.trickle ? 'Trickle' : '旧版整 SDP'} · gen=${w.gen} · PC=${w.pc ? w.pc.connectionState : '—'} · ICE=${w.pc ? w.pc.iceConnectionState : '—'}`]);
        rows.push(['本地候选（host/mDNS/srflx）', candidateSummaryText(local)]);
        rows.push(['对端候选', remote ? candidateSummaryText(remote) : '尚未收到']);
        rows.push(['STUN 组合（本机）', `${w.stunProfile}: ${(w.stunUrls || []).map((u) => NC.formatStunHost(u)).join('、') || '—'}`]);
        rows.push(['ICE 路径 / RTT / 收帧 / 丢包', `${s.connType || '—'} · RTT ${s.rttMs != null ? Math.round(s.rttMs) + ' ms' : '—'} · ${s.fps != null ? Number(s.fps).toFixed(1) : '—'} FPS · 丢包 ${s.lossPct != null ? Number(s.lossPct).toFixed(2) + '%' : '—'} · 解码帧 ${w.lastInbound ? (w.lastInbound.framesDecoded || 0) : 0}`]);
        rows.push(['候选对（类型/协议/地址族）', `本地 ${s.pathLocal || '—'} · 对端 ${s.pathRemote || '—'} · 网络 ${s.pathNetwork || '—'}`]);
        rows.push(['自动恢复', `历史 [${(w.recovery.history || []).join(' → ') || '无'}] · 当前 ${w.recovery.current ? w.recovery.current.key : '无'} · 对端状态 ${w.remoteState || '—'}`]);
        if (w.finalDiag) rows.push(['最终原因', `${w.finalDiag.code} / ${w.finalDiag.title} — ${w.finalDiag.detail}`]);
      } else if (sh.phase !== 'idle' && approvedCount(sh)) {
        for (const e of sh.viewers.values()) {
          const local = hostLocalSummary(e); const remote = e.remoteIce ? e.remoteIce.summary : null;
          rows.push([`观看者连接（${e.name || '观看者'}）`, `${e.trickle ? 'Trickle' : '旧版整 SDP'} · gen=${e.gen} · PC=${e.pc ? e.pc.connectionState : e.state} · STUN 组合 ${e.stunProfile}`]);
          rows.push(['本地 / 对端候选', `${candidateSummaryText(local)} ｜ 对端 ${remote ? candidateSummaryText(remote) : '尚未收到'}`]);
          rows.push(['共享者恢复历史', `[${(e.recovery ? e.recovery.history : []).join(' → ') || '无'}]`]);
        }
      } else {
        rows.push(['当前媒体连接', '空闲（不创建编码器/解码器，不进行网络探测）']);
      }
      if (state.diag.lastCause) rows.push(['最近诊断结论', `${state.diag.lastCause.code} / ${state.diag.lastCause.title}`]);
      rows.push(['STUN 自动池说明', '主用：Cloudflare、小米 miwifi、Google、哔哩哔哩等；备用：Nextcloud、Hot-Chilli、BlackBerry、QQ、wide.net.cn。失败节点临时跳过，冷却结束自动重试。']);
      ice.innerHTML = rows.map((r) => kv(r[0], r[1])).join('');
    }
    const btn = $('#btn-diag-detect');
    if (btn) { btn.disabled = state.net.detecting; btn.textContent = state.net.detecting ? '检测中…' : (state.net.lastResult ? '重新检测网络' : '网络检测'); }
    const nr = $('#diag-net-result');
    if (nr) {
      nr.textContent = state.net.detecting ? '正在检测 STUN…'
        : (state.net.lastResult ? `可用 ${state.net.lastResult.healthy}/${state.net.lastResult.total}（${new Date(state.net.lastResult.at).toLocaleTimeString()}）`
          : '尚未检测（直连开始共享/手动测试时按需检测；不访问 TURN / 独立信令或配置的转发站点）');
    }
    renderPlayerStats();
    const rep = $('#diag-report');
    if (rep) rep.value = diagTextReport();
  }

  // ============================================================
  // 事件绑定
  // ============================================================
  async function copyDiagnosticReport(resultId) {
    const text = diagTextReport();
    const rep = $('#diag-report'); if (rep) rep.value = text;
    const resultEl = document.getElementById(resultId);
    const setMsg = (m) => { if (resultEl) resultEl.textContent = m; };
    try {
      await navigator.clipboard.writeText(text);
      setMsg(t('已复制到剪贴板（已脱敏）'));
    } catch (e) {
      if (rep) { rep.focus(); rep.select(); }
      try { document.execCommand('copy'); setMsg(t('已复制到剪贴板（已脱敏）')); }
      catch (e2) { setMsg(t('复制失败，请手动选择诊断文本复制')); }
    }
    setTimeout(() => { if (resultEl) resultEl.textContent = ''; }, 3000);
  }

  function logPage(msg) {
    post({ type: 'log', level: 'info', msg: NC.redactSensitive(String(msg)).slice(0, 400) });
  }

  function bindEvents() {
    $('#session-preset').onchange = e => setSessionPreset(getPreset(e.target.value));
    for (const id of ['size','fps','rate']) $('#session-'+id).oninput = () => { $('#session-preset').value = 'custom'; };
    const monitor = $('#monitor-video');
    monitor.onresize = () => { $('#monitor-size').textContent = monitor.videoWidth ? monitor.videoWidth+' × '+monitor.videoHeight : ''; };
    $('#monitor-toggle').onclick = () => { monitorHidden = !monitorHidden; syncMonitor(); };
    monitor.ondblclick = $('#monitor-full').onclick = () => {
      const op = document.fullscreenElement ? document.exitFullscreen() : monitor.requestFullscreen();
      op.catch(()=>toast('无法打开全屏预览','warn'));
    };
    document.addEventListener('visibilitychange', () => { syncRenderThrottle(); });
    // 左侧导航
    $$('.nav-item').forEach((btn) => { btn.addEventListener('click', () => showView(btn.dataset.view)); });
    // 首页
    $('#cast-auto').checked = localStorage.getItem('castAuto') !== 'off';
    $('#cast-auto').onchange = e => {
      localStorage.setItem('castAuto',e.target.checked ? 'on':'off');
      if (!e.target.checked) pendingCast=null;
      else castSeen.clear();
      syncCast(); renderAll();
    };
    $('#cast-yes').onclick=()=>decideCast(true);
    $('#cast-no').onclick=()=>decideCast(false);
    const saveRelay = url => {
      if (relayBusy()) { syncRelayActivity(); return toast('请先结束投屏、观看或待处理的申请。','info'); }
      syncRelayActivity();
      // Keep the old address and clear relayUiError only after the host confirms the atomic save.
      post({type:'save_relay',url});
    };
    $('#relay-save').onclick=()=>saveRelay($('#relay-url').value.trim());
    $('#relay-clear').onclick=()=>saveRelay('');
    $('#btn-home-relay').onclick = () => {
      if (relayBusy()) { syncRelayActivity(); return toast('请先结束当前投屏、观看或待处理的申请。', 'info'); }
      if (!requireRelay()) return;
      const conn=activeConn();
      if (!viewing && !hostChannel && conn) {
        pendingCast=null;
        hostChannel=channelOf(conn);
      }
      post({ type:'open_relay' }); syncRelayActivity();
    };
    $('#btn-p2p-cancel').onclick = $('#btn-p2p-close').onclick = () => {
      pendingP2PWatch = null; $('#modal-p2p').classList.add('hidden'); syncRelayActivity();
    };
    $('#btn-p2p-continue').onclick = () => {
      const target = pendingP2PWatch; pendingP2PWatch = null;
      $('#modal-p2p').classList.add('hidden'); syncRelayActivity();
      if (target) startWatch(target);
    };
    $('#btn-home-start').onclick = () => openShareFlow(false);
    $('#btn-home-members').onclick = () => showView('members');
    $('#btn-home-player').onclick = () => showView('player');
    $('#btn-refresh-state').onclick = () => { post({ type: 'app_info' }); toPlugin({ type: 'get_state' }); };
    // 顶部
    $('#btn-stop-share-top').onclick = () => stopSharing('已停止共享');
    // 共享弹窗
    $('#btn-pick-source').onclick = () => pickSource();
    $('#btn-pick-again').onclick = () => pickSource();
    $('#btn-share-confirm').onclick = () => confirmShareModal();
    $('#btn-share-cancel').onclick = () => closeShareModal();
    $('#btn-share-modal-close').onclick = () => closeShareModal();
    // 成员
    $('#btn-members-refresh').onclick = () => { toPlugin({ type: 'get_state' }); post({ type: 'app_info' }); };
    // 观看
    $('#btn-player-goto-members').onclick = () => showView('members');
    $('#btn-player-restore').onclick = exitPlayerFullscreen;
    $('#btn-player-fullscreen').onclick = () => togglePlayerFullscreen();
    $('#btn-player-topmost').onclick = () => toggleTopMost();
    $('#btn-player-stop').onclick = () => stopWatching({ notifyPlugin: true, message: '已停止观看' });
    $('#btn-player-stop2').onclick = () => stopWatching({ notifyPlugin: true, message: '已停止观看' });
    $('#btn-player-apply').onclick = applyForView;
    $('#btn-player-retry').onclick = () => requestWatchAgain();
    $('#btn-player-reconnect2').onclick = () => requestWatchAgain();
    $('#btn-player-cancel').onclick = () => stopWatching({ notifyPlugin: true, message: '已取消观看' });
    $('#btn-player-mute').onclick = () => {
      const w = state.watch;
      w.muted = !w.muted;
      const v = $('#remote-video'); if (v) v.muted = w.muted;
      renderPlayer();
    };
    $('#player-volume').oninput = (e) => {
      const w = state.watch;
      w.volume = Math.min(1, Math.max(0, Number(e.target.value)));
      w.muted = w.volume === 0 ? true : w.muted;
      const v = $('#remote-video'); if (v) { v.volume = w.volume; v.muted = w.muted; }
      $('#player-volume-label').textContent = `${Math.round(w.volume * 100)}%`;
      const mb = $('#btn-player-mute'); if (mb) mb.textContent = w.muted ? '🔇' : '🔊';
    };
    const videoWrap = $('#video-wrap');
    if (videoWrap) videoWrap.addEventListener('dblclick', () => { if (state.watch.target) togglePlayerFullscreen(); });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && state.fullscreen) { exitPlayerFullscreen(); }
    });
    document.addEventListener('fullscreenchange', () => {
      if (!document.fullscreenElement && state.fullscreen) { exitPlayerFullscreen(); }
    });
    // 画质设置
    $('#btn-quality-save').onclick = () => {
      const q = readQualityForm();
      saveConfig(q);
      state.ui.qualityPreset = q.quality;
      toast('画质设置已保存', 'success');
    };
    $('#btn-quality-apply').onclick = async () => {
      if (state.share.phase === 'idle') { toast('当前没有正在进行的共享，设置将在下次开始共享时生效', 'info'); return; }
      const q = readQualityForm();
      saveConfig(q);
      if (state.share.preset) state.share.preset = getPreset(q.quality);
      await applyQualityToActiveShare();
      toast('已应用到当前共享', 'success');
    };
    $('#btn-locale-save').onclick = () => {
      const loc = $('#q-locale').value;
      saveConfig({ locale: loc });
      loadLocale(loc);
      toast('界面语言已切换', 'success');
    };
    // 网络设置
    $('#btn-network-save').onclick = () => {
      const n = readNetworkForm();
      if (!n) return;
      saveConfig(n);
      fillNetworkForm();
      toast('网络设置已保存', 'success');
    };
    const netDetect = $('#btn-net-detect'); if (netDetect) netDetect.onclick = () => runNetworkDetection();
    const netCopy = $('#btn-net-copy'); if (netCopy) netCopy.onclick = () => copyDiagnosticReport('net-copy-result');
    const netReset = $('#btn-network-reset'); if (netReset) netReset.onclick = () => resetNetworkDefaults();
    // 诊断
    $('#btn-diag-refresh').onclick = () => { post({ type: 'app_info' }); toPlugin({ type: 'get_state' }); renderDiag(); };
    const diagDetect = $('#btn-diag-detect'); if (diagDetect) diagDetect.onclick = () => runNetworkDetection();
    $('#btn-diag-copy').onclick = () => copyDiagnosticReport('diag-copy-result');
    $('#btn-diag-openlogs').onclick = () => post({ type: 'open_logs' });
    // 关闭窗口/页面卸载：释放采集轨道、预览、PeerConnection 与定时器（不残留编码器/解码器）
    window.addEventListener('beforeunload', () => { try { cleanupAll(); } catch (e) { /* ignore */ } });
    // 列表内动态按钮（事件委托）
    document.addEventListener('click', (e) => {
      const el = e.target.closest ? e.target.closest('[data-action]') : null;
      if (!el) return;
      const act = el.dataset.action;
      if (act==='cast-open' && requireRelay()) post({type:'open_relay'});
      else if (act==='cast-ask') {
        const c=activeConn();
        if (c) requestCast(c,c.members.find(m=>m.id===Number(el.dataset.client)));
      }
      else if (act === 'go-share') showView('share');
      else if (act === 'go-player') showView('player');
      else if (act === 'stop-share') stopSharing('已停止共享');
      else if (act === 'stop-watch') stopWatching({ notifyPlugin: true, message: '已停止观看' });
      else if (act === 'remove-viewer') removeViewer(el.dataset.peer);
      else if (act === 'watch') {
        const share = (state.ts3.shares || []).find((s) => s.sid === el.dataset.sid && String(s.sch) === String(el.dataset.sch));
        const target = share ? {
          sch: share.sch, sid: share.sid, clientUid: share.clientUid, clientName: share.clientName,
          clientId: share.clientId, channelId: share.channelId
        } : {
          sch: Number(el.dataset.sch), sid: el.dataset.sid, clientUid: el.dataset.uid || '',
          clientName: el.dataset.name || '', clientId: Number(el.dataset.clientid || 0),
          channelId: Number(el.dataset.channelid || 0)
        };
        askP2PWatch(target);
      } else if (act === 'accept-incoming') {
        const req = state.incoming.find((r) => r.reqId === el.dataset.reqid && r.peer === el.dataset.peer);
        if (req) decideMedia(req, true);
      } else if (act === 'reject-incoming') {
        const req = state.incoming.find((r) => r.reqId === el.dataset.reqid && r.peer === el.dataset.peer);
        if (req) decideMedia(req, false);
      }
    });
    // 观看请求确认弹窗按钮
    $('#btn-incoming-accept').onclick = () => { const req = state.incoming[0]; if (req) decideMedia(req, true); };
    $('#btn-incoming-reject').onclick = () => { const req = state.incoming[0]; if (req) decideMedia(req, false); };
  }

  // ============================================================
  // 全局 1 秒定时器
  // ============================================================
  let uiTimer = null, sampling = false, sessionTimer = null;
  /** 窗口最小化/页面隐藏时降低渲染与轮询：暂停本地预览、停用远端视频轨道显示并停止 1 秒统计采样。
   * 远端音频轨道保持播放（不静音）；恢复可见时重新启用视频轨道并继续播放。 */
  function syncRenderThrottle() {
    const hidden = !!(document.hidden || state.ui.minimized);
    const w = state.watch;
    if (w.remoteStream) {
      for (const tr of w.remoteStream.getVideoTracks()) {
        if (tr.readyState !== 'live') continue;
        if (hidden) tr.enabled = false;
        else if (!tr.enabled) tr.enabled = true;
      }
      const v = $('#remote-video');
      if (v) {
        const keepAudio = w.remoteStream.getAudioTracks().some((tr) => tr.readyState === 'live') && !w.muted;
        if (hidden) { if (!keepAudio) { try { v.pause(); } catch (e) { /* ignore */ } } }
        else if (v.srcObject && v.paused) v.play().catch(() => {});
      }
    }
    syncMonitor();
    updateTicker();
  }

  function updateTicker() {
    const hasSession = state.share.phase !== 'idle' || !!state.watch.pc;
    if (hasSession && sessionTimer === null) {
      sessionTimer = setInterval(() => {
        const w = state.watch, sh = state.share;
        if (w.target && w.peerId && w.reqId && ['connecting', 'watching', 'reconnecting'].includes(w.phase)) {
          toPlugin({ type: 'sig_ctrl', sch: w.target.sch, sid: w.target.sid, reqId: w.reqId, peer: w.peerId, ctrl: 'keep' });
        }
        for (const entry of sh.viewers.values()) {
          toPlugin({ type: 'sig_ctrl', sch: sh.sch, sid: sh.sid, reqId: entry.reqId, peer: entry.peerId, ctrl: 'keep' });
        }
        if (sh.phase === 'idle' && !w.pc) updateTicker();
      }, 20000);
    } else if (!hasSession && sessionTimer !== null) {
      clearInterval(sessionTimer);
      sessionTimer = null;
    }
    const needed = !document.hidden && !state.ui.minimized && ((state.view === 'share' && state.share.phase !== 'idle') ||
      (state.view === 'player' && !!state.watch.pc) || (state.view === 'diag' && (state.watch.pc || state.share.videoTrack)));
    if (!needed) {
      if (uiTimer !== null) clearInterval(uiTimer);
      uiTimer = null;
      return;
    }
    if (uiTimer !== null) return;
    uiTimer = setInterval(async () => {
      if (sampling) return;
      sampling = true;
      try { await sampleStats(); } finally { sampling = false; }
    }, 1000);
  }

  // ============================================================
  // 初始化
  // ============================================================
  function init() {
    logPage('viewport ' + window.innerWidth + 'x' + window.innerHeight + ' dpr=' + window.devicePixelRatio);
    bindEvents();
    hostWebview.addEventListener('message', (ev) => {
      let data = ev.data;
      if (typeof data === 'string') { try { data = JSON.parse(data); } catch (e) { return; } }
      handleHostMessage(data);
    });
    updateTicker();
    post({ type: 'ready' });
    renderAll();
  }

  if (document.readyState === 'loading') window.addEventListener('DOMContentLoaded', init);
  else init();
})();
