/**
 * 立绘两项（穿透、不透明度）的两份值怎么让步。
 *
 * 这里最容易出错的地方不是读写，是「重启之后谁说了算」：右键调的值存在本机，
 * 设置页改的是 config；两边都动过之后，用户看到的必须是他最后动的那一边。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { readSpritePrefs, resolveSprite, writeSpritePrefs } from '../src/overlay-prefs.ts';

let dir = '';
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = '';
});

const cfg = (clickThrough: boolean, opacity: number) => ({ clickThrough, opacity });
const prefs = (clickThrough: boolean, opacity: number, at: { clickThrough: boolean; opacity: number }) => ({
  clickThrough,
  opacity,
  at,
});

describe('立绘的两项现场设置', () => {
  it('没有落盘的值时，用配置', () => {
    const r = resolveSprite(cfg(true, 0.7), null);
    expect(r.value).toEqual({ clickThrough: true, opacity: 0.7 });
    expect(r.source).toBe('config');
    expect(r.drift).toBe(false);
  });

  it('落盘的值与配置一致时，用落盘的值（右键调的活下来）', () => {
    // at 记的是写入那一刻的配置，与现在的配置相等 —— 没人从设置页动过
    const r = resolveSprite(cfg(false, 1), prefs(true, 0.35, cfg(false, 1)));
    expect(r.value).toEqual({ clickThrough: true, opacity: 0.35 });
    expect(r.source).toBe('prefs');
    expect(r.drift).toBe(false);
  });

  it('设置页只改了不透明度：穿透那一项还是右键调的', () => {
    // 右键把穿透打开、不透明度调到 0.35，随后设置页把不透明度改成 0.8
    const r = resolveSprite(cfg(false, 0.8), prefs(true, 0.35, cfg(false, 1)));
    expect(r.value).toEqual({ clickThrough: true, opacity: 0.8 });
    expect(r.source).toBe('mixed');
    expect(r.drift).toBe(true);
  });

  it('设置页只改了穿透：不透明度那一项还是右键调的', () => {
    const r = resolveSprite(cfg(true, 1), prefs(false, 0.5, cfg(false, 1)));
    expect(r.value).toEqual({ clickThrough: true, opacity: 0.5 });
    expect(r.source).toBe('mixed');
    expect(r.drift).toBe(true);
  });

  it('两项都被别处改过：整份以配置为准', () => {
    const r = resolveSprite(cfg(true, 0.6), prefs(false, 0.5, cfg(false, 1)));
    expect(r.value).toEqual({ clickThrough: true, opacity: 0.6 });
    expect(r.source).toBe('config');
    expect(r.drift).toBe(true);
  });

  it('文件坏了就当没有，不让一个坏文件把立绘拦在门外', () => {
    dir = mkdtempSync(join(tmpdir(), 'coolink-sprite-'));
    writeFileSync(join(dir, 'overlay.json'), '{ 这不是 json', 'utf8');
    expect(readSpritePrefs(dir)).toBeNull();
  });

  it('缺字段时落到安全值', () => {
    dir = mkdtempSync(join(tmpdir(), 'coolink-sprite-'));
    writeFileSync(join(dir, 'overlay.json'), JSON.stringify({ opacity: 0.4 }), 'utf8');
    const p = readSpritePrefs(dir);
    expect(p).not.toBeNull();
    expect(p?.clickThrough).toBe(false);
    expect(p?.opacity).toBe(0.4);
    expect(p?.at).toEqual({ clickThrough: false, opacity: 1 });
  });

  it('写进去再读出来是同一份', async () => {
    dir = mkdtempSync(join(tmpdir(), 'coolink-sprite-'));
    const value = prefs(true, 0.55, cfg(false, 1));
    await writeSpritePrefs(dir, value);
    expect(readSpritePrefs(dir)).toEqual(value);
  });

  it('连着保存好几次也不会写出半个 JSON', async () => {
    dir = mkdtempSync(join(tmpdir(), 'coolink-sprite-'));
    // 拖一次不透明度会连着报好几次；以前并发写会把上一份的尾巴留在文件里
    const writes = Array.from({ length: 20 }, (_, i) =>
      writeSpritePrefs(dir, prefs(true, 0.2 + i * 0.03, cfg(false, 1))),
    );
    await Promise.all(writes);
    const p = readSpritePrefs(dir);
    expect(p).not.toBeNull();
    expect(p?.opacity).toBeCloseTo(0.77, 2);
  });

  it('没有数据目录就安静地跳过', async () => {
    await writeSpritePrefs(undefined, prefs(true, 0.5, cfg(false, 1)));
    expect(readSpritePrefs(undefined)).toBeNull();
  });
});
