/**
 * 局域网上认识的 coo。发现包每隔几秒来一次，超时就当作下线——但记录不删：
 * 备注是给人存的，不能因为她关机就丢掉。
 */
import type { Announcement } from './protocol.ts';
import { cleanName } from './protocol.ts';

export const NOTE_MAX = 200;

export interface PeerRecord {
  id: string;
  /** 她自己报的名字，可能每次启动都不同。 */
  name: string;
  /** 我给她上的备注，本地保存。 */
  note: string;
  address: string;
  port: number;
  /** 从哪儿知道的：局域网广播，还是服务端成员表。 */
  via: 'lan' | 'hub';
  /** 她那边的 hub 报上来的主人称呼，可能为空。 */
  owner: string;
  /** 立绘身份，拿不到时是内置的大肥鱼。 */
  figure: { id: string; scheme: string };
  avatar: boolean;
  secret: boolean;
  firstSeen: number;
  lastSeen: number;
  online: boolean;
  messages: number;
  lastText: string;
  /** 最后一条消息是谁发的：`in` 她发来的，`out` 我发出去的。 */
  lastDir: 'in' | 'out';
  /** 最后一条消息的时刻，ms。 */
  lastAt: number;
}

/** 存盘的形状：只存值得跨会话保留的字段。 */
interface StoredPeer {
  id: string;
  name?: string;
  note?: string;
  firstSeen?: number;
  lastSeen?: number;
  messages?: number;
  lastText?: string;
  lastDir?: 'in' | 'out';
  lastAt?: number;
}

export interface PeersFile {
  version: 1;
  peers: StoredPeer[];
}

export interface ObserveResult {
  peer: PeerRecord;
  /** 第一次见 */
  isNew: boolean;
  /** 从离线变成在线 */
  cameOnline: boolean;
  /** 名字变了，旧名字不为空时给出 */
  renamedFrom: string | null;
}

export class PeerRegistry {
  private readonly peers = new Map<string, PeerRecord>();

  constructor(
    private readonly opts: {
      now?: () => number;
      /** 多久没广播算离线。 */
      offlineMs?: number;
    } = {},
  ) {}

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private get offlineMs(): number {
    return this.opts.offlineMs ?? 20_000;
  }

  observe(a: Announcement, address: string, via: 'lan' | 'hub' = 'lan'): ObserveResult {
    const now = this.now();
    const existing = this.peers.get(a.id);
    if (!existing) {
      const peer: PeerRecord = {
        id: a.id,
        name: cleanName(a.name, a.id),
        note: '',
        address,
        port: a.port,
        via,
        owner: '',
        // 对方没报立绘就留空 scheme：页面见到空串会退回默认形象，而不是瞎猜一套配色。
        figure: a.figure ? { ...a.figure } : { id: 'whale', scheme: '' },
        avatar: a.avatar === true,
        secret: a.secret === true,
        firstSeen: now,
        lastSeen: now,
        online: true,
        messages: 0,
        lastText: '',
        lastDir: 'in',
        lastAt: 0,
      };
      this.peers.set(a.id, peer);
      return { peer, isNew: true, cameOnline: true, renamedFrom: null };
    }
    const wasOnline = existing.online;
    const incomingName = cleanName(a.name, a.id);
    const renamedFrom = existing.name && existing.name !== incomingName ? existing.name : null;
    existing.name = incomingName;
    existing.address = address;
    existing.port = a.port;
    existing.via = via;
    // 立绘会变（换装、换包），每次广播都跟着更新；没报就保持上一次的。
    if (a.figure) existing.figure = { ...a.figure };
    existing.avatar = a.avatar === true;
    existing.secret = a.secret === true;
    existing.lastSeen = now;
    existing.online = true;
    return { peer: existing, isNew: false, cameOnline: !wasOnline, renamedFrom };
  }

  /**
   * 超过 offlineMs 没广播的标记为离线，返回这一轮掉线的人。
   *
   * `keep` 留给服务模式：那边根本没有广播，在线状态由服务端的成员表说话，
   * 而服务端只在**有人进出时**才推一次名单。安静半小时不代表人走了——
   * 本地按时间猜，只会把好好在线的人一个个标成离线。
   */
  sweep(keep?: (peer: PeerRecord) => boolean): PeerRecord[] {
    const now = this.now();
    const dropped: PeerRecord[] = [];
    for (const peer of this.peers.values()) {
      if (!peer.online) continue;
      if (keep?.(peer)) continue;
      if (now - peer.lastSeen > this.offlineMs) {
        peer.online = false;
        dropped.push(peer);
      }
    }
    return dropped;
  }

  get(id: string): PeerRecord | undefined {
    return this.peers.get(id);
  }

