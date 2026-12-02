/**
 * 真链路的冒烟测试：两个 World、两个 UDP 套接字、两个 HTTP 服务，互相同一台机器上跑。
 * 依赖回环组播，在某些受限环境里不可用，所以默认跳过：
 *   COOLINK_LAN=1 corepack pnpm exec vitest run tests/lan.integration.test.ts
 */
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoolinkWorld } from '../src/world.ts';
import { COOLINK_DEFAULTS } from '../src/config.ts';
import { FakeHost } from './helpers/fake-host.ts';

const enabled = process.env.COOLINK_LAN === '1';
const dirs: string[] = [];
const worlds: CoolinkWorld[] = [];

function boot(salt: string, name: string, port: number): { world: CoolinkWorld; host: FakeHost } {
  const dataDir = mkdtempSync(join(tmpdir(), `coolink-lan-${salt}-`));
  dirs.push(dataDir);
  const world = new CoolinkWorld({
    cfg: { ...COOLINK_DEFAULTS, name, idSalt: salt, port, discoveryPort: 46_871 },
    timezone: 'Asia/Shanghai',
    dataDir,
  });
  worlds.push(world);
  return { world, host: new FakeHost() };
}

afterEach(async () => {
  for (const w of worlds.splice(0)) await w.stop();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe.skipIf(!enabled)('局域网真链路', () => {
  it('两台机器互相发现，消息送达', async () => {
    const a = boot('alpha', '甲', 46_801);
    const b = boot('beta', '乙', 46_802);
    await a.world.start(a.host.asHost());
    await b.world.start(b.host.asHost());

    // 广播周期 5 秒，开局那次已经发过；等到双方都看见对方。
    const deadline = Date.now() + 15_000;
    const seen = (w: CoolinkWorld) => {
      const vars = w.envPromptVars() as Record<string, string>;
      return Number(vars['coolink.peer_count']) > 0;
    };
    while (Date.now() < deadline && !(seen(a.world) && seen(b.world))) {
      await new Promise((r) => setTimeout(r, 300));
    }
    expect(seen(a.world)).toBe(true);
    expect(seen(b.world)).toBe(true);
    expect(a.host.events.some((e) => e.type === 'coolink.peer.joined')).toBe(true);

    const receipt = await a.world
      .tools()
      .find((t) => t.name === 'coolink_send')!
      .handler({ target: 'all', text: '听得到吗' }, {} as never);
    expect(String(receipt)).toContain('已把一句话发给');

    const deadline2 = Date.now() + 5_000;
    while (Date.now() < deadline2 && !b.host.events.some((e) => e.type === 'coolink.message')) {
      await new Promise((r) => setTimeout(r, 100));
    }
    const message = b.host.events.find((e) => e.type === 'coolink.message');
    expect(message?.text).toContain('听得到吗');
    expect(message?.text).toContain('甲');
  }, 30_000);
});
