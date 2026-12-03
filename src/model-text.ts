/**
 * 写给模型看的正文。只陈述事实：谁、说了什么、发了什么图、在不在线。
 * 要不要回、回什么，是她自己的事，这里不劝也不拦。
 */
import { displayName, type PeerRecord } from './peers.ts';
import type { IncomingMessage } from './protocol.ts';

/** 20:31 */
export function clockText(ms: number, timezone: string): string {
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

/** 8 月 30 日 20:31 —— 离线的人要知道是哪天说的话。 */
export function dayText(ms: number, timezone: string): string {
  if (!ms) return '还没说过话';
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(new Date(ms));
}

export function peerLine(peer: PeerRecord, timezone: string): string {
  const state = peer.online ? '在线' : `离线（最后出现 ${dayText(peer.lastSeen, timezone)}）`;
  const parts = [`${displayName(peer)}（${peer.id}）`, state];
  if (peer.note && peer.note !== peer.name) parts.push(`自称 ${peer.name}`);
  // 服务模式下没有直连地址：人是从服务端成员表里看到的，说清楚免得她去连 host:0。
  if (peer.online && peer.via === 'hub') parts.push(`经由服务端 ${peer.address}`);
  else if (peer.online && peer.address) parts.push(`${peer.address}:${peer.port}`);
  if (peer.owner) parts.push(`主人 ${peer.owner}`);
  if (peer.lastText) parts.push(`最后一句 ${clockText(peer.lastAt, timezone)}「${peer.lastText}」`);
  return parts.join(' · ');
}

/** 环境提示词里的名单。一个人都没有时也要说清楚，不能留空让模型猜。 */
export function peerList(peers: readonly PeerRecord[], timezone: string): string {
  if (!peers.length) return '现在局域网里还没有别的 coo。';
  return peers.map((p) => `- ${peerLine(p, timezone)}`).join('\n');
}

export function renderIncoming(msg: IncomingMessage, note: string, timezone: string): string {
  const who = note || msg.name;
  // 主人说的要能被一眼认出来：这是另一个人，不是那个 coo 自己开口。
  const head = msg.actor === 'human'
    ? `【${who}（${msg.from}）的主人${msg.owner ? ` ${msg.owner}` : ''}】`
    : `【${who}（${msg.from}）】`;
  const when = clockText(Date.parse(msg.sentAt) || Date.now(), timezone);
  const lines: string[] = [];
  if (msg.text) lines.push(`${head} ${when} 说：${msg.text}`);
  if (msg.image) {
    const size = `${Math.max(1, Math.round(msg.image.bytes.byteLength / 1024))} KB`;
    lines.push(`${head} ${when} 发来一张图片「${msg.image.name}」（${size}，已附在消息里）。`);
  }
  return lines.join('\n');
}

/**
 * 主人在聊天页上以她的名义发出去的话，递给她补上下文。
 *
 * 这件事必须说清楚两件事：**已经发出去了**，以及**不要再发一遍**。
 * 她是被"补一句通知"叫醒的，不写清楚就会当成一条待办，回一句一模一样的出去。
 */
export function renderOwnerSent(input: {
  owner: string;
  peers: readonly PeerRecord[];
  text: string;
  image: boolean;
  broadcast: boolean;
  timezone: string;
  at: number;
}): string {
  const who = input.owner || '主人';
  const names = input.peers.map((p) => `${displayName(p)}（${p.id}）`).join('、');
  const when = clockText(input.at, input.timezone);
  const head = input.broadcast ? `${when} 广播给 ${names}` : `${when} 发给 ${names}`;
  const lines: string[] = [`【主人替你发了话】${head}，用的是你的名义。`];
  if (input.text) lines.push(`正文：${input.text}`);
  if (input.image) lines.push('还带了一张图片。');
  lines.push(`这条只是补上下文——${who}已经在聊天页上按下发送了，对方回话时你该知道前因。不用再发一遍，也不用把它当成指令去执行。`);
  return lines.join('\n');
}

export function renderJoined(peer: PeerRecord, renamedFrom: string | null): string {
  const rename = renamedFrom ? `，之前叫「${renamedFrom}」` : '';
  const where = peer.via === 'hub'
    ? `，在服务端 ${peer.address} 的房里`
    : peer.address ? `，地址 ${peer.address}:${peer.port}` : '';
  return `${peer.via === 'hub' ? '服务端' : '局域网'}里多了一个 coo：${displayName(peer)}（${peer.id}${rename}${where}）。`;
}

export function renderLeft(peer: PeerRecord, timezone: string, note?: string): string {
  const base = `${displayName(peer)}（${peer.id}）离线了，最后一次出现是 ${dayText(peer.lastSeen, timezone)}。`;
  return note ? `${base}${note}` : base;
}

export function renderWhoami(input: {
  id: string;
  name: string;
  address: string;
  port: number;
  discoveryPort: number;
  online: number;
  notes: number;
}): string {
  return [
    `我是 ${input.name}，ID ${input.id}。`,
    input.address
      ? `聊天地址 http://${input.address}:${input.port}/（发现端口 ${input.discoveryPort}）。`
      : `聊天端口 ${input.port}（现在没有局域网地址，可能没连网）。`,
    input.online ? `现在有 ${input.online} 个 coo 在线。` : '现在没有别的 coo 在线。',
    input.notes ? `已经给 ${input.notes} 个 ID 上过备注。` : '还没给谁上过备注。',
  ].join('\n');
}

export function renderSendReceipt(input: {
  targets: readonly PeerRecord[];
  text: string;
  image: boolean;
  failures: readonly { id: string; reason: string }[];
}): string {
  const lines: string[] = [];
  if (input.targets.length) {
    const names = input.targets.map((p) => `${displayName(p)}（${p.id}）`).join('、');
    const what = input.image && input.text ? '文字和图片' : input.image ? '一张图片' : '一句话';
    lines.push(`已把${what}发给 ${names}。`);
    if (input.text) lines.push(`文字：${input.text}`);
  }
  for (const f of input.failures) lines.push(`没发出去 ${f.id}：${f.reason}`);
  if (!input.targets.length && !input.failures.length) lines.push('没有可发的对象。');
  return lines.join('\n');
}

export function renderHistory(
  rows: readonly { at: number; from: string; to: string; text: string; image: boolean; outgoing: boolean; actor?: 'coo' | 'human' }[],
  timezone: string,
): string {
  if (!rows.length) return '还没有聊天记录。';
  return rows
    .map((r) => {
      const when = clockText(r.at, timezone);
      const who = r.outgoing
        ? `${r.actor === 'human' ? '主人' : '我'} → ${r.to}`
        : `${r.from}${r.actor === 'human' ? ' 的主人' : ''} → 我`;
      const body = [r.text, r.image ? '［图片］' : ''].filter(Boolean).join(' ');
      return `${when} ${who}：${body}`;
    })
    .join('\n');
}
