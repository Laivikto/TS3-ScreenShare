/* TS3 ScreenShare V1.2.2 纯逻辑核心（浏览器与 Node 共用，不依赖 DOM / WebRTC）
 * - 公共 STUN 池、节点健康与临时降级/自动恢复
 * - Trickle 候选去重、分类、批量打包
 * - 智能恢复阶段规划（禁止重复同一策略）
 * - 诊断结论分类与脱敏
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NetCore = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PROTO_VERSION = 3; // TS3 信令协议版本：3 = Trickle ICE + 新控制消息；2 = 旧版整 SDP

  /* 默认公共 STUN 池（不使用 TURN，不需要账号）。
   * 2026-12-15 实测：Cloudflare / Google 1-4 / miwifi / bilibili 可取得 srflx；
   * nextcloud:443 / hot-chilli / blackberry 作为备用；qq.com / wide.net.cn 在本机超时，
   * 保留为备用节点由自动检测临时跳过（网络不同可能可用）。 */
  const STUN_POOL = [
    { url: 'stun:stun.cloudflare.com:3478', group: 'global', label: 'Cloudflare', primary: 1, alternate: 12, reserve: 5 },
    { url: 'stun:stun.miwifi.com:3478', group: 'cn', label: '小米 miwifi', primary: 2, alternate: 11, reserve: 6 },
    { url: 'stun:stun.l.google.com:19302', group: 'global', label: 'Google l', primary: 3, alternate: 13, reserve: 7 },
    { url: 'stun:stun.chat.bilibili.com:3478', group: 'cn', label: '哔哩哔哩', primary: 4, alternate: 10, reserve: 8 },
    { url: 'stun:stun2.l.google.com:19302', group: 'global', label: 'Google 2', primary: 5, alternate: 5, reserve: 9 },
    { url: 'stun:stun4.l.google.com:19302', group: 'global', label: 'Google 4', primary: 6, alternate: 6, reserve: 10 },
    { url: 'stun:stun1.l.google.com:19302', group: 'global', label: 'Google 1', primary: 7, alternate: 7, reserve: 11 },
    { url: 'stun:stun3.l.google.com:19302', group: 'global', label: 'Google 3', primary: 8, alternate: 8, reserve: 12 },
    { url: 'stun:stun.nextcloud.com:443', group: 'global', label: 'Nextcloud', primary: 20, alternate: 1, reserve: 1 },
    { url: 'stun:stun.hot-chilli.net:3478', group: 'global', label: 'Hot-Chilli', primary: 21, alternate: 2, reserve: 2 },
    { url: 'stun:stun.voip.blackberry.com:3478', group: 'global', label: 'BlackBerry', primary: 22, alternate: 3, reserve: 3 },
    { url: 'stun:stun.qq.com:3478', group: 'cn', label: '腾讯 QQ', primary: 23, alternate: 14, reserve: 4 },
    { url: 'stun:stun.wide.net.cn:3478', group: 'cn', label: 'wide.net.cn', primary: 24, alternate: 15, reserve: 8 }
  ];

  const MAX_CUSTOM_STUN = 8;
  const MAX_STUN_PER_PC = 4;
  const PROBE_CONCURRENCY = 4;
  const PROBE_TIMEOUT_MS = 2800;
  const STUN_CACHE_MS = 10 * 60 * 1000; // 健康结果缓存 10 分钟；“自动恢复”在冷却结束后按需重新探测
  const STUN_FAIL_BASE_MS = 30 * 1000;
  const STUN_FAIL_MAX_MS = 15 * 60 * 1000;
  const MAX_BATCH_CANDIDATES = 8;
  const MAX_BATCH_BYTES = 2400;
  const MAX_CANDIDATES_PER_GEN = 64;

  const STUN_URL_RE = /^stuns?:[a-z0-9.\-\[\]:]+$/i;
  function normalizeStunUrl(v) {
    let s = String(v == null ? '' : v).trim();
    if (!s) return '';
    if (s.length > 128 || !STUN_URL_RE.test(s)) return '';
    return s.toLowerCase();
  }
  function normalizeCustomStun(list) {
    const raw = Array.isArray(list) ? list : String(list == null ? '' : list).split(/\r?\n/);
    const out = [];
    for (const it of raw) {
      const u = normalizeStunUrl(it);
      if (u && out.indexOf(u) < 0) out.push(u);
      if (out.length >= MAX_CUSTOM_STUN) break;
    }
    return out;
  }
  /** 自动公共池 + 自定义节点（自定义优先，去重）。 */
  function buildPool(customList) {
    const custom = normalizeCustomStun(customList);
    const pool = [];
    for (const u of custom) pool.push({ url: u, group: 'custom', label: '自定义', primary: 0, alternate: 0, reserve: 0, custom: true });
    for (const p of STUN_POOL) {
      if (custom.indexOf(p.url) >= 0) continue;
      pool.push(Object.assign({}, p, { custom: false }));
    }
    return pool;
  }
  function poolLabel(url) {
    for (const p of STUN_POOL) if (p.url === url) return p.label;
    return url.replace(/^stuns?:/i, '');
  }
  function formatStunHost(url) {
    return String(url || '').replace(/^stuns?:/i, '').replace(/^\/\//, '');
  }
  function newHealth() { return {}; }
  function stunHealthy(rec) { return !!(rec && rec.ok && (rec.srflx4 + rec.srflx6) > 0); }
  function isStunEligible(health, url, now) {
    const rec = health && health[url];
    if (!rec) return true; // 还没有探测结果：按需尝试
    if (stunHealthy(rec)) return true;
    return (rec.cooldownUntil || 0) <= now; // 冷却结束后自动恢复可用（重新探测/收集）
  }
  /** 记录一次探测或一次成功收集的结果。有 srflx 就判定成功（701 解析错误不作为失败依据）。 */
  function recordProbe(health, url, result, now) {
    if (!health) return;
    const t = now == null ? Date.now() : now;
    const old = health[url] || { ok: null, failCount: 0, cooldownUntil: 0, srflx4: 0, srflx6: 0, lastMs: null, lastOk: 0, lastFail: 0, lastError: '' };
    const srflx4 = Math.max(0, Number(result && result.srflx4) || 0);
    const srflx6 = Math.max(0, Number(result && result.srflx6) || 0);
    const rec = Object.assign({}, old);
    rec.srflx4 = srflx4; rec.srflx6 = srflx6;
    rec.lastMs = result && Number.isFinite(Number(result.ms)) ? Math.max(0, Math.round(Number(result.ms))) : null;
    if (srflx4 + srflx6 > 0) {
      rec.ok = true; rec.failCount = 0; rec.cooldownUntil = 0; rec.lastOk = t;
      rec.lastError = '';
      rec.lastProbed = t;
    } else {
      rec.ok = false; rec.failCount = (old.failCount || 0) + 1; rec.lastFail = t; rec.lastProbed = t;
      const backoff = Math.min(STUN_FAIL_MAX_MS, STUN_FAIL_BASE_MS * Math.pow(2, Math.min(10, rec.failCount - 1)));
      rec.cooldownUntil = t + backoff;
      rec.lastError = String((result && result.error) || '未取得反射候选');
    }
    health[url] = rec;
    return rec;
  }
  function unlockExpired(health, now) {
    // 仅用于展示：记录本身保留 failCount，冷却结束后视为可再次探测/尝试
    const out = [];
    for (const url of Object.keys(health || {})) {
      const rec = health[url];
      if (rec && rec.ok === false && (rec.cooldownUntil || 0) <= now) out.push(url);
    }
    return out;
  }
  /** 按场景选择本轮 STUN 节点（最多 4 个，全部为免费 STUN，无 TURN）。
   * profile: primary | alternate | reserve | all；exclude 为不优先复用的节点。 */
  function selectStunServers(pool, health, profile, now, opts) {
    pool = Array.isArray(pool) ? pool : [];
    health = health || {};
    opts = opts || {};
    const t = now == null ? Date.now() : now;
    const exclude = new Set(Array.isArray(opts.exclude) ? opts.exclude : []);
    const rankKey = profile === 'alternate' ? 'alternate' : (profile === 'reserve' ? 'reserve' : 'primary');
    let eligible = pool.filter((p) => isStunEligible(health, p.url, t));
    // 全部节点都在冷却/失败：不放弃，选冷却最早结束/延迟最低的节点再试（失败也会触发下一阶段）
    if (!eligible.length) eligible = pool.slice();
    const bad = (p) => (stunHealthy(health[p.url]) ? 0 : 1);
    const sorted = eligible.slice().sort((a, b) => {
      if (profile === 'all') {
        return (a.custom ? -1 : 0) - (b.custom ? -1 : 0) || (a.primary || 99) - (b.primary || 99);
      }
      return (a[rankKey] == null ? 99 : a[rankKey]) - (b[rankKey] == null ? 99 : b[rankKey])
        || bad(a) - bad(b) || (a.primary == null ? 99 : a.primary) - (b.primary == null ? 99 : b.primary);
    });
    const pick = [];
    if (exclude.size) {
      for (const p of sorted) {
        if (pick.length >= MAX_STUN_PER_PC) break;
        if (!exclude.has(p.url)) pick.push(p.url);
      }
    }
    if (pick.length < Math.min(2, Math.min(MAX_STUN_PER_PC, sorted.length)) || !exclude.size) {
      for (const p of sorted) {
        if (pick.length >= MAX_STUN_PER_PC) break;
        if (pick.indexOf(p.url) < 0) pick.push(p.url);
      }
    }
    return pick;
  }
  function iceServersFromUrls(urls) {
    return (urls || []).map((u) => ({ urls: u }));
  }

  /* ---------------- 候选解析 / 去重 / 打包 ---------------- */
  function normalizeCandidate(c) {
    if (!c) return null;
    const out = {};
    if (typeof c === 'string') {
      const line = c.replace(/^a=/, '').trim();
      if (!line || !/^candidate:/.test(line)) return null;
      out.candidate = line;
      out.sdpMid = null; out.sdpMLineIndex = null;
    } else {
      const line = String(c.candidate || '').replace(/^a=/, '').trim();
      if (!line || !/^candidate:/.test(line)) return null;
      out.candidate = line;
      out.sdpMid = c.sdpMid != null ? c.sdpMid : null;
      out.sdpMLineIndex = c.sdpMLineIndex != null ? c.sdpMLineIndex : null;
      if (c.usernameFragment != null) out.usernameFragment = String(c.usernameFragment);
    }
    return out;
  }
  function candidateKey(c) {
    const n = normalizeCandidate(c);
    if (!n) return '';
    // candidate 行包含 foundation/ufrag/地址/端口；去掉多余空白即可稳定去重
    return n.candidate.replace(/\s+/g, ' ') + '|' + (n.sdpMid == null ? '' : n.sdpMid) + '|' + (n.sdpMLineIndex == null ? '' : n.sdpMLineIndex);
  }
  /** 解析候选类别（只用于统计/诊断，不在报告中输出完整地址）。 */
  function candidateInfo(c) {
    const n = normalizeCandidate(c);
    if (!n) return null;
    const parts = n.candidate.split(' ');
    // candidate:foundation component protocol priority address port typ type [raddr ...]
    const protocol = String(parts[2] || '').toLowerCase();
    const address = String(parts[4] || '');
    const port = String(parts[5] || '');
    const typIdx = parts.indexOf('typ');
    const type = typIdx >= 0 ? String(parts[typIdx + 1] || '') : '';
    const tcIdx = parts.indexOf('tcptype');
    const tcpType = tcIdx >= 0 ? String(parts[tcIdx + 1] || '') : '';
    const isMdns = /\.local$/i.test(address);
    const family = /:/.test(address) ? 'IPv6' : (isMdns ? 'mDNS' : 'IPv4');
    return { protocol, address, port, type, tcpType, isMdns, family };
  }
  function emptySummary() {
    return { total: 0, host: 0, mdns: 0, host4: 0, host6: 0, srflx: 0, srflx4: 0, srflx6: 0, prflx: 0, prflx4: 0, prflx6: 0, relay: 0, udp: 0, tcp: 0 };
  }
  function addSummary(s, info) {
    s.total++;
    if (info.type === 'host') { s.host++; if (info.isMdns) s.mdns++; else if (info.family === 'IPv6') s.host6++; else s.host4++; }
    else if (info.type === 'srflx') { s.srflx++; if (info.family === 'IPv6') s.srflx6++; else s.srflx4++; }
    else if (info.type === 'prflx') { s.prflx++; if (info.family === 'IPv6') s.prflx6++; else s.prflx4++; }
    else if (info.type === 'relay') s.relay++;
    if (info.protocol === 'tcp') s.tcp++; else if (info.protocol === 'udp') s.udp++;
    return s;
  }
  function summarizeCandidates(list) {
    const s = emptySummary();
    for (const c of list || []) {
      const info = candidateInfo(c);
      if (info) addSummary(s, info);
    }
    return s;
  }
  function summarizeSdpCandidates(sdp) {
    const list = [];
    const re = /^a=candidate:([^\r\n]+)/gm;
    let m;
    while ((m = re.exec(String(sdp || '')))) list.push({ candidate: 'candidate:' + m[1] });
    return summarizeCandidates(list);
  }
  function dedupeCandidates(list) {
    const seen = new Set();
    const out = [];
    for (const c of list || []) {
      const n = normalizeCandidate(c);
      if (!n) continue;
      const key = candidateKey(n);
      if (seen.has(key)) continue;
      seen.add(key); out.push(n);
    }
    return out;
  }
  /** 把新候选追加进去重表；返回真正新增的候选。 */
  function appendCandidates(seen, list) {
    const out = [];
    for (const c of list || []) {
      const n = normalizeCandidate(c);
      if (!n) continue;
      const key = candidateKey(n);
      if (seen.has(key)) continue;
      seen.add(key); out.push(n);
    }
    return out;
  }
  /** 候选按优先级排序：srflx/prflx 优先于 host；IPv6/IPv4 按 family 交替，mDNS host 靠后。 */
  function candidateRank(c) {
    const info = candidateInfo(c);
    if (!info) return 99;
    let base = info.type === 'srflx' ? 10 : (info.type === 'prflx' ? 20 : (info.type === 'host' ? 30 : 40));
    if (info.isMdns) base += 8;
    if (info.family === 'IPv6') base += 1;
    if (info.protocol === 'tcp') base += 5;
    return base;
  }
  function sortCandidates(list) {
    return dedupeCandidates(list).sort((a, b) => candidateRank(a) - candidateRank(b));
  }
  function packCandidateBatches(list, maxCount, maxBytes) {
    const maxC = Math.max(1, maxCount || MAX_BATCH_CANDIDATES);
    const maxB = Math.max(256, maxBytes || MAX_BATCH_BYTES);
    const batches = [];
    let cur = [], bytes = 2;
    for (const c of list || []) {
      const n = normalizeCandidate(c);
      if (!n) continue;
      const sz = BufferByteLen(n.candidate) + 64;
      if (cur.length && (cur.length >= maxC || bytes + sz > maxB)) {
        batches.push(cur); cur = []; bytes = 2;
      }
      cur.push(n); bytes += sz;
      if (cur.length >= maxC) { batches.push(cur); cur = []; bytes = 2; }
    }
    if (cur.length) batches.push(cur);
    return batches;
  }
  // 不依赖 TextEncoder/Buffer 的 UTF-8 字节长度（btoa/节点都可用）
  function BufferByteLen(s) {
    let n = 0;
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xD800 && c <= 0xDBFF) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  /* ---------------- 智能恢复阶段 ---------------- */
  const MEDIA_STAGES = [
    { key: 'ice_restart', action: 'restart_ice', profile: 'keep', label: 'ICE Restart（重新收集候选）' },
    { key: 'rebuild_alternate', action: 'rebuild', profile: 'alternate', label: '重建连接 + 备用 STUN 组合' },
    { key: 'rebuild_reserve', action: 'rebuild', profile: 'reserve', label: '重建连接 + 备用节点轮换' },
    { key: 'diagnose', action: 'diagnose', profile: 'none', label: '检查 IPv4/IPv6 与候选完整性' }
  ];
  function stageListForCause(cause) {
    if (cause === 'signal') {
      return [{ key: 'signal_resync', action: 'signal_resync', profile: 'none', label: '重新请求授权（保留已授权会话）' }]
        .concat(MEDIA_STAGES);
    }
    if (cause === 'no_frames' || cause === 'decode') {
      // 连接已建立但无画面/解码失败：不做无意义的 ICE Restart，依次更换连接/备用组合，最后诊断
      return MEDIA_STAGES.filter((s) => s.key !== 'ice_restart');
    }
    return MEDIA_STAGES;
  }
  /** history 为已执行过的 stage key 数组；返回下一个未执行的阶段，全部执行过则 null。 */
  function nextRecoveryStage(history, cause) {
    const done = new Set(Array.isArray(history) ? history : []);
    for (const st of stageListForCause(cause)) {
      if (!done.has(st.key)) return Object.assign({}, st, { index: done.size });
    }
    return null;
  }
  function recoveryStageByKey(key) {
    const all = stageListForCause('ice');
    return all.find((s) => s.key === key) || null;
  }

  /* ---------------- 最终诊断分类 ---------------- */
  function diagnoseCause(facts) {
    const f = facts || {};
    const local = f.local || emptySummary();
    const remote = f.remote || null;
    const remake = (code, title, detail, suggestions) => ({ code, title, detail: detail || '', suggestions: suggestions || [] });
    if (f.pipeOk === false)
      return remake('plugin_pipe_lost', 'TS3 插件通道断开', '辅助程序与 TS3 插件之间的本地通道已断开，无法交换信令。', ['确认 TS3 客户端与辅助程序仍在运行', '重新连接 TS3 后重试']);
    if (f.signalOk === false || f.signalError)
      return remake('signal_failed', 'TS3 信令交换失败', f.signalError || '信令请求/应答未能在超时内完成（TS3 插件消息交换失败）。', ['确认双方均已升级到 V1.2.2 并处于同一频道', '查看诊断页信令状态与日志']);
    if (f.exchangeError)
      return remake('exchange_error', 'TS3 信令交换异常', f.exchangeError, ['重新连接观看', '复制诊断报告并附上日志']);
    if (f.authRejected)
      return remake('auth_rejected', '观看请求未获授权', '共享者未批准观看请求（或观看已被移除）。', ['请共享者在成员列表中重新批准/邀请观看']);
    if (!local.total)
      return remake('local_no_candidates', '本机未获得有效候选', '本机未收集到任何 host/srflx 候选。', ['检查网络连接与安全软件', '运行“网络检测”查看节点与候选结果']);
    if (!remote || !remote.total) {
      if (f.remoteComplete === false)
        return remake('peer_candidate_exchange_failed', '对方候选交换失败', 'TS3 信令已进入媒体协商，但对端的 ICE 候选交换未完成/未收到对端候选（可能候选消息丢失、对端收集超时或已退出）。', ['确认双方网络稳定后重新连接观看', '查看双方诊断报告中的“对端候选”与 ICE_COMPLETE 状态']);
      return remake('peer_no_candidates', '对方未获得有效候选', '对端已完成收集，但没有产生任何 host/srflx 候选（可能对端 WebView2 网络收集被系统/安全策略阻止）。', ['确认对端 WebView2 Runtime 正常、网络未被安全软件完全拦截', '在对端运行“网络检测”并重新连接']);
    }
    if (f.connected && f.frames > 0)
      return remake('success', '连接成功并收到视频画面', '媒体通过 WebRTC P2P 传输，路径：' + (f.icePath || '未知'));
    if (f.connected && f.decodeError)
      return remake('decode_failed', '视频解码失败', String(f.decodeError), ['尝试切换画质为“省流模式”', '更新显卡驱动/WebView2 Runtime']);
    if (f.connected)
      return remake('connected_no_frames', '已连接但未收到视频', 'ICE/DTLS 已连通，但尚未收到可解码的视频帧（可能共享端暂停、无画面变化或轨道异常）。', ['确认共享者画面未暂停且源窗口未关闭', '尝试重新连接观看']);
    if ((local.srflx || 0) === 0 && f.stunDetected === true && (f.stunHealthy || 0) === 0)
      return remake('stun_unavailable', 'STUN 不可用', '本机网络检测显示所有公共 STUN 节点均不可用，未获得公网反射候选（UDP 出站可能被拦截或 STUN 被限制）。', ['更换网络/手机热点后重新检测', '确认安全软件允许 WebRTC UDP 出站', '纯 P2P 模式没有中继，STUN 不可用时通常无法跨公网直连']);
    if ((local.srflx || 0) === 0 && (remote.srflx || 0) === 0)
      return remake('no_public_mapping', '未获得公网映射（无 STUN 反射候选）', '双方只得到主机/局域网候选，没有可跨公网直接互通的 srflx 候选。', ['检查 STUN 检测结果与 UDP 出站/防火墙策略', '使用手机热点或更换网络后重新检测']);
    return remake('direct_blocked', '双方网络无法建立直连', '已交换候选，但 ICE 没有成功的候选对；常见于对称 NAT、UDP 受限或防火墙策略。', ['更换网络/使用手机热点重试', '确认安全软件未阻止 WebRTC UDP', '纯 P2P 模式没有中继，网络限制严格时可能确实无法连通']);
  }

  /* ---------------- 脱敏 ---------------- */
  function redactSensitive(input) {
    let s = String(input == null ? '' : input);
    // SDP 关键凭据/候选行
    s = s.replace(/\r?\n/g, '\n');
    s = s.replace(/^a=(ice-ufrag|ice-pwd|fingerprint|setup|candidate):.*$/gim, 'a=$1:[已脱敏]');
    s = s.replace(/\bcandidate:[^\s"']+[^\n]*/gi, 'candidate:[已脱敏]');
    // 常见凭据字段
    s = s.replace(/(["']?)\b(ice-ufrag|ice-pwd|fingerprint|password|passwd|credential|token|username|ufrag|pwd|sid|uid|reqId|peer|signalUrl|turnUrl)\b\1\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;}]+)/gi, '$1$2$1:[已脱敏]');
    // 用户目录中的用户名
    s = s.replace(/([A-Za-z]:\\Users\\)[^\\\s]+/gi, '$1[用户]');
    s = s.replace(/(\/home\/)[^\/\s]+/gi, '$1[用户]');
    // IPv4（不影响 x.y.z 版本号）
    s = s.replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, '[IP]');
    // IPv6（覆盖完整/压缩写法；时间 HH:MM:SS 不含十六进制字母，不会命中）
    s = s.replace(/(?<![0-9a-f:])(?:[0-9a-f]{1,4}:){7}[0-9a-f]{1,4}(?![0-9a-f:])/gi, '[IPv6]');
    s = s.replace(/(?<![0-9a-f:])(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})?(?![0-9a-f:])/gi, '[IPv6]');
    s = s.replace(/(?<![0-9a-f:])(?:[0-9a-f]{1,4}:){1,6}[0-9a-f]{1,4}::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?(?![0-9a-f:])/gi, '[IPv6]');
    // 长 base64 / base64url / 十六进制载荷（SDP 分片等）
    s = s.replace(/\b[A-Za-z0-9_\-+/=]{48,}\b/g, '[载荷已脱敏]');
    return s;
  }
  function redactObject(obj) {
    try { return redactSensitive(JSON.stringify(obj)); } catch (e) { return '[无法序列化]'; }
  }

  return {
    PROTO_VERSION, STUN_POOL, MAX_CUSTOM_STUN, MAX_STUN_PER_PC, PROBE_CONCURRENCY, PROBE_TIMEOUT_MS,
    STUN_CACHE_MS, MAX_BATCH_CANDIDATES, MAX_BATCH_BYTES, MAX_CANDIDATES_PER_GEN,
    normalizeStunUrl, normalizeCustomStun, buildPool, poolLabel, formatStunHost,
    newHealth, stunHealthy, isStunEligible, recordProbe, unlockExpired, selectStunServers, iceServersFromUrls,
    normalizeCandidate, candidateKey, candidateInfo, emptySummary, summarizeCandidates, summarizeSdpCandidates,
    dedupeCandidates, appendCandidates, candidateRank, sortCandidates, packCandidateBatches,
    stageListForCause, nextRecoveryStage, recoveryStageByKey, diagnoseCause, redactSensitive, redactObject
  };
});
