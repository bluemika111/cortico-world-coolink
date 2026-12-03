/**
 * 局域网层：一个 UDP 套接字负责「谁在」，一个 fetch 负责「跟你说话」。
 *
 * 发现用组播加广播两条腿。有些交换机不放行组播、有些 Wi-Fi 屏蔽广播，两条一起发才稳。
 * 消息走 HTTP：文本和图片都在 JSON 里，图片 base64，单张上限 8 MiB，不值得为它上分片协议。
 */
import dgram from 'node:dgram';
import type { Logger } from 'cortico/core/types.ts';
import { parseAnnouncement, type Announcement, type WireMessage } from './protocol.ts';

export const MULTICAST_GROUP = '239.255.77.31';
const ANNOUNCE_MS = 5_000;
const SEND_TIMEOUT_MS = 6_000;
/** 大图 upload 的封顶：再多也别让聊天页等半分钟以上。 */
const SEND_TIMEOUT_MAX_MS = 30_000;

export interface DiscoveryOptions {
  selfId: string;
  /** 现读：改名字不用重启广播。 */
  selfName: () => string;
  instance: string;
  httpPort: number;
  discoveryPort: number;
  /** 是否周期广播；每次发送时现读，改配置不用重启。 */
  announce: () => boolean;
  hasAvatar: () => boolean;
  hasSecret: () => boolean;
  /** 本机桌面上正用着的那套立绘；现读，换了装下一次广播就带上。 */
  figure: () => { id: string; scheme: string };
  onAnnouncement: (announcement: Announcement, address: string) => void;
  log: Logger;
}

/** ip & mask 与广播地址。 */
function broadcastOf(address: string, netmask: string): string | null {
  const ip = address.split('.').map(Number);
  const mask = netmask.split('.').map(Number);
  if (ip.length !== 4 || mask.length !== 4 || ip.some((n) => !Number.isFinite(n)) || mask.some((n) => !Number.isFinite(n))) {
    return null;
  }
  return ip.map((n, i) => (n & mask[i]) | (~mask[i] & 255)).join('.');
}

export class Discovery {
  private socket: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly targets = new Set<string>();
  private boundPort = 0;
  private started = false;

  constructor(private readonly opts: DiscoveryOptions) {}

  get port(): number {
    return this.boundPort;
  }

  async start(): Promise<number> {
    if (this.started) return this.boundPort;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.socket = socket;
    socket.on('error', (err) => {
      this.opts.log.warn('互联：发现端口出错', { err });
      // 端口被别人独占时套接字会关掉；不重试，下次重启扩展再来。
      try {
        socket.close();
      } catch {
        // 已经关了。
      }
      this.socket = null;
    });
    socket.on('message', (buf, rinfo) => this.receive(buf, rinfo.address));

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      socket.once('error', onError);
      socket.bind(this.opts.discoveryPort, () => {
        socket.off('error', onError);
        resolve();
      });
    }).catch((err) => {
      try {
        socket.close();
      } catch {
        // 已经关了。
      }
      this.socket = null;
      throw err;
    });

    try {
      socket.setBroadcast(true);
      socket.setMulticastTTL(4);
      socket.setMulticastLoopback(true);
    } catch (err) {
      this.opts.log.warn('互联：设置广播选项失败', { err });
    }
    try {
      // 每个网卡都加入一次组播组；重复加入同一个组不会报错。
      const interfaces = (await import('node:os')).networkInterfaces();
      for (const entries of Object.values(interfaces)) {
        for (const entry of entries ?? []) {
          if (entry.family !== 'IPv4') continue;
          try {
            socket.addMembership(MULTICAST_GROUP, entry.address);
            const b = broadcastOf(entry.address, entry.netmask);
            if (b) this.targets.add(b);
          } catch {
            // 某些虚拟网卡不支持组播，跳过。
          }
        }
      }
      socket.addMembership(MULTICAST_GROUP);
    } catch (err) {
      this.opts.log.warn('互联：加入组播组失败，只发广播', { err });
    }
    this.targets.add('255.255.255.255');

    const address = socket.address();
    this.boundPort = typeof address === 'object' ? address.port : this.opts.discoveryPort;
    this.started = true;
    this.announceNow();
    // 开局多喊一声：有人刚好在启动时，不用等满一个周期。
    const again = setTimeout(() => this.announceNow(), 1_200);
    again.unref?.();
    this.schedule();
    return this.boundPort;
  }

  private schedule(): void {
    if (!this.started) return;
    this.timer = setTimeout(() => {
      if (this.opts.announce()) this.announceNow();
      this.schedule();
    }, ANNOUNCE_MS);
    this.timer.unref?.();
  }

  /** 立即广播一次。 */
  announceNow(): void {
    this.sendPacket(this.packet());
  }

  /** 单播给某个地址，用来回应刚发现的人。 */
  greet(address: string, port = this.boundPort): void {
    this.sendPacket(this.packet(), address, port);
  }

  private packet(): string {
    const body: Announcement = {
      t: 'hi',
      v: 1,
      id: this.opts.selfId,
      name: this.opts.selfName(),
      port: this.opts.httpPort,
      instance: this.opts.instance,
      avatar: this.opts.hasAvatar(),
      secret: this.opts.hasSecret(),
      figure: this.opts.figure(),
    };
    return JSON.stringify(body);
  }

  private sendPacket(payload: string, address?: string, port?: number): void {
    const socket = this.socket;
    if (!socket) return;
    const buf = Buffer.from(payload, 'utf8');
    const sends = address
      ? [{ address, port: port ?? this.boundPort }]
      : [...this.targets].map((target) => ({ address: target, port: this.boundPort }));
    for (const target of sends) {
      socket.send(buf, target.port, target.address, (err) => {
        if (err) this.opts.log.debug('互联：广播失败', { address: target.address, err });
      });
    }
    // 组播和广播各发一份；两个都失败才算真的发不出去，这里不重复判断。
    if (!address) {
      socket.send(buf, this.boundPort, MULTICAST_GROUP, (err) => {
        if (err) this.opts.log.debug('互联：组播失败', { err });
      });
    }
  }

  private receive(buf: Buffer, address: string): void {
    if (buf.byteLength > 4_096) return;
    let raw: unknown;
    try {
      raw = JSON.parse(buf.toString('utf8'));
    } catch {
      return;
    }
    const parsed = parseAnnouncement(raw);
    if (!parsed) return;
    if (parsed.instance && parsed.instance === this.opts.instance) return;
    this.opts.onAnnouncement(parsed, address);
  }

  stop(): void {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const socket = this.socket;
    this.socket = null;
    if (!socket) return;
    try {
      socket.dropMembership(MULTICAST_GROUP);
    } catch {
      // 没加进去过。
    }
    try {
      socket.close();
    } catch {
      // 已经关了。
    }
  }
}

