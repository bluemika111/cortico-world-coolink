/**
 * 桌宠立绘资源的本地副本。
 *
 * 立绘帧要的东西不少：`/figure-frame` 那一页、它的几个模块、包自己的 `figure.js`、
 * `model.json`，再加一包贴图，大肥鱼整套两兆。桌宠的 HTTP 是 `cache-control: no-cache`，
 * 于是**每一帧都会把这些重新下一遍**；而它那个服务端还跟整个 Core 共用一条事件循环，
 * 忙起来一个 557 字节的页面要五秒才回。结果就是第一格立绘出来了，第二格永远 `loaded` 超时。
 *
 * 所以这边按路径存一份：第一格负责把它拉热，后面的帧从本进程里拿，毫秒级。
 * 存的是原样字节，Content-Type 照抄，省得猜。
 */
import type { Logger } from 'cortico/core/types.ts';

/** 一份资源最多放这么久；包换了或桌宠换了端口，靠过期兜底。 */
const TTL_MS = 30 * 60_000;
/** 单个资源最多多大：贴图里最大的一张也就几十 K，别让谁把内存吃光。 */
const MAX_BYTES = 4 * 1024 * 1024;
/** 取一份资源的耐心。桌宠忙起来真的会慢到这个量级。 */
const FETCH_MS = 30_000;

/**
 * 我们自己发出去的那份 CSP。
 * `script-src` / `img-src` 写死本机地址而不是 `'self'`：帧是 `sandbox` 的，源不透明，
 * `'self'` 在这种文档里什么也匹配不到——桌宠原来那份也是直接写 `http://127.0.0.1:7797`。
 */
const HOST_SRC = 'http://127.0.0.1:* http://localhost:*';
const FRAME_CSP = [
  'sandbox allow-scripts',
  "default-src 'none'",
  `script-src ${HOST_SRC}`,
  `img-src ${HOST_SRC} data: blob:`,
  "style-src 'unsafe-inline'",
  "connect-src 'none'",
  `frame-ancestors 'self' ${HOST_SRC}`,
].join('; ');

export interface Asset {
  type: string;
  body: Buffer;
  /** 是不是这一趟才去取的（第一次是，之后都是缓存）。 */
  fresh: boolean;
}

/** 哪些路径归这里管：帧页本身，和它整套 `/web/` 静态资源。 */
export function isFigureAsset(pathname: string): boolean {
  return pathname === '/figure-frame' || pathname.startsWith('/web/');
}

/** 只放行桌宠那边的相对路径，别让人借这个口子去取别的地址。 */
function clean(pathname: string): string | null {
  if (!pathname.startsWith('/')) return null;
  if (pathname.includes('..') || pathname.includes('\\') || pathname.includes('//')) return null;
  if (pathname === '/web' || pathname === '/web/') return null;
  return pathname;
}

export class FigureProxy {
  private readonly cache = new Map<string, { at: number; type: string; body: Buffer }>();
  private readonly inflight = new Map<string, Promise<Asset | null>>();
  /** 只预热一次；换桌宠时清空。 */
  private warmedFor = '';

  constructor(
    private readonly petOrigin: () => Promise<string | null>,
    private readonly log: Logger | null = null,
  ) {}

  /** 一份资源。没有就让调用方回 404，帧那边会报错、卡片退回头像。 */
  async get(pathname: string): Promise<Asset | null> {
    const path = clean(pathname);
    if (!path || !isFigureAsset(path)) return null;

    const hit = this.cache.get(path);
    if (hit && Date.now() - hit.at < TTL_MS) return { type: hit.type, body: hit.body, fresh: false };

    const running = this.inflight.get(path);
    if (running) return running;

    const job = (async (): Promise<Asset | null> => {
      try {
        const origin = await this.petOrigin();
        if (!origin) return null;
        const res = await fetch(origin + path, { signal: AbortSignal.timeout(FETCH_MS) });
        if (!res.ok) return null;
        const type = res.headers.get('content-type') ?? 'application/octet-stream';
        const body = Buffer.from(await res.arrayBuffer());
        if (body.byteLength > MAX_BYTES) {
          this.log?.warn?.('互联：立绘资源太大，不缓存', { path, bytes: body.byteLength });
          return { type, body, fresh: true };
        }
        // 帧页的 CSP 得换成我们自己的：照抄桌宠那份，`script-src` 只认它那个端口。
        const fixed = path === '/figure-frame' ? Buffer.from(body.toString('utf8').replace(/<meta[^>]+content-security-policy[^>]*>/gi, '')) : body;
        this.cache.set(path, { at: Date.now(), type, body: fixed });
        return { type, body: fixed, fresh: true };
      } catch (err) {
        this.log?.debug?.('互联：立绘资源取不到', { path, err: String(err) });
        return null;
      } finally {
        this.inflight.delete(path);
      }
    })();
    this.inflight.set(path, job);
    return job;
  }

