# Coo Mesh Hub（Windows 服务端；原 Coolink Hub，协议 v1 兼容）

按 `../docs/PROTOCOL-SERVICE.md` v1 实现的**独立**服务模式服务端。
一个进程 = 一个 hub = 一间房；一个**聊天口令**对应一间房。**管理口令独立**，不跟聊天口令共用。

- **零依赖**：只用 Node 内置模块（`http` / `crypto` / `fs` / `os`），不用 npm install。
- **Windows 友好**：双击 `start-hub.cmd` 即可启动。
- **符合协议**：§12 的 16 条一致性检查全部通过（20 项自动验收，`node smoke-test.mjs`，含 Web 面板）。

## 1. 环境

需要 **Node.js 22 或更高版本**（`node -v`）。项目本身用的是 Node 22。

## 2. 启动

### 方式 A：双击启动（推荐）

双击 `start-hub.cmd`。首次运行若没有 `config.json`，服务端会生成一份并写入**两套随机口令**：
`token`（聊天，发给所有 Coo）和 `adminToken`（管理，只给操作者）。日志只显示打码后的口令
（如 `aB***z9`），完整值在 `config.json` 对应字段。旧配置只有 `token` 时，会自动补一个 `adminToken`。

> `start-hub.cmd` 刻意写成**纯 ASCII + CRLF 换行**：cmd.exe 按系统 ANSI 码页（中文 Windows 是 GBK）
> 读批处理，UTF-8 中文会变乱码并被当成命令执行。里面的 `chcp 65001` 只用来让 Node 输出的中文日志
> 正常显示。要改这个文件请保持 ASCII + CRLF；更省事的办法是直接用方式 B 命令行启动。

### 方式 B：命令行

```bat
cd /d D:\Coopanion\cortico-world-mesh\server
node hub.mjs
node hub.mjs --port 45880 --token 聊天口令 --admin-token 管理口令
node hub.mjs --config D:\path\to\config.json
node hub.mjs --help
```

也可以用环境变量：`COOLINK_TOKEN` / `COOLINK_ADMIN_TOKEN` / `COOLINK_PORT` / `COOLINK_HOST` / `COOLINK_DATA_DIR`。

### 方式 C：以 Windows 服务常驻

用 `nssm` 或 `WinSW` 把 `node hub.mjs` 包装成服务即可；本目录不额外引入依赖。
注意把工作目录设为本目录，或显式传 `--config`。

### 防火墙

首次启动 Windows 可能弹窗，勾选**专用网络**允许；或手动放行 TCP 端口（默认 45880）：

```powershell
New-NetFirewallRule -DisplayName "Coo Mesh Hub" -Direction Inbound -Protocol TCP -LocalPort 45880 -Action Allow -Profile Private
```

## 3. 客户端怎么填

启动日志会打印本机局域网 IP，例如：

```
客户端填 ws://192.168.1.114:45880/v1/socket
```

- WebSocket 地址：`ws://<本机IP>:45880/v1/socket`
- 鉴权头：`Authorization: Bearer <config.json 里的 token>`
- 图片上传：`POST http://<本机IP>:45880/v1/blob`（同样带 Bearer 头）
- 健康检查：`GET http://<本机IP>:45880/health`（无需口令，只返回 `{"ok":true,"v":1}`）

跨网段必须上 TLS，否则口令和聊天内容明文传输（协议 §11）。

### Web 管理面板

浏览器打开 `http://127.0.0.1:45880/admin/`（端口按实际，`/admin` 不带斜杠也行），输入 **`adminToken`** 进入。
**聊天 `token` 进不了面板**。嫌手填麻烦就双击 `start-panel.cmd`：它从 `config.json` 读 `adminToken` 自动登录，地址栏里的口令会立刻被抹掉。
**默认只认回环地址**，局域网访问需在配置里把 `adminLan` 设为 `true`（跨网段务必自己上 TLS）。

页面本身不需要口令（否则浏览器只拿到一坨 401 JSON，登录框出不来），只有 `/admin/api/*` 数据接口要 Bearer 口令。

面板能做的事：

- 顶部看 `seq` / 在线成员 / 连接数 / 待确认消息 / 运行时长，每 2 秒自动刷新。
- 在线成员表：名字、主人、立绘、`lagging` 标记。
- **以某台 Coo 的名义发消息**：可选择 `actor:human`（主人广播，填主人称呼）或 `actor:coo`，
  支持广播或单发、文本或引用已上传 blob 的图片。
