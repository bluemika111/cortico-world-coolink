/**
 * 借桌宠插件的立绘。
 *
 * 立绘不是一张图，是一段会动的代码：一个 figure 包由 `figure.json`（清单）、`model.json`
 * （骨架与贴图位置）和一堆贴图组成，由包自己的 `figure.js` 画出来。这套运行时属于桌宠插件，
 * 而且 whale 那套贴图的授权明确不在它的 AGPL 里、也不许搬走，所以互联这边不复制任何一份：
 * 只找到正在运行的桌宠，把它的 `/figure-frame` 嵌进自己的页面当画布，包和贴图都从它那儿取。
 *
 * 桌宠的 CSP 写着 `frame-ancestors http://127.0.0.1:*`，本来就允许本机别的端口嵌它。
 * 只有 `model.json` 要由这边代取：帧里是 `connect-src 'none'`，它自己 fetch 不了，
 * 而跨源 fetch 又没有 CORS，于是由本进程从回环地址取来、交给页面再 postMessage 进去。
 */
import type { Logger } from 'cortico/core/types.ts';

/** 桌宠没说自己的端口时，从这里往后找。它的服务端就是 base 起逐个试着监听。 */
const DEFAULT_PORT = 7797;
const SCAN = 24;
/** 一轮扫描最多这么久；本机端口，正常都是个位数毫秒。 */
const PROBE_MS = 450;
/** 包清单缓存这么久，免得每开一次立绘墙都重扫一遍。 */
const CACHE_MS = 60_000;
/**
 * `model.json` 缓存多久。桌宠的 HTTP 是单线程的，一套帧在加载时它的每个请求要几百毫秒到几秒，
 * 每开一格都去问一次既慢又容易被它自己的并发拖到超时；这份东西不会变，缓存久一点。
 */
const MODEL_CACHE_MS = 30 * 60_000;
/** 取 `model.json` 的耐心：桌宠正忙时 2 秒根本不够。 */
const MODEL_TIMEOUT_MS = 20_000;
/**
 * 桌宠当前那套立绘（`/api/state` 的 `skin`）缓存多久。
 * 这是「我长什么样」的真相：用户在桌宠里换了装，最多这么久之后立绘墙和对端就跟着换。
 */
const SKIN_CACHE_MS = 10_000;
const SKIN_TIMEOUT_MS = 6_000;

export interface PetPack {
  id: string;
  base: string;
  entry: string;
  export: string;
  model: string | null;
  name: Record<string, string> | null;
  axes: unknown[];
  presets: unknown[];
  thumb: string | null;
}

export interface PetHost {
  /** `http://127.0.0.1:<port>` */
  origin: string;
  packs: PetPack[];
  at: number;
}

