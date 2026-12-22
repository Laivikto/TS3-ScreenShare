'use strict';
// 中转服务器地址唯一来源：不要在其他文件重复硬编码域名/路径。
const RELAY_PROTOCOL = 'https:';
const host = (process.env.TS3SS_RELAY_HOST || '').trim().toLowerCase();
const RELAY_HOSTNAME = /^[a-z0-9.-]+$/.test(host) && host.length <= 200 ? host : '';
const RELAY_BASE_PATH = '/ts-share/';
const RELAY_ORIGIN = RELAY_HOSTNAME ? RELAY_PROTOCOL + '//' + RELAY_HOSTNAME : '';
const RELAY_URL = RELAY_ORIGIN ? RELAY_ORIGIN + RELAY_BASE_PATH : '';
const RELAY_KEY_RE = /^[A-Za-z0-9_-]{32}$/;
const WATCH_HASH_RE = /^#watch=([A-Za-z0-9_-]{32})$/;

// 严格校验中转域名 URL：必须 HTTPS、精确主机名、无自定义端口、无用户信息。
function parsePortalUrl(raw) {
  try {
    if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
    const u = new URL(raw);
    if (u.protocol !== RELAY_PROTOCOL) return null;
    if (u.hostname !== RELAY_HOSTNAME) return null;
    if (u.port !== '') return null;
    if (u.username !== '' || u.password !== '') return null;
    return u;
  } catch (e) { return null; }
}

function isPortalUrl(raw) {
  return parsePortalUrl(raw) !== null;
}

// 中转页所在路径（含尾斜杠）；不接受大小写变体、路径穿越或查询串。
function isPortalPageUrl(raw) {
  const u = parsePortalUrl(raw);
  return !!u && u.pathname === RELAY_BASE_PATH && u.search === '';
}

// 仅 origin（用于权限请求回调里的 requestingOrigin），不带路径/查询。
function isPortalOrigin(raw) {
  const u = parsePortalUrl(raw);
  return !!u && (u.pathname === '' || u.pathname === '/') && u.search === '' && u.hash === '';
}

// 校验完整观看地址：只接受 https://relay.example.com/ts-share/#watch=<32位key>。
function parseRelayAddress(raw) {
  const u = parsePortalUrl(raw);
  if (!u || u.pathname !== RELAY_BASE_PATH || u.search !== '') return null;
  const m = WATCH_HASH_RE.exec(u.hash || '');
  return m ? m[1] : null;
}

module.exports = {
  RELAY_PROTOCOL,
  RELAY_HOSTNAME,
  RELAY_BASE_PATH,
  RELAY_ORIGIN,
  RELAY_URL,
  RELAY_KEY_RE,
  parsePortalUrl,
  isPortalUrl,
  isPortalPageUrl,
  isPortalOrigin,
  parseRelayAddress
};
