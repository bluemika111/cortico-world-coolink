/* Coolink Hub 管理面板：无框架，轮询 /admin/api/state。 */
const $ = (sel) => document.querySelector(sel);
function savedToken() {
  try { return sessionStorage.getItem('coolink-admin-token') || ''; } catch { return ''; }
}
function rememberToken(value) {
  try { sessionStorage.setItem('coolink-admin-token', value); } catch { /* 预览沙箱可能禁用 */ }
}
let token = savedToken();
let poll = null;
let reveal = false;
let state = null;

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function shortTime(iso) {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString('zh-CN', { hour12: false });
}

function uptime(sec) {
  if (sec < 60) return `${sec}s`;
  if (sec < 3600) return `${Math.floor(sec / 60)}m ${sec % 60}s`;
  return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
}

async function api(path, opts = {}) {
  const init = { method: opts.method || 'GET', headers: { Authorization: `Bearer ${token}` } };
  if (opts.body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(opts.body);
  }
  const res = await fetch(path, init);
  let data = {};
  try { data = await res.json(); } catch { /* 空响应 */ }
  if (res.status === 401) {
    showLogin('口令不对，请重新输入');
    throw new Error('口令不对');
  }
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function showLogin(message = '') {
  if (poll) { clearInterval(poll); poll = null; }
  $('#login').hidden = false;
  $('#app').hidden = true;
  $('#login-error').textContent = message;
  if (message) token = '';
}

async function load(silent = false) {
  try {
    state = await api('/admin/api/state');
    render(state);
  } catch (err) {
    if (!silent) $('#send-result').textContent = err.message;
  }
}

function maskToken(value) {
  const str = String(value || '');
  return reveal ? str : `${str.slice(0, 2)}***${str.slice(-2)}`;
}

function renderToken(s) {
  $('#admin-token-value').textContent = maskToken(s.adminToken);
  $('#chat-token-value').textContent = maskToken(s.chatToken);
  $('#token-toggle').textContent = reveal ? '隐藏' : '显示';
  $('#panel-note').textContent = s.adminLan
    ? '面板已允许局域网访问：务必上 TLS，否则口令与聊天内容明文传输。'
    : '面板仅本机（127.0.0.1）可访问。';
}

function renderMembers(s) {
  const head = '<div class="row head"><span>ID</span><span>名字 / 主人</span><span>立绘</span><span>状态</span></div>';
  const rows = s.members.map((m) => {
    const status = [
      '<span class="badge on">在线</span>',
      m.lagging ? '<span class="badge lag">lagging</span>' : '',
    ].join(' ');
    return `<div class="row">
      <span class="mono" title="${esc(m.id)}">${esc(m.id)}</span>
      <span title="${esc(m.name)}">${esc(m.name || '–')} / ${esc(m.owner || '–')}</span>
      <span class="mono">${esc(m.figure?.id || '–')}/${esc(m.figure?.scheme || '–')}</span>
      <span>${status}</span>
    </div>`;
  }).join('');
  $('#members').innerHTML = head + (rows || '<div class="empty">还没有成员连进来</div>');
}

function renderSelects(s) {
  const prevFrom = $('#f-from').value;
  const prevTo = $('#f-to').value;
  $('#f-from').innerHTML = s.members.map((m) =>
    `<option value="${esc(m.id)}">${esc(m.name || m.id)} (${esc(m.id)})</option>`).join('');
  $('#f-to').innerHTML = '<option value="*">* 广播</option>' + s.members.map((m) =>
    `<option value="${esc(m.id)}">${esc(m.name || m.id)} (${esc(m.id)})</option>`).join('');
  if (prevFrom && s.members.some((m) => m.id === prevFrom)) $('#f-from').value = prevFrom;
  if (prevTo) $('#f-to').value = prevTo;
}

function renderBans(s) {
  const rows = s.bans.map((id) =>
    `<div class="item"><span class="mono">${esc(id)}</span><button class="ghost small danger" data-unban="${esc(id)}">解封</button></div>`).join('');
  $('#bans').innerHTML = rows || '<div class="empty">没有封禁</div>';
}

function renderMessages(s) {
  const head = '<div class="row head"><span>seq</span><span>from → to</span><span>类型</span><span>内容</span></div>';
  const rows = s.messages.map((m) => {
    const badge = `<span class="badge ${m.actor === 'human' ? 'human' : ''}">${esc(m.actor)}</span> ${esc(m.kind)}`;
    const body = m.kind === 'image'
      ? `[图片] ${esc(m.image?.sha256?.slice(0, 12) || 'inline')}… ${esc(m.text || '')}`
      : esc(m.text || '');
    return `<div class="row" title="${esc(m.at)}">
      <span class="mono">${esc(m.seq)}</span>
      <span class="mono" title="${esc(m.from)} → ${esc(m.to)}">${esc(m.from)} → ${esc(m.to)}</span>
      <span>${badge}</span>
      <span title="${esc(m.text || '')}">${body}</span>
    </div>`;
  }).join('');
  $('#messages').innerHTML = head + (rows || '<div class="empty">还没有消息</div>');
}

function renderEvents(s) {
  $('#events').innerHTML = s.events.map((e) =>
    `<div class="item"><span class="mono">${shortTime(e.at)}</span><span>${esc(e.text)}</span></div>`).join('')
    || '<div class="empty">暂无事件</div>';
}

function render(s) {
  $('#st-seq').textContent = s.seq;
  $('#st-online').textContent = s.online;
  $('#st-conn').textContent = s.connections;
  $('#st-pending').textContent = s.pending;
  $('#st-up').textContent = uptime(s.uptimeSec);

  const lagging = s.members.filter((m) => m.lagging).length;
  const tip = (id, text) => {
    const box = $(id).parentElement;
    box.dataset.tip = text; // 自定义悬停卡片
    box.title = text;       // 原生兜底
  };
  tip('#st-seq', `房内消息序号：${s.seq}\n服务端给每条转发消息递增编号，断线重连靠它补发。`);
  tip('#st-online', `已报到成员：${s.online} 人（含你自己）\n其中 ${lagging} 人有未确认的消息（lagging）。\n以服务端成员表为准，每 ${Math.round((s.membersPushMs || 10000) / 1000)} 秒刷新一次。`);
  tip('#st-conn', `WebSocket 连接：${s.connections} 条\n还没发 hello 的连接也计入；已报到 ${s.online} 人。`);
  tip('#st-pending', `待确认消息：${s.pending} 条\n收件方没回 ack 的会重发，${s.limits?.msgPerMin ?? '?'} 条/分钟的发送上限不含 ack/ping。`);
  tip('#st-up', `已运行 ${uptime(s.uptimeSec)}\n启动于 ${new Date(s.startedAt).toLocaleString('zh-CN')}`);

  renderToken(s);
  renderMembers(s);
  renderSelects(s);
  renderBans(s);
  renderMessages(s);
  renderEvents(s);
}

/* ---------------- 事件绑定 ---------------- */

$('#login-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = $('#token-input').value.trim();
  if (!input) return;
  $('#login-error').textContent = '';
  try {
    token = input;
    // 这里直接校验并渲染，不用 load()：load() 会把错误吞掉，登录失败就毫无反馈。
    state = await api('/admin/api/state');
    render(state);
    rememberToken(token);
    $('#login').hidden = true;
    $('#app').hidden = false;
    poll = setInterval(() => load(true), 2000);
  } catch (err) {
    $('#login-error').textContent = err.message;
  }
});

