/**
 * 互联面板：自己的身份、局域网里的 coo、备注、桌面立绘。
 * 纯 JS、样式内联——宿主用 Shadow DOM 时 <style> 注入不一定生效。
 *
 * 数据走 ctx.invoke('state')，宿主补面板 id；落到 world.ts 的 panelInvoke('status', 'state', [])。
 * 带参数时 args 必须是数组，这里只用无参调用。
 */

const SANS = 'system-ui, -apple-system, "Microsoft YaHei", sans-serif';
const MONO = 'ui-monospace, SFMono-Regular, Consolas, monospace';

const COLORS = ['#E8A0A8', '#9BC7E4', '#A9D6B0', '#E7C27D', '#C3A6E0', '#8FD0CB', '#E79B7A', '#AFC3E8', '#D9B0C8', '#B7D18A'];

const CARD = 'border:1px solid rgba(128,128,128,.25);border-radius:12px;padding:14px;margin-bottom:12px;';
const MUTED = 'opacity:.62;';
const BTN = 'padding:5px 12px;border-radius:8px;border:1px solid rgba(128,128,128,.4);background:transparent;color:inherit;font:12px/1.4 ' + SANS + ';cursor:pointer;';
const BTN_MAIN = 'padding:5px 12px;border-radius:8px;border:1px solid #2f7f74;background:#2f7f74;color:#fff;font:12px/1.4 ' + SANS + ';cursor:pointer;';

let timer = null;

function el(tag, css, text) {
  const node = document.createElement(tag);
  if (css) node.style.cssText = css;
  if (text !== undefined) node.textContent = text;
  return node;
}

function colorOf(id) {
  let sum = 0;
  for (const ch of id) sum = (sum + ch.charCodeAt(0)) % 100000;
  return COLORS[sum % COLORS.length];
}

function row(label, value) {
  const wrap = el('div', 'display:flex;gap:12px;padding:5px 0;');
  wrap.append(
    el('span', 'flex:0 0 76px;' + MUTED + 'font:12px/1.6 ' + SANS, label),
    el('span', 'flex:1;font:12px/1.6 ' + SANS + ';word-break:break-all;', value === '' || value == null ? '—' : String(value)),
  );
  return wrap;
}

function avatar(id, online, label) {
  const box = el('div', 'position:relative;flex:0 0 38px;width:38px;height:38px;border-radius:50%;background:' + colorOf(id) + ';display:flex;align-items:center;justify-content:center;font:600 14px/1 ' + SANS + ';color:#1b1b22;');
  box.textContent = String(label || id).trim().slice(0, 1).toUpperCase() || '?';
  const dot = el('span', 'position:absolute;right:-1px;bottom:-1px;width:10px;height:10px;border-radius:50%;border:2px solid rgba(0,0,0,.35);background:' + (online ? '#4CC26E' : '#8A8F98') + ';');
  box.append(dot);
  return box;
}

