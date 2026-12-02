/**
 * 开发用：给立绘窗喂一份假状态，不用真的起 Coopanion。
 *   node tools/fake-state.mjs            # 127.0.0.1:46900
 *   powershell -ExecutionPolicy Bypass -File scripts/overlay.ps1 -Port 46900
 * 可以配 -Snapshot 把窗口渲染成 PNG 再退出，用来检查版式。
 */
import { createServer } from 'node:http';

const port = Number(process.env.PORT || 46900);

const peers = [
  { id: 'COO-3M7QA-9K2PD', display: '阿蓝', online: true, lastText: '晚上好呀，今天的天空是橘子味的', lastSeenText: '在线', address: '192.168.1.7', port: 45872 },
  { id: 'COO-7K2PD-4M9QF', display: '楼下那台', online: true, lastText: '刚烤了饼干', lastSeenText: '在线', address: '192.168.1.9', port: 45873 },
  { id: 'COO-9QF3M-2PD7K', display: '小海', online: false, lastText: '晚安', lastSeenText: '11/30 22:10', address: '192.168.1.11', port: 45874 },
];

const server = createServer((req, res) => {
  if (req.url === '/api/state') {
    const body = JSON.stringify({ self: { id: 'COO-SELF0-00000', name: '测试', port }, peers, online: 2, hint: '' });
    res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
    res.end(body);
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(port, '127.0.0.1', () => console.log(`fake state on http://127.0.0.1:${port}`));
