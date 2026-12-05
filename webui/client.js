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
const INPUT = 'width:100%;box-sizing:border-box;padding:6px 9px;border-radius:8px;border:1px solid rgba(128,128,128,.35);background:transparent;color:inherit;font:12px/1.5 ' + MONO + ';';
const LABEL = 'display:block;font:12px/1.5 ' + SANS + ';' + MUTED + 'margin-bottom:4px;';

let timer = null;

function el(tag, css, text) {
  const node = document.createElement(tag);
  if (css) node.style.cssText = css;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** 一行「标签 + 输入框 + 说明」，连接页到处都是这个。 */
function field(label, node, hint) {
  const wrap = el('div', 'margin-bottom:10px;');
  wrap.append(el('label', LABEL, label), node);
  if (hint) wrap.append(el('div', 'font:11px/1.5 ' + SANS + ';' + MUTED + 'margin-top:4px;', hint));
  return wrap;
}

function checkbox(label, on) {
  const wrap = el('label', 'display:flex;align-items:center;gap:7px;font:12px/1.6 ' + SANS + ';cursor:pointer;margin-bottom:6px;');
  const box = document.createElement('input');
  box.type = 'checkbox';
  box.checked = Boolean(on);
  wrap.append(box, document.createTextNode(label));
  return { node: wrap, input: box };
}

function textInput(value, placeholder, type) {
  const node = document.createElement('input');
  node.type = type || 'text';
  node.style.cssText = INPUT;
  node.value = value === undefined || value === null ? '' : String(value);
  if (placeholder) node.placeholder = placeholder;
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

      // 立绘的两项现场设置。这里写的是配置（跟 config.json 走）；
      // 在她身上按右键也能调，那份只记在本机，两边以最近一次改动为准。
      const sp = state.self.sprite || { clickThrough: false, opacity: 1 };
      const saveSprite = async (values) => {
        try {
          await ctx.setConfig(GROUP, values);
          await draw();
        } catch (err) {
          alert(`没保存上：${err && err.message ? err.message : err}`);
        }
      };
      const spRow = el('div', 'display:flex;flex-wrap:wrap;gap:14px;align-items:center;margin-top:10px;font:12px/1.5 ' + SANS);
      const passLabel = el('label', 'display:flex;align-items:center;gap:6px;cursor:pointer;');
      const pass = el('input');
      pass.type = 'checkbox';
      pass.checked = sp.clickThrough === true;
      pass.style.accentColor = '#2f7f74';
      pass.addEventListener('change', () => void saveSprite({ 'worlds.coolink.overlayClickThrough': pass.checked }));
      passLabel.append(pass, el('span', '', '鼠标穿透'));

      const fadeLabel = el('label', 'display:flex;align-items:center;gap:8px;flex:1;min-width:190px;');
      const fade = el('input');
      fade.type = 'range';
      fade.min = '0.2';
      fade.max = '1';
      fade.step = '0.05';
      fade.value = String(sp.opacity ?? 1);
      fade.style.flex = '1';
      fade.style.accentColor = '#2f7f74';
      const pct = el('span', 'font:12px/1.5 ' + MONO + ';' + MUTED, `${Math.round((sp.opacity ?? 1) * 100)}%`);
      fade.addEventListener('input', () => {
        pct.textContent = `${Math.round(Number(fade.value) * 100)}%`;
      });
      fade.addEventListener('change', () => void saveSprite({ 'worlds.coolink.overlayOpacity': Number(fade.value) }));
      fadeLabel.append(el('span', '', '不透明度'), fade, pct);
      spRow.append(passLabel, fadeLabel);
      self.append(spRow);
      self.append(
        el('div', 'margin-top:5px;font:11.5px/1.5 ' + SANS + ';' + MUTED, '这两项也能在她身上按右键调，移开 5 秒自动收起。'),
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

const GROUP = 'world:coolink';
const K = (key) => `worlds.coolink.${key}`;

function modeText(mode) {
  return mode === 'service' ? '服务模式（连一个服务端）' : '广播模式（局域网直连）';
}

/**
 * 「连接」页：把「怎么连上」这件事单独摆出来。
 *
 * 散在设置页里的时候，改个服务端地址要在几十项里翻；连不上时又不知道该先看哪。
 * 这里只放连接相关的那几项，改完直接写配置（宿主按 schema 校验），
 * 要重启才生效的项会当场说明——端口是在监听那一刻定死的，模式决定起哪套服务。
 */
const connect = {
  async mount(ctx) {
    const root = ctx.root;
    root.innerHTML = '';
    root.style.font = '13px/1.6 ' + SANS;

    let state = null;
    let mode = 'broadcast';
    let hubUrlInput = null;
    let hubTokenInput = null;
    let secretInput = null;
    let portInput = null;
    let discoveryInput = null;
    let announceBox = null;
    let ownerInput = null;
    let wakeBox = null;
    let reportBox = null;
    let statusLine = null;
    let countsLine = null;

    const head = el('div', 'display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:10px;');
    const title = el('div', '', '连接');
    title.style.cssText = 'font:600 14px/1.4 ' + SANS + ';';
    const headActions = el('div', 'display:flex;gap:8px;');
    const checkBtn = el('button', BTN, '自检');
    headActions.append(checkBtn);
    head.append(title, headActions);
    root.append(head);

    const body = el('div', '');
    root.append(body);

    const msg = el('div', 'font:12px/1.6 ' + SANS + ';min-height:18px;margin:4px 0 8px;');
    root.append(msg);

    const probeBox = el('div', '');
    root.append(probeBox);

    const say = (text, bad) => {
      msg.textContent = text || '';
      msg.style.color = bad ? '#b23b3b' : 'inherit';
      msg.style.opacity = text ? '1' : '0';
    };

    const save = async (values, after) => {
      try {
        await ctx.setConfig(GROUP, values);
        say('已保存。');
        if (after) after();
        await new Promise((r) => setTimeout(r, 400));
        await draw();
      } catch (err) {
        say(`没存上：${err && err.message ? err.message : err}`, true);
      }
    };

    const setMode = async (next) => {
      if (next === mode) return;
      mode = next;
      await save({ [K('mode')]: next }, () => {
        say(`已保存为${modeText(next)}。重启扩展后才会真的换过去。`);
      });
    };

    const draw = async () => {
      if (!root.isConnected) return;
      try {
        state = await ctx.invoke('state');
      } catch (err) {
        body.replaceChildren(el('div', 'color:#b23b3b;font:12px/1.6 ' + SANS, `读不到连接状态：${err && err.message ? err.message : err}`));
        return;
      }
      if (!state) return;
      mode = state.mode;
      render();
    };

    const render = () => {
      body.replaceChildren();

      // 配置与运行时不一致：改完没重启
      if (state.runningMode && state.runningMode !== state.mode) {
        const warn = el('div', 'border:1px solid #b8862b;border-radius:10px;padding:10px 12px;margin-bottom:12px;font:12px/1.6 ' + SANS + ';background:rgba(184,134,43,.10);');
        warn.textContent = `配置已经是${modeText(state.mode)}，但现在是按${modeText(state.runningMode)}跑着的——重启扩展才会真正切过去。`;
        body.append(warn);
      }

      // 一、模式
      const modeCard = el('div', CARD);
      modeCard.append(el('div', 'font:600 13px/1.5 ' + SANS + ';margin-bottom:8px;', '怎么连'));
      const modeRow = el('div', 'display:flex;gap:8px;margin-bottom:8px;');
      for (const value of ['broadcast', 'service']) {
        const btn = el('button', value === mode ? BTN_MAIN : BTN, value === 'service' ? '服务：连服务端' : '广播：局域网直连');
        btn.addEventListener('click', () => void setMode(value));
        modeRow.append(btn);
      }
      modeCard.append(modeRow);
      modeCard.append(el(
        'div',
        'font:12px/1.6 ' + SANS + ';' + MUTED,
        mode === 'service'
          ? '都连同一个服务端，由它转发；人从成员表来，不需要广播。'
          : '同一局域网里互相发现、直连；每个人一台机器，谁都不当中转。',
      ));
      body.append(modeCard);

      // 二、这一模式要填的东西
      const formCard = el('div', CARD);
      if (mode === 'service') {
        formCard.append(el('div', 'font:600 13px/1.5 ' + SANS + ';margin-bottom:8px;', '服务端'));
        hubUrlInput = textInput(state.hub.url, 'ws://192.168.1.42:45880/v1/socket');
        formCard.append(field('地址', hubUrlInput, '服务端那台机器上跑 node hub.mjs 后，日志里会给这一行。'));
        hubTokenInput = textInput('', state.hub.tokenSet ? '已设置 · 留空不改' : '和服务端 config.json 里的 token 一致', 'password');
        formCard.append(field('口令', hubTokenInput, '口令不对会 401；改了要重启扩展。'));

        const hubRow = el('div', 'display:flex;align-items:center;gap:10px;margin-top:4px;flex-wrap:wrap;');
        statusLine = el('span', 'font:12px/1.6 ' + SANS + ';' + MUTED, state.hub.line || '—');
        const reconnect = el('button', BTN, '重连');
        reconnect.addEventListener('click', async () => {
          try {
            const r = await ctx.invoke('hub', [{ action: 'reconnect' }]);
            say(r && r.ok === false ? r.error || '重连失败' : '已断开重连。', r && r.ok === false);
          } catch (err) {
            say(`重连失败：${err && err.message ? err.message : err}`, true);
          }
        });
        hubRow.append(statusLine, reconnect);
        formCard.append(hubRow);
        // 端口也在这里给，省得回到设置页翻
        portInput = textInput(state.self.configuredPort, '45872', 'number');
        formCard.append(field('聊天端口', portInput, '被占用时会自动往后找；改这项要重启扩展。'));
      } else {
        formCard.append(el('div', 'font:600 13px/1.5 ' + SANS + ';margin-bottom:8px;', '局域网'));
        secretInput = textInput('', state.lan.secretSet ? '已设置 · 留空不改' : '留空表示局域网里谁都收', 'password');
        formCard.append(field('共享口令', secretInput, '两边填一样的才说得上话。它只挡住不知道口令的人，挡不住知道口令却想冒充的人。'));
        discoveryInput = textInput(state.self.configuredDiscoveryPort, '45871', 'number');
        portInput = textInput(state.self.configuredPort, '45872', 'number');
        const ports = el('div', 'display:flex;gap:10px;');
        const dWrap = field('发现端口', discoveryInput, '两边必须一致。');
        dWrap.style.flex = '1';
        const pWrap = field('聊天端口', portInput, '被占用会自动往后找。');
        pWrap.style.flex = '1';
        ports.append(dWrap, pWrap);
        formCard.append(ports);
        announceBox = checkbox('广播自己的存在（关掉就只能等别人找上来）', state.lan.announce);
        formCard.append(announceBox.node);
        formCard.append(el('div', 'font:11px/1.5 ' + SANS + ';' + MUTED, '端口和发现端口改了要重启扩展；口令和广播开关立刻生效。'));
      }
      body.append(formCard);

      // 三、她这边怎么说话
      const talkCard = el('div', CARD);
      talkCard.append(el('div', 'font:600 13px/1.5 ' + SANS + ';margin-bottom:8px;', '她怎么说话'));
      ownerInput = textInput(state.self.owner, '留空用这台电脑的登录名');
      talkCard.append(field('主人称呼', ownerInput, '消息里「某某的主人说」用的就是这个。'));
      wakeBox = checkbox('收到消息就叫醒她', state.lan.wakeOnMessage);
      reportBox = checkbox('上报主人消息（你在聊天页替她发的话也让她知道）', state.lan.reportOwnerMessage);
      talkCard.append(wakeBox.node, reportBox.node);
      body.append(talkCard);

      // 四、本机情况
      const selfCard = el('div', CARD);
      selfCard.append(el('div', 'font:600 13px/1.5 ' + SANS + ';margin-bottom:8px;', '本机'));
      const addrs = (state.self.addresses || []).map((a) => a.address).filter(Boolean);
      selfCard.append(row('地址', addrs.length ? addrs.join(' / ') : '没有局域网地址（网线拔了？）'));
      selfCard.append(row('聊天端口', state.self.listen ? `${state.self.port}（在听）` : `${state.self.port || '—'}（没起来）`));
      countsLine = el(
        'div',
        'font:12px/1.6 ' + SANS + ';' + MUTED + 'margin-top:4px;',
        `在线 ${state.counts.online}（广播 ${state.counts.lan} · 服务端 ${state.counts.hub}）`,
      );
      selfCard.append(countsLine);
      selfCard.append(row('我的 ID', state.self.id));
      body.append(selfCard);

      // 存
      const actions = el('div', 'display:flex;gap:8px;align-items:center;');
      const saveBtn = el('button', BTN_MAIN, '保存');
      saveBtn.addEventListener('click', () => void saveDraft());
      actions.append(saveBtn);
      actions.append(el('span', 'font:11px/1.5 ' + SANS + ';' + MUTED, '只写这一页上的几项，其它设置不动。'));
      body.append(actions);
    };

    const saveDraft = async () => {
      const values = { [K('mode')]: mode };
      const dirty = [];

      if (mode === 'service') {
        const url = hubUrlInput ? hubUrlInput.value.trim() : '';
        if (url) {
          if (!/^wss?:\/\//i.test(url)) {
            say('服务端地址要以 ws:// 或 wss:// 开头，形如 ws://192.168.1.42:45880/v1/socket', true);
            return;
          }
          values[K('hubUrl')] = url;
          dirty.push('地址');
        }
        const token = hubTokenInput ? hubTokenInput.value.trim() : '';
        if (token) {
          values[K('hubToken')] = token;
          dirty.push('口令');
        }
      } else {
        const secret = secretInput ? secretInput.value.trim() : '';
        if (secret) {
          values[K('sharedSecret')] = secret;
          dirty.push('共享口令');
        }
        if (announceBox) values[K('announce')] = announceBox.input.checked;
      }

      if (portInput) {
        const port = Number(portInput.value);
        if (!Number.isInteger(port) || port < 1024 || port > 65535) {
          say('端口要是 1024–65535 之间的整数。', true);
          return;
        }
        if (port !== state.self.configuredPort) {
          values[K('port')] = port;
          dirty.push('聊天端口');
        }
      }
      if (mode === 'broadcast' && discoveryInput) {
        const dport = Number(discoveryInput.value);
        if (!Number.isInteger(dport) || dport < 1024 || dport > 65535) {
          say('发现端口要是 1024–65535 之间的整数。', true);
          return;
        }
        if (dport !== state.self.configuredDiscoveryPort) {
          values[K('discoveryPort')] = dport;
          dirty.push('发现端口');
        }
      }

      const owner = ownerInput ? ownerInput.value.trim() : '';
      if (owner !== state.self.owner) {
        values[K('ownerName')] = owner;
        dirty.push('主人称呼');
      }
      if (wakeBox) values[K('wakeOnMessage')] = wakeBox.input.checked;
      if (reportBox) values[K('reportOwnerMessage')] = reportBox.input.checked;

      const restart = dirty.filter((k) => ['地址', '口令', '聊天端口', '发现端口'].includes(k));
      await save(values, () => {
        if (restart.length) {
          say(`已保存（${dirty.join('、')}）。${restart.join('、')}要重启扩展才生效。`);
        } else if (dirty.length) {
          say(`已保存（${dirty.join('、')}）。`);
        } else {
          say('已保存。');
        }
      });
    };

    checkBtn.addEventListener('click', async () => {
      checkBtn.disabled = true;
      say('正在自检…');
      try {
        const result = await ctx.invoke('probe');
        probeBox.replaceChildren();
        const card = el('div', CARD);
        card.append(el('div', 'font:600 13px/1.5 ' + SANS + ';margin-bottom:8px;', '自检结果'));
        for (const c of (result && result.checks) || []) {
          const line = el('div', 'display:flex;gap:8px;align-items:flex-start;padding:4px 0;font:12px/1.6 ' + SANS + ';');
          line.append(el('span', 'flex:0 0 14px;color:' + (c.ok ? '#3f9e5f' : '#b23b3b') + ';', c.ok ? '✓' : '×'));
          const box = el('div', 'flex:1;');
          box.append(el('div', '', c.name));
          box.append(el('div', 'font:11px/1.5 ' + SANS + ';' + MUTED, c.detail || ''));
          line.append(box);
          card.append(line);
        }
        if (result && result.at) card.append(el('div', 'font:11px/1.5 ' + SANS + ';' + MUTED + 'margin-top:6px;', `查于 ${result.at}`));
        probeBox.append(card);
        say('');
      } catch (err) {
        say(`自检没跑完：${err && err.message ? err.message : err}`, true);
      } finally {
        checkBtn.disabled = false;
      }
    });

    // ctx.interval 跟着面板生命周期走：面板卸了它自己停，不用手动 clear。
    ctx.interval(() => {
      void (async () => {
        if (!root.isConnected || !statusLine) return;
        try {
          const s = await ctx.invoke('state');
          statusLine.textContent = s.hub && s.hub.line ? s.hub.line : '—';
          if (countsLine) countsLine.textContent = `在线 ${s.counts.online}（广播 ${s.counts.lan} · 服务端 ${s.counts.hub}）`;
          if (s.mode === 'service' && statusLine.style.color === '') {
            statusLine.style.color = s.hub.status === 'online' ? '#3f9e5f' : '#b23b3b';
          }
        } catch {
          /* 定时刷新失败不吵人 */
        }
      })();
    }, 4000);

    await draw();
  },
};

export default { panels: { status, connect } };
