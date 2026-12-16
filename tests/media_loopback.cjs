/* V1.2.1 真实 WebRTC 回归（本机 Chrome headless + 模拟 TS3 插件桥；不是跨公网测试）
 * 覆盖：
 *  A. Trickle ICE：SDP 立即发送、候选批量增量、候选乱序/重复、ICE_COMPLETE、真实视频帧
 *  B. 媒体恢复：ICE Restart（真实 iceRestart offer/answer）-> 重建 PeerConnection + 备用 STUN 组合；不重复阶段
 *  C. 信令重同步：OFFER 超时后重新请求，重试成功后手动申请和批准
 *  D. 新观看者 ← 旧版整 SDP 共享者（拒绝 proto=2）
 *  E. 新共享者 → 旧版整 SDP 观看者（拒绝 proto=2）
 * 本机回环仅验证代码链路，不代表跨公网/NAT 穿透成功率。
 */
const path = require('node:path');
const fs = require('node:fs');
const assert = require('node:assert/strict');
function loadPlaywright() {
  try { return require('playwright'); } catch (e) {
    const p = path.join(__dirname, '..', '.tools', 'webtest', 'node_modules', 'playwright-core');
    return require(p);
  }
}
const { chromium } = loadPlaywright();
const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..', 'app', 'wwwroot'));
const CHROME = process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
const SID = 'session-test';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64url = (text) => Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const UI_EXPORT = '  window.ui={state,onSigReady,onSigData,onWatchResult,onIncomingWatch,onIncomingCancel,onSigPeerBye,onSigFailed,showView,stopWatching,stopSharing,resolveSignalMode,startWatch,runNetworkDetection,detectStunNodes,prepareNetwork,selectStunUrls,diagTextReport,onTs3State,rejectWatch,onWatchLost}; function init() {';

async function makeAppPage(browser, errors, role) {
  const page = await browser.newPage();
  page.setDefaultTimeout(12000);
  page.on('pageerror', (err) => errors.push(role + ': ' + err.message));
  page.on('console', (msg) => { if (msg.type() === 'error') errors.push(role + ' console: ' + msg.text()); });
  await page.route('**/*', (route) => {
    const u = new URL(route.request().url());
    if (u.origin !== 'https://ui.test') return route.abort();
    const rel = u.pathname === '/' ? 'index.html' : u.pathname.replace(/^\//, '');
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT) || !fs.existsSync(file)) return route.fulfill({ status: 404, body: '' });
    if (file.endsWith('app.js')) {
      const src = fs.readFileSync(file, 'utf8');
      if (!src.includes('  function init() {')) return route.fulfill({ status: 500, body: 'init not found' });
      return route.fulfill({ contentType: 'application/javascript', body: src.replace('  function init() {', UI_EXPORT) });
    }
    return route.fulfill({ path: file });
  });
  await page.addInitScript(() => {
    window.pipeOut = [];
    window.chrome.webview = {
      addEventListener() {},
      postMessage(raw) {
        let m; try { m = JSON.parse(raw); } catch (e) { return; }
        if (m && m.type === 'pipe' && m.message) window.pipeOut.push(m.message);
      }
    };
  });
  await page.goto('https://ui.test/index.html');
  await page.evaluate(() => {
    const NC = window.NetCore;
    ui.state.config.stunServers = [];
    ui.state.config.autoAccept = true;
    ui.state.config.connectTimeoutSec = 12;
    ui.state.ts3.connections = [{ sch: 1, channelId: 2, status: 'connected', serverName: 'srv', channelName: 'chn', selfUid: 'peer-uid', selfName: 'Peer', selfId: 2, members: [{id:2,uid:'viewer-uid-1'}] }];
    ui.state.activeSch = 1;
    ui.state.ts3.shares = [];
    // 单元/回环测试隔离外网 STUN：禁用 STUN 节点选择，仅用本机 host 候选；真实 STUN 在独立实测中验证
    ui.state.net.lastDetectAt = Date.now();
    ui.state.net.lastResult = { at: Date.now(), scope: 'test', healthy: 1, total: 1, nodes: [] };
    ui.state.net.health = NC.newHealth();
    ui.state.net.health['stun:stun.l.google.com:19302'] = { ok: true, srflx4: 1, srflx6: 0, cooldownUntil: 0, lastMs: 20, lastOk: Date.now() };
    NC.selectStunServers = () => [];
  });
  return page;
}

