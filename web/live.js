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
 * 舞台就是整个工作区。
 *
 * 她的活动范围由桌宠那套身体自己算：`minX = 104*S+8`、`maxX = W - 104*S - 8`
 * （104 是髋部中心，也就是身位的一半）。所以**给它多宽，她就能走多远**。
 * 以前一人一格 302 像素，扣掉两边身位，走道只剩 157 像素，看起来就是站着原地蹭；
 * 现在整块屏幕都是她的：W 交给帧，她自己从屏幕最左边走到最右边，和在她自己那扇窗里一样。
 *
 * 页面因此只做三件事：找到桌宠、把整块屏幕交给它、每帧喂时间。
 * 走路、被拎起来、被抛出去、撞墙、落地，全是帧里那套身体的事（`web/kit/body.js`）。
 */
const STAGE_UNIT = 256;
const SCALE_MIN = 0.3;
const SCALE_MAX = 1.2;
const SCALE_DEFAULT = 0.62;
/** 名字牌多高：她脚底下这一条留给牌子，所以她是踩在离底边这么高的地方。 */
const PLATE_H = 52;
/** 名字牌多宽：跟着她的脚走，贴到屏幕边就停住。 */
const PLATE_W = 224;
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
 * 刚说过话的那一阵刷新得勤一点。
 *
 * 3 秒一轮是给「谁上线了」用的，拿来显示聊天太钝：对方说完一句，你得盯着屏幕等三秒
 * 才看见气泡。所以最近一分钟内有过往来就改成 1.2 秒一轮——只在有人聊天时费这点 IPC，
 * 安静的时候还是 3 秒。
 */
const POLL_FAST_MS = 1200;
/** 气泡挂多久。够看完一句话，又不至于一直糊在桌上。 */
const BUBBLE_MS = 9000;
/** 多长时间以内的消息才算「新到的」。比这更旧的不冒泡：重开窗口时不该把陈年旧话再演一遍。 */
const BUBBLE_FRESH_MS = 30_000;
/**
 * 最多同时开几个真立绘。每帧都是一整套 WebGL 身体加贴图，桌宠那边一个请求要几百毫秒到几秒，
 * 一屏开十几个会把机器拖住、而且大部分帧半天才 ready。多出来的先用头像占位。
 * 没有显卡加速（虚拟机、驱动被拉黑）时走 SwiftShader，全靠 CPU。
 */
const MAX_FIGURES = Math.max(1, Number(new URLSearchParams(location.search).get('max')) || 4);

/**
 * 拎起来、抛出去、掉回来——这三件事**不在这一页做**。
 *
 * 页面只把光标位置转给帧（`pointer` 的 down / move / up）。帧里那套身体认得这套：
 * 按在她身上、移动超过 6 像素就由她自己抓起来（抓后颈），撒手时用最近 110 毫秒的采样
 * 算出速度，带着速度飞出去，重力和墙面反弹也在它自己那儿算。
 * 所以要想让她「像自己的 coo 一样」满屏跑，唯一要做的是把舞台给成整块屏幕——
 * 舞台有多宽，她的 `minX`/`maxX` 就有多开，抛出去也飞得满屏。
 *
 * 鼠标穿透要「借」：窗口平时把点击放给下面，只有光标落到她身上，这一页才通过 `petHost`
 * 向窗口要一下鼠标（租约 1.5 秒，光标每 100 毫秒上报一次，每次上报都续租）。
 */
const petHost = typeof window.petHost === 'object' && window.petHost ? window.petHost : null;

const params = new URLSearchParams(location.search);
const SCALE = Math.min(SCALE_MAX, Math.max(SCALE_MIN, Number(params.get('scale')) || SCALE_DEFAULT));
/** 她的身位高度：一个立绘单位多少像素，就是多少个像素高。 */
const FIG_H = Math.round(STAGE_UNIT * SCALE);
/** 这一扇窗的号，由插件写在地址上；`/api/state` 里那个对不上就说明我不是当前那扇窗了。 */
const SID = params.get('sid') || '';
const ALIGN = params.get('align') === 'left' || params.get('align') === 'right' ? params.get('align') : 'center';
const BOTTOM = Math.max(0, Math.round(Number(params.get('bottom')) || 0));
/**
 * `?still=1`：让她们站着别动，按均匀间隔站好。
 * 只在拍文档配图、看姿态时用——平时她们是满屏自己走的。
 */
const STILL = params.get('still') === '1';

const wall = document.getElementById('wall');
const empty = document.getElementById('empty');
/** 桌面立绘窗要透明：`?bare=1` 去掉背景，浏览器里直接打开时留着。 */
if (new URLSearchParams(location.search).has('bare')) document.body.dataset.bare = '';

/**
 * 舞台有多大：整块工作区，脚底下留出名字牌那一条。
 *
 * 帧收到的 `W` / `H` / `floorY` 都是像素，和桌宠自己传 `innerWidth` / `innerHeight` 一个量纲。
 * `W` 就是她能走的那条走廊——这里给的是屏幕宽度，所以她能从最左边走到最右边。
 */