export interface SendResult {
  ok: boolean;
  reason?: string;
}

/**
 * 一次投递的结果。`timeout` 单独标出来，因为**它值得再试一次**：
 * 超时多半是对方忙（她正在回话，宿主那边要等一会儿才把事件收进去），
 * 消息其实已经到了，只是回执慢。用同一个 id 再发一遍，对面按 id 去重，
 * 第二次会立刻回「这条我有了」——比认定失败准确得多。
 */
interface Attempt extends SendResult {
  timeout: boolean;
}

const TIMEOUT_REASON = '超时';

/** 超时后隔多久再试。短一点：对面可能只是回执慢，第二次几乎立刻回来。 */
const SEND_RETRY_MS = 350;

/** 失败原因尽量说人话：`fetch failed` 对操作者等于没说。 */
function reasonOf(err: unknown): string {
  if (!(err instanceof Error)) return String(err);
  if (err.name === 'TimeoutError') return TIMEOUT_REASON;
  const code = (err as { cause?: { code?: string } }).cause?.code;
  if (code === 'ECONNREFUSED') return '端口没人接（她的互联端口可能变了，等她下一次广播）';
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH') return '够不到她的地址（不在同一个网里？）';
  if (code === 'ECONNRESET') return '连接被对面断开了';
  if (code === 'UND_ERR_SOCKET') return '连接中途断了';
  return err.message;
}

async function postOnce(
  peer: { address: string; port: number },
  body: string,
  secret: string,
  timeoutMs: number,
): Promise<Attempt> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (secret) headers['x-coolink-secret'] = secret;
  try {
    const res = await fetch(`http://${peer.address}:${peer.port}/coo/message`, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { ok: false, reason: `${res.status} ${detail.slice(0, 120)}`.trim(), timeout: false };
    }
    return { ok: true, timeout: false };
  } catch (err) {
    return { ok: false, reason: reasonOf(err), timeout: err instanceof Error && err.name === 'TimeoutError' };
  }
}

/**
 * 把一条消息 POST 给某个人。失败不抛，交给调用方汇总。
 *
 * 超时会用**同一个 message.id** 再发一次：接收端按 id 去重，重发要么被当成重复直接回执，
 * 要么在对面终于空出来之后正常收下——两种都比把已经送达的消息报成失败要好。
 * `opts` 只给测试用（把超时缩到毫秒级），生产走默认值。
 */
export async function sendMessage(
  peer: { address: string; port: number },
  message: WireMessage,
  secret: string,
  opts: { timeoutMs?: number; retryMs?: number } = {},
): Promise<SendResult> {
  if (!peer.address || !peer.port) return { ok: false, reason: '还没见过她的地址' };
  const body = JSON.stringify(message);
  // 大图要时间：8 MiB 的图 base64 之后是 11 MB，6 秒发不完是正常的，不能算超时。
  // 每 60 KB 加一秒，最多给到 30 秒。
  const timeoutMs =
    opts.timeoutMs ?? Math.min(SEND_TIMEOUT_MAX_MS, SEND_TIMEOUT_MS + Math.ceil(body.length / 60_000) * 1_000);
  const first = await postOnce(peer, body, secret, timeoutMs);
  if (first.ok || !first.timeout) return first;

  await new Promise<void>((r) => {
    setTimeout(r, opts.retryMs ?? SEND_RETRY_MS);
  });
  const again = await postOnce(peer, body, secret, timeoutMs);
  if (again.ok) return { ok: true };
  return { ok: false, reason: again.reason === TIMEOUT_REASON ? '超时（她那边一直没回话）' : again.reason };
}
