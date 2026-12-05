import type { ConfigGroup } from 'cortico/core/types.ts';

/** 两种客户端模式。广播模式人人都是房主；服务模式连一个统一的 hub。 */
export type CoolinkMode = 'broadcast' | 'service';

/** 立绘墙贴在工作区哪一边。 */
export type OverlayAlign = 'left' | 'center' | 'right';

export function readMode(raw: unknown): CoolinkMode {
  return raw === 'service' ? 'service' : 'broadcast';
}

export function readAlign(raw: unknown): OverlayAlign {
  return raw === 'left' || raw === 'right' ? raw : 'center';
}

/**
 * 立绘缩放：1 表示 256 单位的画布正好 256 像素。
 * 太小看不清，太大就没了走动的余地——格子宽度减去身位才是她能走的距离。
 */
export const OVERLAY_SCALE_DEFAULT = 0.62;
export const OVERLAY_SCALE_MIN = 0.3;
export const OVERLAY_SCALE_MAX = 1.2;

export function readOverlayScale(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(n) || n < OVERLAY_SCALE_MIN || n > OVERLAY_SCALE_MAX) return OVERLAY_SCALE_DEFAULT;
  return Math.round(n * 100) / 100;
}

/**
 * 立绘的不透明度：1 是原样，越低越淡。
 *
 * 下限给 0.2 而不是 0：调到全透明等于「人还在、你看不见」，右键也点不到，
 * 只能回设置里捞回来——那种状态没有用，只会有麻烦。
 */
export const OVERLAY_OPACITY_DEFAULT = 1;
export const OVERLAY_OPACITY_MIN = 0.2;

export function readOverlayOpacity(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(n) || n < OVERLAY_OPACITY_MIN || n > 1) return OVERLAY_OPACITY_DEFAULT;
  return Math.round(n * 100) / 100;
}

/** 立绘墙离工作区底边多少像素：避开任务栏、Dock、或者底下那排图标。 */
export function readOverlayBottom(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isFinite(n) || n < 0 || n > 800) return 0;
  return Math.round(n);
}

/**
 * config.json 的 worlds.coolink 段。键扁平，WebUI 的配置接口写不了对象。
 * 这里读的是活引用，除端口（监听时定下）外都可以在运行中改。
 */
export interface CoolinkConfigSection {
  enabled: boolean;
  /** 自己对外显示的名字；空串用主机名。 */
  name: string;
  /** 主人怎么称呼。主人广播时用这个名字。 */
  ownerName: string;
  /** 客户端模式：广播（人人都是房主）或服务（连统一服务端）。 */
  mode: CoolinkMode;
  /** 服务模式的地址，形如 ws://192.168.1.42:45880/v1/socket。 */
  hubUrl: string;
  /** 服务模式的共享口令，要和 hub 上的一致。 */
  hubToken: string;
  /** 拼进 ID 的盐。硬件完全相同的两台虚拟机靠它分开。 */
  idSalt: string;
  /** 发现用的 UDP 端口，同一局域网里的 coo 必须一致。 */
  discoveryPort: number;
  /** 聊天服务的 HTTP 端口；被占用时从它开始向后找。 */
  port: number;
  /** 周期广播自己的存在。关掉就只能连已经见过的人。 */
  announce: boolean;
  /** 收到消息就叫醒她；关着只排队。 */
  wakeOnMessage: boolean;
  /** 主人在聊天页上以她的名义发出去的消息，也告诉她一声；关着她就只知道别人回了什么。 */
  reportOwnerMessage: boolean;
  /** 启动时把立绘浮到桌面上。 */
  autoOverlay: boolean;
  /** 立绘墙贴左、居中还是贴右。 */
  overlayAlign: OverlayAlign;
  /** 立绘墙离工作区底边多少像素。 */
  overlayBottom: number;
  /** 立绘缩放。 */
  overlayScale: number;
  /**
   * 立绘窗彻底穿透：开着时鼠标永远落到桌面上，连她也点不到。
   * 关着是「经过她才借」——光标落在她身上，这一页才向窗口要鼠标。
   */
  overlayClickThrough: boolean;
  /** 立绘不透明度，1 是原样。 */
  overlayOpacity: number;
  /** 非空时，消息必须带同一个口令；两台口令不同的 coo 互相看得到、说不上话。 */
  sharedSecret: string;
  /** 保留多少条聊天记录。 */
  historyLimit: number;
}

export const COOLINK_DEFAULTS: CoolinkConfigSection = {
  enabled: false,
  name: '',
  ownerName: '',
  mode: 'broadcast',
  hubUrl: '',
  hubToken: '',
  idSalt: '',
  discoveryPort: 45871,
  port: 45872,
  announce: true,
  wakeOnMessage: true,
  reportOwnerMessage: true,
  autoOverlay: false,
  overlayAlign: 'center',
  overlayBottom: 0,
  overlayScale: OVERLAY_SCALE_DEFAULT,
  overlayClickThrough: false,
  overlayOpacity: OVERLAY_OPACITY_DEFAULT,
  sharedSecret: '',
  historyLimit: 300,
};