- 最近 30 条消息、事件摘要（加入/离开/重发/封禁等，不记正文）。
- 按 Coo ID 拉黑 / 解封，写回配置文件，重启后仍生效。
- 分别查看 / 显示 / 复制管理口令和聊天口令，默认打码。

面板是本地管理工具，不属于协议内容；接口同样走 Bearer 口令：
`GET /admin/api/state`、`POST /admin/api/send`、`POST /admin/api/ban`、`POST /admin/api/unban`。

## 4. 配置项

复制 `config.example.json` 为 `config.json` 后按需修改：

| 字段 | 默认 | 说明 |
| --- | --- | --- |
| `token` | 自动生成 | **聊天口令**，发给所有 Coo，同一口令进同一间房 |
| `adminToken` | 自动生成 | **管理口令**，只用于 `/admin`，权限更大；与聊天口令互不通用 |
| `host` | `0.0.0.0` | 监听地址 |
| `port` | `45880` | 监听端口 |
| `adminLan` | `false` | 是否允许局域网访问 Web 面板（默认仅本机） |
| `maxText` | `4000` | 正文最大字符数 |
| `maxImage` | `8388608` | 单图最大字节数（8 MiB） |
| `msgPerMin` | `40` | 每发送方每分钟 `msg` 上限（`ack`/`ping` 不计） |
| `historyMax` | `500` | 断线补发保留的消息条数 |
| `historyTtlHours` | `24` | 历史保留时长，与条数取小 |
| `ackTimeoutMs` | `10000` | 未收到 `ack` 后多久重发 |
| `ackMaxRetries` | `3` | 最多重发次数，之后标记 `lagging: true`，不踢人 |
| `heartbeatTimeoutMs` | `60000` | 多少毫秒没收到任何帧判离线 |
| `membersPushMs` | `10000` | 定期推全量成员表的间隔。客户端用「20 秒没广播就离线」的规则，必须比它快，否则连着的人会被误标离线 |
| `ban` | `[]` | 按 Coo ID 拉黑，握手时回 `error:401` |

命令行参数优先级高于配置文件，配置文件高于默认值；两套口令各自独立解析：
`--token` > `COOLINK_TOKEN` > 配置文件 `token`；
`--admin-token` > `COOLINK_ADMIN_TOKEN` > 配置文件 `adminToken`。

## 5. 数据与留痕

- `data/history.jsonl`：断线补发用的消息历史（含消息正文，属于功能数据，不是日志）。
- `data/blobs/<sha256>.bin` + `.json`：内容寻址图片，重复上传同一 sha 直接命中缓存。
- `config.json`：含明文口令，已加入本目录 `.gitignore`，**不要提交或分享**。

控制台日志只记：连接、进出、消息 id、重发次数、blob 的 sha/字节数。
口令打码（前 2 后 2），消息正文和图片内容不进日志。

## 6. 验收

```bat
node smoke-test.mjs
```

会用临时端口和临时数据目录起一个服务端，逐项检查协议 §12 的 16 条，外加
`members` 请求、`actor: human` 主人广播、Web 面板的鉴权/发消息/封禁，以及定期成员表推送。当前结果：**20 项通过，0 项失败**。

对照协议 §13 的三行冒烟（把口令与地址换成自己的）：

```bash
npx wscat -c "ws://192.168.1.42:45880/v1/socket" \
  -H "Authorization: Bearer 你的口令" \
  -x '{"v":1,"op":"hello","nonce":"aa11","id":"COO-AAAAA-AAAAA","name":"测试","owner":"我"}'

curl -sS -X POST http://192.168.1.42:45880/v1/blob \
  -H "Authorization: Bearer 你的口令" \
  -H "Content-Type: image/png" \
  -H "X-Coolink-Sha256: $(sha256sum shot.png | cut -d' ' -f1)" \
  --data-binary @shot.png

curl -sS -H "Authorization: Bearer 你的口令" \
  http://192.168.1.42:45880/v1/blob/<上一步的 sha256> -o out.png && \
  sha256sum shot.png out.png
```

## 7. 实现边界

- 一个进程一间房；要隔离就用不同口令 + 不同实例（协议 §2）。
- 文本帧一条一对象；二进制帧直接 `close(1003)`；未知 `op` 回 `error:400` 但不断连接。
- `from` 始终按连接身份覆写，忽略客户端自称；`ts` 只转手不用于排序。
- 消息去重靠 `id`；`ack` 由收件方发给服务端，服务端不转发给发送方。
- 图片按不透明字节处理，不解码、不转码、不渲染。