async function setupHostCanvas(host) {
  await host.evaluate((sid) => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 360;
    const g = c.getContext('2d'); let n = 0;
    window.draw = setInterval(() => {
      n = (n + 7) % 360;
      g.fillStyle = 'hsl(' + n + ' 80% 40%)'; g.fillRect(0, 0, 640, 360);
      g.fillStyle = '#fff'; g.fillRect((n * 3) % 600, 60, 40, 40);
    }, 33);
    const stream = c.captureStream(30);
    const sh = ui.state.share;
    Object.assign(sh, {
      stream, videoTrack: stream.getVideoTracks()[0], audioTrack: null, phase: 'active', mode: 'ts3',
      sch: 1, channelId: 2, sid, title: 'test', startedAt: Date.now(), gen: 1,
      preset: { id: 'standard', name: '标准', width: 640, height: 360, fps: 30, maxKbps: 2500 }
    });
    sh.viewers = new Map(); sh.admitted = new Map(); sh.removed = new Set(); sh.granted = new Set(); sh.removedUids = new Set();
  }, SID);
}

function decodeSigPayload(m) {
  try { return Buffer.from(String(m.p).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'); } catch (e) { return ''; }
}

function makeBridge(host, viewer, opts = {}) {
  const b = Object.assign({
    orders: { host: [], viewer: [] },
    actions: { hostR: [], viewerR: [] },
    candBatch: null, hostFullOffers: [], viewerAnswers: [],
    decisions: 0, requests: 0, heldHostCand: [], holdHostCandidates: false, dropHostOffers: false, droppedOffers: 0,
    incomingProto: 3, acceptProto: 3, // 模拟旧版对端时覆盖
    onHostSig: opts.onHostSig || null, onViewerSig: opts.onViewerSig || null,
    onWatchRequest: opts.onWatchRequest || null, onHostDecision: opts.onHostDecision || null,
  }, opts);
  async function deliverToViewer(m) {
    await viewer.evaluate((x) => ui.onSigData(x), { type: 'sig_data', sch: m.sch, sid: SID, reqId: m.reqId, peer: m.peer, gen: m.gen, k: m.k, id: m.id, len: m.len, p: m.p });
  }
  async function deliverToHost(m) {
    await host.evaluate((x) => ui.onSigData(x), { type: 'sig_data', sch: m.sch, sid: SID, reqId: m.reqId, peer: m.peer, gen: m.gen, k: m.k, id: m.id, len: m.len, p: m.p });
  }
  b.releaseHeldHostCandidates = async (reverse = true, duplicate = true) => {
    const arr = b.heldHostCand.splice(0);
    if (reverse) arr.reverse();
    for (const m of arr) {
      await deliverToViewer(m);
      if (duplicate) await deliverToViewer(m);
    }
    return arr.length;
  };
  b.drainOnce = async () => {
    const hm = await host.evaluate(() => window.pipeOut.splice(0));
    const vm = await viewer.evaluate(() => window.pipeOut.splice(0));
    let handled = 0;
    for (const m of hm) {
      if (!m) continue;
      if (m.type === 'sig_send') {
        b.orders.host.push({ k: m.k, gen: m.gen });
        const body = decodeSigPayload(m);
        if (m.k === 'c' && b.candBatch == null) { try { b.candBatch = JSON.parse(body); } catch (e) {} }
        if (m.k === 'o' && /a=candidate:/.test(body)) b.hostFullOffers.push(body);
        if (b.onHostSig && await b.onHostSig(m, body)) { handled++; continue; }
        if (m.k === 'c' && b.holdHostCandidates) { b.heldHostCand.push(m); handled++; continue; }
        if (m.k === 'o' && b.dropHostOffers) { b.droppedOffers++; handled++; continue; }
        await deliverToViewer(m); handled++;
      } else if (m.type === 'watch_decision') {
        b.decisions++;
        if (m.accept) {
          if (b.onHostDecision) await b.onHostDecision(m);
          await viewer.evaluate((d) => ui.onWatchResult({ reqId: d.reqId, sid: d.sid, accepted: true, mode: 'ts3', gen: d.gen, proto: d.b_acceptProto }), { ...m, b_acceptProto: b.acceptProto });
          await host.evaluate((d) => ui.onSigReady({ sch: d.sch, sid: d.sid, reqId: d.reqId, peer: d.peer, gen: d.gen }), m);
          handled++;
        }
      } else if (m.type === 'sig_ctrl' && m.ctrl === 'bye') {
        await viewer.evaluate((x) => ui.onSigPeerBye({ role: 2, ...x }), { sch: m.sch, sid: m.sid, reqId: m.reqId, peer: m.peer }); handled++;
      }
    }
    for (const m of vm) {
      if (!m) continue;
      if (m.type === 'watch_request') {
        b.requests++;
        if (b.onWatchRequest) { await b.onWatchRequest(m); handled++; continue; }
        await host.evaluate((x) => ui.onIncomingWatch({ sch: x.w.sch, sid: x.w.sid, reqId: x.w.reqId, peer: x.w.peer, fromName: 'Viewer', fromUid: 'viewer-uid-1', fromClientId: 2, proto: x.proto }), { w: m, proto: b.incomingProto });
        handled++;
      } else if (m.type === 'sig_send') {
        b.orders.viewer.push({ k: m.k, gen: m.gen });
        const body = decodeSigPayload(m);
        if (m.k === 'r') { try { const o = JSON.parse(body); b.actions.viewerR.push(o); } catch (e) {} }
        if (m.k === 'a' && /a=candidate:/.test(body)) b.viewerAnswers.push(body);
        if (b.onViewerSig && await b.onViewerSig(m, body)) { handled++; continue; }
        await deliverToHost(m); handled++;
      } else if (m.type === 'sig_ctrl' && m.ctrl === 'bye') {
        await host.evaluate((x) => ui.onSigPeerBye({ role: 1, ...x }), { sch: m.sch, sid: m.sid, reqId: m.reqId, peer: m.peer }); handled++;
      } else if (m.type === 'watch_stop') {
        await host.evaluate((x) => ui.onIncomingCancel(x), { sch: m.sch, sid: m.sid, peer: m.peer }); handled++;
      }
    }
    return handled;
  };
  b.pumpFor = async (ms) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { await b.drainOnce(); await sleep(20); } };
  b.pumpUntil = async (cond, label, timeout = 16000) => {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      await b.drainOnce();
      if (await cond()) return;
      await sleep(20);
    }
    if (process.env.DEBUG_BRIDGE) for (const p of [host,viewer]) console.log('events', await p.evaluate(()=>ui.state.diag.events.slice(-10).map(e=>e.kind+' '+e.detail)));
    throw new Error('pumpUntil 超时: ' + label);
  };
  return b;
}

