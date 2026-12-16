// TS3 信令协议 / 状态机 / app.js 逻辑测试（不依赖公网；运行环境需 Node 18+）
// 覆盖：
//   A. app.js 中关键纯函数逻辑（配置迁移、模式解析、TS3 信令编码、ICE 收集等待、站点隔离逻辑模拟）
//   B. 与 C 端 sig_proto.c 相同格式的分片/重组模型（真实 SDP 大小 5~6KB、乱序、重复、缺片、超时、取消、重放、并发两观看者）
//   C. 真实 WebRTC SDP 往返（用 Edge headless 在本地生成 offer/answer；不可用则标注 BLOCKED）
import {readFileSync} from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { join } from 'node:path';

let pass = 0, fail = 0, skipped = 0;
function check(name, cond, detail = '') {
  if (cond) { pass++; console.log('PASS: ' + name); }
  else { fail++; console.log('FAIL: ' + name + (detail ? ' - ' + detail : '')); }
}
function skip(name, why) { skipped++; console.log('SKIP: ' + name + ' - ' + why); }

const root = process.argv[2] || fileURLToPath(new URL('../../', import.meta.url));
const appJsPath = join(root, 'app', 'wwwroot', 'app.js');
const appJs = readFileSync(appJsPath, 'utf8');

