/**
 * 立绘墙：每个认识的 coo 一张会动的立绘。
 *
 * 画不是这边画的。桌宠插件里有一套 figure 运行时（沙箱帧 + 包自己的 figure.js），
 * 互联只做三件事：找到它、把它的帧铺成一个个格子、每帧喂时间。包和贴图都从它那儿来，
 * 这边一份都不复制（见 src/petlink.ts）。
 *
 * 拿不到桌宠、或者那个包它没有，就退回 SVG 头像——总比空白强。
 *
 * 这个文件是浏览器直接加载的，纯 JS，不要写类型注解。
 */

/**
 * 一格画布：`STAGE_UNIT` 是立绘包的坐标系，S 是 1 单位多少像素。
 *
 * 活动范围是桌宠那套身体自己算的：`minX = 104*S+8`，`maxX = W - 104*S - 8`
 * （104 是髋部中心，也就是身位的一半）。所以走道 = W - 208*S - 16。
 * 以前 W=210、S=0.9：210 - 187.2 - 16 = **6.8 像素**，看起来就是站着原地抖。
 * 现在 W 按身位的 1.9 倍给，S 默认 0.62：302 - 129 - 16 ≈ 157 像素，够她来回走。
 */
const STAGE_UNIT = 256;
const SCALE_MIN = 0.3;
const SCALE_MAX = 1.2;
const SCALE_DEFAULT = 0.62;
/** 一格的宽度是身位的几倍；多出来的部分全是走道。 */
const WALK_ROOM = 1.9;
/**
 * 兜底形象：DeepSeek 大肥鱼，女仆装。
 * 只在「对方没报立绘」或者「本地没有那套包/配色」时用，绝不按 ID 猜——
 * 猜错了就是把一个人的蓝鲸鱼画成别人的紫头发。
 */
const DEFAULT_FIGURE = 'whale';
const DEFAULT_SCHEME = 'deepseek-maid';
/** 状态刷新间隔。立绘本身是每帧自己在动，这里只管增减人。 */
const POLL_MS = 3000;
/**
 * 最多同时开几个真立绘。每帧都是一整套 WebGL 身体加贴图，桌宠那边一个请求要几百毫秒到几秒，
 * 一屏开十几个会把机器拖住、而且大部分帧半天才 ready。多出来的先用头像占位。
 * 没有显卡加速（虚拟机、驱动被拉黑）时走 SwiftShader，全靠 CPU。
 */
const MAX_FIGURES = Math.max(1, Number(new URLSearchParams(location.search).get('max')) || 4);

/**
 * 拎起来、抛出去、掉回来。
 *
 * 这些数字抄自桌宠的身体（`web/kit/body.js`）：重力 2300 像素/秒²，落地反弹留三成，
 * 撞到屏幕顶也只留三成。窗口本身是铺满工作区、`movable: false`、鼠标穿透的，动不了；
 * 能动的是格子在页面里挪——效果和她自己那扇窗一样：从最左边拖到最右边，往上一甩，飞起来再掉回去。
 *
 * 鼠标穿透要「借」：窗口平时把点击放给下面，只有光标落到她身上，这一页才通过 `petHost`
 * 向窗口要一下鼠标（租约 1.5 秒，光标每 100 毫秒上报一次，每次上报都续租）。
 */
const GRAVITY = 2300;
const BOUNCE = 0.3;
const FLOOR_FRICTION = 0.72;
const MAX_VX = 1800;
const MAX_VY = 1400;
/** 贴着左右边时至少留这么多像素在屏幕里。 */
const EDGE_PAD = 16;
const petHost = typeof window.petHost === 'object' && window.petHost ? window.petHost : null;

const params = new URLSearchParams(location.search);
const SCALE = Math.min(SCALE_MAX, Math.max(SCALE_MIN, Number(params.get('scale')) || SCALE_DEFAULT));
/** 舞台的像素高度；人和地面都按它算，不能和 CSS 的 --stage-h 对不上。 */
const STAGE_H = Math.round(STAGE_UNIT * SCALE);
/** 一格多宽：身位 + 走道。窗宽放不下时 flex 会换行，不改逻辑。 */
const CARD_W = Math.round(STAGE_H * WALK_ROOM);
/** 这一扇窗的号，由插件写在地址上；`/api/state` 里那个对不上就说明我不是当前那扇窗了。 */
const SID = params.get('sid') || '';
const ALIGN = params.get('align') === 'left' || params.get('align') === 'right' ? params.get('align') : 'center';
const BOTTOM = Math.max(0, Math.round(Number(params.get('bottom')) || 0));