async function startWatching(viewer, sid, hostUid) {
  await viewer.evaluate(({ sid, hostUid }) => {
    ui.startWatch({ sch: 1, sid, clientUid: hostUid || 'host-uid', clientName: 'Host', clientId: 1, channelId: 2 });
  }, { sid, hostUid });
}
const watchState = (page) => page.evaluate(() => {
  const w = ui.state.watch;
  return {
    phase: w.phase, trickle: w.trickle, proto: w.peerProto, gen: w.gen, history: (w.recovery.history || []).slice(),
    current: w.recovery.current ? { key: w.recovery.current.key, action: w.recovery.current.action, applied: !!w.recovery.current.applied } : null,
    hasPc: !!w.pc, pcState: w.pc ? w.pc.connectionState : null, videoWidth: (document.querySelector('#remote-video') || {}).videoWidth || 0,
    frames: w.lastInbound ? w.lastInbound.framesDecoded : 0, started: !!w.startedThisPc, error: w.error, final: w.finalDiag ? w.finalDiag.code : null, reqId: w.reqId, peerId: w.peerId
  };
});
const frameCount = (viewer) => viewer.evaluate(async () => {
  const w = ui.state.watch; if (!w.pc) return -1;
  const stats = await w.pc.getStats(); let n = -1;
  stats.forEach((r) => { if (r.type === 'inbound-rtp' && (r.kind === 'video' || r.mediaType === 'video')) n = r.framesDecoded || 0; });
  return n;
});

