/**
 * 本机 HTTP：给操作者一个聊天页，给局域网里的 coo 一个收件口。
 *
 * 只有 `/coo/*` 对局域网开放，其余全部只认回环地址——聊天页能动她的消息，
 * 不能因为端口在 0.0.0.0 上就变成谁都能打开的控制台。
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { isFigureAsset } from './figureproxy.ts';

const MAX_BODY = 12 * 1024 * 1024;
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/** 本机能打开的页面与它们要的东西，一个不多。 */
const PAGES = new Set([
  '/',
  '/index.html',
  '/app.js',
  '/style.css',
  '/live.html',
  '/live.js',
  '/live.css',
]);

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export interface ServerDeps {
  webDir: string;
  state: () => unknown;
  /** 收到对端消息；返回拒绝原因或 null。address 是 TCP 对端地址。 */
  receive: (body: unknown, address: string) => Promise<string | null>;
  /** 操作者从聊天页发消息。 */
  send: (body: Record<string, unknown>) => Promise<unknown>;
  setNote: (id: unknown, note: unknown) => unknown;
  setOverlay: (on: unknown) => Promise<unknown>;
  /** 立绘的穿透与不透明度；只写本机，不广播。 */
  setSprite: (patch: unknown) => unknown;
  /** 媒体目录里的文件名 → 绝对路径；越界返回 null。 */
  mediaFile: (name: string) => string | null;
  /** 桌宠那边能借到的立绘包清单；没装或没开就是 null。 */
  figurePacks: () => Promise<unknown>;
  /** 某个包的 model.json，由本进程代取；拿不到就是 null。 */
  figureModel: (pack: string) => Promise<unknown>;
  /** 立绘帧要的静态资源（`/figure-frame` 与 `/web/*`），本进程存了一份。 */
  figureAsset: (pathname: string) => Promise<{ headers: Record<string, string>; body: Buffer } | null>;
  avatar: (id: string) => string;
  secret: () => string;
  selfId: () => string;
  log: { warn(msg: string, data?: unknown): void };
}

export interface RunningServer {
  port: number;
  close: () => Promise<void>;
}

function isLoopback(req: IncomingMessage): boolean {
  const remote = req.socket.remoteAddress ?? '';
  const normalized = remote.replace(/^::ffff:/, '');
  if (normalized !== '127.0.0.1' && normalized !== '::1') return false;
  const host = String(req.headers.host ?? '');
  let hostname = '';
  try {
    hostname = new URL(`http://${host}`).hostname;
  } catch {
    return false;
  }
  return LOOPBACK.has(hostname) || LOOPBACK.has(`[${hostname}]`);
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function text(res: ServerResponse, status: number, body: string): void {
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

async function readBody(req: IncomingMessage): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_BODY) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  return JSON.parse(raw);
}

export async function startServer(basePort: number, deps: ServerDeps): Promise<RunningServer> {
  const server: Server = createServer((req, res) => {
    void handle(req, res, deps).catch((err) => {
      deps.log.warn('互联：请求处理失败', { err, url: req.url });
      if (!res.headersSent) json(res, 500, { ok: false, error: 'internal error' });
      else res.destroy();
    });
  });

  const port = await new Promise<number>((resolve, reject) => {
    let attempt = 0;
    const tryListen = (candidate: number): void => {
      const onError = (err: NodeJS.ErrnoException): void => {
        server.off('listening', onListening);
        if (err.code === 'EADDRINUSE' && attempt < 20) {
          attempt += 1;
          tryListen(candidate + 1);
          return;
        }
        reject(err);
      };
      const onListening = (): void => {
        server.off('error', onError);
        const address = server.address();
        resolve(typeof address === 'object' && address ? address.port : candidate);
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(candidate, '0.0.0.0');
    };
    tryListen(basePort);
  });

  // 监听成功之后也要有人接住 'error'，否则一次偶发错误会变成未捕获异常。
  server.on('error', (err) => deps.log.warn('互联：聊天服务出错', { err }));

  return {
    port,
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        // keep-alive 连接会拖住 close；一秒后强制断开。
        setTimeout(() => {
          server.closeAllConnections?.();
          resolve();
        }, 1_000).unref?.();
      });
    },
  };
}

