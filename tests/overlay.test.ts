import { describe, expect, it } from 'vitest';
import { overlayUrl } from '../src/overlay.ts';
import { OVERLAY_SCALE_DEFAULT, readAlign, readOverlayBottom, readOverlayScale } from '../src/config.ts';

describe('立绘墙摆法', () => {
  it('地址带上 max、贴边、离底和缩放', () => {
    const url = overlayUrl(45_872, 6, { align: 'left', bottom: 64, scale: 0.7 });
    expect(url).toBe('http://127.0.0.1:45872/live.html?bare=1&max=6&align=left&bottom=64&scale=0.7');
  });

  it('窗口编号写在地址上，页面才认得出自己是不是当前那扇', () => {
    const url = overlayUrl(45_872, 6, { align: 'right', bottom: 0, scale: 0.62 }, 'a1b2c3');
    expect(url).toContain('&sid=a1b2c3');
    // 没有编号（预览页）时不拼空参数
    expect(overlayUrl(45_872, 6, { align: 'right', bottom: 0, scale: 0.62 })).not.toContain('sid=');
  });

  it('给的数不体面也不会拼出坏地址', () => {
    const url = overlayUrl(12_345, 0, { align: 'center', bottom: -20, scale: 0.62 });
    expect(url).toContain('max=1');
    expect(url).toContain('bottom=0');
  });

  it('贴边只认 left / center / right', () => {
    expect(readAlign('left')).toBe('left');
    expect(readAlign('right')).toBe('right');
    expect(readAlign('center')).toBe('center');
    expect(readAlign('top')).toBe('center');
    expect(readAlign(undefined)).toBe('center');
  });

  it('缩放越界回到默认，二位小数', () => {
    expect(readOverlayScale(0.7)).toBe(0.7);
    expect(readOverlayScale('0.55')).toBe(0.55);
    expect(readOverlayScale(0.666)).toBe(0.67);
    expect(readOverlayScale(0.1)).toBe(OVERLAY_SCALE_DEFAULT);
    expect(readOverlayScale(9)).toBe(OVERLAY_SCALE_DEFAULT);
    expect(readOverlayScale(null)).toBe(OVERLAY_SCALE_DEFAULT);
  });

  it('离底是整数像素，越界回到 0', () => {
    expect(readOverlayBottom(120)).toBe(120);
    expect(readOverlayBottom(12.6)).toBe(13);
    expect(readOverlayBottom(-5)).toBe(0);
    expect(readOverlayBottom(1999)).toBe(0);
    expect(readOverlayBottom('')).toBe(0);
  });
});