export const COOLINK_CONFIG_GROUP: ConfigGroup = {
  id: 'world:coolink',
  owner: 'world:coolink',
  schema: {
    type: 'object',
    title: '互联',
    description: '让装了它的 coo 互相看见、互相说话。广播模式：同一局域网、发现端口一致即可直连。服务模式：都连同一个服务端，由它转发。',
    properties: {
      'worlds.coolink.name': {
        type: 'string',
        title: '我的名字',
        description: '别人看到的名字。留空就用这台电脑的主机名。',
        'x-hot': true,
      },
      'worlds.coolink.ownerName': {
        type: 'string',
        title: '主人称呼',
        description: '你在这台 Coo 里的称呼。主人广播时，别人会看到「这个称呼 的主人说：…」。留空就用主机名。',
        'x-hot': true,
      },
      'worlds.coolink.mode': {
        type: 'string',
        title: '客户端模式',
        description: '广播：局域网里人人都是房主，互相发现、直连。服务：连一个统一的服务端，由它转发。两种模式的消息格式一样。',
        enum: ['broadcast', 'service'],
        'x-hot': false,
      },
      'worlds.coolink.hubUrl': {
        type: 'string',
        title: '服务端地址',
        description: '服务模式必填，形如 ws://192.168.1.42:45880/v1/socket。填了地址但模式还是广播时不起作用。',
        'x-hot': false,
      },
      'worlds.coolink.hubToken': {
        type: 'string',
        title: '服务端口令',
        description: '服务端的共享口令，要和服务端 config.json 里的 token 完全一样。改了要重启扩展。',
        'x-hot': false,
        'x-warning': true,
      },
      'worlds.coolink.idSalt': {
        type: 'string',
        title: 'ID 盐',
        description: 'ID 第一次启动时按硬件特征算出，之后锁在数据目录的 identity.json 里——换网卡、加内存、改主机名、升级扩展都不会变。这个盐是唯一能让 ID 变的开关：填上去等于换一个新身份；硬件完全相同的虚拟机也靠它区分。',
        'x-hot': false,
      },
      'worlds.coolink.discoveryPort': {
        type: 'integer',
        title: '发现端口（UDP）',
        description: '同一局域网里的 coo 必须填一样的数。改了要重启扩展。',
        minimum: 1024,
        maximum: 65535,
        'x-hot': false,
      },
      'worlds.coolink.port': {
        type: 'integer',
        title: '聊天端口（HTTP）',
        description: '接受消息的端口。被占用时自动向后找。改了要重启扩展。',
        minimum: 1024,
        maximum: 65535,
        'x-hot': false,
      },
      'worlds.coolink.announce': {
        type: 'boolean',
        title: '广播自己的存在',
        description: '每隔几秒在局域网里喊一声，别人才能发现你。关掉后只能收到主动找上来的人。',
        'x-hot': true,
      },
      'worlds.coolink.wakeOnMessage': {
        type: 'boolean',
        title: '收到消息就叫醒她',
        description: '开着时来消息立刻递给她；关着时只排队，等她下次活动时一并看到。',
        'x-hot': true,
      },
      'worlds.coolink.reportOwnerMessage': {
        type: 'boolean',
        title: '上报主人消息',
        description:
          '主人在聊天页上以她的名义发出去的话，也递给她看一眼——不然对方回话时她不知道前因。开着不影响发送，只是多一条「我已经替你说过这个了」。',
        'x-hot': true,
      },
      'worlds.coolink.autoOverlay': {
        type: 'boolean',
        title: '启动时把立绘放到桌面',
        description:
          '在桌面上放一层透明立绘，每个在线的 coo 一个会动的人，能在整块屏幕上自己走；鼠标能把她拎起来、甩出去。只在 Windows 上可用。',
        'x-hot': true,
      },
      'worlds.coolink.overlayAlign': {
        type: 'string',
        title: '立绘起手站哪边',
        description:
          '左、居中、还是贴右。她们能在整块屏幕上自己走，这只决定刚放下来时站在哪一片。改完几秒内立绘窗会自己重开。',
        enum: ['left', 'center', 'right'],
        'x-hot': true,
      },
      'worlds.coolink.overlayBottom': {
        type: 'integer',
        title: '立绘墙离底边（像素）',
        description: '离工作区底边多高。挡住任务栏或图标时往上抬，0 表示贴着底边。',
        minimum: 0,
        maximum: 800,
        'x-hot': true,
      },
      'worlds.coolink.overlayScale': {
        type: 'number',
        title: '立绘大小',
        description: '1 是原始大小，默认 0.62。她走的是整块屏幕，这一项只决定她多大。',
        minimum: OVERLAY_SCALE_MIN,
        maximum: OVERLAY_SCALE_MAX,
        'x-hot': true,
      },
      'worlds.coolink.overlayClickThrough': {
        type: 'boolean',
        title: '鼠标穿透立绘',
        description:
          '开着时鼠标永远落到桌面上，连她也点不到、拎不起来——想专心干活、不想被谁挡住时用。关着是「经过她才借鼠标」：光标落在她身上才接住，旁边照常点桌面。也可以在她的立绘上按右键，当场开关。',
        'x-hot': true,
      },
      'worlds.coolink.overlayOpacity': {
        type: 'number',
        title: '立绘不透明度',
        description: '1 是原样，越低越淡。调到太淡会看不清她的表情。也可以在她的立绘上按右键，当场拖。',
        minimum: OVERLAY_OPACITY_MIN,
        maximum: 1,
        'x-hot': true,
      },
      'worlds.coolink.sharedSecret': {
        type: 'string',
        title: '口令（广播模式）',
        description: '广播模式下填了就只收发同一口令的消息。留空表示局域网里谁都收。服务模式用上面的「服务端口令」，这个字段不参与。',
        'x-hot': true,
        'x-warning': true,
      },
      'worlds.coolink.historyLimit': {
        type: 'integer',
        title: '保留聊天条数',
        description: '聊天记录和 coo_history 能看到多少条。',
        minimum: 20,
        maximum: 5000,
        'x-hot': true,
      },
    },
  },
};

/** 端口读成合法整数；配置里可能被写成字符串或越界值。 */
export function readPort(raw: unknown, fallback: number): number {
  const n = typeof raw === 'number' ? raw : Number(String(raw ?? '').trim());
  if (!Number.isInteger(n) || n < 1024 || n > 65535) return fallback;
  return n;
}
