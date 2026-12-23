/**
 * 线缆上的形状：发现包与聊天消息。两种都是 JSON，字段全部先校验再进内存——
 * 局域网上谁都能往这个端口发东西，不能假设发来的是我们的包。
 */
import { normalizeId } from './identity.ts';

export const WIRE_VERSION = 1;
export const MAX_TEXT = 8_000;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export const MAX_NAME = 40;

/** 发现包：我在这儿，这是我的聊天端口。 */
export interface Announcement {
  t: 'hi';
  v: number;
  /** coo ID */
  id: string;
  /** 显示名 */
  name: string;
  /** 聊天服务端口 */
  port: number;
  /** 这一次运行的随机标识。同一台机器开两个实例时用它区分。 */
  instance: string;
  /** 有自定义头像 */
  avatar?: boolean;
  /** 需要口令 */
  secret?: boolean;
  /**
   * 这台机器自己正在用的立绘：包 id（如 whale）+ 这套配色/服装（如 deepseek-crew）。
   * 对方据此把这边画成跟自己桌面上一样的人；没有这个字段的老版本按默认形象画。
   */
  figure?: FigureRef;
}

/** 立绘身份：哪个包、哪一套（配色或配色-服装）。 */
export interface FigureRef {
  id: string;
  scheme: string;
}

/** 立绘身份的长度上限：只在发现包和成员表里过一手，不该出现长字符串。 */
export const MAX_FIGURE_ID = 40;
export const MAX_FIGURE_SCHEME = 60;

/** 洗一个立绘身份；洗不干净就当没报（宁可画默认，也不要画错人）。 */
export function cleanFigure(raw: unknown): FigureRef | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (typeof o.id !== 'string' || typeof o.scheme !== 'string') return null;
  const id = o.id.trim().replace(/[^A-Za-z0-9_-]/g, '');
  const scheme = o.scheme.trim().replace(/[^A-Za-z0-9_-]/g, '');
  if (!id || !scheme) return null;
  return { id: id.slice(0, MAX_FIGURE_ID), scheme: scheme.slice(0, MAX_FIGURE_SCHEME) };
}

export interface WireImage {
  mime: string;
  /** base64，不带 data: 前缀 */
  data: string;
  name?: string;
}

export interface WireMessage {
  v: number;
  /** 消息 id，用来去重（重发、回声） */
  id: string;
  /** 发送方 coo ID */
  from: string;
  name: string;
  sentAt?: string;
  text?: string;
  image?: WireImage;
  /** 谁说的：她自己，还是她背后的人。老版本没有这个字段，按 coo 处理。 */
  actor?: 'coo' | 'human';
  /** actor=human 时，那位主人怎么称呼。 */
  owner?: string;
}

export const IMAGE_TYPES: Readonly<Record<string, string>> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
};

const EXT_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function mimeForFile(name: string): string | null {
  const dot = name.lastIndexOf('.');
  if (dot < 0) return null;
  return EXT_TYPES[name.slice(dot).toLowerCase()] ?? null;
}

export function extensionForMime(mime: string): string {
  return IMAGE_TYPES[mime] ?? '.bin';
}

