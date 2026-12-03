#!/usr/bin/env node
/**
 * Coolink Hub —— 服务模式服务端，实现 docs/PROTOCOL-SERVICE.md (v1) 的全部契约。
 *
 * 只依赖 Node 内置模块，Windows 下 `node hub.mjs` 即可运行。
 * 一个进程 = 一个 hub = 一间房；同一口令的人进同一间房。
 *
 * 约定：消息正文、图片内容、完整口令一律不进日志。
 */

import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const V = 1;
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const HERE = path.dirname(fileURLToPath(import.meta.url));

const MIME_RE = /^image\/(png|jpeg|webp|gif)$/i;
const SHA_RE = /^[0-9a-f]{64}$/;
const ID_RE = /^COO-[A-Z0-9]{4,10}-[A-Z0-9]{4,10}$/i;
const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const DEFAULTS = {
  host: '0.0.0.0',
  port: 45880,
  maxText: 4000,
  maxImage: 8 * 1024 * 1024,
  msgPerMin: 40,
  inlineMaxBytes: 256 * 1024,
  wsMaxFrameBytes: 1024 * 1024,
  historyMax: 500,
  historyTtlHours: 24,
  ackTimeoutMs: 10_000,
  ackMaxRetries: 3,
  heartbeatTimeoutMs: 60_000,
  // 客户端用 20 秒没广播就标离线的规则；定期推一次成员表让它刷新 lastSeen。
  membersPushMs: 10_000,
  adminLan: false,
  ban: [],
};

/* ------------------------------------------------------------------ */
/* 工具                                                                 */
/* ------------------------------------------------------------------ */

function log(...parts) {
  console.log(`[${new Date().toISOString()}]`, ...parts);
}

/** 口令进日志只留前 2 后 2。 */
function mask(secret) {
  if (typeof secret !== 'string' || !secret) return '(空)';
  return `${secret.slice(0, 2)}***${secret.slice(-2)}`;
}

/** 定时安全比较：长度不等也走一次 timingSafeEqual，不用 ==。 */
function safeEqual(a, b) {
  const x = Buffer.from(typeof a === 'string' ? a : '', 'utf8');
  const y = Buffer.from(typeof b === 'string' ? b : '', 'utf8');
  const n = Math.max(x.length, y.length, 1);
  const px = Buffer.alloc(n);
  const py = Buffer.alloc(n);
  x.copy(px);
  y.copy(py);
  return crypto.timingSafeEqual(px, py) && x.length === y.length;
}

function nonce() {
  return crypto.randomBytes(8).toString('hex');
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    const key = eq >= 0 ? arg.slice(2, eq) : arg.slice(2);
    const value = eq >= 0
      ? arg.slice(eq + 1)
      : (argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : true);
    out[key] = value;
  }
  return out;
}

function help() {
  console.log(`Coolink Hub v${V}
用法: node hub.mjs [选项]

  --config <文件>      配置文件路径（默认 ./config.json，不存在会自动生成并写入随机口令）
  --token <口令>       聊天口令，发给 Coo（环境变量 COOLINK_TOKEN）
  --admin-token <口令> 管理口令，进 /admin（环境变量 COOLINK_ADMIN_TOKEN）
  --host <地址>        默认 0.0.0.0
  --port <端口>        默认 45880
  --data-dir <目录>    历史与 blob 的存放位置（默认 ./data）
  --max-text <n>       正文上限，默认 4000
  --max-image <n>      单图字节上限，默认 8388608
  --msg-per-min <n>    每发送方每分钟消息上限，默认 40
  --help               显示本帮助

Windows 可直接双击 start-hub.cmd。
客户端地址: ws://<本机IP>:<port>/v1/socket
上传地址:   http://<本机IP>:<port>/v1/blob
`);
}

