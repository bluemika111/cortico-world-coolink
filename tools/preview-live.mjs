/**
 * Local preview for the sprite wall: serves `web/live.*` with a few made-up peers and proxies the
 * figure host that is running on this machine, so the page can be looked at in a browser without
 * the World being started. Development only.
 *
 *   node tools/preview-live.mjs [--port=45899] [--pet=7797] [--peers=3]
 */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const PORT = Number(arg('port', '45899'));
/** 假装自己是那扇立绘窗：`--sid=` 给的值会写进 `/api/state`，页面拿它比对自己的号。 */
const SID = arg('sid', '');
/** `--dup=1` 造一台「换过 ID 的机器」：同一个地址两个 ID，用来验证墙上只画一个人。 */
const DUP = arg('dup', '') === '1';
/**
 * `--say=1` 给每人造一条「刚收到」的消息，用来看头顶的气泡。
 *
 * 默认每次请求都算「两秒前刚收到」：气泡会一直挂着，方便盯着看、拍图。
 * `--say=once` 则把时刻定在第一次请求那一下，之后不再推——用来观察九秒后自己淡掉的样子。
 */
const SAY = arg('say', '');
/**
 * `--say=once` 用的那个固定时刻。要在 `fakePeers` 之前就能算，所以是惰性的。
 */
let SAID_AT = 0;
function saidAt() {
  if (!SAID_AT) SAID_AT = Date.now() - 2000;
  return SAID_AT;
}
/** 这一轮伪造的消息时刻。 */
function sayAt() {
  return SAY === 'once' ? saidAt() : Date.now() - 2000;
}
const PET = Number(arg('pet', '7797'));
const PEERS = Number(arg('peers', '3'));
const WEB = resolve(fileURLToPath(new URL('../web', import.meta.url)));
const TOOLS = resolve(fileURLToPath(new URL('.', import.meta.url)));

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

const NAMES = ['阿蓝', '小满', '夜莺', '墨墨', '橘子'];
/** 假装每个人在桌宠里穿的是什么：墙上必须照这个画，不能按 ID 猜。 */
const FIGURES = [
  { id: 'whale', scheme: 'deepseek-cape' },
  { id: 'whale', scheme: 'claude-maid' },
  { id: 'whale', scheme: 'qwen-maid' },
];
/** 桌宠那份清单和 model.json 十分钟内不再问它：它一个请求要几百毫秒。 */
const cache = new Map();
/** 立绘帧的静态资源（`/figure-frame`、`/web/*`），同上。 */
const assetCache = new Map();

function fakePeers() {
  const now = Date.now();
  const list = Array.from({ length: PEERS }, (_, i) => ({
    id: `COO-${String(10000 + i * 7919).slice(0, 5)}-${String(20000 + i * 104729).slice(0, 5)}`,
    name: NAMES[i % NAMES.length],
    display: NAMES[i % NAMES.length],
    note: i === 0 ? '楼下那台' : '',
    online: true,
    via: 'lan',
    // 一台机器一个地址：同地址的两个 ID 就是同一个人换了身份，墙上只该画一格。
    address: `10.0.0.${10 + i}`,
    owner: '小明',
    port: 45872,
    lastText: i === 0 ? '在的，你说' : i === 1 ? '这张图好看吗' : '',
    lastDir: 'in',
    lastAt: sayAt(),
    messages: 3,
    lastSeenText: '刚刚',
    figure: FIGURES[i % FIGURES.length],
    index: now,
  }));
  if (DUP && list[0]) {
    list.push({ ...list[0], id: 'COO-OLDID-00001', name: '旧身份', display: '旧身份', note: '', lastSeen: Date.now() - 1000 });
  }
  return list;
}

/**
 * `--say=1` 时给每人造一条「刚收到」的消息：页面应该在她头顶冒气泡。
 * 时刻固定在启动那一下，所以每人是「新到的」但只算一次，不会每轮刷新重演。
 */
