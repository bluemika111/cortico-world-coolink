/**
 * 互联：局域网里所有装了本扩展的 coo 互相看见、互相说话。
 *
 * 这一层只做四件事——发现、收发、记录、上报事件。要不要开口、说什么，
 * 仍然由她按人设决定；操作者从聊天页发的消息不经过她，也不叫醒她。
 */
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir, hostname, userInfo } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  EventEnvelope,
  PushOptions,
  ToolCallContext,
  ToolDef,
  ToolOutcome,
  World,
  WorldHost,
  WorldWebUiDecl,
} from 'cortico/core/types.ts';
import { nowIso } from 'cortico/core/util.ts';
import { chibiSvg } from './avatar.ts';
import { COOLINK_CONFIG_GROUP, readAlign, readMode, readOverlayBottom, readOverlayOpacity, readOverlayScale, readPort, type CoolinkConfigSection, type CoolinkMode } from './config.ts';
import { HubClient, type HubIncoming, type HubMember, type HubStatus } from './hub-client.ts';
import { ChatLog, type ChatImageRef } from './history.ts';
import { collectFingerprint, fingerprintSummary, lanAddresses, type HardwareFingerprint } from './identity.ts';
import { resolveIdentity, type StoredIdentity } from './identity-store.ts';
import { Discovery, sendMessage } from './lan.ts';
import {
  clockText,
  peerLine,
  peerList,
  renderHistory,
  renderIncoming,
  renderJoined,
  renderLeft,
  renderOwnerSent,
  renderSendReceipt,
  renderWhoami,
  sanitizeLine,
  stampText,
} from './model-text.ts';
import { launchOverlay, overlayUrl, type LaunchOptions, type OverlayHandle, type OverlayPlace } from './overlay.ts';
import { readSpritePrefs, resolveSprite, writeSpritePrefs, type SpritePrefs, type SpriteValue } from './overlay-prefs.ts';
import { displayName, PeerRegistry, type PeerRecord } from './peers.ts';
import { PetLink } from './petlink.ts';
import { FigureProxy } from './figureproxy.ts';
import {
  cleanName,
  extensionForMime,
  mimeForFile,
  parseMessage,
  SeenMessages,
  MAX_IMAGE_BYTES,
  MAX_TEXT,
  type Announcement,
  type IncomingMessage,
  type WireImage,
  type WireMessage,
} from './protocol.ts';
import { startServer, type RunningServer } from './server.ts';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PLUGIN_DIR = resolve(HERE, '..');
const WEB_DIR = join(PLUGIN_DIR, 'web');
const ENV_PROMPT_FILE = join(HERE, 'ENV_PROMPT.md');
/** 立绘墙上最多同时开几套真立绘：每套都是一整个 WebGL 身体加贴图，桌宠那边一个请求要几百毫秒。 */
const OVERLAY_MAX_FIGURES = 4;

/** 多久扫一次掉线的人。 */
const SWEEP_MS = 5_000;

/** 所有工具的声明；定义里的 describe 与 `tools()` 都取它。 */
export const COOLINK_TOOL_DECLS: ReadonlyArray<Omit<ToolDef, 'handler'>> = [
  {
    name: 'coolink_peers',
    description:
      'List the Coos found on the local network: id, name, the note I keep for them, whether they are online, address and last message. Read-only.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        online_only: { type: 'boolean', description: 'Only list Coos that are online right now.' },
      },
    },
  },
  {
    name: 'coolink_note',
    description:
      'Set or clear the local note for a Coo, addressed by id, name or existing note. The note is what you and the operator see instead of their self-reported name. Pass an empty note to clear it.',
    tags: ['write'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Peer id (COO-XXXXX-XXXXX), name, or an existing note.' },
        note: { type: 'string', description: 'New note, at most 200 characters; empty clears it.' },
      },
      required: ['id', 'note'],
    },
  },
  {
    name: 'coolink_send',
    description:
      'Send a message to another Coo on the LAN. target is "all" or a peer id / name / note. Give text, an image, or both. Images must be png, jpeg, webp or gif and at most 8 MiB. The receipt only says whether it reached the other machine; it never says she read it.',
    tags: ['act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        target: { type: 'string', description: '"all" for every online Coo, or one peer id / name / note.' },
        text: { type: 'string', description: `Message text, at most ${MAX_TEXT} characters.` },
        image_path: { type: 'string', description: 'Absolute path to an image in the data dir, Pictures, Desktop or Downloads.' },
        image_handle: { type: 'string', description: 'A log: or mem: handle from an earlier message or tool result.' },
      },
      required: ['target'],
    },
  },
  {
    name: 'coolink_history',
    description:
      'Read recent chat lines with Coos, oldest first. Optionally filter to one peer. Read-only; this is the same log the operator sees in the chat page.',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        peer: { type: 'string', description: 'Peer id, name or note. Omit for everyone.' },
        limit: { type: 'integer', description: 'How many lines, default 30, at most 200.', minimum: 1, maximum: 200 },
      },
    },
  },
  {
    name: 'coolink_whoami',
    description:
      'Report my own CooLink identity: hardware-derived id, current display name, LAN address, chat port and who is online. Read-only.',
    tags: ['read'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'coolink_identity',
    description:
      'Report the id archive: when this machine\'s id was minted, whether the hardware fingerprint has drifted since, and which ids it used before. The id is minted once and kept in identity.json, so a swapped NIC, extra RAM, a renamed host, a driver update or an extension update does not change it. Read-only.',
    tags: ['read'],
    parameters: { type: 'object', additionalProperties: false, properties: {} },
  },
  {
    name: 'coolink_forget',
    description:
      'Forget a Coo: delete the local record for that id — the note, the last line, the counters. Nothing is told to them, and their messages stay in the history log. If they are online right now they will reappear on the next announce, so this only really clears stale records (an old id, a machine that is gone).',
    tags: ['write'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        id: { type: 'string', description: 'Peer id (COO-XXXXX-XXXXX), name, or an existing note.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'coolink_hub',
    description:
      'Report the service-mode connection, or reconnect it now. In broadcast mode there is nothing to reconnect. Read-only unless action is "reconnect".',
    tags: ['read'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['status', 'reconnect'], description: '"status" to report, "reconnect" to drop the link and dial again.' },
      },
    },
  },
  {
    name: 'coolink_overlay',
    description:
      'Show or hide the sprite wall along the bottom of the desktop, one live sprite per online Coo. Windows only. Changing it is visible to the operator immediately.',
    tags: ['act'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        show: { type: 'boolean', description: 'true to show the sprites, false to hide them.' },
      },
      required: ['show'],
    },
  },
];

export interface CoolinkWorldOptions {
  cfg: CoolinkConfigSection;
  timezone: string;
  /** 记录、备注、图片都写在这里。 */
  dataDir: string;
  now?: () => number;
  /** 测试注入：不真的开套接字。 */
  transport?: 'real' | 'none';
  /** 测试注入：换一套硬件指纹，用来验证"硬件变了 ID 也不变"。 */
  fingerprint?: HardwareFingerprint;
  /** 测试注入：换一个立绘窗启动器，不真的起 Electron。 */
  launcher?: (opts: LaunchOptions) => OverlayHandle | null;
}

interface OutgoingImage {
  mime: string;
  bytes: Uint8Array;
  name: string;
}

export class CoolinkWorld implements World {
  readonly id = 'coolink';

  private host: WorldHost | null = null;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private discovery: Discovery | null = null;
  private server: RunningServer | null = null;
  private overlay: OverlayHandle | null = null;
  /** 立绘窗现在用的那套摆法；配置改了和它对不上就重开。 */
  private overlayPlaceKey = '';
  /**
   * 这一扇窗的编号。每次开窗换一个，页面拿自己对不上就自毁——
   * 句柄丢了（老版本那种）或者进程杀不干净时，桌面上不会留一只关不掉的她。
   */
  private overlayToken = '';
  /** 正在重开窗口：这期间旧的退出事件不该再触发一次重开。 */
  private overlayRestarting = false;
  /** 主人要的是开着还是关着。重开是异步的，中途被关掉就不能再自己开回来。 */
  private overlayWanted = false;
  /** 右键在她身上调过的那两项；null 表示没调过，一切听配置。 */
  private spritePrefs: SpritePrefs | null = null;
  private readonly instance = randomUUID();
  private readonly fingerprint: HardwareFingerprint;
  /** ID 档案：id、生成时间、硬件变化史。启动时从盘上读，读完就不再改。 */
  private identity: StoredIdentity | null = null;
  /** 这次启动的硬件和档案里记的不一样时，变了的字段。 */
  private identityDrift: string[] = [];
  private selfId = '';
  private readonly peers = new PeerRegistry();
  private readonly seen = new SeenMessages();
  private readonly history: ChatLog;
  private readonly greeted = new Set<string>();
  private httpPort = 0;
  private discoveryPort = 0;
  private hub: HubClient | null = null;
  private hubStatus: HubStatus = 'off';
  private hubDetail = '';
  /** 起来时用的是哪种模式：配置改了但没重启时，面板要能把这话说出来。 */
  private startedMode: CoolinkMode = 'broadcast';
  /** 服务端补发用的游标：已经收下的最大 seq。 */
  private hubSeq = 0;
  /** 桌宠那边的立绘：只借用，不复制。 */
  readonly petlink = new PetLink();
  /**
   * 我自己长什么样：包 id + 配色/服装，取桌宠当前 skin。
   * 报给别人、也用来画立绘墙上自己那一格；桌宠没在跑就退回默认形象（大肥鱼·deepseek·女仆装）。
   */
  private selfSkin: { id: string; scheme: string } = { id: 'whale', scheme: 'deepseek-maid' };
  private skinTimer: NodeJS.Timeout | null = null;
  /** 立绘帧要的那几十份资源：本进程存一份，别让桌宠每帧重发一遍。 */
  readonly figures = new FigureProxy(() => this.petlink.discover().then((h) => h?.origin ?? null));
  private saveTimer: NodeJS.Timeout | null = null;
  private readonly clock: () => number;
  /** 每个 peer 最近一分钟的到达时刻，用来挡住刷屏。 */
  private readonly arrivals = new Map<string, number[]>();