$('#refresh').addEventListener('click', () => load());

$('#token-toggle').addEventListener('click', () => {
  reveal = !reveal;
  if (state) renderToken(state);
});

async function copyToken(value, label) {
  if (!value) return;
  try {
    await navigator.clipboard.writeText(value);
    $('#send-result').textContent = `${label}口令已复制`;
  } catch {
    $('#send-result').textContent = '浏览器不允许复制，请点“显示”后手动选中';
  }
}

$('#token-copy').addEventListener('click', () => copyToken(state?.adminToken, '管理'));
$('#chat-copy').addEventListener('click', () => copyToken(state?.chatToken, '聊天'));

$('#f-kind').addEventListener('change', (e) => {
  const image = e.target.value === 'image';
  $('#f-text-label').hidden = false;
  $('#f-sha-label').hidden = !image;
  $('#f-mime-label').hidden = !image;
  $('#f-bytes-label').hidden = !image;
});

$('#send-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const kind = $('#f-kind').value;
  const body = {
    from: $('#f-from').value,
    to: $('#f-to').value,
    actor: $('#f-actor').value,
    owner: $('#f-owner').value.trim(),
    kind,
    text: $('#f-text').value,
  };
  if (kind === 'image') {
    body.image = {
      sha256: $('#f-sha').value.trim(),
      mime: $('#f-mime').value,
      bytes: Number($('#f-bytes').value),
    };
  }
  $('#send-result').textContent = '发送中…';
  try {
    const result = await api('/admin/api/send', { method: 'POST', body });
    $('#send-result').textContent = `已投递 seq=${result.seq}，${result.recipients} 人收到`;
    await load(true);
  } catch (err) {
    $('#send-result').textContent = `失败：${err.message}`;
  }
});

$('#ban-btn').addEventListener('click', async () => {
  const id = $('#ban-id').value.trim();
  if (!id) return;
  try {
    await api('/admin/api/ban', { method: 'POST', body: { id } });
    $('#ban-id').value = '';
    await load(true);
  } catch (err) {
    $('#send-result').textContent = `封禁失败：${err.message}`;
  }
});

$('#bans').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-unban]');
  if (!btn) return;
  try {
    await api('/admin/api/unban', { method: 'POST', body: { id: btn.dataset.unban } });
    await load(true);
  } catch (err) {
    $('#send-result').textContent = `解封失败：${err.message}`;
  }
});

/* start-panel.cmd 会用 ?token=... 带一次口令进来，随后立刻从地址栏抹掉。 */
const oneShot = new URLSearchParams(location.search).get('token');
if (oneShot) {
  token = oneShot;
  rememberToken(token);
  history.replaceState(null, '', location.pathname);
}
if (token) {
  // 自动登录（?token= 或 sessionStorage）也必须把登录层收起来。
  $('#login').hidden = true;
  $('#app').hidden = false;
  load().catch(() => {});
}