const status = {
  async mount(ctx) {
    const root = ctx.root;
    root.innerHTML = '';
    root.style.font = '13px/1.6 ' + SANS;

    const head = el('div', 'display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;');
    const title = el('div', '', '互联');
    title.style.cssText = 'font:600 14px/1.4 ' + SANS + ';';
    const actions = el('div', 'display:flex;gap:8px;');
    const refreshBtn = el('button', BTN, '刷新');
    const chatBtn = el('button', BTN_MAIN, '打开聊天页');
    actions.append(refreshBtn, chatBtn);
    head.append(title, actions);
    root.append(head);

    const body = el('div', '');
    root.append(body);

    const draw = async () => {
      if (!root.isConnected) {
        if (timer) clearInterval(timer);
        return;
      }
      let state;
      try {
        state = await ctx.invoke('state');
      } catch (err) {
        body.replaceChildren(el('div', 'color:#b23b3b;font:12px/1.6 ' + SANS, `读不到状态：${err && err.message ? err.message : err}`));
        return;
      }
      if (!state) return;
      drawState(state);
    };

    const drawState = (state) => {
      body.replaceChildren();

      // 自己
      const self = el('div', CARD);
      const idLine = el('div', 'display:flex;align-items:center;gap:8px;margin-bottom:6px;');
      idLine.append(avatar(state.self.id, true, state.self.name));
      const nameBox = el('div', '');
      nameBox.append(el('div', 'font:600 13px/1.5 ' + SANS, state.self.name));
      nameBox.append(el('div', 'font:12px/1.5 ' + MONO + ';' + MUTED, state.self.id));
      idLine.append(nameBox);
      self.append(idLine);
      self.append(row('模式', state.self.mode === 'service' ? '服务模式（连服务端）' : '广播模式（局域网直连）'));
      if (state.self.mode === 'service') {
        self.append(row('服务端', state.hub && state.hub.line ? state.hub.line : '—'));
      } else {
        self.append(row('局域网', state.self.address ? `${state.self.address}:${state.self.port}` : `端口 ${state.self.port}（没有局域网地址）`));
        self.append(row('发现端口', state.self.discoveryPort));
      }
      self.append(row('主人', state.self.owner));
      const ident = state.self.identity || {};
      self.append(row('身份', !ident.locked
        ? '正在落盘'
        : ident.drift && ident.drift.length
          ? `已锁定（${ident.bornText || '—'} 立档）· 硬件变了 ${ident.drift.join('/')}，ID 没动`
          : `已锁定（${ident.bornText || '—'} 立档）`));
      self.append(row('硬件', state.self.fingerprint));
      const selfTools = el('div', 'display:flex;gap:8px;margin-top:8px;');
      const copyBtn = el('button', BTN, '复制 ID');
      copyBtn.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(state.self.id);
          copyBtn.textContent = '已复制';
          setTimeout(() => { copyBtn.textContent = '复制 ID'; }, 1400);
        } catch {
          copyBtn.textContent = '复制失败';
        }
      });
      const overlayBtn = el('button', BTN, state.self.overlay ? '收起桌面立绘' : '放到桌面');
      overlayBtn.addEventListener('click', async () => {
        try {
          const result = await ctx.invoke('overlay', [{ on: !state.self.overlay }]);
          if (!result.ok) alert(result.reason || '立绘窗起不来');
          await draw();
        } catch (err) {
          alert(`立绘窗：${err && err.message ? err.message : err}`);
        }
      });
      selfTools.append(copyBtn, overlayBtn);
      if (state.self.mode === 'service') {
        const hubBtn = el('button', BTN, '重连服务端');
        hubBtn.addEventListener('click', async () => {
          try {
            const result = await ctx.invoke('hub', [{ action: 'reconnect' }]);
            if (!result.ok) alert(result.error || '重连失败');
            await draw();
          } catch (err) {
            alert(`重连失败：${err && err.message ? err.message : err}`);
          }
        });
        selfTools.append(hubBtn);
      }
      self.append(selfTools);

      // 立绘墙摆在哪：窗口是铺满工作区又不能拖的，只能靠这三项挪。
      const place = state.self.overlayPlace || {};
      const where = place.align === 'left' ? '贴左' : place.align === 'right' ? '贴右' : '居中';
      self.append(
        el(
          'div',
          'margin-top:8px;font:11.5px/1.6 ' + SANS + ';' + MUTED,
          `立绘墙：${where} · 离底 ${place.bottom ?? 0}px · 大小 ${place.scale ?? ''}。` +
            '位置在「设置 → 互联」里调（立绘墙贴哪边 / 离底边 / 立绘大小），改完几秒内自动重开，不用手动关。',
        ),
      );
      body.append(self);

      // 名单
      const list = el('div', CARD);
      const listHead = el('div', 'display:flex;align-items:baseline;justify-content:space-between;margin-bottom:8px;');
      listHead.append(
        el('div', 'font:600 13px/1.5 ' + SANS, state.self.mode === 'service' ? '同一个服务端里的 coo' : '局域网里的 coo'),
        el('div', 'font:12px/1.5 ' + SANS + ';' + MUTED, `${state.online} 在线 / 共 ${state.peers.length}`),
      );
      list.append(listHead);

      if (state.hint) {
        list.append(el('div', 'font:12px/1.6 ' + SANS + ';' + MUTED + 'padding:8px 0;', state.hint));
      }

      if (!state.peers.length) {
        // hint 已经说过原因了，这里留空。
      }

      for (const peer of state.peers) {
        const item = el('div', 'display:flex;gap:10px;align-items:flex-start;padding:10px 0;border-top:1px solid rgba(128,128,128,.18);');
        item.append(avatar(peer.id, peer.online, peer.display));

        const main = el('div', 'flex:1;min-width:0;');
        const nameLine = el('div', 'display:flex;align-items:center;gap:8px;');
        nameLine.append(el('div', 'font:600 13px/1.5 ' + SANS, peer.display));
        if (peer.note && peer.note !== peer.name) nameLine.append(el('div', 'font:11px/1.4 ' + SANS + ';' + MUTED, `自称 ${peer.name}`));
        const delBtn = el('button', 'margin-left:auto;flex:0 0 auto;padding:2px 7px;border-radius:6px;border:1px solid rgba(128,128,128,.3);background:transparent;color:inherit;font:11px/1.4 ' + SANS + ';' + MUTED + 'cursor:pointer;', '删除记录');
        delBtn.title = peer.online
          ? '她现在在线，删掉也会在下一轮广播里重新认回来'
          : '忘掉这个 ID：备注、最后一句、来往条数都删掉，聊天记录留着';
        delBtn.addEventListener('click', async () => {
          const hint = peer.online
            ? `「${peer.display}」现在还在线，删掉之后下一轮广播会重新认回来。要彻底清掉，先让她离线。\n\n还是要删？`
            : `忘掉「${peer.display}」（${peer.id}）？备注和最后一句都会删掉，聊天记录留着。`;
          if (!window.confirm(hint)) return;
          try {
            const result = await ctx.invoke('forget', [{ id: peer.id }]);
            if (!result.ok) alert(result.error || '没删掉');
            await draw();
          } catch (err) {
            alert(`没删掉：${err && err.message ? err.message : err}`);
          }
        });
        nameLine.append(delBtn);
        main.append(nameLine);
        main.append(el('div', 'font:11px/1.5 ' + MONO + ';' + MUTED, `${peer.id} · ${peer.online ? '在线' : peer.lastSeenText}${peer.via === 'hub' ? ' · 服务端' : ''}`));
        if (peer.owner) main.append(el('div', 'font:11px/1.5 ' + SANS + ';' + MUTED, `主人 ${peer.owner}`));
        if (peer.lastText) main.append(el('div', 'font:12px/1.6 ' + SANS + ';' + MUTED + 'overflow:hidden;text-overflow:ellipsis;white-space:nowrap;', peer.lastText));

        const note = el('input', 'margin-top:6px;width:100%;box-sizing:border-box;padding:4px 8px;border-radius:7px;border:1px solid rgba(128,128,128,.3);background:transparent;color:inherit;font:12px/1.5 ' + SANS + ';');
        note.placeholder = '上备注…';
        note.value = peer.note || '';
        note.maxLength = 200;
        note.addEventListener('keydown', (e) => { if (e.key === 'Enter') note.blur(); });
        note.addEventListener('change', async () => {
          try {
            const result = await ctx.invoke('note', [{ id: peer.id, note: note.value }]);
            if (!result.ok) alert(result.error || '备注没存上');
            await draw();
          } catch (err) {
            alert(`备注没存上：${err && err.message ? err.message : err}`);
          }
        });
        main.append(note);
        item.append(main);
        list.append(item);
      }
      body.append(list);
    };

    refreshBtn.addEventListener('click', () => void draw());
    chatBtn.addEventListener('click', () => {
      void (async () => {
        try {
          const state = await ctx.invoke('state');
          window.open(`http://127.0.0.1:${state.self.port}/`, '_blank', 'noopener');
        } catch {
          alert('还没有拿到端口，等扩展启动完再试。');
        }
      })();
    });

    if (timer) clearInterval(timer);
    timer = setInterval(() => void draw(), 3000);
    await draw();
  },
};

export default { panels: { status } };
