// @ts-nocheck
/**
 * 「连接」页的 DOM 冒烟测试：一个够用的假 document，把面板挂起来看看。
 *
 * 这一页全是表单，错了就是「点了保存没反应」或者「端口被写成字符串」——
 * 靠人眼点太慢，这里只准备它用到的那几个 API。
 *
 * 关掉类型检查：这里故意用假 DOM（不是 HTMLElement），而 webui/client.js
 * 是没有声明文件的纯 JS；给这套假壳写全套类型只会把测试写得比被测代码还长。
 */
import { describe, expect, it } from 'vitest';

class FakeNode {
  constructor(tag) {
    this.tagName = String(tag).toUpperCase();
    this.style = { cssText: '' };
    this.children = [];
    this.listeners = {};
    this.isConnected = true;
    this.disabled = false;
    this._text = '';
    this.value = '';
    this.checked = false;
  }

  get textContent() {
    if (this._text) return this._text;
    return this.children.map((c) => (c && c.textContent) || '').join('');
  }

  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }

  append(...nodes) {
    for (const node of nodes) this.children.push(typeof node === 'string' ? { textContent: node } : node);
  }

  appendChild(node) {
    this.append(node);
    return node;
  }

  replaceChildren(...nodes) {
    this.children = [];
    this._text = '';
    this.append(...nodes);
  }

  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }

  click() {
    for (const fn of this.listeners.click || []) fn({});
  }
}

function walk(node, out = []) {
  out.push(node);
  for (const child of node.children || []) if (child && child.children) walk(child, out);
  return out;
}

const byTag = (root, tag) => walk(root).filter((n) => n.tagName === tag);
const textOf = (root) => walk(root).map((n) => n.textContent).join(' ');

/** 面板读的那份状态：够它渲染完整。 */
function stateOf(over = {}) {
  return {
    mode: 'broadcast',
    runningMode: 'broadcast',
    self: {
      id: 'COO-AAAAA-AAAAA',
      name: '小蓝鱼',
      owner: '阿岚',
      address: '192.168.1.114',
      addresses: [{ address: '192.168.1.114', iface: 'en0' }],
      port: 45872,
      configuredPort: 45872,
      discoveryPort: 45871,
      configuredDiscoveryPort: 45871,
      listen: true,
    },
    hub: { status: 'off', detail: '', line: '', url: '', tokenSet: false },
    lan: { secretSet: false, announce: true, wakeOnMessage: true, reportOwnerMessage: true },
    counts: { online: 1, lan: 1, hub: 0 },
    needsRestart: ['mode', 'hubUrl', 'hubToken', 'port', 'discoveryPort'],
    ...over,
  };
}

async function mountPanel(state) {
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
  };
  const mod = await import('../webui/client.js');
  const saved = [];
  const probes = [];
  const ctx = {
    root: new FakeNode('div'),
    invoke: async (method) => {
      if (method === 'state') return state;
      if (method === 'probe') {
        probes.push(method);
        return { checks: [{ name: '聊天端口在听', ok: true, detail: '0.0.0.0:45872' }], at: '20:00' };
      }
      return { ok: true };
    },
    setConfig: async (group, values) => {
      saved.push({ group, values });
      return group;
    },
    interval: () => ({ dispose() {} }),
  };
  await mod.default.panels.connect.mount(ctx);
  return { ctx, saved, probes };
}

const tick = () => new Promise((r) => setTimeout(r, 10));

describe('连接页', () => {
  it('广播模式下给的是局域网那几项，不是服务端那几项', async () => {
    const { ctx } = await mountPanel(stateOf());
    const text = textOf(ctx.root);
    expect(text).toContain('怎么连');
    expect(text).toContain('广播：局域网直连');
    expect(text).toContain('发现端口');
    expect(text).toContain('共享口令');
    expect(text).toContain('保存');
    // 服务端那一套不该出现
    expect(text).not.toContain('服务端地址');
  });

  it('服务模式下换成地址和口令，已设过的口令不回显', async () => {
    const { ctx } = await mountPanel(stateOf({
      mode: 'service',
      runningMode: 'service',
      hub: { status: 'online', detail: '', line: '已连上 ws://hub:45880', url: 'ws://hub:45880/v1/socket', tokenSet: true },
    }));
    const text = textOf(ctx.root);
    expect(text).toContain('服务端');
    expect(text).toContain('已连上');

    const passwords = byTag(ctx.root, 'INPUT').filter((n) => n.type === 'password');
    expect(passwords.length).toBeGreaterThan(0);
    // 口令框是空的，只是占位写着「已设置」
    expect(passwords[0].value).toBe('');
    expect(passwords[0].placeholder).toContain('已设置');
  });

  it('保存只写这一页的项，端口按数字写', async () => {
    const state = stateOf();
    const { ctx, saved } = await mountPanel(state);
    const inputs = byTag(ctx.root, 'INPUT');
    // 端口：聊天 45872、发现 45871
    const port = inputs.find((n) => n.type === 'number' && n.value === '45872');
    expect(port).toBeTruthy();
    port.value = '45900';

    const saveBtn = byTag(ctx.root, 'BUTTON').find((n) => n.textContent === '保存');
    expect(saveBtn).toBeTruthy();
    saveBtn.click();
    await tick();
    await tick();

    expect(saved).toHaveLength(1);
    expect(saved[0].group).toBe('world:coolink');
    expect(saved[0].values['worlds.coolink.port']).toBe(45900);
    expect(saved[0].values['worlds.coolink.mode']).toBe('broadcast');
    // 没填口令就别提交，否则会把已有的清成空串
    expect('worlds.coolink.sharedSecret' in saved[0].values).toBe(false);
    expect('worlds.coolink.hubUrl' in saved[0].values).toBe(false);
  });

  it('端口填得离谱时不写配置，当场说清楚', async () => {
    const { ctx, saved } = await mountPanel(stateOf());
    const port = byTag(ctx.root, 'INPUT').find((n) => n.type === 'number' && n.value === '45872');
    port.value = '80';
    byTag(ctx.root, 'BUTTON').find((n) => n.textContent === '保存').click();
    await tick();
    expect(saved).toHaveLength(0);
    expect(textOf(ctx.root)).toContain('1024');
  });

  it('自检把每一条结果都画出来', async () => {
    const { ctx, probes } = await mountPanel(stateOf());
    byTag(ctx.root, 'BUTTON').find((n) => n.textContent === '自检').click();
    await tick();
    await tick();
    expect(probes).toHaveLength(1);
    expect(textOf(ctx.root)).toContain('自检结果');
    expect(textOf(ctx.root)).toContain('聊天端口在听');
  });

  it('配置改了没重启，页面上直接说出来', async () => {
    const { ctx } = await mountPanel(stateOf({ mode: 'service', runningMode: 'broadcast' }));
    expect(textOf(ctx.root)).toContain('重启扩展');
  });
});
