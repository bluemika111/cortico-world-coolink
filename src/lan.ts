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

/** 把一条消息 POST 给某个人。失败不抛，交给调用方汇总。 */
export async function sendMessage(
  peer: { address: string; port: number },
  message: WireMessage,
  secret: string,
): Promise<SendResult> {
  if (!peer.address || !peer.port) return { ok: false, reason: '还没见过她的地址' };
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (secret) headers['x-coolink-secret'] = secret;
  try {
    const res = await fetch(`http://${peer.address}:${peer.port}/coo/message`, {
      method: 'POST',
      headers,
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    if (!res.ok) {
      const detail = await res.text().catch(() => '');
      return { ok: false, reason: `${res.status} ${detail.slice(0, 120)}`.trim() };
    }
    return { ok: true };
  } catch (err) {
    const reason = err instanceof Error ? (err.name === 'TimeoutError' ? '超时' : err.message) : String(err);
    return { ok: false, reason };
  }
}