/** 这台机器桌面上正用着的那套立绘：包 id + 配色/服装（如 `whale` + `deepseek-crew`）。 */
export interface PetSkin {
  id: string;
  scheme: string;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 一个端口上是不是桌宠：`/api/figures` 答得出一份数组。 */
async function probe(port: number): Promise<PetPack[] | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/figures`, {
      signal: AbortSignal.timeout(PROBE_MS),
      headers: { accept: 'application/json' },
    });
    if (!res.ok) return null;
    const body = (await res.json()) as unknown;
    if (!Array.isArray(body)) return null;
    const packs: PetPack[] = [];
    for (const raw of body) {
      if (!raw || typeof raw !== 'object') continue;
      const p = raw as Record<string, unknown>;
      if (typeof p.id !== 'string' || typeof p.entry !== 'string' || typeof p.export !== 'string') continue;
      packs.push({
        id: p.id,
        base: typeof p.base === 'string' ? p.base : `/web/${p.id}/`,
        entry: p.entry,
        export: p.export,
        model: typeof p.model === 'string' ? p.model : null,
        name: (p.name ?? null) as Record<string, string> | null,
        axes: Array.isArray(p.axes) ? p.axes : [],
        presets: Array.isArray(p.presets) ? p.presets : [],
        thumb: typeof p.thumb === 'string' ? p.thumb : null,
      });
    }
    return packs.length ? packs : null;
  } catch {
    return null;
  }
}

export class PetLink {
  private cached: PetHost | null = null;
  private scanning: Promise<PetHost | null> | null = null;
  /** `origin + 包 id` → model.json。取一次就够一整场。 */
  private readonly models = new Map<string, { at: number; body: unknown }>();
  /** 同一份 model.json 同时只让一个请求去取，其它等着。 */
  private readonly inflight = new Map<string, Promise<unknown | null>>();
  /** 桌宠当前立绘（skin）。换装后靠 TTL 过期。 */
  private skinCache: { at: number; value: PetSkin | null } | null = null;
  private skinJob: Promise<PetSkin | null> | null = null;

  constructor(
    private readonly log: Logger | null = null,
    private readonly basePort = DEFAULT_PORT,
  ) {}

  /** 现在认识的桌宠（可能已经关了：调用方按需再 discover）。 */
  get current(): PetHost | null {
    return this.cached;
  }

  /** 找一次；找到就记住。找不到返回 null，不长时间卡住调用方。 */
  async discover(force = false): Promise<PetHost | null> {
    if (!force && this.cached && Date.now() - this.cached.at < CACHE_MS) return this.cached;
    if (this.scanning) return this.scanning;
    this.scanning = this.scan().finally(() => {
      this.scanning = null;
    });
    return this.scanning;
  }

  private async scan(): Promise<PetHost | null> {
    // 先问上次那个端口，通常一枪就中；然后从默认端口往后扫。
    const first = this.cached ? Number(new URL(this.cached.origin).port) : 0;
    const ports: number[] = [];
    if (first) ports.push(first);
    for (let i = 0; i < SCAN; i += 1) {
      const p = this.basePort + i;
      if (p !== first) ports.push(p);
    }
    // 并行扫，谁先答谁是；本机端口没有并发压力。
    const answers = await Promise.all(ports.map(async (port) => ({ port, packs: await probe(port) })));
    const hit = answers.find((a) => a.packs);
    if (!hit?.packs) {
      this.cached = null;
      this.log?.debug?.('互联：没找到正在运行的桌宠插件，立绘退回默认形象');
      return null;
    }
    this.cached = { origin: `http://127.0.0.1:${hit.port}`, packs: hit.packs, at: Date.now() };
    this.log?.info?.('互联：找到桌宠立绘', { origin: this.cached.origin, packs: hit.packs.map((p) => p.id) });
    return this.cached;
  }

  /** 某个包的 `model.json`：由这边代取（帧里的 CSP 不许它自己联网）。 */
  async model(packId: string): Promise<unknown | null> {
    const host = await this.discover();
    if (!host) return null;
    const pack = host.packs.find((p) => p.id === packId);
    if (!pack?.model) return null;
    const url = new URL(pack.base + pack.model, host.origin);
    // 只代取桌宠自己那份：别让调用方借这个端点去碰别的地址。
    if (url.origin !== host.origin) return null;

    const key = `${host.origin}|${pack.id}`;
    const hit = this.models.get(key);
    if (hit && Date.now() - hit.at < MODEL_CACHE_MS) return hit.body;

    const running = this.inflight.get(key);
    if (running) return running;

    const job = (async (): Promise<unknown | null> => {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(MODEL_TIMEOUT_MS) });
        if (!res.ok) return null;
        const body = (await res.json()) as unknown;
        this.models.set(key, { at: Date.now(), body });
        return body;
      } catch {
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, job);
    return job;
  }

  /** 给页面用的一份精简清单。 */
  async list(): Promise<{ origin: string; packs: PetPack[] } | null> {
    const host = await this.discover();
    if (!host) return null;
    return { origin: host.origin, packs: host.packs };
  }

  /**
   * 桌宠现在穿的那一套（`/api/state` 的 `skin`）。
   *
   * 这是「我长什么样」唯一的真相：不能让互联自己按 ID 哈希猜一套配色，
   * 否则本机明明是 deepseek 的蓝鲸鱼，墙上却被画成 qwen 的紫头发。
   * 拿不到就返回 null，调用方用默认形象。
   */
  async skin(): Promise<PetSkin | null> {
    const host = await this.discover();
    if (!host) return null;
    const hit = this.skinCache;
    if (hit && Date.now() - hit.at < SKIN_CACHE_MS) return hit.value;
    if (this.skinJob) return this.skinJob;

    this.skinJob = (async (): Promise<PetSkin | null> => {
      try {
        const res = await fetch(`${host.origin}/api/state`, { signal: AbortSignal.timeout(SKIN_TIMEOUT_MS) });
        if (!res.ok) return null;
        const body = (await res.json()) as { skin?: { figure?: unknown; scheme?: unknown } };
        const id = typeof body.skin?.figure === 'string' ? body.skin.figure.trim() : '';
        const scheme = typeof body.skin?.scheme === 'string' ? body.skin.scheme.trim() : '';
        const value = id && scheme ? { id, scheme } : null;
        this.skinCache = { at: Date.now(), value };
        if (value) this.log?.debug?.('互联：本机立绘', value);
        return value;
      } catch {
        // 桌宠正忙（它跟整个 Core 共用一条事件循环）时不当作结论，但也不用缓存失败。
        return null;
      } finally {
        this.skinJob = null;
      }
    })();
    return this.skinJob;
  }

  /** 让缓存过期，下次重新找（桌宠重启换了端口时用）。 */
  invalidate(): void {
    this.cached = null;
    this.skinCache = null;
  }
}

/** 等所有探针都结束用得上；目前只给测试。 */
export const _internals = { probe, sleep, DEFAULT_PORT, SCAN };