async function approve(bridge, host, viewer) {
  await bridge.pumpUntil(() => viewer.evaluate(() => ui.state.watch.access === 'ready'), 'ready without media');
  assert(await host.evaluate(() => !ui.state.incoming.length && [...ui.state.share.viewers.values()].every(e=>e.pc.getSenders().every(s=>!s.track))));
  await viewer.click('#btn-player-apply');
  await bridge.pumpUntil(() => host.evaluate(() => ui.state.incoming.length === 1), 'manual application');
  assert(await host.evaluate(() => [...ui.state.share.viewers.values()].every(e=>e.pc.getSenders().every(s=>!s.track))));
  await host.click('#btn-incoming-accept');
}
async function scenarioAandB(browser, errors) {
  const host = await makeAppPage(browser, errors, 'host');
  const viewer = await makeAppPage(browser, errors, 'viewer');
  await setupHostCanvas(host);
  const bridge = makeBridge(host, viewer);
  bridge.holdHostCandidates = true;
  await startWatching(viewer, SID);
  await bridge.pumpUntil(async () => bridge.orders.viewer.some((x) => x.k === 'a'), 'viewer answer sent');
  await bridge.pumpUntil(async () => bridge.heldHostCand.length > 0, 'host candidate batches queued for reorder test');
  const held = await bridge.releaseHeldHostCandidates(true, true);
  bridge.holdHostCandidates = false;
  await approve(bridge,host,viewer);
  await bridge.pumpUntil(async () => {
    const ws = await watchState(viewer); return ws.phase === 'watching' && ws.videoWidth > 0;
  }, 'trickle watching');
  await bridge.pumpFor(1600);
  // 等 ICE_COMPLETE
  await bridge.pumpUntil(async () => bridge.orders.host.some((x) => x.k === 'd') && bridge.orders.viewer.some((x) => x.k === 'd'), 'ICE_COMPLETE both sides');
  const ws = await watchState(viewer);
  const hs = await host.evaluate(() => { const sh = ui.state.share; const e = sh.viewers.values().next().value; return { n: sh.viewers.size, trickle: e.trickle, proto: e.proto, gen: e.gen, state: e.pc ? e.pc.connectionState : e.state, history: e.recovery.history.slice() }; });
  assert.equal(hs.n, 1); assert.equal(hs.trickle, true); assert.equal(hs.proto, 3); assert.equal(ws.trickle, true); assert.equal(ws.proto, 3);
  const hostKs = bridge.orders.host.map((x) => x.k);
  const viewerKs = bridge.orders.viewer.map((x) => x.k);
  assert(hostKs.indexOf('o') >= 0 && hostKs.indexOf('c') > hostKs.indexOf('o'), 'OFFER before candidates: ' + hostKs.join(','));
  assert(viewerKs.indexOf('a') >= 0 && viewerKs.indexOf('c') > viewerKs.indexOf('a'), 'ANSWER before candidates: ' + viewerKs.join(','));
  assert(bridge.candBatch && Array.isArray(bridge.candBatch.cands) && bridge.candBatch.cands.length <= 8 && bridge.candBatch.cands.length > 0, 'candidate batch format');
  assert(!JSON.stringify(bridge.candBatch).includes('v=0'), 'candidate batch carries no SDP');
  assert(held > 0, 'held host candidate batches re-ordered/duplicated');
  const f1 = await frameCount(viewer); await sleep(900); const f2 = await frameCount(viewer);
  assert(f2 > f1 && f2 > 0, `decoded frames should increase: ${f1} -> ${f2}`);
  const report = await viewer.evaluate(() => ui.diagTextReport());
  assert(/加载|Trickle ICE|Trickle/.test(report) || /Trickle ICE/.test(report), 'report mentions Trickle');
  assert(!/candidate:|ice-ufrag|ice-pwd|a=fingerprint/.test(report), 'report has no SDP/candidate secrets');
  assert(!/\.local\b/.test(report), 'report does not include mDNS candidate addresses');
  assert(!/viewer-uid-1|session-test/.test(report), 'report excludes uid/sid');
  console.log('PASS A: real Trickle ICE, batched/reordered/duplicated candidates, ICE_COMPLETE, video frames', f1, '->', f2, 'held=' + held);
  if (process.env.DEBUG_BRIDGE) console.log('DBG A host:', bridge.orders.host.map((x) => x.k + ':' + x.gen).join(' '), '| viewer:', bridge.orders.viewer.map((x) => x.k + ':' + x.gen).join(' '), '| decisions', bridge.decisions, 'requests', bridge.requests);

  // ---- B1: 故障注入 ICE Restart（真实 iceRestart offer/answer），应恢复观看 ----
  assert(await host.evaluate(() => [...ui.state.share.viewers.values()][0].pc.getTransceivers().every(t => t.currentDirection === 'sendonly')));
  assert(await viewer.evaluate(() => ui.state.watch.pc.getTransceivers().every(t => t.currentDirection === 'recvonly')));
  const gen0 = ws.gen;
  await viewer.evaluate(() => ui.onWatchLost('故障注入：模拟 ICE 失败', 'ice'));
  await bridge.pumpUntil(async () => bridge.actions.viewerR.some((x) => x.action === 'restart_ice'), 'viewer requested restart_ice');
  await bridge.pumpUntil(async () => (await watchState(viewer)).phase === 'watching' && (await watchState(viewer)).history.length === 0 && (await watchState(viewer)).gen > gen0, 'recovered by ICE Restart');
  const ws2 = await watchState(viewer);
  assert(ws2.gen > gen0, 'generation increased after ICE restart');
  assert(ws2.history.length === 0, 'recovery history reset after first frame');
  const hostAfterRestart = await host.evaluate(() => { const e = ui.state.share.viewers.values().next().value; return { gen: e.gen, state: e.pc ? e.pc.connectionState : e.state }; });
  assert(hostAfterRestart.gen > gen0, 'host gen increased');
  assert.equal(hostAfterRestart.state, 'connected');
  // 画面在 ICE Restart 后继续有帧
  const f3 = await frameCount(viewer); await sleep(700); const f4 = await frameCount(viewer); assert(f4 > f3, 'frames continue after ICE restart');
  console.log('PASS B1: ICE Restart real renegotiation recovered playback, gen', gen0, '->', ws2.gen);
  if (process.env.DEBUG_BRIDGE) {
    console.log('DBG B1 host:', bridge.orders.host.map((x) => x.k + ':' + x.gen).join(' '), '| viewer:', bridge.orders.viewer.map((x) => x.k + ':' + x.gen).join(' '), '| hostGen', hostAfterRestart.gen, 'viewer history', JSON.stringify(ws2.history));
    console.log('DBG B1 actions:', JSON.stringify(bridge.actions.viewerR.map((a) => a.action + ':' + a.stageKey + ':g' + a.gen)));
    console.log('DBG B1 events:', JSON.stringify(await viewer.evaluate(() => ui.state.diag.events.map((e) => e.t + ' ' + e.kind + ' ' + e.detail))));
  }

  // ---- B2: 在 ICE Restart 已应用但未首帧前再次故障 -> 下一阶段必须是重建连接 + 备用 STUN 组合 ----
  await viewer.evaluate(() => {
    const w = ui.state.watch;
    // 在真实远端 OFFER 应用后、下一帧回调前注入一次失败，避免短轮询错过状态。
    const pc = w.pc;
    const apply = pc.setRemoteDescription.bind(pc);
    pc.setRemoteDescription = async (...args) => {
      await apply(...args);
      delete pc.setRemoteDescription;
      if (w.recovery.current?.action !== 'restart_ice' || !w.recovery.current.applied)
        throw new Error('故障注入阶段不匹配');
      window.__failedRestart = true;
      ui.onWatchLost('故障注入：ICE Restart 阶段失败', 'ice');
    };
    ui.onWatchLost('故障注入：再次 ICE 失败', 'ice');
  });
  await bridge.pumpUntil(async () => {
    const s = await watchState(viewer);
    return s.history.includes('ice_restart') && s.history.includes('rebuild_alternate');
  }, 'advance to rebuild_alternate');
  await approve(bridge,host,viewer);
  await bridge.pumpUntil(async () => {
    const s = await watchState(viewer); return s.phase === 'watching' && s.history.length === 0;
  }, 'recovered by rebuild');
  assert(await viewer.evaluate(() => window.__failedRestart), 'restart failure was injected');
  const ws3 = await watchState(viewer);
  assert(bridge.actions.viewerR.some((x) => x.action === 'rebuild'), 'rebuild action sent');
  assert(bridge.orders.host.some((x) => x.k === 'x'), 'CONNECTION_CLOSE (x) sent before rebuild');
  const hs3 = await host.evaluate(() => { const sh = ui.state.share; const e = sh.viewers.values().next().value; return { n: sh.viewers.size, gen: e.gen, pcState: e.pc ? e.pc.connectionState : e.state, streamLive: !!(sh.stream && sh.videoTrack && sh.videoTrack.readyState === 'live') }; });
  assert.equal(hs3.n, 1); assert.equal(hs3.pcState, 'connected'); assert(hs3.streamLive, 'capture track kept live during rebuild');
  assert(ws3.gen > ws2.gen, 'gen increased after rebuild');
  const f5 = await frameCount(viewer); await sleep(700); const f6 = await frameCount(viewer); assert(f6 > f5, 'frames continue after rebuild');
  console.log('PASS B2: recovery escalated to PC rebuild + alternate STUN profile, playback recovered, host capture kept live');

  // 清理
  await viewer.evaluate(() => ui.stopWatching({ notifyPlugin: true }));
  await bridge.pumpFor(400);
  await host.evaluate(() => { clearInterval(window.draw); ui.stopSharing(null, { skipPluginNotify: true }); });
  const cleaned = await host.evaluate(() => { const sh = ui.state.share; return { phase: sh.phase, viewers: sh.viewers.size, stream: !!sh.stream }; });
  assert.equal(cleaned.phase, 'idle'); assert.equal(cleaned.viewers, 0); assert.equal(cleaned.stream, false);
  const vClean = await viewer.evaluate(() => { const w = ui.state.watch; return { pc: !!w.pc, src: !!document.querySelector('#remote-video').srcObject, phase: w.phase }; });
  assert.equal(vClean.pc, false); assert.equal(vClean.src, false);
  await host.close(); await viewer.close();
  console.log('PASS cleanup: watching/sharing stops release PC/media tracks');
}

