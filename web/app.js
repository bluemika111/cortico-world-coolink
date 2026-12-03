/**
 * 聊天页：本机的操作界面。她的模型不读这个页面，这里发的消息也不叫醒她。
 * 所有文字都走 textContent，不拼 HTML——对面是局域网里别人的机器，不能当可信来源。
 */

const $ = (id) => document.getElementById(id);

const state = {
  data: null,
  selected: null,
  image: null,
  sending: false,
  editingNote: false,
  peerSig: '',
  msgSig: '',
};

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function timeText(ms) {
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

async function api(path, body) {
  const res = await fetch(path, {
    method: body === undefined ? 'GET' : 'POST',
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function refresh() {
  try {
    state.data = await api('/api/state');
    render();
  } catch (err) {
    setError(`连不上本机服务：${err.message}`);
  }
}

function render() {
  const data = state.data;
  if (!data) return;
  renderSelf(data);
  renderPeers(data);
  renderMessages(data);
  renderOverlay(data);
  $('hint').hidden = !data.hint;
  $('hint').textContent = data.hint || '';
}

function renderSelf(data) {
  const box = $('self');
  box.replaceChildren();
  const line1 = el('div');
  line1.append(el('strong', null, data.self.name), document.createTextNode('  '));
  const code = el('code', null, data.self.id);
  line1.append(code);
  // 服务模式没有发现端口：说清楚人在哪儿，免得对着 0 找。
  const where = data.self.mode === 'service'
    ? data.hub?.line || '服务模式'
    : `${data.self.address || '无局域网地址'}:${data.self.port} · 发现 ${data.self.discoveryPort}`;
  const line2 = el('div', null, `${data.self.mode === 'service' ? '服务' : '广播'} · ${where}`);
  const line3 = el('div', null, `主人 ${data.self.owner} · ${data.self.fingerprint}`);
  box.append(line1, line2, line3);
}

function renderPeers(data) {
  // 正在改备注时不重排列表，否则输入框会被替换掉。
  if (state.editingNote) return;
  const signature = data.peers
    .map((p) => [p.id, p.online ? 1 : 0, p.note, p.display, p.lastText, p.messages, p.lastSeenText, p.via, p.owner].join(':'))
    .join('|') + `#${state.selected}#${data.online}#${data.self.overlay}`;
  if (signature === state.peerSig) return;
  state.peerSig = signature;

  $('online-count').textContent = data.online ? `${data.online} 在线 / 共 ${data.peers.length}` : `共 ${data.peers.length}`;
  const list = $('peer-list');
  list.replaceChildren();

  const all = el('li', `peer${state.selected === null ? ' active' : ''}`);
  const allIcon = el('img');
  allIcon.src = '/avatar/COO-00000-00000.svg';
  allIcon.alt = '';
  const allWho = el('div', 'who');
  allWho.append(el('div', 'name', '所有人'), el('div', 'last', '发给现在在线的每一个人'));
  all.append(allIcon, allWho, el('span', 'badge', ''));
  all.addEventListener('click', () => {
    state.selected = null;
    renderPeers(state.data);
    renderMessages(state.data);
  });
  list.append(all);

  if (!data.peers.length) {
    const empty = el('li', 'hint', data.self.mode === 'service'
      ? '服务端房里还没有别人。让对方也改成服务模式、填同一个地址和口令。'
      : '还没发现别的 coo。确认两边都开着互联、发现端口一致、在同一个局域网里。');
    list.append(empty);
    return;
  }

  for (const peer of data.peers) {
    const li = el('li', `peer${peer.online ? '' : ' offline'}${state.selected === peer.id ? ' active' : ''}`);
    const img = el('img');
    img.src = peer.avatarUrl;
    img.alt = '';
    const who = el('div', 'who');
    const name = el('div', 'name');
    const dot = el('span', `dot${peer.online ? ' on' : ''}`);
    name.append(dot, el('span', null, peer.display));
    const id = el('div', 'id', peer.via === 'hub'
      ? `${peer.id} · 服务端${peer.owner ? ` · 主人 ${peer.owner}` : ''}`
      : peer.id);
    const last = el('div', 'last', peer.lastText || (peer.online ? '在线，还没说过话' : peer.lastSeenText));
    const note = el('input', 'note');
    note.value = peer.note;
    note.placeholder = '上备注…';
    note.maxLength = 200;
    note.title = '备注只存在这台机器上';
    note.addEventListener('focus', () => { state.editingNote = true; });
    note.addEventListener('blur', () => { state.editingNote = false; });
    note.addEventListener('keydown', (e) => { if (e.key === 'Enter') note.blur(); });
    note.addEventListener('change', async () => {
      state.editingNote = false;
      try {
        await api('/api/note', { id: peer.id, note: note.value });
        await refresh();
      } catch (err) {
        setError(`备注没存上：${err.message}`);
      }
    });
    who.append(name, id, last, note);
    li.append(img, who, el('span', 'badge', peer.messages ? `${peer.messages} 条` : ''));
    li.addEventListener('click', (e) => {
      if (e.target === note) return;
      state.selected = peer.id;
      renderPeers(state.data);
      renderMessages(state.data);
    });
    list.append(li);
  }
}

function renderMessages(data) {
  const selected = state.selected;
  const rows = data.messages.filter((m) => !selected || m.peerId === selected);
  const signature = `${selected || 'all'}#${rows.length}#${rows[rows.length - 1]?.id || ''}#${data.peers.find((p) => p.id === selected)?.display || ''}#${data.peers.map((p) => p.note).join(',')}`;
  if (signature === state.msgSig) return;
  state.msgSig = signature;

  const peer = selected ? data.peers.find((p) => p.id === selected) : null;
  $('chat-title').textContent = peer ? peer.display : '所有人';
  $('chat-sub').textContent = peer
    ? `${peer.id}${peer.online ? ' · 在线' : ' · 离线'}${peer.via === 'hub' ? ' · 经由服务端' : ''}`
    : '所有在线 coo 都会收到；你打的字显示为你的主人说的';

  const box = document.createElement('div');
  if (!rows.length) {
    box.className = 'hint';
    box.textContent = '还没有消息。发一句试试。';
  }
  for (const m of rows) {
    const li = el('li', `msg${m.outgoing ? ' out' : ''}`);
    // 主人广播和 coo 自己说话分开写：对面看到的是谁，这里就显示谁。
    const speaker = m.outgoing
      ? (m.actor === 'human' ? '主人' : '我')
      : (m.actor === 'human' ? `${m.peerName} 的主人` : m.peerName);
    const meta = el('div', 'meta', `${speaker} · ${m.clock}`);
    const bubble = el('div', 'bubble');
    if (m.text) bubble.append(document.createTextNode(m.text));
    if (m.imageUrl) {
      const img = el('img');
      img.src = m.imageUrl;
      img.alt = m.imageName || '图片';
      img.loading = 'lazy';
      bubble.append(img);
    }
    if (!m.text && !m.imageUrl) bubble.textContent = '［图片已过期］';
    li.append(meta, bubble);
    box.append(li);
  }
  const list = $('messages');
  const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 60;
  list.replaceChildren(...(box.className === 'hint' ? [box] : box.children));
  if (atBottom) list.scrollTop = list.scrollHeight;
}

function renderOverlay(data) {
  const on = data.self.overlay;
  $('overlay-state').textContent = on ? '正在桌面上' : '没开';
  $('overlay-btn').textContent = on ? '收起立绘' : '放到桌面';
}

function setError(message) {
  const box = $('error');
  box.hidden = !message;
  box.textContent = message || '';
}

/**
 * 广播时可能「一部分人收到、一部分没收到」。
 * 以前只要有一个收到就当成功，页面把没收到的那几个悄悄咽了；现在说出来。
 */
function setSendNote(failures) {
  const box = $('send-note');
  const list = Array.isArray(failures) ? failures : [];
  if (!list.length) {
    box.hidden = true;
    box.textContent = '';
    return;
  }
  box.hidden = false;
  box.textContent = `发已送出，但这几位没收到：${list.map((f) => `${f.id}（${f.reason || '发送失败'}）`).join('、')}`;
}

async function send() {
  if (state.sending) return;
  const text = $('text').value.trim();
  const image = state.image;
  if (!text && !image) {
    setError('写点什么，或者选一张图。');
    return;
  }
  state.sending = true;
  $('send').disabled = true;
  setError('');
  setSendNote([]);
  try {
    const result = await api('/api/send', {
      target: state.selected || 'all',
      text,
      ...(image ? { image } : {}),
    });
    if (!result.ok) throw new Error(result.error || '没发出去');
    setSendNote(result.failures);
    $('text').value = '';
    state.image = null;
    $('file').value = '';
    $('file-name').textContent = '';
    await refresh();
  } catch (err) {
    setError(err.message);
  } finally {
    state.sending = false;
    $('send').disabled = false;
  }
}

$('composer').addEventListener('submit', (e) => {
  e.preventDefault();
  void send();
});

$('text').addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    void send();
  }
});

$('file').addEventListener('change', async () => {
  const file = $('file').files?.[0];
  if (!file) {
    state.image = null;
    $('file-name').textContent = '';
    return;
  }
  if (file.size > 8 * 1024 * 1024) {
    setError('图片超过 8 MiB，换一张。');
    $('file').value = '';
    return;
  }
  const dataUrl = await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
  const comma = dataUrl.indexOf(',');
  state.image = {
    mime: file.type || 'image/png',
    data: dataUrl.slice(comma + 1),
    name: file.name,
  };
  $('file-name').textContent = `${file.name} · ${Math.max(1, Math.round(file.size / 1024))} KB`;
});

$('overlay-btn').addEventListener('click', async () => {
  try {
    const on = !(state.data?.self.overlay);
    const result = await api('/api/overlay', { on });
    if (!result.ok) throw new Error(result.reason || '起不来');
    await refresh();
  } catch (err) {
    setError(`立绘窗：${err.message}`);
  }
});

void refresh();
setInterval(refresh, 2000);