function stageBox() {
  const W = Math.max(320, Math.round(wall.clientWidth || window.innerWidth || 0));
  const H = Math.max(200, Math.round(wall.clientHeight || window.innerHeight || 0));
  // `#wall` 自己已经抬到任务栏上面去了（`--wall-bottom`），这里只留出名字牌那一条
  return { W, H, floorY: Math.round(H - PLATE_H - 8), S: SCALE };
}
let view = stageBox();

/** 把尺寸交给 CSS：身位高、名字牌多宽多高、整排离底多高。 */
function applyPlace() {
  view = stageBox();
  const root = document.documentElement.style;
  root.setProperty('--fig-scale', String(SCALE));
  root.setProperty('--fig-h', `${FIG_H}px`);
  root.setProperty('--plate-w', `${PLATE_W}px`);
  root.setProperty('--plate-h', `${PLATE_H}px`);
  root.setProperty('--wall-bottom', `${BOTTOM}px`);
  document.body.dataset.align = ALIGN;
}
applyPlace();

/** 一个 coo 的立绘：一帧一帧喂时间，直到它被移除。 */
class Sprite {
  constructor(peerId, host, pack, scheme, stage, card, startX) {
    this.peerId = peerId;
    this.host = host;
    this.pack = pack;
    this.scheme = scheme;
    this.stage = stage;
    this.card = card;
    /** 她落下来时站的那条线（舞台像素）；工作区变宽变窄时按比例留住。 */
    this.startX = startX;
    this.frame = null;
    this.ready = false;
    this.failed = false;
    this.cancelled = false;
    this.model = null;
    /** 帧报上来的身位：`box` 是她的外框，`hit` 是身上几个圆。光标命中判定用它。 */
    this.layout = null;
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
        start: { x: this.startX, facing: 1, ...(STILL ? {} : { enter: 'drop' }) },
        theme: 'dark',
        // W / H / floorY 都是像素，和桌宠自己传 innerWidth / innerHeight 一个量纲。
        // W 就是她能走的那条走廊：这里是整块屏幕，所以她能从最左边走到最右边。
        bounds: { ...view },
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
    if (this.ready) this.frame?.contentWindow?.postMessage({ t: 'tick', dt }, '*');
  }

  /**
   * 工作区换了大小（挪了任务栏、换了分辨率、拖动改了缩放）：把新的舞台交给她。
   *
   * 帧收到 `set { bounds }` 会自己 `resize()`：把站位夹回新范围，别的什么都不动，
   * 所以她是「被墙推回来一点」，不是被重新摆过。
   */
  resize() {
    if (this.ready) this.frame?.contentWindow?.postMessage({ t: 'set', state: { bounds: { ...view } } }, '*');
  }

  /** 让她站着（`?still=1`）：关掉自由漫游，按给的位置站好。 */
  settle(x) {
    if (!this.ready) return;
    const frame = this.frame?.contentWindow;
    frame?.postMessage({ t: 'set', state: { roam: 'off', still: true } }, '*');
    frame?.postMessage({ t: 'place', x, facing: 1 }, '*');
  }

  /** 让她做个表情或动作（whale 包认识 happy / wave / jump 这些词）。 */
  do(word) {
    if (this.ready) this.frame?.contentWindow?.postMessage({ t: 'do', word }, '*');
  }