async function scenarioC_signalResync(browser, errors) {
  const host = await makeAppPage(browser, errors, 'hostC');
  const viewer = await makeAppPage(browser, errors, 'viewerC');
  await setupHostCanvas(host);
  await host.evaluate(() => { ui.state.config.autoAccept = false; });
  await viewer.evaluate(() => { ui.state.config.connectTimeoutSec = 5; });
  const bridge = makeBridge(host, viewer, { dropHostOffers: true });
  await startWatching(viewer, SID);
  await bridge.pumpUntil(async () => bridge.decisions === 1, 'host accepted');
  await bridge.pumpUntil(async () => bridge.droppedOffers >= 1, 'first OFFER dropped to force signal loss');
  await bridge.pumpUntil(async () => bridge.requests >= 2, 'viewer re-request after offer timeout', 46000);
  bridge.dropHostOffers = false;
  await approve(bridge,host,viewer);
  await bridge.pumpUntil(async () => (await watchState(viewer)).phase === 'watching', 'watching after signal resync', 12000);
  const pending = await host.evaluate(() => ui.state.incoming.length);
  assert.equal(pending, 0, 'reconnect must not prompt again after authorization');
  assert.equal(bridge.decisions, 2, 'host auto-approved second request');
  const ev = await viewer.evaluate(() => ui.state.diag.events.map((e) => e.kind).join(','));
  assert(/signal_resync/.test(ev), 'signal_resync event recorded');
  const w = await watchState(viewer);
  assert.equal(w.error, '');
  await viewer.evaluate(() => ui.stopWatching({ notifyPlugin: true }));
  await bridge.pumpFor(300);
  await host.evaluate(() => { clearInterval(window.draw); ui.stopSharing(null, { skipPluginNotify: true }); });
  await host.close(); await viewer.close();
  console.log('PASS C: OFFER timeout -> signal resync re-request; manual approval after resync');
}