/** 把算出来的尺寸交给 CSS：舞台高、格子宽、整排离底多高、贴哪边。 */
function applyPlace() {
  const root = document.documentElement.style;
  root.setProperty('--fig-scale', String(SCALE));
  root.setProperty('--card-w', `${CARD_W}px`);
  root.setProperty('--stage-h', `${STAGE_H}px`);
  root.setProperty('--wall-bottom', `${BOTTOM}px`);
  document.body.dataset.align = ALIGN;
}
applyPlace();

const wall = document.getElementById('wall');
const empty = document.getElementById('empty');
/** 桌面立绘窗要透明：`?bare=1` 去掉背景，浏览器里直接打开时留着。 */
if (new URLSearchParams(location.search).has('bare')) document.body.dataset.bare = '';

/** 一个 coo 的立绘：一帧一帧喂时间，直到它被移除。 */
class Sprite {
  constructor(peerId, host, pack, scheme, stage, card) {
    this.peerId = peerId;
    this.host = host;
    this.pack = pack;
    this.scheme = scheme;
    this.stage = stage;
    this.card = card;
    this.frame = null;
    this.ready = false;
    this.failed = false;
    this.cancelled = false;
    this.model = null;
    /** 帧报上来的身位：`box` 是她的外框，`hit` 是身上几个圆。光标命中判定用它。 */
    this.layout = null;
    /** 被拎着、或者还在空中：停帧，别让她在半空里散步。 */
    this.frozen = false;
    this.unheard = null;
  }

  /** 拿 model.json（跨源没有 CORS，由插件进程代取），建帧，握手。 */
  async start() {
    if (this.frame || this.cancelled) return;
    if (this.pack.model) {
      try {
        const res = await fetch(`/api/figure/model?pack=${encodeURIComponent(this.pack.id)}`);
        if (res.ok) this.model = await res.json();
      } catch {
        /* 拿不到就让包自己想办法，失败会走 error 分支 */
      }
    }

    // 桌宠的 HTTP 是单线程的，几套帧一起加载时它每个请求要几秒，超时给短了就是白等一轮；
    // 而一轮失败不等于这块地方永远画不出来，所以重试，重试之间错开一点让桌宠缓过来。
    let last = null;
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      if (this.cancelled) return;
      try {
        await this.once();
        this.ready = true;
        return;
      } catch (err) {
        last = err;
        this.frame?.remove();
        this.frame = null;
        // 帧自己说了原因（包加载不了、贴图缺了）就别再撞了，重试也一样。
        if (err && err.fatal) throw err;
        if (attempt < 3) await new Promise((r) => setTimeout(r, 900 * attempt));
      }
    }
    throw last ?? new Error('立绘帧起不来');
  }

  /** 起一帧，走到 `ready` 就回来。 */
  async once() {
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('scrolling', 'no');
    frame.setAttribute('aria-hidden', 'true');
    frame.tabIndex = -1;
    frame.src = `${this.host}/figure-frame`;
    this.frame = frame;
    this.stage.append(frame);

    // 帧每 tick 都会回一条 `frame`，里面带着她的身位和身上那几个命中圆。
    // 光标每 100 毫秒才报一次，靠这个才知道「鼠标压在她身上没有」。
    this.unheard?.();
    const onFrame = (e) => {
      if (e.source !== frame.contentWindow) return;
      const m = e.data ?? {};
      if (m.t === 'frame' && m.layout) this.layout = m.layout;
    };
    window.addEventListener('message', onFrame);
    this.unheard = () => window.removeEventListener('message', onFrame);

    await this.hear(frame, 'loaded', 20000);
    console.debug(`[coolink] ${this.peerId} frame loaded, init ${this.scheme}`);
    frame.contentWindow?.postMessage(
      {
        t: 'init',
        entry: new URL(this.pack.entry, new URL(this.pack.base, this.host)).href,
        export: this.pack.export,
        base: new URL(this.pack.base, this.host).href,
        model: this.model ?? undefined,
        scheme: this.scheme,
        start: { x: CARD_W / 2, facing: 1, enter: 'drop' },
        theme: 'dark',
        // W / H / floorY 都是像素，和桌宠自己传 innerWidth / innerHeight 一个量纲。
        // W 就是走道：给窄了她只能在中间原地蹭。
        bounds: { W: CARD_W, H: STAGE_H, floorY: STAGE_H, S: SCALE },
        language: 'zh',
      },
      '*',
    );
    await this.hear(frame, 'ready', 25000);
    console.debug(`[coolink] ${this.peerId} ready (${this.scheme})`);
  }

  /** 等帧里的一类消息。`error` 一律当失败。 */
  hear(frame, want, ms) {
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
      };
      const onMessage = (e) => {
        if (e.source !== frame.contentWindow) return;
        const m = e.data ?? {};
        if (m.t === want) {
          cleanup();
          resolve();
        } else if (m.t === 'error') {
          cleanup();
          const err = new Error(String(m.message ?? '立绘帧报错'));
          // 帧自己说了原因，重试也是同一句。
          err.fatal = true;
          reject(err);
        }
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error(`立绘 ${want} 超时`));
      }, ms);
      window.addEventListener('message', onMessage);
    });
  }

  tick(dt) {
    if (this.ready && !this.frozen) this.frame?.contentWindow?.postMessage({ t: 'tick', dt }, '*');
  }

  /** 让她做个表情或动作（whale 包认识 happy / wave / jump 这些词）。 */
  do(word) {
    if (this.ready) this.frame?.contentWindow?.postMessage({ t: 'do', word }, '*');
  }

  dispose() {
    this.cancelled = true;
    this.ready = false;
    this.unheard?.();
    this.unheard = null;
    this.frame?.remove();
    this.frame = null;
  }
}