  constructor(private readonly opts: CoolinkWorldOptions) {
    this.clock = opts.now ?? Date.now;
    this.fingerprint = opts.fingerprint ?? collectFingerprint();
    this.history = new ChatLog({
      limit: () => this.opts.cfg.historyLimit || 300,
      file: this.opts.dataDir ? join(this.opts.dataDir, 'chat.jsonl') : undefined,
    });
    if (this.opts.dataDir) this.peers.load(readJsonSync(join(this.opts.dataDir, 'peers.json')));
  }

  // ---- World 契约 ----

  envPromptVars(): Record<string, string> {
    const timezone = this.opts.timezone;
    const all = this.peers.list();
    // 名单只列前 15 个：认识的人会越攒越多，提示词不该无限长。
    const shown = all.slice(0, 15);
    let list = peerList(shown, timezone);
    if (all.length > shown.length) list += `\n- …还有 ${all.length - shown.length} 个没列出，用 coolink_peers 看全的。`;
    return {
      'coolink.self_id': this.selfId || '(启动中)',
      'coolink.self_name': this.selfName(),
      'coolink.self_address': lanAddresses()[0]?.address ?? '',
      'coolink.peer_count': String(all.length),
      'coolink.peer_list': list,
      'coolink.lan_port': String(this.httpPort || readPort(this.opts.cfg.port, 45872)),
      'coolink.discovery_port': String(this.discoveryPort || readPort(this.opts.cfg.discoveryPort, 45871)),
      'coolink.overlay': this.overlay ? '正在桌面上显示' : '没开',
      'coolink.wake': this.opts.cfg.wakeOnMessage ? '收到消息会立刻叫你' : '收到消息只排队，等你下次活动时一起看到',
      'coolink.mode': readMode(this.opts.cfg.mode) === 'service' ? '服务模式（连服务端）' : '广播模式（局域网直连）',
      'coolink.hub': this.hubLine(),
      'coolink.owner': this.ownerName(),
    };
  }

  tools(): ToolDef[] {
    const byName = new Map(COOLINK_TOOL_DECLS.map((decl) => [decl.name, decl]));
    const take = (name: string): ToolDef => {
      const decl = byName.get(name);
      if (!decl) throw new Error(`未知工具 ${name}`);
      return { ...decl, handler: (args, ctx) => this.call(name, args, ctx) };
    };
    return COOLINK_TOOL_DECLS.map((decl) => take(decl.name));
  }

  webUi(language?: string): WorldWebUiDecl {
    const zh = language !== 'en';
    const online = this.peers.online().length;
    return {
      label: zh ? '互联' : 'CooLink',
      lamps: [
        {
          label: zh ? '局域网' : 'LAN',
          state: this.server ? 'online' : this.running ? 'loading' : 'offline',
          hint: this.server
            ? zh
              ? `${online} 个 coo 在线 · 端口 ${this.httpPort}`
              : `${online} online · port ${this.httpPort}`
            : zh
              ? '未开始监听'
              : 'Not listening',
        },
        ...(readMode(this.opts.cfg.mode) === 'service'
          ? [{
            label: zh ? '服务端' : 'Hub',
            state: (this.hubStatus === 'online' ? 'online' : this.hubStatus === 'backoff' ? 'offline' : 'loading') as 'online' | 'offline' | 'loading',
            hint: this.hubLine(),
          }]
          : []),
      ],
      badges: [
        { label: zh ? 'ID' : 'ID', value: this.selfId || '—', tone: 'plain' },
        { label: zh ? '在线' : 'Online', value: online, tone: online ? 'on' : 'off' },
        { label: zh ? '模式' : 'Mode', value: readMode(this.opts.cfg.mode) === 'service' ? (zh ? '服务' : 'Hub') : (zh ? '广播' : 'LAN'), tone: 'plain' },
      ],
      panels: [
        {
          id: 'status',
          title: zh ? '互联' : 'CooLink',
          description: zh ? '自己的身份、局域网里的 coo、备注和桌面立绘。' : 'Your identity, the Coos on the LAN, notes and the desktop sprites.',
          getMethods: ['state', 'sprite'],
        },
        {
          id: 'connect',
          title: zh ? '连接' : 'Connection',
          description: zh
            ? '模式、服务端、端口、口令和自检——连不上时先看这一页。'
            : 'Mode, hub, ports, secret and a self-check; look here first when nothing connects.',
          getMethods: ['state', 'probe'],
        },
      ],
      invoke: (panel, method, args) => this.panelInvoke(panel, method, args),
      promptDocs: [
        {
          key: 'worlds.coolink.envPrompt',
          title: zh ? '互联 · 环境提示词' : 'CooLink · environment prompt',
          description: zh ? '说明局域网里都有谁、怎么说话、图片怎么来。' : 'Who is on the LAN, how to talk, how pictures arrive.',
          path: ENV_PROMPT_FILE,
          role: 'envPrompt',
          vars: [
            { name: 'coolink.self_id', description: zh ? '我的硬件 ID。' : 'My hardware-derived id.' },
            { name: 'coolink.self_name', description: zh ? '我现在对外用的名字。' : 'The name I announce.' },
            { name: 'coolink.self_address', description: zh ? '本机局域网地址，可能为空。' : 'This machine\'s LAN address, may be empty.' },
            { name: 'coolink.peer_count', description: zh ? '认识多少个 coo（含离线）。' : 'How many Coos I know, online or not.' },
            {
              name: 'coolink.peer_list',
              description: zh ? '每个 coo 一行：称呼、ID、在线、地址、最后一句。' : 'One line per Coo: name, id, online state, address, last message.',
              multiline: true,
            },
            { name: 'coolink.lan_port', description: zh ? '聊天服务端口。' : 'Chat port.' },
            { name: 'coolink.discovery_port', description: zh ? '发现端口。' : 'Discovery port.' },
            { name: 'coolink.overlay', description: zh ? '桌面立绘开没开。' : 'Whether desktop sprites are on.' },
            { name: 'coolink.wake', description: zh ? '收到消息时会不会叫醒她。' : 'Whether a message wakes her.' },
            { name: 'coolink.mode', description: zh ? '广播模式还是服务模式。' : 'Broadcast or service mode.' },
            { name: 'coolink.hub', description: zh ? '服务端连上没有，连的谁。' : 'Whether the hub is connected, and to what.' },
            { name: 'coolink.owner', description: zh ? '我背后的人怎么称呼。' : 'What my human is called.' },
          ],
        },
      ],
      links: this.server
        ? [{ label: zh ? '打开聊天页' : 'Open chat page', href: `http://127.0.0.1:${this.httpPort}/`, inheritTheme: true }]
        : [],
      config: [COOLINK_CONFIG_GROUP],
    };
  }

  async start(host: WorldHost): Promise<void> {
    this.host = host;
    this.running = true;
    // ID 从档案里取：算过一次就锁住，硬件变了也不改（见 identity-store.ts）。
    const resolved = resolveIdentity({
      dataDir: this.opts.dataDir,
      fingerprint: this.fingerprint,
      salt: this.opts.cfg.idSalt,
      now: this.clock,
    });
    this.identity = resolved.identity;
    this.identityDrift = resolved.drift;
    this.selfId = resolved.identity.id;
    await this.history.load();

    this.hubSeq = readHubSeq(this.opts.dataDir);
    // 右键调过的穿透 / 不透明度：比 config 新就沿用，有人改过 config 就以 config 为准。
    this.spritePrefs = readSpritePrefs(this.opts.dataDir);

    const mode = readMode(this.opts.cfg.mode);
    this.startedMode = mode;
    // 换了模式，上一种模式认识的在线状态就失效了：广播模式没有成员表，
    // 服务模式也没有广播来给旧记录判超时，不清就会一直挂着「在线」。
    const keep: 'lan' | 'hub' = mode === 'service' ? 'hub' : 'lan';
    for (const peer of this.peers.list()) {
      if (peer.online && peer.via !== keep) this.peers.markOffline(peer.id);
    }
    this.httpPort = await this.listen(host);
    if (mode === 'broadcast' && this.opts.transport !== 'none' && this.httpPort > 0) {
      this.discoveryPort = await this.listenDiscovery(host);
    } else {
      // 没有收件口就不广播：报了端口也收不到回信，只会让别人白记一条。
      // 服务模式下不发现：人由服务端的成员表给，广播开着只会招来一群连不上的人。
      this.discoveryPort = readPort(this.opts.cfg.discoveryPort, 45871);
    }
    // 先问一次桌宠穿的是什么，再连服务端 / 广播：否则第一轮报出去的是默认形象，对端要等下一轮才画对。
    await this.refreshSelfSkin();
    if (mode === 'service') this.startHub(host);
    this.discovery?.announceNow();

    await this.push('coolink.started', this.startedText(), { trigger: 'piggyback' }, { origin: 'internal' });

    if (this.opts.cfg.autoOverlay && this.httpPort > 0) this.setOverlay(true);
    this.scheduleSweep(host);
    // 用户可能在桌宠里换装：隔一会儿问一次，换了下一次广播就带上。
    this.skinTimer = setInterval(() => void this.refreshSelfSkin(), 15_000);
    this.skinTimer.unref?.();
  }

