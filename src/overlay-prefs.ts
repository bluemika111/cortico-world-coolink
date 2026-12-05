/**
 * 立绘墙的「现场调整」：在她身上按右键改的那两项（穿透、不透明度）。
 *
 * 为什么不直接写 config.json：插件拿不到宿主配置文件的位置，也不该去改宿主的文件。
 * 但设置页改的是 config（由宿主写盘），右键改的是这里——两份值必须能互相让步，
 * 否则总有一边「改了不生效」：
 *
 * - `at` 记的是**写入那一刻内存里的 config 值**。
 * - 启动时把 config 与 `at` 比一比：
 *   - 一样 → 没人从设置页动过，用这里存的值（右键调的活下来）；
 *   - 不一样 → 设置页改过（或有人手改了 config.json），以 config 为准。
 *
 * 比的是值而不是 mtime：插件读不到 config.json 的路径，但 config 是活引用，
 * 宿主保存后内存里立刻就是新值，够用了。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readOverlayOpacity } from './config.ts';

/** 立绘的两项可调值。 */
export interface SpriteValue {
  clickThrough: boolean;
  opacity: number;
}

/** 落盘的那份；`at` 是写入时的 config 快照。 */
export interface SpritePrefs extends SpriteValue {
  at: SpriteValue;
}

export interface ResolvedSprite {
  value: SpriteValue;
  /** 这份值是从哪儿来的：现场调整、配置，还是两项各取一边。 */
  source: 'prefs' | 'config' | 'mixed';
  /** 有任意一项 config 与 `at` 不一致——调用方该把 prefs 按这份值同步一次。 */
  drift: boolean;
}

const FILE = 'overlay.json';

function asBool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback;
}

/** 启动时读一次；文件坏了、缺字段都当没有，不让一个坏文件把立绘拦在门外。 */
export function readSpritePrefs(dataDir: string | undefined): SpritePrefs | null {
  if (!dataDir) return null;
  const file = join(dataDir, FILE);
  if (!existsSync(file)) return null;
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    if (!raw || typeof raw !== 'object') return null;
    const p = raw as Record<string, unknown>;
    const at = p.at && typeof p.at === 'object' ? (p.at as Record<string, unknown>) : null;
    return {
      clickThrough: asBool(p.clickThrough, false),
      opacity: readOverlayOpacity(p.opacity),
      at: {
        clickThrough: asBool(at?.clickThrough, false),
        opacity: readOverlayOpacity(at?.opacity),
      },
    };
  } catch {
    return null;
  }
}

/**
 * 写盘失败不该让右键菜单报错：值在内存里已经生效了。
 *
 * 两件事不能省：
 * - **串行**。拖不透明度时一次手势会触发好几次保存，两个 `writeFile` 撞在一起时，
 *   短的那份可能写进长的那份的文件里，尾巴留着旧的字节，文件就成了半个 JSON，
 *   下次启动直接读不出来（这条踩过）。
 * - **先写临时文件再改名**。改名是原子的，读的人要么看到旧的全份，要么看到新的全份，
 *   不会读到「已经截断、还没写完」的中间状态。
 */
const chains = new Map<string, Promise<void>>();

export function writeSpritePrefs(dataDir: string | undefined, prefs: SpritePrefs): Promise<void> {
  if (!dataDir) return Promise.resolve();
  const file = join(dataDir, FILE);
  const run = async (): Promise<void> => {
    try {
      mkdirSync(dataDir, { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify(prefs, null, 2), 'utf8');
      await rename(`${file}.tmp`, file);
    } catch {
      /* 下次改动还会再试 */
    }
  };
  const next = (chains.get(file) ?? Promise.resolve()).then(run);
  chains.set(file, next);
  return next;
}

/**
 * 现在该用哪一份值。
 *
 * 纯函数，方便直接测：不给 prefs 就是配置；给了就逐项比 `at` 和当前配置。
 *
 * **逐项比，不是整体比。** 在设置页只拖了不透明度，穿透那一项不该跟着被 config
 * 里的旧值顶掉——那是右键刚设好的，用户没动它。整体比的话就会出现「改了透明度，
 * 穿透自己关了」，很难解释。
 */
export function resolveSprite(cfg: SpriteValue, prefs: SpritePrefs | null): ResolvedSprite {
  if (!prefs) return { value: { ...cfg }, source: 'config', drift: false };
  const passSame = prefs.at.clickThrough === cfg.clickThrough;
  const opacitySame = prefs.at.opacity === cfg.opacity;
  const value: SpriteValue = {
    clickThrough: passSame ? prefs.clickThrough : cfg.clickThrough,
    opacity: opacitySame ? prefs.opacity : cfg.opacity,
  };
  if (passSame && opacitySame) return { value, source: 'prefs', drift: false };
  return { value, source: passSame || opacitySame ? 'mixed' : 'config', drift: true };
}