/** 只留文件名本身，去掉路径与不能进文件名的字符。 */
export function safeFileName(raw: string, fallback = 'image'): string {
  const base = raw.split(/[\\/]/).pop() ?? '';
  const cleaned = base.replace(/[\u0000-\u001f<>:"|?*]/g, '_').replace(/^\.+/, '').trim();
  return cleaned.slice(0, 80) || fallback;
}

export function cleanName(raw: unknown, fallback: string): string {
  if (typeof raw !== 'string') return fallback;
  const text = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.slice(0, MAX_NAME) || fallback;
}

/** 发现包：宽松一点，端口和 id 不合就整包丢掉。 */
export function parseAnnouncement(raw: unknown): Announcement | null {
  if (!raw || typeof raw !== 'object') return null;
  const o = raw as Record<string, unknown>;
  if (o.t !== 'hi') return null;
  const id = normalizeId(o.id);
  const port = Number(o.port);
  if (!id) return null;
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
  return {
    t: 'hi',
    v: Number(o.v) || 0,
    id,
    name: cleanName(o.name, id),
    port,
    instance: typeof o.instance === 'string' ? o.instance.slice(0, 64) : '',
    avatar: o.avatar === true,
    secret: o.secret === true,
    figure: cleanFigure(o.figure) ?? undefined,
  };
}

export interface IncomingMessage {
  id: string;
  from: string;
  name: string;
  sentAt: string;
  text: string;
  image: { mime: string; bytes: Uint8Array; name: string } | null;
  /** 谁说的。没有这个字段的旧消息按 coo 算。 */
  actor: 'coo' | 'human';
  /** actor=human 时那位主人的称呼；否则空串。 */
  owner: string;
}

export type ParseResult =
  | { ok: true; message: IncomingMessage }
  | { ok: false; reason: string };

/** 聊天消息：字段不合格返回原因，交给 HTTP 层回 400。 */
export function parseMessage(raw: unknown, now: number): ParseResult {
  if (!raw || typeof raw !== 'object') return { ok: false, reason: 'body is not a JSON object' };
  const o = raw as Record<string, unknown>;
  const from = normalizeId(o.from);
  if (!from) return { ok: false, reason: 'from is not a Coo Mesh id' };
  const id = typeof o.id === 'string' && o.id.length <= 80 ? o.id : '';
  if (!id) return { ok: false, reason: 'message id is missing' };

  const text = typeof o.text === 'string' ? o.text.trim() : '';
  if (text.length > MAX_TEXT) return { ok: false, reason: `text is longer than ${MAX_TEXT} characters` };

  let image: IncomingMessage['image'] = null;
  if (o.image !== undefined && o.image !== null) {
    if (typeof o.image !== 'object') return { ok: false, reason: 'image is not an object' };
    const img = o.image as Record<string, unknown>;
    const mime = typeof img.mime === 'string' ? img.mime.toLowerCase() : '';
    if (!IMAGE_TYPES[mime]) return { ok: false, reason: `unsupported image type: ${mime || '(none)'}` };
    if (typeof img.data !== 'string') return { ok: false, reason: 'image data is not a string' };
    const data = img.data.replace(/\s+/g, '');
    // base64 每 4 个字符 3 个字节；先按长度拦一次，免得把几十兆的串解进内存。
    if (data.length > Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 4) {
      return { ok: false, reason: 'image is larger than 8 MiB' };
    }
    let bytes: Uint8Array;
    try {
      bytes = new Uint8Array(Buffer.from(data, 'base64'));
    } catch {
      return { ok: false, reason: 'image data is not valid base64' };
    }
    if (bytes.byteLength === 0) return { ok: false, reason: 'image is empty' };
    if (bytes.byteLength > MAX_IMAGE_BYTES) return { ok: false, reason: 'image is larger than 8 MiB' };
    image = {
      mime,
      bytes,
      name: safeFileName(typeof img.name === 'string' ? img.name : '', `image${extensionForMime(mime)}`),
    };
  }

  if (!text && !image) return { ok: false, reason: 'message has neither text nor image' };
  const actor: 'coo' | 'human' = o.actor === 'human' ? 'human' : 'coo';
  return {
    ok: true,
    message: {
      id,
      from,
      name: cleanName(o.name, from),
      sentAt: typeof o.sentAt === 'string' && o.sentAt.length <= 40 ? o.sentAt : new Date(now).toISOString(),
      text,
      image,
      actor,
      owner: actor === 'human' ? cleanName(o.owner, '') : '',
    },
  };
}

/** 记住最近见过的消息 id，重发和回声只处理一次。 */
export class SeenMessages {
  private readonly order: string[] = [];
  private readonly seen = new Set<string>();

  constructor(private readonly limit = 512) {}

  /** 第一次见到返回 true。 */
  add(id: string): boolean {
    if (this.seen.has(id)) return false;
    this.seen.add(id);
    this.order.push(id);
    while (this.order.length > this.limit) {
      const old = this.order.shift();
      if (old) this.seen.delete(old);
    }
    return true;
  }

  has(id: string): boolean {
    return this.seen.has(id);
  }
}