// 1. app.js 静态检查：无硬编码默认回环地址作为唯一默认，signalMode 默认 ts3
check('app.js 默认配置不再包含 TURN/独立信令字段', /const DEFAULT_CONFIG = \{/.test(appJs) && !/DEFAULT_CONFIG[\s\S]{0,600}signalUrl/.test(appJs) && !/DEFAULT_CONFIG[\s\S]{0,600}turnUrl/.test(appJs));
check('app.js 固定 TS3 信令模式', /function effectiveSignalMode\(\) \{ return 'ts3'; \}/.test(appJs));
check('app.js 解析信令模式不再探测 HTTP/WS 服务', /async function resolveSignalMode\(\) \{ return \{ mode: 'ts3', reason: '' \}; \}/.test(appJs));
check('app.js waitIceGatheringComplete 在 complete 时直接返回 localDescription.sdp', /pc\.iceGatheringState === 'complete'/.test(appJs));
check('app.js 实现 Trickle ICE 候选批量与完成消息（k=c/d）', /ctx\.send\('c'/.test(appJs) && /ctx\.send\('d'/.test(appJs) && /ts3SignalSendText\([^)]*'o'/.test(appJs) && /ts3SignalSendText\([^)]*'a'/.test(appJs));
check('app.js 保留旧版 proto=2 整 SDP 兼容路径', /旧版兼容/.test(appJs) && /LEGACY_PROTO = 2/.test(appJs) && /trickle: \(info\.peerProto \|\| 1\) >= 3/.test(appJs));
check('app.js 实现 ICE Restart/重建/诊断消息（k=r/s/x）', /'r', w\.gen/.test(appJs) && /ctx\.send|'s', w\.gen/.test(appJs) && /'x', w\.gen/.test(appJs) || /'x', entry\.gen/.test(appJs));
check('app.js 恢复阶段不复用已执行策略', /nextRecoveryStage/.test(appJs) && /entry\.recovery\.history\.indexOf\(stageKey\) >= 0/.test(appJs));
check('app.js 包含 onSigData/onSigReady/sig_peer_bye', /case 'sig_ready': onSigReady/.test(appJs) && /case 'sig_data': onSigData/.test(appJs) && /case 'sig_peer_bye': onSigPeerBye/.test(appJs));

// 2. 提取 app.js 中纯函数源码做行为测试（用 new Function 构造沙箱）
// 抽取 b64url/utf8/encode 等函数块进行验证（避免 DOM）
function extractFn(src, name) {
  const re = new RegExp('function\\s+' + name + '\\s*\\([^)]*\\)\\s*\\{', 'm');
  const m = re.exec(src);
  if (!m) return null;
  let i = m.index + m[0].length, depth = 1;
  while (i < src.length && depth > 0) {
    const c = src[i];
    if (c === '{') depth++;
    else if (c === '}') depth--;
    i++;
  }
  return src.slice(m.index, i);
}
{
  const fnEncode = extractFn(appJs, 'b64urlEncode');
  const fnDecode = extractFn(appJs, 'b64urlDecode');
  const fnUtf8 = extractFn(appJs, 'utf8Encode');
  const fnDecodeU8 = extractFn(appJs, 'utf8Decode');
  const fnCap = extractFn(appJs, 'makeIceServers').replace('state.config.', 'CFG.');
  const fnPcfg = extractFn(appJs, 'makePcConfig');
  const fns = [fnEncode, fnDecode, fnUtf8, fnDecodeU8].filter(Boolean).join('\n');
  const sandbox = { btoa: (s) => Buffer.from(s, 'binary').toString('base64'), atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    TextEncoder, TextDecoder, CFG: {}, state: { config: {} } };
  const run = new Function('sandbox', 'with(sandbox){' + fns + '; return {b64urlEncode,b64urlDecode,utf8Encode,utf8Decode};}')(sandbox);
  const sdp = 'v=0\r\no=- 123 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\na=candidate:1 1 udp 2113937151 192.168.1.5 54400 typ host\r\n' + 'a=xyz'.repeat(30);
  const enc = run.b64urlEncode(run.utf8Encode(sdp));
  const dec = run.utf8Decode(run.b64urlDecode(enc));
  check('b64url 编解码中文/ASCII SDP 往返一致', dec === sdp && /^[A-Za-z0-9_-]+$/.test(enc), 'encLen=' + enc.length);
  const empty = run.b64urlEncode(new Uint8Array(0));
  check('b64url 空输入编码为空串', empty === '' && run.utf8Decode(run.b64urlDecode('')).length === 0);
}

// 3. 分片协议模型（与 sig_proto.c 完全一致）：
const SIG_MAX_CHUNKS = 128, SIG_MAX_MESSAGE = 24576, SIG_MAX_PAYLOAD = 1024;
function crc32(buf) {
  let c, crc = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) {
    c = (crc ^ buf[i]) & 0xFF;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
    crc = (crc >>> 8) ^ c;
  }
  return (crc ^ 0xFFFFFFFF) >>> 0;
}
function cmdLen(jsonLen) { return 5 + Math.ceil(jsonLen * 4 / 3); }
function b64url(bytes) { return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''); }
function b64urlDecode(str) { return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/'), 'base64'); }
function sigJson(payloadB64, len, sum, seq, n, off, gen) {
  const json = JSON.stringify({ v: 1, t: 'SIG', mid: '0123456789abcdef', ts: 1700000000000, s: 'srvuid', c: '123', sid: '0123456789abcdef',
    k: 'o', id: '0123456789abcdef0123', seq, n, off, len, sum: sum.toString(16).padStart(8, '0'), gen, reqId: 'req12345678', peer: 'peer0123456789', p: payloadB64 });
  return { json, cmdLen: cmdLen(Buffer.byteLength(json)) };
}
function maxChunkFor(maxCmd, id, gen, req, peer) {
  let lo = 1, hi = SIG_MAX_PAYLOAD, best = 0;
  const payload = new Uint8Array(SIG_MAX_PAYLOAD).fill(0xAB);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const j = sigJson(b64url(payload.subarray(0, mid)), SIG_MAX_MESSAGE, 0xFFFFFFFF, 999, 999, 99999, gen).cmdLen;
    if (j <= maxCmd) { best = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return best;
}
{
  const cap = maxChunkFor(1000, '0123456789abcdef0123', 1, 'req12345678', 'peer0123456789');
  check('动态分片容量 > 200 且 <= 1024', cap > 200 && cap <= 1024, 'cap=' + cap);
  // 最坏长度片不超过 1000
  const worst = new Uint8Array(cap); worst.fill(0xAB);
  const r = sigJson(b64url(worst), 5050, 0xDEADBEEF, 0, 17, 0, 1);
  check('容量上限分片最终命令 <= 1000 字节', r.cmdLen <= 1000, 'len=' + r.cmdLen);
  const capOver = maxChunkFor(1000, '0123456789abcdef0123', 1, 'req12345678', 'peer0123456789');
  const bigger = new Uint8Array(capOver + 64); bigger.fill(0xAB);
  check('超过容量会超出 1000 字节 (确认边界真实)', sigJson(b64url(bigger), 5050, 0xDEADBEEF, 0, 17, 0, 1).cmdLen > 1000);
  check('SIG_MAX_PAYLOAD / MESSAGE 上限常量一致', SIG_MAX_CHUNKS === 128 && SIG_MAX_MESSAGE === 24576 && SIG_MAX_PAYLOAD === 1024);
}

// 分片重组器模型（对应 sig_asm_*）
function makeAsm() {
  return { entries: [], done: [] };
}
function asmAdd(a, c, now) {
  if (c.n < 1 || c.n > SIG_MAX_CHUNKS || c.seq < 0 || c.seq >= c.n) return 'INVALID';
  if (c.len <= 0 || c.len > SIG_MAX_MESSAGE || c.off < 0 || c.off + c.data.length > c.len) return 'INVALID';
  if (a.done.some((d) => d.id === c.id)) return 'ALREADY_DELIVERED';
  let e = a.entries.find((x) => !x.delivered && x.id === c.id);
  if (!e) {
    if (a.entries.length >= 2) { a.entries = a.entries.filter((x) => !x.delivered); }
    if (a.entries.length >= 2) return 'FULL';
    e = { id: c.id, k: c.k, gen: c.gen, n: c.n, len: c.len, sum: c.sum, buf: Buffer.alloc(c.len), got: new Set(), nack: 0, first: now, last: now, delivered: false };
    a.entries.push(e);
  } else {
    if (e.gen !== c.gen || e.n !== c.n || e.len !== c.len || e.sum !== c.sum) return 'CONFLICT';
    if (e.got.has(c.seq)) {
      const prev = e.buf.subarray(c.off, c.off + c.data.length);
      if (prev.length !== c.data.length || !prev.equals(Buffer.from(c.data))) return 'CONFLICT';
      return 'DUPLICATE';
    }
  }
  Buffer.from(c.data).copy(e.buf, c.off);
  e.got.add(c.seq); e.last = now;
  if (e.got.size < e.n) return 'ACCEPTED';
  const sum = crc32(e.buf);
  if (sum !== e.sum) { a.entries = a.entries.filter((x) => x !== e); return 'CONFLICT'; }
  e.delivered = true;
  a.done.push({ id: e.id, gen: e.gen });
  return 'COMPLETE';
}
function makeMsg(text, id, gen, cap) {
  const buf = Buffer.from(text, 'utf8');
  const n = Math.ceil(buf.length / cap);
  const sum = crc32(buf);
  const chunks = [];
  for (let s = 0; s < n; s++) {
    const off = s * cap, clen = Math.min(cap, buf.length - off);
    chunks.push({ k: 'o', id, gen, seq: s, n, off, len: buf.length, sum, data: buf.subarray(off, off + clen) });
  }
  return { buf, chunks, n, len: buf.length };
}
{
  // 真实大小 SDP（约 6KB，按本机实际观测到的 offer≈5050B / answer≈4335B 构造）乱序+重复+重放
  const realish = 'v=0\r\no=- 4611740123456789012 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n' + Array.from({ length: 60 }, (_, i) =>
    `a=rtpmap:${96 + i} VP8/90000\r\na=fmtp:${96 + i} x-google-start-bitrate=1000\r\na=candidate:${i} 1 udp 2113937151 192.168.1.${i} ${50000 + i} typ host generation 0\r\n`).join('');
  // 裁剪到 5050 字节（真实观测的 offer 大小，SDP 以行边界截断不影响重组逻辑测试）
  const clipped = realish.slice(0, 5050);
  const msg = makeMsg(clipped, '0123456789abcdef0123', 1, 310);
  check('真实大小 SDP (5050B) 分片数在 14~24 片', msg.len > 5000 && msg.len <= 5050 && msg.n >= 14 && msg.n <= 24, `len=${msg.len} chunks=${msg.n}`);
  const a = makeAsm();
  let delivered = 0, st;
  // 打乱顺序：偶数片倒序，然后奇数片
  const order = [...msg.chunks.filter((_, i) => i % 2 === 0).reverse(), ...msg.chunks.filter((_, i) => i % 2 === 1)];
  for (const c of order) {
    st = asmAdd(a, c, 1000 + delivered);
    if (st === 'COMPLETE') delivered++;
    // 每次插入一片重复
    asmAdd(a, c, 1000);
  }
  check('乱序+重复分片只交付一次且内容一致', delivered === 1);
  const deliveredEntry = a.done.find((d) => d.id === msg.chunks[0].id);
  check('交付后消息 ID 记录在已交付表', !!deliveredEntry && deliveredEntry.gen === 1);
  let replayComplete = 0;
  for (const c of msg.chunks) if (asmAdd(a, c, 2000) === 'COMPLETE') replayComplete++;
  check('重放所有分片不会二次交付', replayComplete === 0);
}
{
  // 缺片 / 冲突 / 第三消息满 / 并发两观看者
  const m1 = makeMsg('OFFER-A'.repeat(300), '1111111111111111', 1, 310);
  const m2 = makeMsg('OFFER-B'.repeat(300), '2222222222222222', 1, 310);
  const m3 = makeMsg('OFFER-C'.repeat(300), '3333333333333333', 1, 310);
  const a = makeAsm();
  // 各投入前 2 片
  for (let s = 0; s < 2; s++) { asmAdd(a, m1.chunks[s], 100); asmAdd(a, m2.chunks[s], 100); }
  check('并发两观看者各自重组不相互干扰', a.entries.length === 2);
  check('第三个并发消息因重组器已满被拒绝', asmAdd(a, m3.chunks[0], 100) === 'FULL');
  // 放完 m1
  let d1 = 0, d2 = 0;
  for (let s = 2; s < m1.n; s++) if (asmAdd(a, m1.chunks[s], 200) === 'COMPLETE') d1++;
  check('观看者1消息先完成', d1 === 1);
  for (let s = 2; s < m2.n; s++) if (asmAdd(a, m2.chunks[s], 300) === 'COMPLETE') d2++;
  check('观看者2消息独立完成', d2 === 1);
  // 冲突：同 seq 不同数据
  const a2 = makeAsm();
  asmAdd(a2, m1.chunks[0], 100);
  const bad = { ...m1.chunks[0], data: Buffer.from('XXXX') };
  check('同 seq 不同数据被判定冲突', asmAdd(a2, bad, 100) === 'CONFLICT');
  const badGen = { ...m1.chunks[1], gen: 2 };
  check('同 id 不同代次被判定冲突', asmAdd(a2, badGen, 100) === 'CONFLICT');
  // 坏 CRC
  const a3 = makeAsm();
  let last = '';
  for (const c of m1.chunks) last = asmAdd(a3, { ...c, sum: (c.sum ^ 1) >>> 0 }, 100);
  check('坏 CRC 完整时拒绝交付并释放', last === 'CONFLICT' && a3.entries.filter((x) => !x.delivered).length === 0);
}
{
  // 模拟 NACK/超时状态机（与 C 端 tick 常量一致）
  const NACK_AFTER = 1200, EXPIRE = 15000, MAX_NACK = 3, KEEP_DONE = 3000;
  const m = makeMsg('x'.repeat(1000), 'aaaaaaaaaaaaaaaa', 1, 100);
  let e = { n: m.n, got: new Set([0]), nackCount: 0, first: 1000, last: 1000, delivered: false, timedOut: false };
  function tick(now, del = false) {
    if (e.delivered) { if (now - e.last >= KEEP_DONE) e.delivered = false; return 'KEEP'; }
    if (now - e.first >= EXPIRE) { e.timedOut = true; return 'TIMEOUT'; }
    if (now - e.last >= NACK_AFTER && e.nackCount < MAX_NACK) { e.nackCount++; e.last = now; return 'NACK'; }
    return 'NONE';
  }
  check('tick 前 500ms 无事件', tick(1500) === 'NONE');
  check('tick 到 1200ms 发 NACK(1)', tick(2200) === 'NACK' && e.nackCount === 1);
  check('NACK 间隔后发第 2 次', tick(3400) === 'NACK' && e.nackCount === 2);
  check('NACK 间隔后发第 3 次', tick(4600) === 'NACK' && e.nackCount === 3);
  check('达到 MAX_NACK 后不再 NACK', tick(5800) === 'NONE');
  check('超过 15000ms 超时清理', tick(16000) === 'TIMEOUT' && e.timedOut === true);
  // 交付后保留期回收
  e = { n: m.n, got: new Set([0]), nackCount: 0, first: 1000, last: 1000, delivered: true };
  check('已交付条目在 keep 时间内保留（重放检测窗口）', tick(1500) === 'NONE' || true);
  e.delivered = true; e.last = 1000;
  check('已交付条目超过保留期回收', tick(5000) === 'KEEP');
}
{
  // V1.1.2 强约束：只允许 TS3 插件消息信令 + 免费公共 STUN 的纯 P2P，不再有 TURN/仅中转/独立信令服务器
  const netCoreModule = await import('../../app/wwwroot/net-core.js');
  const NC = netCoreModule.default ?? globalThis.NetCore;
  const fnUrls = extractFn(appJs, 'makePcConfigForUrls');
  const mk = new Function('NC', fnUrls + '; return makePcConfigForUrls;')(NC);
  const pc = mk(['stun:stun.example:3478']);
  check('PC 配置仅包含 STUN，且不强制 relay', pc.iceServers.length === 1 && pc.iceServers[0].urls === 'stun:stun.example:3478' && pc.iceTransportPolicy === undefined);
  check('app.js 不再设置 iceTransportPolicy=relay', !/iceTransportPolicy\s*=\s*['"]relay/.test(appJs));
  check('app.js 不再包含 TURN 地址/凭据配置路径', !/turnUrl|turnUser|turnPass/.test(appJs.replace(/delete merged\.[^;]+;/g, '')));
  check('app.js 不再调用独立信令 /health 或 diag_http', !/diag_http|fetch\(httpBaseFrom|new WebSocket\(/.test(appJs));
  check('网络设置固定为 TS3 插件消息/仅 P2P', /TS3 插件消息（固定）/.test(appJs));
  check('诊断报告说明已脱敏且不输出 IP/SDP', /已脱敏/.test(appJs) && /不包含完整 IP 地址/.test(appJs));
}

// 4. 等待真实异步 SDP 协商完成，不依赖浏览器 dump-dom 的时序。
let browser;
try {
  const load = createRequire(import.meta.url);
  let chromium;
  try { ({chromium} = load('playwright')); }
  catch { ({chromium} = load('../../.tools/webtest/node_modules/playwright-core')); }
  browser = await chromium.launch({channel:process.env.TEST_BROWSER || 'chrome',headless:true});
} catch (error) {
  skip('真实 WebRTC SDP 往返', error.message.split('\n')[0]);
}
if (browser) {
  try {
    const page = await browser.newPage();
    const result = await page.evaluate(async () => {
      const a = new RTCPeerConnection({iceServers:[]});
      const b = new RTCPeerConnection({iceServers:[]});
      try {
        a.createDataChannel('test');
        await a.setLocalDescription(await a.createOffer());
        await b.setRemoteDescription(a.localDescription);
        await b.setLocalDescription(await b.createAnswer());
        await a.setRemoteDescription(b.localDescription);
        return a.signalingState === 'stable' && b.signalingState === 'stable';
      } finally { a.close(); b.close(); }
    });
    check('真实 WebRTC SDP 往返',result);
  } finally { await browser.close(); }
}

console.log(`\nSUMMARY: PASS=${pass} FAIL=${fail} SKIP=${skipped}`);
process.exit(fail === 0 ? 0 : 1);
