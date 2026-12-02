import { describe, expect, it } from 'vitest';
import {
  MAX_IMAGE_BYTES,
  MAX_TEXT,
  cleanFigure,
  parseAnnouncement,
  parseMessage,
  safeFileName,
  SeenMessages,
  cleanName,
} from '../src/protocol.ts';

const PNG_1PX = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

const announcement = {
  t: 'hi',
  v: 1,
  id: 'COO-3M7QA-9K2PD',
  name: '阿蓝',
  port: 45872,
  instance: 'abc',
  avatar: false,
  secret: true,
};

describe('发现包', () => {
  it('正常包原样收下，名字去掉控制字符', () => {
    const parsed = parseAnnouncement({ ...announcement, name: '  阿\n蓝  ' });
    expect(parsed).not.toBeNull();
    expect(parsed!.id).toBe('COO-3M7QA-9K2PD');
    expect(parsed!.name).toBe('阿 蓝');
    expect(parsed!.secret).toBe(true);
  });

  it('端口越界或不是 hi 的包整包丢掉', () => {
    expect(parseAnnouncement({ ...announcement, port: 80 })).toBeNull();
    expect(parseAnnouncement({ ...announcement, port: 'x' })).toBeNull();
    expect(parseAnnouncement({ ...announcement, t: 'bye' })).toBeNull();
    expect(parseAnnouncement(null)).toBeNull();
  });

  it('ID 不合法就不认这个包', () => {
    expect(parseAnnouncement({ ...announcement, id: 'hello' })).toBeNull();
  });

  it('名字缺失时回落到 ID', () => {
    const parsed = parseAnnouncement({ ...announcement, name: '' });
    expect(parsed!.name).toBe('COO-3M7QA-9K2PD');
  });
});

describe('聊天消息', () => {
  const base = { v: 1, id: 'm1', from: 'COO-3M7QA-9K2PD', name: '阿蓝', text: '晚上好' };

  it('纯文字', () => {
    const parsed = parseMessage(base, 1000);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.message.text).toBe('晚上好');
    expect(parsed.message.image).toBeNull();
    expect(parsed.message.sentAt).toBe(new Date(1000).toISOString());
  });

  it('图片会被解码成字节，名字按 mime 兜底', () => {
    const parsed = parseMessage(
      { ...base, text: '', image: { mime: 'image/png', data: PNG_1PX } },
      1000,
    );
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.message.image?.mime).toBe('image/png');
    expect(parsed.message.image?.bytes.byteLength).toBeGreaterThan(50);
    expect(parsed.message.image?.name).toBe('image.png');
  });

  it('文字和图片都没有就拒绝', () => {
    expect(parseMessage({ ...base, text: '   ' }, 0)).toEqual({ ok: false, reason: expect.any(String) });
  });

  it('超长文字、非图片 mime、空图都拒绝', () => {
    expect(parseMessage({ ...base, text: 'x'.repeat(MAX_TEXT + 1) }, 0).ok).toBe(false);
    expect(parseMessage({ ...base, image: { mime: 'text/plain', data: 'aaa' } }, 0).ok).toBe(false);
    expect(parseMessage({ ...base, image: { mime: 'image/png', data: '' } }, 0).ok).toBe(false);
  });

  it('声称很小但解出来超过上限也拒绝', () => {
    const huge = Buffer.alloc(MAX_IMAGE_BYTES + 10).toString('base64');
    const parsed = parseMessage({ ...base, image: { mime: 'image/png', data: huge } }, 0);
    expect(parsed.ok).toBe(false);
  });

  it('from 不是合法 ID 就不收', () => {
    expect(parseMessage({ ...base, from: 'nobody' }, 0).ok).toBe(false);
  });

  it('消息 id 缺失就不收：去重靠它', () => {
    expect(parseMessage({ ...base, id: '' }, 0).ok).toBe(false);
  });
});

describe('去重表', () => {
  it('第一次见到返回 true，第二次 false', () => {
    const seen = new SeenMessages(2);
    expect(seen.add('a')).toBe(true);
    expect(seen.add('a')).toBe(false);
  });

  it('超过容量后最旧的被忘掉', () => {
    const seen = new SeenMessages(2);
    seen.add('a');
    seen.add('b');
    seen.add('c');
    expect(seen.has('a')).toBe(false);
    expect(seen.add('a')).toBe(true);
  });
});

describe('文件名', () => {
  it('去掉路径与非法字符', () => {
    expect(safeFileName('C:\\pics\\猫<1>.png')).toBe('猫_1_.png');
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName('')).toBe('image');
  });

  it('名字最多 40 字，空白折成一个空格', () => {
    expect(cleanName('  a   b  ', 'x')).toBe('a b');
    expect(cleanName('字'.repeat(60), 'x').length).toBe(40);
    expect(cleanName(null, 'fallback')).toBe('fallback');
  });
});

describe('立绘身份', () => {
  it('发现包里的立绘跟着解析出来', () => {
    const parsed = parseAnnouncement({
      t: 'hi',
      v: 1,
      id: 'COO-3M7QA-9K2PD',
      name: '阿蓝',
      port: 45872,
      instance: 'i1',
      figure: { id: 'whale', scheme: 'deepseek-cape' },
    });
    expect(parsed?.figure).toEqual({ id: 'whale', scheme: 'deepseek-cape' });
  });

  it('没报立绘就是没有，不瞎猜一套', () => {
    const parsed = parseAnnouncement({ t: 'hi', v: 1, id: 'COO-3M7QA-9K2PD', name: '甲', port: 45872 });
    expect(parsed?.figure).toBeUndefined();
  });

  it('洗掉路径与怪字符；洗不干净当没报', () => {
    expect(cleanFigure({ id: '../whale', scheme: 'deepseek-cape' })).toEqual({ id: 'whale', scheme: 'deepseek-cape' });
    expect(cleanFigure({ id: 'whale', scheme: '<script>' })).toEqual({ id: 'whale', scheme: 'script' });
    expect(cleanFigure({ id: 'whale' })).toBeNull();
    expect(cleanFigure({ id: 'whale', scheme: '   ' })).toBeNull();
    expect(cleanFigure(null)).toBeNull();
  });
});