  /**
   * 问桌宠现在穿哪一套。
   *
   * 只信桌宠：不能让互联自己按 ID 哈希猜配色——本机明明是 deepseek 的蓝鲸鱼，
   * 猜成 qwen 的紫头发就全错了。桌宠没在跑（拿不到）就保持上一次的值。
   */
  private async refreshSelfSkin(): Promise<void> {
    const skin = await this.petlink.skin();
    if (!skin) return;
    if (skin.id === this.selfSkin.id && skin.scheme === this.selfSkin.scheme) return;
    this.selfSkin = { id: skin.id, scheme: skin.scheme };
    try {
      this.host?.log.info('互联：本机立绘换成', skin);
    } catch {
      /* 日志不重要 */
    }
  }

  async stop(): Promise<void> {
    this.running = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.skinTimer) clearInterval(this.skinTimer);
    this.skinTimer = null;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = null;
    this.overlay?.stop();
    this.overlay = null;
    this.overlayToken = '';
    this.discovery?.stop();
    this.discovery = null;
    this.hub?.stop();
    this.hub = null;
    this.hubStatus = 'off';
    const server = this.server;
    this.server = null;
    if (server) await server.close();
    await this.savePeers();
    this.host = null;
  }

  // ---- 启动 ----

  private async listen(host: WorldHost): Promise<number> {
    try {
      const server = await startServer(readPort(this.opts.cfg.port, 45872), {
        webDir: WEB_DIR,
        state: () => this.uiState(),
        receive: (body, address) => this.receive(body, address),
        send: (body) => this.operatorSend(body),
        setNote: (id, note) => this.uiSetNote(id, note),
        setOverlay: (on) => this.uiSetOverlay(on),
        setSprite: (patch) => this.uiSetSprite(patch),
        mediaFile: (name) => this.mediaFile(name),
        avatar: (id) => chibiSvg(id, this.avatarLabel(id)),
        figurePacks: () => this.petlink.list(),
        figureModel: (pack) => this.petlink.model(pack),
        figureAsset: async (pathname) => {
          const asset = await this.figures.get(pathname);
          return asset ? { headers: this.figures.headers(asset.type, asset.fresh), body: asset.body } : null;
        },
        secret: () => this.opts.cfg.sharedSecret.trim(),
        selfId: () => this.selfId,
        log: host.log,
      });
      this.server = server;
      return server.port;
    } catch (err) {
      host.log.error('互联：聊天服务起不来', { err });
      return 0;
    }
  }

  private async listenDiscovery(host: WorldHost): Promise<number> {
    const discovery = new Discovery({
      selfId: this.selfId,
      selfName: () => this.selfName(),
      instance: this.instance,
      httpPort: this.httpPort,
      discoveryPort: readPort(this.opts.cfg.discoveryPort, 45871),
      announce: () => this.opts.cfg.announce,
      hasAvatar: () => this.hasAvatar(),
      hasSecret: () => this.opts.cfg.sharedSecret.trim() !== '',
      figure: () => this.selfSkin,
      onAnnouncement: (announcement, address) => this.onAnnouncement(announcement, address),
      log: host.log,
    });
    try {
      const port = await discovery.start();
      this.discovery = discovery;
      return port;
    } catch (err) {
      host.log.error('互联：发现端口起不来，只能等别人找上来', { err });
      return 0;
    }
  }

  // ---- 服务模式 ----

  private startHub(host: WorldHost): void {
    const url = String(this.opts.cfg.hubUrl ?? '').trim();
    if (!url) {
      this.hubStatus = 'off';
      this.hubDetail = '服务模式没填服务端地址';
      host.log.warn('互联：服务模式没填服务端地址，这轮谁也连不上');
      return;
    }
    const client = new HubClient({
      url,
      token: String(this.opts.cfg.hubToken ?? '').trim(),
      self: () => ({
        id: this.selfId,
        name: this.selfName(),
        owner: this.ownerName(),
        figure: this.selfSkin,
      }),
      since: () => this.hubSeq,
      onSeq: (seq) => {
        if (seq <= this.hubSeq) return;
        this.hubSeq = seq;
        this.scheduleSave();
      },
      onStatus: (status, detail) => {
        this.hubStatus = status;
        this.hubDetail = detail;
      },
      onWelcome: (info) => {
        host.log.info('互联：服务端已接纳', { self: info.self, seq: info.seq, members: info.members.length });
        this.applyMembers(info.members);
      },
      onMembers: (members) => this.applyMembers(members),
      onJoined: (member) => this.onHubJoined(member),
      onLeft: (id, reason) => this.onHubLeft(id, reason),
      onMessage: (msg) => this.onHubMessage(msg),
      onError: (code, message) => host.log.warn('互联：服务端报错', { code, message }),
      log: host.log,
    });
    this.hub = client;
    client.start();
  }

  /** 服务端的成员表就是这一轮的在线名单：不在表里、又是从 hub 认识的，标离线。 */
  private applyMembers(members: readonly HubMember[]): void {
    const seen = new Set<string>();
    for (const member of members) {
      if (member.id === this.selfId) continue;
      seen.add(member.id);
      const result = this.peers.observe(
        { t: 'hi', v: 1, id: member.id, name: member.name, port: 0, instance: '', avatar: false, secret: false },
        this.hubHost(),
        'hub',
      );
      result.peer.owner = member.owner;
      result.peer.figure = member.figure;
      if (result.isNew || result.cameOnline) {
        void this.push('coolink.peer.joined', renderJoined(result.peer, result.renamedFrom), { trigger: 'piggyback' });
      }
    }
    for (const peer of this.peers.list()) {
      if (peer.via !== 'hub' || !peer.online || seen.has(peer.id)) continue;
      if (this.peers.markOffline(peer.id)) {
        void this.push('coolink.peer.left', renderLeft(peer, this.opts.timezone), { trigger: 'piggyback' });
      }
    }
    this.scheduleSave();
  }

  private onHubJoined(member: HubMember): void {
    if (member.id === this.selfId) return;
    const result = this.peers.observe(
      { t: 'hi', v: 1, id: member.id, name: member.name, port: 0, instance: '', avatar: false, secret: false },
      this.hubHost(),
      'hub',
    );
    result.peer.owner = member.owner;
    result.peer.figure = member.figure;
    void this.push('coolink.peer.joined', renderJoined(result.peer, result.renamedFrom), { trigger: 'piggyback' });
    this.scheduleSave();
  }

  private onHubLeft(id: string, reason: string): void {
    const peer = this.peers.markOffline(id);
    if (!peer) return;
    // 服务端自己关连接时 reason 是 timeout/kicked，对她来说都是「下线了」。
    void this.push('coolink.peer.left', renderLeft(peer, this.opts.timezone) + (reason === 'kicked' ? '（被服务端移出）' : ''), { trigger: 'piggyback' });
    this.scheduleSave();
  }

  private async onHubMessage(msg: HubIncoming): Promise<void> {
    if (msg.from === this.selfId) return;
    await this.ingest(
      {
        id: msg.id,
        from: msg.from,
        // 老服务端转发时不带 name（只给 id），那样正文里就只剩一个 ID。
        // 成员表里本来就有名字，回落到它，别让对面变成无名氏。
        name: msg.name || this.peers.get(msg.from)?.name || '',
        sentAt: msg.sentAt,
        text: msg.text,
        image: msg.image,
        actor: msg.actor,
        owner: msg.owner,
      },
      this.hubHost(),
      'hub',
    );
  }

  /** 给提示词、面板、工具回执共用的一句话。 */
  private hubLine(): string {
    if (readMode(this.opts.cfg.mode) !== 'service') return '没在用服务模式';
    const url = String(this.opts.cfg.hubUrl ?? '').trim();
    if (!url) return '服务模式，但没填服务端地址，现在谁也连不上';
    const others = this.peers.online().filter((p) => p.via === 'hub').length;
    if (this.hubStatus === 'online') return `已连上 ${url}，房里还有 ${others} 个 coo`;
    if (this.hubStatus === 'connecting') return `正在连 ${url}`;
    // 这句会进环境提示词与内部事件：服务端返回的文字只当单行的一小段错误说明。
    if (this.hubStatus === 'backoff') return `没连上 ${url}（${sanitizeLine(this.hubDetail, 120)}），正在重试`;
    return `服务端已关闭（${url}）`;
  }

  private hubHost(): string {
    try {
      return new URL(String(this.opts.cfg.hubUrl ?? '')).host;
    } catch {
      return 'hub';
    }
  }

  private scheduleSweep(host: WorldHost): void {
    if (!this.running) return;
    this.timer = setTimeout(() => {
      const dropped = this.sweepDropped();
      const hubDown = this.hubStatus !== 'online';
      for (const peer of dropped) {
        // 服务端连着时她不会走到这里；走到就是服务端那边断了，别让她以为是对方关机。
        const note = hubDown && peer.via === 'hub'
          ? '和服务端连不上了，不一定是她走了，连回来会自己上线。'
          : undefined;
        void this.push('coolink.peer.left', renderLeft(peer, this.opts.timezone, note), { trigger: 'piggyback' });
      }
      // 顺手看一眼立绘墙的摆法：设置页改的是活配置，只有这里知道要重开窗口。
      this.syncOverlayPlace();
      this.scheduleSweep(host);
    }, SWEEP_MS);
    this.timer.unref?.();
  }

  /**
   * 这一轮该把谁判成离线。
   *
   * 广播模式下每台机器每 5 秒喊一声，20 秒没动静就是真走了。
   * 服务模式不一样：那边**没有广播**，谁在线由服务端的成员表说了算，而服务端只在
   * 有人进出时才推一次 `members`——连着半小时没人进出，两个人好好在线，
   * 本地却按「20 秒没广播」把她们全标成离线，而服务端还看着她们在。
   *
   * 所以服务端连着的时候，它的人一律不归本地计时器管；
   * 一旦连不上（backoff / closed / 没配地址），才回落到本地超时——
   * 总不能服务端关了一晚上，界面上还挂着几个「在线」。
   */
  private sweepDropped(): PeerRecord[] {
    const hubOnline = this.hubStatus === 'online';
    return this.peers.sweep((peer) => hubOnline && peer.via === 'hub');
  }

  private startedText(): string {
    const address = lanAddresses()[0]?.address;
    if (!this.httpPort) {
      return `互联启动了，但聊天服务没能监听端口：${this.httpPort === 0 ? '端口被占用或被防火墙拦下' : '未知原因'}。这一轮只能等别人主动找上来。`;
    }
    const hubLine = readMode(this.opts.cfg.mode) === 'service' ? `\n${this.hubLine()}` : '';
    return [
      `互联已启动。我是 ${this.selfName()}，ID ${this.selfId}。`,
      address ? `聊天地址 http://${address}:${this.httpPort}/，发现端口 ${this.discoveryPort}。${hubLine}` : `聊天端口 ${this.httpPort}，现在没有局域网地址。${hubLine}`,
      this.peers.list().length
        ? `还认得 ${this.peers.list().length} 个 coo，其中 ${this.peers.online().length} 个在线。`
        : '还没有认识别的 coo。',
    ].join('\n');
  }

  // ---- 发现与收发 ----

  private onAnnouncement(announcement: Announcement, address: string): void {
    if (announcement.id === this.selfId) return;
    const result = this.peers.observe(
      { ...announcement, t: 'hi', v: 1, avatar: announcement.avatar === true, secret: announcement.secret === true },
      address,
    );
    // 每 5 秒都有人广播；只有真的变了才值得写盘。
    if (result.isNew || result.renamedFrom) this.scheduleSave();
    // 回声一下：对方可能是刚启动，正等着有人应答。
    if (!this.greeted.has(result.peer.id)) {
      this.greeted.add(result.peer.id);
      this.discovery?.greet(address);
    }
    if (result.isNew || result.cameOnline) {
      void this.push('coolink.peer.joined', renderJoined(result.peer, result.renamedFrom), { trigger: 'piggyback' });
    }
  }

  /** 收对端消息（局域网直连）：校验后交给 ingest。 */
  private async receive(body: unknown, address: string): Promise<string | null> {
    const parsed = parseMessage(body, this.clock());
    if (!parsed.ok) return parsed.reason;
    return this.ingest(parsed.message, address, 'lan');
  }

  /**
   * 一条进来的消息该做的事：去重、限流、认人、落盘、递事件。
   * 广播和 service 两种来源都走这里，唯一的差别是 via。
   */
  private async ingest(msg: IncomingMessage, address: string, via: 'lan' | 'hub'): Promise<string | null> {
    if (msg.from === this.selfId) return null;
    if (!this.seen.add(msg.id)) return null;
    // 服务端转发的名字没经过 parseMessage；统一在这里清一遍，别让带换行的名字进正文。
    msg = { ...msg, name: cleanName(msg.name, msg.from) };
    if (this.tooFast(msg.from)) {
      this.host?.log.warn('互联：同一来源发得太密，先丢掉这条', { from: msg.from });
      return '发得太密了，等一分钟';
    }

    let peer = this.peers.get(msg.from);
    if (!peer) {
      peer = this.peers.observe(
        { t: 'hi', v: 1, id: msg.from, name: msg.name, port: 0, instance: '', avatar: false, secret: false },
        address,
        via,
      ).peer;
    } else if (msg.name !== peer.name && msg.name !== msg.from) {
      // 名字回落成 ID（cleanName 在对方没报名字时会这么做）不代表人家改名叫 ID 了，
      // 别让一条没带名字的消息把成员表里好好的名字冲掉。
      peer.name = msg.name;
    }
    this.peers.markOnline(peer.id);

    const image = msg.image ? await this.saveImage(msg) : null;
    this.peers.bumpMessage(peer.id, msg.text || (msg.image ? '［图片］' : ''), 'in');
    this.history.add({
      id: msg.id,
      at: Date.parse(msg.sentAt) || this.clock(),
      peerId: peer.id,
      peerName: peer.name,
      note: peer.note,
      outgoing: false,
      text: msg.text,
      image,
      actor: msg.actor,
    });
    this.scheduleSave();

    const text = renderIncoming(msg, peer.note, this.opts.timezone);
    const blobs = msg.image
      ? [{ bytes: msg.image.bytes, mime: msg.image.mime, name: msg.image.name, fallbackText: `图片 ${msg.image.name}` }]
      : undefined;
    /*
     * 叫醒她这件事**不能拦在回执前面**。
     *
     * `wakeOnMessage` 打开时这一下是 flush，要等宿主那头把她手头这轮收干净才回来；
     * 她正在回话的时候，这一等就是好几秒。而对面（尤其浏览器里那个聊天页）只等 6 秒，
     * 于是消息明明已经写进历史、已经投进队列，发的人却看到「超时」，还会以为没发出去。
     * 历史已经落盘了，回执就该立刻给；事件排队慢是宿主自己的节奏。
     */
    void this.push(
      msg.actor === 'human' ? 'coolink.owner' : 'coolink.message',
      text,
      { trigger: this.opts.cfg.wakeOnMessage ? 'flush' : 'piggyback' },
      { senderKey: peer.id, blobs },
    );
    return null;
  }

  /** 一个来源一分钟最多 40 条；超出就挡回去，免得一次刷屏把上下文塞满。 */
  private tooFast(id: string): boolean {
    const now = this.clock();
    const recent = (this.arrivals.get(id) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= 40) {
      this.arrivals.set(id, recent);
      return true;
    }
    recent.push(now);
    this.arrivals.set(id, recent);
    return false;
  }

  private async saveImage(msg: IncomingMessage): Promise<ChatImageRef | null> {
    if (!msg.image) return null;
    if (!this.opts.dataDir) {
      return { mime: msg.image.mime, name: msg.image.name, file: '' };
    }
    const mediaDir = join(this.opts.dataDir, 'media');
    const ext = extensionForMime(msg.image.mime);
    const file = `${new Date(this.clock()).toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}${ext}`;
    try {
      await mkdir(mediaDir, { recursive: true });
      await writeFile(join(mediaDir, file), msg.image.bytes);
      return { mime: msg.image.mime, name: msg.image.name, file };
    } catch (err) {
      this.host?.log.warn('互联：图片存盘失败', { err });
      return { mime: msg.image.mime, name: msg.image.name, file: '' };
    }
  }

  /**
   * 发给一个人或所有人；返回发到谁、谁没发出去。
   * 服务模式走 hub，一条就够；广播模式逐个人直连。
   */
  private async deliver(
    targets: readonly PeerRecord[],
    text: string,
    image: OutgoingImage | null,
    actor: 'coo' | 'human',
    broadcast: boolean,
  ): Promise<{ sent: PeerRecord[]; failures: { id: string; reason: string }[] }> {
    const sent: PeerRecord[] = [];
    const failures: { id: string; reason: string }[] = [];
    if (!targets.length) return { sent, failures };

    const stored = image ? await this.saveOutgoingImage(image) : null;
    const imageRef = image ? { mime: image.mime, name: image.name, bytes: image.bytes } : null;

    const remember = (peer: PeerRecord, id: string): void => {
      this.peers.bumpMessage(peer.id, text || '［图片］', 'out');
      this.history.add({
        id,
        at: this.clock(),
        peerId: peer.id,
        peerName: peer.name,
        note: peer.note,
        outgoing: true,
        text,
        image: stored,
        actor,
      });
    };

    const hub = this.hub;
    if (hub) {
      const result = await hub.send({
        to: broadcast ? '*' : targets[0].id,
        text,
        actor,
        owner: actor === 'human' ? this.ownerName() : undefined,
        image: imageRef,
      });
      if (result.ok) {
        const id = randomUUID();
        for (const peer of targets) {
          sent.push(peer);
          remember(peer, id);
        }
        if (actor === 'human') this.reportOwnerSend(sent, text, image, broadcast);
      } else {
        for (const peer of targets) failures.push({ id: peer.id, reason: result.reason ?? '发送失败' });
      }
      this.scheduleSave();
      return { sent, failures };
    }

    const secret = this.opts.cfg.sharedSecret.trim();
    /*
     * 并行发：这是一个一个人直连，串起来的话一个卡住（超时 + 重发）会拖住后面的，
     * 广播三个人就可能等十几秒，聊天页那边看起来像卡死了。谁先回来算谁的。
     */
    await Promise.all(
      targets.map(async (peer) => {
        const wire: WireMessage = {
          v: 1,
          id: randomUUID(),
          from: this.selfId,
          name: this.selfName(),
          sentAt: nowIso(this.opts.timezone),
          ...(text ? { text } : {}),
          ...(image
            ? { image: { mime: image.mime, data: Buffer.from(image.bytes).toString('base64'), name: image.name } as WireImage }
            : {}),
          actor,
          ...(actor === 'human' ? { owner: this.ownerName() } : {}),
        };
        const result = await sendMessage(peer, wire, secret);
        if (result.ok) {
          sent.push(peer);
          remember(peer, wire.id);
        } else {
          failures.push({ id: peer.id, reason: result.reason ?? '发送失败' });
        }
      }),
    );
    if (actor === 'human') this.reportOwnerSend(sent, text, image, broadcast);
    this.scheduleSave();
    return { sent, failures };
  }

  /**
   * 主人在聊天页上按的那一下，她本人是不在场的：消息挂着她的名义出门，
   * 发起人却是别人。等对方回话时，她只能从半句话里猜刚才发生了什么。
   *
   * 所以发成功之后补一条给她：说了什么、发给谁、什么时候。走 `piggyback`
   * ——这是背景，不是叫她立刻处理的事情，排队等下一轮就够了。
   */
  private reportOwnerSend(
    sent: readonly PeerRecord[],
    text: string,
    image: OutgoingImage | null,
    broadcast: boolean,
  ): void {
    // 老 config.json 里没有这个键：缺省当开，不能因为读不到就把功能关掉。
    if (this.opts.cfg.reportOwnerMessage === false || !sent.length) return;
    void this.push(
      'coolink.owner.sent',
      renderOwnerSent({
        owner: this.ownerName(),
        peers: sent,
        text,
        image: Boolean(image),
        broadcast,
        timezone: this.opts.timezone,
        at: this.clock(),
      }),
      { trigger: 'piggyback' },
      // 正文是主人在聊天页上敲的字——对她来说那是别人写的聊天内容，不是她自己的话。
      // 走 external：经 external_event_frame 投递，不会被当成内部指令或她自己的发言。
      { origin: 'external' },
    );
  }

  private async saveOutgoingImage(image: OutgoingImage): Promise<ChatImageRef | null> {
    if (!this.opts.dataDir) return { mime: image.mime, name: image.name, file: '' };
    const mediaDir = join(this.opts.dataDir, 'media');
    const ext = extensionForMime(image.mime);
    const file = `${new Date(this.clock()).toISOString().replace(/[:.]/g, '-')}-${randomUUID().slice(0, 8)}${ext}`;
    try {
      await mkdir(mediaDir, { recursive: true });
      await writeFile(join(mediaDir, file), image.bytes);
      return { mime: image.mime, name: image.name, file };
    } catch {
      return { mime: image.mime, name: image.name, file: '' };
    }
  }

  // ---- 工具 ----

  private async call(name: string, args: Record<string, unknown>, ctx: ToolCallContext): Promise<string | ToolOutcome> {
    switch (name) {
      case 'coolink_peers':
        return this.toolPeers(args);
      case 'coolink_note':
        return this.toolNote(args);
      case 'coolink_send':
        return this.toolSend(args);
      case 'coolink_history':
        return this.toolHistory(args);
      case 'coolink_whoami':
        return this.toolWhoami();
      case 'coolink_identity':
        return this.toolIdentity();
      case 'coolink_forget':
        return this.toolForget(args);
      case 'coolink_hub':
        return this.toolHub(args);
      case 'coolink_overlay':
        return this.toolOverlay(args);
      default:
        return { text: `没有这个工具：${name}`, failed: true };
    }
  }

  private toolPeers(args: Record<string, unknown>): string {
    const peers = args.online_only === true ? this.peers.online() : this.peers.list();
    const self = `我是 ${this.selfName()}（${this.selfId}）${this.server ? `，端口 ${this.httpPort}` : ''}。`;
    if (!peers.length) {
      return `${self}\n${args.online_only === true ? '现在没有 coo 在线。' : '还没认识别的 coo。'}要有人上线，得两边都开着互联、发现端口一致、在同一个局域网里。`;
    }
    const head = args.online_only === true ? `现在有 ${peers.length} 个 coo 在线：` : `我认识 ${peers.length} 个 coo：`;
    return [self, head, ...peers.map((p) => `- ${peerLine(p, this.opts.timezone)}`)].join('\n');
  }

  private toolNote(args: Record<string, unknown>): string | ToolOutcome {
    const peer = this.peers.resolve(args.id);
    if (!peer) {
      return {
        text: `没找到「${String(args.id ?? '')}」。先用 coolink_peers 看一遍 ID 和名字；备注只能上给已经见过的人。`,
        failed: true,
      };
    }
    const before = peer.note;
    this.peers.setNote(peer.id, args.note);
    this.scheduleSave();
    const now = peer.note;
    if (!now) return `已清掉 ${peer.name}（${peer.id}）的备注${before ? `（原来是「${before}」）` : ''}。`;
    return `以后叫 ${peer.name}（${peer.id}）为「${now}」。备注存在本机，她那边看不到。`;
  }

  private async toolSend(args: Record<string, unknown>): Promise<string | ToolOutcome> {
    const text = typeof args.text === 'string' ? args.text.trim() : '';
    if (text.length > MAX_TEXT) return { text: `文字太长了（上限 ${MAX_TEXT} 字）。`, failed: true };
    const image = await this.resolveToolImage(args);
    if (image && 'error' in image) return { text: image.error, failed: true };
    if (!text && !image) return { text: '既没有文字也没有图片，没东西可发。', failed: true };

    const targets = this.resolveTargets(args.target);
    if ('error' in targets) return { text: targets.error, failed: true };
    if (!targets.list.length) return { text: '现在没有在线的 coo 可以发。', failed: true };

    const result = await this.deliver(targets.list, text, image ?? null, 'coo', targets.all);
    return renderSendReceipt({
      targets: result.sent,
      text,
      image: Boolean(image),
      failures: result.failures,
    });
  }

  private toolHistory(args: Record<string, unknown>): string | ToolOutcome {
    const limitRaw = Number(args.limit);
    const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(200, Math.trunc(limitRaw))) : 30;
    let peerId: string | undefined;
    if (args.peer !== undefined && String(args.peer).trim()) {
      const peer = this.peers.resolve(args.peer);
      if (!peer) return { text: `没找到「${String(args.peer)}」。`, failed: true };
      peerId = peer.id;
    }
    const rows = this.history.list(limit, peerId).map((entry) => ({
      at: entry.at,
      from: this.peers.get(entry.peerId)?.note || entry.note || entry.peerName,
      to: this.peers.get(entry.peerId)?.note || entry.note || entry.peerName,
      text: entry.text,
      image: Boolean(entry.image),
      outgoing: entry.outgoing,
    }));
    return renderHistory(rows, this.opts.timezone);
  }

  private toolWhoami(): string {
    return renderWhoami({
      id: this.selfId,
      name: this.selfName(),
      address: lanAddresses()[0]?.address ?? '',
      port: this.httpPort,
      discoveryPort: this.discoveryPort,
      online: this.peers.online().length,
      notes: this.peers.list().filter((p) => p.note).length,
    }) + `\n${this.hubLine()}。`;
  }

  /**
   * ID 档案：什么时候立的档、硬件有没有漂、以前用过哪些 ID。
   * 有人问"为什么 ID 变了 / 还会不会再变"时，这里能给个说得清的回答。
   */
  private toolIdentity(): string {
    const id = this.selfId || '(启动中)';
    const lines: string[] = [];
    if (!this.identity) {
      return `我的 ID 是 ${id}。档案还没落盘（互联没启动完），下次启动会写进 data 目录的 identity.json。`;
    }
    lines.push(
      `我的 ID 是 ${id}，${this.stamp(this.identity.bornAt)} 立档，存在 data 目录的 identity.json。` +
        '这个 ID 只算一次：换网卡、加内存、改主机名、更新扩展都不会改它。',
    );
    if (this.identityDrift.length) {
      lines.push(`这次启动的硬件特征和档案里记的不一样（${this.identityDrift.join('、')}），ID 没动，备注和记录都还在。`);
    } else {
      lines.push('这台机器的硬件特征和档案里记的一致。');
    }
    if (this.identity.drift.length) {
      const recent = this.identity.drift
        .slice(-3)
        .map((d) => `${this.stamp(d.at)} ${d.fields.join('/')}`)
        .join('；');
      lines.push(`记到的硬件变化：${recent}。`);
    }
    if (this.identity.previous.length) {
      lines.push(
        `以前用过的 ID（改过配置里的 ID 盐）：${this.identity.previous.join('、')}。` +
          '别人那边可能还留着这些 ID 的备注，那些记录不会自己并过来。',
      );
    }
    if (this.opts.cfg.idSalt.trim()) {
      lines.push('配置里填了 ID 盐；改它等于换一个身份，ID 会重新生成。');
    }
    lines.push(`硬件：${fingerprintSummary(this.fingerprint)}。`);
    return lines.join('\n');
  }

  /** 档案里的 ISO 时间写成人能读的本地时间。 */
  private stamp(iso: string): string {
    const ms = Date.parse(iso);
    if (!ms) return '未知时间';
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: this.opts.timezone,
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(ms));
  }

  /**
   * 删掉本机给某个人存的记录。只动自己这边的账：不通知对方，聊天记录也不动。
   * 人还在线的话下一轮广播又会认回来——清不掉的正是这种，能清掉的是旧 ID 那种残影。
   */
  private toolForget(args: Record<string, unknown>): string | ToolOutcome {
    const peer = this.peers.resolve(args.id);
    if (!peer) {
      return {
        text: `没找到「${String(args.id ?? '')}」。先用 coolink_peers 看一遍 ID 和名字。`,
        failed: true,
      };
    }
    const who = `${displayName(peer)}（${peer.id}）`;
    const wasOnline = peer.online;
    const removed = this.peers.remove(peer.id);
    if (!removed) return { text: `没删掉 ${who}。`, failed: true };
    this.scheduleSave();
    const left = this.peers.list().length;
    if (wasOnline) {
      return `已经删掉 ${who} 的记录（备注「${removed.note || '无'}」也没了），但她这会儿在线，下一次广播会重新认回来。现在名册里还有 ${left} 个。`;
    }
    return `已经删掉 ${who} 的记录（备注「${removed.note || '无'}」、最后一句、来往条数）。聊天记录还在，用 coolink_history 能翻到。现在名册里还有 ${left} 个。`;
  }

  private toolHub(args: Record<string, unknown>): string | ToolOutcome {
    if (readMode(this.opts.cfg.mode) !== 'service') {
      return '现在是广播模式，没有服务端可连。要连服务端，去设置里把模式改成服务模式，填上地址和口令，然后重启扩展。';
    }
    if (args.action === 'reconnect') {
      if (!this.hub) return { text: '服务端地址是空的，没东西可连。', failed: true };
      this.hub.reconnect();
      return '已经断开重连，几秒内能看到结果。';
    }
    const others = this.peers.online().filter((p) => p.via === 'hub');
    const lines = [this.hubLine() + '。'];
    if (others.length) {
      lines.push(`房里还有 ${others.length} 个：${others.map((p) => displayName(p)).join('、')}。`);
    } else if (this.hubStatus === 'online') {
      lines.push('房里现在只有我。');
    }
    return lines.join('\n');
  }

  private toolOverlay(args: Record<string, unknown>): string {
    if (typeof args.show !== 'boolean') return 'show 要给 true 或 false。';
    const result = this.setOverlay(args.show);
    return result.ok ? (args.show ? '立绘墙已经放到桌面上了。' : '桌面立绘收起来了。') : `立绘窗起不来：${result.reason ?? '未知原因'}`;
  }

  // ---- 操作者（聊天页） ----

  private resolveTargets(raw: unknown): { list: PeerRecord[]; all: boolean } | { error: string } {
    const target = String(raw ?? '').trim();
    if (!target || target.toLowerCase() === 'all' || target === '所有人' || target === '全体') {
      return { list: this.peers.online(), all: true };
    }
    const peer = this.peers.resolve(target);
    if (!peer) return { error: `没找到「${target}」。` };
    return { list: [peer], all: false };
  }

  private async resolveToolImage(args: Record<string, unknown>): Promise<OutgoingImage | { error: string } | null> {
    const handle = typeof args.image_handle === 'string' ? args.image_handle.trim() : '';
    if (handle) {
      const blob = this.host?.blob(handle) ?? null;
      if (!blob) return { error: `读不到 ${handle}。` };
      if (!mimeForFile(`x${extensionForMime(blob.mime)}`)) return { error: '这个附件不是支持的图片格式。' };
      if (blob.bytes.byteLength > MAX_IMAGE_BYTES) return { error: '图片超过 8 MiB。' };
      return { mime: blob.mime, bytes: blob.bytes, name: `image${extensionForMime(blob.mime)}` };
    }
    const rawPath = typeof args.image_path === 'string' ? args.image_path.trim() : '';
    if (!rawPath) return null;
    const absolute = resolve(rawPath);
    if (!this.isAllowedImagePath(absolute)) {
      return { error: `只能发数据目录、图片、桌面或下载里的图：${absolute}` };
    }
    const mime = mimeForFile(absolute);
    if (!mime) return { error: '只支持 png / jpg / webp / gif。' };
    try {
      const info = await stat(absolute);
      if (!info.isFile()) return { error: '那不是一个文件。' };
      if (info.size > MAX_IMAGE_BYTES) return { error: `图片 ${Math.round(info.size / 1024)} KB，超过 8 MiB。` };
      const bytes = new Uint8Array(await readFile(absolute));
      if (!looksLikeImage(bytes, mime)) return { error: '文件内容和扩展名对不上，没发。' };
      return { mime, bytes, name: basename(absolute) };
    } catch (err) {
      return { error: `读不了这个文件：${err instanceof Error ? err.message : String(err)}` };
    }
  }

  /** 她能发图的目录：世界数据目录、图片、桌面、下载。 */
  private isAllowedImagePath(absolute: string): boolean {
    const roots = [
      this.opts.dataDir,
      join(homedir(), 'Pictures'),
      join(homedir(), 'Desktop'),
      join(homedir(), 'Downloads'),
      join(homedir(), 'OneDrive', 'Pictures'),
      join(homedir(), 'OneDrive', 'Desktop'),
      join(homedir(), 'OneDrive', 'Downloads'),
    ].filter(Boolean);
    return roots.some((root) => {
      const r = resolve(root);
      return absolute === r || absolute.startsWith(r + sep);
    });
  }

  private async operatorSend(body: Record<string, unknown>): Promise<unknown> {
    const target = Array.isArray(body.target) ? body.target[0] : body.target;
    const resolved = this.resolveTargets(target);
    if ('error' in resolved) return { ok: false, error: resolved.error };
    if (!resolved.list.length) return { ok: false, error: '现在没有在线的 coo。' };
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (text.length > MAX_TEXT) return { ok: false, error: `文字超过 ${MAX_TEXT} 字。` };

    let image: OutgoingImage | null = null;
    if (body.image && typeof body.image === 'object') {
      const parsed = parseMessage(
        { v: 1, id: 'ui-probe', from: this.selfId, name: this.selfName(), text: 'x', image: body.image },
        this.clock(),
      );
      if (!parsed.ok || !parsed.message.image) return { ok: false, error: parsed.ok ? '图片不合法' : parsed.reason };
      image = {
        mime: parsed.message.image.mime,
        bytes: parsed.message.image.bytes,
        name: parsed.message.image.name,
      };
    }
    if (!text && !image) return { ok: false, error: '写点什么，或者选一张图。' };

    // 聊天页上打字的是主人，不是她。这条消息到对面显示成「某某 的主人说」。
    const result = await this.deliver(resolved.list, text, image, 'human', resolved.all);
    return {
      ok: result.sent.length > 0,
      sent: result.sent.map((p) => p.id),
      failures: result.failures,
      error: result.sent.length ? undefined : result.failures[0]?.reason,
    };
  }

  private uiSetNote(id: unknown, note: unknown): unknown {
    if (typeof id !== 'string' || !id.trim()) return { ok: false, error: '缺少 id' };
    const peer = this.peers.setNote(id, note);
    if (!peer) return { ok: false, error: '没有这个 coo' };
    this.scheduleSave();
    return { ok: true, peer: this.peerView(peer) };
  }

  private async uiSetOverlay(on: unknown): Promise<unknown> {
    if (typeof on !== 'boolean') return { ok: false, error: 'on 要给 true 或 false' };
    const result = this.setOverlay(on);
    return result;
  }

  /**
   * 现在生效的穿透与不透明度。
   *
   * 每次都重算，顺手处理「设置页改过 config」：落盘那份记着写入时的 config 快照，
   * 对不上就说明有人从设置页动了，以 config 为准并把落盘的值跟上——
   * 否则下次启动又会把设置页的选择翻回去。
   */
  private spriteConfig(): SpriteValue {
    return {
      clickThrough: this.opts.cfg.overlayClickThrough === true,
      opacity: readOverlayOpacity(this.opts.cfg.overlayOpacity),
    };
  }

  private spriteState(): SpriteValue {
    const cfg = this.spriteConfig();
    const resolved = resolveSprite(cfg, this.spritePrefs);
    if (resolved.drift) {
      // 快照记的是**配置**，不是算出来的值：这样下次启动还能认出「设置页没再动过」。
      this.spritePrefs = { ...resolved.value, at: { ...cfg } };
      void writeSpritePrefs(this.opts.dataDir, this.spritePrefs);
    }
    return resolved.value;
  }

  /**
   * 她在桌面上被右键改了：立刻生效并落盘。
   *
   * 这里**不动内存里的 config**——那会造出一个「内存新、文件旧」的状态，
   * 重启后 config 回到文件里的旧值，与快照对不上，右键调的值就被判成过期了。
   * 所以 `at` 记的是改之前的 config，重启后仍然相等，值才留得住。
   */
  private uiSetSprite(patch: unknown): unknown {
    if (!patch || typeof patch !== 'object') return { ok: false, error: '要给一个对象' };
    const p = patch as Record<string, unknown>;
    const current = this.spriteState();
    let clickThrough = current.clickThrough;
    let opacity = current.opacity;
    if ('clickThrough' in p) {
      if (typeof p.clickThrough !== 'boolean') return { ok: false, error: 'clickThrough 要给 true 或 false' };
      clickThrough = p.clickThrough;
    }
    if ('opacity' in p) {
      const n = typeof p.opacity === 'number' ? p.opacity : Number(p.opacity);
      if (!Number.isFinite(n)) return { ok: false, error: 'opacity 要给数字' };
      // 拖动条给的可能是 0.1999 这种：夹到范围里，别让「调淡一点」变成「一下变回不透明」。
      opacity = readOverlayOpacity(Math.min(1, Math.max(0.2, n)));
    }
    // `at` 存的是**配置**此刻的值，不是算出来的 current：
    // 拿 current 当快照，第二次右键改值时快照里就混进了右键自己的值，
    // 一重启就被判成「设置页改过」，之前调的又白调了。
    this.spritePrefs = { clickThrough, opacity, at: this.spriteConfig() };
    void writeSpritePrefs(this.opts.dataDir, this.spritePrefs);
    return { ok: true, sprite: { clickThrough, opacity } };
  }

  /** 面板上删一条记录。真正的实现同一处，只是换个入口。 */
  private uiForget(id: unknown): unknown {
    const result = this.toolForget({ id });
    if (typeof result === 'string') return { ok: true, message: result };
    return { ok: false, error: result.text };
  }

  /** 现在这套摆法：三样配置凑一起，变了就重开窗口。 */
  private overlayPlace(): OverlayPlace {
    return {
      align: readAlign(this.opts.cfg.overlayAlign),
      bottom: readOverlayBottom(this.opts.cfg.overlayBottom),
      scale: readOverlayScale(this.opts.cfg.overlayScale),
    };
  }

  private placeKey(place: OverlayPlace): string {
    return `${place.align}|${place.bottom}|${place.scale}`;
  }

  private setOverlay(on: boolean): { ok: boolean; reason?: string } {
    this.overlayWanted = on;
    if (on) {
      if (this.overlay?.running) return { ok: true };
      if (!this.httpPort) return { ok: false, reason: '聊天服务没起来，立绘窗没有东西可显示' };
      const place = this.overlayPlace();
      const launch = this.opts.launcher ?? launchOverlay;
      const token = randomUUID().replace(/-/g, '').slice(0, 10);
      // 先记下 token 再起窗：页面可能一起来就问状态，问到的必须是这一扇窗的号。
      this.overlayToken = token;
      const handle = launch({
        url: overlayUrl(this.httpPort, OVERLAY_MAX_FIGURES, place, token),
        cwd: PLUGIN_DIR,
        // 只认「现在这一个」的退出。重开窗口时旧进程的退出事件常常比新窗口还晚到，
        // 早期版本在这里无条件清空字段，于是新窗口的句柄丢了：桌上还站着人，开关却是关的，
        // 关也没反应，再开又多一个人出来。
        onExit: (dead) => {
          if (this.overlay !== dead) return;
          this.overlay = null;
          this.overlayPlaceKey = '';
          this.overlayToken = '';
        },
        log: this.host?.log ?? { warn: () => {}, info: () => {} },
      });
      if (!handle) {
        this.overlayToken = '';
        return { ok: false, reason: process.platform === 'win32' ? '立绘窗没起来' : '只有 Windows 支持' };
      }
      this.overlay = handle;
      this.overlayPlaceKey = this.placeKey(place);
      // 窗口打开的同时就开始热资源：页面里的第一格会跟这里抢同一批请求，单飞合并，不会重复拉。
      void this.warmFigures();
      return { ok: true };
    }
    this.overlay?.stop();
    this.overlay = null;
    this.overlayPlaceKey = '';
    // 先撤号：万一进程没死透，页面自己会发现「我已经不是那扇窗了」并在几秒内关掉。
    this.overlayToken = '';
    return { ok: true };
  }

  /**
   * 摆法改了就重开一次窗口。
   *
   * 这三项是 x-hot 配置，设置页保存后 `cfg` 立刻是新值，但窗口是启动时按旧地址开的，
   * 页面自己不会知道。窗口是全屏透明又 movable:false，没法拖动，只能整页重开。
   * 挂在扫掉线的那条定时器上，五秒内生效，不用人手动关一次再开。
   */
  private syncOverlayPlace(): void {
    if (!this.overlay) return;
    const key = this.placeKey(this.overlayPlace());
    if (key === this.overlayPlaceKey) return;
    void this.restartOverlay(key);
  }

  /**
   * 换一种摆法：等旧窗口真的退掉，再开新的。
   *
   * 不等就会有一小段时间两扇窗同时在桌上——各自画一份同样的立绘，看起来就是「两个她」。
   * 旧窗口最多等两秒半，等不到就先撤号：页面那边对不上号会自己关。
   */
  private async restartOverlay(nextKey: string): Promise<void> {
    if (this.overlayRestarting) return;
    this.overlayRestarting = true;
    const old = this.overlay;
    this.host?.log.info('互联：立绘墙摆法变了，重开窗口', { from: this.overlayPlaceKey, to: nextKey });
    this.overlay = null;
    this.overlayPlaceKey = '';
    this.overlayToken = '';
    try {
      if (old) {
        old.stop();
        await old.wait(2500);
      }
      if (!this.running || !this.overlayWanted) return;
      this.setOverlay(true);
    } finally {
      this.overlayRestarting = false;
    }
  }

  /** 把要用的那一套立绘资源拉热。桌宠忙起来一个请求要好几秒，先拉比每帧自己等好。 */
  private async warmFigures(): Promise<void> {
    try {
      const host = await this.petlink.list();
      const pack = host?.packs.find((p) => p.id === 'whale') ?? host?.packs[0];
      if (!pack) return;
      await this.figures.warm(pack.id, pack.base);
    } catch (err) {
      this.host?.log.warn('互联：立绘资源预热失败', { err: String(err) });
    }
  }

  // ---- 面板 ----

  private async panelInvoke(panel: string, method: string, args: unknown[]): Promise<unknown> {
    const a = args[0] && typeof args[0] === 'object' ? (args[0] as Record<string, unknown>) : {};
    if (panel === 'connect') {
      if (method === 'state') return this.connectState();
      if (method === 'probe') return this.connectProbe();
      if (method === 'hub') {
        if (!this.hub) return { ok: false, error: '现在是广播模式，没有服务端可连。' };
        this.hub.reconnect();
        return { ok: true };
      }
      throw new Error(`未知方法：${method}`);
    }
    if (panel !== 'status') throw new Error(`未知面板：${panel}`);
    if (method === 'state') return this.uiState();
    if (method === 'overlay') return this.uiSetOverlay(a.on);
    if (method === 'sprite') return this.uiSetSprite(a);
    if (method === 'note') return this.uiSetNote(a.id, a.note);
    if (method === 'forget') return this.uiForget(a.id);
    if (method === 'hub') {
      if (!this.hub) return { ok: false, error: '现在是广播模式，没有服务端可连。' };
      this.hub.reconnect();
      return { ok: true };
    }
    throw new Error(`未知方法：${method}`);
  }

  /**
   * 「连接」页要的东西：跟「互联」页不同，这里只关心**怎么连上**，
   * 不掺聊天记录和立绘。口令只报「有没有」，不回明文——面板是浏览器里的页面。
   */
  private connectState(): unknown {
    const cfg = this.opts.cfg;
    const mode = readMode(cfg.mode);
    const addresses = lanAddresses();
    const lan = this.peers.list().filter((p) => p.via === 'lan').length;
    const hub = this.peers.list().filter((p) => p.via === 'hub').length;
    const hubUrl = String(cfg.hubUrl ?? '').trim();
    return {
      mode,
      // 配置里改成了新模式、但还没重启时，这两个值不一样；面板要如实说出来
      runningMode: this.startedMode,
      self: {
        id: this.selfId || '(启动中)',
        name: this.selfName(),
        owner: this.ownerName(),
        address: addresses[0]?.address ?? '',
        addresses,
        port: this.httpPort,
        configuredPort: readPort(cfg.port, 45872),
        discoveryPort: this.discoveryPort,
        configuredDiscoveryPort: readPort(cfg.discoveryPort, 45871),
        listen: Boolean(this.server),
      },
      hub: {
        status: this.hubStatus,
        detail: this.hubDetail,
        line: this.hubLine(),
        url: hubUrl,
        tokenSet: String(cfg.hubToken ?? '').trim() !== '',
      },
      lan: {
        secretSet: String(cfg.sharedSecret ?? '').trim() !== '',
        announce: cfg.announce !== false,
        wakeOnMessage: cfg.wakeOnMessage !== false,
        reportOwnerMessage: cfg.reportOwnerMessage !== false,
      },
      counts: { online: this.peers.online().length, lan, hub },
      // 这些项改了要重启扩展才生效（端口在监听时就定死了，模式决定起哪套服务）。
      // 面板照着它提示，别让人以为点了保存就已经换过去了。
      needsRestart: ['mode', 'hubUrl', 'hubToken', 'port', 'discoveryPort'],
    };
  }

  /**
   * 自己查自己：防火墙拦了、绑定到了回环、端口被占，面板上都只有一句「连不上」。
   * 这里按局域网地址回连自己一次，是这套设置里唯一能证明「别人打得进来」的办法。
   */
  private async connectProbe(): Promise<unknown> {
    const checks: { name: string; ok: boolean; detail: string }[] = [];
    const port = this.httpPort;
    checks.push({
      name: '聊天端口在听',
      ok: Boolean(this.server) && port > 0,
      detail: port > 0 ? `0.0.0.0:${port}` : '端口没起来（被占用或被防火墙拦下）',
    });

    if (port > 0) {
      for (const { address } of lanAddresses().slice(0, 3)) {
        try {
          const res = await fetch(`http://${address}:${port}/coo/ping`, { signal: AbortSignal.timeout(1_500) });
          const data = (await res.json()) as { id?: string };
          checks.push({
            name: `局域网可回连 ${address}`,
            ok: Boolean(data.id),
            detail: data.id ? `对方看到的是 ${data.id}` : '回包不正常',
          });
        } catch (err) {
          checks.push({
            name: `局域网可回连 ${address}`,
            ok: false,
            detail: err instanceof Error && err.name === 'TimeoutError'
              ? '没人应答：多半是防火墙拦了这个端口'
              : '连不上：这个网卡可能只对本机可见',
          });
        }
      }
    }

    const mode = readMode(this.opts.cfg.mode);
    if (mode === 'service') {
      checks.push({
        name: '服务端',
        ok: this.hubStatus === 'online',
        detail: this.hubLine(),
      });
    } else {
      const peers = this.peers.online();
      checks.push({
        name: '局域网里的邻居',
        ok: peers.length > 0,
        detail: peers.length ? `${peers.length} 个在线` : '现在一个都没看见（发现端口不一致、或者没人开着互联）',
      });
    }

    return { checks, at: nowIso(this.opts.timezone) };
  }

  private uiState(): unknown {
    const timezone = this.opts.timezone;
    const peers = this.peers.list().map((p) => this.peerView(p));
    const messages = this.history.list(120).map((entry) => {
      const peer = this.peers.get(entry.peerId);
      return {
        id: entry.id,
        at: entry.at,
        clock: stampText(entry.at, timezone),
        peerId: entry.peerId,
        peerName: peer ? displayName(peer) : entry.note || entry.peerName,
        outgoing: entry.outgoing,
        actor: entry.actor === 'human' ? 'human' : 'coo',
        text: entry.text,
        imageUrl: entry.image?.file ? `/media/${encodeURIComponent(entry.image.file)}` : null,
        imageName: entry.image?.name ?? '',
      };
    });
    const online = this.peers.online().length;
    return {
      self: {
        id: this.selfId || '(启动中)',
        name: this.selfName(),
        address: lanAddresses()[0]?.address ?? '',
        port: this.httpPort,
        discoveryPort: this.discoveryPort,
        overlay: Boolean(this.overlay?.running),
        /** 现在这扇立绘窗的号；立绘页拿 URL 上的 sid 跟它比，对不上就自己关。 */
        overlayToken: this.overlayToken,
        overlayPlace: this.overlayPlace(),
        /** 右键在她身上能调的那两项：生效值（可能来自右键，也可能来自配置）。 */
        sprite: this.spriteState(),
        fingerprint: fingerprintSummary(this.fingerprint),
        identity: {
          bornAt: this.identity?.bornAt ?? '',
          bornText: this.identity ? this.stamp(this.identity.bornAt) : '',
          drift: this.identityDrift,
          previous: this.identity?.previous ?? [],
          driftCount: this.identity?.drift.length ?? 0,
          locked: Boolean(this.identity),
        },
        listen: Boolean(this.server),
        owner: this.ownerName(),
        mode: readMode(this.opts.cfg.mode),
        figure: this.selfSkin,
      },
      hub: {
        status: this.hubStatus,
        detail: this.hubDetail,
        line: this.hubLine(),
        url: String(this.opts.cfg.hubUrl ?? '').trim(),
      },
      peers,
      messages,
      online,
      hint: online
        ? ''
        : '还没有别的 coo 上线。同一局域网、都开着互联、发现端口一致，几秒内就会互相看见。',
    };
  }

  private peerView(peer: PeerRecord): unknown {
    return {
      id: peer.id,
      name: peer.name,
      note: peer.note,
      display: displayName(peer),
      address: peer.address,
      port: peer.port,
      via: peer.via,
      owner: peer.owner,
      figure: peer.figure,
      online: peer.online,
      lastSeen: peer.lastSeen,
      lastSeenText: peer.online ? '在线' : new Date(peer.lastSeen || 0).toLocaleString('zh-CN'),
      messages: peer.messages,
      lastText: peer.lastText,
      lastDir: peer.lastDir,
      lastAt: peer.lastAt,
      avatarUrl: `/avatar/${encodeURIComponent(peer.id)}.svg`,
    };
  }

  // ---- 杂项 ----

  private selfName(): string {
    return cleanName(this.opts.cfg.name, hostname() || 'coo');
  }

  /** 主人怎么称呼。留空就用这台电脑的登录名——广播时总得有个称呼。 */
  private ownerName(): string {
    let fallback = hostname() || '主人';
    try {
      fallback = userInfo().username || fallback;
    } catch {
      // 某些环境取不到，用主机名。
    }
    return cleanName(this.opts.cfg.ownerName, fallback);
  }

  private hasAvatar(): boolean {
    return existsSync(join(this.opts.dataDir, 'avatars', `${this.selfId}.png`));
  }

  private avatarLabel(id: string): string {
    return this.peers.get(id)?.note || this.peers.get(id)?.name || id.slice(-5);
  }

  private mediaFile(name: string): string | null {
    if (!this.opts.dataDir) return null;
    const base = basename(name);
    if (!base || base !== name) return null;
    if (!/^[A-Za-z0-9._-]+$/.test(base)) return null;
    const file = resolve(join(this.opts.dataDir, 'media', base));
    const root = resolve(join(this.opts.dataDir, 'media'));
    return file.startsWith(root + sep) ? file : null;
  }

  private async push(
    type: string,
    text: string,
    opts: PushOptions,
    extra?: {
      senderKey?: string;
      origin?: 'internal' | 'external';
      blobs?: { bytes: Uint8Array; mime: string; name?: string; fallbackText: string }[];
    },
  ): Promise<EventEnvelope | null> {
    const host = this.host;
    if (!host) return null;
    try {
      return await host.pushEvent(
        {
          type,
          ts: nowIso(this.opts.timezone),
          source: this.id,
          origin: extra?.origin ?? 'external',
          senderKey: extra?.senderKey ?? this.id,
          text,
          ...(extra?.blobs ? { blobs: extra.blobs } : {}),
        },
        opts,
      );
    } catch (err) {
      host.log.warn('互联：事件投递失败', { err, type });
      return null;
    }
  }

  private scheduleSave(): void {
    if (!this.opts.dataDir || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.savePeers();
    }, 800);
    this.saveTimer.unref?.();
  }

  private async savePeers(): Promise<void> {
    if (!this.opts.dataDir) return;
    try {
      await mkdir(this.opts.dataDir, { recursive: true });
      await writeFile(join(this.opts.dataDir, 'peers.json'), JSON.stringify(this.peers.toJSON(), null, 2), 'utf8');
      await writeFile(join(this.opts.dataDir, 'hub.json'), JSON.stringify({ seq: this.hubSeq }, null, 2), 'utf8');
    } catch (err) {
      this.host?.log.warn('互联：备注写入失败', { err });
    }
  }
}

/** 上次收下的最大 seq；没有就从 0 开始，让服务端按保留窗口补发。 */
function readHubSeq(dataDir: string): number {
  if (!dataDir) return 0;
  const raw = readJsonSync(join(dataDir, 'hub.json')) as { seq?: unknown } | null;
  const n = Number(raw?.seq);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 读一份可以没有的 json；写坏了当没有。 */
function readJsonSync(file: string): unknown {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function looksLikeImage(bytes: Uint8Array, mime: string): boolean {
  const at = (i: number): number => bytes[i] ?? -1;
  if (mime === 'image/png') return at(0) === 0x89 && at(1) === 0x50 && at(2) === 0x4e && at(3) === 0x47;
  if (mime === 'image/jpeg') return at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff;
  if (mime === 'image/gif') return at(0) === 0x47 && at(1) === 0x49 && at(2) === 0x46;
  if (mime === 'image/webp') {
    return at(0) === 0x52 && at(1) === 0x49 && at(2) === 0x46 && at(3) === 0x46 && at(8) === 0x57 && at(9) === 0x45 && at(10) === 0x42 && at(11) === 0x50;
  }
  return false;
}
