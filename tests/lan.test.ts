import { describe, expect, it } from 'vitest';
import { Discovery } from '../src/lan.ts';

/** 只验发现包里装了什么，不碰套接字（真发包那条在 lan.integration.test.ts）。 */
function make(over: Partial<ConstructorParameters<typeof Discovery>[0]> = {}): Discovery {
  return new Discovery({
    selfId: 'COO-3M7QA-9K2PD',
    selfName: () => '阿蓝',
    instance: 'i1',
    httpPort: 45_872,
    discoveryPort: 45_871,
    announce: () => true,
    hasAvatar: () => false,
    hasSecret: () => true,
    figure: () => ({ id: 'whale', scheme: 'deepseek-cape' }),
    onAnnouncement: () => {},
    log: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    ...over,
  } as ConstructorParameters<typeof Discovery>[0]);
}

const packetOf = (d: Discovery): Record<string, unknown> =>
  JSON.parse((d as unknown as { packet: () => string }).packet()) as Record<string, unknown>;

describe('发现包', () => {
  it('带上自己桌宠里实际穿着的那套立绘', () => {
    const body = packetOf(make());
    expect(body.figure).toEqual({ id: 'whale', scheme: 'deepseek-cape' });
    expect(body.secret).toBe(true);
  });

  it('现读：换了装下一次广播就变了', () => {
    let scheme = 'deepseek-cape';
    const d = make({ figure: () => ({ id: 'whale', scheme }) });
    expect(packetOf(d).figure).toEqual({ id: 'whale', scheme: 'deepseek-cape' });
    scheme = 'qwen-maid';
    expect(packetOf(d).figure).toEqual({ id: 'whale', scheme: 'qwen-maid' });
  });
});