function loadConfig() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    help();
    process.exit(0);
  }

  const file = path.resolve(
    typeof args.config === 'string' ? args.config
      : (process.env.COOLINK_CONFIG || path.join(HERE, 'config.json')),
  );
  let disk = {};
  try {
    disk = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!disk || typeof disk !== 'object' || Array.isArray(disk)) disk = {};
  } catch {
    disk = {};
  }

  const pick = (...values) => values.find((v) => v !== undefined && v !== null && v !== '');
  const posInt = (value, fallback) => {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
  };

  // 聊天口令发给所有 Coo；管理口令只给操作者，权限更大，绝不共用。
  let token = pick(args.token, process.env.COOLINK_TOKEN, disk.token);
  if (typeof token !== 'string') token = '';
  let adminToken = pick(args['admin-token'], process.env.COOLINK_ADMIN_TOKEN, disk.adminToken);
  if (typeof adminToken !== 'string') adminToken = '';
  const missing = !token || !adminToken;
  if (!token) token = crypto.randomBytes(24).toString('base64url');
  if (!adminToken) adminToken = crypto.randomBytes(24).toString('base64url');
  if (missing) {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify({ ...disk, token, adminToken }, null, 2)}\n`, { mode: 0o600 });
      log(`口令不完整，已生成缺失项并写入 ${file}`);
    } catch (err) {
      log('写入配置文件失败：', err.message);
    }
  }

  const cfg = {
    host: String(pick(args.host, process.env.COOLINK_HOST, disk.host, DEFAULTS.host)),
    port: posInt(pick(args.port, process.env.COOLINK_PORT, disk.port), DEFAULTS.port),
    token,
    adminToken,
    maxText: posInt(pick(args['max-text'], process.env.COOLINK_MAX_TEXT, disk.maxText), DEFAULTS.maxText),
    maxImage: posInt(pick(args['max-image'], process.env.COOLINK_MAX_IMAGE, disk.maxImage), DEFAULTS.maxImage),
    msgPerMin: posInt(pick(args['msg-per-min'], process.env.COOLINK_MSG_PER_MIN, disk.msgPerMin), DEFAULTS.msgPerMin),
    inlineMaxBytes: posInt(disk.inlineMaxBytes, DEFAULTS.inlineMaxBytes),
    wsMaxFrameBytes: posInt(disk.wsMaxFrameBytes, DEFAULTS.wsMaxFrameBytes),
    historyMax: posInt(disk.historyMax, DEFAULTS.historyMax),
    historyTtlMs: posInt(disk.historyTtlHours, DEFAULTS.historyTtlHours) * 3600_000,
    ackTimeoutMs: posInt(disk.ackTimeoutMs, DEFAULTS.ackTimeoutMs),
    ackMaxRetries: posInt(disk.ackMaxRetries, DEFAULTS.ackMaxRetries),
    heartbeatTimeoutMs: posInt(disk.heartbeatTimeoutMs, DEFAULTS.heartbeatTimeoutMs),
    membersPushMs: posInt(disk.membersPushMs, DEFAULTS.membersPushMs),
    adminLan: disk.adminLan === true,
    dataDir: path.resolve(String(pick(
      args['data-dir'], process.env.COOLINK_DATA_DIR, disk.dataDir, path.join(HERE, 'data'),
    ))),
    ban: Array.isArray(disk.ban) ? disk.ban.filter((s) => typeof s === 'string') : [],
    configFile: file,
  };
  return cfg;
}

const cfg = loadConfig();
fs.mkdirSync(cfg.dataDir, { recursive: true });

/* ------------------------------------------------------------------ */
/* WebSocket 帧编解码（手写，只为不装任何依赖）                         */
/* ------------------------------------------------------------------ */

function encodeFrame(opcode, payload) {
  const len = payload.length;
  let head;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = len;
  } else if (len <= 65535) {
    head = Buffer.alloc(4);
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode; // 服务端发帧永远 FIN=1、不掩码
  return Buffer.concat([head, payload]);
}

/** 返回 null 表示字节还不够；抛错表示协议违规。 */
function parseFrame(buf) {
  if (buf.length < 2) return null;
  const fin = (buf[0] & 0x80) !== 0;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;

  if (len === 126) {
    if (buf.length < offset + 2) return null;
    len = buf.readUInt16BE(offset);
    offset += 2;
  } else if (len === 127) {
    if (buf.length < offset + 8) return null;
    const big = buf.readBigUInt64BE(offset);
    offset += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('frame too large');
    len = Number(big);
  }
  if (len > cfg.wsMaxFrameBytes) throw new Error('frame too large');

  let mask = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    mask = buf.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + len) return null;

  const payload = Buffer.from(buf.subarray(offset, offset + len));
  if (mask) {
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i % 4];
  }
  return { fin, opcode, masked, payload, consumed: offset + len };
}

const utf8 = new TextDecoder('utf-8', { fatal: true });

/* ------------------------------------------------------------------ */
/* 连接                                                                 */
/* ------------------------------------------------------------------ */

class Peer {
  constructor(socket, hub, headerAuthed) {
    this.socket = socket;
    this.hub = hub;
    this.headerAuthed = headerAuthed;
    this.id = null;
    this.info = null;
    this.lastFrameAt = Date.now();
    this.buf = Buffer.alloc(0);
    this.frag = null;
    this.dead = false;
    this.lagging = false;
    this.closeReason = 'error';
    this.msgTimes = [];

    socket.setNoDelay(true);
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', () => this.shutdown());
    socket.on('close', () => this.shutdown());
  }

  onData(chunk) {
    if (this.dead) return;
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length) {
      let frame;
      try {
        frame = parseFrame(this.buf);
      } catch {
        this.shutdown(1009);
        return;
      }
      if (!frame) break;
      this.buf = this.buf.subarray(frame.consumed);
      this.onFrame(frame);
      if (this.dead) return;
    }
  }

  onFrame(frame) {
    this.lastFrameAt = Date.now();
    if (this.info) this.info.lastSeen = new Date().toISOString();
    if (!frame.masked) {
      this.shutdown(1002); // 客户端帧必须掩码
      return;
    }
    const op = frame.opcode;

    if (op === 0x8) {
      this.closeReason = 'bye';
      this.shutdown(1000);
      return;
    }
    if (op === 0x9) {
      this.raw(0xa, frame.payload); // pong 原样带回 payload
      return;
    }
    if (op === 0xa) return;
    if (op === 0x2) {
      this.shutdown(1003); // 协议不定义二进制帧
      return;
    }
    if (op !== 0x0 && op !== 0x1) {
      this.shutdown(1002);
      return;
    }
    if (op === 0x0 && !this.frag) {
      this.shutdown(1002);
      return;
    }

    if (!this.frag) this.frag = { text: null, parts: [] };
    const acc = this.frag;
    if (acc.text === null && op === 0x1) {
      try {
        acc.text = utf8.decode(frame.payload);
      } catch {
        this.shutdown(1007);
        return;
      }
    } else if (acc.text === null) {
      acc.parts.push(Buffer.from(frame.payload));
    }
    if (!frame.fin) return;

    const text = acc.text !== null ? acc.text : Buffer.concat(acc.parts).toString('utf8');
    this.frag = null;
    this.onText(text);
  }

  onText(raw) {
    let obj;
    try {
      obj = JSON.parse(raw);
    } catch {
      this.sendError(400, 'frame is not JSON');
      return;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      this.sendError(400, 'frame is not a JSON object');
      return;
    }
    this.hub.handle(this, obj);
  }

  raw(opcode, payload) {
    if (this.dead) return;
    try {
      this.socket.write(encodeFrame(opcode, payload));
    } catch {
      this.shutdown();
    }
  }

  send(obj) {
    this.raw(0x1, Buffer.from(JSON.stringify(obj), 'utf8'));
  }

  sendError(code, message, opts = {}) {
    const body = {
      v: V,
      op: 'error',
      nonce: nonce(),
      code,
      message,
      retry: opts.retry !== false,
    };
    if (opts.retryAfter !== undefined) body.retryAfter = opts.retryAfter;
    this.send(body);
    if (opts.closeCode) this.shutdown(opts.closeCode);
  }

  shutdown(code = 1000) {
    if (this.dead) return;
    this.dead = true;
    try {
      this.socket.write(encodeFrame(0x8, Buffer.from([(code >> 8) & 0xff, code & 0xff])));
      this.socket.end();
      this.socket.destroy();
    } catch {
      // 对端已经断开，忽略。
    }
    this.hub.onClosed(this);
  }
}

/* ------------------------------------------------------------------ */
/* Hub                                                                  */
/* ------------------------------------------------------------------ */

class Hub {
  constructor() {
    this.seq = 0;
    this.peers = new Set();
    this.members = new Map();
    this.history = [];
    this.seen = new Map();
    this.pending = new Map();
    this.blobs = new Map();
    this.events = [];
    this.startedAt = Date.now();
    this.blobDir = path.join(cfg.dataDir, 'blobs');
    this.historyFile = path.join(cfg.dataDir, 'history.jsonl');
    fs.mkdirSync(this.blobDir, { recursive: true });
    this.loadState();
    this.sweeper = setInterval(() => this.sweep(), 5000);
    this.sweeper.unref?.();
    // 协议只要求进出时推 members；这里额外定期推一次，避免客户端把连着的人扫成离线。
    this.membersTimer = setInterval(() => {
      if (this.members.size) this.pushMembers();
    }, cfg.membersPushMs);
    this.membersTimer.unref?.();
  }

  /** 只记事件摘要，绝不记消息正文。 */
  event(text) {
    this.events.push({ at: new Date().toISOString(), text: String(text).slice(0, 160) });
    while (this.events.length > 100) this.events.shift();
  }

  /** 封禁列表写回配置文件，重启后仍生效。 */
  saveBan() {
    try {
      let disk = {};
      try {
        disk = JSON.parse(fs.readFileSync(cfg.configFile, 'utf8'));
      } catch { /* 配置文件可能不存在 */ }
      if (!disk || typeof disk !== 'object' || Array.isArray(disk)) disk = {};
      disk.token = cfg.token;
      disk.adminToken = cfg.adminToken;
      disk.ban = cfg.ban;
      fs.mkdirSync(path.dirname(cfg.configFile), { recursive: true });
      fs.writeFileSync(cfg.configFile, `${JSON.stringify(disk, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      log('保存封禁列表失败：', err.message);
    }
  }

  loadState() {
    try {
      const lines = fs.readFileSync(this.historyFile, 'utf8').split('\n');
      const cutoff = Date.now() - cfg.historyTtlMs;
      for (const line of lines) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        if (!Number.isInteger(rec.seq) || Date.parse(rec.at) < cutoff) continue;
        this.history.push(rec);
        this.seq = Math.max(this.seq, rec.seq);
        if (typeof rec.frame?.id === 'string') this.seen.set(rec.frame.id, rec.at);
      }
      while (this.history.length > cfg.historyMax) {
        const old = this.history.shift();
        if (old?.frame?.id) this.seen.delete(old.frame.id);
      }
    } catch {
      // 首次运行没有历史文件，正常。
    }

    try {
      for (const name of fs.readdirSync(this.blobDir)) {
        if (!name.endsWith('.json')) continue;
        const sha = name.slice(0, -5);
        if (!SHA_RE.test(sha)) continue;
        if (!fs.existsSync(path.join(this.blobDir, `${sha}.bin`))) continue;
        const meta = JSON.parse(fs.readFileSync(path.join(this.blobDir, name), 'utf8'));
        if (meta && Number.isInteger(meta.bytes)) this.blobs.set(sha, meta);
      }
    } catch {
      // 同上。
    }
  }

  appendHistory(frame) {
    const at = new Date().toISOString();
    const rec = { seq: frame.seq, at, frame };
    this.history.push(rec);
    this.seen.set(frame.id, at);
    while (this.seen.size > 5000) this.seen.delete(this.seen.keys().next().value);
    try {
      fs.appendFileSync(this.historyFile, `${JSON.stringify(rec)}\n`);
    } catch (err) {
      log('历史落盘失败：', err.message);
    }
    while (this.history.length > cfg.historyMax) this.history.shift();
  }

  memberList() {
    return [...this.members.values()]
      .map((p) => ({
        id: p.id,
        name: p.info.name,
        owner: p.info.owner,
        figure: p.info.figure,
        online: true,
        lastSeen: p.info.lastSeen,
        ...(p.lagging ? { lagging: true } : {}),
      }))
      .sort((a, b) => a.id.localeCompare(b.id));
  }

  pushMembers() {
    if (!this.members.size) return;
    const frame = { v: V, op: 'members', nonce: nonce(), members: this.memberList() };
    for (const p of this.peers) if (p.id) p.send(frame);
  }

  handle(peer, frame) {
    const op = frame.op;

    if (op === 'hello') {
      if (peer.id) {
        peer.sendError(400, 'already said hello');
        return;
      }
      this.hello(peer, frame);
      return;
    }

    // hello 之前任何别的 op → error:400，可以关连接。
    if (!peer.id) {
      peer.sendError(400, 'hello required first', { closeCode: 4002, retry: false });
      return;
    }

    switch (op) {
      case 'msg': this.msg(peer, frame); break;
      case 'ack': this.ack(peer, frame); break;
      case 'ping':
        peer.send({ v: V, op: 'pong', nonce: typeof frame.nonce === 'string' ? frame.nonce : nonce() });
        break;
      case 'members':
        peer.send({ v: V, op: 'members', nonce: nonce(), members: this.memberList() });
        break;
      case 'bye':
        peer.closeReason = 'bye';
        peer.shutdown(1000);
        break;
      default:
        // 未知 op 不关连接。
        peer.sendError(400, `unknown op: ${String(op).slice(0, 40)}`);
    }
  }

  hello(peer, frame) {
    if (!peer.headerAuthed
      && (typeof frame.token !== 'string' || !safeEqual(frame.token, cfg.token))) {
      peer.sendError(401, 'bad token', { closeCode: 4001, retry: false });
      return;
    }
    const id = frame.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      peer.sendError(400, 'invalid id', { retry: false });
      return;
    }
    if (cfg.ban.some((b) => safeEqual(b, id))) {
      peer.sendError(401, 'banned', { closeCode: 4001, retry: false });
      return;
    }
    if (this.members.has(id)) {
      peer.sendError(409, 'id already online', { closeCode: 4009, retry: false });
      return;
    }

    const name = typeof frame.name === 'string' ? frame.name.slice(0, 40) : '';
    const owner = typeof frame.owner === 'string' ? frame.owner.slice(0, 40) : '';
    const fig = frame.figure && typeof frame.figure === 'object' && !Array.isArray(frame.figure)
      ? frame.figure : {};
    const figure = {
      id: typeof fig.id === 'string' && fig.id ? fig.id.slice(0, 64) : 'whale',
      // 没报就留空：客户端见到空 scheme 会退回默认形象，不要替她猜一套配色。
      scheme: typeof fig.scheme === 'string' ? fig.scheme.slice(0, 64) : '',
    };
    let since = Number(frame.since);
    if (!Number.isFinite(since) || since < 0) since = 0;
    since = Math.floor(since);

    peer.id = id;
    peer.info = { name, owner, figure, lastSeen: new Date().toISOString() };
    peer.closeReason = 'error';
    this.members.set(id, peer);

    peer.send({
      v: V,
      op: 'welcome',
      nonce: nonce(),
      self: id,
      seq: this.seq,
      members: this.memberList(),
      limits: { maxText: cfg.maxText, maxImage: cfg.maxImage, msgPerMin: cfg.msgPerMin },
    });

    // since > seq 说明服务端重启过：只给成员表，不补消息。
    if (since <= this.seq) {
      for (const rec of this.history) {
        if (rec.seq > since) peer.send(rec.frame);
      }
    }

    const member = this.memberList().find((m) => m.id === id);
    const joined = { v: V, op: 'joined', nonce: nonce(), member };
    for (const p of this.peers) if (p !== peer && p.id) p.send(joined);
    this.pushMembers();
    this.event(`加入 ${id} since=${since}`);
    log(`成员加入 ${id} since=${since}`);
  }

  msg(peer, frame) {
    const id = frame.id;
    if (typeof id !== 'string' || !id || id.length > 80) {
      peer.sendError(400, 'invalid message id');
      return;
    }
    if (this.seen.has(id)) {
      log(`消息去重丢弃 ${id.slice(0, 8)}…`);
      return;
    }
    const to = frame.to;
    if (typeof to !== 'string' || !to) {
      peer.sendError(400, 'missing to');
      return;
    }
    const kind = frame.kind;
    if (kind !== 'text' && kind !== 'image') {
      peer.sendError(400, 'invalid kind');
      return;
    }
    const actor = frame.actor;
    if (actor !== 'coo' && actor !== 'human') {
      peer.sendError(400, 'invalid actor');
      return;
    }
    if (typeof frame.ts !== 'string' || !frame.ts) {
      peer.sendError(400, 'missing ts');
      return;
    }
    let owner;
    if (actor === 'human') {
      if (typeof frame.owner !== 'string' || !frame.owner) {
        peer.sendError(400, 'owner required when actor=human');
        return;
      }
      owner = frame.owner.slice(0, 80);
    }

    let text;
    let image;
    if (kind === 'text') {
      if (typeof frame.text !== 'string' || frame.text.length > cfg.maxText) {
        peer.sendError(413, 'text too long');
        return;
      }
      text = frame.text;
    } else {
      // kind=image 时 text 是配文，可空，但服务端要原样转手。
      if (frame.text !== undefined && frame.text !== null) {
        if (typeof frame.text !== 'string' || frame.text.length > cfg.maxText) {
          peer.sendError(413, 'text too long');
          return;
        }
        text = frame.text;
      }
      const im = frame.image;
      if (!im || typeof im !== 'object' || Array.isArray(im)) {
        peer.sendError(400, 'missing image');
        return;
      }
      const mime = typeof im.mime === 'string' ? im.mime.toLowerCase() : '';
      if (!MIME_RE.test(mime)) {
        peer.sendError(400, 'unsupported image mime');
        return;
      }
      if (typeof im.inline === 'string') {
        const b64 = im.inline.replace(/\s+/g, '');
        if (!B64_RE.test(b64) || b64.length === 0) {
          peer.sendError(400, 'image.inline is not base64');
          return;
        }
        const bytes = Buffer.from(b64, 'base64').length;
        if (bytes > cfg.inlineMaxBytes) {
          peer.sendError(413, 'inline image too large');
          return;
        }
        image = { mime, inline: b64, bytes };
      } else {
        const sha = typeof im.sha256 === 'string' ? im.sha256.toLowerCase() : '';
        if (!SHA_RE.test(sha)) {
          peer.sendError(400, 'invalid image sha256');
          return;
        }
        const bytes = Number(im.bytes);
        if (!Number.isInteger(bytes) || bytes < 1 || bytes > cfg.maxImage) {
          peer.sendError(413, 'image too large');
          return;
        }
        image = { sha256: sha, mime, bytes };
      }
      if (typeof im.name === 'string') image.name = im.name.slice(0, 120);
    }

    // 按发送方限流，ack / ping 不计入。
    const now = Date.now();
    peer.msgTimes = peer.msgTimes.filter((t) => now - t < 60_000);
    if (peer.msgTimes.length >= cfg.msgPerMin) {
      const retryAfter = Math.max(1, Math.ceil((60_000 - (now - peer.msgTimes[0])) / 1000));
      peer.sendError(429, 'rate limited', { retryAfter });
      return;
    }
    peer.msgTimes.push(now);

    if (to !== '*' && !this.members.has(to)) {
      peer.sendError(404, 'target not found');
      return;
    }
    // from 按连接身份覆写，忽略客户端自称的 from。
    this.deliver(peer.id, { id, to, kind, text, image, actor, owner, ts: frame.ts, nonce: frame.nonce });
  }

  /** WebSocket 与 Web 面板共用的投递出口。 */
  deliver(from, frame) {
    let targets;
    if (frame.to === '*') {
      targets = [...this.members.values()].filter((p) => p.id !== from);
    } else {
      const target = this.members.get(frame.to);
      if (!target) return { ok: false, code: 404 };
      targets = [target];
    }

    const seq = ++this.seq;
    // 收信那头要显示「谁说的」：名字带上，否则对方只能看到一个 ID。
    const sender = this.members.get(from);
    const out = {
      v: V,
      op: 'msg',
      nonce: typeof frame.nonce === 'string' ? frame.nonce : nonce(),
      id: frame.id,
      seq,
      from,
      ...(sender?.info?.name ? { name: sender.info.name } : {}),
      to: frame.to,
      kind: frame.kind,
      ...(frame.text !== undefined ? { text: frame.text } : {}),
      ...(frame.image ? { image: frame.image } : {}),
      actor: frame.actor,
      ...(frame.owner ? { owner: frame.owner } : {}),
      ts: frame.ts,
    };
    this.appendHistory(out);
    this.event(`消息 #${seq} ${frame.kind} ${frame.actor} → ${frame.to}`);
    if (!targets.length) return { ok: true, seq, recipients: 0 };

    const entry = { id: frame.id, frame: out, recipients: new Set(targets), attempts: 0, timer: null };
    for (const target of targets) target.send(out);
    this.schedule(entry);
    return { ok: true, seq, recipients: targets.length };
  }

  schedule(entry) {
    entry.timer = setTimeout(() => {
      if (!entry.recipients.size) {
        this.pending.delete(entry.id);
        return;
      }
      if (entry.attempts >= cfg.ackMaxRetries) {
        for (const p of entry.recipients) p.lagging = true;
        this.pending.delete(entry.id);
        log(`消息 ${entry.id.slice(0, 8)}… 达最大重发次数，${entry.recipients.size} 人标记 lagging`);
        this.pushMembers();
        return;
      }
      entry.attempts += 1;
      for (const p of entry.recipients) p.send(entry.frame);
      this.event(`重发 ${entry.id.slice(0, 8)}… #${entry.attempts}`);
      log(`消息 ${entry.id.slice(0, 8)}… 重发 #${entry.attempts}`);
      this.schedule(entry);
    }, cfg.ackTimeoutMs);
    entry.timer.unref?.();
    this.pending.set(entry.id, entry);
  }

  ack(peer, frame) {
    if (typeof frame.id !== 'string') {
      peer.sendError(400, 'missing ack id');
      return;
    }
    const entry = this.pending.get(frame.id);
    if (!entry) return;
    entry.recipients.delete(peer);
    if (peer.lagging) {
      peer.lagging = false;
      this.pushMembers();
    }
    if (!entry.recipients.size) {
      clearTimeout(entry.timer);
      this.pending.delete(frame.id);
    }
  }

  onClosed(peer) {
    if (peer.id && this.members.get(peer.id) === peer) {
      this.members.delete(peer.id);
      const left = { v: V, op: 'left', nonce: nonce(), id: peer.id, reason: peer.closeReason };
      for (const p of this.peers) if (p !== peer) p.send(left);
      this.pushMembers();
      this.event(`离开 ${peer.id} (${peer.closeReason})`);
      log(`成员离开 ${peer.id} (${peer.closeReason})`);
    }
    for (const [id, entry] of this.pending) {
      if (!entry.recipients.has(peer)) continue;
      entry.recipients.delete(peer);
      if (!entry.recipients.size) {
        clearTimeout(entry.timer);
        this.pending.delete(id);
      }
    }
    this.peers.delete(peer);
  }

  sweep() {
    const now = Date.now();
    for (const peer of [...this.peers]) {
      if (now - peer.lastFrameAt <= cfg.heartbeatTimeoutMs) continue;
      peer.closeReason = 'timeout';
      log(`心跳超时 ${peer.id || '(未报到)'}`);
      peer.shutdown(1001);
    }
  }
}

