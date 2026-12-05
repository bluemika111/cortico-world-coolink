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

  it('舞台是整块屏幕，不是一人一格', () => {
    const src = read('web/live.js');
    // 她的走廊 = 传给帧的 bounds.W。给成窗口宽度，她才能从最左边走到最右边；
    // 一格两百来像素的时候她只能原地蹭（这条以前踩过）。
    expect(src).toContain('function stageBox(');
    expect(src).toMatch(/Math\.max\(320,\s*Math\.round\(wall\.clientWidth/);
    expect(src).toContain('bounds: { ...view }');
    expect(src).not.toContain('WALK_ROOM');
    expect(src).not.toContain('--card-w');
  });

  it('走路、抛出去都是她自己算，这一页不重复实现一遍物理', () => {
    const src = read('web/live.js');
    // 以前这一页自己算重力和反弹，等于拖着格子飞；现在只把光标转给帧
    expect(src).not.toContain('GRAVITY');
    expect(src).not.toContain('stepFlight');
    expect(src).toContain("t: 'pointer'");
    for (const type of ["'down'", "'move'", "'up'"]) expect(src).toContain(type);
  });

  it('名字牌跟着她的脚走', () => {
    const src = read('web/live.js');
    expect(src).toContain('follow()');
    expect(src).toContain('layout?.box');
    // 牌子用 transform 摆到脚下（每帧一次），不是钉在格子里
    expect(src).toMatch(/plate\.style\.transform/);
  });

  it('飞的时候桌上只剩她：名字牌离地就淡掉', () => {
    const css = read('web/live.css');
    expect(css).toMatch(/\.coo\.free \.plate/);
    expect(css).toMatch(/\.coo\.free \.plate[^{]*\{[^}]*opacity: 0/);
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

  it('她发了话，头顶冒气泡', () => {
    const src = read('web/live.js');
    const css = read('web/live.css');
    expect(src).toContain('sayBubble');
    expect(src).toContain('BUBBLE_MS');
    // 只认「她发来的」：历史里 outgoing === true 的是我发出去的，不能冒成她的气泡
    expect(src).toContain('m.outgoing === true');
    // 重开窗口时不该把陈年旧话再演一遍
    expect(src).toContain('BUBBLE_FRESH_MS');
    // 气泡跟着她的头（不是钉在格子里），并且不吃鼠标
    expect(src).toMatch(/bubble\.style\.transform/);
    expect(css).toMatch(/\.coo \.bubble[^{]*\{[^}]*pointer-events: none/);
    expect(css).toContain('.coo .bubble.show');
  });

  it('牌子上那行是她说的话，不被我发的一句顶掉', () => {
    const src = read('web/live.js');
    // update 收到历史里她最后一条，优先用它；`peer.lastText` 只是回退
    expect(src).toMatch(/update\(peer, said\)/);
    expect(src).toContain('const heard = String(said?.text');
  });

  it('在她身上按右键，能改穿透和不透明度，移开 5 秒收起来', () => {
    const src = read('web/live.js');
    expect(src).toContain("el.className = 'sprite-menu'");
    expect(src).toContain('鼠标穿透');
    expect(src).toContain('不透明度');
    // 5 秒没人动才收，不是一移开就闪没
    expect(src).toMatch(/MENU_IDLE_MS = 5000/);
    expect(src).toContain('menuNudge');
    // 菜单自己的点击不能漏到页面上，否则点一下复选框菜单就没了
    expect(src).toContain('e.stopPropagation()');
    // 开了穿透就点不到她：菜单立刻收，鼠标还给桌面
    expect(src).toMatch(/if \(pass\.checked\) hideMenu\(\)/);
  });

  it('不透明度只淡立绘，不淡牌子与气泡', () => {
    const css = read('web/live.css');
    const src = read('web/live.js');
    // 变量挂在 .stage 上：她正在说话时，那句话还得看得清
    expect(css).toContain('var(--fig-opacity, 1)');
    const stageBlock = css.slice(css.indexOf('.coo .stage'), css.indexOf('}', css.indexOf('.coo .stage')));
    expect(stageBlock).toContain('--fig-opacity');
    expect(src).not.toMatch(/document\.body\.style\.opacity/);
    expect(src).toContain("setProperty('--fig-opacity'");
  });

  it('穿透开着时不再向宿主借鼠标', () => {
    const src = read('web/live.js');
    expect(src).toMatch(/setInteractive\?\.\(!sprite\.clickThrough/);
    // 开着穿透时右键菜单也开不出来，这点要在提示里说清楚去哪关
    expect(src).toContain('要关回来去「设置 → 互联」');
  });
});

describe('设置面板那一页', () => {
  it('client.js 也是能直接跑的 JS', () => {
    expect(syntaxErrors(read('webui/client.js'), 'client.js')).toEqual([]);
  });
});
