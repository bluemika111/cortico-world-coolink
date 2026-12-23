/**
 * 从旧名 CooLink / coolink 迁到 Coo Mesh / mesh。
 *
 * 改名涉及三样会留在用户机器上的东西：
 * - config.json 的 `worlds.coolink` 配置段（要搬到 `worlds.mesh`）；
 * - `<部署>/worlds/coolink/` 提示词覆盖目录（要搬到 `worlds/mesh/`，里面旧占位符和工具名一起换掉）；
 * - 万一某个布局把插件数据按 world id 分了目录（`data/coolink/` 或同级 `/coolink`），把数据合进 `mesh` 那边。
 *
 * 正常 Coopanion 布局里插件数据直接写在部署共享的 dataDir 根目录（identity.json / peers.json /
 * chat.jsonl / overlay.json / media / avatars），不按 world id 分目录，所以那些文件不用搬。
 *
 * 只在新世界第一次构造时做；幂等，重复运行不会改坏。身份 ID 用的是 `coolink/1` 作为哈希标签，
 * 那段保持不动，所以改名不会让 ID 变。
 */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';

export interface LegacyMigrationInput {
  botDir?: string;
  dataDir?: string;
  /** `worlds.mesh` 的活配置对象；迁移出来的旧值要就地填进它。 */
  cfg?: Record<string, unknown>;
}

export interface LegacyMigrationResult {
  configMigrated: boolean;
  configBackup: string | null;
  promptDirMoved: boolean;
  dataDirsMoved: string[];
  warnings: string[];
}

function isDir(file: string): boolean {
  try {
    return statSync(file).isDirectory();
  } catch {
    return false;
  }
}

function isObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 旧名字的引用（提示词占位符、工具名、事件名、显示名）换成新名字。 */
export function replaceLegacyTokens(text: string): string {
  return text
    .replace(/coolink_/g, 'mesh_')
    .replace(/coolink\./g, 'mesh.')
    .replace(/CooLink/g, 'Coo Mesh');
}

function writeJsonAtomic(file: string, value: unknown): void {
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

function mergeDir(from: string, to: string, result: LegacyMigrationResult, moved: string[]): void {
  if (!isDir(from)) return;
  mkdirSync(to, { recursive: true });
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dst = join(to, name);
    if (!existsSync(dst)) {
      renameSync(src, dst);
      moved.push(dst);
      continue;
    }
    if (isDir(src) && isDir(dst)) {
      mergeDir(src, dst, result, moved);
      continue;
    }
    result.warnings.push(`旧数据与现有文件冲突，保留现有文件：${dst}`);
  }
  try {
    if (readdirSync(from).length === 0) rmSync(from, { recursive: true, force: true });
  } catch {
    // 目录里还有冲突文件，就留着，不强行删。
  }
}

/**
 * 一次性迁移，供 `create(ctx)` 在构造新世界前调用。
 * 任何一步失败都只记 warning、不抛错，免得一次迁移问题让整个世界构造失败。
 */
export function migrateLegacyCoolink(input: LegacyMigrationInput): LegacyMigrationResult {
  const result: LegacyMigrationResult = {
    configMigrated: false,
    configBackup: null,
    promptDirMoved: false,
    dataDirsMoved: [],
    warnings: [],
  };
  try {
    const botDir = input.botDir?.trim();
    if (!botDir) return result;

    // 1. config.json: worlds.coolink -> worlds.mesh
    const configFile = join(botDir, 'config.json');
    if (existsSync(configFile)) {
      try {
        const raw = JSON.parse(readFileSync(configFile, 'utf8')) as Record<string, unknown>;
        const worlds = isObject(raw.worlds) ? raw.worlds : null;
        const old = worlds && isObject(worlds.coolink) ? worlds.coolink : null;
        if (old) {
          const current = worlds && isObject(worlds.mesh) ? worlds.mesh : {};
          const merged: Record<string, unknown> = { ...old, ...current };
          // 提示词覆盖可能是写在配置里的字符串：占位符与工具名一并换掉。
          if (typeof merged.envPrompt === 'string') merged.envPrompt = replaceLegacyTokens(merged.envPrompt);

          // 当前进程的 loaded.config 里 worlds.mesh 已经按默认值补过一段；把旧值就地填进去，
          // 这样即使盘上写回一时失败，本次启动（包括 enabled）也立刻按旧配置生效。
          if (input.cfg) Object.assign(input.cfg, merged);

          const backup = `${configFile}.bak-before-mesh`;
          if (!existsSync(backup)) copyFileSync(configFile, backup);
          result.configBackup = backup;

          const next = { ...raw, worlds: { ...(worlds ?? {}), mesh: merged } };
          delete (next.worlds as Record<string, unknown>).coolink;
          writeJsonAtomic(configFile, next);
          result.configMigrated = true;
        }
      } catch (err) {
        result.warnings.push(`config.json 迁移失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // 2. <部署>/worlds/coolink -> <部署>/worlds/mesh（环境提示词覆盖目录）
    const oldPromptDir = join(botDir, 'worlds', 'coolink');
    const newPromptDir = join(botDir, 'worlds', 'mesh');
    if (isDir(oldPromptDir) && !existsSync(newPromptDir)) {
      try {
        renameSync(oldPromptDir, newPromptDir);
        const promptFile = join(newPromptDir, 'ENV_PROMPT.md');
        if (existsSync(promptFile)) {
          writeFileSync(promptFile, replaceLegacyTokens(readFileSync(promptFile, 'utf8')), 'utf8');
        }
        result.promptDirMoved = true;
      } catch (err) {
        result.warnings.push(`提示词覆盖目录迁移失败：${err instanceof Error ? err.message : String(err)}`);
      }
    } else if (isDir(oldPromptDir) && existsSync(newPromptDir)) {
      result.warnings.push(`旧提示词覆盖目录仍在，但新目录已存在，未改动：${oldPromptDir}`);
    }

    // 3. 旧数据目录（如果存在）：
    //    - 共享 dataDir 下的 `coolink/` 子目录；
    //    - 或者 dataDir 本身按 world id 命名（.../mesh），旁边有 .../coolink。
    // 当前 Coopanion 的 dataDir 是共享的（.../companion/data），前两种都不存在，就不会动任何东西。
    const dataDir = input.dataDir?.trim();
    if (dataDir) {
      const candidates: Array<{ from: string; to: string }> = [];
      const inside = join(dataDir, 'coolink');
      if (isDir(inside)) candidates.push({ from: inside, to: dataDir });
      if (basename(dataDir) === 'mesh') {
        const sibling = join(dirname(dataDir), 'coolink');
        if (isDir(sibling)) candidates.push({ from: sibling, to: dataDir });
      }
      for (const { from, to } of candidates) {
        try {
          mergeDir(from, to, result, result.dataDirsMoved);
        } catch (err) {
          result.warnings.push(`数据目录迁移失败（${from}）：${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  } catch (err) {
    result.warnings.push(`迁移异常：${err instanceof Error ? err.message : String(err)}`);
  }
  return result;
}
