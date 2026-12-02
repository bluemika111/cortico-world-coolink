/**
 * 服务模式客户端的线缆层：握手、hello、welcome、成员事件、收发、回执、口令。
 * 对端用 tests/helpers/fake-hub.ts（进程内的假服务端），不起外部进程。
 */
import { afterEach, describe, expect, it } from 'vitest';
import { HubClient, type HubIncoming, type HubMember, type HubStatus } from '../src/hub-client.ts';
import { FakeHost } from './helpers/fake-host.ts';
import { startFakeHub, type FakeHub } from './helpers/fake-hub.ts';

const SELF = {
  id: 'COO-AAAAA-AAAAA',
  name: '甲',
  owner: '小明',
  figure: { id: 'whale', scheme: 'deepseek' },
};

const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function waitFor(what: string, check: () => boolean, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  return new Promise((resolve, reject) => {
    const tick = (): void => {
      if (check()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`等不到：${what}`));
      setTimeout(tick, 25);
    };
    tick();
  });
}

interface Harness {
  client: HubClient;
  hub: FakeHub;
  status: Array<{ status: HubStatus; detail: string }>;
  welcomes: Array<{ self: string; seq: number; members: HubMember[] }>;
  members: HubMember[][];
  joined: HubMember[];
  left: Array<{ id: string; reason: string }>;
  incoming: HubIncoming[];
  errors: Array<{ code: number; message: string }>;
  seqs: number[];
  stop: () => Promise<void>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop();
    if (fn) await fn();
  }
});

async function harness(token: string, since = 7): Promise<Harness> {
  const hub = await startFakeHub({ token });
  const status: Harness['status'] = [];
  const welcomes: Harness['welcomes'] = [];
  const members: HubMember[][] = [];
  const joined: HubMember[] = [];
  const left: Harness['left'] = [];
  const incoming: HubIncoming[] = [];
  const errors: Harness['errors'] = [];
  const seqs: number[] = [];
  const log = new FakeHost().log;

  const client = new HubClient({
    url: hub.url,
    token,
    self: () => SELF,
    since: () => since,
    onSeq: (seq) => seqs.push(seq),
    onStatus: (s, detail) => status.push({ status: s, detail }),
    onWelcome: (info) => welcomes.push(info),
    onMembers: (list) => members.push(list),
    onJoined: (m) => joined.push(m),
    onLeft: (id, reason) => left.push({ id, reason }),
    onMessage: async (msg) => {
      incoming.push(msg);
    },
    onError: (code, message) => errors.push({ code, message }),
    log,
  });
  client.start();

  const stop = async (): Promise<void> => {
    client.stop();
    await hub.close();
  };
  cleanups.push(stop);

  return { client, hub, status, welcomes, members, joined, left, incoming, errors, seqs, stop };
}

