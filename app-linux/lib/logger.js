'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

let ts3Pid = 0;
let logPath = '';
let lock = false;

function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) { /* ignore */ }
  return dir;
}

const appDataDir = () => {
  const override = process.env.TS3SS_DATA_DIR;
  const dir = override && override.trim()
    ? override
    : path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'TS3ScreenShare');
  return ensureDir(dir);
};

const localDataDir = () => {
  const override = process.env.TS3SS_LOCAL_DATA_DIR;
  if (override && override.trim()) return ensureDir(override);
  const base = process.env.XDG_CACHE_HOME || path.join(os.homedir(), '.cache');
  const dir = path.join(base, 'TS3ScreenShare');
  try { return ensureDir(dir); } catch (e) { return ensureDir(path.join(appDataDir(), 'cache')); }
};

const logDir = () => ensureDir(path.join(appDataDir(), 'logs'));

function init(pid) {
  ts3Pid = Number(pid) || 0;
  logPath = path.join(logDir(), 'helper.log');
  try {
    const st = fs.statSync(logPath);
    if (st.size > 2 * 1024 * 1024) {
      const bak = logPath + '.1';
      try { fs.rmSync(bak, { force: true }); } catch (e) { /* ignore */ }
      fs.renameSync(logPath, bak);
    }
  } catch (e) { /* ignore */ }
}

function pad(n, w) { return String(n).padStart(w || 2, '0'); }

function write(level, message) {
  try {
    if (!logPath) logPath = path.join(logDir(), 'helper.log');
    const d = new Date();
    const stamp = d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' +
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);
    const line = '[' + stamp + '][' + level + '][ts3pid=' + ts3Pid + '] ' + message + '\n';
    let guard = 0;
    while (lock && guard++ < 20) { /* spin briefly */ }
    lock = true;
    fs.appendFileSync(logPath, line, { encoding: 'utf8' });
    lock = false;
  } catch (e) { lock = false; }
}

module.exports = {
  appDataDir, localDataDir, logDir, init,
  info: (m) => write('INFO', String(m)),
  error: (m) => write('ERROR', String(m))
};