async function handle(req: IncomingMessage, res: ServerResponse, deps: ServerDeps): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname;

  // ---- 局域网入口 ----
  if (path === '/coo/ping') {
    json(res, 200, { ok: true, v: 1, id: deps.selfId() });
    return;
  }
  if (path === '/coo/message') {
    if (req.method !== 'POST') {
      text(res, 405, 'POST only');
      return;
    }
    const secret = deps.secret();
    if (secret && req.headers['x-coolink-secret'] !== secret) {
      json(res, 403, { ok: false, error: '口令不对' });
      return;
    }
    let body: unknown;
    try {
      body = await readJson(req);
    } catch {
      json(res, 400, { ok: false, error: 'body is not JSON' });
      return;
    }
    const reason = await deps.receive(body, (req.socket.remoteAddress ?? '').replace(/^::ffff:/, ''));
    if (reason) json(res, 400, { ok: false, error: reason });
    else json(res, 200, { ok: true });
    return;
  }

  // ---- 以下只给本机 ----
  if (!isLoopback(req)) {
    json(res, 403, { ok: false, error: '本机才能访问' });
    return;
  }

  if (req.method === 'GET' && path === '/api/state') {
    json(res, 200, deps.state());
    return;
  }
  if (req.method === 'POST' && path === '/api/send') {
    let body: Record<string, unknown>;
    try {
      const parsed = await readJson(req);
      if (!parsed || typeof parsed !== 'object') throw new Error('bad body');
      body = parsed as Record<string, unknown>;
    } catch {
      json(res, 400, { ok: false, error: '请求不是一个 JSON 对象' });
      return;
    }
    json(res, 200, await deps.send(body));
    return;
  }
  if (req.method === 'POST' && path === '/api/note') {
    try {
      const body = (await readJson(req)) as Record<string, unknown>;
      json(res, 200, deps.setNote(body.id, body.note));
    } catch {
      json(res, 400, { ok: false, error: '请求不是一个 JSON 对象' });
    }
    return;
  }
  if (req.method === 'POST' && path === '/api/overlay') {
    try {
      const body = (await readJson(req)) as Record<string, unknown>;
      json(res, 200, await deps.setOverlay(body.on));
    } catch {
      json(res, 400, { ok: false, error: '请求不是一个 JSON 对象' });
    }
    return;
  }

  if (req.method === 'POST' && path === '/api/sprite') {
    try {
      const body = (await readJson(req)) as Record<string, unknown>;
      json(res, 200, deps.setSprite(body));
    } catch {
      json(res, 400, { ok: false, error: '请求不是一个 JSON 对象' });
    }
    return;
  }

  if (req.method === 'GET' && path === '/api/figure/packs') {
    json(res, 200, (await deps.figurePacks()) ?? { origin: null, packs: [] });
    return;
  }
  if (req.method === 'GET' && path === '/api/figure/model') {
    const pack = String(url.searchParams.get('pack') ?? '').trim();
    const model = pack ? await deps.figureModel(pack) : null;
    if (!model) {
      json(res, 404, { ok: false, error: '拿不到这个包的 model.json' });
      return;
    }
    json(res, 200, model);
    return;
  }

  if (req.method === 'GET' && isFigureAsset(path)) {
    // 只有本机的立绘墙要它；别让它跟着端口一起露到局域网去。
    if (!isLoopback(req)) {
      text(res, 403, 'forbidden');
      return;
    }
    const asset = await deps.figureAsset(path);
    if (!asset) {
      text(res, 404, 'not found');
      return;
    }
    res.writeHead(200, { ...asset.headers, 'content-length': asset.body.byteLength });
    res.end(asset.body);
    return;
  }

  if (req.method === 'GET' && path.startsWith('/avatar/')) {
    const id = decodeURIComponent(path.slice('/avatar/'.length)).replace(/\.svg$/i, '');
    const svg = deps.avatar(id);
    res.writeHead(200, { 'content-type': 'image/svg+xml; charset=utf-8', 'cache-control': 'no-store' });
    res.end(svg);
    return;
  }

  if (req.method === 'GET' && path.startsWith('/media/')) {
    const name = decodeURIComponent(path.slice('/media/'.length));
    const file = deps.mediaFile(name);
    if (!file) {
      text(res, 404, 'not found');
      return;
    }
    try {
      const info = await stat(file);
      if (!info.isFile()) {
        text(res, 404, 'not found');
        return;
      }
      res.writeHead(200, {
        'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'content-length': info.size,
        'cache-control': 'no-store',
      });
      createReadStream(file).pipe(res);
    } catch {
      text(res, 404, 'not found');
    }
    return;
  }

  // 静态页：只有几个文件，白名单比目录遍历安全。
  if (req.method === 'GET' && PAGES.has(path)) {
    const name = path === '/' || path === '/index.html' ? 'index.html' : path.slice(1);
    const file = resolve(join(deps.webDir, name));
    if (!file.startsWith(resolve(deps.webDir) + sep)) {
      text(res, 404, 'not found');
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, {
        'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream',
        'cache-control': 'no-store',
        'content-length': body.byteLength,
      });
      res.end(body);
    } catch {
      text(res, 404, 'not found');
    }
    return;
  }

  text(res, 404, 'not found');
}