/** 一格里除了立绘还有名字、在线点、最后一句话。 */
class Card {
  constructor(peerId) {
    this.peerId = peerId;
    this.sprite = null;
    /** 立绘帧开失败过就别再试了，免得每 3 秒撞一次。 */
    this.figureFailed = false;
    this.signature = '';
    /** 落在哪一行：第一次被拎起来时记下她脚踩的高度，之后抛出去都掉回这条线。 */
    this.floorTop = null;
    this.left = 0;
    this.top = 0;
    /** 抛出去以后的速度；null 表示正踩在地上。 */
    this.flight = null;

    const el = document.createElement('div');
    el.className = 'coo';
    el.dataset.id = peerId;

    const stage = document.createElement('div');
    stage.className = 'stage';

    const plate = document.createElement('div');
    plate.className = 'plate';
    const who = document.createElement('div');
    who.className = 'who';
    const dot = document.createElement('span');
    dot.className = 'dot';
    const name = document.createElement('span');
    name.className = 'name';
    who.append(dot, name);
    const say = document.createElement('div');
    say.className = 'say';
    plate.append(who, say);

    const badge = document.createElement('div');
    badge.className = 'badge';

    el.append(stage, plate, badge);
    this.el = el;
    this.stage = stage;
    this.plate = plate;
    this.dot = dot;
    this.name = name;
    this.say = say;
    this.badge = badge;
  }

  /** 名字、备注、在线状态、最后一句话变了才动 DOM，免得每 3 秒重排一次。 */
  update(peer) {
    const name = String(peer.note || peer.display || peer.name || peer.id);
    const online = peer.online === true;
    const last = String(peer.lastText || '');
    const human = peer.lastActor === 'human';
    const sig = `${name}|${online}|${last}|${human}`;
    if (sig === this.signature) return;
    this.signature = sig;

    this.name.textContent = name;
    this.name.title = `${name}（${this.peerId}）`;
    this.el.classList.toggle('online', online);
    this.say.textContent = last || (online ? '在线' : '离线');
    this.say.classList.toggle('human', human);
    this.badge.textContent = this.peerId;
  }

  fail(reason) {
    this.el.classList.add('failed');
    this.el.title = reason;
    this.stage.querySelector('iframe')?.remove();
    this.frame = null;
    this.ready = false;
    // 立绘起不来也得有人形：退回 SVG 头像，至少看得出是谁。
    this.avatar();
  }

