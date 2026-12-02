/**
 * 服务模式的客户端：一条 WebSocket 连到 hub，按 docs/PROTOCOL-SERVICE.md v1 说话。
 *
 * 只依赖 Node 内置模块——WebSocket 这层自己写（握手 + 帧），和 server/hub.mjs 对称。
 * 这一层只管线缆：连、断、重连、心跳、回执、图片搬运。谁的消息、要不要叫醒她，
 * 由 world.ts 决定。
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { request as httpRequest, type IncomingMessage as NodeResponse } from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Socket } from 'node:net';
import type { Logger } from 'cortico/core/types.ts';
import { cleanFigure } from './protocol.ts';

export const HUB_PROTOCOL = 1;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** 小图内联，大图走 blob。和协议 §7 的 256 KiB 对齐。 */
export const INLINE_MAX_BYTES = 256 * 1024;

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const PING_MS = 20_000;
const SILENCE_MS = 45_000;
const BACKOFF = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000];

export type HubStatus = 'off' | 'connecting' | 'online' | 'backoff';

export interface HubFigure {
  id: string;
  scheme: string;
}

export interface HubMember {
  id: string;
  name: string;
  owner: string;
  figure: HubFigure;
  online: boolean;
  lastSeen: string;
}

export interface HubIncoming {
  id: string;
  from: string;
  name: string;
  to: string;
  text: string;
  actor: 'coo' | 'human';
  owner: string;
  sentAt: string;
  image: { mime: string; bytes: Uint8Array; name: string } | null;
}

export interface HubSelf {
  id: string;
  name: string;
  owner: string;
  figure: HubFigure;
}

export interface HubDeps {
  url: string;
  token: string;
  self: () => HubSelf;
  /** 上次收下的最大 seq，重连时补发用。 */
  since: () => number;
  onSeq: (seq: number) => void;
  onStatus: (status: HubStatus, detail: string) => void;
  onWelcome: (info: { self: string; seq: number; members: HubMember[] }) => void;
  onMembers: (members: HubMember[]) => void;
  onJoined: (member: HubMember) => void;
  onLeft: (id: string, reason: string) => void;
  /** 收一条消息；抛错就当没收到，不回执。 */
  onMessage: (msg: HubIncoming) => Promise<void>;
  onError: (code: number, message: string) => void;
  log: Logger;
}

export interface HubSendInput {
  to: string;
  text: string;
  actor: 'coo' | 'human';
  owner?: string;
  image?: { mime: string; bytes: Uint8Array; name: string } | null;
}

/** 日志里只留前 2 后 2，别的都不打。 */
function mask(secret: string): string {
  if (!secret) return '(空)';
  return `${secret.slice(0, 2)}***${secret.slice(-2)}`;
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 客户端发帧必须掩码；服务端发来的不带掩码。 */
function encodeClientFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let head: Buffer;
  if (len < 126) {
    head = Buffer.alloc(2);
    head[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    head = Buffer.alloc(4);
    head[1] = 0x80 | 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[1] = 0x80 | 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  head[0] = 0x80 | opcode;
  const maskKey = randomBytes(4);
  const masked = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ maskKey[i % 4];
  return Buffer.concat([head, maskKey, masked]);
}

/** 返回 null 表示字节还不够。 */
function parseServerFrame(buf: Buffer): { opcode: number; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) return null;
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
    if (big > BigInt(MAX_IMAGE_BYTES * 2)) return null;
    len = Number(big);
  }
  let maskKey: Buffer | null = null;
  if (masked) {
    if (buf.length < offset + 4) return null;
    maskKey = buf.subarray(offset, offset + 4);
    offset += 4;
  }
  if (buf.length < offset + len) return null;
  const payload = Buffer.from(buf.subarray(offset, offset + len));
  if (maskKey) {
    for (let i = 0; i < payload.length; i += 1) payload[i] ^= maskKey[i % 4];
  }
  return { opcode, payload, consumed: offset + len };
}

