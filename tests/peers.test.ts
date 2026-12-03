import { describe, expect, it } from 'vitest';
import { PeerRegistry } from '../src/peers.ts';

const ann = (over: Record<string, unknown> = {}) => ({
  t: 'hi' as const,
  v: 1,
  id: 'COO-3M7QA-9K2PD',
  name: '阿蓝',
  port: 45872,
  instance: 'i1',
  avatar: false,
  secret: false,
  ...over,
});

describe('peer 名录', () => {
  it('第一次见到有新上线，重复广播不算', () => {
    let now = 1_000;
    const reg = new PeerRegistry({ now: () => now });
    const first = reg.observe(ann(), '192.168.1.7');
    expect(first.isNew).toBe(true);
    const again = reg.observe(ann(), '192.168.1.7');
    expect(again.isNew).toBe(false);
    expect(again.cameOnline).toBe(false);
    expect(reg.online()).toHaveLength(1);
    expect(reg.get('COO-3M7QA-9K2PD')?.address).toBe('192.168.1.7');
  });

  it('超时掉线但记录留着，回来算重新上线', () => {
    let now = 1_000;
    const reg = new PeerRegistry({ now: () => now, offlineMs: 5_000 });
    reg.observe(ann(), '10.0.0.2');
    now += 4_000;
    expect(reg.sweep()).toHaveLength(0);
    now += 2_000;
    expect(reg.sweep()).toHaveLength(1);
    expect(reg.get('COO-3M7QA-9K2PD')?.online).toBe(false);
    expect(reg.list()).toHaveLength(1);
    const back = reg.observe(ann(), '10.0.0.2');
    expect(back.cameOnline).toBe(true);
  });

  it('服务模式：名单由服务端说话，本地不按时间猜', () => {
    let now = 1_000;
    const reg = new PeerRegistry({ now: () => now, offlineMs: 5_000 });
    reg.observe(ann(), 'hub.local:45880', 'hub');
    // 服务端只在有人进出时推名单：一小时没动静，人也还在那儿
    now += 3_600_000;
    expect(reg.sweep((p) => p.via === 'hub')).toHaveLength(0);
    expect(reg.get('COO-3M7QA-9K2PD')?.online).toBe(true);
    // 服务端断了就没人替他说话：回落成本地超时
    expect(reg.sweep()).toHaveLength(1);
  });

  it('改名字会报出旧名字', () => {
    const reg = new PeerRegistry({ now: () => 1 });
    reg.observe(ann(), '10.0.0.2');
    const renamed = reg.observe(ann({ name: '蓝蓝' }), '10.0.0.2');
    expect(renamed.renamedFrom).toBe('阿蓝');
    expect(reg.get('COO-3M7QA-9K2PD')?.name).toBe('蓝蓝');
  });

  it('备注能按 ID（大小写、缺连字符）、名字、备注找到人', () => {
    const reg = new PeerRegistry({ now: () => 1 });
    reg.observe(ann(), '10.0.0.2');
    expect(reg.setNote('COO-3M7QA-9K2PD', '楼下那台')?.note).toBe('楼下那台');

    expect(reg.resolve('coo-3m7qa-9k2pd')?.id).toBe('COO-3M7QA-9K2PD');
    expect(reg.resolve('COO3M7QA9K2PD')?.id).toBe('COO-3M7QA-9K2PD');
    expect(reg.resolve('阿蓝')?.id).toBe('COO-3M7QA-9K2PD');
    expect(reg.resolve('楼下那台')?.id).toBe('COO-3M7QA-9K2PD');
    expect(reg.resolve('没有这个人')).toBeNull();
  });

  it('找到的人多于一个时不做猜测', () => {
    const reg = new PeerRegistry({ now: () => 1 });
    reg.observe(ann({ id: 'COO-AAAAA-AAAAA', name: '小蓝' }), '10.0.0.2');
    reg.observe(ann({ id: 'COO-BBBBB-BBBBB', name: '小海' }), '10.0.0.3');
    expect(reg.resolve('小')).toBeNull();
  });

  it('备注去控制字符并截到 200 字', () => {
    const reg = new PeerRegistry({ now: () => 1 });
    reg.observe(ann(), '10.0.0.2');
    const note = reg.setNote('COO-3M7QA-9K2PD', '一\n二' + '字'.repeat(300));
    expect(note!.note.startsWith('一 二')).toBe(true);
    expect(note!.note.length).toBe(200);
  });

  it('存盘再读回，备注和计数都在，在线状态归零', () => {
    const reg = new PeerRegistry({ now: () => 1 });
    reg.observe(ann(), '10.0.0.2');
    reg.setNote('COO-3M7QA-9K2PD', '楼下那台');
    reg.bumpMessage('COO-3M7QA-9K2PD', '晚上好');

    const clone = new PeerRegistry({ now: () => 2 });
    clone.load(reg.toJSON());
    const peer = clone.get('COO-3M7QA-9K2PD');
    expect(peer?.note).toBe('楼下那台');
    expect(peer?.messages).toBe(1);
    expect(peer?.lastText).toBe('晚上好');
    expect(peer?.online).toBe(false);
  });

  it('读到写坏的存档不炸，坏的条目跳过', () => {
    const reg = new PeerRegistry({ now: () => 1 });
    reg.load({ version: 1, peers: [null, { id: 5 }, { id: 'COO-CCCCC-CCCCC', note: 'ok' }] });
    expect(reg.list()).toHaveLength(1);
    expect(reg.get('COO-CCCCC-CCCCC')?.note).toBe('ok');
    expect(() => reg.load('nonsense')).not.toThrow();
  });

  it('在线的排在离线前面', () => {
    let now = 1_000;
    const reg = new PeerRegistry({ now: () => now, offlineMs: 1_000 });
    reg.observe(ann({ id: 'COO-AAAAA-AAAAA', name: '甲' }), '10.0.0.2');
    now += 2_000;
    reg.sweep();
    reg.observe(ann({ id: 'COO-BBBBB-BBBBB', name: '乙' }), '10.0.0.3');
    expect(reg.list()[0].id).toBe('COO-BBBBB-BBBBB');
  });
});

describe('立绘跟着广播走', () => {
  it('第一次就记下她报的那一套', () => {
    const reg = new PeerRegistry({ now: () => 1_000 });
    reg.observe(ann({ figure: { id: 'whale', scheme: 'deepseek-cape' } }), '10.0.0.2');
    expect(reg.get('COO-3M7QA-9K2PD')?.figure).toEqual({ id: 'whale', scheme: 'deepseek-cape' });
  });

  it('她在桌宠里换了装，下一次广播就更新', () => {
    const reg = new PeerRegistry({ now: () => 1_000 });
    reg.observe(ann({ figure: { id: 'whale', scheme: 'deepseek-cape' } }), '10.0.0.2');
    reg.observe(ann({ figure: { id: 'whale', scheme: 'qwen-maid' } }), '10.0.0.2');
    expect(reg.get('COO-3M7QA-9K2PD')?.figure.scheme).toBe('qwen-maid');
  });

  it('老版本没报立绘，留空而不是编一套', () => {
    const reg = new PeerRegistry({ now: () => 1_000 });
    reg.observe(ann(), '10.0.0.2');
    expect(reg.get('COO-3M7QA-9K2PD')?.figure.scheme).toBe('');
  });
});