  /** 先放个头像占位：真立绘还没轮到、或者帧开不起来的时候，格子里也不会空着。 */
  avatar() {
    if (this.stage.querySelector('iframe') || this.stage.querySelector('img')) return;
    const img = document.createElement('img');
    img.src = `/avatar/${encodeURIComponent(this.peerId)}`;
    img.alt = '';
    img.style.cssText =
      `position:absolute;left:50%;bottom:0;width:${Math.round(STAGE_H * 0.6)}px;transform:translateX(-50%);opacity:.7`;
    this.stage.append(img);
  }

  /** 真立绘来了，把占位头像收掉。 */
  dropAvatar() {
    this.stage.querySelector('img')?.remove();
  }
}

/**
 * 这个人该画成什么样：用她自己报上来的那套（`peer.figure`）。
 *
 * `figure.scheme` 是桌宠里的写法，可能带服装（`deepseek-crew`），也可能只是配色（`deepseek`）。
 * 本地包没有这套配色、或者根本不是同一个包，就退回默认形象——宁可画成默认的大肥鱼，
 * 也不要随手挑一套别人的颜色顶上。
 */
function schemeFor(peer) {
  const figure = peer && typeof peer.figure === 'object' ? peer.figure : null;
  const wantedPack = figure && typeof figure.id === 'string' ? figure.id.trim() : '';
  const wanted = figure && typeof figure.scheme === 'string' ? figure.scheme.trim() : '';
  if (!pack || !wanted) return DEFAULT_SCHEME;
  if (wantedPack && wantedPack !== pack.id) return DEFAULT_SCHEME;

  const [tone, outfit] = wanted.split('-');
  const hasTone = pack.schemes.includes(tone);
  if (!hasTone) return DEFAULT_SCHEME;
  if (!outfit) return pack.outfits.includes('maid') ? `${tone}-maid` : tone;
  if (pack.outfits.includes(outfit)) return `${tone}-${outfit}`;
  return pack.outfits.includes('maid') ? `${tone}-maid` : tone;
}

const cards = new Map();
const sprites = new Map();
/** 等着开帧的立绘，一次只开一个。 */
const queue = [];
let pumping = false;
/** 这一页已经退休了：不再刷新、不再画人。 */
let retired = false;
let host = null;
let pack = null;

/** 正在被拎着的那一格；null 表示手是空的。 */
let held = null;
/** 光标压着的那一格。窗口的鼠标穿透就靠它决定要不要收回来。 */
let hovered = null;
/** 拎起来的先后顺序，后拎的压在上面。 */
let zTop = 0;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/** 鼠标走过的点，只留最近 110 毫秒：撒手时的速度就从这里算。 */
function sample(samples, x, y) {
  const t = performance.now();
  samples.push({ t, x, y });
  while (samples.length > 2 && t - samples[0].t > 110) samples.shift();
}

function speed(samples) {
  if (samples.length < 2) return { x: 0, y: 0 };
  const a = samples[0];
  const b = samples[samples.length - 1];
  const dt = Math.max(0.016, (b.t - a.t) / 1000);
  return { x: (b.x - a.x) / dt, y: (b.y - a.y) / dt };
}

/**
 * 光标是不是落在她身上。
 *
 * 真立绘的帧会报 `hit`（身上几个圆），按那个算才准——一格 300 像素宽，人只占中间一小条，
 * 整格都吃鼠标的话，点在她旁边两厘米也会把她拎起来，反而不好点桌面上的东西。
 * 帧还没起来（只有头像）时，退一步认舞台中下方那一块。
 */
function hitCard(card, x, y) {
  const el = card.el;
  if (!el.isConnected) return false;
  const box = el.getBoundingClientRect();
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) return false;

  // 名字牌也是她的：点牌子拎人不算怪事，比点不中强
  const plate = card.plate.getBoundingClientRect();
  if (x >= plate.left && x <= plate.right && y >= plate.top && y <= plate.bottom) return true;

  const stage = card.stage.getBoundingClientRect();
  const hits = card.sprite?.layout?.hit;
  if (Array.isArray(hits) && hits.length) {
    for (const c of hits) {
      if (Math.hypot(x - (stage.left + c.x), y - (stage.top + c.y)) <= c.r + 6) return true;
    }
    return false;
  }

  const w = stage.width * 0.5;
  const h = stage.height * 0.75;
  return (
    x > stage.left + (stage.width - w) / 2 &&
    x < stage.left + (stage.width + w) / 2 &&
    y > stage.top + stage.height - h &&
    y <= stage.bottom
  );
}