function httpBaseOf(wsUrl: string): string {
  const url = new URL(wsUrl);
  const scheme = url.protocol === 'wss:' ? 'https:' : 'http:';
  return `${scheme}//${url.host}`;
}

export class HubClient {
  private socket: Socket | null = null;
  private status: HubStatus = 'off';
  private detail = '';
  private buf: Buffer = Buffer.alloc(0);
  private frag: { text: string | null; parts: Buffer[] } | null = null;
  private pingTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private lastInboundAt = 0;
  private attempt = 0;
  private closed = false;
  private selfId = '';
  private readonly seen = new Set<string>();
  private readonly seenOrder: string[] = [];

  constructor(private readonly deps: HubDeps) {}

  statusLine(): { status: HubStatus; detail: string; url: string; id: string } {
    return { status: this.status, detail: this.detail, url: this.deps.url, id: this.selfId };
  }

  get isOnline(): boolean {
    return this.status === 'online';
  }

  start(): void {
    this.closed = false;
    this.attempt = 0;
    this.connect();
  }

  stop(): void {
    this.closed = true;
    this.clearTimers();
    this.setStatus('off', '已关闭');
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      try {
        socket.write(encodeClientFrame(0x8, Buffer.from([0x03, 0xe8])));
        socket.end();
      } catch {
        // 已经断了。
      }
      socket.destroy();
    }
  }

  /** 手动重连：清掉退避，立刻再试一次。 */
  reconnect(): void {
    this.clearTimers();
    this.killSocket();
    this.attempt = 0;
    this.connect();
  }

  // ---- 连接 ----

  private connect(): void {
    if (this.closed) return;
    let url: URL;
    try {
      url = new URL(this.deps.url);
    } catch {
      this.setStatus('off', '服务端地址不是合法 URL');
      return;
    }
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      this.setStatus('off', '地址要以 ws:// 或 wss:// 开头');
      return;
    }
    this.setStatus('connecting', `连 ${url.host}${url.pathname || ''}`);
    this.buf = Buffer.alloc(0);
    this.frag = null;

    const sender = url.protocol === 'wss:' ? httpsRequest : httpRequest;
    const headers: Record<string, string> = {
      Connection: 'Upgrade',
      Upgrade: 'websocket',
      'Sec-WebSocket-Version': '13',
      'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
      'X-Coolink-Version': String(HUB_PROTOCOL),
    };
    if (this.deps.token) headers.Authorization = `Bearer ${this.deps.token}`;

    const req = sender({
      host: url.hostname.replace(/^\[|\]$/g, ''),
      port: url.port || (url.protocol === 'wss:' ? 443 : 80),
      path: `${url.pathname || '/'}${url.search || ''}`,
      method: 'GET',
      headers,
    });

    req.setTimeout(15_000, () => {
      req.destroy(new Error('握手超时'));
    });

    req.on('upgrade', (res: NodeResponse, socket: Socket, head: Buffer) => {
      const accept = String(res.headers['sec-websocket-accept'] ?? '');
      const expect = createHash('sha1')
        .update(String(headers['Sec-WebSocket-Key']) + WS_GUID)
        .digest('base64');
      if (accept !== expect) {
        socket.destroy();
        this.fail('握手校验失败');
        return;
      }
      this.socket = socket;
      socket.setNoDelay(true);
      socket.on('data', (chunk: Buffer) => this.onData(chunk));
      socket.on('error', () => this.fail('连接断了'));
      socket.on('close', () => this.fail('连接被关掉'));
      this.attempt = 0;
      this.lastInboundAt = Date.now();
      this.setStatus('online', '已连接');
      this.sendHello();
      this.startPing();
      if (head && head.length) this.onData(head);
    });

    req.on('response', (res: NodeResponse) => {
      const code = res.statusCode ?? 0;
      res.resume();
      this.fail(code === 401 ? '口令不对（401）' : `服务端拒绝连接（${code}）`);
    });

    req.on('error', (err: Error) => this.fail(err.message));
    req.end();
  }

  private sendHello(): void {
    const self = this.deps.self();
    this.selfId = self.id;
    this.raw({
      v: HUB_PROTOCOL,
      op: 'hello',
      nonce: randomBytes(8).toString('hex'),
      id: self.id,
      name: self.name,
      owner: self.owner,
      figure: self.figure,
      since: this.deps.since(),
      // 头里已经带了口令；这里再带一份，是因为有些网关会吃掉 Authorization。
      ...(this.deps.token ? { token: this.deps.token } : {}),
    });
    this.deps.log.info('互联：已连上服务端', { url: this.deps.url, token: mask(this.deps.token) });
  }

  private startPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = setInterval(() => {
      if (this.status !== 'online') return;
      if (Date.now() - this.lastInboundAt > SILENCE_MS) {
        this.deps.log.warn('互联：服务端 45 秒没动静，重连');
        this.reconnect();
        return;
      }
      this.raw({ v: HUB_PROTOCOL, op: 'ping', nonce: randomBytes(8).toString('hex') });
    }, PING_MS);
    this.pingTimer.unref?.();
  }

  private fail(reason: string): void {
    if (this.closed) return;
    this.killSocket();
    this.clearTimers();
    this.setStatus('backoff', reason);
    const wait = BACKOFF[Math.min(this.attempt, BACKOFF.length - 1)];
    this.attempt += 1;
    const jitter = Math.round(wait * 0.2 * (Math.random() * 2 - 1));
    this.retryTimer = setTimeout(() => this.connect(), Math.max(500, wait + jitter));
    this.retryTimer.unref?.();
  }

  private killSocket(): void {
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    socket.removeAllListeners();
    try {
      socket.destroy();
    } catch {
      // 已经断了。
    }
  }

  private clearTimers(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private setStatus(status: HubStatus, detail: string): void {
    if (this.status === status && this.detail === detail) return;
    this.status = status;
    this.detail = detail;
    this.deps.onStatus(status, detail);
  }

  // ---- 收发 ----

  private raw(obj: unknown): void {
    const socket = this.socket;
    if (!socket) return;
    try {
      socket.write(encodeClientFrame(0x1, Buffer.from(JSON.stringify(obj), 'utf8')));
    } catch {
      this.fail('写不出去');
    }
  }

  private onData(chunk: Buffer): void {
    this.lastInboundAt = Date.now();
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length) {
      const frame = parseServerFrame(this.buf);
      if (!frame) break;
      this.buf = this.buf.subarray(frame.consumed);
      this.onFrame(frame.opcode, frame.payload);
    }
  }

  private onFrame(opcode: number, payload: Buffer): void {
    if (opcode === 0x8) {
      const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
      this.fail(`服务端关闭（${code}）`);
      return;
    }
    if (opcode === 0x9) {
      const socket = this.socket;
      if (socket) {
        try {
          socket.write(encodeClientFrame(0xa, payload));
        } catch {
          this.fail('写不出去');
        }
      }
      return;
    }
    if (opcode === 0xa) return;
    if (opcode !== 0x1 && opcode !== 0x0) return;

    if (!this.frag) this.frag = { text: null, parts: [] };
    const acc = this.frag;
    if (acc.text === null && opcode === 0x1) acc.text = payload.toString('utf8');
    else if (acc.text === null) acc.parts.push(payload);

    // 服务端不拆帧，但拆了也要能拼回去：FIN 由首字节的高位表示，这里简化成
    // 「控制帧之外一律当完整帧」，因为 §4 只发文本单帧。
    const text = acc.text ?? Buffer.concat(acc.parts).toString('utf8');
    this.frag = null;
    void this.onText(text);
  }

  private async onText(raw: string): Promise<void> {
    let obj: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      obj = parsed as Record<string, unknown>;
    } catch {
      return;
    }
    const op = obj.op;

    if (op === 'welcome') {
      const seq = Number(obj.seq);
      if (Number.isFinite(seq) && seq > 0) this.deps.onSeq(seq);
      this.deps.onWelcome({
        self: typeof obj.self === 'string' ? obj.self : this.selfId,
        seq: Number.isFinite(seq) ? seq : 0,
        members: readMembers(obj.members),
      });
      return;
    }
    if (op === 'members') {
      this.deps.onMembers(readMembers(obj.members));
      return;
    }
    if (op === 'joined') {
      const member = readMembers([obj.member])[0];
      if (member) this.deps.onJoined(member);
      return;
    }
    if (op === 'left') {
      if (typeof obj.id === 'string') {
        this.deps.onLeft(obj.id, typeof obj.reason === 'string' ? obj.reason : 'left');
      }
      return;
    }
    if (op === 'pong') return;
    if (op === 'error') {
      const code = Number(obj.code) || 0;
      const message = typeof obj.message === 'string' ? obj.message : '';
      this.deps.onError(code, message);
      return;
    }
    if (op === 'msg') {
      await this.onMsgFrame(obj);
      return;
    }
  }

  private async onMsgFrame(obj: Record<string, unknown>): Promise<void> {
    const id = typeof obj.id === 'string' ? obj.id : '';
    const from = typeof obj.from === 'string' ? obj.from : '';
    if (!id || !from) return;
    const seq = Number(obj.seq);
    if (Number.isFinite(seq) && seq > 0) this.deps.onSeq(seq);

    // 回执必须发，哪怕这条已经处理过：对端在等，等不到会一直重发。
    const fresh = this.markSeen(id);
    if (!fresh) {
      this.ack(id);
      return;
    }
    if (from === this.selfId) {
      this.ack(id);
      return;
    }

    const text = typeof obj.text === 'string' ? obj.text : '';
    const image = await this.readImage(obj.image);
    const actor = obj.actor === 'human' ? 'human' : 'coo';
    const msg: HubIncoming = {
      id,
      from,
      name: typeof obj.name === 'string' ? obj.name : '',
      to: typeof obj.to === 'string' ? obj.to : '*',
      text,
      actor,
      owner: typeof obj.owner === 'string' ? obj.owner : '',
      sentAt: typeof obj.ts === 'string' ? obj.ts : new Date().toISOString(),
      image,
    };
    try {
      await this.deps.onMessage(msg);
      this.ack(id);
    } catch (err) {
      this.deps.log.warn('互联：处理服务端消息失败，不回执', { err });
    }
  }

  private markSeen(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.seenOrder.push(id);
    while (this.seenOrder.length > 1000) {
      const old = this.seenOrder.shift();
      if (old) this.seen.delete(old);
    }
    return true;
  }

  private ack(id: string): void {
    this.raw({ v: HUB_PROTOCOL, op: 'ack', id, nonce: randomBytes(8).toString('hex') });
  }

  private async readImage(raw: unknown): Promise<HubIncoming['image']> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const im = raw as Record<string, unknown>;
    const mime = typeof im.mime === 'string' ? im.mime.toLowerCase() : '';
    if (!/^image\/(png|jpeg|webp|gif)$/.test(mime)) return null;

    if (typeof im.inline === 'string' && im.inline) {
      try {
        const bytes = new Uint8Array(Buffer.from(im.inline, 'base64'));
        if (!bytes.byteLength || bytes.byteLength > MAX_IMAGE_BYTES) return null;
        return { mime, bytes, name: this.imageName(im.name, mime) };
      } catch {
        return null;
      }
    }
    const sha = typeof im.sha256 === 'string' ? im.sha256.toLowerCase() : '';
    if (!/^[0-9a-f]{64}$/.test(sha)) return null;
    const bytes = await this.fetchBlob(sha);
    if (!bytes) return null;
    if (sha256Hex(bytes) !== sha) {
      this.deps.log.warn('互联：取回的图片和声明的 sha256 对不上，丢掉', { sha: sha.slice(0, 12) });
      return null;
    }
    return { mime, bytes, name: this.imageName(im.name, mime) };
  }

  private imageName(raw: unknown, mime: string): string {
    const ext = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif' }[mime] ?? '.bin';
    if (typeof raw !== 'string' || !raw) return `image${ext}`;
    return raw.split(/[\\/]/).pop()?.slice(0, 80) || `image${ext}`;
  }

  /**
   * 发一条消息。图片小的内联，大的先传 blob 再引用。
   * 返回 ok 只代表「交到 hub 手里了」，不代表对面看见了。
   */
  async send(input: HubSendInput): Promise<{ ok: boolean; reason?: string }> {
    if (this.status !== 'online') return { ok: false, reason: this.detail || '没连上服务端' };
    const text = input.text.trim();
    let image: Record<string, unknown> | undefined;

    if (input.image) {
      const { mime, bytes, name } = input.image;
      if (bytes.byteLength > MAX_IMAGE_BYTES) return { ok: false, reason: '图片超过 8 MiB' };
      if (bytes.byteLength <= INLINE_MAX_BYTES) {
        image = { mime, inline: Buffer.from(bytes).toString('base64'), bytes: bytes.byteLength, name };
      } else {
        const uploaded = await this.uploadBlob(bytes, mime);
        if ('error' in uploaded) return { ok: false, reason: uploaded.error };
        image = { sha256: uploaded.sha256, mime, bytes: bytes.byteLength, name };
      }
    }
    if (!text && !image) return { ok: false, reason: '既没有文字也没有图片' };

    this.raw({
      v: HUB_PROTOCOL,
      op: 'msg',
      nonce: randomBytes(8).toString('hex'),
      id: randomUUID(),
      to: input.to || '*',
      kind: image ? 'image' : 'text',
      ...(text ? { text } : {}),
      ...(image ? { image } : {}),
      actor: input.actor,
      ...(input.actor === 'human' && input.owner ? { owner: input.owner } : {}),
      ts: new Date().toISOString(),
    });
    return { ok: true };
  }

  private async uploadBlob(bytes: Uint8Array, mime: string): Promise<{ sha256: string } | { error: string }> {
    const sha = sha256Hex(bytes);
    try {
      const res = await fetch(`${httpBaseOf(this.deps.url)}/v1/blob`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.deps.token}`,
          'Content-Type': mime,
          'X-Coolink-Sha256': sha,
        },
        body: new Blob([new Uint8Array(bytes)]),
      });
      if (!res.ok) return { error: `图片上传失败（${res.status}）` };
      const body = (await res.json()) as { sha256?: string };
      return { sha256: typeof body.sha256 === 'string' ? body.sha256 : sha };
    } catch (err) {
      return { error: `图片上传失败：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  private async fetchBlob(sha: string): Promise<Uint8Array | null> {
    try {
      const res = await fetch(`${httpBaseOf(this.deps.url)}/v1/blob/${sha}`, {
        headers: { Authorization: `Bearer ${this.deps.token}` },
      });
      if (!res.ok) {
        this.deps.log.warn('互联：取图片失败', { status: res.status, sha: sha.slice(0, 12) });
        return null;
      }
      const size = Number(res.headers.get('content-length') ?? 0);
      if (size > MAX_IMAGE_BYTES) return null;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > MAX_IMAGE_BYTES) return null;
      return buf.byteLength ? buf : null;
    } catch (err) {
      this.deps.log.warn('互联：取图片出错', { err });
      return null;
    }
  }
}

function readMembers(raw: unknown): HubMember[] {
  if (!Array.isArray(raw)) return [];
  const out: HubMember[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const o = item as Record<string, unknown>;
    if (typeof o.id !== 'string' || !o.id) continue;
    const fig = o.figure && typeof o.figure === 'object' ? (o.figure as Record<string, unknown>) : {};
    out.push({
      id: o.id,
      name: typeof o.name === 'string' ? o.name : '',
      owner: typeof o.owner === 'string' ? o.owner : '',
      // 没报立绘就留空：立绘墙见到空 scheme 会退回默认形象，不会瞎猜一套配色。
      figure: cleanFigure(fig) ?? { id: 'whale', scheme: '' },
      online: o.online !== false,
      lastSeen: typeof o.lastSeen === 'string' ? o.lastSeen : '',
    });
  }
  return out;
}
