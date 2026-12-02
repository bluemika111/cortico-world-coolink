/**
 * 生成 describe.json。平时跳过，需要时：
 *   COOLINK_WRITE_DESCRIBE=1 corepack pnpm exec vitest run tests/describe-write.test.ts
 * 改过工具、事件或环境提示词之后重跑它，否则 tests/manifest.test.ts 会失败。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { exportDescribe } from 'cortico/extensions/describe-export.ts';
import { COOLINK } from '../src/definition.ts';

const enabled = process.env.COOLINK_WRITE_DESCRIBE === '1';

describe.skipIf(!enabled)('生成 describe.json', () => {
  it('写出自描述文件', async () => {
    const scratchDir = mkdtempSync(join(tmpdir(), 'coolink-describe-'));
    try {
      const file = await exportDescribe('world', COOLINK, {
        scratchDir,
        packageDir: process.cwd(),
        repoRoot: process.cwd(),
        language: 'en',
      });
      expect(file).toBeTruthy();
      writeFileSync(join(process.cwd(), 'describe.json'), `${JSON.stringify(file, null, 2)}\n`, 'utf8');
    } finally {
      rmSync(scratchDir, { recursive: true, force: true });
    }
  });
});
