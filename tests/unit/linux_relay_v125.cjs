'use strict';
// V1.2.5 Linux relay policy and settings unit tests. No network or real relay is used.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const rc = require('../../app-linux/lib/relay-config');
let passed = 0;
function check(name, fn) { try { fn(); passed++; } catch (e) { console.error('FAIL ' + name + ': ' + e.message); process.exitCode = 1; } }
const base = 'https://relay.example.com/ts-share/';
const key = 'Aa0123456789_-BbCcDdEeFfGgHhIiJj';
assert.strictEqual(key.length, 32);
const other = 'Bb0123456789_-BbCcDdEeFfGgHhIiJj';
assert.strictEqual(other.length, 32);

check('placeholder only, no implicit default', () => {
  assert.strictEqual(rc.RELAY_PLACEHOLDER, base);
});
check('canonicalization positive cases', () => {
  const good = [
    ['https://relay.example.com', 'https://relay.example.com/ts-share/'],
    ['https://relay.example.com/', 'https://relay.example.com/ts-share/'],
    ['https://relay.example.com/ts-share', base], [base, base],
    ['  https://RELAY.Example.COM:8443/ts-share  ', 'https://relay.example.com:8443/ts-share/'],
    ['https://relay.example.com:443', base],
    ['https://relay.example.com:8443', 'https://relay.example.com:8443/ts-share/'],
    ['https://localhost:8443/ts-share/', 'https://localhost:8443/ts-share/'],
    ['https://relay.example.com:65535/', 'https://relay.example.com:65535/ts-share/']
  ];
  for (const [input, expected] of good) assert.strictEqual(rc.normalizeRelayUrl(input), expected, input);
});
check('strict URL rejection cases', () => {
  const bad = [
    '', '   ', 'http://relay.example.com/ts-share/', 'ftp://relay.example.com/', 'javascript:alert(1)',
    '//relay.example.com/ts-share/', 'https://', 'https://./', 'https://relay.example.com.', 'https://relay.example.com../',
    'https://relay..example.com/', 'https://-relay.example.com/', 'https://relay-.example.com/',
    'https://relay_example.com/', 'https://relay example.com/', 'https://relay.example.com./ts-share/',
    'https://user@relay.example.com/', 'https://user:pass@relay.example.com/', 'https://relay.example.com/?a=1',
    'https://relay.example.com/#frag', 'https://relay.example.com/ts-share/?x=1', 'https://relay.example.com/ts-share/#x',
    'https://relay.example.com/wrong/', 'https://relay.example.com/wrong/ts-share/', 'https://relay.example.com/TS-SHARE/',
    'https://relay.example.com/ts-share//', 'https://relay.example.com//ts-share/', 'https://relay.example.com/./ts-share/',
    'https://relay.example.com/ts-share/../ts-share/', 'https://relay.example.com/%74s-share/', 'https://relay.example.com/ts-share/%2e%2e/x',
    'https://relay.example.com\\ts-share\\', 'https://relay.example.com:0/', 'https://relay.example.com:65536/',
    'https://relay.example.com:99999/', 'https://relay.example.com:0443/', 'https://relay.example.com:abc/',
    'https://relay.example.com:-1/', 'https://relay.example.com:/', 'https://127.0.0.1/', 'https://127.0.0.1:8443/ts-share/',
    'https://2130706433/', 'https://0x7f.0.0.1/', 'https://0177.0.0.1/', 'https://127.1/',
    'https://relay.example.123/', 'https://relay.123/', 'https://[::1]/', 'https://relay.example.com/ts-share/x',
    'https://relay.example.com/ts-share?x=1', 'https://relay.example.com?x=1', 'https://relay.example.com%2f/',
    'https://relay.example.com:8443:8443/', 'https://relay.example.com/ts-share/#watch=' + key,
    'https://relay.example.com\n/ts-share/', 'https://relay.example.com/\u0000'
  ];
  for (const input of bad) assert.strictEqual(rc.normalizeRelayUrl(input), null, JSON.stringify(input));
  for (const val of [null, undefined, 1, {}, []]) assert.strictEqual(rc.normalizeRelayUrl(val), null);
  assert.strictEqual(rc.normalizeRelayUrl('https://relay.example.com/' + 'a'.repeat(221)), null);
});
check('exact portal page and origin checks', () => {
  for (const raw of [base, 'https://RELAY.example.com/ts-share/', 'https://relay.example.com:443/ts-share/']) assert.strictEqual(rc.isPortalPageUrl(raw, base), true, raw);
  for (const raw of ['https://relay.example.com/', 'https://relay.example.com/other', 'https://relay.example.com/ts-share/other', 'https://relay.example.com/ts-share?x=1', 'https://relay.example.com/ts-share#watch=' + key, 'http://relay.example.com/ts-share/', 'https://evil.example.org/ts-share/', 'https://relay.example.com:444/ts-share/', 'https://u@relay.example.com/ts-share/']) assert.strictEqual(rc.isPortalPageUrl(raw, base), false, raw);
  assert.strictEqual(rc.isPortalOrigin('https://relay.example.com', base), true);
  assert.strictEqual(rc.isPortalOrigin(base, base), false);
  assert.strictEqual(rc.isPortalOrigin('https://relay.example.com/login', base), false);
  assert.strictEqual(rc.isPortalOrigin('http://relay.example.com', base), false);
  assert.strictEqual(rc.isPortalOrigin('https://evil.example.org', base), false);
  assert.strictEqual(rc.isPortalOrigin('https://relay.example.com:444', base), false);
});
check('watch URL and invitation parsing bind origin, path, key', () => {
  const watch = base + '#watch=' + key;
  assert.strictEqual(rc.isWatchUrl(watch, base, key), true);
  assert.strictEqual(rc.parseRelayAddress(watch, base), key);
  for (const k of ['', 'a'.repeat(31), 'a'.repeat(33), key + 'A', 'a'.repeat(31) + '!', 'a'.repeat(16) + '/' + 'a'.repeat(15), '../' + 'a'.repeat(29), null, undefined]) assert.strictEqual(rc.isWatchUrl(watch, base, k), false, String(k));
  for (const raw of ['#watch=' + key, 'https://evil.example.org/ts-share/#watch=' + key, 'http://relay.example.com/ts-share/#watch=' + key, 'https://relay.example.com:444/ts-share/#watch=' + key, 'https://relay.example.com/other/#watch=' + key, 'https://relay.example.com/ts-share/?x=1#watch=' + key, 'https://u@relay.example.com/ts-share/#watch=' + key, watch + 'x', base + '#watch=' + other, base + '#watch=' + key + '&next=1', watch + '\n', watch + ' ']) {
    if (raw !== base + '#watch=' + other) assert.strictEqual(rc.parseRelayAddress(raw, base), null, JSON.stringify(raw));
    assert.strictEqual(rc.isWatchUrl(raw, base, key), false, JSON.stringify(raw));
  }
  assert.strictEqual(rc.parseRelayAddress(base + '#watch=' + other, base), other);
});
check('sharer and viewer navigation allowlists', () => {
  const watch = base + '#watch=' + key;
  for (const raw of [base, 'https://relay.example.com/login', 'https://relay.example.com/login?next=%2Fts-share%2F', 'https://relay.example.com/signin/callback', 'https://relay.example.com/sign-in', 'https://relay.example.com/auth/']) assert.strictEqual(rc.isAllowedPortalNavigation(raw, base, null), true, raw);
  for (const raw of ['http://relay.example.com/ts-share/', 'https://evil.example.org/login', 'https://relay.example.com/loginx', 'https://relay.example.com/admin', 'https://relay.example.com/logout', 'https://relay.example.com/ts-share/other', 'https://relay.example.com/login#frag', 'https://u@relay.example.com/login', 'javascript:alert(1)', 'app://ts3ss/index.html', 'https://relay.example.com:444/login']) assert.strictEqual(rc.isAllowedPortalNavigation(raw, base, null), false, raw);
  assert.strictEqual(rc.isAllowedPortalNavigation(watch, base, key), true);
  for (const raw of [base, 'https://relay.example.com/login', 'https://relay.example.com/login?next=%2Fts-share%2F', watch + '&x=1', base + '#watch=' + other, 'https://relay.example.com/ts-share/?x=1#watch=' + key, 'http://relay.example.com/ts-share/#watch=' + key, 'https://evil.example.org/ts-share/#watch=' + key]) assert.strictEqual(rc.isAllowedPortalNavigation(raw, base, key), false, raw);
});
check('sessions isolated by canonical origin', () => {
  const a = rc.siteForUrl(base);
  const b = rc.siteForUrl('https://relay.example.com:443/ts-share');
  const c = rc.siteForUrl('https://relay.example.com:8443/ts-share/');
  const d = rc.siteForUrl('https://other.example.com/ts-share/');
  assert.ok(a && b && c && d);
  assert.strictEqual(a.partition, b.partition);
  assert.notStrictEqual(a.partition, c.partition);
  assert.notStrictEqual(a.partition, d.partition);
  assert.notStrictEqual(c.partition, d.partition);
  for (const x of [a, b, c, d]) assert.ok(/^persist:ts3ss-relay-[0-9a-f]{24}$/.test(x.partition));
  assert.ok(!a.partition.includes('relay.example.com'));
  assert.strictEqual(rc.siteForUrl(''), null);
  assert.strictEqual(rc.siteForUrl('http://relay.example.com'), null);
});

