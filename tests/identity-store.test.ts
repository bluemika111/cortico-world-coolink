import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { normalizeId, type HardwareFingerprint } from '../src/identity.ts';
import { IDENTITY_FILE, readIdentity, resolveIdentity, writeIdentity } from '../src/identity-store.ts';

const dirs: string[] = [];
function scratch(): string {
  const dir = mkdtempSync(join(tmpdir(), 'coolink-id-'));
  dirs.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const base: HardwareFingerprint = {
  platform: 'win32',
  arch: 'x64',
  hostname: 'demo-pc',
  cpuModel: 'Example CPU @ 3.00GHz',
  cpuCount: 8,
  memoryStep: 2,
  macs: ['00:1a:2b:3c:4d:5e', 'aa:bb:cc:dd:ee:ff'],
};

/** 模拟"虚拟网卡换了一张 MAC"——这就是真机上让 ID 漂掉的那种变化。 */
const shifted: HardwareFingerprint = { ...base, macs: ['00:1a:2b:9f:8e:7d'] };

describe('ID 档案', () => {
  it('第一次运行就把 ID 写盘', () => {
    const dir = scratch();
    const res = resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' });
    expect(res.created).toBe(true);
    expect(res.identity.id).toMatch(/^COO-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
    expect(existsSync(join(dir, IDENTITY_FILE))).toBe(true);
    expect(readIdentity(dir)?.id).toBe(res.identity.id);
  });

  it('同样硬件再启动，ID 一模一样', () => {
    const dir = scratch();
    const first = resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' }).identity.id;
    const again = resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' });
    expect(again.created).toBe(false);
    expect(again.identity.id).toBe(first);
    expect(again.drift).toEqual([]);
  });

  it('硬件变了（换网卡 MAC）ID 也不变，只记一笔 drift', () => {
    const dir = scratch();
    const first = resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' }).identity.id;
    const moved = resolveIdentity({ dataDir: dir, fingerprint: shifted, salt: '' });
    expect(moved.identity.id).toBe(first);
    expect(moved.drift).toEqual(['macs']);
    expect(moved.identity.hardware.macs).toEqual(shifted.macs);
    expect(readIdentity(dir)?.id).toBe(first);
  });

  it('同一种变化反复发生只留一条记录', () => {
    const dir = scratch();
    resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' });
    for (let i = 0; i < 4; i += 1) resolveIdentity({ dataDir: dir, fingerprint: shifted, salt: '', now: () => 1_700_000_000_000 + i * 1000 });
    const stored = readIdentity(dir);
    expect(stored?.drift.length).toBe(1);
    expect(stored?.drift[0]?.fields).toEqual(['macs']);
  });

  it('内存档位、主机名、CPU 核数变化也都进 drift', () => {
    const dir = scratch();
    resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' });
    const res = resolveIdentity({
      dataDir: dir,
      fingerprint: { ...base, memoryStep: 4, hostname: 'renamed-pc', cpuCount: 16 },
      salt: '',
    });
    expect(res.drift.sort()).toEqual(['cpuCount', 'hostname', 'memoryStep']);
  });

  it('改盐等于换身份：换新 ID，旧 ID 记进 previous', () => {
    const dir = scratch();
    const first = resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' }).identity.id;
    const renamed = resolveIdentity({ dataDir: dir, fingerprint: base, salt: 'vm-two' });
    expect(renamed.identity.id).not.toBe(first);
    expect(renamed.replaces).toBe(first);
    expect(renamed.identity.previous).toContain(first);
    // 盐固定下来以后又稳定了
    expect(resolveIdentity({ dataDir: dir, fingerprint: base, salt: 'vm-two' }).identity.id).toBe(renamed.identity.id);
  });

  it('盐改回原来那串，ID 也跟着回到原来那个（盐就是身份开关）', () => {
    const dir = scratch();
    const first = resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' }).identity.id;
    const salted = resolveIdentity({ dataDir: dir, fingerprint: base, salt: 'vm-two' }).identity.id;
    const back = resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' });
    expect(back.identity.id).toBe(first);
    expect(back.identity.previous).toContain(salted);
  });

  it('档案写坏了就归档重建，不拖住启动', () => {
    const dir = scratch();
    writeFileSync(join(dir, IDENTITY_FILE), '{ 这不是 json', 'utf8');
    const res = resolveIdentity({ dataDir: dir, fingerprint: base, salt: '', now: () => 1_700_000_000_000 });
    expect(res.recovered).toBe(true);
    expect(res.created).toBe(true);
    expect(normalizeId(res.identity.id)).toBe(res.identity.id);
    expect(readdirSync(dir).some((f) => f.startsWith(`${IDENTITY_FILE}.broken-`))).toBe(true);
  });

  it('档案里 ID 不合法也会重建', () => {
    const dir = scratch();
    writeFileSync(join(dir, IDENTITY_FILE), JSON.stringify({ id: 'COO-IIIII-11111', bornAt: '2026-01-01T00:00:00.000Z', hardware: base }), 'utf8');
    const res = resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' });
    expect(res.recovered).toBe(true);
    expect(normalizeId(res.identity.id)).toBe(res.identity.id);
  });

  it('没有 dataDir 时只在内存里算，不写盘也不崩', () => {
    const res = resolveIdentity({ fingerprint: base, salt: '' });
    expect(res.created).toBe(true);
    expect(normalizeId(res.identity.id)).toBe(res.identity.id);
  });

  it('dataDir 是空串也不往当前目录写', () => {
    const res = resolveIdentity({ dataDir: '   ', fingerprint: base, salt: '' });
    expect(res.created).toBe(true);
    expect(existsSync(join(process.cwd(), IDENTITY_FILE))).toBe(false);
  });

  it('写盘是原子的：不留 .tmp', () => {
    const dir = scratch();
    writeIdentity(dir, {
      version: 1,
      id: 'COO-3M7QA-9K2PD',
      salt: '',
      bornAt: '2026-01-01T00:00:00.000Z',
      hardware: base,
      drift: [],
      previous: [],
    });
    expect(readdirSync(dir)).toEqual([IDENTITY_FILE]);
    expect(readIdentity(dir)?.id).toBe('COO-3M7QA-9K2PD');
  });

  it('文件里的 id 用小写或没连字符也能读回来', () => {
    const dir = scratch();
    writeFileSync(
      join(dir, IDENTITY_FILE),
      JSON.stringify({ id: 'coo3m7qa9k2pd', bornAt: '2026-01-01T00:00:00.000Z', salt: '', hardware: base }),
      'utf8',
    );
    expect(readIdentity(dir)?.id).toBe('COO-3M7QA-9K2PD');
  });

  it('读回来的档案带得住 MAC 列表顺序变化（不算 drift）', () => {
    const dir = scratch();
    resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' });
    const res = resolveIdentity({ dataDir: dir, fingerprint: { ...base, macs: [...base.macs].reverse() }, salt: '' });
    expect(res.drift).toEqual([]);
  });

  it('档案内容是合法 JSON 且带版本号，方便以后迁移', () => {
    const dir = scratch();
    resolveIdentity({ dataDir: dir, fingerprint: base, salt: '' });
    const raw = JSON.parse(readFileSync(join(dir, IDENTITY_FILE), 'utf8'));
    expect(raw.version).toBe(1);
    expect(typeof raw.bornAt).toBe('string');
  });
});
