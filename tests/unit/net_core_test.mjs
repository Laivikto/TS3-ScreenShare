// V1.1.2 纯逻辑核心测试（Node，无浏览器依赖）
// 注：工作区上层 package.json 可能为 type=module；浏览器按经典脚本加载时
// net-core.js 会挂到 globalThis.NetCore，这里统一按该方式使用。
const netCoreModule = await import('../../app/wwwroot/net-core.js');
const NC = netCoreModule.default ?? globalThis.NetCore;
let pass = 0, fail = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS:', name); }
  else { fail++; fails.push(name + (detail ? ' :: ' + detail : '')); console.error('FAIL:', name, detail || ''); }
}

// ---------- STUN 池 ----------
const urls = NC.STUN_POOL.map((x) => x.url);
for (const u of ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302', 'stun:stun2.l.google.com:19302', 'stun:stun3.l.google.com:19302', 'stun:stun4.l.google.com:19302', 'stun:stun.miwifi.com:3478', 'stun:stun.chat.bilibili.com:3478']) {
  check('默认 STUN 池包含 ' + u, urls.includes(u));
}
check('默认 STUN 池不含任何 turn: 地址', !urls.some((u) => /^turns?:/i.test(u)));
check('STUN 地址规范化并拒绝非法值', NC.normalizeStunUrl(' STUN:stun.example.com:3478 ') === 'stun:stun.example.com:3478' && NC.normalizeStunUrl('turn:x:1') === '' && NC.normalizeStunUrl('stun:bad host') === '');
const custom = NC.normalizeCustomStun(['stun:stun.custom.cn:3478', 'STUN:stun.custom.cn:3478', 'bad', 'stuns:secure.example:443']);
check('自定义 STUN 去重、过滤并保留 stuns:', custom.length === 2 && custom[1] === 'stuns:secure.example:443');
const many = Array.from({ length: 12 }, (_, i) => `stun:stun${i}.example:3478`);
check('自定义 STUN 上限 8 个', NC.normalizeCustomStun(many).length === NC.MAX_CUSTOM_STUN);
const pool = NC.buildPool(custom);
check('自定义节点合并在自动池前且去重', pool[0].custom === true && pool.length === NC.STUN_POOL.length + custom.length);

// ---------- STUN 健康 / 降级 / 恢复 ----------
const health = NC.newHealth();
NC.recordProbe(health, 'stun:ok.example:3478', { srflx4: 1, srflx6: 1, ms: 120, error: '701 IPv6 lookup error' }, 1000);
check('有 srflx 即判定可用（701 解析错误不误判失败）', NC.stunHealthy(health['stun:ok.example:3478']) && health['stun:ok.example:3478'].failCount === 0);
NC.recordProbe(health, 'stun:bad.example:3478', { srflx4: 0, srflx6: 0, ms: 2800, error: '超时' }, 1000);
const b1 = health['stun:bad.example:3478'].cooldownUntil;
check('无 srflx 判定不可用并进入临时冷却', health['stun:bad.example:3478'].ok === false && b1 > 1000 && !NC.isStunEligible(health, 'stun:bad.example:3478', 1000));
check('冷却结束后自动恢复可用（按需重试）', NC.isStunEligible(health, 'stun:bad.example:3478', b1 + 1));
NC.recordProbe(health, 'stun:bad.example:3478', { srflx4: 0, srflx6: 0, ms: 2800 }, b1 + 1);
const b2 = health['stun:bad.example:3478'].cooldownUntil;
check('再次失败冷却时间指数增长', b2 - (b1 + 1) > b1 - 1000 && health['stun:bad.example:3478'].failCount === 2);
NC.recordProbe(health, 'stun:bad.example:3478', { srflx4: 1, srflx6: 0, ms: 80 }, b2 + 1);
check('成功后失败计数与冷却清零', NC.stunHealthy(health['stun:bad.example:3478']) && health['stun:bad.example:3478'].cooldownUntil === 0);
check('未探测节点允许按需尝试', NC.isStunEligible(NC.newHealth(), 'stun:never.example:3478', 1));