/**
 * 这一点下面是哪一格。人叠在一起时按「谁在上面」算：拎起来的 z-index 最高，
 * 没拎过的一律 0，同层按加入顺序（后来的在上面）。
 */
function cardUnder(x, y) {
  let best = null;
  let bestKey = -Infinity;
  let order = 0;
  for (const card of cards.values()) {
    order += 1;
    if (!hitCard(card, x, y)) continue;
    const key = (Number(card.el.style.zIndex) || 0) * 1e6 + order;
    if (key > bestKey) {
      bestKey = key;
      best = card;
    }
  }
  return best;
}

/**
 * 光标换了地方：更新「压着谁」。
 *
 * 只在结果变化时才碰窗口——鼠标移动一秒钟几十次，每次都过一遍 IPC 不划算；
 * 租约由每 100 毫秒一次的光标上报续（见 bindPointer）。
 */
function updateHover(x, y) {
  const hit = x == null || y == null ? null : cardUnder(x, y);
  if (hit !== hovered) {
    hovered?.el.classList.remove('hover');
    hovered = hit;
    hovered?.el.classList.add('hover');
    document.body.classList.toggle('over-coo', !!hit);
    petHost?.setInteractive?.(!!hit || !!held);
  }
  return hit;
}

function beginDrag(card, e) {
  if (held || e.button !== 0) return;
  const box = card.el.getBoundingClientRect();
  // 第一次拎：记下她脚踩的那条线；之后每次掉回来都落在这条线上
  if (card.floorTop == null || card.el.style.position !== 'fixed') card.floorTop = box.top;
  held = {
    card,
    pointerId: e.pointerId,
    grabX: e.clientX - box.left,
    grabY: e.clientY - box.top,
    samples: [{ t: performance.now(), x: e.clientX, y: e.clientY }],
  };
  card.left = box.left;
  card.top = box.top;
  card.flight = null;
  card.el.style.position = 'fixed';
  card.el.style.left = `${box.left}px`;
  card.el.style.top = `${box.top}px`;
  card.el.style.zIndex = String(++zTop);
  card.el.classList.add('held');
  card.el.classList.remove('air');
  if (card.sprite) card.sprite.frozen = true;
  if (hovered) {
    hovered.el.classList.remove('hover');
    hovered = null;
  }
  document.body.classList.add('holding');
  petHost?.setInteractive?.(true);
  try {
    card.el.setPointerCapture(e.pointerId);
  } catch {
    /* 不支持的浏览器：靠 window 上的 pointermove 也一样 */
  }
  e.preventDefault();
  e.stopPropagation();
}

function dragTo(e) {
  if (!held || (e.pointerId != null && e.pointerId !== held.pointerId)) return;
  const { card } = held;
  const w = card.el.offsetWidth || 0;
  const vw = window.innerWidth;
  const x = clamp(e.clientX - held.grabX, EDGE_PAD, Math.max(EDGE_PAD, vw - w - EDGE_PAD));
  // 往上随便拎，往下拎不出地板
  const y = clamp(e.clientY - held.grabY, 0, card.floorTop);
  sample(held.samples, e.clientX, e.clientY);
  card.left = x;
  card.top = y;
  card.el.style.left = `${x}px`;
  card.el.style.top = `${y}px`;
  // 拎着走的时候歪一点，像被提着后颈
  const v = speed(held.samples);
  card.stage.style.transform = `rotate(${clamp(v.x / 55, -9, 9).toFixed(1)}deg)`;
}

function endDrag(e) {
  if (!held) return;
  const { card, samples, pointerId } = held;
  const v = speed(samples);
  held = null;
  try {
    card.el.releasePointerCapture(pointerId);
  } catch {
    /* 已经放了 */
  }
  document.body.classList.remove('holding');
  card.el.classList.remove('held');
  card.el.classList.add('air');
  card.flight = {
    vx: clamp(v.x, -MAX_VX, MAX_VX),
    vy: clamp(v.y, -MAX_VY, MAX_VY),
  };
  if (e && e.clientX != null) updateHover(e.clientX, e.clientY);
  else petHost?.setInteractive?.(false);
}

