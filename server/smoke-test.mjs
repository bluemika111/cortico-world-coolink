/**
 * 按 docs/PROTOCOL-SERVICE.md §12 的 16 条一致性检查逐项验收 hub.mjs。
 * 只依赖 Node 内置模块。运行： node smoke-test.mjs
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TOKEN = 'SmokeToken-0123456789-abcdef';
const PORT = 46000 + Math.floor(Math.random() * 1000);
const URL_WS = `ws://127.0.0.1:${PORT}/v1/socket`;
const URL_HTTP = `http://127.0.0.1:${PORT}`;
const ADMIN_TOKEN = 'AdminToken-9876543210-fedcba';
const AUTH = { Authorization: `Bearer ${TOKEN}` };
const AUTH_ADMIN = { Authorization: `Bearer ${ADMIN_TOKEN}` };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coolink-smoke-'));
const configPath = path.join(tmp, 'config.json');
fs.writeFileSync(configPath, JSON.stringify({
  token: TOKEN,
  adminToken: ADMIN_TOKEN,
  host: '127.0.0.1',
  port: PORT,
  dataDir: path.join(tmp, 'data'),
  msgPerMin: 20,
  ackTimeoutMs: 200,
  ackMaxRetries: 3,
  heartbeatTimeoutMs: 700,
  membersPushMs: 300,
  historyMax: 50,
}));

const child = spawn(process.execPath, [path.join(HERE, 'hub.mjs'), '--config', configPath], {
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverLog = '';
child.stdout.on('data', (d) => { serverLog += d.toString(); });
child.stderr.on('data', (d) => { serverLog += d.toString(); });

const nonce = () => crypto.randomBytes(4).toString('hex');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

await new Promise((resolve, reject) => {
  const timer = setTimeout(() => reject(new Error(`服务端未启动:\n${serverLog}`)), 5000);
  const onData = (d) => {
    if (d.toString().includes('已启动')) {
      clearTimeout(timer);
      child.stdout.off('data', onData);
      resolve();
    }
  };
  child.stdout.on('data', onData);
});

class Client {
  constructor(ws, autoPing = true) {
    this.ws = ws;
    this.q = [];
    this.waiters = [];
    ws.addEventListener('message', (e) => {
      let obj;
      try { obj = JSON.parse(String(e.data)); } catch { return; }
      const i = this.waiters.findIndex((w) => w.pred(obj));
      if (i >= 0) {
        const [w] = this.waiters.splice(i, 1);
        clearTimeout(w.t);
        w.resolve(obj);
      } else {
        this.q.push(obj);
      }
    });
    this.closed = new Promise((resolve) => {
      ws.addEventListener('close', (e) => {
        if (this.timer) clearInterval(this.timer);
        resolve(e.code);
      });
      ws.addEventListener('error', () => { if (this.timer) clearInterval(this.timer); });
    });
    if (autoPing) {
      this.timer = setInterval(() => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ v: 1, op: 'ping', nonce: nonce() }));
        }
      }, 200);
    }
  }

  static async open(headers = AUTH, autoPing = true) {
    const ws = new WebSocket(URL_WS, headers ? { headers } : undefined);
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', reject, { once: true });
    });
    return new Client(ws, autoPing);
  }

  send(obj) { this.ws.send(JSON.stringify(obj)); }
  raw(data) { this.ws.send(data); }

  async next(pred, ms = 1800) {
    const i = this.q.findIndex(pred);
    if (i >= 0) return this.q.splice(i, 1)[0];
    return new Promise((resolve, reject) => {
      const w = { pred, resolve, t: null, at: new Error().stack.split('\n').slice(1, 6).join(' | ') };
      w.t = setTimeout(() => {
        this.waiters = this.waiters.filter((x) => x !== w);
        reject(new Error(`等待帧超时 @ ${w.at}`));
      }, ms);
      this.waiters.push(w);
    });
  }

  async noFrame(pred, ms = 350) {
    await sleep(ms);
    if (this.q.some(pred)) throw new Error('收到了本不该出现的帧');
  }

  close() {
    if (this.timer) clearInterval(this.timer);
    this.ws.close();
  }
}

const hello = (id, extra = {}) => ({
  v: 1, op: 'hello', nonce: nonce(), id, name: '测试', owner: '我', ...extra,
});
const msg = (id, extra = {}) => ({
  v: 1, op: 'msg', nonce: nonce(), id, to: '*', kind: 'text',
  text: '在吗', actor: 'coo', ts: new Date().toISOString(), ...extra,
});
const isMsg = (id) => (o) => o.op === 'msg' && o.id === id;
const isErr = (code) => (o) => o.op === 'error' && o.code === code;

let passed = 0;
const failed = [];
async function step(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  OK   ${name}`);
  } catch (err) {
    failed.push(`${name}: ${err.message}`);
    console.log(`  FAIL ${name} —— ${err.message}`);
  }
}

process.on('unhandledRejection', (err) => {
  console.error('\n未捕获错误：', err);
  console.error('服务端日志尾部：\n' + serverLog.split('\n').slice(-30).join('\n'));
  child.kill('SIGTERM');
  process.exit(1);
});

console.log('\nCoolink Hub v1 一致性检查\n');

/* 1. 升级、非文本帧 */
await step('1  /v1/socket 可升级；二进制帧 close(1003)', async () => {
  const c = await Client.open();
  c.send(hello('COO-BIN00-AAAAA'));
  const welcome = await c.next((o) => o.op === 'welcome');
  assert.equal(welcome.v, 1);
  c.raw(new Uint8Array([1, 2, 3]));
  assert.equal(await c.closed, 1003);
});

