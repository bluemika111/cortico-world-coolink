import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { Discovery, sendMessage } from '../src/lan.ts';
import type { WireMessage } from '../src/protocol.ts';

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

/** 一条能被 `JSON.stringify` 的消息；这里只关心投递，内容无关。 */
const MSG = {
  v: 1,
  id: 'm-1',
  from: 'COO-3M7QA-9K2PD',
  name: '阿蓝',
  sentAt: '2026-12-03T00:00:00.000Z',
  text: '在吗',
  actor: 'coo',
} as unknown as WireMessage;

async function listenOn(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  return (server.address() as { port: number }).port;
}

async function shut(server: Server): Promise<void> {
  server.closeAllConnections?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
}

/**
 * 这几条是为「聊天页显示超时」写的：她正忙的时候回执会慢，但消息其实已经收下。
 * 用同一个 id 重发一次就能把这种情况认回来，而不是对着屏幕说一句超时。
 */
describe('投递', () => {
  it('一次就成功：只发一次，不多余重发', async () => {
    let hits = 0;
    const peer = createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    const port = await listenOn(peer);
    const result = await sendMessage({ address: '127.0.0.1', port }, MSG, '', { timeoutMs: 800, retryMs: 10 });
    expect(result.ok).toBe(true);
    expect(hits).toBe(1);
    await shut(peer);
  });

  it('第一次没回话：用同一个 id 再试，第二次回执就算成功', async () => {
    let hits = 0;
    const ids: string[] = [];
    const peer = createServer((req, res) => {
      hits += 1;
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        ids.push((JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id: string }).id);
        // 第一次故意不回：模拟「她正在回话，宿主那边还没收进去」
        if (hits === 1) return;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end('{"ok":true}');
      });
    });
    const port = await listenOn(peer);
    const result = await sendMessage({ address: '127.0.0.1', port }, MSG, '', { timeoutMs: 120, retryMs: 10 });
    expect(result.ok).toBe(true);
    expect(hits).toBe(2);
    // 重发必须带同一个 id，否则对面会当成两条
    expect(ids).toEqual(['m-1', 'm-1']);
    await shut(peer);
  });

  it('两次都没回话：仍然算失败，但把原因说清楚', async () => {
    let hits = 0;
    const peer = createServer((_req, _res) => {
      hits += 1; // 一直不回
    });
    const port = await listenOn(peer);
    const result = await sendMessage({ address: '127.0.0.1', port }, MSG, '', { timeoutMs: 100, retryMs: 10 });
    expect(result.ok).toBe(false);
    expect(hits).toBe(2);
    expect(result.reason).toContain('超时');
    await shut(peer);
  });

  it('对面端口没人接：说「端口没人接」，不要含糊成超时', async () => {
    const peer = createServer((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    const port = await listenOn(peer);
    await shut(peer);
    const result = await sendMessage({ address: '127.0.0.1', port }, MSG, '', { timeoutMs: 800, retryMs: 10 });
    expect(result.ok).toBe(false);
    expect(String(result.reason)).toContain('端口没人接');
  });
});
