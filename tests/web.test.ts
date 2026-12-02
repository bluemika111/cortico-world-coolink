/**
 * 前端那两页的静态检查。
 *
 * 这里没有 DOM，跑不了真行为；但至少能挡住「脚本里有浏览器不认的语法」这一类事故——
 * 之前 `web/live.js` 里混进过 TypeScript 注解，整面墙在浏览器里一声不响地不跑，
 * 页面上什么错都看不到。所以这两页只做「能编译」的检查，不执行。
 */
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const read = (p: string): string => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

/** 解析一遍，只报语法错（类型检查不归这里管）。 */
function syntaxErrors(src: string, fileName: string): string[] {
  const out = ts.transpileModule(src, {
    fileName,
    reportDiagnostics: true,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
  });
  return (out.diagnostics ?? []).map((d) =>
    ts.flattenDiagnosticMessageText(d.messageText, '\n'),
  );
}

describe('立绘墙那一页', () => {
  it('live.js 是可以直接丢给浏览器的纯 JS', () => {
    expect(syntaxErrors(read('web/live.js'), 'live.js')).toEqual([]);
  });

  it('live.js 不写类型注解（没有编译步骤）', () => {
    const src = read('web/live.js');
    // `const x: string = …`、`function f(a: number)`、`as HTMLElement` 都不该出现
    expect(src).not.toMatch(/\b(?:const|let|var)\s+\w+\s*:/);
    expect(src).not.toMatch(/\)\s*:\s*(?:void|string|number|boolean|any)\b/);
  });

  it('页面引了脚本和样式', () => {
    const html = read('web/live.html');
    expect(html).toContain('/live.js');
    expect(html).toContain('/live.css');
  });

  it('鼠标是向宿主借的，不是常开', () => {
    const src = read('web/live.js');
    // 窗口平时穿透；只有光标落到她身上才要鼠标，而且每次光标上报都续租
    expect(src).toContain('setInteractive');
    expect(src).toContain('onCursor');
  });

  it('命中判定用帧报上来的身位，不按整格算', () => {
    const src = read('web/live.js');
    expect(src).toContain("m.t === 'frame'");
    expect(src).toContain('layout?.hit');
  });

  it('抛出去要有重力和落地', () => {
    const src = read('web/live.js');
    expect(src).toContain('GRAVITY');
    expect(src).toContain('stepFlight');
  });

  it('窗口编号对不上就自己退场', () => {
    const src = read('web/live.js');
    // 地址上的 sid 要和 /api/state 里的 overlayToken 一致；不一致说明这扇窗已经过期
    expect(src).toContain("params.get('sid')");
    expect(src).toContain('self.overlayToken !== SID');
    expect(src).toContain('function retire(');
  });

  it('一台机器只站一个人', () => {
    const src = read('web/live.js');
    // 同一地址的两条记录（换过 ID、装过两次扩展）只画一格
    expect(src).toContain('pickOnePerMachine');
    expect(src).toContain("`ip:${addr}`");
  });
});

describe('设置面板那一页', () => {
  it('client.js 也是能直接跑的 JS', () => {
    expect(syntaxErrors(read('webui/client.js'), 'client.js')).toEqual([]);
  });
});