// Load settings only after pointing the logger data directory at our temporary folder.
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ts3ss-v125-'));
process.env.TS3SS_DATA_DIR = path.join(tmpRoot, 'data');
process.env.TS3SS_RELAY_HOST = base; // obsolete V1.2.4 knob must be ignored
const { HostConfig, VERSION } = require('../../app-linux/lib/config');
const cfgPath = path.join(process.env.TS3SS_DATA_DIR, 'config.json');
const freshFile = async () => { fs.rmSync(process.env.TS3SS_DATA_DIR, { recursive: true, force: true }); fs.rmSync(tmpRoot + '/data2', { recursive: true, force: true }); };
freshFile();
check('version comes from package.json', () => {
  assert.strictEqual(VERSION, require('../../app-linux/package.json').version);
  assert.strictEqual(VERSION, '1.2.5');
});
check('empty default, no environment fallback, safe Linux defaults', () => {
  const c = new HostConfig();
  assert.strictEqual(c.getRelayUrl(), '');
  assert.strictEqual(JSON.parse(c.toJson()).relayUrl, '');
  const disk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  assert.strictEqual(disk.relayUrl, ''); assert.strictEqual(disk.configVersion, 2);
  assert.strictEqual(disk.shareAudio, false); assert.strictEqual(disk.autoAccept, false);
  assert.strictEqual(c.consumeNotice(), 'first_run_ts3');
});
check('save, quality persistence, restart, clear, restart', () => {
  const c = new HostConfig();
  assert.deepStrictEqual(c.setRelayUrl('https://relay.example.com:8443'), { ok: true, url: 'https://relay.example.com:8443/ts-share/', error: '' });
  c.mergeFromJson(JSON.stringify({ quality: 'custom', custom: { width: 1600, height: 900, fps: 45, maxKbps: 3500 }, maxViewers: 4, locale: 'en-US', theme: 'light', stunServers: ['stun:stun.example.org:3478'] }));
  const c2 = new HostConfig();
  assert.strictEqual(c2.getRelayUrl(), 'https://relay.example.com:8443/ts-share/');
  assert.strictEqual(c2.root.quality, 'custom'); assert.deepStrictEqual(c2.root.custom, { width: 1600, height: 900, fps: 45, maxKbps: 3500 });
  assert.strictEqual(c2.root.maxViewers, 4); assert.strictEqual(c2.root.locale, 'en-US'); assert.strictEqual(c2.root.theme, 'light');
  assert.deepStrictEqual(c2.root.stunServers, ['stun:stun.example.org:3478']);
  assert.strictEqual(c2.setRelayUrl('not-a-url').ok, false);
  assert.strictEqual(c2.getRelayUrl(), 'https://relay.example.com:8443/ts-share/');
  assert.deepStrictEqual(c2.setRelayUrl(''), { ok: true, url: '', error: '' });
  const c3 = new HostConfig();
  assert.strictEqual(c3.getRelayUrl(), ''); assert.strictEqual(c3.root.quality, 'custom'); assert.strictEqual(c3.root.custom.maxKbps, 3500);
  assert.deepStrictEqual(Object.keys(JSON.parse(fs.readFileSync(cfgPath, 'utf8'))).sort().filter(k => k.startsWith('.')), []);
});
check('invalid shape does not change URL', () => {
  const c = new HostConfig();
  c.setRelayUrl(base);
  for (const v of [null, '', '   ']) { const r = c.setRelayUrl(v); assert.strictEqual(r.ok, true); assert.strictEqual(r.url, ''); c.setRelayUrl(base); }
  for (const v of [undefined, 12, true, [], {}]) { const r = c.setRelayUrl(v); assert.strictEqual(r.ok, false); assert.strictEqual(r.url, base); }
  for (const v of [12, true, [], {}, 'http://relay.example.com/', 'https://relay.example.com/not-ts-share/']) { const r = c.setRelayUrl(v); assert.strictEqual(r.ok, false); assert.strictEqual(r.url, base); assert.strictEqual(c.getRelayUrl(), base); }
});
check('atomic write failure retains memory, disk, and removes temp', () => {
  const c = new HostConfig(); c.setRelayUrl(base);
  c.mergeFromJson(JSON.stringify({ quality: 'hd' }));
  assert.strictEqual(c.setRelayUrl(undefined).ok, false);
  const beforeDisk = fs.readFileSync(cfgPath, 'utf8');
  const realRename = fs.renameSync;
  fs.renameSync = function () { const e = new Error('injected rename failure'); e.code = 'EACCES'; throw e; };
  let r;
  try { r = c.setRelayUrl('https://other.example.org/ts-share/'); } finally { fs.renameSync = realRename; }
  assert.strictEqual(r.ok, false); assert.strictEqual(r.url, base); assert.ok(r.error.includes('已保留'));
  assert.strictEqual(c.getRelayUrl(), base);
  assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), beforeDisk);
  assert.deepStrictEqual(fs.readdirSync(process.env.TS3SS_DATA_DIR).filter(n => n.endsWith('.tmp')), []);
  fs.renameSync = function () { const e = new Error('injected rename failure'); e.code = 'EACCES'; throw e; };
  try { c.mergeFromJson(JSON.stringify({ quality: 'low' })); } finally { fs.renameSync = realRename; }
  assert.strictEqual(c.root.quality, 'hd'); assert.strictEqual(c.getRelayUrl(), base);
  assert.strictEqual(fs.readFileSync(cfgPath, 'utf8'), beforeDisk);
});
check('generic config cannot alter relay or security limits', () => {
  const c = new HostConfig(); c.setRelayUrl(base);
  c.mergeFromJson(JSON.stringify({ relayUrl: 'https://other.example.org/ts-share/', configVersion: 99, quality: 'low', maxViewers: 99, shareAudio: true, autoAccept: true, custom: { width: 99999, height: 1, fps: -1, maxKbps: 999999 }, connectTimeoutSec: 999, stunServers: ['turn:relay.example.com'], unknownKey: 'ignored' }));
  assert.strictEqual(c.getRelayUrl(), base); assert.strictEqual(c.root.quality, 'low');
  assert.strictEqual(c.root.maxViewers, 3); assert.strictEqual(c.root.connectTimeoutSec, 12);
  assert.deepStrictEqual(c.root.custom, { width: 1280, height: 720, fps: 30, maxKbps: 2500 });
  assert.strictEqual(c.root.shareAudio, false); assert.strictEqual(c.root.autoAccept, false);
  assert.strictEqual(c.root.configVersion, 2); assert.strictEqual(c.root.stunServers.length, 0); assert.ok(!('unknownKey' in c.root));
  c.mergeFromJson(JSON.stringify({ maxViewers: 5 })); assert.strictEqual(c.root.maxViewers, 3);
  c.mergeFromJson('{broken'); assert.strictEqual(c.getRelayUrl(), base);
});
check('upgrade never inherits fixed/legacy URL but keeps personal quality', () => {
  for (const old of [
    { relayUrl: base, quality: 'hd', custom: { width: 1600, height: 900, fps: 60, maxKbps: 5000 }, maxViewers: 8, shareAudio: true, autoAccept: true, turnUrl: 'turn:legacy.example.com', locale: 'en-US' },
    { configVersion: 1, relayUrl: base, quality: 'low' },
    { configVersion: 2, relayUrl: 'https://user:pass@relay.example.com/ts-share/', quality: 'smooth' }
  ]) {
    fs.writeFileSync(cfgPath, JSON.stringify(old));
    const c = new HostConfig();
    assert.strictEqual(c.getRelayUrl(), '', JSON.stringify(old));
    assert.strictEqual(c.root.quality, old.quality);
    assert.strictEqual(c.root.shareAudio, false); assert.strictEqual(c.root.autoAccept, false);
    if (old.custom) assert.deepStrictEqual(c.root.custom, old.custom);
    assert.strictEqual(c.root.locale, old.locale || 'zh-CN');
    const written = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.strictEqual(written.configVersion, 2); assert.strictEqual(written.relayUrl, '');
    for (const k of ['turnUrl', 'allowP2P', 'signalMode', 'signalUrl']) assert.ok(!(k in written));
    if (old !== undefined) { /* notice may be present only for legacy keys */ }
  }
  fs.writeFileSync(cfgPath, JSON.stringify({ configVersion: 2, relayUrl: base, quality: 'hd' }));
  const c = new HostConfig(); assert.strictEqual(c.getRelayUrl(), base); assert.strictEqual(c.root.quality, 'hd');
});
check('relay URL is not present in dist strings outside placeholder', () => {
  // Static contract: older private relay must not be in the shipped source tree. Full binary/deb scan is separate.
  const root = path.resolve(__dirname, '../..');
  // Detect fixed service addresses without recording any real deployment names.
  const forbidden = /\b(?:https?|wss?):\/\/(?!relay\.example\.com(?:[/?#]|$))[a-z0-9.-]+/i;
  for (const rel of ['app-linux/lib/relay-config.js', 'app-linux/lib/config.js', 'app-linux/main.js', 'app-linux/maintenance.js', 'app-linux/relay-shell.js', 'app-linux/relay-shell.html', 'app-linux/relay-preload.js', 'app-linux/relay-shell-preload.js', 'app-linux/preload-main.js', 'app/wwwroot/index.html', 'app/wwwroot/app.js', 'app/wwwroot/net-core.js']) {
    const txt = fs.readFileSync(path.join(root, rel), 'utf8');
    assert.strictEqual(forbidden.test(txt), false, rel);
    assert.strictEqual(/TS3SS_RELAY_HOST/.test(txt), false, rel + ' still references obsolete environment host');
  }
});
fs.rmSync(tmpRoot, { recursive: true, force: true });
console.log('V1.2.5 relay/config unit checks passed: ' + passed);
if (process.exitCode) process.exit(process.exitCode);
