/**
 * 桌面立绘窗。
 *
 * 立绘不是图，是网页：插件自己的 `/live.html?bare=1` 里一人一层铺满屏幕的沙箱帧，画由桌宠那套运行时代劳。
 * 那这一页要靠谁铺到桌面上？不另装 Electron、不编译原生的窗口宿主——主程序自己就有一个：
 * `Coopanion.exe --pet-host --pet-url=…` 会开一个无边框、透明、置顶、鼠标穿透、盖住工作区的窗口，
 * 桌宠的立绘就是用它。这边照它的参数再开一个，指到自己那一页即可；进程号交给它看着，
 * 插件退出它跟着退。
 *
 * 主程序通过 `CORTICO_DESKTOP_PET_HOST` 把这个手柄（`[exe, ...参数]`）交给插件，优先用它；
 * 没有就退回 `process.execPath --pet-host`。
 *
 * 为什么不用 WPF + WebView2：WebView2 在分层（AllowsTransparency）窗口里不出画，
 * 实测控制器初始化就是 E_ACCESSDENIED，换合成模式也一样，所以那条路走不通。
 */
import { spawn, type ChildProcess } from 'node:child_process';

export interface OverlayHandle {
  readonly pid: number;
  readonly running: boolean;
  stop(): void;
  /** 等它真的退掉；超时也返回，调用方据此决定要不要硬杀。 */
  wait(timeoutMs: number): Promise<void>;
}

export interface LaunchOptions {
  /** 要显示的那一页，例如 `http://127.0.0.1:45872/live.html?bare=1`。 */
  url: string;
  /** 子进程的工作目录固定为插件目录，不碰主程序目录。 */
  cwd: string;
  /**
   * 窗口退出。**带上退出的是哪一个**：重开窗口时旧进程的退出事件常常比新窗口还晚到，
   * 调用方必须比一下句柄，不能见到退出就把字段清空——那是「关了还有」的来历。
   */
  onExit: (self: OverlayHandle, code: number | null) => void;
  log: { warn(msg: string, data?: unknown): void; info(msg: string, data?: unknown): void };
}

/** 主程序给的手柄 `[exe, ...前置参数]`；没给就自己拼一个。 */
function hostCommand(): string[] | null {
  const raw = process.env.CORTICO_DESKTOP_PET_HOST;
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed) && parsed.length && parsed.every((s) => typeof s === 'string')) {
        return parsed as string[];
      }
    } catch {
      // 不是 JSON 就当没给。
    }
  }
  if (process.platform !== 'win32') return null;
  if (!/\.exe$/i.test(process.execPath)) return null;
  return [process.execPath, '--pet-host'];
}

/** 起一个透明置顶的立绘窗；已经在跑或者起不来时返回 null。 */
export function launchOverlay(opts: LaunchOptions): OverlayHandle | null {
  const cmd = hostCommand();
  if (!cmd) {
    opts.log.warn('互联：这台机器上没有可用的立绘窗宿主（只有 Coopanion 桌面版支持）');
    return null;
  }

  // 插件的进程是主程序用 ELECTRON_RUN_AS_NODE 起的 Node；这俩环境变量会跟着传下去，
  // 到子进程就变成「用 node 跑 Coopanion.exe」，参数被当成 node 的选项（bad option: --pet-host）。
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;

  let child: ChildProcess | null = null;
  try {
    child = spawn(
      cmd[0]!,
      [...cmd.slice(1), `--pet-url=${opts.url}`, `--parent-pid=${process.pid}`],
      { cwd: opts.cwd, stdio: 'ignore', windowsHide: true, detached: false, env },
    );
  } catch (err) {
    opts.log.warn('互联：立绘窗起不来', { err: String(err) });
    return null;
  }
  if (!child.pid) {
    opts.log.warn('互联：立绘窗没有拿到进程号');
    return null;
  }

  const proc = child;
  const pid = child.pid;
  const startedAt = Date.now();
  let exited = false;
  let resolveExit: (() => void) | null = null;
  const gone = new Promise<void>((resolve) => {
    resolveExit = resolve;
  });

  const handle: OverlayHandle = {
    pid,
    get running() {
      return !exited;
    },
    stop() {
      if (exited) return;
      try {
        proc.kill();
      } catch {
        // 已经退了。
      }
      // Windows 上只杀主进程有时会留下渲染进程，窗口就成了桌面上点不掉的残影。
      // 一秒后还没退干净，连整棵进程树一起收。
      if (process.platform === 'win32') {
        setTimeout(() => {
          if (exited) return;
          try {
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
              env: { ...process.env },
            });
          } catch {
            // 收不掉也不至于崩，页面那边还有一道自毁。
          }
        }, 1200).unref();
      }
    },
    wait(timeoutMs) {
      return Promise.race([gone, new Promise<void>((resolve) => setTimeout(resolve, timeoutMs).unref())]);
    },
  };

  proc.on('error', (err) => opts.log.warn('互联：立绘窗出错', { err: String(err) }));
  proc.on('exit', (code) => {
    exited = true;
    resolveExit?.();
    opts.log.info('互联：立绘窗已退出', { pid, code, 存活ms: Date.now() - startedAt });
    opts.onExit(handle, code);
  });
  proc.unref();
  opts.log.info('互联：立绘窗已启动', { pid, url: opts.url });
  return handle;
}

/** 立绘墙的摆法：贴哪边、离底多高、多大。 */
export interface OverlayPlace {
  align: 'left' | 'center' | 'right';
  bottom: number;
  scale: number;
}

/**
 * 立绘窗那一页的地址。
 *
 * `bare` 去掉底色；`max` 限制同时开几套真立绘；`w` / `scale` 决定每格多宽、人多大——
 * 她能在格子里走多远就是这个宽度减掉身位，格子太窄就只能原地晃；`align` / `bottom` 让整排
 * 挪开任务栏那一块。窗口本身是铺满工作区、`movable: false` 的，位置只能从页面里调；
 * 而每格立绘在页面里是可以拎起来拖的（窗口的鼠标穿透由页面按需向宿主借）。
 *
 * `sid` 是这一扇窗的编号：服务端每开一次窗口换一个，页面拿自己和 `/api/state` 里那个比，
 * 对不上就自己关掉。窗口被杀丢了、或者旧窗口赖着不走时，这是最后一道保险。
 */
export function overlayUrl(port: number, max: number, place: OverlayPlace, sid = ''): string {
  const { align, bottom, scale } = place;
  const token = sid ? `&sid=${encodeURIComponent(sid)}` : '';
  return (
    `http://127.0.0.1:${port}/live.html?bare=1&max=${Math.max(1, Math.round(max))}` +
    `&align=${align}&bottom=${Math.max(0, Math.round(bottom))}&scale=${scale}${token}`
  );
}