/** 手被窗口抢走、或者这一格被删掉：算她原地落下，别卡在半空。 */
function cancelDrag(card) {
  if (!held || (card && held.card !== card)) return;
  const { card: current } = held;
  held = null;
  document.body.classList.remove('holding');
  current.el.classList.remove('held');
  current.flight = { vx: 0, vy: 0 };
  current.el.classList.add('air');
  petHost?.setInteractive?.(false);
}

/** 一帧的飞行：重力、撞顶、撞边、落地。数都跟桌宠身体里那套一样。 */
function stepFlight(card, dt) {
  const f = card.flight;
  if (!f) return;
  const vw = window.innerWidth;
  const w = card.el.offsetWidth || 0;

  f.vy += GRAVITY * dt;
  let top = card.top + f.vy * dt;
  let left = card.left + f.vx * dt;

  // 屏幕顶：还能往上飞，但只留三成速度弹回来
  if (top < 0) {
    top = 0;
    f.vy = Math.abs(f.vy) * BOUNCE;
  }

  // 左右：能贴到屏幕两边。桌宠的身体是「贴着墙滑」而不是弹球，这里也一样——
  // 撞上就停在那条边，手一松就顺着墙掉下去。
  // 整格都留在屏幕里：她的身位只占格子中间那条，格子贴边时人离屏幕边还有几十像素。
  const minLeft = EDGE_PAD;
  const maxLeft = Math.max(EDGE_PAD, vw - w - EDGE_PAD);
  left = clamp(left, minLeft, maxLeft);

  const floor = card.floorTop ?? top;
  if (top >= floor) {
    top = floor;
    if (Math.abs(f.vy) > 520) {
      f.vy = -Math.abs(f.vy) * BOUNCE;
      f.vx *= FLOOR_FRICTION;
    } else {
      // 站稳了：把帧还给她，让她接着走
      card.flight = null;
      card.top = floor;
      card.left = left;
      card.el.style.top = `${top}px`;
      card.el.style.left = `${left}px`;
      card.el.classList.remove('air');
      card.stage.style.transform = '';
      if (card.sprite) card.sprite.frozen = false;
      return;
    }
  }

  card.top = top;
  card.left = left;
  card.el.style.top = `${top}px`;
  card.el.style.left = `${left}px`;
  card.stage.style.transform = `rotate(${clamp(f.vx / 75, -12, 12).toFixed(1)}deg)`;
}

/** 找桌宠、读它的包清单。 */
async function loadFigureHost() {
  try {
    const res = await fetch('/api/figure/packs');
    const body = await res.json();
    if (!body.origin || !Array.isArray(body.packs) || !body.packs.length) return;
    // 帧不直接连桌宠：`/figure-frame` 和 `/web/*` 由插件自己代发并缓存（桌宠那份是 no-cache，
    // 每帧都重下两兆，它一个请求还要好几秒）。所以这里的 host 是本页自己的源。
    host = location.origin;
    const found = body.packs.find((p) => p.id === DEFAULT_FIGURE) ?? body.packs[0];
    const axes = Array.isArray(found.axes) ? found.axes : [];
    const schemeAxis = axes.find((a) => a.id === 'scheme');
    const outfitAxis = axes.find((a) => a.id === 'outfit');
    const schemes = (schemeAxis?.options ?? []).map((o) => String(o.id ?? '')).filter(Boolean);
    const outfits = (outfitAxis?.options ?? []).map((o) => String(o.id ?? '')).filter(Boolean);
    pack = {
      id: String(found.id),
      base: String(found.base ?? `/web/${found.id}/`),
      entry: String(found.entry ?? 'figure.js'),
      export: String(found.export ?? ''),
      model: typeof found.model === 'string' ? found.model : null,
      schemes,
      outfits,
    };
  } catch {
    host = null;
    pack = null;
  }
}

/**
 * 一屏只画一个人。
 *
 * 同一台机器换了 ID（换网卡、换虚拟机、装了两次扩展）会在名单里留下两条记录，
 * 两条都在线，桌上就并排站着两个一模一样的她——用户看到的「两个她」很可能就是这种。
 * 局域网里一条地址就是一台机器，按地址收一个：优先留已经有卡片的那条，否则留最新看见的。
 */