/* 2. 鉴权 */
await step('2  错口令升级 401；无口令首帧 error:401', async () => {
  let opened = false;
  const bad = new WebSocket(URL_WS, { headers: { Authorization: 'Bearer wrong-token' } });
  await new Promise((resolve) => {
    bad.addEventListener('open', () => { opened = true; resolve(); });
    bad.addEventListener('error', resolve, { once: true });
  });
  assert.equal(opened, false, '错口令不应建立会话');

  const c = await Client.open(null);
  c.send(hello('COO-NOTOK-AAAAA'));
  assert.equal((await c.next(isErr(401))).message, 'bad token');
  assert.equal(await c.closed, 4001);
});

/* 3. hello 之前的帧 */
await step('3  hello 之前收到别的 op → error:400', async () => {
  const c = await Client.open();
  c.send({ v: 1, op: 'ping', nonce: nonce() });
  assert.equal((await c.next(isErr(400))).code, 400);
  assert.equal(await c.closed, 4002);
});

const A = await Client.open();
A.send(hello('COO-AAAAA-AAAAA', { owner: '小陈' }));
const aWelcome = await A.next((o) => o.op === 'welcome');
assert.equal(aWelcome.self, 'COO-AAAAA-AAAAA');
assert.deepEqual(aWelcome.limits, { maxText: 4000, maxImage: 8388608, msgPerMin: 20 });

/* 4. 重复 id */
await step('4  同 id 二次连接 → 后者 409+close(4009)，前者不断', async () => {
  const dup = await Client.open();
  dup.send(hello('COO-AAAAA-AAAAA'));
  await dup.next(isErr(409));
  assert.equal(await dup.closed, 4009);
  const p = nonce();
  A.send({ v: 1, op: 'ping', nonce: p });
  assert.equal((await A.next((o) => o.op === 'pong')).nonce, p);
});

/* 16. 未知 op 不断连接 */
await step('16 未知 op → error:400，连接不断', async () => {
  A.send({ v: 1, op: 'totally-unknown', nonce: nonce() });
  assert.equal((await A.next(isErr(400))).code, 400);
  const p = nonce();
  A.send({ v: 1, op: 'ping', nonce: p });
  assert.equal((await A.next((o) => o.op === 'pong')).nonce, p);
});

/* 首帧带口令（头里没有）也要能进 */
const B = await Client.open(null);
B.send(hello('COO-BBBBB-BBBBB', { token: TOKEN }));
const bWelcome = await B.next((o) => o.op === 'welcome');
assert.equal(bWelcome.self, 'COO-BBBBB-BBBBB');
assert.equal(bWelcome.members.length, 2);

