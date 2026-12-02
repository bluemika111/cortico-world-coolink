/**
 * Screenshot + console dump for a page, driven over the DevTools protocol.
 *
 * `--dump-dom` and `--screenshot` hand the picture back as soon as the load event fires, which is
 * before this plugin's pages have finished their fetches and the figure frames have said `ready`.
 * This drives a headless Edge/Chrome for real: wait, ask the page what it ended up with, then shoot.
 * Development only.
 *
 *   node tools/cdp-shot.mjs --url=http://127.0.0.1:45899/live.html?bare=1 --out=.probe/live.png
 *        [--wait=6000] [--size=1280x720] [--eval="document.querySelectorAll('.coo').length"]
 */
import { spawn } from 'node:child_process';
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const URL_ = arg('url', 'http://127.0.0.1:45899/live.html');
const OUT = resolve(arg('out', '.probe/cdp.png'));
const WAIT = Number(arg('wait', '6000'));
const SIZE = arg('size', '1280x720');
const EVALS = process.argv.filter((a) => a.startsWith('--eval=')).map((a) => a.slice(7));
/** 拖一下再拍：`--drag=x1,y1,x2,y2`，可以给多次；松手后等 `--after-drag` 毫秒再截图。 */
const DRAGS = process.argv
  .filter((a) => a.startsWith('--drag='))
  .map((a) => a.slice(7).split(',').map(Number))
  .filter((p) => p.length === 4 && p.every((n) => Number.isFinite(n)));
const AFTER_DRAG = Number(arg('after-drag', '450'));
/** `--block-close=1`：把 `window.close` 换成摆设，好观察「这一页决定自毁之后」的样子。 */
const BLOCK_CLOSE = arg('block-close', '') === '1';
const PORT = 9222 + Math.floor(Math.random() * 300);
const EDGE = arg(
  'edge',
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function json(path, init) {
  for (let i = 0; i < 60; i += 1) {
    try {
      const res = await fetch(`http://127.0.0.1:${PORT}${path}`, init);
      if (res.ok) return await res.json();
    } catch {
      /* not up yet */
    }
    await sleep(250);
  }
  throw new Error(`devtools not answering on ${PORT}${path}`);
}

const child = spawn(
  EDGE,
  [
    '--headless=new',
    `--remote-debugging-port=${PORT}`,
    `--user-data-dir=${resolve('.cache/cdp-profile')}`,
    `--window-size=${SIZE.replace('x', ',')}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--enable-unsafe-swiftshader',
    '--hide-scrollbars',
    // 起在空白页上：真正那一页由 CDP 导航进去，`--block-close` 之类的注入才落得到它身上。
    'about:blank',
  ],
  { stdio: 'ignore' },
);

let ws = null;
const finish = async (code) => {
  try {
    ws?.close();
  } catch {
    /* already gone */
  }
  child.kill();
  process.exit(code);
};

try {
  const targets = await json('/json/list');
  const page = targets.find((t) => t.type === 'page') ?? targets[0];
  if (!page?.webSocketDebuggerUrl) throw new Error('no page target');

  ws = new WebSocket(page.webSocketDebuggerUrl);
  const pending = new Map();
  const logs = [];
  let seq = 0;

  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(String(ev.data));
    if (msg.id && pending.has(msg.id)) {
      const { ok, bad } = pending.get(msg.id);
      pending.delete(msg.id);
      msg.error ? bad(new Error(JSON.stringify(msg.error))) : ok(msg.result);
      return;
    }
    if (msg.method === 'Runtime.consoleAPICalled') {
      const text = (msg.params.args ?? []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      logs.push(`[${msg.params.type}] ${text}`);
    } else if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params.exceptionDetails;
      logs.push(`[exception] ${d.text} ${d.exception?.description ?? ''}`.trim());
    } else if (msg.method === 'Log.entryAdded') {
      const e = msg.params.entry;
      logs.push(`[log:${e.level}] ${e.text} ${e.url ?? ''}`.trim());
    }
  });

  const send = (method, params = {}) =>
    new Promise((ok, bad) => {
      seq += 1;
      pending.set(seq, { ok, bad });
      ws.send(JSON.stringify({ id: seq, method, params }));
    });

  await new Promise((ok, bad) => {
    ws.addEventListener('open', ok, { once: true });
    ws.addEventListener('error', bad, { once: true });
  });

  await send('Runtime.enable');
  await send('Log.enable');
  await send('Page.enable');
  if (BLOCK_CLOSE) {
    // 先把初始那一页换掉，注入才会落在真正的页面上：启动参数里带的那一页在 CDP 连上之前就加载完了。
    await send('Page.navigate', { url: 'about:blank' });
    await sleep(120);
    await send('Page.addScriptToEvaluateOnNewDocument', {
      source: "window.close = () => { document.documentElement.dataset.closeBlocked = ''; };",
    });
  }
  await send('Page.navigate', { url: URL_ });
  await sleep(WAIT);

  for (const [x1, y1, x2, y2] of DRAGS) {
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: x1, y: y1, buttons: 0 });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: x1, y: y1, button: 'left', buttons: 1, clickCount: 1 });
    // 分几步走，页面才有 speed 可算（一步到位等于瞬移，撒手时速度是 0）
    const steps = 8;
    for (let i = 1; i <= steps; i += 1) {
      const x = x1 + ((x2 - x1) * i) / steps;
      const y = y1 + ((y2 - y1) * i) / steps;
      await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
      await sleep(16);
    }
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: x2, y: y2, button: 'left', buttons: 0, clickCount: 1 });
    await sleep(AFTER_DRAG);
  }

  for (const expr of EVALS) {
    const res = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
    console.log(`eval ${expr}\n  => ${JSON.stringify(res.result?.value)}`);
  }

  const shot = await send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
  await mkdir(dirname(OUT), { recursive: true });
  await writeFile(OUT, Buffer.from(shot.data, 'base64'));
  console.log(`screenshot ${OUT} (${shot.data.length} b64 chars)`);

  if (logs.length) console.log(`--- console ---\n${logs.join('\n')}`);
  else console.log('--- console --- (silent)');
  await finish(0);
} catch (err) {
  console.error('FAILED', err.message);
  try {
    child.kill();
  } catch {
    /* ignore */
  }
  process.exit(1);
}