describe('服务模式客户端', () => {
  it('先发 hello，再按 welcome 收人；口令和自称都在帧里', async () => {
    const h = await harness('shared-secret');
    await waitFor('hello 到达', () => h.hub.frames.some((f) => f.op === 'hello'));

    const hello = h.hub.frames.find((f) => f.op === 'hello')!;
    expect(hello.v).toBe(1);
    expect(hello.id).toBe(SELF.id);
    expect(hello.name).toBe('甲');
    expect(hello.owner).toBe('小明');
    expect(hello.figure).toEqual(SELF.figure);
    expect(hello.since).toBe(7);
    expect(typeof hello.nonce).toBe('string');
    expect(h.status.at(-1)?.status).toBe('online');

    h.hub.push({
      v: 1,
      op: 'welcome',
      self: SELF.id,
      seq: 9,
      members: [
        { id: 'COO-BBBBB-BBBBB', name: '乙', owner: '小红', figure: { id: 'whale', scheme: 'deepseek' }, online: true },
      ],
    });
    await waitFor('welcome 处理完', () => h.welcomes.length === 1);
    expect(h.welcomes[0].seq).toBe(9);
    expect(h.welcomes[0].members).toHaveLength(1);
    expect(h.welcomes[0].members[0].owner).toBe('小红');
    expect(h.seqs).toContain(9);
  });

  it('joined / members / left 各走各的回调', async () => {
    const h = await harness('');
    await waitFor('连上', () => h.status.at(-1)?.status === 'online');

    h.hub.push({ v: 1, op: 'joined', member: { id: 'COO-BBBBB-BBBBB', name: '乙', owner: '', online: true } });
    h.hub.push({
      v: 1,
      op: 'members',
      members: [
        { id: 'COO-BBBBB-BBBBB', name: '乙', online: true },
        { id: 'COO-CCCCC-CCCCC', name: '丙', online: false },
      ],
    });
    h.hub.push({ v: 1, op: 'left', id: 'COO-BBBBB-BBBBB', reason: 'timeout' });

    await waitFor('三个事件都到', () => h.joined.length === 1 && h.members.length === 1 && h.left.length === 1);
    expect(h.joined[0].id).toBe('COO-BBBBB-BBBBB');
    expect(h.members[0]).toHaveLength(2);
    expect(h.members[0][1].online).toBe(false);
    expect(h.left[0]).toEqual({ id: 'COO-BBBBB-BBBBB', reason: 'timeout' });
  });

  it('收到 msg 就回执，主人说的话标成 human', async () => {
    const h = await harness('');
    await waitFor('连上', () => h.status.at(-1)?.status === 'online');

    h.hub.push({
      v: 1,
      op: 'msg',
      id: 'm-1',
      from: 'COO-BBBBB-BBBBB',
      name: '乙',
      to: '*',
      text: '我是乙的主人',
      actor: 'human',
      owner: '小红',
      ts: '2026-12-01T02:00:00.000Z',
    });
    await waitFor('消息到', () => h.incoming.length === 1);
    expect(h.incoming[0].actor).toBe('human');
    expect(h.incoming[0].owner).toBe('小红');
    expect(h.incoming[0].sentAt).toBe('2026-12-01T02:00:00.000Z');

    await waitFor('回执发出', () => h.hub.frames.some((f) => f.op === 'ack' && f.id === 'm-1'));
  });

  it('同一条消息重投只处理一次，但仍然回执', async () => {
    const h = await harness('');
    await waitFor('连上', () => h.status.at(-1)?.status === 'online');
    const frame = { v: 1, op: 'msg', id: 'm-2', from: 'COO-BBBBB-BBBBB', name: '乙', to: '*', text: '重复' };
    h.hub.push(frame);
    h.hub.push(frame);
    await waitFor('收到', () => h.incoming.length === 1);
    await waitFor('回执两条', () => h.hub.frames.filter((f) => f.op === 'ack' && f.id === 'm-2').length >= 2);
    expect(h.incoming).toHaveLength(1);
  });

  it('发消息：文字带 kind=text，小图内联', async () => {
    const h = await harness('');
    await waitFor('连上', () => h.status.at(-1)?.status === 'online');

    const text = await h.client.send({ to: '*', text: '大家好', actor: 'coo' });
    expect(text.ok).toBe(true);
    await waitFor('文字帧到达', () => h.hub.frames.some((f) => f.op === 'msg' && f.text === '大家好'));
    const sent = h.hub.frames.find((f) => f.op === 'msg' && f.text === '大家好')!;
    expect(sent.to).toBe('*');
    expect(sent.kind).toBe('text');
    expect(sent.actor).toBe('coo');

    const pic = await h.client.send({
      to: 'COO-BBBBB-BBBBB',
      text: '',
      actor: 'human',
      owner: '小明',
      image: { mime: 'image/png', bytes: PNG_1PX, name: 'a.png' },
    });
    expect(pic.ok).toBe(true);
    await waitFor('图片帧到达', () => h.hub.frames.some((f) => f.op === 'msg' && f.kind === 'image'));
    const img = h.hub.frames.find((f) => f.op === 'msg' && f.kind === 'image')!;
    expect(img.actor).toBe('human');
    expect(img.owner).toBe('小明');
    expect((img.image as { inline?: string }).inline).toBe(PNG_1PX.toString('base64'));
    expect((img.image as { mime?: string }).mime).toBe('image/png');
  });

  it('没连上时 send 直接失败，不假装发出去', async () => {
    const h = await harness('');
    h.client.stop();
    const result = await h.client.send({ to: '*', text: '在吗', actor: 'coo' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBeTruthy();
  });

  it('口令不对：停在 backoff，说明是 401', async () => {
    const hub = await startFakeHub({ token: 'the-right-one' });
    const status: Array<{ status: HubStatus; detail: string }> = [];
    const client = new HubClient({
      url: hub.url,
      token: 'the-wrong-one',
      self: () => SELF,
      since: () => 0,
      onSeq: () => {},
      onStatus: (s, detail) => status.push({ status: s, detail }),
      onWelcome: () => {},
      onMembers: () => {},
      onJoined: () => {},
      onLeft: () => {},
      onMessage: async () => {},
      onError: () => {},
      log: new FakeHost().log,
    });
    cleanups.push(async () => {
      client.stop();
      await hub.close();
    });
    client.start();

    await waitFor('收到 401', () => status.some((s) => s.status === 'backoff' && s.detail.includes('401')));
    expect(status.at(-1)?.status).toBe('backoff');
  });
});
