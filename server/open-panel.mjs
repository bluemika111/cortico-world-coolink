/** 从 config.json 读口令，打开管理面板；--print 只打印地址不打开浏览器。 */
import fs from 'node:fs';
import path from 'node:path';
import { exec } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
let cfg;
try {
  cfg = JSON.parse(fs.readFileSync(path.join(here, 'config.json'), 'utf8'));
} catch {
  console.error('读不到 config.json。请先运行一次 node hub.mjs 生成口令。');
  process.exit(1);
}
const adminToken = cfg.adminToken || '';
if (!adminToken) {
  console.error('config.json 里没有 adminToken。');
  process.exit(1);
}

const port = Number(cfg.port) > 0 ? Number(cfg.port) : 45880;
const url = `http://127.0.0.1:${port}/admin/?token=${encodeURIComponent(adminToken)}`;

if (process.argv.includes('--print')) {
  console.log(url);
} else {
  exec(`start "" "${url}"`, { shell: 'cmd.exe', windowsHide: true }, (err) => {
    if (err) console.error('打开浏览器失败：', err.message);
  });
  console.log(`已打开 http://127.0.0.1:${port}/admin/ （口令已自动填入）`);
}
