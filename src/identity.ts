/**
 * 身份：把硬件特征压成一个短 ID。
 *
 * 取的是这台机器上最稳的几样东西——主机名、CPU 型号与核数、内存容量档位、各网卡 MAC。
 * 不取 IP（会变）、不取用户名（会改）、不取随机数（重装就变）。
 *
 * 注意这里的 `makeId()` 只是"算一次"用的：算出来的值会写进 dataDir/identity.json，
 * 之后一直用档案里的那个（见 identity-store.ts）。因为上面这些硬件特征其实也并不牢
 * ——虚拟机重置网卡、多出虚拟网卡、内存热加都会让它变，每次启动重算就等于每次都可能换人。
 *
 * 两台硬件完全相同的虚拟机（克隆出来的）会撞 ID：配置里的 `idSalt` 给其中一台加盐即可。
 */
import { createHash } from 'node:crypto';
import { arch, cpus, hostname, networkInterfaces, platform, totalmem } from 'node:os';

/** Crockford base32：去掉了 I L O U，念出来不会听错。 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export interface HardwareFingerprint {
  platform: string;
  arch: string;
  hostname: string;
  cpuModel: string;
  cpuCount: number;
  /** 内存按 4 GB 一档取整：换内存条不影响 ID，换机器基本会变。 */
  memoryStep: number;
  /** 排序去重后的网卡 MAC。虚拟网卡也留着，它同样是这台机器的特征。 */
  macs: string[];
}

export function collectFingerprint(): HardwareFingerprint {
  const list = cpus();
  const macs = new Set<string>();
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (!entry.mac || entry.mac === '00:00:00:00:00:00') continue;
      macs.add(entry.mac.toLowerCase());
    }
  }
  return {
    platform: platform(),
    arch: arch(),
    hostname: hostname().trim().toLowerCase(),
    cpuModel: (list[0]?.model ?? 'unknown').trim().replace(/\s+/g, ' '),
    cpuCount: list.length,
    memoryStep: Math.round(totalmem() / 1024 ** 3 / 4),
    macs: [...macs].sort(),
  };
}

/** 参与哈希的规范串。字段顺序固定，改格式要一起改 `ID_VERSION`。 */
export const ID_VERSION = 1;

export function idPayload(fp: HardwareFingerprint, salt = ''): string {
  return [
    // 身份哈希标签故意保留旧名 coolink/1：改名 Coo Mesh 不能让已经算出来的 ID 变掉。
    `coolink/${ID_VERSION}`,
    fp.platform,
    fp.arch,
    fp.hostname,
    fp.cpuModel,
    String(fp.cpuCount),
    String(fp.memoryStep),
    // 自己再排一次：调用方给的顺序不该影响结果（网卡枚举顺序在 Windows 上并不保证）。
    [...fp.macs].sort().join(','),
    salt.trim(),
  ].join('|');
}

/** 50 bit 的 Crockford base32，10 个字符，写成 `COO-XXXXX-XXXXX`。 */
export function makeId(fp: HardwareFingerprint, salt = ''): string {
  const digest = createHash('sha256').update(idPayload(fp, salt)).digest();
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const byte of digest) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < 10) {
      out += ALPHABET[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    if (out.length >= 10) break;
  }
  return `COO-${out.slice(0, 5)}-${out.slice(5, 10)}`;
}

/**
 * 两份指纹之间差在哪儿，返回变化的字段名；空数组表示一模一样。
 *
 * 用来告诉人"这次启动硬件有什么不一样"，好解释为什么以前 ID 会漂。
 * 注意：它不参与算 ID——ID 算一次就锁进档案了，见 identity-store.ts。
 */
export function diffFingerprint(a: HardwareFingerprint, b: HardwareFingerprint): string[] {
  const out: string[] = [];
  if (a.platform !== b.platform) out.push('platform');
  if (a.arch !== b.arch) out.push('arch');
  if (a.hostname !== b.hostname) out.push('hostname');
  if (a.cpuModel !== b.cpuModel) out.push('cpuModel');
  if (a.cpuCount !== b.cpuCount) out.push('cpuCount');
  if (a.memoryStep !== b.memoryStep) out.push('memoryStep');
  // 网卡顺序不算变化：枚举顺序在 Windows 上本来就不保证。
  if ([...a.macs].sort().join(',') !== [...b.macs].sort().join(',')) out.push('macs');
  return out;
}

/** 只认 `COO-XXXXX-XXXXX`（大小写不敏感，缺连字符也认）。 */
export function normalizeId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const compact = raw.toUpperCase().replace(/[^0-9A-Z]/g, '');
  const body = compact.startsWith('COO') ? compact.slice(3) : compact;
  if (body.length !== 10) return null;
  for (const ch of body) if (!ALPHABET.includes(ch)) return null;
  return `COO-${body.slice(0, 5)}-${body.slice(5, 10)}`;
}

/** 面板上给人看的一行硬件摘要；不写 MAC 全值。 */
export function fingerprintSummary(fp: HardwareFingerprint): string {
  return [
    fp.hostname,
    fp.cpuModel,
    `${fp.cpuCount} 核`,
    `${fp.memoryStep * 4} GB`,
    `${fp.macs.length} 张网卡`,
  ].join(' · ');
}

export interface LocalAddress {
  address: string;
  iface: string;
}

/** 本机的局域网 IPv4，优先非 169.254 的私有地址。 */
export function lanAddresses(): LocalAddress[] {
  const out: LocalAddress[] = [];
  for (const [iface, entries] of Object.entries(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      out.push({ address: entry.address, iface });
    }
  }
  const rank = (ip: string): number => {
    if (ip.startsWith('192.168.')) return 0;
    if (ip.startsWith('10.')) return 1;
    if (ip.startsWith('172.')) return 2;
    if (ip.startsWith('169.254.')) return 4;
    return 3;
  };
  return out.sort((a, b) => rank(a.address) - rank(b.address));
}