  /**
   * 把光标交给她（舞台坐标 = 屏幕坐标，像素）。
   *
   * 桌宠的身体认这套：`down` 按在她身上、`move` 超过 6 像素就由她自己抓起来
   * （`grab()`，抓的是后颈），`up` 就是撒手——她带着速度飞出去、落地摔一下。
   * 页面什么都不用搬：她在哪儿、被拎到哪儿、飞多远，都是帧里那套身体自己的事。
   */
  point(type, x, y) {
    if (this.ready) this.frame?.contentWindow?.postMessage({ t: 'pointer', type, p: { x, y } }, '*');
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

/** 一个人：桌上站着的那张名字牌，加上她的立绘。 */
class Card {
  constructor(peerId, startX) {
    this.peerId = peerId;
    this.sprite = null;
    /** 立绘帧开失败过就别再试了，免得每 3 秒撞一次。 */
    this.figureFailed = false;
    this.signature = '';
    /** 她落下来时站的那条线；工作区变了也按它重新夹。 */
    this.startX = startX;
    /**
     * 她现在站在哪儿（舞台坐标 = 屏幕坐标）。名字牌和 ID 牌跟着这个点走：
     * 这整块屏幕都是她的舞台，人会走，牌子不跟就飘在原地了。
     */
    this.foot = { x: startX, y: view.floorY };
    /** 上一帧的姿势，用来决定牌子该不该淡掉（只能从帧里读到）。 */
    this.mode = '';
    /**
     * 她头顶的气泡：投影里唯一能看清「她刚说了什么」的地方。
     *
     * 名字牌只有 44 像素高、一行、还得截断；一句话稍长就只剩开头几个字。
     * 所以有消息进来时在她头顶冒一个气泡，能折行、挂九秒，过一会儿自己淡掉。
     * 牌子仍然留在脚下显示名字和最后一句——两个不冲突：牌子是「她是谁」，气泡是「她刚说了什么」。
     */
    this.bubble = document.createElement('div');
    this.bubble.className = 'bubble';
    this.bubbleText = document.createElement('span');
    this.bubble.append(this.bubbleText);
    /** 已经冒过的那条消息的时刻：比它旧的（或者同一条）不再冒。 */
    this.heardAt = 0;
    /** 气泡量出来的大小，定位时用；文本变了才重新量。 */
    this.bubbleW = 0;
    this.bubbleH = 0;
    this.bubbleTimer = null;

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

    el.append(stage, this.bubble, plate, badge);
    this.el = el;
    this.stage = stage;
    this.plate = plate;
    this.dot = dot;
    this.name = name;
    this.say = say;
    this.badge = badge;
  }

  /**
   * 名字、备注、在线状态、最后一句话变了才动 DOM，免得每 3 秒重排一次。
   *
   * `said` 是历史里她最后一条发来的消息。牌子上那行优先用它——`peer.lastText` 两边混着写，
   * 我一回话就把她那句顶掉了，牌子上永远只剩我刚发的内容，等于看不到她说了什么。
   */
  update(peer, said) {
    const name = String(peer.note || peer.display || peer.name || peer.id);
    const online = peer.online === true;
    const heard = String(said?.text || '').trim() || (said?.imageUrl || said?.imageName ? '［图片］' : '');
    const fallback = String(peer.lastText || '');
    const mine = peer.lastDir === 'out';
    const line = heard || (mine && fallback ? `你：${fallback}` : fallback);
    const sig = `${name}|${online}|${line}`;
    if (sig === this.signature) return;
    this.signature = sig;

    this.name.textContent = name;
    this.name.title = `${name}（${this.peerId}）`;
    this.el.classList.toggle('online', online);
    this.say.textContent = line || (online ? '在线' : '离线');
    // 只有「她还没说过话、落回到我发的那句」时才标一下，别让人以为是她说的
    this.say.classList.toggle('mine', !heard && mine && !!fallback);
    this.badge.textContent = this.peerId;
  }

  /**
   * 她说了句话：在头顶冒个气泡。
   *
   * `entry` 是 `/api/state` 里的一条历史（`outgoing === false` 的那种），
   * 所以图片消息也认得——文本为空就当「发来一张图片」。
   */
  hear(entry) {
    const at = Number(entry.at) || 0;
    if (!at || at <= this.heardAt) return;
    this.heardAt = at;
    // 这条是旧的（重开窗口时历史里本来就有）：记下位置就够了，不演。
    if (Date.now() - at > BUBBLE_FRESH_MS) return;
    const text = String(entry.text || '').trim() || (entry.imageUrl || entry.imageName ? '发来一张图片' : '');
    if (text) this.sayBubble(text);
  }

  /** 气泡挂九秒。中间又来一句就换掉内容、重新计时。 */
  sayBubble(text) {
    this.bubbleText.textContent = text;
    this.bubble.classList.add('show');
    // 露出来的这一刻量一次：文本变了宽高才会变，之后每帧定位不用再问 DOM
    this.bubbleW = this.bubble.offsetWidth || 0;
    this.bubbleH = this.bubble.offsetHeight || 0;
    clearTimeout(this.bubbleTimer);
    this.bubbleTimer = setTimeout(() => this.bubble.classList.remove('show'), BUBBLE_MS);
  }

  /**
   * 牌子跟着她走。
   *
   * 每帧从帧报上来的身位里读她站在哪儿，把名字牌挪到脚底下、ID 牌挪到头顶。
   * 离地（被拎着、抛在空中）就把牌子淡掉——那时候桌上只剩她一个人，不该有块板跟着飞。
   */
  follow() {
    const layout = this.sprite?.layout;
    const box = layout?.box;
    if (box && box.w > 0 && box.h > 0) {
      this.foot = { x: box.x + box.w / 2, y: box.y + box.h };
    } else if (this.avatarEl) {
      this.foot = { x: this.foot.x, y: view.floorY };
    }
    const mode = layout?.mode ?? '';
    if (mode !== this.mode) {
      this.mode = mode;
      this.el.classList.toggle('free', mode === 'air' || mode === 'drag');
    }
    const vw = view.W;
    const px = clamp(this.foot.x - PLATE_W / 2, 4, Math.max(4, vw - PLATE_W - 4));
    let py = Math.round(this.foot.y + 4);
    /*
     * 两个人挨得近，牌子就会叠在一起、把人名盖掉。挤了就往上让一层：
     * 让到**她头顶上面**去（脚底下没地方），那儿本来就没有东西可挡。
     * 判定只和「比我先到的人」比，所以每一帧的结果是确定的，不会两张牌子互相挤着抖。
     */
    for (let guard = 0; guard < 3; guard += 1) {
      let clash = false;
      for (const other of cards.values()) {
        if (other === this) break;
        const b = other.plateBox;
        if (!b) continue;
        if (px < b.right && px + PLATE_W > b.left && py < b.bottom && py + 44 > b.top) {
          clash = true;
          break;
        }
      }
      if (!clash) break;
      const head = box && box.h > 0 ? box.y : this.foot.y - FIG_H;
      py = guard === 0 ? Math.round(head - 46) : py - 48;
    }
    py = Math.max(4, py);
    this.plate.style.transform = `translate3d(${Math.round(px)}px, ${py}px, 0)`;
    // 顺手记下牌子在屏幕上占的那一块：命中判定直接用它，省得每次移动都问一次 DOM
    this.plateBox = { left: px, top: py, right: px + PLATE_W, bottom: py + 44 };
    /*
     * 气泡挂在她头顶：她的头在 `box.y`（被拎起来时也跟着上去）。
     * 水平居中在她身上，但到了屏幕边就停住——气泡比人宽，不夹的话会有一半跑到屏幕外。
     * 夹完之后小尾巴还得指着她，所以尾巴的位置也按实际偏移算，而不是永远在正中。
     */
    const bubbleOn = this.bubble.classList.contains('show');
    if (bubbleOn && this.bubbleH) {
      const headY = box && box.h > 0 ? box.y : this.foot.y - FIG_H;
      const bw = Math.max(80, Math.min(this.bubbleW || 240, vw - 16));
      const bh = this.bubbleH;
      const bx = clamp(this.foot.x - bw / 2, 8, Math.max(8, vw - bw - 8));
      let by = Math.max(6, Math.round(headY - bh - 10));
      /*
       * 两个人挨得近，气泡就会叠成一团——它比名字牌宽得多，撞上的机会也大得多。
       * 后来的人往上让一层（让到先到那块气泡的头顶），只和「比我先到」的比，
       * 所以每帧的结果是确定的，两块气泡不会互相挤着抖。
       */
      for (let guard = 0; guard < 3; guard += 1) {
        let clash = null;
        for (const other of cards.values()) {
          if (other === this) break;
          const b = other.bubbleBox;
          if (!b) continue;
          if (bx < b.right && bx + bw > b.left && by < b.bottom && by + bh > b.top) {
            clash = b;
            break;
          }
        }
        if (!clash) break;
        by = Math.max(6, clash.top - bh - 8);
      }
      this.bubble.style.transform = `translate3d(${Math.round(bx)}px, ${by}px, 0)`;
      this.bubble.style.setProperty('--tail-x', `${Math.round(clamp(this.foot.x - bx, 16, bw - 16))}px`);
      this.bubbleBox = { left: bx, top: by, right: bx + bw, bottom: by + bh };
    } else {
      this.bubbleBox = null;
    }
    if (this.avatarEl) this.avatarEl.style.left = `${Math.round(this.foot.x)}px`;
    if (hovered === this && box && box.h > 0) {
      const bx = clamp(this.foot.x - 40, 4, Math.max(4, vw - 96));
      const by = Math.max(2, Math.round(box.y - 22));
      this.badge.style.transform = `translate3d(${bx}px, ${by}px, 0)`;
    }
  }

  fail(reason) {
    this.el.classList.add('failed');
    this.el.title = reason;
    this.stage.querySelector('iframe')?.remove();
    this.ready = false;
    this.say.textContent = '立绘加载失败';
    // 立绘起不来也得有人形：退回 SVG 头像，至少看得出是谁。
    this.avatar();
  }

  /** 先放个头像占位：真立绘还没轮到、或者帧开不起来的时候，桌上也不会空着。 */
  avatar() {
    if (this.stage.querySelector('iframe') || this.stage.querySelector('img')) return;
    const img = document.createElement('img');
    img.src = `/avatar/${encodeURIComponent(this.peerId)}`;
    img.alt = '';
    img.style.cssText =
      `position:absolute;bottom:${PLATE_H + 8}px;width:${Math.round(FIG_H * 0.6)}px;transform:translateX(-50%);opacity:.7`;
    this.stage.append(img);
    this.avatarEl = img;
  }

  /** 真立绘来了，把占位头像收掉。 */
  dropAvatar() {
    this.stage.querySelector('img')?.remove();
    this.avatarEl = null;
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
/** 最近一次听见新消息的时刻：决定下一轮隔多久拉一次。 */
let lastHeard = 0;
let host = null;
let pack = null;

/**
 * 立绘自己的两项：鼠标穿透、不透明度。
 *
 * 由 `/api/state` 的 `self.sprite` 给——那是插件算好的生效值（右键调过的优先于配置）。
 * 右键改的时候先本地生效再回写，回写失败也不弹错：下一轮轮询会把值拉回来。
 */
let sprite = { clickThrough: false, opacity: 1 };

/** 正在被拎着的那一格；null 表示手是空的。 */
let held = null;
/** 光标压着的那一格。窗口的鼠标穿透就靠它决定要不要收回来。 */
let hovered = null;
/** 拎起来的先后顺序，后拎的压在上面。 */
let zTop = 0;

function clamp(v, lo, hi) {
  return v < lo ? lo : v > hi ? hi : v;
}

/**
 * 光标是不是落在她身上。
 *
 * 舞台就是屏幕，所以帧报上来的 `hit`（身上几个圆）直接就是屏幕坐标。
 * 整块屏幕都吃鼠标的话，点在她旁边就会把她拎起来、桌面上的东西也点不到，
 * 所以只认她身上那几个圆，加上跟着她脚走的那块名字牌。
 * 帧还没起来（只有头像）时，退一步认她脚上方那一小块。
 */
function hitCard(card, x, y) {
  if (!card.el.isConnected) return false;

  // 名字牌也是她的：点牌子拎人不算怪事，比点不中强
  const plate = card.plateBox;
  if (plate && x >= plate.left && x <= plate.right && y >= plate.top && y <= plate.bottom) return true;

  const hits = card.sprite?.layout?.hit;
  if (Array.isArray(hits) && hits.length) {
    for (const c of hits) {
      if (Math.hypot(x - c.x, y - c.y) <= c.r + 6) return true;
    }
    return false;
  }

  const foot = card.foot;
  return Math.abs(x - foot.x) < FIG_H * 0.34 && y > foot.y - FIG_H * 0.95 && y < foot.y + 8;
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
  // 完全穿透：不认她、也不向窗口要鼠标。点在她身上照样穿到桌面——
  // 这正是「不想被谁挡住」时要的，别偷偷借。
  if (sprite.clickThrough) {
    if (hovered) {
      hovered.el.classList.remove('hover');
      hovered = null;
      document.body.classList.remove('over-coo');
    }
    return null;
  }
  const hit = x == null || y == null ? null : cardUnder(x, y);
  if (hit !== hovered) {
    hovered?.el.classList.remove('hover');
    hovered = hit;
    hovered?.el.classList.add('hover');
    document.body.classList.toggle('over-coo', !!hit);
    petHost?.setInteractive?.(!!hit || !!held || menuOpen());
  }
  return hit;
}

/** 她在舞台里的后颈：拖的时候抓这里，和桌宠 `grab()` 抓的是同一处。 */
function herPoint(card) {
  const layout = card.sprite?.layout;
  const box = layout?.box;
  const hits = Array.isArray(layout?.hit) ? layout.hit : null;
  /** 落在身上才算抓得住：给的点不在任何命中圆里就退到最大的那个圆（身子）。 */
  const onBody = (x, y) => {
    if (!hits || !hits.length) return { x, y };
    if (hits.some((c) => Math.hypot(x - c.x, y - c.y) <= c.r)) return { x, y };
    let best = hits[0];
    for (const c of hits) if (c.r > best.r) best = c;
    return { x: best.x, y: best.y };
  };
  if (box && box.w > 0 && box.h > 0) {
    return onBody(box.x + box.w / 2, box.y + Math.min(box.h * 0.18, 36 * SCALE));
  }
  // 还没有帧（只有头像）：抓她脚上方那一小块，别拿整块屏幕吃鼠标
  return onBody(card.foot.x, card.foot.y - FIG_H * 0.78);
}

/**
 * 按下去的那一点。
 *
 * 按在她身上就原样交出去（她想被戳就戳、想被拎就被拎）；按在名字牌上就换算到她后颈——
 * 牌子和她的坐标是两套东西，不换算的话帧会认为这一下没落在她身上，按了等于没按。
 */
function pressPoint(card, x, y) {
  const hits = card.sprite?.layout?.hit;
  if (Array.isArray(hits) && hits.length) {
    if (hits.some((c) => Math.hypot(x - c.x, y - c.y) <= c.r + 6)) return { x, y };
    return herPoint(card);
  }
  return { x, y };
}

/**
 * 按住她。
 *
 * 这一页不搬任何东西：坐标交给帧，帧里那套身体自己会「被拎住后颈」——悬空、身体拉长、
 * 手脚垂下来晃。松手时的速度也由它自己算（`pointer` 那套留着最近 110 毫秒的采样），
 * 于是她能从屏幕最左边被扔到最右边、从底边抛到顶上再掉回来，和在她自己那扇窗里一模一样。
 */
function beginDrag(card, e) {
  if (held || e.button !== 0) return;
  const p = pressPoint(card, e.clientX, e.clientY);
  held = { card, pointerId: e.pointerId, x: e.clientX, y: e.clientY };
  card.el.style.zIndex = String(++zTop);
  card.el.classList.add('held');
  card.sprite?.point('down', p.x, p.y);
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

/** 手走到哪儿，就把那个点交给她（舞台坐标就是屏幕坐标，不用换算）。 */
function dragTo(e) {
  if (!held || (e.pointerId != null && e.pointerId !== held.pointerId)) return;
  held.x = e.clientX;
  held.y = e.clientY;
  held.card.sprite?.point('move', e.clientX, e.clientY);
}

/**
 * 撒手。
 *
 * `up` 交回去之后是她自己的事：推一下（没怎么动）就是戳一下，甩出去就是抛出去，
 * 落在哪儿、反弹几下、从哪面墙弹回来，帧里那套身体会算。页面不去猜。
 */
function endDrag(e) {
  if (!held) return;
  const { card, pointerId, x, y } = held;
  held = null;
  try {
    card.el.releasePointerCapture(pointerId);
  } catch {
    /* 已经放了 */
  }
  document.body.classList.remove('holding');
  card.el.classList.remove('held');
  card.sprite?.point(e ? 'up' : 'cancel', e?.clientX ?? x, e?.clientY ?? y);
  if (e && e.clientX != null) updateHover(e.clientX, e.clientY);
  else petHost?.setInteractive?.(false);
}

/** 这一格被删掉了：手松开，别说她还在被拎着。 */
function cancelDrag(card) {
  if (!held || (card && held.card !== card)) return;
  endDrag(null);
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

/* ---------------- 右键菜单：穿透与不透明度 ---------------- */

/**
 * 在她身上按右键弹出来的两个开关。
 *
 * 为什么要放在这儿：这两项是「当场想调一下」的东西，为了少挡一点桌面翻三层设置不划算。
 * 弹出来、移开 5 秒自己收；改了立刻生效，同时回写插件（`POST /api/sprite`），下次开窗还是这样。
 *
 * 一个坑：窗口平时是「按需借鼠标」的（见文件头的说明）。菜单一开就得一直租着，
 * 否则光标从她身上移到菜单上的那一瞬间，点击就穿到桌面上去了——菜单会变成点不动的画。
 */
const MENU_IDLE_MS = 5000;

let menu = null;
let menuParts = null;
let menuCard = null;
let menuHideAt = 0;
let menuTick = null;
let saveTimer = null;
let savedAt = 0;

function menuOpen() {
  return !!menu && !menu.hidden;
}

/** 光标动了一下：菜单的倒计时从头算。 */
function menuNudge() {
  if (menuOpen()) menuHideAt = Date.now() + MENU_IDLE_MS;
}

/**
 * 不透明度只落在立绘上，不落在牌子与气泡上。
 *
 * 她淡下去是为了少挡桌面；她却刚好在说话时，那句话还得看得清。
 * 所以走 `--fig-opacity` 这个变量，只有 `.stage` 用它（见 live.css）。
 */
function applySprite() {
  const raw = Number(sprite.opacity);
  const opacity = Number.isFinite(raw) ? Math.min(1, Math.max(0.2, raw)) : 1;
  document.documentElement.style.setProperty('--fig-opacity', String(opacity));
  petHost?.setInteractive?.(!sprite.clickThrough && (!!hovered || menuOpen()));
}

function buildMenu() {
  if (menu) return;

  const el = document.createElement('div');
  el.className = 'sprite-menu';
  el.hidden = true;
  // 菜单自己的点击别再冒到页面上：冒过去会被当成「点在她旁边」，把菜单收了
  el.addEventListener('pointerdown', (e) => e.stopPropagation());
  el.addEventListener('contextmenu', (e) => e.preventDefault());
  el.addEventListener('pointermove', menuNudge);

  const head = document.createElement('div');
  head.className = 'sm-head';
  const who = document.createElement('b');
  const tag = document.createElement('span');
  tag.textContent = '立绘设置';
  head.append(who, tag);

  const passRow = document.createElement('label');
  passRow.className = 'sm-row';
  const passText = document.createElement('span');
  passText.textContent = '鼠标穿透';
  const pass = document.createElement('input');
  pass.type = 'checkbox';
  passRow.append(passText, pass);

  const hint = document.createElement('p');
  hint.className = 'sm-hint';
  hint.textContent = '开着时点击直接落到桌面，她也点不到；要关回来去「设置 → 互联」。';

  const fadeRow = document.createElement('label');
  fadeRow.className = 'sm-row';
  const fadeText = document.createElement('span');
  fadeText.textContent = '不透明度';
  const range = document.createElement('input');
  range.type = 'range';
  range.min = '0.2';
  range.max = '1';
  range.step = '0.05';
  const pct = document.createElement('b');
  pct.className = 'sm-pct';

  fadeRow.append(fadeText, range, pct);
  el.append(head, passRow, hint, fadeRow);
  document.body.append(el);

  pass.addEventListener('change', () => {
    // 开了穿透就点不到她了：菜单立刻收，鼠标还回桌面，别让它挂在那儿点不动。
    if (pass.checked) hideMenu();
    setSprite({ clickThrough: pass.checked });
  });
  range.addEventListener('input', () => {
    const v = Number(range.value) || 1;
    pct.textContent = `${Math.round(v * 100)}%`;
    sprite = { ...sprite, opacity: v };
    applySprite();
    saveLater();
  });
  range.addEventListener('change', () => saveNow());

  menu = el;
  menuParts = { who, pass, range, pct };
}

/** 本地先生效，再回写；回写失败就等下一轮轮询把值拉回来。 */
function setSprite(patch) {
  sprite = { ...sprite, ...patch };
  applySprite();
  if (menuParts) {
    menuParts.pass.checked = sprite.clickThrough === true;
    menuParts.range.value = String(sprite.opacity);
    menuParts.pct.textContent = `${Math.round(sprite.opacity * 100)}%`;
  }
  saveLater();
}

function saveLater() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow();
  }, 300);
}

function saveNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  savedAt = Date.now();
  const body = JSON.stringify({ clickThrough: sprite.clickThrough === true, opacity: sprite.opacity });
  fetch('/api/sprite', { method: 'POST', headers: { 'content-type': 'application/json' }, body }).catch(() => {
    /* 插件没起来 / 正在关窗：值在页面上已经生效了，下一轮还会再同步 */
  });
}

function showMenu(card, x, y) {
  if (!card || sprite.clickThrough) return;
  buildMenu();
  menuCard = card;
  menuParts.who.textContent = card.name?.textContent || card.peerId;
  menuParts.pass.checked = sprite.clickThrough === true;
  menuParts.range.value = String(sprite.opacity);
  menuParts.pct.textContent = `${Math.round(sprite.opacity * 100)}%`;

  menu.hidden = false;
  menu.classList.add('show');
  // 先摆上去再量：隐藏的元素量出来是 0
  const box = menu.getBoundingClientRect();
  const left = Math.min(Math.max(8, x + 8), Math.max(8, window.innerWidth - box.width - 8));
  const top = Math.min(Math.max(8, y - box.height - 12), Math.max(8, window.innerHeight - box.height - 8));
  menu.style.left = `${Math.round(left)}px`;
  menu.style.top = `${Math.round(top)}px`;

  menuHideAt = Date.now() + MENU_IDLE_MS;
  if (!menuTick) {
    menuTick = setInterval(() => {
      if (menuOpen() && Date.now() > menuHideAt) hideMenu();
    }, 250);
  }
  petHost?.setInteractive?.(true);
}

function hideMenu() {
  if (!menu || menu.hidden) return;
  menu.hidden = true;
  menu.classList.remove('show');
  menuCard = null;
  if (menuTick) {
    clearInterval(menuTick);
    menuTick = null;
  }
  // 鼠标还回去：穿透开着就一直还着，否则看光标现在压着谁
  petHost?.setInteractive?.(!sprite.clickThrough && !!hovered);
}

function bindMenu() {
  document.addEventListener(
    'contextmenu',
    (e) => {
      const card = cardUnder(e.clientX, e.clientY);
      if (!card) return;
      e.preventDefault();
      showMenu(card, e.clientX, e.clientY);
    },
    true,
  );

  // 点菜单外面就收起来：菜单开着时窗口租着鼠标，这一下不会漏到桌面
  window.addEventListener(
    'pointerdown',
    (e) => {
      if (!menuOpen()) return;
      if (menu.contains(e.target)) return;
      hideMenu();
    },
    true,
  );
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

  // 穿透与不透明度以插件那份为准——但要避开「刚右键调完、回写还没到」的这一小段，
  // 否则轮询拿旧值把手上刚拖到的位置顶回去，滑块会跳。
  const sp = self.sprite && typeof self.sprite === 'object' ? self.sprite : null;
  if (sp && !menuOpen() && !saveTimer && Date.now() - savedAt > 1500) {
    const next = {
      clickThrough: sp.clickThrough === true,
      opacity: Math.min(1, Math.max(0.2, Number(sp.opacity) || 1)),
    };
    if (next.clickThrough !== sprite.clickThrough || next.opacity !== sprite.opacity) {
      sprite = next;
      applySprite();
    }
  }

  const peers = Array.isArray(state.peers) ? state.peers : [];
  /**
   * 每人最新一条「她发来的」消息。
   *
   * 不用 `peer.lastText`：那个字段两边混着写，我发出去的一句也会盖上来，
   * 于是「她的气泡」会冒出我自己说的话。历史里的 `outgoing` 才是干净的方向。
   * 历史按时间升序，后写覆盖前写，留下每人最后一条。
   */
  const inbox = new Map();
  for (const m of Array.isArray(state.messages) ? state.messages : []) {
    if (!m || typeof m !== 'object' || m.outgoing === true) continue;
    const id = String(m.peerId || '');
    if (id) inbox.set(id, m);
  }
  const seen = new Set();

  for (const peer of pickOnePerMachine(peers)) {
    const id = String(peer.id ?? '');
    if (!id) continue;
    seen.add(id);

    let card = cards.get(id);
    if (!card) {
      // 起手一个人一个位置，别都从屏幕中间掉下来
      card = new Card(id, startXFor(cards.size));
      cards.set(id, card);
      wall.append(card.el);
    }
    // 她说的话冒在头顶（旧的不冒，见 Card.hear）。听见新的就把轮询调快，别让她等三秒才显出来。
    const said = inbox.get(id);
    card.update(peer, said);
    if (said) {
      const before = card.heardAt;
      card.hear(said);
      if (card.heardAt > before) lastHeard = Date.now();
    }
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
        const sprite = new Sprite(id, host, pack, wanted, card.stage, card, card.startX);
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

/**
 * 第 i 个人起手站哪儿。
 *
 * 舞台是整块屏幕，位置不再由「排第几个」决定，这里只是别让所有人叠在一个点上：
 * 按配置靠左/居中/靠右分个大概区域，几个人之间错开半个身位。之后她想走哪儿走哪儿。
 */
function startXFor(i) {
  const half = 104 * SCALE + 8;
  // 拍图用：三个人站成四等分，别都挤在一块
  const base = STILL ? 0.25 + 0.25 * (i % 3) : ALIGN === 'left' ? 0.26 : ALIGN === 'right' ? 0.74 : 0.5;
  const x = STILL ? view.W * base : view.W * base + ((i % 4) - 1.5) * FIG_H * 0.8;
  return Math.round(clamp(x, half, Math.max(half, view.W - half)));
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
      if (STILL) {
        sprite.settle(card?.startX ?? view.W / 2);
        card?.follow();
      }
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
    // 她自己走、自己飞；这一页只是把名字牌挪到她脚底下
    for (const card of cards.values()) card.follow();
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/**
 * 交互入口。
 *
 * 窗口平时是穿透的，点击直接穿到桌面。要接住「按住她」这一下，得先靠光标上报把
 * `setInteractive(true)` 打上去（见 updateHover），窗口才肯把鼠标借给这一页。
 * 在浏览器里预览时没有 `petHost`，一切照常，鼠标事件本来就在这一页上。
 *
 * 注意这里用的是 `cardUnder()` 而不是 `e.target`：每张卡现在都铺满整块屏幕
 * （她的舞台就是屏幕），最上面那张会 faithfully 盖住所有点，拿 `e.target` 就会
 * 永远只认最后画的那个人。
 */
function bindPointer() {
  /** 拎着的时候光标跑出窗口：连着几次上报不到就当她被放下了。 */
  let lost = 0;
  petHost?.onCursor?.((p) => {
    // 光标在动：右键菜单的「移开 5 秒」重新计时
    menuNudge();
    if (held) {
      petHost.setInteractive(true);
      lost = p ? 0 : lost + 1;
      if (lost >= 3) {
        lost = 0;
        endDrag(null);
      }
      return;
    }
    // 完全穿透：光标位置照收（用来给菜单续命），但绝不把鼠标要过来。
    if (sprite.clickThrough) {
      petHost.setInteractive(menuOpen());
      return;
    }
    const hit = updateHover(p ? p.x : null, p ? p.y : null);
    // 每次上报都续租：窗口那边只认最近 1.5 秒内要过鼠标的手。
    // 菜单开着时必须继续租着，否则光标一离开她，菜单就点不动了。
    petHost.setInteractive(!!hit || menuOpen());
  });

  document.addEventListener(
    'pointerdown',
    (e) => {
      if (e.button !== 0) return;
      const card = cardUnder(e.clientX, e.clientY);
      if (card) beginDrag(card, e);
    },
    true,
  );

  window.addEventListener('pointermove', (e) => {
    menuNudge();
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

  // 工作区变了（挪任务栏、改分辨率、把窗口拖到别的显示器）：舞台跟着变，她也跟着换走廊
  window.addEventListener('resize', () => {
    applyPlace();
    for (const sprite of sprites.values()) sprite.resize();
    for (const card of cards.values()) card.follow();
  });
}

/**
 * 拉状态，一轮接一轮。
 *
 * 有人聊天的时候快一点（1.2 秒），安静下来回落到 3 秒——气泡不能等她三秒才冒出来，
 * 但也没必要在一张没人说话的桌上每秒钟问一次。
 */
async function poll() {
  if (retired) return;
  await refresh();
  if (retired) return;
  const wait = Date.now() - lastHeard < 60_000 ? POLL_FAST_MS : POLL_MS;
  setTimeout(() => void poll(), wait);
}

async function boot() {
  bindPointer();
  bindMenu();
  applySprite();
  await loadFigureHost();
  loop();
  // 第一轮就是首次刷新：立绘墙一开就有人，之后按节奏自己转
  void poll();
}

// 排查用：控制台里能看清每个人到底走到哪一步了。
window.__live = {
  cards,
  sprites,
  state: () => ({
    host,
    pack,
    view,
    queue: queue.length,
    pumping,
    held: held ? held.card.peerId : null,
    hovered: hovered ? hovered.peerId : null,
    sprite: { ...sprite },
    menu: menuOpen() ? menuCard?.peerId ?? '' : null,
    rows: [...sprites.values()].map((s) => ({
      id: s.peerId,
      scheme: s.scheme,
      ready: s.ready,
      failed: s.failed,
      frame: !!s.frame,
      err: s.err ?? null,
    })),
    cards: [...cards.values()].map((c) => ({
      id: c.peerId,
      mode: c.mode,
      foot: { x: Math.round(c.foot.x), y: Math.round(c.foot.y) },
      box: c.sprite?.layout?.box
        ? {
            x: Math.round(c.sprite.layout.box.x),
            y: Math.round(c.sprite.layout.box.y),
            w: Math.round(c.sprite.layout.box.w),
            h: Math.round(c.sprite.layout.box.h),
          }
        : null,
      plate: c.plateBox ? { ...c.plateBox } : null,
      bubble: c.bubble.classList.contains('show') ? c.bubbleText.textContent : '',
      held: c.el.classList.contains('held'),
    })),
  }),
};

void boot();
