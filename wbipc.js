/**
 * wbipc.js — WorkBuddy 本地 IPC 客户端（只读取数）
 * 通过命名管道连接客户端 broker，走 HMAC 握手，调用 wb.request/http.fetch
 * 由客户端代发 HTTP，自动携带登录态；本脚本不接触任何 token/凭据明文。
 */
const net = require('net');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ENDPOINT_FILE = path.join(os.homedir(), '.workbuddy', 'wbipc', 'endpoint.json');

function loadEndpoint() {
  const j = JSON.parse(fs.readFileSync(ENDPOINT_FILE, 'utf8'));
  return { endpoint: j.endpoint, ticket: j.ticket };
}
function ticketId(ticket) {
  return crypto.createHash('sha256').update(ticket, 'utf8').digest('hex').slice(0, 16);
}
function nonce() {
  return crypto.randomBytes(16).toString('base64url');
}
function encodeTranscript(who, t) {
  const parts = [
    who === 'server' ? 'wbipc-s' : 'wbipc-c',
    String(t.protocol),
    t.endpoint,
    t.clientNonce,
    t.serverNonce,
  ];
  const bufs = [];
  for (const p of parts) {
    const b = Buffer.from(p, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length, 0);
    bufs.push(len, b);
  }
  return Buffer.concat(bufs);
}
function proof(ticket, who, t) {
  return crypto.createHmac('sha256', Buffer.from(ticket, 'utf8'))
    .update(encodeTranscript(who, t)).digest('base64url');
}
function safeEqual(a, b) {
  const ba = Buffer.from(a, 'utf8'), bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

class WbipcClient {
  constructor(endpoint, ticket) {
    this.ticket = ticket;
    this.tid = ticketId(ticket);
    this.endpoint = endpoint;
    this.state = 'hello';
    this.nextId = 1;
    this.pending = new Map();
    this.buf = Buffer.alloc(0);
    this.readyResolve = null;
    this.readyReject = null;
    this.ready = new Promise((res, rej) => { this.readyResolve = res; this.readyReject = rej; });
  }
  connect() {
    // Windows named pipe path -> unix domain socket style in Node: use net.connect(path)
    this.sock = net.connect(this.endpoint);
    this.sock.on('connect', () => {
      this.clientNonce = nonce();
      this.send({ type: 'session_hello', protocol_min: 1, protocol_max: 1,
        client_nonce: this.clientNonce, ticket_id: this.tid,
        client: { kind: 'ledger-collector', version: '1.0' } });
    });
    this.sock.on('data', (chunk) => this.onData(chunk));
    this.sock.on('error', (e) => this.readyReject(new Error('pipe error: ' + e.message)));
    this.sock.on('close', () => {
      for (const [, p] of this.pending) p.reject(new Error('connection closed'));
      this.pending.clear();
    });
    return this.ready;
  }
  send(obj) {
    this.sock.write(Buffer.from(JSON.stringify(obj) + '\n', 'utf8'));
  }
  onData(chunk) {
    this.buf = Buffer.concat([this.buf, chunk]);
    let idx;
    while ((idx = this.buf.indexOf(10)) >= 0) {
      const line = this.buf.subarray(0, idx).toString('utf8');
      this.buf = this.buf.subarray(idx + 1);
      if (!line.trim()) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      this.onMessage(msg);
    }
  }
  onMessage(msg) {
    if (msg.type === 'session_hello_error') {
      this.state = 'error';
      this.readyReject(new Error('handshake ' + msg.code));
      return;
    }
    if (msg.type === 'session_challenge') {
      const t = { protocol: 1, endpoint: this.endpoint, clientNonce: this.clientNonce, serverNonce: msg.server_nonce };
      const sp = proof(this.ticket, 'server', t);
      if (!safeEqual(sp, msg.server_proof)) {
        this.readyReject(new Error('server proof mismatch (endpoint mismatch?)'));
        return;
      }
      const cp = proof(this.ticket, 'client', t);
      this.send({ type: 'session_prove', client_proof: cp });
      this.state = 'prove';
      return;
    }
    if (msg.type === 'session_hello_ack') {
      this.state = 'ready';
      this.pipes = msg.pipes;
      this.readyResolve(msg);
      return;
    }
    if (msg.jsonrpc === '2.0' && (msg.id !== undefined)) {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else p.resolve(msg.result);
      }
    }
  }
  call(method, params, mode) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      const msg = { jsonrpc: '2.0', id, method, params };
      if (mode) msg.mode = mode;
      this.send(msg);
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('RPC timeout: ' + method));
        }
      }, 15000);
    });
  }
  async getPipe(name) {
    if (this.channels && this.channels.has(name)) return this.channels.get(name);
    const r = await this.call('broker/GetPipe', { pipe: name });
    if (!this.channels) this.channels = new Map();
    this.channels.set(name, r.channel);
    this.pipeMethods = r.methods;
    return r.channel;
  }
  /** 由客户端代发 HTTP，自动携带登录态 */
  async fetch(path, method = 'GET', bodyObj = null) {
    const channel = await this.getPipe('wb.request');
    const params = { method, path, headers: { 'content-type': 'application/json' } };
    if (bodyObj !== null) params.body_b64 = Buffer.from(JSON.stringify(bodyObj), 'utf8').toString('base64');
    return this.call(channel + '/http.fetch', params, 'call');
  }
  close() { try { this.sock.destroy(); } catch (e) {} }
}

module.exports = { WbipcClient, loadEndpoint };

// 直接运行时做一次握手自检
if (require.main === module) {
  (async () => {
    const { endpoint, ticket } = loadEndpoint();
    const c = new WbipcClient(endpoint, ticket);
    try {
      const ack = await c.connect();
      console.log('握手成功, state =', c.state);
      console.log('可见 pipes =', JSON.stringify(ack.pipes));
      c.close();
    } catch (e) {
      console.error('握手失败:', e.message);
      process.exit(1);
    }
  })();
}