const hub = new Hub();

/* ------------------------------------------------------------------ */
/* HTTP：blob 端点                                                      */
/* ------------------------------------------------------------------ */

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function json(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function bearer(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return null;
  const match = /^Bearer\s+(.+)$/i.exec(header.trim());
  return match ? match[1].trim() : null;
}

function httpAuth(req, res) {
  const token = bearer(req);
  if (!token || !safeEqual(token, cfg.token)) {
    json(res, 401, { error: 'unauthorized' });
    return false;
  }
  return true;
}

function adminAuth(req, res) {
  const token = bearer(req);
  if (!token || !safeEqual(token, cfg.adminToken)) {
    json(res, 401, { error: 'unauthorized' });
    return false;
  }
  return true;
}

function readLimited(req, limit) {
  return new Promise((resolve, reject) => {
    const raw = req.headers['content-length'];
    const declared = Number(raw);
    if (typeof raw !== 'string' || !Number.isInteger(declared) || declared < 0 || declared > limit) {
      req.resume();
      reject(new HttpError(400, 'bad or oversized content-length'));
      return;
    }
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > declared) {
        settled = true;
        reject(new HttpError(400, 'content-length mismatch'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (size !== declared) reject(new HttpError(400, 'content-length mismatch'));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

async function postBlob(req, res) {
  if (!httpAuth(req, res)) return;
  const mime = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!MIME_RE.test(mime)) {
    req.resume();
    json(res, 400, { error: 'unsupported content type' });
    return;
  }
  const claimed = req.headers['x-coolink-sha256'];
  if (typeof claimed !== 'string' || !SHA_RE.test(claimed.toLowerCase())) {
    req.resume();
    json(res, 400, { error: 'invalid X-Coolink-Sha256' });
    return;
  }
  const sha = claimed.toLowerCase();

  let bytes;
  try {
    bytes = await readLimited(req, cfg.maxImage);
  } catch (err) {
    json(res, err.status || 400, { error: err.message });
    return;
  }
  const actual = crypto.createHash('sha256').update(bytes).digest('hex');
  if (!safeEqual(actual, sha)) {
    json(res, 400, { error: 'sha256 mismatch' });
    return;
  }

  const existing = hub.blobs.get(sha);
  const bin = path.join(hub.blobDir, `${sha}.bin`);
  if (existing && fs.existsSync(bin)) {
    // 内容寻址，幂等：同一 sha 不重复写盘。
    json(res, 200, { sha256: sha, bytes: existing.bytes });
    return;
  }

  const tmp = `${bin}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, bytes);
    fs.renameSync(tmp, bin);
    const meta = { mime, bytes: bytes.length };
    fs.writeFileSync(path.join(hub.blobDir, `${sha}.json`), JSON.stringify(meta));
    hub.blobs.set(sha, meta);
    hub.event(`blob ${sha.slice(0, 12)}… ${bytes.length}B ${mime}`);
    log(`blob 入库 ${sha.slice(0, 12)}… ${bytes.length}B ${mime}`);
    json(res, 200, { sha256: sha, bytes: bytes.length });
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    log('blob 写盘失败：', err.message);
    json(res, 500, { error: 'internal error' });
  }
}

function getBlob(req, res, pathname) {
  if (!httpAuth(req, res)) return;
  let sha;
  try {
    sha = decodeURIComponent(pathname.slice('/v1/blob/'.length)).toLowerCase();
  } catch {
    json(res, 400, { error: 'invalid sha256' });
    return;
  }
  if (!SHA_RE.test(sha)) {
    json(res, 400, { error: 'invalid sha256' });
    return;
  }
  const meta = hub.blobs.get(sha);
  const bin = path.join(hub.blobDir, `${sha}.bin`);
  if (!meta || !fs.existsSync(bin)) {
    json(res, 404, { error: 'not found' });
    return;
  }
  res.writeHead(200, {
    'content-type': meta.mime,
    'content-length': meta.bytes,
    'cache-control': 'immutable',
    'x-content-type-options': 'nosniff',
  });
  fs.createReadStream(bin).pipe(res);
}

/* ------------------------------------------------------------------ */
/* Web 管理面板（非协议内容，默认只认回环地址）                         */
/* ------------------------------------------------------------------ */

function isLoopback(req) {
  const remote = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  if (remote !== '127.0.0.1' && remote !== '::1') return false;
  try {
    const host = new URL(`http://${String(req.headers.host || '')}`).hostname;
    return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
  } catch {
    return false;
  }
}

function adminGuard(req, res) {
  if (!cfg.adminLan && !isLoopback(req)) {
    json(res, 403, { error: 'admin panel is loopback only' });
    return false;
  }
  return adminAuth(req, res);
}

function readJsonBody(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    req.on('data', (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        reject(new HttpError(413, 'request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new HttpError(400, 'body is not JSON'));
      }
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

const ADMIN_PAGES = {
  '/admin/': ['index.html', 'text/html; charset=utf-8'],
  '/admin/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/admin/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/admin/style.css': ['style.css', 'text/css; charset=utf-8'],
};

function serveAdminPage(res, pathname) {
  const page = ADMIN_PAGES[pathname];
  if (!page) {
    json(res, 404, { error: 'not found' });
    return;
  }
  try {
    const body = fs.readFileSync(path.join(HERE, 'web', page[0]));
    res.writeHead(200, {
      'content-type': page[1],
      'content-length': body.length,
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    });
    res.end(body);
  } catch {
    json(res, 404, { error: 'not found' });
  }
}

function adminState() {
  return {
    v: V,
    startedAt: new Date(hub.startedAt).toISOString(),
    uptimeSec: Math.floor((Date.now() - hub.startedAt) / 1000),
    port: server.address()?.port ?? cfg.port,
    seq: hub.seq,
    online: hub.members.size,
    connections: hub.peers.size,
    pending: hub.pending.size,
    limits: { maxText: cfg.maxText, maxImage: cfg.maxImage, msgPerMin: cfg.msgPerMin },
    chatToken: cfg.token,
    adminToken: cfg.adminToken,
    adminLan: cfg.adminLan,
    membersPushMs: cfg.membersPushMs,
    members: hub.memberList(),
    messages: hub.history.slice(-30).reverse().map((r) => ({ ...r.frame, at: r.at })),
    bans: [...cfg.ban],
    events: hub.events.slice(-30).reverse(),
  };
}

async function handleAdmin(req, res, pathname) {
  // 静态页面不带口令也要能看到，否则浏览器直接吃 401 JSON，登录框永远出不来。
  if (req.method === 'GET' && ADMIN_PAGES[pathname]) {
    serveAdminPage(res, pathname);
    return;
  }

  // 只有数据接口需要鉴权。
  if (!adminGuard(req, res)) return;

  if (req.method === 'GET' && pathname === '/admin/api/state') {
    json(res, 200, adminState());
    return;
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch (err) {
    json(res, err.status || 400, { error: err.message });
    return;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    json(res, 400, { error: 'body is not an object' });
    return;
  }

  if (req.method === 'POST' && pathname === '/admin/api/send') {
    const from = body.from;
    if (typeof from !== 'string' || !hub.members.has(from)) {
      json(res, 400, { error: 'from must be an online Coo id' });
      return;
    }
    const to = typeof body.to === 'string' && body.to ? body.to : '*';
    const kind = body.kind === 'image' ? 'image' : 'text';
    const actor = body.actor === 'coo' ? 'coo' : 'human';
    const owner = typeof body.owner === 'string' ? body.owner.slice(0, 80) : '';
    if (actor === 'human' && !owner) {
      json(res, 400, { error: 'owner is required when actor=human' });
      return;
    }
    let text;
    let image;
    if (kind === 'text') {
      text = typeof body.text === 'string' ? body.text : '';
      if (text.length > cfg.maxText) {
        json(res, 413, { error: 'text too long' });
        return;
      }
    } else {
      const im = body.image;
      if (!im || typeof im !== 'object' || Array.isArray(im)) {
        json(res, 400, { error: 'missing image' });
        return;
      }
      const mime = typeof im.mime === 'string' ? im.mime.toLowerCase() : '';
      if (!MIME_RE.test(mime)) {
        json(res, 400, { error: 'unsupported image mime' });
        return;
      }
      if (typeof im.inline === 'string') {
        const b64 = im.inline.replace(/\s+/g, '');
        if (!B64_RE.test(b64) || Buffer.from(b64, 'base64').length > cfg.inlineMaxBytes) {
          json(res, 413, { error: 'inline image too large or invalid' });
          return;
        }
        image = { mime, inline: b64, bytes: Buffer.from(b64, 'base64').length };
      } else {
        const sha = typeof im.sha256 === 'string' ? im.sha256.toLowerCase() : '';
        const bytes = Number(im.bytes);
        if (!SHA_RE.test(sha) || !Number.isInteger(bytes) || bytes < 1 || bytes > cfg.maxImage) {
          json(res, 400, { error: 'invalid image reference' });
          return;
        }
        image = { sha256: sha, mime, bytes };
      }
      if (typeof body.text === 'string') text = body.text.slice(0, cfg.maxText);
    }
    const result = hub.deliver(from, {
      id: crypto.randomUUID(),
      to,
      kind,
      text,
      image,
      actor,
      owner,
      ts: new Date().toISOString(),
    });
    if (!result.ok) {
      json(res, 404, { error: 'target not found' });
      return;
    }
    json(res, 200, { ok: true, ...result });
    return;
  }

  if (req.method === 'POST' && pathname === '/admin/api/ban') {
    const id = body.id;
    if (typeof id !== 'string' || !ID_RE.test(id)) {
      json(res, 400, { error: 'invalid Coo id' });
      return;
    }
    if (!cfg.ban.includes(id)) cfg.ban.push(id);
    hub.saveBan();
    hub.event(`封禁 ${id}`);
    json(res, 200, { ok: true, bans: cfg.ban });
    return;
  }

  if (req.method === 'POST' && pathname === '/admin/api/unban') {
    const id = body.id;
    if (typeof id !== 'string') {
      json(res, 400, { error: 'invalid Coo id' });
      return;
    }
    cfg.ban = cfg.ban.filter((item) => item !== id);
    hub.saveBan();
    hub.event(`解封 ${id}`);
    json(res, 200, { ok: true, bans: cfg.ban });
    return;
  }

  json(res, 404, { error: 'not found' });
}

async function handleHttp(req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/health') {
    json(res, 200, { ok: true, v: V });
    return;
  }
  if (url.pathname === '/admin' || url.pathname.startsWith('/admin/')) {
    await handleAdmin(req, res, url.pathname === '/admin' ? '/admin/' : url.pathname);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/blob') {
    await postBlob(req, res);
    return;
  }
  if (req.method === 'GET' && url.pathname.startsWith('/v1/blob/')) {
    getBlob(req, res, url.pathname);
    return;
  }
  json(res, 404, { error: 'not found' });
}

/* ------------------------------------------------------------------ */
/* HTTP 服务 + WebSocket 升级                                           */
/* ------------------------------------------------------------------ */

function rejectUpgrade(socket, code) {
  const reason = { 400: 'Bad Request', 401: 'Unauthorized', 404: 'Not Found' }[code] || 'Error';
  try {
    socket.write(`HTTP/1.1 ${code} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.end();
  } catch { /* 忽略 */ }
}

function onUpgrade(req, socket, head) {
  const url = new URL(req.url || '/', 'http://localhost');
  if (url.pathname !== '/v1/socket') {
    rejectUpgrade(socket, 404);
    return;
  }
  const upgrade = String(req.headers.upgrade || '').toLowerCase();
  const connection = String(req.headers.connection || '');
  if (upgrade !== 'websocket' || !/(^|,\s*)upgrade($|,)/i.test(connection)) {
    rejectUpgrade(socket, 400);
    return;
  }
  const key = req.headers['sec-websocket-key'];
  if (typeof key !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(key)
    || String(req.headers['sec-websocket-version']) !== '13') {
    rejectUpgrade(socket, 400);
    return;
  }
  const announcedVersion = req.headers['x-coolink-version'];
  if (announcedVersion !== undefined && Number(announcedVersion) !== V) {
    rejectUpgrade(socket, 400);
    return;
  }

  const token = bearer(req);
  let headerAuthed = false;
  if (token !== null) {
    if (!safeEqual(token, cfg.token)) {
      rejectUpgrade(socket, 401); // 头里有口令且错 → 升级阶段拒绝
      return;
    }
    headerAuthed = true;
  }
  // 头里没有则允许升级，等首帧 hello.token；两者都有以头为准。

  const accept = crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );

  const peer = new Peer(socket, hub, headerAuthed);
  hub.peers.add(peer);
  if (head && head.length) peer.onData(head);
  log(`新连接 ${req.socket.remoteAddress || '?'} ${headerAuthed ? '头鉴权' : '首帧鉴权'}`);
}

const server = http.createServer((req, res) => {
  handleHttp(req, res).catch((err) => {
    log('HTTP 处理失败：', err.message);
    if (!res.headersSent) json(res, 500, { error: 'internal error' });
    else res.destroy();
  });
});
server.on('upgrade', onUpgrade);
server.on('error', (err) => {
  log('监听失败：', err.message);
  process.exitCode = 1;
});

server.listen(cfg.port, cfg.host, () => {
  const port = server.address().port;
  log(`Coolink Hub v${V} 已启动  http://${cfg.host}:${port}`);
  log(`聊天口令 ${mask(cfg.token)}   管理口令 ${mask(cfg.adminToken)}   数据目录 ${cfg.dataDir}`);
  const ips = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family === 'IPv4' && !item.internal) ips.push(item.address);
    }
  }
  for (const ip of new Set(ips)) log(`客户端填 ws://${ip}:${port}/v1/socket`);
  log(`管理面板（仅本机） http://127.0.0.1:${port}/admin/`);
});

let stopping = false;
function stop() {
  if (stopping) return;
  stopping = true;
  log('正在关闭…');
  for (const peer of [...hub.peers]) peer.shutdown(1001);
  clearInterval(hub.sweeper);
  clearInterval(hub.membersTimer);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 1000).unref();
}
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