// 选节点
const t = 5000;
const selPrimary = NC.selectStunServers(pool, NC.newHealth(), 'primary', t);
const selAlt = NC.selectStunServers(pool, NC.newHealth(), 'alternate', t);
const selReserve = NC.selectStunServers(pool, NC.newHealth(), 'reserve', t);
check('primary 每 PC 最多 4 个 STUN', selPrimary.length === NC.MAX_STUN_PER_PC);
check('alternate 组合与 primary 不同', selAlt.join(',') !== selPrimary.join(','));
check('reserve 组合与 primary 不同', selReserve.join(',') !== selPrimary.join(','));
const excluded = NC.selectStunServers(pool, NC.newHealth(), 'primary', t, { exclude: selPrimary });
check('exclude 使备用组合避开上一轮节点', excluded.every((u) => !selPrimary.includes(u)));
const allDown = NC.newHealth();
for (const u of urls) NC.recordProbe(allDown, u, { srflx4: 0, srflx6: 0 }, t);
const fallback = NC.selectStunServers(pool, allDown, 'primary', t);
check('全部冷却时仍返回候选节点尝试而非空（配合最终诊断）', fallback.length > 0 && fallback.length <= 4);
check('iceServersFromUrls 只生成 STUN 配置项', NC.iceServersFromUrls(['stun:a:3478']).length === 1 && NC.iceServersFromUrls(['stun:a:3478'])[0].urls === 'stun:a:3478');

// ---------- 候选 ----------
const cands = [
  'candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host generation 0',
  'candidate:2 1 udp 2122260223 a1b2c3d4-1234.local 50001 typ host generation 0',
  'candidate:3 1 udp 1686052607 203.0.113.5 40000 typ srflx raddr 192.168.1.10 rport 50000 generation 0',
  'candidate:4 1 udp 1686052607 2001:db8::1 40001 typ srflx raddr 2001:db8::10 rport 50001 generation 0',
  'candidate:5 1 tcp 1518280447 2001:db8::10 9 typ host tcptype active generation 0',
  'candidate:6 1 udp 2522260223 198.51.100.7 41000 typ relay raddr 192.168.1.10 rport 50000 generation 0'
];
const sum = NC.summarizeCandidates(cands);
check('候选统计：host/mdns/srflx IPv4+IPv6/tcp', sum.total === 6 && sum.host === 3 && sum.mdns === 1 && sum.srflx === 2 && sum.srflx4 === 1 && sum.srflx6 === 1 && sum.tcp === 1 && sum.relay === 1, JSON.stringify(sum));
const dup = NC.dedupeCandidates([cands[0], 'a=' + cands[0], cands[2], cands[2]]);
check('候选去重', dup.length === 2);
const seen = new Set();
const added = NC.appendCandidates(seen, [cands[0], cands[2], cands[0]]);
check('appendCandidates 只返回新增', added.length === 2 && NC.appendCandidates(seen, [cands[0]]).length === 0);
const sorted = NC.sortCandidates(cands);
check('候选排序 srflx 优先于 host/mDNS', /typ srflx/.test(sorted[0].candidate) && /typ relay/.test(sorted[sorted.length - 1].candidate));
const manyC = Array.from({ length: 30 }, (_, i) => `candidate:${i} 1 udp 100 ${'x' + i}.local ${50000 + i} typ host generation 0`);
const batches = NC.packCandidateBatches(manyC, NC.MAX_BATCH_CANDIDATES, NC.MAX_BATCH_BYTES);
check('候选批量打包：每批 ≤8 且条数总和 30', batches.length >= 4 && batches.every((b) => b.length > 0 && b.length <= NC.MAX_BATCH_CANDIDATES) && batches.reduce((n, b) => n + b.length, 0) === 30);
const sdp = 'v=0\r\no=- 1 2 IN IP4 0.0.0.0\r\na=candidate:1 1 udp 1 192.168.1.2 5000 typ host\r\na=candidate:2 1 udp 2 203.0.113.5 6000 typ srflx\r\n';
const ss = NC.summarizeSdpCandidates(sdp);
check('SDP 候选摘要（旧版兼容与诊断）', ss.total === 2 && ss.host === 1 && ss.srflx === 1);

// ---------- 恢复阶段 ----------
const hist = [];
const seq = [];
let nxt = NC.nextRecoveryStage(hist, 'ice');
while (nxt) { seq.push(nxt.key); hist.push(nxt.key); check('恢复阶段不重复 ' + nxt.key, hist.filter((x) => x === nxt.key).length === 1); nxt = NC.nextRecoveryStage(hist, 'ice'); }
check('ICE 失败阶段顺序：Restart → 备用 STUN 重建 → 备用节点轮换 → 诊断', seq.join(',') === 'ice_restart,rebuild_alternate,rebuild_reserve,diagnose', seq.join(','));
check('全部阶段执行后返回 null（停止重试）', NC.nextRecoveryStage(hist, 'ice') === null);
const sigStage = NC.nextRecoveryStage([], 'signal');
check('信令失败先重新请求授权，再进入媒体恢复', sigStage.key === 'signal_resync');
const nf = NC.stageListForCause('no_frames').map((s) => s.key);
check('已连接无画面/解码失败不做无意义 ICE Restart', !nf.includes('ice_restart') && nf.includes('rebuild_alternate') && nf[nf.length - 1] === 'diagnose', nf.join(','));

