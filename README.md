# dsh-remote-access

把**另一台机器**的 DSH 接进当前这份 DSH Desktop 的窗口：侧栏底部一个「网关」入口，选一台远端机器，主窗口里就铺开它的工作区（会话、模型、插件、余额都来自那台机器），右下角一个小胶囊「← 本机」切回来。

两点如实说明：

- 远端那份以 `?embed=1` 打开，会隐藏它自己的侧栏，所以看到的是内容区，不是"另一个带侧栏的窗口"；
- 这不是"改写请求让本地 UI 直连远端 Host"。DSH Desktop 的 transport 由 Electron 壳在隔离世界注入，页面世界拿不到（本插件 0.2.5–0.2.7 试过 `__DSH_TRANSPORT__` + fetch/WS 补丁，日志证明 hook 能跑但永远看不到该对象），所以采用 webview 承载远端 UI。

- 默认只走局域网，不需要 DSH 账号、不经任何第三方中转；也可以把本机网关挂到自己的公网入口上（见「公网入口」）；
- 两端都装本插件即可互相进入对方的工作区；
- 普通浏览器也能用配对链接打开同一份界面。

## 公网入口（可选，2026-12-04 起 falm 环境在用）

不想只限局域网时，把本机代理挂到自己的反向代理上即可，链路上没有第三方中转：

```
浏览器/远端 DSH ──TLS──> 自建 nginx（dshgw.example.com） ──> 127.0.0.1:<frp 回源端口> ──> frps ──> 本机 127.0.0.1:8790
```

nginx 侧要点：`proxy_http_version 1.1` + 透传 `Upgrade`/`Connection`（`/api/remote.mux` 是 WebSocket）、`proxy_buffering off`（`/plugins/events` 是 SSE）、`proxy_read_timeout` 放大、`client_max_body_size` 放大。**不要**在这层加 basic auth：DSH 的 webview 弹不出密码框，鉴权仍由 `?pair=<token>` 承担。

## 它怎么工作

DSH Desktop 是单 Host 架构：壳启动时只加载本机 Host 上报的 URL，主窗口禁止跨源导航，客户端凭据是绑定 hostname+port 的签名 cookie。所以「换 Host」只能在页面内部换传输层：

1. **Host 半**（主机进程）：在本机起一个带配对认证的反向代理（默认 `0.0.0.0:8790`），用本机 token 自举出宿主 cookie，转发时把 `Host`/`Origin`/`Referer` 改写成 `127.0.0.1:<webPort>`，WebSocket 一起隧道；另开一条 `/r/<token>/**` 的跨源通道（带 CORS、靠路径 token 认人），用于脚本/诊断直连本机 Host。
2. **注入钩子**：选过远端网关后，插件通过 `webserver/index-inject` 往页面 head 注入一小段脚本，把 `fetch` / `WebSocket` / `EventSource` 与 `__DSH_TRANSPORT__.streamBaseUrl` 一起重定向到 `<远端>/r/<token>`。于是这份界面拉到的东西全来自远端。
3. **Client 半**：侧栏 `sidebar.footer.action` 里的「网关」按钮，列出本机与 `gateways`；点远端 = `POST /__remote/target` 写配置、刷新页面。

## 安装（另一台 DSH）

```bash
git clone https://github.com/Falm1/dsh-remote-access.git
```

然后在 DSH 的插件管理器里把这个目录作为 bundle 安装（`plugin_manager` 的 `install_bundle`，target 填**绝对路径**），或者把目录加进 `~/.dsh/profiles/<profile>/package.json` 的依赖并列入 `dsh.profile.bundles`。装完重载插件或重启 DSH。

包结构（DSH 插件规范）：

```json
{
  "name": "@local/dsh-remote-access",
  "type": "module",
  "exports": {
    ".": "./index.js",
    "./client": "./client.js",
    "./locale/*.json": "./locale/*.json",
    "./icon": "./icon.svg"
  },
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": { "platform": "web", "immediately": true, "inject": ["@deepseek-ai/dsh-client-ui-conversation"] }
  }
}
```

`index.js` 是 Host 半（导出 `name` / `inject` / `apply`），`client.js` 是 Client 半（`window.__ModuleLoader__.load({ id, factory })`），`cordis.patch.yml` 往 profile 里插一行 `dsh-remote-access`。

## 配置远程地址

配置在 `~/.dsh/remote-access/config.json`（0600，首次启动自动写入）：

```json
{
  "enabled": true,
  "port": 8790,
  "bind": "0.0.0.0",
  "allowedCidrs": "127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16",
  "gateways": [
    { "name": "Mac mini", "url": "http://10.166.84.239:8790/?pair=<对端 token>" }
  ],
  "target": null
}
```

- **对端地址就是对方 `/pair` 页给出的链接**（`http://<对端IP>:8790/?pair=<token>`）。打开 `http://127.0.0.1:8790/pair` 能直接复制本机的链接，发给对方。
- `target` 是当前选中的网关 id（`gw-1`、`gw-2`…，按 `gateways` 顺序）；在侧栏点一下会自动写，不用手改。
- `gateways` 每次请求现读，改完刷新面板就能看到，不必重启。
- 前三项也可用 `DSH_REMOTE_ACCESS_PORT` / `_BIND` / `_CIDRS` 覆盖。
- 配对 token 在 `~/.dsh/remote-access/token`（0600）；删除它并重启 DSH 即轮换，所有旧链接和 cookie 一起失效。

两端互配的例子：Mac 的 `gateways` 里放 hspc 的 pair 链接，hspc 的 `gateways` 里放 Mac 的 pair 链接，两边就都能点进对方的工作区。

## 安全

- 只接受 `allowedCidrs` 内的来源；配对 token 等同本机登录凭据，只发给信任的机器。
- 不要把这个端口映射到公网（不放 Cloudflare / frp / 路由器端口转发）。
- `/pair`、`/__remote/status` 只允许回环访问；`/r/<token>` 需要 token。
- token 一旦出现在聊天、截图或提交里，按泄露处理：删文件、重启 DSH。

## 排查

- `curl http://127.0.0.1:8790/__remote/status`：`running`、`cookieReady`、`routedHits`（HTTP/WS 各计一次）。
- 侧栏按钮显示「（未生效）」= 页面还没重新加载、注入脚本没跑；⌘R 一次，必要时退出重开 DSH。
- 想回本机：面板点「本机 DSH（当前窗口）」，或 `curl -X POST http://127.0.0.1:52263/__remote/target -H 'Content-Type: application/json' -d '{"target":null}'` 后 ⌘R。

## 已验证 / 未验证

已验证（2026-12-04，DSH 0.2.2-rc.5，macOS）：代理端口与配对、`/r/` 通道 CORS 与 token、注入后 Web 版页面完整渲染并走 `/r/`（`routedHits` 增长）、Electron 下侧栏入口与面板样式。
未验证：Desktop 页面真正重载后的端到端切换、跨机（hspc 当时离线）、模型切换后的额度归属。
