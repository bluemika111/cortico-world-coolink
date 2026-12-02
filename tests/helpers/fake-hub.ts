/**
 * 假服务端：在测试进程里说一遍 /v1/socket 的那点事。
 *
 * 只实现 hub-client 用到的那几种帧：文本单帧、ping/pong、close。
 * 不实现 blob（那是 HTTP 端点，另测）。目的是把「客户端有没有按标准说话」
 * 钉死在测试里，不必真的起 server/hub.mjs。
 */
import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Socket } from 'node:net';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export interface FakeHubOptions {
  /** 期望的口令；空串表示不校验。 */
  token?: string;
  /** 收到客户端每一帧 JSON 时调用。 */
  onFrame?: (obj: Record<string, unknown>) => void;
}

export interface FakeHub {
  port: number;
  url: string;
  /** 客户端发来的所有帧（按到达顺序）。 */
  frames: Record<string, unknown>[];
  /** 服务端向客户端推一帧。 */
  push: (obj: unknown) => void;
  /** 直接掐断连接，模拟服务端崩溃。 */
  drop: () => void;
  close: () => Promise<void>;
}

function wsFrame(opcode: number, payload: Buffer): Buffer {
  const len = payload.length;
  let head: Buffer;
  if (len < 126) {
    head = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x80 | opcode;
    head[1] = 126;
    head.writeUInt16BE(len, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x80 | opcode;
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([head, payload]);
}

/** 解析客户端发来的帧：客户端必须加掩码。 */
function parseClientFrame(buf: Buffer): { opcode: number; payload: Buffer; consumed: number } | null {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let off = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    off = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    off = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < off + maskLen + len) return null;
  const mask = masked ? buf.subarray(off, off + 4) : null;
  const body = Buffer.from(buf.subarray(off + maskLen, off + maskLen + len));
  if (mask) {
    for (let i = 0; i < body.length; i += 1) body[i] ^= mask[i % 4];
  }
  return { opcode, payload: body, consumed: off + maskLen + len };
}

export async function startFakeHub(opts: FakeHubOptions = {}): Promise<FakeHub> {
  const frames: Record<string, unknown>[] = [];
  let socket: Socket | null = null;
  let buf = Buffer.alloc(0);

  const server: Server = createServer((_req, res) => {
    res.writeHead(426, { 'content-type': 'text/plain' });
    res.end('upgrade required');
  });

  const handleFrame = (opcode: number, payload: Buffer): void => {
    if (opcode === 0x8) {
      socket?.end();
      return;
    }
    if (opcode === 0x9) {
      socket?.write(wsFrame(0xa, payload));
      return;
    }
    if (opcode !== 0x1) return;
    try {
      const obj = JSON.parse(payload.toString('utf8')) as Record<string, unknown>;
      frames.push(obj);
      if (obj.op === 'ping') {
        socket?.write(wsFrame(0x1, Buffer.from(JSON.stringify({ v: 1, op: 'pong', nonce: obj.nonce }))));
      }
      opts.onFrame?.(obj);
    } catch {
      // 坏帧：真实服务端会回 error，这里忽略。
    }
  };

  server.on('upgrade', (req: IncomingMessage, sock: Socket) => {
    const expected = opts.token ?? '';
    const header = String(req.headers.authorization ?? '');
    const got = header.startsWith('Bearer ') ? header.slice(7) : '';
    if (expected && got !== expected) {
      sock.write('HTTP/1.1 401 Unauthorized\r\ncontent-length: 0\r\n\r\n');
      sock.destroy();
      return;
    }
    const key = String(req.headers['sec-websocket-key'] ?? '');
    if (!key) {
      sock.destroy();
      return;
    }
    const accept = createHash('sha1').update(key + GUID).digest('base64');
    sock.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket = sock;
    buf = Buffer.alloc(0);
    sock.on('data', (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        const frame = parseClientFrame(buf);
        if (!frame) break;
        buf = buf.subarray(frame.consumed);
        handleFrame(frame.opcode, frame.payload);
      }
    });
    sock.on('error', () => {});
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;

  return {
    port,
    url: `ws://127.0.0.1:${port}/v1/socket`,
    frames,
    push(obj: unknown) {
      socket?.write(wsFrame(0x1, Buffer.from(JSON.stringify(obj))));
    },
    drop() {
      socket?.destroy();
      socket = null;
    },
    async close() {
      socket?.destroy();
      socket = null;
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export { wsFrame };
