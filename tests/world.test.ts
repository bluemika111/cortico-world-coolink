import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer, request, type Server } from 'node:http';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoolinkWorld } from '../src/world.ts';
import { COOLINK_DEFAULTS, type CoolinkConfigSection } from '../src/config.ts';
import type { HardwareFingerprint } from '../src/identity.ts';
import type { LaunchOptions, OverlayHandle } from '../src/overlay.ts';
import type { PeerRegistry } from '../src/peers.ts';
import { FakeHost } from './helpers/fake-host.ts';

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

interface Internals {
  peers: PeerRegistry;
  httpPort: number;
  history: { size: number; list: (n?: number) => Array<{ text: string; outgoing: boolean }> };
  selfId: string;
}

async function fetchJson(url: string): Promise<unknown> {
  const res = await fetch(url);
  return res.json();
}

let dataDir = '';
let world: CoolinkWorld | null = null;
let host: FakeHost;

function make(
  over: Partial<CoolinkConfigSection> = {},
  fp?: HardwareFingerprint,
): { world: CoolinkWorld; host: FakeHost; internals: Internals } {
  const cfg: CoolinkConfigSection = {
    ...COOLINK_DEFAULTS,
    name: '测试机',
    port: 46_100 + Math.floor(Math.random() * 300),
    ...over,
  };
  const w = new CoolinkWorld({ cfg, timezone: 'Asia/Shanghai', dataDir, transport: 'none', fingerprint: fp });
  const h = new FakeHost();
  return { world: w, host: h, internals: w as unknown as Internals };
}

/** 固定一套硬件，好在两次启动之间只改一处、验证 ID 不会跟着跑。 */
const TEST_FP: HardwareFingerprint = {
  platform: 'win32',
  arch: 'x64',
  hostname: 'demo-pc',
  cpuModel: 'Example CPU @ 3.00GHz',
  cpuCount: 8,
  memoryStep: 2,
  macs: ['00:1a:2b:3c:4d:5e', 'aa:bb:cc:dd:ee:ff'],
};

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), 'coolink-'));
  host = new FakeHost();
});

afterEach(async () => {
  if (world) await world.stop();
  world = null;
  rmSync(dataDir, { recursive: true, force: true });
});