/* 5/6/7. 广播、seq、覆写 from、不回发送者 */
await step('5/6/7 广播带 seq 与覆写后的 from，不回发送者', async () => {
  A.send(msg('m-broadcast-0001', { from: 'COO-FORGED-0000' }));
  const got = await B.next(isMsg('m-broadcast-0001'));
  assert.equal(got.seq, 1);
  assert.equal(got.from, 'COO-AAAAA-AAAAA');
  assert.equal(got.to, '*');
  await A.noFrame(isMsg('m-broadcast-0001'), 300);
  B.send({ v: 1, op: 'ack', id: 'm-broadcast-0001', nonce: nonce() });
});

/* 8. 单发到不存在的 id */
await step('8  单发到不存在的 id → 只给发送方 error:404', async () => {
  A.send(msg('m-404-00000001', { to: 'COO-NOBODY-0000' }));
  assert.equal((await A.next(isErr(404))).code, 404);
  await B.noFrame(isMsg('m-404-00000001'), 300);
});

/* 9. 去重 */
await step('9  同一 id 重复投递只转发一次', async () => {
  const frame = msg('m-duplicate-001');
  A.send(frame);
  await B.next(isMsg('m-duplicate-001'));
  B.send({ v: 1, op: 'ack', id: 'm-duplicate-001', nonce: nonce() });
  A.send(frame);
  await B.noFrame(isMsg('m-duplicate-001'), 400);
});

/* 10. 未 ack → 10s(测试里 200ms) 重发，最多 3 次，然后 lagging */
await step('10 未 ack 重发 3 次并标记 lagging', async () => {
  A.send(msg('m-noack-0000001'));
  const seen = [await B.next(isMsg('m-noack-0000001'))];
  for (let i = 0; i < 3; i += 1) seen.push(await B.next(isMsg('m-noack-0000001'), 1200));
  assert.equal(seen.length, 4);
  assert.ok(seen.every((f) => f.seq === seen[0].seq && f.id === seen[0].id));
  const members = await B.next(
    (o) => o.op === 'members' && o.members.some((m) => m.id === 'COO-BBBBB-BBBBB' && m.lagging),
    1200,
  );
  assert.ok(members);
});

/* 12/13. blob */
await step('12 blob 幂等、字节一致、sha256 对得上', async () => {
  const bytes = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.alloc(512, 7)]);
  const sha = crypto.createHash('sha256').update(bytes).digest('hex');
  const post = () => fetch(`${URL_HTTP}/v1/blob`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'image/png', 'X-Coolink-Sha256': sha },
    body: bytes,
  });
  const r1 = await post();
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { sha256: sha, bytes: bytes.length });
  const r2 = await post();
  assert.equal(r2.status, 200);

  const g = await fetch(`${URL_HTTP}/v1/blob/${sha}`, { headers: AUTH });
  assert.equal(g.status, 200);
  assert.equal(g.headers.get('cache-control'), 'immutable');
  assert.equal(g.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await g.arrayBuffer()), bytes);

  globalThis.__smokeSha = sha;
  globalThis.__smokeBytes = bytes.length;
});

await step('13 GET /v1/blob/* 无口令 → 401；sha 声明不符 → 400', async () => {
  const sha = globalThis.__smokeSha;
  assert.equal((await fetch(`${URL_HTTP}/v1/blob/${sha}`)).status, 401);
  const bad = await fetch(`${URL_HTTP}/v1/blob`, {
    method: 'POST',
    headers: { ...AUTH, 'Content-Type': 'image/png', 'X-Coolink-Sha256': '0'.repeat(64) },
    body: Buffer.from('not a png'),
  });
  assert.equal(bad.status, 400);
});

/* 图片消息 */
await step('图片消息引用 blob 正常转发', async () => {
  A.send(msg('m-image-0000001', {
    kind: 'image',
    text: '看这个',
    image: { sha256: globalThis.__smokeSha, mime: 'image/png', bytes: globalThis.__smokeBytes, name: '截图.png' },
  }));
  const got = await B.next(isMsg('m-image-0000001'));
  assert.equal(got.image.sha256, globalThis.__smokeSha);
  assert.equal(got.text, '看这个');
  B.send({ v: 1, op: 'ack', id: 'm-image-0000001', nonce: nonce() });
});

