/**
 * 立绘：每个 ID 画一只固定配色的小家伙。不需要图片素材，也不联网——
 * 同一个 ID 在谁那边画出来都是同一只，备注换了脸不变。
 * 想要真图就把 `avatars/<ID>.png` 放进数据目录，HTTP 那边会优先用它。
 */
import { createHash } from 'node:crypto';

export interface Palette {
  hue: number;
  body: string;
  bodyDark: string;
  ear: string;
  blush: string;
}

export function paletteOf(id: string): Palette {
  const digest = createHash('sha256').update(id).digest();
  const hue = (digest[0] << 8 | digest[1]) % 360;
  return {
    hue,
    body: `hsl(${hue} 72% 72%)`,
    bodyDark: `hsl(${hue} 55% 58%)`,
    ear: `hsl(${(hue + 18) % 360} 70% 66%)`,
    blush: `hsl(${(hue + 320) % 360} 80% 78%)`,
  };
}

/** 96×96，透明底。label 是缩略字母，画不出来时至少认得出人。 */
export function chibiSvg(id: string, label = ''): string {
  const p = paletteOf(id);
  const initial = label.trim().slice(0, 1).toUpperCase() || '·';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" width="96" height="96" role="img" aria-label="${escapeXml(label || id)}">
  <defs>
    <linearGradient id="b" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="${p.body}"/>
      <stop offset="1" stop-color="${p.bodyDark}"/>
    </linearGradient>
  </defs>
  <ellipse cx="48" cy="88" rx="26" ry="5" fill="rgba(0,0,0,.18)"/>
  <path d="M30 36 L24 18 Q30 20 34 30 Z" fill="${p.ear}"/>
  <path d="M66 36 L72 18 Q66 20 62 30 Z" fill="${p.ear}"/>
  <ellipse cx="48" cy="72" rx="22" ry="17" fill="url(#b)"/>
  <circle cx="48" cy="47" r="25" fill="url(#b)"/>
  <ellipse cx="37" cy="52" rx="5.5" ry="3.4" fill="${p.blush}" opacity=".85"/>
  <ellipse cx="59" cy="52" rx="5.5" ry="3.4" fill="${p.blush}" opacity=".85"/>
  <ellipse cx="40" cy="45" rx="3.2" ry="4" fill="#1b1b22"/>
  <ellipse cx="56" cy="45" rx="3.2" ry="4" fill="#1b1b22"/>
  <circle cx="41" cy="43.6" r="1" fill="#fff"/>
  <circle cx="57" cy="43.6" r="1" fill="#fff"/>
  <path d="M45 54 Q48 57 51 54" stroke="#1b1b22" stroke-width="1.6" fill="none" stroke-linecap="round"/>
  <text x="48" y="83" text-anchor="middle" font-family="system-ui, sans-serif" font-size="9" fill="rgba(255,255,255,.9)">${escapeXml(initial)}</text>
</svg>`;
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}