  /** 帧页要带的响应头。 */
  headers(type: string, fresh: boolean): Record<string, string> {
    const html = type.startsWith('text/html');
    return {
      'content-type': type,
      // 我们这份不会变；真要变靠 TTL 过期。
      'cache-control': 'public, max-age=600',
      // 帧是 sandbox 的，源不透明；模块脚本按 CORS 取，没这个头脚本就都跑不起来。
      'access-control-allow-origin': '*',
      ...(html ? { 'content-security-policy': FRAME_CSP } : {}),
      'x-content-type-options': 'nosniff',
      ...(fresh ? {} : { 'x-coolink-cache': 'hit' }),
    };
  }

  /**
   * 把一整套资源提前拉热。第一格立绘开的时候桌宠那边一次要跑二十来个请求，
   * 不预热的话第一格自己也得慢慢等；预热之后每一帧都是从本进程里拿。
   */
  async warm(packId: string, base: string): Promise<void> {
    const origin = await this.petOrigin();
    if (!origin) return;
    if (this.warmedFor === origin + base) return;
    this.warmedFor = origin + base;

    const seed = [
      '/figure-frame',
      '/web/figure-frame.js',
      '/web/kit/body.js',
      '/web/kit/rig.js',
      '/web/i18n.js',
      `${base}figure.js`,
      `${base}model.json`,
    ];
    const started = Date.now();
    let n = 0;
    for (const path of seed) {
      const got = await this.get(path);
      if (!got) continue;
      n += 1;
      // JS 里还会 import 别的模块、拼贴图路径：把 `/web/...` 字样和 model.json 里的 tex 都收了。
      if (path.endsWith('.js')) {
        for (const more of specifiers(got.body.toString('utf8'), base)) {
          if (await this.get(more)) n += 1;
        }
      }
      if (path.endsWith('model.json')) {
        for (const more of textures(got.body.toString('utf8'), base)) {
          if (await this.get(more)) n += 1;
        }
      }
    }
    this.log?.info?.('互联：立绘资源已预热', { pack: packId, assets: n, ms: Date.now() - started });
  }

  /** 换了桌宠、换了包，整份作废。 */
  invalidate(): void {
    this.cache.clear();
    this.warmedFor = '';
  }

  get size(): number {
    let n = 0;
    for (const v of this.cache.values()) n += v.body.byteLength;
    return n;
  }
}

/** JS 文本里出现的 `/web/...` 路径。 */
function specifiers(text: string, base: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/["'`](\/web\/[A-Za-z0-9._/-]+)["'`]/g)) out.add(m[1]!);
  // 相对 import：`./kit/body.js`、`../i18n.js`，按包目录换算成 `/web/<pack>/...`
  for (const m of text.matchAll(/from\s*["'](\.\.?\/[A-Za-z0-9._/-]+)["']/g)) {
    const rel = m[1]!;
    const path = new URL(rel, 'http://x' + base).pathname;
    if (isFigureAsset(path)) out.add(path);
  }
  return [...out].slice(0, 40);
}

/** model.json 里那些贴图路径（相对包目录）。 */
function textures(text: string, base: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/["']((?:tex|outfits)\/[A-Za-z0-9._/-]+\.(?:png|webp|jpg|jpeg))["']/gi)) {
    out.add(base.replace(/\/$/, '') + '/' + m[1]!);
  }
  return [...out].slice(0, 200);
}

export const _internals = { clean, specifiers, textures, FRAME_CSP };