async function scenarioD_newViewer_oldHost(browser, errors) {
  const viewer = await makeAppPage(browser, errors, 'viewerD');
  const oldHost = await browser.newPage();
  oldHost.on('pageerror', (e) => errors.push('oldHostD: ' + e.message));
  await oldHost.setContent('<html><body></body></html>');
  await viewer.evaluate((sid) => {
    ui.startWatch({ sch: 1, sid, clientUid: 'old-host-uid', clientName: 'OldHost', clientId: 1, channelId: 2 });
  }, 'legacy-session');
  // 捕获 viewer 的 watch_request 与 legacy answer
  const req = await viewer.evaluate(async () => {
    for (let i = 0; i < 200; i++) {
      const msgs = await (async () => window.pipeOut.splice(0))();
      const w = msgs.find((m) => m.type === 'watch_request');
      if (w) return w;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('no watch_request');
  });
  await viewer.evaluate((r) => ui.onWatchResult({ reqId: r.reqId, sid: 'legacy-session', accepted: true, mode: 'ts3', gen: 1, proto: 2 }), req);
  // 旧共享者：真实 WebRTC，等待收集完成后发送整 SDP（含候选）
  const offerSdp = await oldHost.evaluate(async () => {
    const c = document.createElement('canvas'); c.width = 640; c.height = 360; const g = c.getContext('2d'); let n = 0;
    window.draw = setInterval(() => { n = (n + 5) % 360; g.fillStyle = 'hsl(' + n + ' 80% 40%)'; g.fillRect(0, 0, 640, 360); g.fillStyle = '#fff'; g.fillRect((n * 2) % 600, 40, 30, 30); }, 40);
    const stream = c.captureStream(25);
    const pc = new RTCPeerConnection({ iceServers: [] });
    window.pc = pc; window.stream = stream;
    stream.getTracks().forEach((t) => pc.addTrack(t, stream));
    const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
    if (pc.iceGatheringState !== 'complete') {
      await new Promise((resolve) => {
        const t = setTimeout(resolve, 2500);
        const done = () => { if (pc.iceGatheringState === 'complete') { clearTimeout(t); pc.removeEventListener('icegatheringstatechange', done); resolve(); } };
        pc.addEventListener('icegatheringstatechange', done);
      });
    }
    return pc.localDescription.sdp;
  });
  assert(/a=candidate:/.test(offerSdp), 'old host full SDP has candidates');
  const deliver = (m) => viewer.evaluate((x) => ui.onSigData(x), m);
  await deliver({ type: 'sig_data', sch: 1, sid: 'legacy-session', reqId: req.reqId, peer: req.peer, gen: 1, k: 'o', id: 'legacy-o', len: offerSdp.length, p: b64url(offerSdp) });
  assert(await viewer.evaluate(()=>!ui.state.watch.target && !window.pipeOut.some(m=>m.k==='a')));
  await oldHost.evaluate(() => { clearInterval(window.draw); try { window.stream.getTracks().forEach((t) => t.stop()); window.pc.close(); } catch (e) {} });
  await viewer.close(); await oldHost.close();
  console.log('PASS D: legacy host denied');
}

async function scenarioE_newHost_oldViewer(browser, errors) {
  const host = await makeAppPage(browser, errors, 'hostE');
  await setupHostCanvas(host);
  const oldViewer = await browser.newPage();
  oldViewer.on('pageerror', (e) => errors.push('oldViewerE: ' + e.message));
  await oldViewer.setContent('<html><body></body></html>');
  // 触发 host onIncomingWatch(proto=2)：模拟旧版观看者插件
  await host.evaluate(() => {
    ui.onIncomingWatch({ sch: 1, sid: 'session-test', reqId: 'old-req-1', peer: 'old-peer-1', fromName: 'OldViewer', fromUid: 'old-viewer-uid', fromClientId: 3, proto: 2 });
  });
  assert(await host.evaluate(()=>window.pipeOut.some(m=>m.type==='watch_decision' && !m.accept) && !ui.state.share.viewers.size));
  await host.evaluate(()=>{clearInterval(window.draw);ui.stopSharing(null,{skipPluginNotify:true});});
  await host.close(); await oldViewer.close();
  console.log('PASS E: legacy viewer denied');
}

async function scenarioConsent(browser, errors) {
  const host = await makeAppPage(browser,errors,'hostF');
  const viewer = await makeAppPage(browser,errors,'viewerF');
  await setupHostCanvas(host);
  const bridge = makeBridge(host,viewer);
  await host.evaluate(() => ui.onIncomingWatch({sch:1,sid:'session-test',reqId:'wrong',peer:'wrong',fromUid:'other',fromClientId:2,proto:3}));
  assert(await host.evaluate(()=>window.pipeOut.splice(0).some(m=>m.type==='watch_decision' && !m.accept) && !ui.state.share.admitted.size));
  await startWatching(viewer,SID);
  await bridge.pumpUntil(()=>viewer.evaluate(()=>ui.state.watch.access==='ready'),'test ready');
  await viewer.click('#btn-player-apply');
  await bridge.pumpUntil(()=>host.evaluate(()=>ui.state.incoming.length===1),'pending');
  await host.click('#btn-incoming-reject');
  await bridge.pumpUntil(()=>viewer.evaluate(()=>!ui.state.watch.target),'rejected');
  assert(await host.evaluate(()=>!ui.state.share.viewers.size && !ui.state.incoming.length));
  await startWatching(viewer,SID);
  await approve(bridge,host,viewer);
  await bridge.pumpUntil(async ()=>(await watchState(viewer)).phase==='watching','approved again');
  assert(await host.evaluate(()=>{
    const e=[...ui.state.share.viewers.values()][0], pc=e.pc;
    ui.onTs3State({connections:[{...ui.state.ts3.connections[0],members:[]}]});
    return pc.connectionState==='closed' && !ui.state.share.viewers.size;
  }));
  await bridge.pumpUntil(()=>viewer.evaluate(()=>!ui.state.watch.target),'left channel');
  await host.evaluate(()=>{clearInterval(window.draw);ui.stopSharing(null,{skipPluginNotify:true});});
  await host.close(); await viewer.close();
  console.log('PASS F: wrong UID, rejection, fresh consent, channel departure');
}

(async () => {
  const errors = [];
  const browser = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-proxy-server', '--autoplay-policy=no-user-gesture-required'] });
  try {
    await scenarioConsent(browser, errors);
    await scenarioAandB(browser, errors);
    await scenarioC_signalResync(browser, errors);
    await scenarioD_newViewer_oldHost(browser, errors);
    await scenarioE_newHost_oldViewer(browser, errors);
    assert.deepEqual(errors, [], 'page errors: ' + errors.join(' | '));
    console.log('ALL REAL WEBRTC LOOPBACK TESTS PASSED (loopback only; cross-public-network not verified here)');
  } finally {
    await browser.close();
  }
})().catch((err) => { console.error(err && err.stack ? err.stack : err); process.exitCode = 1; });
