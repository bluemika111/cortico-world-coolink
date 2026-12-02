/**
 * ID 档案：这个 ID 只算一次，之后一直用盘上那个。
 *
 * 硬件指纹不可靠——虚拟机重置网卡、多出一张 ZeroTier / VPN 虚拟网卡、内存热加、
 * 主机名改一个字，`makeId()` 就会算出另一个值。ID 一变，别人给你上的备注、
 * 头像文件、聊天记录全对不上，看起来像局域网里换了个人。
 *
 * 所以这里把 ID 当"档案"而不是"每次启动的计算结果"：第一次写进
 * `dataDir/identity.json`，以后读盘。硬件变了只记一笔 drift 供排查，不动 ID。
 * 真想换一个身份，改配置里的「ID 盐」——那是唯一被认作"我要换人"的信号。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { diffFingerprint, makeId, normalizeId, type HardwareFingerprint } from './identity.ts';

export const IDENTITY_FILE = 'identity.json';
/** 硬件变化史最多留多少条。 */
const DRIFT_MAX = 12;
/** 换盐前的旧 ID 最多记多少个。 */
const PREVIOUS_MAX = 20;

export interface IdentityDrift {
  at: string;
  /** 变了哪些字段，见 diffFingerprint。 */
  fields: string[];
}

export interface StoredIdentity {
  version: 1;
  id: string;
  /** 生成这个 ID 时用的盐。盐变了才算"要换身份"。 */
  salt: string;
  /** 这个 ID 第一次写下的时刻。 */
  bornAt: string;
  /** 最近一次见到这台机器时的硬件；只用于诊断和 drift，不参与算 ID。 */
  hardware: HardwareFingerprint;
  drift: IdentityDrift[];
  /** 改盐换出来的旧 ID，留个记录，好让人知道别人那边可能还挂着这些 ID。 */
  previous: string[];
}

export interface ResolvedIdentity {
  identity: StoredIdentity;
  /** 第一次写档案（全新安装，或者文件丢了）。 */
  created: boolean;
  /** 这次启动的硬件和档案里记的不一样，变了哪些字段。 */
  drift: string[];
  /** 改了盐、换了新 ID 时，被顶替掉的那个。 */
  replaces: string | null;
  /** 档案文件坏了（不是没有），已经归档重写。 */
  recovered: boolean;
}

export function identityPath(dataDir: string): string {
  return join(dataDir, IDENTITY_FILE);
}

function normalizeHardware(raw: unknown): HardwareFingerprint {
  const h = (raw ?? {}) as Partial<HardwareFingerprint>;
  return {
    platform: typeof h.platform === 'string' ? h.platform : '',
    arch: typeof h.arch === 'string' ? h.arch : '',
    hostname: typeof h.hostname === 'string' ? h.hostname : '',
    cpuModel: typeof h.cpuModel === 'string' ? h.cpuModel : '',
    cpuCount: Number(h.cpuCount) || 0,
    memoryStep: Number(h.memoryStep) || 0,
    macs: Array.isArray(h.macs) ? h.macs.filter((m): m is string => typeof m === 'string') : [],
  };
}

function normalizeDrift(raw: unknown): IdentityDrift[] {
  if (!Array.isArray(raw)) return [];
  const out: IdentityDrift[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const d = item as Partial<IdentityDrift>;
    if (typeof d.at !== 'string' || !Array.isArray(d.fields)) continue;
    out.push({ at: d.at, fields: d.fields.filter((f): f is string => typeof f === 'string') });
  }
  return out.slice(-DRIFT_MAX);
}

function readRaw(dataDir: string): { value: StoredIdentity | null; broken: boolean } {
  let text: string;
  try {
    text = readFileSync(identityPath(dataDir), 'utf8');
  } catch {
    // 没有文件是正常情况：第一次运行。
    return { value: null, broken: false };
  }
  try {
    const raw = JSON.parse(text) as Partial<StoredIdentity>;
    const id = normalizeId(raw.id);
    if (!id || typeof raw.bornAt !== 'string' || !raw.hardware || typeof raw.hardware !== 'object') {
      return { value: null, broken: true };
    }
    const previous: string[] = [];
    for (const item of Array.isArray(raw.previous) ? raw.previous : []) {
      const one = normalizeId(item);
      if (one && one !== id) previous.push(one);
    }
    return {
      value: {
        version: 1,
        id,
        salt: typeof raw.salt === 'string' ? raw.salt : '',
        bornAt: raw.bornAt,
        hardware: normalizeHardware(raw.hardware),
        drift: normalizeDrift(raw.drift),
        previous: [...new Set(previous)].slice(-PREVIOUS_MAX),
      },
      broken: false,
    };
  } catch {
    return { value: null, broken: true };
  }
}

