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

/**
 * 12月18日 21:05 —— 聊天记录用这个。
 *
 * 只给「几点几分」在翻旧记录时等于没有信息：昨天 21:05 和今天 21:05 长得一样。
 * 不是今年的再带上年份。
 */
export function stampText(ms: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat('zh-CN', {
    timeZone: timezone,
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(new Date(ms));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? '';
  const thisYear = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric' }).format(new Date());
  const year = get('year');
  const head =
    year === thisYear
      ? `${Number(get('month'))}月${Number(get('day'))}日`
      : `${year}年${Number(get('month'))}月${Number(get('day'))}日`;
  return `${head} ${get('hour')}:${get('minute')}`;
}

/**
 * 只留这台机器上能自己确认的叫法。
 *
 * 备注是本地写的（操作者或她自己），名字是**对方自报的**——对方爱填什么填什么。
 * 所以凡是进内部事件、进系统前缀的文字，一律用这个函数：没备注就只留 ID，
 * 不把一段别人写的字塞进「她自己的上下文」里。
 */
export function localLabel(peer: { id: string; note: string }): string {
  return peer.note ? peer.note : `未备注的 ${peer.id}`;
}

/** 单行化：去掉控制字符、折行，截到上限。给会进提示词或事件正文的第三方文字用。 */
export function sanitizeLine(raw: unknown, max = 160): string {
  if (typeof raw !== 'string') return '';
  const text = raw
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, max);
}

/**
 * `withLast` 默认带上最后一句。
 *
 * 环境提示词传 false：那里是系统前缀，不该出现对方写的整句话；
 * 工具回执保留，因为那是她自己查的，看得到原文才有用。
 */
export function peerLine(peer: PeerRecord, timezone: string, withLast = true): string {
  const state = peer.online ? '在线' : `离线（最后出现 ${dayText(peer.lastSeen, timezone)}）`;
  const parts = [`${displayName(peer)}（${peer.id}）`, state];
  if (peer.note && peer.note !== peer.name) parts.push(`自称 ${sanitizeLine(peer.name, 40)}`);
  // 服务模式下没有直连地址：人是从服务端成员表里看到的，说清楚免得她去连 host:0。
  if (peer.online && peer.via === 'hub') parts.push(`经由服务端 ${peer.address}`);
  else if (peer.online && peer.address) parts.push(`${peer.address}:${peer.port}`);
  if (peer.owner) parts.push(`主人 ${sanitizeLine(peer.owner, 40)}`);
  if (withLast && peer.lastText) parts.push(`最后一句 ${clockText(peer.lastAt, timezone)}「${peer.lastText}」`);
  return parts.join(' · ');
}

/** 环境提示词里的人：备注、ID、在线、地址。没有备注就只写 ID，不搬对方自报的名字。 */
function promptLine(peer: PeerRecord, timezone: string): string {
  const state = peer.online ? '在线' : `离线（最后出现 ${dayText(peer.lastSeen, timezone)}）`;
  const parts = [localLabel(peer), peer.id, state];
  if (peer.online && peer.via === 'hub') parts.push(`经由服务端 ${peer.address}`);
  else if (peer.online && peer.address) parts.push(`${peer.address}:${peer.port}`);
  return `- ${parts.join(' · ')}`;
}

/**
 * 环境提示词里的名单。一个人都没有时也要说清楚，不能留空让模型猜。
 *
 * 这里刻意不写对方自报的名字，也不写最后一句：那是别人写的字，
 * 系统前缀里只放本地能确认的东西。想知道她们自称什么，用 `coolink_peers`。
 */
export function peerList(peers: readonly PeerRecord[], timezone: string): string {
  if (!peers.length) return '现在局域网里还没有别的 coo。';
  return peers.map((p) => promptLine(p, timezone)).join('\n');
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
  // 只写本地叫法：正文里带着主人敲的原话，不能再把对方自报的名字也搬进来。
  const names = input.peers.map((p) => `${localLabel(p)}（${p.id}）`).join('、');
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
      const when = stampText(r.at, timezone);
      const who = r.outgoing
        ? `${r.actor === 'human' ? '主人' : '我'} → ${r.to}`
        : `${r.from}${r.actor === 'human' ? ' 的主人' : ''} → 我`;
      const body = [r.text, r.image ? '［图片］' : ''].filter(Boolean).join(' ');
      return `${when} ${who}：${body}`;
    })
    .join('\n');
}