describe('World 接线', () => {
  it('启动后有自己的 ID、端口，并投一条自我介绍', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());

    expect(made.internals.selfId).toMatch(/^COO-[0-9A-Z]{5}-[0-9A-Z]{5}$/);
    expect(made.internals.httpPort).toBeGreaterThan(0);
    const started = host.events.find((e) => e.type === 'coolink.started');
    expect(started).toBeTruthy();
    expect(started!.text).toContain(made.internals.selfId);
    expect(host.pushOpts[host.events.indexOf(started!)]?.trigger).toBe('piggyback');
  });

  it('环境提示词变量齐全，没人时也说得清楚', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());
    const vars = world.envPromptVars() as Record<string, string>;
    expect(vars['coolink.self_id']).toBe(made.internals.selfId);
    expect(vars['coolink.self_name']).toBe('测试机');
    expect(vars['coolink.peer_count']).toBe('0');
    expect(vars['coolink.peer_list']).toContain('还没有别的 coo');
    expect(vars['coolink.lan_port']).toBe(String(made.internals.httpPort));
  });

  it('把自己桌宠那套立绘报出去，也交给立绘墙', async () => {
    const made = make();
    world = made.world;
    // 桌宠不在跑的时候不该拦住启动：这里假装它在跑，穿的是蓝鲸鱼那套。
    made.world.petlink.skin = async () => ({ id: 'whale', scheme: 'deepseek-cape' });
    await world.start(host.asHost());

    const state = (await fetchJson(`http://127.0.0.1:${made.internals.httpPort}/api/state`)) as {
      self?: { figure?: { id?: string; scheme?: string } };
    };
    expect(state.self?.figure).toEqual({ id: 'whale', scheme: 'deepseek-cape' });
  });

  it('九个工具都在，名字与自描述一致', () => {
    world = make().world;
    const names = world.tools().map((t) => t.name);
    expect(names).toEqual([
      'coolink_peers',
      'coolink_note',
      'coolink_send',
      'coolink_history',
      'coolink_whoami',
      'coolink_identity',
      'coolink_forget',
      'coolink_hub',
      'coolink_overlay',
    ]);
  });

  it('重启换了硬件，ID 也不变：扩展更新不会换身份', async () => {
    const first = make({}, TEST_FP);
    await first.world.start(host.asHost());
    const id = first.internals.selfId;
    await first.world.stop();

    // 同名主机，但虚拟网卡换了一张 MAC —— 以前这一下就会算出另一个 ID。
    const second = make({}, { ...TEST_FP, macs: ['00:1a:2b:9f:8e:7d'] });
    world = second.world;
    await world.start(host.asHost());
    expect(second.internals.selfId).toBe(id);

    const out = await world.tools().find((t) => t.name === 'coolink_identity')!.handler({}, {} as never);
    const text = typeof out === 'string' ? out : out.text;
    expect(text).toContain(id);
    expect(text).toContain('macs');
    expect(text).toContain('ID 没动');
  });

  it('改 ID 盐才换身份，旧 ID 记在档案里', async () => {
    const plain = make({}, TEST_FP);
    await plain.world.start(host.asHost());
    const id = plain.internals.selfId;
    await plain.world.stop();

    const salted = make({ idSalt: 'vm-two' }, TEST_FP);
    world = salted.world;
    await world.start(host.asHost());
    expect(salted.internals.selfId).not.toBe(id);

    const out = await world.tools().find((t) => t.name === 'coolink_identity')!.handler({}, {} as never);
    const text = typeof out === 'string' ? out : out.text;
    expect(text).toContain(id);
    expect(text).toContain('以前用过');
  });

  it('上备注：按 ID 记下，回执里换称呼', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());
    made.internals.peers.observe(
      { t: 'hi', v: 1, id: 'COO-AAAAA-AAAAA', name: '阿蓝', port: 45_872, instance: 'x', avatar: false, secret: false },
      '10.0.0.9',
    );
    const tool = world.tools().find((t) => t.name === 'coolink_note')!;
    const receipt = await tool.handler({ id: 'COO-AAAAA-AAAAA', note: '楼下那台' }, {} as never);
    expect(String(receipt)).toContain('楼下那台');
    expect(made.internals.peers.get('COO-AAAAA-AAAAA')?.note).toBe('楼下那台');

    const peers = await world.tools().find((t) => t.name === 'coolink_peers')!.handler({}, {} as never);
    expect(String(peers)).toContain('楼下那台');
  });

  it('删除记录：离线的那个真被忘掉，聊天记录还在', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());
    const stale = 'COO-12345-67890';
    made.internals.peers.observe(
      { t: 'hi', v: 1, id: stale, name: '阿蓝', port: 45_872, instance: 'x', avatar: false, secret: false },
      '10.0.0.9',
    );
    await world.tools().find((t) => t.name === 'coolink_note')!.handler({ id: stale, note: '虚拟机里那台' }, {} as never);
    // 让她离线：旧 ID 的残影就是这样，人早不在了。
    made.internals.peers.markOffline(stale);

    const tool = world.tools().find((t) => t.name === 'coolink_forget')!;
    const receipt = await tool.handler({ id: stale }, {} as never);
    expect(String(receipt)).toContain('已经删掉');
    expect(String(receipt)).toContain('虚拟机里那台');
    expect(made.internals.peers.get(stale)).toBeUndefined();
  });

  it('删除在线的人会被认回来，回执先说清楚', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());
    const live = 'COO-BBBBB-BBBBB';
    made.internals.peers.observe(
      { t: 'hi', v: 1, id: live, name: '小蓝鱼', port: 45_872, instance: 'y', avatar: false, secret: false },
      '10.0.0.9',
    );
    const receipt = await world.tools().find((t) => t.name === 'coolink_forget')!.handler({ id: live }, {} as never);
    expect(String(receipt)).toContain('重新认回来');
    expect(made.internals.peers.get(live)).toBeUndefined();
  });

  it('删不存在的人不装作删掉了', async () => {
    world = make().world;
    await world.start(host.asHost());
    const out = await world.tools().find((t) => t.name === 'coolink_forget')!.handler({ id: 'COO-ZZZZZ-ZZZZZ' }, {} as never);
    const failed = typeof out === 'string' ? false : out.failed === true;
    expect(failed).toBe(true);
  });

  it('发消息真的到了对端，回执和记录都对得上', async () => {
    const received: Array<Record<string, unknown>> = [];
    const peer: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        received.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => peer.listen(0, '127.0.0.1', () => resolve()));
    const port = (peer.address() as { port: number }).port;

    const made = make();
    world = made.world;
    await world.start(host.asHost());
    made.internals.peers.observe(
      { t: 'hi', v: 1, id: 'COO-BBBBB-BBBBB', name: '小海', port, instance: 'y', avatar: false, secret: false },
      '127.0.0.1',
    );

    const send = world.tools().find((t) => t.name === 'coolink_send')!;
    const receipt = await send.handler({ target: '小海', text: '在吗' }, {} as never);
    expect(String(receipt)).toContain('已把一句话发给');
    expect(received).toHaveLength(1);
    expect(received[0].text).toBe('在吗');
    expect(received[0].from).toBe(made.internals.selfId);
    expect(made.internals.history.list(10).some((r) => r.text === '在吗' && r.outgoing)).toBe(true);

    await new Promise<void>((resolve) => peer.close(() => resolve()));
  });

  it('同一来源一分钟超过 40 条就挡回去', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());
    let ok = 0;
    for (let i = 0; i < 43; i += 1) {
      const res = await fetch(`http://127.0.0.1:${made.internals.httpPort}/coo/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ v: 1, id: `flood-${i}`, from: 'COO-GGGGG-GGGGG', name: '话痨', text: `第 ${i} 条` }),
      });
      if (res.status === 200) ok += 1;
    }
    expect(ok).toBe(40);
    expect(host.events.filter((e) => e.type === 'coolink.message')).toHaveLength(40);
  });

  it('对端发来的消息进事件，图片落到数据目录', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());

    const res = await fetch(`http://127.0.0.1:${made.internals.httpPort}/coo/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        v: 1,
        id: 'msg-1',
        from: 'COO-CCCCC-CCCCC',
        name: '阿绿',
        text: '看这个',
        image: { mime: 'image/png', data: PNG_1PX, name: 'dot.png' },
      }),
    });
    expect(res.status).toBe(200);

    const message = host.events.find((e) => e.type === 'coolink.message');
    expect(message).toBeTruthy();
    expect(message!.text).toContain('阿绿');
    expect(message!.text).toContain('看这个');
    expect(message!.text).toContain('dot.png');
    expect(message!.blobs?.[0]?.mime).toBe('image/png');
    expect(host.pushOpts[host.events.indexOf(message!)]?.trigger).toBe('flush');
    expect(made.internals.peers.get('COO-CCCCC-CCCCC')?.messages).toBe(1);
    const files = readdirSync(join(dataDir, 'media'));
    expect(files.length).toBe(1);
    const media = await fetch(`http://127.0.0.1:${made.internals.httpPort}/media/${encodeURIComponent(files[0])}`);
    expect(media.status).toBe(200);
    expect(media.headers.get('content-type')).toBe('image/png');
    const outside = await fetch(`http://127.0.0.1:${made.internals.httpPort}/media/..%2F..%2Fpeers.json`);
    expect(outside.status).toBe(404);
  });

  it('同一条消息重发只投一次事件', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());
    const body = JSON.stringify({ v: 1, id: 'dup', from: 'COO-DDDDD-DDDDD', name: '阿紫', text: '喂' });
    for (let i = 0; i < 2; i += 1) {
      await fetch(`http://127.0.0.1:${made.internals.httpPort}/coo/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      });
    }
    expect(host.events.filter((e) => e.type === 'coolink.message')).toHaveLength(1);
  });

  it('关掉「收到就叫醒」后只排队', async () => {
    const made = make({ wakeOnMessage: false });
    world = made.world;
    await world.start(host.asHost());
    await fetch(`http://127.0.0.1:${made.internals.httpPort}/coo/message`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ v: 1, id: 'm', from: 'COO-EEEEE-EEEEE', name: '小灰', text: '嗯' }),
    });
    const message = host.events.find((e) => e.type === 'coolink.message')!;
    expect(host.pushOpts[host.events.indexOf(message)]?.trigger).toBe('piggyback');
  });

  it('配了口令就只收带同一口令的消息', async () => {
    const made = make({ sharedSecret: 'open-sesame' });
    world = made.world;
    await world.start(host.asHost());
    const send = (secret?: string) =>
      fetch(`http://127.0.0.1:${made.internals.httpPort}/coo/message`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(secret ? { 'x-coolink-secret': secret } : {}) },
        body: JSON.stringify({ v: 1, id: `m-${secret ?? 'none'}`, from: 'COO-FFFFF-FFFFF', name: '小黑', text: '嗨' }),
      });
    expect((await send()).status).toBe(403);
    expect((await send('wrong')).status).toBe(403);
    expect((await send('open-sesame')).status).toBe(200);
    expect(host.events.filter((e) => e.type === 'coolink.message')).toHaveLength(1);
  });

  it('本机聊天页能发消息，非本机地址被挡在外面', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());
    const port = made.internals.httpPort;

    const status = await new Promise<number>((resolve, reject) => {
      const req = request(
        { host: '127.0.0.1', port, path: '/api/state', method: 'GET', headers: { host: '10.1.2.3' } },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(403);

    const state = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json());
    expect(state.self.name).toBe('测试机');
    expect(Array.isArray(state.peers)).toBe(true);

    const page = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
    expect(page).toContain('互联');
    expect(page).toContain('/app.js');

    const avatar = await fetch(`http://127.0.0.1:${port}/avatar/COO-AAAAA-AAAAA.svg`);
    expect(avatar.headers.get('content-type')).toContain('image/svg+xml');
    expect(await avatar.text()).toContain('<svg');
  });

  it('重开窗口时，旧窗口的退出事件不会把新窗口弄丢', async () => {
    // 早期版本在退出回调里无条件清空句柄：换摆法时旧进程的退出比新窗口晚到，
    // 于是新窗口还在桌上站着，句柄却没了——开关显示「关」，关也关不掉，再开就多一个她。
    const launches: Array<{ handle: OverlayHandle; opts: LaunchOptions }> = [];
    const launcher = (opts: LaunchOptions): OverlayHandle => {
      let exited = false;
      const handle: OverlayHandle = {
        pid: 7000 + launches.length,
        get running() {
          return !exited;
        },
        stop() {
          exited = true;
        },
        async wait() {
          /* 假的，不等 */
        },
      };
      launches.push({ handle, opts });
      return handle;
    };

    const cfg: CoolinkConfigSection = {
      ...COOLINK_DEFAULTS,
      name: '测试机',
      port: 46_400 + Math.floor(Math.random() * 200),
      autoOverlay: false,
    };
    const w = new CoolinkWorld({ cfg, timezone: 'Asia/Shanghai', dataDir, transport: 'none', fingerprint: TEST_FP, launcher });
    world = w;
    await w.start(host.asHost());
    const inner = w as unknown as {
      httpPort: number;
      setOverlay(on: boolean): { ok: boolean; reason?: string };
      syncOverlayPlace(): void;
      uiState(): { self: { overlay: boolean; overlayToken: string } };
    };
    inner.httpPort = 46_299;

    expect(inner.setOverlay(true).ok).toBe(true);
    expect(launches.length).toBe(1);
    const first = launches[0]!;
    expect(first.opts.url).toContain('&sid=');

    // 换摆法 → 重开
    cfg.overlayAlign = 'right';
    inner.syncOverlayPlace();
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 5));
    expect(launches.length).toBe(2);
    const second = launches[1]!;
    const tokenOf = (url: string) => new URL(url).searchParams.get('sid') ?? '';
    expect(tokenOf(second.opts.url)).not.toBe(tokenOf(first.opts.url));

    // 旧窗口的退出事件晚到：不能把新的句柄清掉
    first.opts.onExit(first.handle, 0);
    let state = inner.uiState();
    expect(state.self.overlay).toBe(true);
    expect(state.self.overlayToken).toBe(tokenOf(second.opts.url));

    // 关掉：撤号，页面自己会退场
    inner.setOverlay(false);
    state = inner.uiState();
    expect(state.self.overlay).toBe(false);
    expect(state.self.overlayToken).toBe('');
  });

  it('重开还没落地时被关掉，不会又自己开回来', async () => {
    let release: (() => void) | null = null;
    let launched = 0;
    const launcher = (): OverlayHandle => {
      launched += 1;
      return {
        pid: 8000 + launched,
        running: true,
        stop() {
          /* 假装在退 */
        },
        wait: () =>
          new Promise<void>((resolve) => {
            release = resolve;
          }),
      };
    };
    const cfg: CoolinkConfigSection = {
      ...COOLINK_DEFAULTS,
      name: '测试机',
      port: 46_600 + Math.floor(Math.random() * 200),
      autoOverlay: false,
    };
    const w = new CoolinkWorld({ cfg, timezone: 'Asia/Shanghai', dataDir, transport: 'none', fingerprint: TEST_FP, launcher });
    world = w;
    await w.start(host.asHost());
    const inner = w as unknown as {
      httpPort: number;
      setOverlay(on: boolean): { ok: boolean };
      syncOverlayPlace(): void;
      uiState(): { self: { overlay: boolean } };
    };
    inner.httpPort = 46_399;

    inner.setOverlay(true);
    expect(launched).toBe(1);

    cfg.overlayAlign = 'left';
    inner.syncOverlayPlace(); // 开始等旧窗退掉
    inner.setOverlay(false); // 这中间主人收起了立绘墙
    // TS 看不到回调里赋的值，这里显式放行
    (release as null | (() => void))?.();
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 5));

    expect(launched).toBe(1);
    expect(inner.uiState().self.overlay).toBe(false);
  });

  it('启动时的立绘开关不炸：非 Windows 或起不来都只是回执', async () => {
    const made = make();
    world = made.world;
    await world.start(host.asHost());
    const tool = world.tools().find((t) => t.name === 'coolink_overlay')!;
    const receipt = await tool.handler({ show: 'yes' }, {} as never);
    expect(String(receipt)).toContain('true');
  });
});