function pickOnePerMachine(peers) {
  const picked = new Map();
  for (const peer of peers) {
    if (!peer || typeof peer !== 'object') continue;
    if (peer.online !== true) continue;
    const id = String(peer.id ?? '');
    if (!id) continue;
    const addr = typeof peer.address === 'string' ? peer.address.trim() : '';
    // 服务模式下一个地址后面可能坐着好几个人（同一个 NAT），只按 ID 分。
    const key = addr && peer.via === 'lan' ? `ip:${addr}` : `id:${id}`;
    const prev = picked.get(key);
    if (!prev) {
      picked.set(key, peer);
      continue;
    }
    const prevHas = cards.has(String(prev.id ?? ''));
    const nextHas = cards.has(id);
    if (prevHas !== nextHas) {
      if (nextHas) picked.set(key, peer);
      continue;
    }
    if ((Number(peer.lastSeen) || 0) > (Number(prev.lastSeen) || 0)) picked.set(key, peer);
  }
  return [...picked.values()];
}

/** 退休：把桌上的东西收干净，然后请窗口关掉自己。 */
function retire(reason) {
  if (retired) return;
  retired = true;
  for (const [id, card] of cards) {
    sprites.get(id)?.dispose();
    sprites.delete(id);
    card.el.remove();
    cards.delete(id);
  }
  queue.length = 0;
  wall.replaceChildren();
  empty.hidden = true;
  document.body.dataset.retired = '';
  console.info(`互联：${reason}，这一页停止绘制`);
  try {
    window.close();
  } catch {
    // 关不掉就这样空着，反正桌上已经没有人了。
  }
}

/** 拉一次状态，增减卡片。 */
async function refresh() {
  if (retired) return;
  let state;
  try {
    state = await fetch('/api/state').then((r) => r.json());
  } catch {
    return;
  }
  const self = state && typeof state.self === 'object' && state.self ? state.self : {};
  // 我不是当前那扇窗了（被重开取代、或者主人已经收起了立绘墙）：自己关掉。
  // 窗口是被 Electron 起的，脚本关自己是被允许的；退一步说就算关不掉，也不能在桌上留人。
  if (SID && (self.overlayToken !== SID || self.overlay !== true)) {
    retire('这扇立绘窗已经过期');
    return;
  }

  const peers = Array.isArray(state.peers) ? state.peers : [];
  const seen = new Set();

  for (const peer of pickOnePerMachine(peers)) {
    const id = String(peer.id ?? '');
    if (!id) continue;
    seen.add(id);

    let card = cards.get(id);
    if (!card) {
      card = new Card(id);
      cards.set(id, card);
      wall.append(card.el);
    }
    card.update(peer);
    // 排队等真立绘的时候先站着个头像：桌面上一格空白比一个灰头像更让人以为坏了。
    if (!card.sprite) card.avatar();

    // 她换了立绘（在桌宠里换装、或者换了包）：旧的帧丢掉，下面按新的重排一个。
    const wanted = schemeFor(peer);
    if (card.sprite && card.sprite.scheme !== wanted) {
      card.sprite.dispose();
      sprites.delete(id);
      card.sprite = null;
      card.figureFailed = false;
      delete card.el.dataset.queued;
    }

    // 已经在排队的别再塞一遍：排队期间每 3 秒都会刷新一次状态。
    if (!card.sprite && !card.figureFailed && host && pack && card.el.dataset.queued !== '1') {
      if (activeFigures() < MAX_FIGURES) {
        const sprite = new Sprite(id, host, pack, wanted, card.stage, card);
        card.sprite = sprite;
        card.el.dataset.queued = '1';
        sprites.set(id, sprite);
        queue.push(sprite);
        pump();
      } else {
        // 位置满了：先给个头像，等有人下线再补上真立绘。
        card.avatar();
      }
    }
  }

  for (const [id, card] of cards) {
    if (seen.has(id)) continue;
    if (held?.card === card) cancelDrag(card);
    if (hovered === card) {
      card.el.classList.remove('hover');
      hovered = null;
    }
    sprites.get(id)?.dispose();
    sprites.delete(id);
    card.el.remove();
    cards.delete(id);
  }

  empty.hidden = cards.size > 0;
}

/** 正在占着立绘位子的（排队中和已就绪的都算）。 */
function activeFigures() {
  let n = 0;
  for (const s of sprites.values()) if (!s.failed) n += 1;
  return n;
}