// ---------- 最终诊断分类 ----------
const st = (o) => Object.assign({ total: 5, host: 2, host4: 1, host6: 1, mdns: 1, srflx: 3, srflx4: 2, srflx6: 1 }, o || {});
const zero = NC.emptySummary();
check('诊断：插件通道断开', NC.diagnoseCause({ pipeOk: false, local: st(), remote: st() }).code === 'plugin_pipe_lost');
check('诊断：信令失败', NC.diagnoseCause({ signalOk: false, signalError: '超时', local: st(), remote: st() }).code === 'signal_failed');
check('诊断：信令交换异常', NC.diagnoseCause({ exchangeError: '重组超时', local: st(), remote: st() }).code === 'exchange_error');
check('诊断：未授权', NC.diagnoseCause({ authRejected: true, local: st(), remote: st() }).code === 'auth_rejected');
check('诊断：对方已完成收集但无有效候选', NC.diagnoseCause({ local: st(), remote: zero, remoteMissing: true, remoteComplete: true }).code === 'peer_no_candidates');
check('诊断：对方候选交换失败（未完成/未收到）', NC.diagnoseCause({ local: st(), remote: null, remoteMissing: true, remoteComplete: false }).code === 'peer_candidate_exchange_failed');
check('诊断：本机无有效候选', NC.diagnoseCause({ local: zero, remote: st() }).code === 'local_no_candidates');
check('诊断：STUN 不可用（检测到 0 个健康节点且无反射候选）', NC.diagnoseCause({ local: st({ srflx: 0, srflx4: 0, srflx6: 0, host: 5, host4: 5, host6: 0, mdns: 0 }), remote: st(), stunDetected: true, stunHealthy: 0, connected: false }).code === 'stun_unavailable');
check('诊断：STUN 未检测到不可用时仍归为无公网映射', NC.diagnoseCause({ local: st({ srflx: 0, srflx4: 0, srflx6: 0 }), remote: st({ srflx: 0, srflx4: 0, srflx6: 0 }), stunDetected: true, stunHealthy: 2, connected: false }).code === 'no_public_mapping');
check('诊断：双方仅 host 无公网映射', NC.diagnoseCause({ local: st({ srflx: 0, srflx4: 0, srflx6: 0 }), remote: st({ srflx: 0, srflx4: 0, srflx6: 0 }), connected: false }).code === 'no_public_mapping');
check('诊断：双方有候选但无法直连', NC.diagnoseCause({ local: st(), remote: st(), connected: false }).code === 'direct_blocked');
check('诊断：已连接但无画面', NC.diagnoseCause({ local: st(), remote: st(), connected: true, frames: 0 }).code === 'connected_no_frames');
check('诊断：已连接但解码失败', NC.diagnoseCause({ local: st(), remote: st(), connected: true, frames: 0, decodeError: '解码失败' }).code === 'decode_failed');
check('诊断：连接且收到帧=成功', NC.diagnoseCause({ local: st(), remote: st(), connected: true, frames: 30 }).code === 'success');

// ---------- 脱敏 ----------
const raw = 'candidate:1 1 udp 2122260223 192.168.1.10 50000 typ host\r\na=ice-ufrag:abcd\r\na=ice-pwd:secretpwd\r\na=fingerprint:sha-256 AA:BB:CC\r\nIP=203.0.113.99 v6=2001:db8::1 token=abc123 sid=deadbeef reqId=1234 peer=777 path=C:\\Users\\alice\\AppData payload=' + 'A'.repeat(64) + ' version V1.1.2 stun:stun.cloudflare.com:3478';
const red = NC.redactSensitive(raw);
check('脱敏移除 IPv4/IPv6', !/192\.168\.1\.10|203\.0\.113\.99|2001:db8::1/.test(red), red);
check('脱敏移除 SDP 候选/ufrag/pwd/fingerprint', !/secretpwd|abcd|AA:BB:CC|candidate:1 1/.test(red));
check('脱敏移除 token/sid/reqId/peer 与长载荷', !/abc123|deadbeef|1234|777|A{64}/.test(red));
check('脱敏隐藏用户名目录', !/alice/.test(red));
check('脱敏保留版本号与 STUN 域名', /V1\.1\.2/.test(red) && /stun\.cloudflare\.com/.test(red));

console.log('\nSUMMARY: PASS=' + pass + ' FAIL=' + fail);
if (fail) { console.error('FAILED:\n' + fails.join('\n')); process.exit(1); }