function sayMessages(peers) {
  if (!SAY) return [];
  const lines = ['在的，你说', '刚在忙，没看到消息，抱歉抱歉', '这张图好看吗'];
  return peers.map((peer, i) => ({
    id: `demo-${i}`,
    at: sayAt(),
    clock: '00:00',
    peerId: peer.id,
    peerName: peer.name,
    outgoing: false,
    actor: 'coo',
    text: lines[i % lines.length],
    imageUrl: null,
    imageName: '',
  }));
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  const path = url.pathname;

  if (path === '/api/state') {
    const peers = fakePeers();
    res.writeHead(200, { 'content-type': MIME['.json'] });
    res.end(
      JSON.stringify({
        // 没给 --sid 时照旧当作「浏览器里直接看」，页面不会自毁
        self: { id: 'COO-SELF0-00000', name: '我', overlay: Boolean(SID), overlayToken: SID },
        peers,
        messages: sayMessages(peers),
      }),
    );
    return;
  }
  // 和 src/server.ts 一样：`/api/figure/packs` 答 `{ origin, packs }`，不是桌宠那份裸数组。
  // 桌宠的 HTTP 是单线程的，一套帧在加载时它每个请求要几百毫秒到几秒，超时给短了就是 502。
  if (path === '/api/figure/packs' || path === '/api/figure/model') {
    const target =
      path === '/api/figure/packs'
        ? `http://127.0.0.1:${PET}/api/figures`
        : `http://127.0.0.1:${PET}/web/whale/model.json`;
    const hit = cache.get(target);
    if (hit && Date.now() - hit.at < 600_000) {
      res.writeHead(200, { 'content-type': MIME['.json'] });
      res.end(hit.body);
      return;
    }
    try {
      const upstream = await fetch(target, { signal: AbortSignal.timeout(25_000) });
      const raw = await upstream.json();
      const text = JSON.stringify(path === '/api/figure/packs' ? { origin: `http://127.0.0.1:${PET}`, packs: raw } : raw);
      cache.set(target, { at: Date.now(), body: text });
      res.writeHead(upstream.status, { 'content-type': MIME['.json'] });
      res.end(text);
    } catch (err) {
      res.writeHead(502, { 'content-type': MIME['.json'] });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }
  // 和 src/server.ts 一样：立绘帧的静态资源由这边代发并存一份。桌宠是 no-cache，
  // 每帧重下两兆、而且它一个请求要好几秒，第二格起就永远 loaded 超时。
  if (req.method === 'GET' && (path === '/figure-frame' || path.startsWith('/web/'))) {
    const hit = assetCache.get(path);
    if (hit && Date.now() - hit.at < 600_000) {
      res.writeHead(200, { ...hit.headers, 'content-length': hit.body.byteLength, 'x-coolink-cache': 'hit' });
      res.end(hit.body);
      return;
    }
    try {
      const upstream = await fetch(`http://127.0.0.1:${PET}${path}`, { signal: AbortSignal.timeout(60_000) });
      if (!upstream.ok) {
        res.writeHead(upstream.status).end();
        return;
      }
      const type = upstream.headers.get('content-type') ?? 'application/octet-stream';
      const body = Buffer.from(await upstream.arrayBuffer());
      const headers = {
        'content-type': type,
        'cache-control': 'public, max-age=600',
        // 帧是 sandbox 的，源不透明；模块脚本按 CORS 取，没这个头就脚本都跑不起来。
        'access-control-allow-origin': '*',
        ...(type.startsWith('text/html')
          ? {
              'content-security-policy':
                "sandbox allow-scripts; default-src 'none'; script-src http://127.0.0.1:* http://localhost:*; img-src http://127.0.0.1:* http://localhost:* data: blob:; style-src 'unsafe-inline'; connect-src 'none'; frame-ancestors 'self' http://127.0.0.1:*",
            }
          : {}),
      };
      assetCache.set(path, { at: Date.now(), headers, body });
      res.writeHead(200, { ...headers, 'content-length': body.byteLength });
      res.end(body);
    } catch (err) {
      res.writeHead(504, { 'content-type': MIME['.json'] });
      res.end(JSON.stringify({ error: String(err) }));
    }
    return;
  }
  if (path.startsWith('/avatar/')) {
    const id = decodeURIComponent(path.slice(8));
    res.writeHead(200, { 'content-type': MIME['.svg'] });
    res.end(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><circle cx="32" cy="24" r="16" fill="#7b90fe"/><rect x="12" y="42" width="40" height="20" rx="10" fill="#7b90fe"/><text x="32" y="60" font-size="9" text-anchor="middle" fill="#fff">${id.slice(-5)}</text></svg>`);
    return;
  }

  // 开发用的探针页：顺带把 tools/ 下的静态文件也发出来。
  if (path.startsWith('/tools/')) {
    const file = resolve(join(TOOLS, path.slice(7)));
    if (!file.startsWith(TOOLS + sep)) {
      res.writeHead(403).end();
      return;
    }
    try {
      const body = await readFile(file);
      res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
    return;
  }

  const name = path === '/' ? 'live.html' : path.slice(1);
  const file = resolve(join(WEB, name));
  if (!file.startsWith(WEB + sep)) {
    res.writeHead(403).end();
    return;
  }
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`preview on http://127.0.0.1:${PORT}/live.html  (figure host 127.0.0.1:${PET})`);
  void warm();
});

/** 和插件那边一样：先把一整套资源拉热，别让第一格自己一个个等。 */
async function warm() {
  const seed = [
    '/figure-frame',
    '/web/figure-frame.js',
    '/web/kit/body.js',
    '/web/kit/rig.js',
    '/web/i18n.js',
    '/web/whale/figure.js',
    '/web/whale/model.json',
  ];
  const started = Date.now();
  let n = 0;
  for (const path of seed) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}${path}`, { signal: AbortSignal.timeout(60_000) });
      if (r.ok) n += 1;
      const type = r.headers.get('content-type') ?? '';
      if (type.startsWith('text/html') || path.endsWith('.js') || path.endsWith('model.json')) {
        const text = await r.text();
        const extra = new Set();
        for (const m of text.matchAll(/["'`](\/web\/[A-Za-z0-9._/-]+)["'`]/g)) extra.add(m[1]);
        for (const m of text.matchAll(/["']((?:tex|outfits)\/[A-Za-z0-9._/-]+\.(?:png|webp|jpg|jpeg))["']/gi)) {
          extra.add('/web/whale/' + m[1]);
        }
        for (const more of [...extra].slice(0, 120)) {
          const rr = await fetch(`http://127.0.0.1:${PORT}${more}`, { signal: AbortSignal.timeout(60_000) }).catch(() => null);
          if (rr?.ok) n += 1;
        }
      }
    } catch {
      /* 桌宠没开就算了 */
    }
  }
  console.log(`warmed ${n} figure assets in ${Date.now() - started}ms`);
}