/* 11. since 补发 */
await step('11 since=<seq> 只补发更大序号、按序，且补完才推 members', async () => {
  B.send({ v: 1, op: 'bye', nonce: nonce() });
  assert.equal(await B.closed, 1000);
  await sleep(100);

  const B2 = await Client.open(null);
  B2.send(hello('COO-BBBBB-BBBBB', { token: TOKEN, since: 3 }));
  const welcome = await B2.next((o) => o.op === 'welcome');
  assert.equal(welcome.seq, 4);
  const replay = await B2.next(isMsg('m-image-0000001'));
  assert.equal(replay.seq, 4);
  assert.ok(replay.seq > 3);
  await B2.noFrame((o) => o.op === 'msg' && o.seq <= 3, 300);

  A.send(msg('m-after-replay-01'));
  const live = await B2.next(isMsg('m-after-replay-01'));
  assert.equal(live.seq, 5);
  B2.send({ v: 1, op: 'ack', id: 'm-after-replay-01', nonce: nonce() });
  globalThis.__b2 = B2;
});

await step('since > seq 当作 0，不补消息', async () => {
  const c = await Client.open();
  c.send(hello('COO-FUTURE-AAAAA', { since: 999999 }));
  const w = await c.next((o) => o.op === 'welcome');
  assert.equal(w.seq, 5);
  await c.noFrame((o) => o.op === 'msg', 300);
  c.close();
});

/* 14. 心跳超时 */
await step('14 60s(测试里 700ms) 无帧 → left:timeout', async () => {
  const silent = await Client.open(AUTH, false);
  silent.send(hello('COO-SILENT-AAAAA'));
  await silent.next((o) => o.op === 'welcome');
  const code = await Promise.race([silent.closed, sleep(2500).then(() => -1)]);
  assert.equal(code, 1001);
  const left = await globalThis.__b2.next(
    (o) => o.op === 'left' && o.id === 'COO-SILENT-AAAAA' && o.reason === 'timeout', 1000,
  );
  assert.ok(left);
});

/* 15. 限流 */
await step('15 超额发送 → 429 带 retryAfter', async () => {
  const F = await Client.open();
  F.send(hello('COO-RATE00-AAAAA'));
  await F.next((o) => o.op === 'welcome');
  for (let i = 0; i < 20; i += 1) {
    F.send(msg(`m-rate-${String(i).padStart(4, '0')}`));
  }
  await sleep(200);
  F.send(msg('m-rate-over-001'));
  const err = await F.next(isErr(429));
  assert.equal(typeof err.retryAfter, 'number');
  assert.ok(err.retryAfter >= 1 && err.retryAfter <= 60);
  F.close();
});

/* 成员主动要表 */
await step('members 请求返回全量成员表', async () => {
  A.send({ v: 1, op: 'members', nonce: nonce() });
  const list = await A.next((o) => o.op === 'members');
  assert.ok(Array.isArray(list.members));
  assert.ok(list.members.some((m) => m.id === 'COO-AAAAA-AAAAA'));
});

/* 主人广播 */
await step('actor=human 仅转手、owner 保留', async () => {
  A.send(msg('m-human-0000001', { actor: 'human', owner: '小陈', text: '晚饭别等我' }));
  const got = await globalThis.__b2.next(isMsg('m-human-0000001'));
  assert.equal(got.actor, 'human');
  assert.equal(got.owner, '小陈');
  assert.equal(got.from, 'COO-AAAAA-AAAAA');
});

