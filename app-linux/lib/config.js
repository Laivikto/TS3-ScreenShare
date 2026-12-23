'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');
const { normalizeRelayUrl } = require('./relay-config');

// 版本唯一来源：app-linux/package.json。源码运行与安装后的 resources/app 相对路径一致。
const VERSION = require('../package.json').version;
const ALLOWED_KEYS = ['quality', 'custom', 'shareAudio', 'stunServers', 'connectTimeoutSec', 'maxViewers', 'autoAccept', 'locale', 'theme'];
const LEGACY_KEYS = ['turnUrl', 'turnUser', 'turnPass', 'signalMode', 'signalUrl', 'allowP2P'];
const STUN_URL_RE = /^stuns?:[a-z0-9.\-\[\]:]+$/i;
const OLD_DEFAULT_STUN = 'stun:stun.l.google.com:19302';

function defaults() {
  return {
    configVersion: 2,
    relayUrl: '',
    quality: 'standard',
    custom: { width: 1280, height: 720, fps: 30, maxKbps: 2500 },
    shareAudio: false,
    stunServers: [],
    connectTimeoutSec: 12,
    maxViewers: 3,
    autoAccept: false,
    locale: 'zh-CN',
    theme: 'dark'
  };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const str = (v) => (typeof v === 'string' ? v : '');
const clampInt = (v, lo, hi, def) => (typeof v !== 'number' || !Number.isFinite(v) || v < lo || v > hi ? def : Math.round(v));

function normalizeStunList(node, migrateOldDefault) {
  let items = [];
  if (Array.isArray(node)) items = node.map(str);
  else if (typeof node === 'string') items = node.split(/[\r\n]+/);
  const result = [];
  const seen = new Set();
  for (const raw of items) {
    let u = str(raw).trim();
    if (!u || u.length > 128 || !STUN_URL_RE.test(u)) continue;
    u = u.toLowerCase();
    if (migrateOldDefault && u === OLD_DEFAULT_STUN) continue;
    if (!seen.has(u) && result.length < 8) { seen.add(u); result.push(u); }
  }
  return result;
}

function normalizeCustom(cu) {
  return {
    width: clampInt(cu && cu.width, 320, 3840, 1280),
    height: clampInt(cu && cu.height, 240, 2160, 720),
    fps: clampInt(cu && cu.fps, 1, 60, 30),
    maxKbps: clampInt(cu && cu.maxKbps, 200, 20000, 2500)
  };
}

class HostConfig {
  constructor() {
    this.path = path.join(logger.appDataDir(), 'config.json');
    this.root = this.load();
    if (Object.prototype.hasOwnProperty.call(this.root, '_migratedV112') || Object.prototype.hasOwnProperty.call(this.root, '_firstRun')) this.save();
  }

  load() {
    const d = defaults();
    let parsed = null;
    try {
      if (fs.existsSync(this.path)) parsed = JSON.parse(fs.readFileSync(this.path, 'utf8'));
    } catch (e) { parsed = null; }
    if (!isObj(parsed)) {
      d._firstRun = true;
      return d;
    }
    let hadLegacy = false;
    for (const k of LEGACY_KEYS) if (Object.prototype.hasOwnProperty.call(parsed, k)) { hadLegacy = true; break; }
    // Linux V1.2.5: only schema-2 files may restore a normalized self-hosted URL.
    // Unversioned or malformed legacy fixed addresses are discarded and the sanitized file is persisted below.
    let needsRewrite = parsed.configVersion !== 2;
    if (parsed.configVersion === 2 && typeof parsed.relayUrl === 'string') {
      const normalized = normalizeRelayUrl(parsed.relayUrl) || '';
      d.relayUrl = normalized;
      if (normalized !== parsed.relayUrl) needsRewrite = true;
    } else if (Object.prototype.hasOwnProperty.call(parsed, 'relayUrl')) {
      needsRewrite = true;
    }
    const q = str(parsed.quality);
    if (['low', 'standard', 'hd', 'smooth', 'custom'].includes(q)) d.quality = q;
    if (isObj(parsed.custom)) d.custom = normalizeCustom(parsed.custom);
    if (typeof parsed.shareAudio === 'boolean') d.shareAudio = parsed.shareAudio;
    d.shareAudio = false; // Linux 版暂不支持系统声音
    if (typeof parsed.connectTimeoutSec === 'number') d.connectTimeoutSec = clampInt(parsed.connectTimeoutSec, 5, 60, 12);
    if (typeof parsed.maxViewers === 'number') d.maxViewers = clampInt(parsed.maxViewers, 1, 4, 3);
    d.autoAccept = false;
    d.stunServers = Object.prototype.hasOwnProperty.call(parsed, 'stunServers')
      ? normalizeStunList(parsed.stunServers, true) : [];
    const loc = str(parsed.locale);
    if (loc === 'zh-CN' || loc === 'en-US') d.locale = loc;
    const th = str(parsed.theme);
    if (th === 'dark' || th === 'light') d.theme = th;
    if (hadLegacy || needsRewrite) d._migratedV112 = true;
    return d;
  }

  toJson() { return JSON.stringify(this.root); }

  consumeNotice() {
    let notice = '';
    if (Object.prototype.hasOwnProperty.call(this.root, '_migratedV112')) { notice = 'migrated_v112'; delete this.root._migratedV112; }
    else if (Object.prototype.hasOwnProperty.call(this.root, '_firstRun')) { notice = 'first_run_ts3'; delete this.root._firstRun; }
    if (notice) this.save();
    return notice;
  }

  getRelayUrl() { return normalizeRelayUrl(this.root.relayUrl) || ''; }

  setRelayUrl(raw) {
    let next = '';
    if (typeof raw === 'string' && raw.trim() !== '') {
      next = normalizeRelayUrl(raw) || '';
      if (!next) return { ok: false, url: this.getRelayUrl(), error: '请输入有效的 HTTPS 转发页面地址，例如 https://relay.example.com/ts-share/（支持合法的自定义 TLS 端口，不接受账户信息、查询串或片段）。' };
    } else if (typeof raw !== 'string' && raw !== null) {
      return { ok: false, url: this.getRelayUrl(), error: '转发地址格式无效。' };
    }
    const before = JSON.stringify(this.root);
    const old = this.root.relayUrl || '';
    this.root.relayUrl = next;
    if (!this.save()) {
      this.root = JSON.parse(before);
      return { ok: false, url: old, error: '保存失败，已保留原设置。请检查配置目录权限或磁盘空间。' };
    }
    return { ok: true, url: next, error: '' };
  }

  mergeFromJson(json) {
    const before = JSON.stringify(this.root);
    try {
      if (typeof json !== 'string' || json.length > 32768) return this.toJson();
      const incoming = JSON.parse(json);
      if (!isObj(incoming)) return this.toJson();
      for (const key of ALLOWED_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(incoming, key) || incoming[key] === null || incoming[key] === undefined) continue;
        const val = incoming[key];
        switch (key) {
          case 'quality':
            if (['low', 'standard', 'hd', 'smooth', 'custom'].includes(str(val))) this.root.quality = val;
            break;
          case 'custom':
            if (isObj(val)) this.root.custom = normalizeCustom(val);
            break;
          case 'shareAudio':
            this.root.shareAudio = false; // Linux never captures system audio
            break;
          case 'stunServers':
            this.root.stunServers = normalizeStunList(val, false);
            break;
          case 'connectTimeoutSec':
            if (typeof val === 'number') this.root.connectTimeoutSec = clampInt(val, 5, 60, 12);
            break;
          case 'maxViewers':
            if (typeof val === 'number') this.root.maxViewers = clampInt(val, 1, 4, 3);
            break;
          case 'autoAccept':
            this.root.autoAccept = false; // Linux requires explicit consent
            break;
          case 'locale':
            if (str(val) === 'zh-CN' || str(val) === 'en-US') this.root.locale = val;
            break;
          case 'theme':
            if (str(val) === 'dark' || str(val) === 'light') this.root.theme = val;
            break;
        }
      }
      for (const k of LEGACY_KEYS) delete this.root[k];
      // relayUrl is deliberately not in ALLOWED_KEYS: only save_relay / setRelayUrl may change it.
      this.root.configVersion = 2;
      if (!this.save()) this.root = JSON.parse(before);
    } catch (e) {
      try { this.root = JSON.parse(before); } catch (ee) { /* ignore */ }
    }
    return this.toJson();
  }

  save() {
    let fd = null;
    let tmp = '';
    try {
      tmp = this.path + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
      fd = fs.openSync(tmp, 'wx', 0o600);
      const data = JSON.stringify(this.root, null, 2) + '\n';
      fs.writeFileSync(fd, data, { encoding: 'utf8' });
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;
      fs.renameSync(tmp, this.path);
      tmp = '';
      // Persist the rename itself on filesystems that support directory fsync.
      let dfd = null;
      try { dfd = fs.openSync(path.dirname(this.path), 'r'); fs.fsyncSync(dfd); } catch (e) { /* best effort */ }
      finally { if (dfd !== null) { try { fs.closeSync(dfd); } catch (e) { /* ignore */ } } }
      return true;
    } catch (e) {
      if (fd !== null) { try { fs.closeSync(fd); } catch (ee) { /* ignore */ } }
      if (tmp) { try { fs.unlinkSync(tmp); } catch (ee) { /* ignore */ } }
      try { logger.error('保存配置失败: ' + (e && e.code ? e.code : 'I/O error')); } catch (ee) { /* ignore */ }
      return false;
    }
  }
}

module.exports = { HostConfig, VERSION };