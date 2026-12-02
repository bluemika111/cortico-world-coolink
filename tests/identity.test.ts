import { describe, expect, it } from 'vitest';
import { collectFingerprint, idPayload, makeId, normalizeId, type HardwareFingerprint } from '../src/identity.ts';

const sample: HardwareFingerprint = {
  platform: 'win32',
  arch: 'x64',
  hostname: 'studio-pc',
  cpuModel: 'AMD Ryzen 7 5800X 8-Core Processor',
  cpuCount: 16,
  memoryStep: 8,
  macs: ['00:1a:2b:3c:4d:5e', 'aa:bb:cc:dd:ee:ff'],
};

describe('硬件 ID', () => {
  it('同样的硬件算出同样的 ID', () => {
    expect(makeId(sample)).toBe(makeId({ ...sample }));
  });

  it('形状是 COO-XXXXX-XXXXX，字符只用 Crockford 字母表', () => {
    const id = makeId(sample);
    expect(id).toMatch(/^COO-[0-9A-HJKMNP-TV-Z]{5}-[0-9A-HJKMNP-TV-Z]{5}$/);
  });

  it('换了盐就换一个身份', () => {
    expect(makeId(sample, 'a')).not.toBe(makeId(sample, 'b'));
  });

  it('主机名、CPU、MAC 都进哈希', () => {
    expect(makeId({ ...sample, hostname: 'other-pc' })).not.toBe(makeId(sample));
    expect(makeId({ ...sample, cpuModel: 'Intel i5' })).not.toBe(makeId(sample));
    expect(makeId({ ...sample, macs: ['00:1a:2b:3c:4d:5e'] })).not.toBe(makeId(sample));
  });

  it('MAC 顺序不影响结果', () => {
    const flipped = { ...sample, macs: [...sample.macs].reverse().sort() };
    expect(makeId(flipped)).toBe(makeId(sample));
  });

  it('规范串带版本号，格式变了不会静默沿用旧 ID', () => {
    expect(idPayload(sample, '')).toContain('coolink/1');
  });

  it('normalizeId 认大小写、缺连字符和多余分隔符', () => {
    expect(normalizeId('coo-3m7qa-9k2pd')).toBe('COO-3M7QA-9K2PD');
    expect(normalizeId('COO3M7QA9K2PD')).toBe('COO-3M7QA-9K2PD');
    expect(normalizeId('COO 3M7QA 9K2PD')).toBe('COO-3M7QA-9K2PD');
  });

  it('normalizeId 拒绝长度不对或含 I/L/O/U 的串', () => {
    expect(normalizeId('COO-00000-0000')).toBeNull();
    expect(normalizeId('COO-IIIII-11111')).toBeNull();
    expect(normalizeId(42)).toBeNull();
  });

  it('本机采集得到平台和至少一条可用字段', () => {
    const fp = collectFingerprint();
    expect(fp.platform).toBeTruthy();
    expect(fp.cpuCount).toBeGreaterThan(0);
    expect(Array.isArray(fp.macs)).toBe(true);
  });
});
