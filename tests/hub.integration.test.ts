/**
 * 服务模式真链路：起 server/hub.mjs，两个 World 各连一条 WebSocket。
 * 默认跳过；COOLINK_HUB=1 时运行。
 *
 * 这条用例验证的是「客户端照标准实现得对不对」——协议细节由服务端的
 * smoke-test.mjs 保证，这里只看两端能不能靠它认出彼此、把字和话送到。
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CoolinkWorld } from '../src/world.ts';
import { COOLINK_DEFAULTS, type CoolinkConfigSection } from '../src/config.ts';
import type { PeerRegistry } from '../src/peers.ts';
import { FakeHost } from './helpers/fake-host.ts';

// 开关两种：环境变量，或 tests/.hub-on 这个空文件（某些环境不方便传环境变量）。
const ENABLED = process.env.COOLINK_HUB === '1' || existsSync(join(import.meta.dirname, '.hub-on'));
const TOKEN = 'coolink-test-token-0123456789abcdef';
const PORT = 47_100 + Math.floor(Math.random() * 300);

const HUB = resolve(import.meta.dirname, '..', 'server', 'hub.mjs');

interface Internals {
  peers: PeerRegistry;
  httpPort: number;
  selfId: string;
  hubStatus: string;
  hubSeq: number;
  history: { list: (n?: number) => Array<{ text: string; outgoing: boolean; actor?: string }> };
  operatorSend: (body: Record<string, unknown>) => Promise<unknown>;
}

function make(name: string, salt: string): { world: CoolinkWorld; host: FakeHost; internals: Internals } {
  const cfg: CoolinkConfigSection = {
    ...COOLINK_DEFAULTS,
    enabled: true,
    name,
    port: 47_500 + Math.floor(Math.random() * 400),
    mode: 'service',
    hubUrl: `ws://127.0.0.1:${PORT}/v1/socket`,
    hubToken: TOKEN,
    idSalt: salt,
    wakeOnMessage: true,
    autoOverlay: false,
  };
  const dataDir = mkdtempSync(join(tmpdir(), `coolink-hub-${salt}-`));
  const world = new CoolinkWorld({ cfg, timezone: 'Asia/Shanghai', dataDir, transport: 'none' });
  return { world, host: new FakeHost(), internals: world as unknown as Internals };
}

async function waitFor(what: string, check: () => boolean, ms = 15_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`等不到：${what}`);
}

let hub: ChildProcess | null = null;
const worlds: CoolinkWorld[] = [];
let hubData = '';

beforeAll(async () => {
  if (!ENABLED) return;
  hubData = mkdtempSync(join(tmpdir(), 'coolink-hub-data-'));
  hub = spawn(
    process.execPath,
    [HUB, '--port', String(PORT), '--host', '127.0.0.1', '--token', TOKEN, '--data-dir', hubData],
    { cwd: resolve(HUB, '..'), stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let log = '';
  hub.stdout?.on('data', (b: Buffer) => {
    log += b.toString('utf8');
  });
  hub.stderr?.on('data', (b: Buffer) => {
    log += b.toString('utf8');
  });
  try {
    await waitFor('服务端起监听', () => /已启动|listening/i.test(log), 20_000);
  } catch (err) {
    throw new Error(`服务端没起来：${(err as Error).message}\n--- hub 输出 ---\n${log}`);
  }
}, 40_000);

afterAll(async () => {
  for (const w of worlds) await w.stop();
  worlds.length = 0;
  if (hub) {
    hub.kill();
    hub = null;
  }
  if (hubData) rmSync(hubData, { recursive: true, force: true });
});

describe.skipIf(!ENABLED)('服务模式真链路', () => {
  it('两个 coo 通过服务端互相看见、收发消息、分得清是谁在说', async () => {
    const a = make('甲', 'salt-a');
    const b = make('乙', 'salt-b');
    worlds.push(a.world, b.world);
    await a.world.start(a.host.asHost());
    await b.world.start(b.host.asHost());

    expect(a.internals.selfId).not.toBe(b.internals.selfId);

    await waitFor('甲连上服务端', () => a.internals.hubStatus === 'online');
    await waitFor('乙连上服务端', () => b.internals.hubStatus === 'online');
    await waitFor('甲看见乙', () => a.internals.peers.get(b.internals.selfId)?.online === true);
    await waitFor('乙看见甲', () => b.internals.peers.get(a.internals.selfId)?.online === true);

    // 服务模式里没有广播地址，端口是 0：名单不能写成 host:0。
    const list = String(a.world.envPromptVars()['coolink.peer_list']);
    expect(list).toContain('经由服务端');
    expect(list).toContain('乙');

    // 她自己开口。
    const send = a.world.tools().find((t) => t.name === 'coolink_send')!;
    await send.handler({ target: 'all', text: '到服务端了吗' }, {} as never);
    await waitFor('乙收到甲的消息', () => b.host.events.some((e) => e.type === 'coolink.message' && e.text.includes('到服务端了吗')));
    const got = b.host.events.find((e) => e.type === 'coolink.message')!;
    expect(got.text).toContain(a.internals.selfId);
    expect(got.text, `实际正文/${JSON.stringify(got.text)}/`).toContain('甲');

    // 主人自己广播：事件类型不同，正文写明是谁的主人。
    await a.internals.operatorSend({ target: 'all', text: '我是甲的主人' });
    await waitFor('乙收到甲的主任广播', () => b.host.events.some((e) => e.type === 'coolink.owner'));
    const owner = b.host.events.find((e) => e.type === 'coolink.owner')!;
    expect(owner.text).toContain('的主人');
    expect(owner.text).toContain('我是甲的主人');
    expect(b.internals.history.list(50).some((r) => r.actor === 'human')).toBe(true);

    // 成员表和事件对得上：乙这里只有甲一个人，而且是 hub 来的。
    expect(a.internals.peers.online().filter((p) => p.via === 'hub')).toHaveLength(1);
  }, 60_000);

  it('口令不对连不上，地址不对也不假装连上', async () => {
    const bad = make('丙', 'salt-c');
    // 换掉口令：握手要么 401，要么被服务端在首帧驳回，总之不能进房。
    (bad.world as unknown as { opts: { cfg: CoolinkConfigSection } }).opts.cfg.hubToken = 'wrong-token-wrong-token';
    worlds.push(bad.world);
    await bad.world.start(bad.host.asHost());
    await new Promise((r) => setTimeout(r, 2500));
    expect(bad.internals.hubStatus).not.toBe('online');
    expect(String(bad.world.envPromptVars()['coolink.hub'])).toContain('没连上');
  }, 30_000);
});
