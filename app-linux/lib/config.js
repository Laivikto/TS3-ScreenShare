'use strict';
const fs = require('fs');
const path = require('path');
const logger = require('./logger');

// 版本唯一来源：app-linux/package.json。源码运行与安装后的 resources/app 相对路径一致。
const VERSION = require('../package.json').version;
const ALLOWED_KEYS = ['quality', 'custom', 'shareAudio', 'stunServers', 'connectTimeoutSec', 'maxViewers', 'autoAccept', 'locale', 'theme'];
const LEGACY_KEYS = ['turnUrl', 'turnUser', 'turnPass', 'signalMode', 'signalUrl', 'allowP2P'];
const STUN_URL_RE = /^stuns?:[a-z0-9.\-\[\]:]+$/i;
const OLD_DEFAULT_STUN = 'stun:stun.l.google.com:19302';

function defaults() {
  return {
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
    const q = str(parsed.quality);
    if (['low', 'standard', 'hd', 'smooth', 'custom'].includes(q)) d.quality = q;
    if (isObj(parsed.custom)) d.custom = normalizeCustom(parsed.custom);
    if (typeof parsed.shareAudio === 'boolean') d.shareAudio = parsed.shareAudio;
    d.shareAudio = false; // Linux 版暂不支持系统声音
    if (typeof parsed.connectTimeoutSec === 'number') d.connectTimeoutSec = clampInt(parsed.connectTimeoutSec, 5, 60, 12);
    if (typeof parsed.maxViewers === 'number') d.maxViewers = clampInt(parsed.maxViewers, 1, 16, 3);
    d.autoAccept = false;
    d.stunServers = Object.prototype.hasOwnProperty.call(parsed, 'stunServers')
      ? normalizeStunList(parsed.stunServers, true) : [];
    const loc = str(parsed.locale);
    if (loc === 'zh-CN' || loc === 'en-US') d.locale = loc;
    const th = str(parsed.theme);
    if (th === 'dark' || th === 'light') d.theme = th;
    if (hadLegacy) d._migratedV112 = true;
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

  mergeFromJson(json) {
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
            // Linux 首版禁用系统声音采集：无论页面传什么都保持 false
            this.root.shareAudio = false;
            break;
          case 'stunServers':
            this.root.stunServers = normalizeStunList(val, false);
            break;
          case 'connectTimeoutSec':
            if (typeof val === 'number') this.root.connectTimeoutSec = clampInt(val, 5, 60, 12);
            break;
          case 'maxViewers':
            if (typeof val === 'number') this.root.maxViewers = clampInt(val, 1, 16, 3);
            break;
          case 'autoAccept':
            this.root.autoAccept = false;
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
      this.save();
    } catch (e) { /* 非法配置忽略 */ }
    return this.toJson();
  }

  save() {
    try {
      const tmp = this.path + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(this.root, null, 2), { encoding: 'utf8' });
      fs.renameSync(tmp, this.path);
    } catch (e) { /* 保留内存配置 */ }
  }
}

module.exports = { HostConfig, VERSION };