  list(): PeerRecord[] {
    return [...this.peers.values()].sort((a, b) => {
      if (a.online !== b.online) return a.online ? -1 : 1;
      const an = (a.note || a.name).toLowerCase();
      const bn = (b.note || b.name).toLowerCase();
      return an.localeCompare(bn, 'zh-Hans-CN');
    });
  }

  online(): PeerRecord[] {
    return this.list().filter((p) => p.online);
  }

  setNote(id: string, note: unknown): PeerRecord | null {
    const peer = this.peers.get(id);
    if (!peer) return null;
    peer.note = typeof note === 'string' ? note.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, NOTE_MAX) : '';
    return peer;
  }

  /** 彻底忘掉一个人：连备注一起删。聊天记录留在 history 里，不在这里管。 */
  remove(id: string): PeerRecord | null {
    const peer = this.peers.get(id);
    if (!peer) return null;
    this.peers.delete(id);
    return peer;
  }

  /** 按 ID、名字或备注找一个人；都能对上时优先 ID。 */
  resolve(query: unknown): PeerRecord | null {
    const raw = typeof query === 'string' ? query.trim() : '';
    if (!raw) return null;
    const upper = raw.toUpperCase().replace(/\s+/g, '');
    for (const peer of this.peers.values()) {
      if (peer.id.replace(/-/g, '') === upper.replace(/-/g, '')) return peer;
    }
    const lower = raw.toLowerCase();
    const byNote = this.list().filter((p) => p.note.toLowerCase() === lower);
    if (byNote.length) return byNote[0];
    const byName = this.list().filter((p) => p.name.toLowerCase() === lower);
    if (byName.length) return byName[0];
    const fuzzy = this.list().filter((p) => p.note.toLowerCase().includes(lower) || p.name.toLowerCase().includes(lower));
    return fuzzy.length === 1 ? fuzzy[0] : null;
  }

  /** 记一句往来。`dir` 是方向：她发来的还是我发出去的——投影上的气泡只认前一种。 */
  bumpMessage(id: string, text: string, dir: 'in' | 'out' = 'in'): void {
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.messages += 1;
    peer.lastText = text.slice(0, 160);
    peer.lastDir = dir;
    peer.lastAt = this.now();
  }

  /** 服务端说某人走了：立刻标离线，不等广播超时（服务模式的广播是关掉的）。 */
  markOffline(id: string): PeerRecord | null {
    const peer = this.peers.get(id);
    if (!peer) return null;
    const was = peer.online;
    peer.online = false;
    peer.lastSeen = this.now();
    return was ? peer : null;
  }

  markOnline(id: string): void {
    const peer = this.peers.get(id);
    if (!peer) return;
    peer.lastSeen = this.now();
    peer.online = true;
  }

  toJSON(): PeersFile {
    return {
      version: 1,
      peers: this.list().map((p) => ({
        id: p.id,
        name: p.name,
        note: p.note,
        firstSeen: p.firstSeen,
        lastSeen: p.lastSeen,
        messages: p.messages,
        lastText: p.lastText,
        lastDir: p.lastDir,
        lastAt: p.lastAt,
      })),
    };
  }

  /** 从盘上读回；坏掉的条目跳过，不让一份写坏的 json 拖住启动。 */
  load(raw: unknown): void {
    if (!raw || typeof raw !== 'object') return;
    const file = raw as Partial<PeersFile>;
    if (!Array.isArray(file.peers)) return;
    for (const item of file.peers) {
      if (!item || typeof item !== 'object') continue;
      const p = item as StoredPeer;
      if (typeof p.id !== 'string') continue;
      this.peers.set(p.id, {
        id: p.id,
        name: cleanName(p.name, p.id),
        note: typeof p.note === 'string' ? p.note.slice(0, NOTE_MAX) : '',
        address: '',
        port: 0,
        via: 'lan',
        owner: '',
        // 立绘不落盘：离线时用不上，等下次广播再报。
        figure: { id: 'whale', scheme: '' },
        avatar: false,
        secret: false,
        firstSeen: Number(p.firstSeen) || 0,
        lastSeen: Number(p.lastSeen) || 0,
        online: false,
        messages: Number(p.messages) || 0,
        lastText: typeof p.lastText === 'string' ? p.lastText.slice(0, 160) : '',
        lastDir: p.lastDir === 'out' ? 'out' : 'in',
        lastAt: Number(p.lastAt) || 0,
      });
    }
  }
}

/** 面板、提示词和工具回执共用的称呼：有备注用备注。 */
export function displayName(peer: { id: string; name: string; note: string }): string {
  return peer.note || peer.name || peer.id;
}
