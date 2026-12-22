'use strict';
const net = require('net');
const { EventEmitter } = require('events');

// 连接 TS3 插件的 Unix domain socket（插件做服务端，逐行 JSON）
class PipeClient extends EventEmitter {
  constructor(socketPath, version) {
    super();
    this.socketPath = socketPath || '';
    this.version = version;
    this.socket = null;
    this.connected = false;
    this.closing = false;
    this.retryTimer = null;
    this.retryDelay = 500;
    this.buffer = '';
    this.writeChain = Promise.resolve();
  }

  start() {
    if (!this.socketPath) {
      this.emit('no-pipe');
      return;
    }
    this.connectLoop();
  }

  connectLoop() {
    if (this.closing) return;
    let settled = false;
    const sock = net.createConnection({ path: this.socketPath });
    this.socket = sock;
    const connectTimer = setTimeout(() => {
      if (!settled) { try { sock.destroy(); } catch (e) { /* ignore */ } }
    }, 800);

    sock.on('connect', () => {
      settled = true;
      clearTimeout(connectTimer);
      if (this.closing) { try { sock.destroy(); } catch (e) { /* ignore */ } return; }
      this.connected = true;
      this.retryDelay = 500;
      this.buffer = '';
      this.emit('connected');
      this.write('{"type":"hello","version":"' + this.version + '"}');
      this.write('{"type":"get_state"}');
    });
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      this.buffer += chunk;
      let idx;
      while ((idx = this.buffer.indexOf('\n')) >= 0) {
        let line = this.buffer.slice(0, idx);
        this.buffer = this.buffer.slice(idx + 1);
        if (line.endsWith('\r')) line = line.slice(0, -1);
        if (line.length > 0) this.emit('line', line);
      }
      if (this.buffer.length > 4 * 1024 * 1024) this.buffer = '';
    });
    const onDown = (why) => {
      clearTimeout(connectTimer);
      if (this.socket !== sock) return;
      this.socket = null;
      const was = this.connected;
      this.connected = false;
      if (was) { try { sock.destroy(); } catch (e) { /* ignore */ } this.emit('disconnected', why); }
      else this.emit('connect-failed', why);
      if (!this.closing) {
        const delay = this.retryDelay;
        this.retryDelay = Math.min(delay * 2, 3000);
        this.retryTimer = setTimeout(() => { this.retryTimer = null; this.connectLoop(); }, delay);
      }
    };
    sock.on('error', (err) => onDown(err));
    sock.on('close', () => onDown('closed'));
  }

  write(json) {
    const sock = this.socket;
    if (!sock || !this.connected) return Promise.resolve(false);
    this.writeChain = this.writeChain.then(() => new Promise((resolve) => {
      if (!this.connected || this.socket !== sock) return resolve(false);
      try {
        sock.write(json + '\n', 'utf8', (err) => resolve(!err));
      } catch (e) { resolve(false); }
    }));
    return this.writeChain;
  }

  stop() {
    this.closing = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    const sock = this.socket;
    this.socket = null;
    this.connected = false;
    if (sock) { try { sock.end(); } catch (e) { /* ignore */ } try { sock.destroy(); } catch (e) { /* ignore */ } }
  }
}

module.exports = { PipeClient };