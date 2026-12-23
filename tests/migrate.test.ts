/**
 * 改名迁移：CooLink / coolink -> Coo Mesh / mesh。
 *
 * - config.json 的 worlds.coolink 段搬到 worlds.mesh（新段已有键优先），旧键删掉，留一份备份；
 * - 活配置对象立刻拿到旧值，本次启动就能按旧设置启用；
 * - <部署>/worlds/coolink/ 提示词覆盖目录搬到 worlds/mesh/，里面旧占位符/工具名/事件名换新；
 * - 万一存在旧数据目录（dataDir/coolink 或同级 /coolink），内容合进新目录；
 * - 迁移幂等：再跑一次什么都不改。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MESH_DEFAULTS } from '../src/config.ts';
import { MESH } from '../src/definition.ts';
import { migrateLegacyCoolink, replaceLegacyTokens } from '../src/migrate.ts';

let root = '';
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'mesh-migrate-')); });
afterEach(() => { rmSync(root, { recursive: true, force: true }); });

const readJson = (file: string): Record<string, unknown> => JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;

describe('从 coolink 迁到 mesh', () => {
  it('配置段搬家、删旧键、旧值立刻进活配置', () => {
    const botDir = join(root, 'companion');
    mkdirSync(botDir, { recursive: true });
    const configFile = join(botDir, 'config.json');
    writeFileSync(configFile, JSON.stringify({
      displayName: 'Coo',
      worlds: {
        coolink: {
          enabled: true,
          name: '汐',
          ownerName: '老大',
          mode: 'service',
          hubUrl: 'ws://127.0.0.1:45880/v1/socket',
          hubToken: 'tok',
          overlayOpacity: 0.7,
        },
        other: { enabled: false },
      },
    }));
    const cfg: Record<string, unknown> = { ...MESH_DEFAULTS };
    const result = migrateLegacyCoolink({ botDir, dataDir: join(botDir, 'data'), cfg });
    expect(result.configMigrated).toBe(true);
    expect(result.configBackup).toBe(`${configFile}.bak-before-mesh`);
    expect(existsSync(`${configFile}.bak-before-mesh`)).toBe(true);

    const saved = readJson(configFile) as { worlds: Record<string, Record<string, unknown>> };
    expect(saved.worlds.coolink).toBeUndefined();
    expect(saved.worlds.mesh).toMatchObject({
      enabled: true,
      name: '汐',
      ownerName: '老大',
      mode: 'service',
      hubToken: 'tok',
      overlayOpacity: 0.7,
    });
    expect(saved.worlds.other).toEqual({ enabled: false });
    // 当前进程的活配置也立刻按旧值启用，不用等下一次重启
    expect(cfg.enabled).toBe(true);
    expect(cfg.name).toBe('汐');
    expect(cfg.ownerName).toBe('老大');
    expect(cfg.hubToken).toBe('tok');

    // 幂等
    const again = migrateLegacyCoolink({ botDir, dataDir: join(botDir, 'data'), cfg });
    expect(again.configMigrated).toBe(false);
    expect(again.promptDirMoved).toBe(false);
    expect(readJson(configFile)).toEqual(saved);
  });

  it('新旧两段都存在时新段优先，旧段独有的键补进新段', () => {
    const botDir = join(root, 'bot');
    mkdirSync(botDir, { recursive: true });
    const configFile = join(botDir, 'config.json');
    writeFileSync(configFile, JSON.stringify({
      worlds: {
        coolink: { enabled: true, name: '旧名', ownerName: '旧主人', port: 46000 },
        mesh: { enabled: false, name: '新名' },
      },
    }));
    const cfg: Record<string, unknown> = { ...MESH_DEFAULTS, name: '新名', enabled: false };
    migrateLegacyCoolink({ botDir, cfg });
    const saved = readJson(configFile) as { worlds: Record<string, Record<string, unknown>> };
    expect(saved.worlds.coolink).toBeUndefined();
    expect(saved.worlds.mesh).toMatchObject({ name: '新名', enabled: false, ownerName: '旧主人', port: 46000 });
    expect(cfg.name).toBe('新名');
  });

  it('提示词覆盖目录搬家并替换旧占位符、工具名、事件名、显示名', () => {
    const botDir = join(root, 'bot');
    const oldDir = join(botDir, 'worlds', 'coolink');
    mkdirSync(oldDir, { recursive: true });
    writeFileSync(join(oldDir, 'ENV_PROMPT.md'), '{{coolink.self_id}} 用 coolink_peers 看 coolink.message；CooLink 改名前');
    const result = migrateLegacyCoolink({ botDir });
    expect(result.promptDirMoved).toBe(true);
    expect(existsSync(oldDir)).toBe(false);
    expect(readFileSync(join(botDir, 'worlds', 'mesh', 'ENV_PROMPT.md'), 'utf8')).toBe(
      '{{mesh.self_id}} 用 mesh_peers 看 mesh.message；Coo Mesh 改名前',
    );
    // 幂等
    expect(migrateLegacyCoolink({ botDir }).promptDirMoved).toBe(false);
  });

  it('旧数据目录存在时合进 dataDir，不覆盖已有文件', () => {
    const botDir = join(root, 'bot');
    const dataDir = join(botDir, 'data');
    mkdirSync(join(dataDir, 'coolink', 'media'), { recursive: true });
    writeFileSync(join(dataDir, 'coolink', 'identity.json'), 'old-identity');
    writeFileSync(join(dataDir, 'coolink', 'media', 'a.png'), 'old-media');
    writeFileSync(join(dataDir, 'peers.json'), 'existing-peers');
    const result = migrateLegacyCoolink({ botDir, dataDir });
    expect(result.dataDirsMoved.length).toBeGreaterThanOrEqual(2);
    expect(readFileSync(join(dataDir, 'identity.json'), 'utf8')).toBe('old-identity');
    expect(readFileSync(join(dataDir, 'media', 'a.png'), 'utf8')).toBe('old-media');
    expect(readFileSync(join(dataDir, 'peers.json'), 'utf8')).toBe('existing-peers');
    expect(existsSync(join(dataDir, 'coolink'))).toBe(false);
  });

  it('按 world id 分数据的布局：同级 coolink 迁到 mesh', () => {
    const parent = join(root, 'worlds-data');
    const dataDir = join(parent, 'mesh');
    mkdirSync(join(parent, 'coolink', 'media'), { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(parent, 'coolink', 'chat.jsonl'), '{"text":"hi"}\n');
    writeFileSync(join(parent, 'coolink', 'media', 'x.png'), 'img');
    const result = migrateLegacyCoolink({ botDir: join(root, 'bot'), dataDir });
    expect(result.dataDirsMoved.length).toBeGreaterThanOrEqual(2);
    expect(readFileSync(join(dataDir, 'chat.jsonl'), 'utf8')).toContain('hi');
    expect(readFileSync(join(dataDir, 'media', 'x.png'), 'utf8')).toBe('img');
    expect(existsSync(join(parent, 'coolink'))).toBe(false);
  });

  it('环境提示词占位符替换函数只换旧名字', () => {
    expect(replaceLegacyTokens('{{coolink.owner}} coolink_send coolink.message CooLink')).toBe(
      '{{mesh.owner}} mesh_send mesh.message Coo Mesh',
    );
    expect(replaceLegacyTokens('没有旧名字的话原样保留')).toBe('没有旧名字的话原样保留');
  });

  it('新世界 create 时会自动迁移旧配置并立刻生效', () => {
    const botDir = join(root, 'companion');
    const dataDir = join(botDir, 'data');
    mkdirSync(botDir, { recursive: true });
    writeFileSync(join(botDir, 'config.json'), JSON.stringify({
      worlds: { coolink: { enabled: true, name: '旧名', ownerName: '主人' } },
    }));
    const cfg = { ...MESH_DEFAULTS } as Record<string, unknown>;
    MESH.create({
      id: 'mesh',
      cfg,
      timezone: 'Asia/Shanghai',
      botName: 'Coo',
      botDir,
      packageDir: botDir,
      dataDir,
      repoRoot: botDir,
      secret: () => '',
      storeSecret: () => {},
      persist: () => {},
      restart: async () => {},
    } as never);
    expect(cfg.enabled).toBe(true);
    expect(cfg.name).toBe('旧名');
    const saved = readJson(join(botDir, 'config.json')) as { worlds: Record<string, unknown> };
    expect(saved.worlds.coolink).toBeUndefined();
    expect(saved.worlds.mesh).toMatchObject({ enabled: true, name: '旧名', ownerName: '主人' });
  });
});
