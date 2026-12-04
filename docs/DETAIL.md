# 远程访问 / Remote Access

## 它做什么

让当前这份 DSH Desktop 的界面**直接连另一台机器的 Host**：工作区、会话、模型、插件、余额都来自对端，UI 仍是本机这一套。侧栏底部「网关」入口切换，切换 = 改 transport + 重载页面。

## 为什么不是「直接连过去」

DSH Desktop 单 Host：壳启动时 `runProfile` 绑 `127.0.0.1`、随机端口，主窗口 `will-navigate` 只允许同源或 `dsh-app:`；客户端凭据是绑定 hostname+port 的签名 cookie（`SameSite=Strict`），跨站带不上。结论：不能切壳 URL，也不能让页面直接跨源连对端，只能在页面内部把传输层换掉。

## 组成

| 文件 | 作用 |
|---|---|
| `index.js` | Host 半：配对代理（`0.0.0.0:8790`）、`/pair`、`/r/<token>/**` 跨源通道、GUI 同源接口（`/__remote/gateways`、`/__remote/target`、`/__remote/status`）、`webserver/index-inject` 注入钩子 |
| `client.js` | Client 半：`sidebar.footer.action` 的「网关」按钮与面板；选中后 `POST /__remote/target` 并刷新页面 |
| `cordis.patch.yml` | 往 profile 插一行 `dsh-remote-access` |
| `locale/*.json` | 插件商店里的 title/description/detail |
| `icon.svg` | 插件图标 |

## 设置

| 项 | 位置 | 说明 |
|---|---|---|
| 端口 / 监听 / 允许网段 | `~/.dsh/remote-access/config.json` | 也可用 `DSH_REMOTE_ACCESS_PORT/BIND/CIDRS` |
| 网关列表 / 当前选中 | 同文件 `gateways` / `target` | `gateways` 每次请求现读 |
| 配对 token | `~/.dsh/remote-access/token` | 0600；删除并重启即轮换 |
| 宿主凭据 | 插件进程内存 | 不落盘，401 时自动刷新一次 |

## 验收记录（2026-12-04，DSH 0.2.2-rc.5 / macOS）

已实测：`/__remote/status` 的 running/cookieReady；`/r/<token>/` 200、错 token 401、OPTIONS 204 且 CORS 头回显；注入表里出现 `__DSHRA_TARGET__` 与 hook；Web 版经代理加载后完整渲染且 `routedHits` 增长；Electron 下侧栏「网关」按钮与面板渲染正常。
未完成：Desktop 页面重载后的端到端切换（需人工 ⌘R/重启 DSH）；跨机联调（hspc 当时离线）。

## 公网入口（2026-12-04）

- 链路：`https://dshgw.falm.asia` → 阿里云 nginx（8.145.55.251，LE 证书含 6 个 SAN）→ `127.0.0.1:18790` → frps → 本机 frpc（`~/frp/frpc.toml` 的 `mac-dshgw` 8790→18790）→ 插件代理 `127.0.0.1:8790`。
- nginx 配置在阿里云 `/etc/nginx/conf.d/falm-dshgw.conf`，WebSocket 变量在 `/etc/nginx/conf.d/00-upgrade-map.conf`；18790 没有 ufw 放行，只能本机 nginx 访问。
- 鉴权只有 `?pair=<token>` 一层（webview 无法弹 basic auth）。token 泄露就删 `~/.dsh/remote-access/token` 再重载插件轮换，旧链接立刻失效。
- 实测（2026-12-04 23:19）：无 cookie → 401；`/?pair=…` → 302 + Set-Cookie；带 cookie → 200（46188 B）；`/api/remote.mux` 经 TLS → 101；`/r/<token>/` → 200 且带 `access-control-allow-origin`；本地 Electron 台把 target 指向公网网关后 `routedHits` 递增、界面完整。