/** 读档案；没有或坏了都给 null，不抛异常。 */
export function readIdentity(dataDir: string): StoredIdentity | null {
  return readRaw(dataDir).value;
}

/** 原子写：先写 .tmp 再改名，写一半断电也不会留下半份 JSON。 */
export function writeIdentity(dataDir: string, value: StoredIdentity): void {
  mkdirSync(dataDir, { recursive: true });
  const file = identityPath(dataDir);
  const tmp = `${file}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  renameSync(tmp, file);
}

function archiveBroken(dataDir: string, stamp: number): void {
  const file = identityPath(dataDir);
  try {
    renameSync(file, `${file}.broken-${stamp}`);
  } catch {
    // 归档失败也继续：下面会整份覆盖写。
  }
}

/**
 * 拿到这台机器的 ID。
 *
 * 有档案就用档案里的；没有就按当前指纹算一个并写下来。硬件漂移只记录、不改 ID。
 * 只有盐变了才换 ID——那是人明确要求换身份。
 */
export function resolveIdentity(input: {
  dataDir?: string;
  fingerprint: HardwareFingerprint;
  salt?: string;
  now?: () => number;
}): ResolvedIdentity {
  const nowMs = (input.now ?? Date.now)();
  const at = new Date(nowMs).toISOString();
  const salt = String(input.salt ?? '').trim();
  const fp = input.fingerprint;
  // 空串也当作没有：否则 path.join('', 'identity.json') 会把档案写到进程当前目录里。
  const dataDir = input.dataDir && input.dataDir.trim() ? input.dataDir : undefined;
  const { value: stored, broken } = dataDir ? readRaw(dataDir) : { value: null, broken: false };

  if (!stored) {
    const identity: StoredIdentity = {
      version: 1,
      id: makeId(fp, salt),
      salt,
      bornAt: at,
      hardware: fp,
      drift: [],
      previous: [],
    };
    if (dataDir) {
      if (broken) archiveBroken(dataDir, nowMs);
      writeIdentity(dataDir, identity);
    }
    return { identity, created: true, drift: [], replaces: null, recovered: broken };
  }

  // 盐变了：这是唯一认作"换成另一个人"的情况。旧 ID 记进 previous，别人那边的备注
  // 不会自己跟过来，但至少能在面板上看见"我以前是哪个 ID"。
  if (stored.salt !== salt) {
    const oldId = stored.id;
    const next: StoredIdentity = {
      ...stored,
      id: makeId(fp, salt),
      salt,
      hardware: fp,
      previous: [...new Set([...stored.previous, oldId])].slice(-PREVIOUS_MAX),
    };
    if (dataDir) writeIdentity(dataDir, next);
    return { identity: next, created: false, drift: [], replaces: oldId, recovered: broken };
  }

  const drift = diffFingerprint(stored.hardware, fp);
  if (!drift.length) {
    return { identity: stored, created: false, drift: [], replaces: null, recovered: broken };
  }

  // 同一种变化反复发生（比如某张虚拟网卡每次开机都换 MAC），只更新时刻，不刷屏。
  const last = stored.drift[stored.drift.length - 1];
  const sameFields = Boolean(last) && last.fields.length === drift.length && last.fields.every((f) => drift.includes(f));
  const driftLog = sameFields
    ? [...stored.drift.slice(0, -1), { at, fields: drift }]
    : [...stored.drift, { at, fields: drift }].slice(-DRIFT_MAX);

  // 只更新硬件快照和变化史，id / bornAt / salt 一个字都不动。
  const next: StoredIdentity = { ...stored, hardware: fp, drift: driftLog };
  if (dataDir) writeIdentity(dataDir, next);
  return { identity: next, created: false, drift, replaces: null, recovered: broken };
}
