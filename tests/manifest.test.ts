/**
 * 发布前检查（`pnpm check:extension`）在这台机器上跑不动：它经 tsx 转译，转译要 spawn 子进程。
 * 这里直接调用同一批函数——manifest 解析、自描述比对——把检查留在测试里。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXTENSION_API_VERSIONS, parseExtensionManifest } from 'cortico/extensions/manifest.ts';
import { checkDescribe } from 'cortico/extensions/describe-export.ts';
import { COOLINK } from '../src/definition.ts';

const pkgDir = process.cwd();
const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8')) as Record<string, unknown>;

let scratchDir: string;
beforeEach(() => { scratchDir = mkdtempSync(join(tmpdir(), 'coolink-check-')); });
afterEach(() => rmSync(scratchDir, { recursive: true, force: true }));

describe('扩展契约', () => {
  it('manifest 认得出是 world，契约版本与框架一致', () => {
    const parsed = parseExtensionManifest(pkg, 'en');
    if (!parsed.ok) throw new Error(`manifest 不合法：${parsed.reasons.join('；')}`);
    expect(parsed.manifest.kind).toBe('world');
    expect(parsed.manifest.api).toBe(EXTENSION_API_VERSIONS.world);
    expect(parsed.manifest.webUiClient).toBe('./webui/client.js');
  });

  it('包的 id 与定义一致', () => {
    expect(COOLINK.id).toBe('coolink');
    expect(pkg.name).toBe('cortico-world-coolink');
  });

  it('describe.json 与代码里的自描述逐字相同', async () => {
    const report = await checkDescribe('world', COOLINK, 'describe.json', {
      scratchDir,
      packageDir: pkgDir,
      repoRoot: pkgDir,
      language: 'en',
    });
    expect(report.failures).toEqual([]);
  });

  it('describe.json 会随包发布', () => {
    expect(pkg.files).toContain('describe.json');
  });

  it('每个工具的说明都是英文且不空', () => {
    for (const tool of COOLINK.describe!.tools) {
      expect(tool.description.length).toBeGreaterThan(20);
      expect(tool.description).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });

  it('事件都有中英说明', () => {
    for (const event of COOLINK.describe!.events) {
      const text = event.description as string | { zh?: string; en?: string };
      const zh = typeof text === 'string' ? text : text.zh ?? '';
      const en = typeof text === 'string' ? text : text.en ?? '';
      expect(zh.length).toBeGreaterThan(10);
      expect(en.length).toBeGreaterThan(10);
    }
  });
});
