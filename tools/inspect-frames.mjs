/**
 * Reads the sprite wall's own mind: every console line the page and its sandboxed figure frames
 * produce, plus `window.__live.state()` — which frame got to `loaded`, which to `ready`, which failed
 * and why. Runs in the app's pet-host window so it sees the real thing.
 *
 * Development only.
 *
 *   node tools/inspect-frames.mjs [--url=…] [--wait=20000] [--shot=.probe/x.png]
 */
import { spawn } from 'node:child_process';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const arg = (name, fallback) => {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : fallback;
};

const URL_ = arg('url', 'http://127.0.0.1:45899/live.html?bare=1');
const WAIT = Number(arg('wait', '20000'));
const PORT = Number(arg('port', '9235'));
const SHOT = arg('shot', '');
const EXE = arg('exe', 'C:\\Users\\ASUS\\AppData\\Local\\Programs\\Coopanion\\Coopanion.exe');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const t = () => new Date().toISOString().slice(11, 23);
const log = (...a) => console.log(t(), ...a);

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;
delete env.NODE_OPTIONS;

const host = spawn(
  EXE,
  ['--pet-host', `--pet-url=${URL_}`, `--parent-pid=${process.pid}`, `--remote-debugging-port=${PORT}`],
  { stdio: ['ignore', 'pipe', 'pipe'], env },
);

let target = null;
for (let i = 0; i < 40 && !target; i++) {
  await sleep(400);
  try {
    const list = await (await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(1500) })).json();
    target = list.find((x) => x.type === 'page' && x.url.startsWith('http'));
  } catch {
    /* not up */
  }
}
if (!target) {
  log('no target');
  host.kill();
  process.exit(1);
}
log('target', target.url);

const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((ok, no) => {
  ws.onopen = ok;
  ws.onerror = (e) => no(new Error(String(e?.message ?? e)));
});

let id = 0;
const pending = new Map();
const lines = [];
let mainCtx = null;

ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id) {
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    msg.error ? p.no(new Error(JSON.stringify(msg.error))) : p.ok(msg.result);
    return;
  }
  if (msg.method === 'Runtime.consoleAPICalled') {
    const text = msg.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ');
    lines.push(`${msg.params.type.padEnd(7)} ${text}`);
  } else if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    lines.push(`EXCEPT  ${d.text} ${d.exception?.description ?? ''}`.slice(0, 400));
  } else if (msg.method === 'Log.entryAdded') {
    const e = msg.params.entry;
    lines.push(`net ${e.level} ${e.text} ${e.url ?? ''}`.slice(0, 400));
  } else if (msg.method === 'Runtime.executionContextCreated') {
    const c = msg.params.context;
    if (c.origin?.startsWith('http://127.0.0.1:45899') && !c.name) mainCtx = c.id;
  }
};

const send = (method, params = {}) =>
  new Promise((ok, no) => {
    const n = ++id;
    pending.set(n, { ok, no });
    ws.send(JSON.stringify({ id: n, method, params }));
  });
const guard = (p) => p.catch((e) => ({ error: String(e.message ?? e) }));

await guard(send('Runtime.enable'));
await guard(send('Log.enable'));
await guard(send('Page.enable'));

const evaluate = async (expression) => {
  const r = await guard(send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }));
  if (r.error) return r.error;
  return r.result?.value ?? r.exceptionDetails?.text ?? null;
};

await sleep(WAIT);
log('state', await evaluate(`JSON.stringify(window.__live?.state?.() ?? { no: 'window.__live' })`));
log('dom', await evaluate(`JSON.stringify({ iframes: document.querySelectorAll('.coo iframe').length, cls: [...document.querySelectorAll('.coo')].map(c => c.className) })`));

if (SHOT) {
  await guard(send('Emulation.setDefaultBackgroundColorOverride', { color: { r: 0, g: 0, b: 0, a: 0 } }));
  const shot = await guard(send('Page.captureScreenshot', { format: 'png' }));
  if (shot.data) {
    const out = resolve(SHOT);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, Buffer.from(shot.data, 'base64'));
    log('shot', out);
  }
}

log('console', lines.length ? '\n  ' + lines.slice(-45).join('\n  ') : '(none)');

ws.close();
host.kill();
await sleep(300);
process.exit(0);