/**
 * 一帧一帧地开。桌宠那边一个请求几百毫秒，同时开三帧只有一个能先 ready，
 * 所以排队：前一个 ready 了再开下一个。第一个通常一两秒就到，后面陆续补上。
 */
async function pump() {
  if (pumping) return;
  pumping = true;
  while (queue.length) {
    const sprite = queue.shift();
    const card = sprite.card;
    if (sprite.cancelled) continue;
    try {
      await sprite.start();
      card?.dropAvatar();
    } catch (err) {
      sprite.failed = true;
      sprite.err = err instanceof Error ? err.message : String(err);
      console.warn(`[coolink] 立绘 ${sprite.peerId} (${sprite.scheme}) 起不来：${sprite.err}`);
      sprites.delete(sprite.peerId);
      if (card) {
        card.sprite = null;
        card.figureFailed = true;
        delete card.el.dataset.queued;
        card.fail(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (card) delete card.el.dataset.queued;
    }
  }
  pumping = false;
}

/** 一个 rAF 喂所有立绘：十来个帧各自跑循环比一个循环贵得多。 */
function loop() {
  let last = performance.now();
  const step = (now) => {
    const dt = Math.min(0.06, (now - last) / 1000);
    last = now;
    for (const sprite of sprites.values()) sprite.tick(dt);
    for (const card of cards.values()) stepFlight(card, dt);
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/**
 * 拖拽与抛掷的入口。
 *
 * 窗口平时是穿透的，点击直接穿到桌面。要接住「按住她」这一下，得先靠光标上报把
 * `setInteractive(true)` 打上去（见 updateHover），窗口才肯把鼠标借给这一页。
 * 在浏览器里预览时没有 `petHost`，一切照常，鼠标事件本来就在这一页上。
 */
function bindPointer() {
  /** 拎着的时候光标跑出窗口：连着几次上报不到就当她被放下了。 */
  let lost = 0;
  petHost?.onCursor?.((p) => {
    if (held) {
      petHost.setInteractive(true);
      lost = p ? 0 : lost + 1;
      if (lost >= 3) {
        lost = 0;
        endDrag(null);
      }
      return;
    }
    const hit = updateHover(p ? p.x : null, p ? p.y : null);
    // 每次上报都续租：窗口那边只认最近 1.5 秒内要过鼠标的手
    petHost.setInteractive(!!hit);
  });

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (e.button !== 0) return;
      const el = e.target instanceof Element ? e.target.closest('.coo') : null;
      if (!el) return;
      const card = cards.get(el.dataset.id);
      if (card) beginDrag(card, e);
    },
    true,
  );

  window.addEventListener('pointermove', (e) => {
    if (held) {
      dragTo(e);
      return;
    }
    // 穿透状态下移动事件可能被窗口漏掉，所以这里只当加速：漏了还有每 100 毫秒的光标上报
    updateHover(e.clientX, e.clientY);
  });

  window.addEventListener('pointerup', (e) => endDrag(e));
  window.addEventListener('pointercancel', (e) => {
    if (e.pointerType !== 'mouse') cancelDrag(null);
    else endDrag(e);
  });
  window.addEventListener('blur', () => cancelDrag(null));
}

async function boot() {
  bindPointer();
  await loadFigureHost();
  await refresh();
  loop();
  setInterval(() => {
    if (!retired) void refresh();
  }, POLL_MS);
}

// 排查用：控制台里能看清每格到底走到哪一步了。
window.__live = {
  cards,
  sprites,
  state: () => ({
    host,
    pack,
    queue: queue.length,
    pumping,
    held: held ? held.card.peerId : null,
    hovered: hovered ? hovered.peerId : null,
    rows: [...sprites.values()].map((s) => ({
      id: s.peerId,
      scheme: s.scheme,
      ready: s.ready,
      failed: s.failed,
      frame: !!s.frame,
      frozen: s.frozen,
      err: s.err ?? null,
    })),
    cards: [...cards.values()].map((c) => {
      const r = c.el.getBoundingClientRect();
      return {
        id: c.peerId,
        left: Math.round(r.left),
        top: Math.round(r.top),
        floor: c.floorTop == null ? null : Math.round(c.floorTop),
        flight: c.flight,
        held: c.el.classList.contains('held'),
      };
    }),
  }),
};

void boot();
