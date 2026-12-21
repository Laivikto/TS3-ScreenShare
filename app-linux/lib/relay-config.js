'use strict';
// Self-hosted relay URL handling. There is no built-in service and no environment fallback.
const crypto = require('crypto');
const RELAY_BASE_PATH = '/ts-share/';
const RELAY_PLACEHOLDER = 'https://relay.example.com/ts-share/';
const RELAY_KEY_RE = /^[A-Za-z0-9_-]{32}$/;
const WATCH_HASH_RE = /^#watch=([A-Za-z0-9_-]{32})$/;
const INPUT_RE = /^https:\/\/([A-Za-z0-9.-]+)(?::(\d{1,5}))?(?:\/|\/ts-share\/?)?$/;
const LOGIN_PATH_RE = /^\/(?:login|signin|sign-in|auth)(?:\/|$)/;

function validHostname(host) {
  if (!host || host.length > 253 || host.endsWith('.')) return false;
  if (host === 'localhost') return true;
  const labels = host.split('.');
  if (labels.length < 2) return false;
  // Reject IPv4 literals and all-numeric TLDs; relay addresses must be unambiguous DNS names.
  if (/^[0-9]+$/.test(labels[labels.length - 1])) return false;
  return labels.every((s) => s.length >= 1 && s.length <= 63 && /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(s));
}

// Accept only HTTPS site root or /ts-share[/] on an unambiguous LDH hostname; custom TLS ports allowed.
// Returns the canonical page URL with a trailing slash, or null for invalid input.
function normalizeRelayUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 220 || /[\u0000-\u0020\u007f\\@%?#]/.test(s)) return null;
  const m = INPUT_RE.exec(s);
  if (!m) return null;
  const host = m[1].toLowerCase();
  if (!validHostname(host)) return null;
  const portRaw = m[2] || '';
  if (portRaw && (/^0/.test(portRaw) || Number(portRaw) < 1 || Number(portRaw) > 65535)) return null;
  let u;
  try { u = new URL(s); } catch (e) { return null; }
  if (u.protocol !== 'https:' || u.username !== '' || u.password !== '' || u.search !== '' || u.hash !== '') return null;
  // Compare after URL parsing to reject numeric/obfuscated host forms and default mistakes.
  if (u.hostname !== host) return null;
  if (!((u.pathname === '/' || u.pathname === '/ts-share' || u.pathname === '/ts-share/'))) return null;
  if (u.port && portRaw !== u.port) return null;
  if (!u.port && portRaw && portRaw !== '443') return null;
  return u.origin + RELAY_BASE_PATH;
}

function parseUrl(raw) {
  try { return new URL(raw); } catch (e) { return null; }
}

function configuredUrl(raw) {
  const normalized = normalizeRelayUrl(raw);
  return normalized ? new URL(normalized) : null;
}

function isConfiguredOrigin(raw, relayUrl) {
  const base = configuredUrl(relayUrl);
  const u = parseUrl(raw);
  return !!base && !!u && u.origin === base.origin;
}

function isPortalUrl(raw, relayUrl) {
  return isConfiguredOrigin(raw, relayUrl);
}

// Exact share page on the configured origin; credentials/query/fragments are rejected.
function isPortalPageUrl(raw, relayUrl) {
  const base = configuredUrl(relayUrl);
  const u = parseUrl(raw);
  return !!base && !!u && u.origin === base.origin && u.username === '' && u.password === '' &&
    u.pathname === RELAY_BASE_PATH && u.search === '' && u.hash === '';
}

function isWatchUrl(raw, relayUrl, key) {
  if (typeof key !== 'string' || !RELAY_KEY_RE.test(key)) return false;
  const base = configuredUrl(relayUrl);
  if (!base || typeof raw !== 'string' || /[\u0000-\u0020\u007f]/.test(raw)) return false;
  const u = parseUrl(raw);
  return !!u && u.origin === base.origin && u.username === '' && u.password === '' &&
    u.pathname === RELAY_BASE_PATH && u.search === '' && u.hash === '#watch=' + key;
}

// Permission callback requestingOrigin is origin-shaped; require the configured site's exact origin.
function isPortalOrigin(raw, relayUrl) {
  const base = configuredUrl(relayUrl);
  const u = parseUrl(raw);
  return !!base && !!u && u.origin === base.origin && u.username === '' && u.password === '' &&
    (u.pathname === '' || u.pathname === '/') && u.search === '' && u.hash === '';
}

// Share page may navigate to a same-origin login endpoint. Viewers are pinned to their exact watch URL.
function isAllowedPortalNavigation(raw, relayUrl, watchKey) {
  const base = configuredUrl(relayUrl);
  const u = parseUrl(raw);
  if (!base || !u || u.protocol !== 'https:' || u.origin !== base.origin || u.username !== '' || u.password !== '') return false;
  if (watchKey !== null && watchKey !== undefined) return isWatchUrl(raw, relayUrl, watchKey);
  if (isPortalPageUrl(raw, relayUrl)) return true;
  return LOGIN_PATH_RE.test(u.pathname) && u.hash === '';
}

// Only a configured share page followed by #watch=<32 URL-safe chars>; key alone is not an address.
function parseRelayAddress(raw, relayUrl) {
  const base = configuredUrl(relayUrl);
  if (!base || typeof raw !== 'string' || raw.length > 320 || /[\u0000-\u0020\u007f]/.test(raw)) return null;
  const u = parseUrl(raw);
  if (!u || u.origin !== base.origin || u.username !== '' || u.password !== '' ||
      u.pathname !== RELAY_BASE_PATH || u.search !== '') return null;
  const m = WATCH_HASH_RE.exec(u.hash || '');
  return m ? m[1] : null;
}

// Electron persistent partition is isolated per canonical origin; the hash avoids exposing a hostname as a directory name.
function siteForUrl(raw) {
  const url = normalizeRelayUrl(raw);
  if (!url) return null;
  const u = new URL(url);
  const digest = crypto.createHash('sha256').update(u.origin, 'utf8').digest('hex').slice(0, 24);
  return { url, origin: u.origin, hostname: u.hostname, port: u.port || '', partition: 'persist:ts3ss-relay-' + digest };
}

module.exports = {
  RELAY_BASE_PATH, RELAY_PLACEHOLDER, RELAY_KEY_RE, WATCH_HASH_RE,
  normalizeRelayUrl, parsePortalUrl: configuredUrl, isPortalUrl, isPortalPageUrl, isPortalOrigin,
  isWatchUrl, isAllowedPortalNavigation, parseRelayAddress, siteForUrl
};