/* Web 管理面板 */
await step('Web 面板：双口令隔离 / state / 主人广播 / 封禁落盘', async () => {
  // 页面本身开放，否则浏览器看不到登录框；API 才要口令。
  assert.equal((await fetch(`${URL_HTTP}/admin/`)).status, 200);
  assert.equal((await fetch(`${URL_HTTP}/admin`)).status, 200);
  assert.equal((await fetch(`${URL_HTTP}/admin/api/state`)).status, 401);
  const page = await fetch(`${URL_HTTP}/admin/`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('Coolink Hub'));
  for (const asset of ['/admin/app.js', '/admin/style.css']) {
    const assetRes = await fetch(`${URL_HTTP}${asset}`);
    assert.equal(assetRes.status, 200, `${asset} 应可加载`);
    if (asset.endsWith('style.css')) {
      // 少了这条，.login 的 display:grid 会盖掉 hidden，登录层永远藏不掉。
      assert.ok((await assetRes.text()).includes('[hidden]'), 'CSS 必须显式隐藏 [hidden]');
    }
  }

  const getState = async () => (await fetch(`${URL_HTTP}/admin/api/state`, { headers: AUTH_ADMIN })).json();
  const s1 = await getState();
  assert.equal(s1.v, 1);
  assert.equal(s1.chatToken, TOKEN);
  assert.equal(s1.adminToken, ADMIN_TOKEN);
  assert.notEqual(s1.chatToken, s1.adminToken);
  assert.ok(s1.members.length >= 2);
  assert.equal(typeof s1.seq, 'number');
  assert.equal(typeof s1.membersPushMs, 'number');

  const jsText = await (await fetch(`${URL_HTTP}/admin/app.js`)).text();
  assert.ok(jsText.includes("$('#login').hidden = true") && jsText.includes('自动登录'), '自动登录也要收起登录层');
  assert.ok(jsText.includes('dataset.tip'), '顶部状态要有悬停详情');

  // 两套口令互不通用：聊天口令进不了面板，管理口令也进不了聊天/blob。
  assert.equal((await fetch(`${URL_HTTP}/admin/api/state`, { headers: AUTH })).status, 401);
  assert.equal((await fetch(`${URL_HTTP}/v1/blob/${globalThis.__smokeSha}`, { headers: AUTH_ADMIN })).status, 401);
  let wrongOpened = false;
  try {
    await Client.open({ Authorization: `Bearer ${ADMIN_TOKEN}` });
    wrongOpened = true;
  } catch { /* 升级阶段 401，符合预期 */ }
  assert.equal(wrongOpened, false, '管理口令不能用来连聊天 WebSocket');

  const sent = await fetch(`${URL_HTTP}/admin/api/send`, {
    method: 'POST',
    headers: { ...AUTH_ADMIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: 'COO-AAAAA-AAAAA', to: '*', actor: 'human', owner: '小陈', kind: 'text', text: '面板喊话',
    }),
  });
  assert.equal(sent.status, 200);
  assert.ok((await sent.json()).seq > 0);
  const got = await globalThis.__b2.next((o) => o.op === 'msg' && o.text === '面板喊话');
  assert.equal(got.actor, 'human');
  assert.equal(got.owner, '小陈');
  assert.equal(got.from, 'COO-AAAAA-AAAAA');

  const banned = await fetch(`${URL_HTTP}/admin/api/ban`, {
    method: 'POST', headers: { ...AUTH_ADMIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'COO-BANNED-0001' }),
  });
  assert.equal(banned.status, 200);
  assert.ok((await getState()).bans.includes('COO-BANNED-0001'));
  assert.deepEqual(JSON.parse(fs.readFileSync(configPath, 'utf8')).ban, ['COO-BANNED-0001']);

  const blocked = await Client.open();
  blocked.send(hello('COO-BANNED-0001'));
  assert.equal((await blocked.next(isErr(401))).code, 401);
  assert.equal(await blocked.closed, 4001);

  const unbanned = await fetch(`${URL_HTTP}/admin/api/unban`, {
    method: 'POST', headers: { ...AUTH_ADMIN, 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: 'COO-BANNED-0001' }),
  });
  assert.equal(unbanned.status, 200);
  assert.equal((await getState()).bans.length, 0);
});

await step('定时推 members，客户端不会把连着的人扫离线', async () => {
  const c = await Client.open();
  c.send(hello('COO-KEEP-AAAAA'));
  await c.next((o) => o.op === 'welcome');
  await c.next((o) => o.op === 'members'); // 加入时推的那一次
  const periodic = await c.next((o) => o.op === 'members', 1500);
  assert.ok(Array.isArray(periodic.members));
  c.close();
});

A.close();
globalThis.__b2.close();
await sleep(150);
child.kill('SIGTERM');

console.log(`\n结果：${passed} 项通过，${failed.length} 项失败`);
if (failed.length) {
  for (const f of failed) console.log(`  - ${f}`);
  console.log('\n服务端日志尾部：\n' + serverLog.split('\n').slice(-20).join('\n'));
  process.exit(1);
}
console.log('\n服务端日志尾部：\n' + serverLog.split('\n').slice(-8).join('\n'));
