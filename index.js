/**
 * @local/dsh-remote-access —— 让另一台机器上的 DSH Desktop 浏览器标签页访问本机 GUI。
 *
 * 背景：DSH Desktop 的 web server 只绑 127.0.0.1，且客户端凭据是「绑定 hostname+port 的签名 cookie」，
 * 跨站直连带不上 cookie。因此本插件在本机起一个只读转发层：
 *   1. 用 ctx.connection.authenticatedUrl() 自举出本机合法 cookie（进程内保存，不落盘）；
 *   2. 在 0.0.0.0:port 上接受远程请求，用自己的配对 cookie 认证；
 *   3. 把请求的 Host / Origin / Referer 改写成 127.0.0.1:<webPort> 并附上本机 cookie 转发；
 *   4. WebSocket 升级（/api/remote.mux）原样双向管道。
 *
 * 远程浏览器打开 http://<本机局域网 IP>:<port>/?pair=<token> 即得到完整本机 GUI。
 * 配置：~/.dsh/remote-access/config.json（可用 DSH_REMOTE_ACCESS_* 环境变量覆盖）。
 */
import http from 'node:http'
import os from 'node:os'
import { existsSync } from 'node:fs'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import zlib from 'node:zlib'

export const name = 'dsh-remote-access'
export const inject = ['webServer', 'connection']

const COOKIE = 'dshra_session'
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade',
])
const PLUGIN_VERSION = '0.3.1'
const DEFAULTS = {
  enabled: true,
  port: 8790,
  bind: '0.0.0.0',
  allowedCidrs: '127.0.0.1/32,10.0.0.0/8,172.16.0.0/12,192.168.0.0/16',
  gateways: [],
  /** 选中的远端网关 id（工作区来自哪台机器）；null = 本机。 */
  target: null,
  /** 本机的公网入口（如 https://dshgw.falm.asia），配了就在 /pair 页给出公网配对链接。 */
  publicUrl: '',
}

/** IPv4 网段匹配；IPv4-mapped IPv6 先归一化。 */
function normalizeIp(ip) {
  if (!ip) return ''
  return ip.startsWith('::ffff:') ? ip.slice(7) : ip
}

function ipToInt(ip) {
  const parts = ip.split('.')
  if (parts.length !== 4) return null
  let n = 0
  for (const p of parts) {
    const v = Number(p)
    if (!Number.isInteger(v) || v < 0 || v > 255) return null
    n = (n << 8) | v
  }
  return n >>> 0
}

function cidrMatch(ip, cidr) {
  const [base, bitsRaw] = cidr.split('/')
  const bits = Number(bitsRaw ?? 32)
  const a = ipToInt(ip)
  const b = ipToInt(String(base ?? '').trim())
  if (a === null || b === null || !Number.isInteger(bits) || bits < 0 || bits > 32) return false
  if (bits === 0) return true
  const mask = bits === 32 ? 0xffffffff : (~0 << (32 - bits)) >>> 0
  return (a & mask) === (b & mask)
}

function lanAddresses() {
  const out = []
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list ?? []) {
      if (item.family === 'IPv4' && !item.internal) out.push({ name, address: item.address })
    }
  }
  return out
}

/**
 * 管理端点（/pair、/__remote/*）只给真的在本机打开的页面。
 * 经阿里云入口进来的请求，TCP 源地址也是 127.0.0.1（frpc 跑在本机），
 * 所以只认 Host 头：必须是 127.0.0.1 / localhost。
 */
/**
 * 判断请求是不是「真的在本机发起」：
 * 经过 nginx / frpc 进来时，源地址会被伪装成 127.0.0.1，所以不能只看 socket 地址，
 * 还要看代理头（x-forwarded-for / x-real-ip / x-forwarded-proto）——有这些就一律不算本机。
 */
function loopbackOnly(req) {
  const forwarded = req.headers['x-forwarded-for'] ?? req.headers['x-real-ip'] ?? req.headers['x-forwarded-proto']
  if (forwarded) return false
  const ip = String(req.socket.remoteAddress ?? '')
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1'
}

function localHostHeader(req) {
  const host = String(req.headers.host ?? '').toLowerCase()
  const name = host.replace(/:\d+$/, '')
  if (!(name === '127.0.0.1' || name === 'localhost' || name === '[::1]' || name === '::1')) return false
  return loopbackOnly(req)
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

/**
 * 选过远端网关后，把这份页面的 DSH 流量全部改到 `${origin}/r/${token}`：
 * - HTTP：包一层 fetch，把以 `/` 开头的路径和本地 origin 前缀换成远端通道（`/__remote/` 除外）
 * - 实时：包 WebSocket / EventSource
 * - `__DSH_TRANSPORT__.streamBaseUrl` 里的 WS mux 走同一前缀
 * 只动网络，不动 DOM：界面、主题、语言仍是本机这一套。
 */
const TRANSPORT_HOOK = [
  '(function () {',
  '  try {',
  '    var target = globalThis.__DSHRA_TARGET__;',
  '    if (!target) {',
  '      try {',
  '        var xhr = new XMLHttpRequest();',
  '        xhr.open("GET", "/__remote/gateways", false);',
  '        xhr.send(null);',
  '        var data = JSON.parse(xhr.responseText);',
  '        if (data && data.target) {',
  '          var list = data.gateways || [];',
  '          for (var i = 0; i < list.length; i += 1) {',
  '            if (list[i] && list[i].id === data.target) target = list[i];',
  '          }',
  '        }',
  '      } catch (err) { /* 读不到就按本机跑 */ }',
  '    }',
  '    if (!target || !target.origin || !target.token) {',
  '      try { var nb = new XMLHttpRequest(); nb.open("POST", "/__remote/client-log", true); nb.send(JSON.stringify({ entry: "hook: no target" })); } catch (e) {}',
  '      return;',
  '    }',
  '    globalThis.__DSHRA_TARGET__ = target;',
  '    globalThis.__DSHRA_APPLIED__ = true;',
  '    try { document.title = "DSH ⟷ " + target.name; } catch (e) {}',
  '    try { var beacon = new XMLHttpRequest(); beacon.open("POST", "/__remote/client-log", true); beacon.send(JSON.stringify({ entry: "hook: " + target.name + " -> " + target.origin })); } catch (e) {}',
  '    var base = String(target.origin).replace(/\\/+$/, "") + "/r/" + encodeURIComponent(target.token) + "/";',
  '    var localOrigin = location.origin;',
  '    function rewrite(input) {',
  '      if (typeof input !== "string") {',
  '        if (input && typeof input.url === "string") {',
  '          var next = rewrite(input.url);',
  '          if (next !== input.url) return new Request(next, input);',
  '        }',
  '        return input;',
  '      }',
  '      if (input.indexOf("/__remote/") === 0) return input;',
  '      if (input.charAt(0) === "/" && input.charAt(1) !== "/") return base + input.slice(1);',
  '      if (localOrigin && input.indexOf(localOrigin + "/") === 0) return base + input.slice(localOrigin.length + 1);',
  '      return input;',
  '    }',
  '    var rawFetch = globalThis.fetch;',
  '    if (typeof rawFetch === "function") {',
  '      globalThis.fetch = function (input, init) { return rawFetch.call(this, rewrite(input), init); };',
  '    }',
  '    var RawWebSocket = globalThis.WebSocket;',
  '    if (typeof RawWebSocket === "function") {',
  '      var PatchedWebSocket = function (url, protocols) {',
  '        return protocols === undefined ? new RawWebSocket(rewrite(String(url))) : new RawWebSocket(rewrite(String(url)), protocols);',
  '      };',
  '      PatchedWebSocket.prototype = RawWebSocket.prototype;',
  '      PatchedWebSocket.CONNECTING = RawWebSocket.CONNECTING;',
  '      PatchedWebSocket.OPEN = RawWebSocket.OPEN;',
  '      PatchedWebSocket.CLOSING = RawWebSocket.CLOSING;',
  '      PatchedWebSocket.CLOSED = RawWebSocket.CLOSED;',
  '      globalThis.WebSocket = PatchedWebSocket;',
  '    }',
  '    var RawEventSource = globalThis.EventSource;',
  '    if (typeof RawEventSource === "function") {',
  '      globalThis.EventSource = function (url, config) { return new RawEventSource(rewrite(String(url)), config); };',
  '      globalThis.EventSource.prototype = RawEventSource.prototype;',
  '    }',
  '    // 桌面壳的网络原语是 transport.fetch / transport.createWebSocket，',
  '    // 页面里的 fetch/WebSocket 补丁管不到它们，所以连 transport 一起改写。',
  '    function wrapTransport(t) {',
  '      if (!t || typeof t !== "object" || t.__dshra) return t;',
  '      var of = t.fetch, ow = t.createWebSocket;',
  '      if (typeof of === "function") t.fetch = function (input, init) { return of.call(t, rewrite(input), init); };',
  '      if (typeof ow === "function") t.createWebSocket = function (url, protocols) { return ow.call(t, typeof url === "string" ? rewrite(url) : url, protocols); };',
  '      try { Object.defineProperty(t, "__dshra", { value: true, enumerable: false }); } catch (e) {}',
  '      return t;',
  '    }',
  '    // 壳可能在我们的脚本之后才把 __DSH_TRANSPORT__ 挂上，也可能先挂好再被覆盖，',
  '    // 所以既装 setter，也在头几百毫秒里补几次，两种时序都能覆盖。',
  '    var seen = false;',
  '    var existing = globalThis.__DSH_TRANSPORT__;',
  '    function claim() {',
  '      var t = globalThis.__DSH_TRANSPORT__;',
  '      if (!t || typeof t !== "object") return false;',
  '      try { t.streamBaseUrl = base; } catch (e) {}',
  '      wrapTransport(t);',
  '      if (!seen) {',
  '        seen = true;',
  '        try { var b2 = new XMLHttpRequest(); b2.open("POST", "/__remote/client-log", true); b2.send(JSON.stringify({ entry: "hook: transport wrapped" })); } catch (e) {}',
  '      }',
  '      return true;',
  '    }',
  '    // 关键：壳很可能在我们的脚本之前就把 transport 挂好了，且客户端已抓住这个对象引用。',
  '    // 所以一定要“就地”改它，不能换成副本，否则客户端还在用原件。',
  '    if (existing && typeof existing === "object") {',
  '      try { existing.streamBaseUrl = base; } catch (e) {}',
  '      wrapTransport(existing);',
  '      seen = true;',
  '      try { var b1 = new XMLHttpRequest(); b1.open("POST", "/__remote/client-log", true); b1.send(JSON.stringify({ entry: "hook: transport wrapped (existing)" })); } catch (e) {}',
  '    }',
  '    var patched = existing;',
  '    try {',
  '      Object.defineProperty(globalThis, "__DSH_TRANSPORT__", {',
  '        configurable: true,',
  '        get: function () { return patched; },',
  '        set: function (value) {',
  '          patched = value;',
  '          if (patched && typeof patched === "object") {',
  '            try { patched.streamBaseUrl = base; } catch (e) {}',
  '            wrapTransport(patched);',
  '          }',
  '        },',
  '      });',
  '    } catch (e) { /* 不可重定义：existing 已就地改好，够了 */ }',
  '    var delays = [0, 8, 30, 80, 200, 500, 1200];',
  '    for (var di = 0; di < delays.length; di += 1) {',
  '      (function (ms) { setTimeout(claim, ms); })(delays[di]);',
  '    }',
  '  } catch (err) {',
  '    console.warn("[dsh-remote-access] transport hook failed", err);',
  '  }',
  '})();',
].join('\n')

export function apply(ctx) {
  const log = (...args) => console.log('[dsh-remote-access]', ...args)

  let settings = { ...DEFAULTS }
  let server = null
  let port = DEFAULTS.port
  let token = ''
  let upstreamCookie = ''
  let stopped = false
  const sockets = new Set()
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 })
  let allowedCidrs = []
  let routedHits = 0

  // ---- 配置 --------------------------------------------------------------

  /** tapIndex 的变换必须是同步的：配置读一次缓存住，保存时更新。 */
  let settingsCache = null

  async function loadSettings() {
    const dir = join(os.homedir(), '.dsh', 'remote-access')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'config.json')
    let raw = {}
    if (existsSync(file)) {
      try {
        raw = JSON.parse(await readFile(file, 'utf8'))
      } catch (err) {
        log('config.json 解析失败，改用默认配置：' + err.message)
        raw = {}
      }
    } else {
      await writeFile(file, JSON.stringify(DEFAULTS, null, 2) + '\n', { mode: 0o600 })
      log('已写入默认配置：' + file)
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}
    settings = { ...DEFAULTS, ...raw }
    if (process.env.DSH_REMOTE_ACCESS_PORT) settings.port = Number(process.env.DSH_REMOTE_ACCESS_PORT)
    if (process.env.DSH_REMOTE_ACCESS_BIND) settings.bind = process.env.DSH_REMOTE_ACCESS_BIND
    if (process.env.DSH_REMOTE_ACCESS_CIDRS) settings.allowedCidrs = process.env.DSH_REMOTE_ACCESS_CIDRS
    port = Number(settings.port) || DEFAULTS.port
    allowedCidrs = String(settings.allowedCidrs ?? '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean)
    settingsCache = { ...settings, gateways: Array.isArray(settings.gateways) ? settings.gateways : [] }
    return settingsCache
  }

  /** 同步读当前选中的网关（tapIndex 用）。 */
  function activeTargetSync() {
    const cached = settingsCache
    if (!cached || !cached.target) return null
    const found = cached.gateways.map(describeGateway).find(gateway => gateway.id === cached.target)
    if (!found || !found.origin || !found.token) return null
    return { ...found, base: `${String(found.origin).replace(/\/+$/, '')}/r/${encodeURIComponent(found.token)}` }
  }

  async function saveSettings(patch) {
    const dir = join(os.homedir(), '.dsh', 'remote-access')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'config.json')
    const current = (await loadSettings()) ?? { ...DEFAULTS }
    const next = { ...current, ...patch }
    await writeFile(file, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 })
    await loadSettings()
    return next
  }

  /** 现读配置文件里的网关列表（改配置不用重启 DSH）。 */
  /** 当前选中的远端网关（没有就返回 null，表示用本机）。 */
  async function activeTarget() {
    const settings = await loadSettings()
    const id = settings.target
    if (!id) return null
    const { gateways } = await readGateways()
    const found = gateways.map(describeGateway).find(gateway => gateway.id === id)
    if (!found || !found.origin || !found.token) return null
    return { ...found, base: `${String(found.origin).replace(/\/+$/, '')}/r/${encodeURIComponent(found.token)}` }
  }

  async function readGateways() {
    let gateways = Array.isArray(settings.gateways) ? settings.gateways : []
    let autoOpen = false
    try {
      const raw = JSON.parse(await readFile(join(os.homedir(), '.dsh', 'remote-access', 'config.json'), 'utf8'))
      if (Array.isArray(raw.gateways)) gateways = raw.gateways
      autoOpen = Boolean(raw.autoOpen)
    } catch {
      /* 读不到就用启动时的配置 */
    }
    return { gateways, autoOpen }
  }

  // ---- 本机凭据 ----------------------------------------------------------

  async function ensureToken() {
    const dir = join(os.homedir(), '.dsh', 'remote-access')
    await mkdir(dir, { recursive: true })
    const file = join(dir, 'token')
    try {
      token = (await readFile(file, 'utf8')).trim()
    } catch {
      token = ''
    }
    if (token.length < 32) {
      token = randomBytes(24).toString('base64url')
      await writeFile(file, token + '\n', { mode: 0o600 })
      log('已生成配对 token：' + file)
    }
  }

  function tokenMatches(candidate) {
    if (!candidate || !token) return false
    const a = Buffer.from(String(candidate))
    const b = Buffer.from(token)
    return a.length === b.length && timingSafeEqual(a, b)
  }

  function cookieOf(req) {
    const raw = req.headers.cookie ?? ''
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=')
      if (idx <= 0) continue
      if (part.slice(0, idx).trim() === COOKIE) return decodeURIComponent(part.slice(idx + 1).trim())
    }
    return ''
  }

  function upstream() {
    const origin = ctx.webServer.getOrigin()
    const u = new URL(origin)
    return { origin, host: u.hostname, port: Number(u.port || 80), authority: u.host }
  }

  /**
   * 用宿主自己的凭据换一次签名 cookie：authenticatedUrl() 会带上当前进程的 token，
   * GET 一次拿到 Set-Cookie（绑定 hostname+port），之后所有转发都复用它。
   */
  async function refreshUpstreamCookie(force = false) {
    if (upstreamCookie && !force) return upstreamCookie
    const up = upstream()
    const url = ctx.connection.authenticatedUrl(up.origin + '/')
    const res = await fetch(url, { redirect: 'manual', headers: { accept: 'text/html' } })
    const lines = typeof res.headers.getSetCookie === 'function'
      ? res.headers.getSetCookie()
      : [res.headers.get('set-cookie')].filter(Boolean)
    const jar = new Map()
    for (const line of lines) {
      const pair = line.split(';')[0]
      const idx = pair.indexOf('=')
      if (idx > 0) jar.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
    }
    if (!jar.size) throw new Error(`自举失败：HTTP ${res.status}，没有拿到 Set-Cookie`)
    upstreamCookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ')
    log('已取得宿主 cookie（' + up.authority + '）')
    return upstreamCookie
  }

  // ---- 准入 --------------------------------------------------------------

  function clientAllowed(req) {
    const ip = normalizeIp(req.socket.remoteAddress)
    if (ip === '127.0.0.1' || ip === '::1') return true
    return allowedCidrs.some(cidr => cidrMatch(ip, cidr))
  }

  function authorized(req) {
    if (tokenMatches(cookieOf(req))) return true
    try {
      const u = new URL(req.url, 'http://local')
      if (tokenMatches(u.searchParams.get('pair'))) return true
    } catch {}
    return false
  }

  // ---- 转发 --------------------------------------------------------------

  function upstreamHeaders(req) {
    const up = upstream()
    const headers = {}
    for (const [key, value] of Object.entries(req.headers)) {
      if (HOP_BY_HOP.has(key)) continue
      headers[key] = value
    }
    headers.host = up.authority
    if (headers.origin) headers.origin = up.origin
    if (headers.referer) headers.referer = up.origin + '/'
    if (upstreamCookie) headers.cookie = upstreamCookie
    return headers
  }

  function forwardedAuthority(req) {
    return req.headers['x-forwarded-host'] || req.headers.host || ''
  }

  /** index.html 里若有指向 127.0.0.1:<port> 的绝对地址，改成远程浏览器能访问的地址。 */
  function rewriteHtml(body, req) {
    const up = upstream()
    const authority = forwardedAuthority(req)
    if (!authority) return body
    let s = body.toString('utf8')
    s = s.split(`https://${up.authority}`).join(`http://${authority}`)
    s = s.split(`http://${up.authority}`).join(`http://${authority}`)
    s = s.split(`ws://${up.authority}`).join(`ws://${authority}`)
    s = s.split(up.authority).join(authority)
    return Buffer.from(s, 'utf8')
  }

  function decodeBody(buf, encoding) {
    if (!encoding || encoding === 'identity') return buf
    if (encoding === 'gzip') return zlib.gunzipSync(buf)
    if (encoding === 'deflate') return zlib.inflateSync(buf)
    if (encoding === 'br') return zlib.brotliDecompressSync(buf)
    return buf
  }

  function status401(res) {
    res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
    res.end('需要配对链接才能访问这台机器的 DSH。\n请在本机打开 http://127.0.0.1:' + port + '/pair 获取带 token 的地址。\n')
  }

  function sendJson(res, status, data) {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(data, null, 2))
  }

  /**
   * `/r/<token>/...` 通道的 CORS 头：浏览器里本地这份 GUI 会用跨源请求连到这台机器的 Host，
   * 跨源请求不会带 cookie，所以用路径里的 token 认人，并把允许的来源回显给浏览器。
   */
  function corsHeaders(req) {
    const origin = req.headers.origin
    return {
      'access-control-allow-origin': origin && origin !== '' ? origin : '*',
      'access-control-allow-credentials': 'true',
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
      'access-control-allow-headers': req.headers['access-control-request-headers'] || '*',
      'access-control-max-age': '600',
      vary: 'Origin',
    }
  }

  /** 把配置里的网关整理成客户端能直接用的形状：origin + token。 */
  function describeGateway(gateway, index) {
    const name = String(gateway?.name ?? `网关 ${index + 1}`)
    const input = String(gateway?.url ?? '').trim()
    if (!input) return { name, url: '', origin: '', token: '' }
    try {
      const parsed = new URL(input)
      const token = parsed.searchParams.get('pair') ?? ''
      parsed.searchParams.delete('pair')
      const origin = parsed.origin
      return { id: `gw-${index + 1}`, name, url: input, origin, token }
    } catch {
      return { id: `gw-${index + 1}`, name, url: input, origin: '', token: '' }
    }
  }

  function pairPage(req) {
    const host = req.headers.host || `127.0.0.1:${port}`
    const items = lanAddresses().map(({ name, address }) => ({
      iface: name,
      url: `http://${address}:${port}/?pair=${token}`,
    }))
    const publicBase = String(settingsCache?.publicUrl ?? '').trim().replace(/\/+$/, '')
    if (publicBase) items.unshift({ iface: '公网', url: `${publicBase}/?pair=${token}` })
    const rows = items.length
      ? items.map(item => `<li>
          <div class="meta"><span class="iface">${escapeHtml(item.iface)}</span><span class="addr">${escapeHtml(item.url.replace(/^http:\/\//, '').replace(/\/\?pair=.*$/, ''))}</span></div>
          <div class="url" data-url="${escapeHtml(item.url)}">${escapeHtml(item.url)}</div>
          <button class="copy" data-copy="${escapeHtml(item.url)}">复制配对链接</button>
        </li>`).join('')
      : '<li class="empty">没有检测到局域网地址（可能只有回环网卡）。</li>'
    const preferred = items[0]?.url || `http://127.0.0.1:${port}/?pair=${token}`
    const snippet = JSON.stringify(
      { gateways: [{ name: `${os.hostname()} (本机)`, url: preferred }] },
      null,
      2,
    )
    const html = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>远程访问 · DSH Remote Access</title>
<style>
:root{color-scheme:light dark;--bg:#f6f7f9;--card:#fff;--line:#e3e6ea;--ink:#1c2126;--muted:#66707a;--accent:#2f6fed;--accent-ink:#fff;--code:#f0f3f7}
@media (prefers-color-scheme:dark){:root{--bg:#14171a;--card:#1c2024;--line:#2c3237;--ink:#e8ecf0;--muted:#9aa4ae;--accent:#6f9bff;--accent-ink:#0d1114;--code:#23282d}}
*{box-sizing:border-box}
body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Noto Sans SC",sans-serif;padding:40px 20px 64px}
main{max-width:720px;margin:0 auto}
header{display:flex;align-items:baseline;justify-content:space-between;gap:16px;margin-bottom:20px}
h1{font-size:20px;margin:0;letter-spacing:.01em}
.sub{color:var(--muted);font-size:13px;margin:2px 0 0}
section{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:18px 20px;margin-bottom:16px}
h2{font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:var(--muted);margin:0 0 12px;font-weight:600}
ol{list-style:none;margin:0;padding:0;display:grid;gap:12px}
ol li{display:grid;grid-template-columns:1fr auto;gap:6px 12px;align-items:center;padding:12px;border:1px solid var(--line);border-radius:10px}
.meta{grid-column:1/-1;display:flex;gap:8px;align-items:center;font-size:12px;color:var(--muted)}
.iface{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);padding:1px 6px;border-radius:5px;color:var(--ink)}
.url{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;overflow-wrap:anywhere;grid-column:1}
button.copy{background:var(--accent);color:var(--accent-ink);border:0;border-radius:8px;padding:7px 12px;font:inherit;font-size:13px;cursor:pointer}
button.copy:hover{filter:brightness(1.06)}
button.copy:active{transform:translateY(1px)}
.note{color:var(--muted);font-size:13px;margin:10px 0 0}
.kbd{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;background:var(--code);border:1px solid var(--line);border-radius:5px;padding:1px 6px;font-size:12px}
.empty{color:var(--muted);font-size:13px;border-style:dashed}
.snippet{display:grid;grid-template-columns:1fr auto;gap:10px;align-items:start}
.snippet pre{margin:0;padding:12px;border:1px solid var(--line);border-radius:10px;background:var(--code);font:12px/1.6 ui-monospace,SFMono-Regular,Menlo,monospace;overflow:auto;max-height:220px}
footer{color:var(--muted);font-size:12px;margin-top:8px}
</style>
</head>
<body>
<main>
<header>
  <div>
    <h1>远程访问</h1>
    <p class="sub">把本机 DSH Desktop 的界面交给另一台机器</p>
  </div>
</header>

<section>
  <h2>配对链接</h2>
  <ol>${rows}</ol>
  <p class="note">在另一台机器的 DSH Desktop 里点侧栏底部的「远程网关」，选中这一台就能在当前窗口里打开本机界面（含审批）；也可以直接在 DSH 的浏览器标签页里打开上面的链接。链接里的 token 等同本机登录凭据，只发给信任的机器。</p>
</section>

<section>
  <h2>另一台机器要加的配置</h2>
  <p class="note">把下面这段 JSON 粘到那台机器的 <span class="kbd">~/.dsh/remote-access/config.json</span>，重启它的 DSH 后侧栏就会出现「远程网关」。</p>
  <div class="snippet">
    <pre id="snippet">${escapeHtml(snippet)}</pre>
    <button class="copy" data-copy="${escapeHtml(snippet)}">复制配置</button>
  </div>
</section>

<section>
  <h2>工作方式</h2>
  <p class="note">插件在本机 <span class="kbd">${escapeHtml(host)}</span> 上做转发：远程请求先过配对 cookie，再以 <span class="kbd">127.0.0.1</span> 身份转给本机 DSH。只监听局域网地址，端口改 <span class="kbd">~/.dsh/remote-access/config.json</span> 后重启 DSH。</p>
</section>

<footer>dsh-remote-access · 只开给 ${escapeHtml(String(settings.allowedCidrs || ''))} 内的网段</footer>
</main>
<script>
for (const b of document.querySelectorAll('button.copy')) {
  b.addEventListener('click', async () => {
    const url = b.dataset.copy
    try { await navigator.clipboard.writeText(url); b.textContent = '已复制'; setTimeout(() => b.textContent = '复制配对链接', 1500) }
    catch { const r = document.createRange(); r.selectNodeContents(b.previousElementSibling); getSelection().removeAllRanges(); getSelection().addRange(r); document.execCommand('copy'); b.textContent = '已复制' }
  })
}
</script>
</body>
</html>`
    return html
  }

  // ---- HTTP 主流程 -------------------------------------------------------

  let booting = null

  async function ensureCookie() {
    if (upstreamCookie) return
    if (!booting) booting = refreshUpstreamCookie(true).catch(err => { booting = null; throw err })
    try { await booting } finally { booting = null }
  }

  async function handle(req, res) {
    let parsed
    try { parsed = new URL(req.url, 'http://local') } catch { res.writeHead(400); res.end('bad url'); return }

    // 1) 配对入口：任何允许网段都能用（token 本身是凭据）
    const pair = parsed.searchParams.get('pair')
    if (pair) {
      if (!clientAllowed(req)) { sendJson(res, 403, { error: '来源地址不在允许网段内' }); return }
      if (!tokenMatches(pair)) { sendJson(res, 403, { error: '配对 token 不正确' }); return }
      parsed.searchParams.delete('pair')
      const qs = parsed.searchParams.toString()
      const location = parsed.pathname + (qs ? '?' + qs : '')
      res.writeHead(302, {
        location,
        'set-cookie': `${COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000`,
        'cache-control': 'no-store',
      })
      res.end()
      return
    }

    const ip = normalizeIp(req.socket.remoteAddress)
    const isLoopback = loopbackOnly(req)

    // 2) 仅本机的辅助页面
    // 公网入口也能打到这些端点（frpc 从本机连入，源地址是回环），所以按 Host 头挡
    if (!localHostHeader(req) && (parsed.pathname === '/pair' || parsed.pathname.startsWith('/__remote/'))) {
      sendJson(res, 404, { error: 'not found' })
      return
    }

    if (parsed.pathname === '/pair') {
      if (!isLoopback) { sendJson(res, 403, { error: '配对页只允许在本机打开' }); return }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
      res.end(pairPage(req))
      return
    }
    if (parsed.pathname === '/__remote/client-log' && req.method === 'GET') {
      if (!isLoopback) { sendJson(res, 403, { error: 'client-log 只允许本机读取' }); return }
      const file = join(os.homedir(), '.dsh', 'remote-access', 'client-log.jsonl')
      const text = await readFile(file, 'utf8').catch(() => '')
      const lines = text.trim().split('\n').filter(Boolean).slice(-30)
      sendJson(res, 200, { lines })
      return
    }
    if (parsed.pathname === '/__remote/client-log' && req.method === 'POST') {
      if (!isLoopback) { sendJson(res, 403, { error: 'client-log 只允许本机写入' }); return }
      let body = ''
      for await (const chunk of req) body += chunk
      try {
        const parsedBody = JSON.parse(body)
        const file = join(os.homedir(), '.dsh', 'remote-access', 'client-log.jsonl')
        await appendFile(file, JSON.stringify({ at: new Date().toISOString(), entry: parsedBody.entry ?? parsedBody }) + '\n')
        log('client:', typeof parsedBody.entry === 'string' ? parsedBody.entry : JSON.stringify(parsedBody.entry ?? parsedBody))
      } catch (err) {
        log('client-log 写入失败：' + err.message)
      }
      res.writeHead(204, { 'cache-control': 'no-store' })
      res.end()
      return
    }
    if (parsed.pathname === '/__remote/gateways') {
      if (!isLoopback) { sendJson(res, 403, { error: 'gateways 只允许在本机读取' }); return }
      // 每次现读配置文件：改网关不用重启 DSH。
      const { gateways, autoOpen } = await readGateways()
      const settings = await loadSettings()
      sendJson(res, 200, {
        autoOpen,
        target: settings.target ?? null,
        gateways: gateways.map(describeGateway),
        local: { name: '本机 DSH（当前窗口）', origin: upstream().origin },
        upstream: upstream().origin,
        lanUrls: lanAddresses().map(({ name, address }) => ({ iface: name, url: `http://${address}:${port}/?pair=${token}` })),
      })
      return
    }
    if (parsed.pathname === '/__remote/status') {
      if (!isLoopback) { sendJson(res, 403, { error: 'status 只允许在本机读取' }); return }
      sendJson(res, 200, {
        running: Boolean(server?.listening),
        port,
        bind: String(settings.bind),
        allowedCidrs,
        upstream: upstream().origin,
        cookieReady: Boolean(upstreamCookie),
        routedHits,
        version: PLUGIN_VERSION,
        target: settingsCache?.target ?? null,
        injectRows: (() => {
          try {
            const rows = ctx.webServer.collectIndexInjections(ctx.connection.browserPeer) || []
            return rows.filter(row => row?.text === TRANSPORT_HOOK).length
          } catch { return -1 }
        })(),
        configFile: join(os.homedir(), '.dsh', 'remote-access', 'config.json'),
        lanUrls: lanAddresses().map(({ name, address }) => ({ iface: name, url: `http://${address}:${port}/?pair=${token}` })),
      })
      return
    }

    // 3) 远程 Host 通道：/r/<token>/... —— 本地这份 GUI 想「直接连远端的工作区」时走这里。
    //    跨源请求不带 cookie，所以认人靠路径里的 token；转发时换成本机宿主凭据。
    let routedAuth = false
    if (parsed.pathname.startsWith('/r/')) {
      const rest = parsed.pathname.slice(3)
      const cut = rest.indexOf('/')
      const routeToken = cut === -1 ? rest : rest.slice(0, cut)
      const tail = cut === -1 ? '/' : rest.slice(cut)
      if (!tokenMatches(routeToken)) { sendJson(res, 401, { error: '远程通道 token 不正确' }); return }
      if (!clientAllowed(req)) { sendJson(res, 403, { error: '来源地址不在允许网段内' }); return }
      const cors = corsHeaders(req)
      if (req.method === 'OPTIONS') { res.writeHead(204, cors); res.end(); return }
      const writeHead = res.writeHead.bind(res)
      res.writeHead = (status, headers, ...restArgs) => writeHead(status, { ...cors, ...(headers || {}) }, ...restArgs)
      req.url = tail + parsed.search
      routedHits += 1
      routedAuth = true
    }

    // 4) 准入
    if (!routedAuth) {
      if (!clientAllowed(req)) { sendJson(res, 403, { error: `来源地址 ${ip} 不在允许网段内` }); return }
      if (!authorized(req)) { status401(res); return }
    }

    // 4) 转发
    try {
      await ensureCookie()
    } catch (err) {
      log('自举宿主 cookie 失败：' + err.message)
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' })
      res.end('无法取得本机 DSH 的登录凭据：' + err.message + '\n')
      return
    }

    let attempt = 0
    while (attempt < 2) {
      attempt += 1
      const result = await forwardOnce(req, res)
      if (result === 'retry') { await refreshUpstreamCookie(true).catch(() => {}); continue }
      return
    }
  }

  /** 返回 'done' 表示已响应，'retry' 表示需要换 cookie 重来。 */
  function forwardOnce(req, res) {
    return new Promise(resolve => {
      const up = upstream()
      const isNavigation = String(req.headers.accept ?? '').includes('text/html')
      const headers = upstreamHeaders(req)
      // 导航请求不带压缩，方便改写 index 里的绝对地址
      if (isNavigation) delete headers['accept-encoding']

      const preq = http.request({
        host: up.host,
        port: up.port,
        method: req.method,
        path: req.url,
        headers,
        agent,
      }, pres => {
        if (pres.statusCode === 401) {
          pres.resume()
          res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
          res.end('本机 DSH 拒绝了转发凭据（可能已重启）。\n')
          return resolve('done')
        }

        const out = {}
        for (let i = 0; i < pres.rawHeaders.length; i += 2) {
          const key = pres.rawHeaders[i]
          const lower = key.toLowerCase()
          if (HOP_BY_HOP.has(lower)) continue
          if (lower === 'set-cookie') continue // 宿主 cookie 不外泄
          out[key] = pres.rawHeaders[i + 1]
        }

        const type = String(pres.headers['content-type'] ?? '')
        const encoding = pres.headers['content-encoding']
        const wantsRewrite = type.includes('text/html')

        if (!wantsRewrite) {
          // 原样透传压缩后的字节，所以 content-length / content-encoding 必须保留
          res.writeHead(pres.statusCode ?? 502, out)
          pres.pipe(res)
          pres.on('end', () => resolve('done'))
          pres.on('error', () => { res.destroy(); resolve('done') })
          return
        }

        for (const key of Object.keys(out)) {
          const lower = key.toLowerCase()
          if (lower === 'content-length' || lower === 'content-encoding') delete out[key]
        }

        const chunks = []
        let size = 0
        pres.on('data', chunk => {
          size += chunk.length
          if (size > 16 * 1024 * 1024) { pres.destroy(); res.writeHead(502); res.end('index too large'); resolve('done'); return }
          chunks.push(chunk)
        })
        pres.on('end', () => {
          try {
            const plain = decodeBody(Buffer.concat(chunks), encoding)
            const body = rewriteHtml(plain, req)
            out['content-length'] = String(body.length)
            res.writeHead(pres.statusCode ?? 200, out)
            res.end(body)
          } catch (err) {
            res.writeHead(502); res.end('rewrite failed: ' + err.message)
          }
          resolve('done')
        })
        pres.on('error', () => { res.destroy(); resolve('done') })
      })

      preq.on('error', err => {
        if (!res.headersSent) { res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end('转发失败：' + err.message) }
        else res.destroy()
        resolve('done')
      })

      req.pipe(preq)
      req.on('error', () => preq.destroy())
    })
  }

  // ---- WebSocket 升级 ----------------------------------------------------

  function handleUpgrade(req, socket, head) {
    const fail = (status, text) => {
      socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
      socket.destroy()
    }
    socket.on('error', () => socket.destroy())

    // `/r/<token>/...` 通道同样支持（跨源 WS 带不了 cookie，靠路径 token 认人）
    const rawUrl = req.url ?? '/'
    const pathname = rawUrl.split('?')[0]
    let routed = false
    if (pathname.startsWith('/r/')) {
      const rest = pathname.slice(3)
      const cut = rest.indexOf('/')
      const routeToken = cut === -1 ? rest : rest.slice(0, cut)
      if (!tokenMatches(routeToken)) return fail(401, 'Unauthorized')
      if (!clientAllowed(req)) return fail(403, 'Forbidden')
      const query = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : ''
      req.url = (cut === -1 ? '/' : rest.slice(cut)) + query
      routedHits += 1
      routed = true
    }

    if (!routed && (!clientAllowed(req) || !authorized(req))) return fail(401, 'Unauthorized')
    if (!upstreamCookie) return fail(503, 'Starting')

    const up = upstream()
    const headers = upstreamHeaders(req)
    headers.connection = 'Upgrade'
    headers.upgrade = req.headers.upgrade ?? 'websocket'

    const preq = http.request({
      host: up.host,
      port: up.port,
      method: 'GET',
      path: req.url,
      headers,
      agent: false,
    })

    preq.on('upgrade', (pres, upSocket, upHead) => {
      const lines = [`HTTP/1.1 ${pres.statusCode} ${pres.statusMessage || 'Switching Protocols'}`]
      for (let i = 0; i < pres.rawHeaders.length; i += 2) lines.push(`${pres.rawHeaders[i]}: ${pres.rawHeaders[i + 1]}`)
      socket.write(lines.join('\r\n') + '\r\n\r\n')
      if (upHead?.length) socket.write(upHead)
      if (head?.length) upSocket.write(head)
      upSocket.pipe(socket)
      socket.pipe(upSocket)
      const close = () => { upSocket.destroy(); socket.destroy() }
      upSocket.on('error', close)
      upSocket.on('close', close)
      socket.on('error', close)
      socket.on('close', close)
    })

    preq.on('response', pres => {
      const lines = [`HTTP/1.1 ${pres.statusCode} ${pres.statusMessage}`]
      for (let i = 0; i < pres.rawHeaders.length; i += 2) lines.push(`${pres.rawHeaders[i]}: ${pres.rawHeaders[i + 1]}`)
      socket.write(lines.join('\r\n') + '\r\n\r\n')
      pres.pipe(socket)
    })

    preq.on('error', () => fail(502, 'Bad Gateway'))
    preq.end()
  }

  // ---- 生命周期 ----------------------------------------------------------

  function listenOnce(port_) {
    return new Promise((resolve, reject) => {
      const s = http.createServer((req, res) => {
        handle(req, res).catch(err => {
          log('请求处理异常：' + (err?.stack || err))
          if (!res.headersSent) { res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' }); res.end('internal error\n') }
        })
      })
      s.on('upgrade', handleUpgrade)
      s.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
      s.once('error', reject)
      s.listen(port_, String(settings.bind || '0.0.0.0'), () => {
        s.off('error', reject)
        resolve(s)
      })
    })
  }

  async function start() {
    await loadSettings()
    if (!settings.enabled) { log('已禁用，不监听端口'); return }
    await ensureToken()
    for (let i = 0; i < 10; i += 1) {
      try {
        server = await listenOnce(port)
        break
      } catch (err) {
        if (err.code === 'EADDRINUSE') { log(`端口 ${port} 被占用，尝试 ${port + 1}`); port += 1; continue }
        log('监听失败：' + err.message)
        return
      }
    }
    if (!server) { log('连续 10 个端口都被占用，放弃监听'); return }
    log(`局域网访问已开启：http://<本机IP>:${port}  （配对页 http://127.0.0.1:${port}/pair）`)
    // 预先取一次宿主 cookie，减少远程第一次访问的等待
    refreshUpstreamCookie(true).catch(err => log('预热宿主 cookie 失败：' + err.message))
  }

  function stop() {
    if (stopped) return
    stopped = true
    for (const socket of sockets) socket.destroy()
    sockets.clear()
    server?.close()
    server = null
    agent.destroy()
  }

  ctx.effect(() => {
    start().catch(err => log('启动失败：' + (err?.stack || err)))
    return () => stop()
  })

  // ---- 页面注入：选过远端网关时，把这份页面的 transport 指向远端 Host ----------
  // Desktop 的壳是从打包 HTML 起页的（dsh-app://app/），tapIndex 只覆盖 Web fallback；
  // 结构化的 index-inject 表才是壳真正消费的那份，所以两边都挂。
  ctx.on('webserver/index-inject', table => {
    // hook 始终注入：它自己同步问 /__remote/gateways，切网关只要刷新页面。
    table.push({ kind: 'script', placement: 'head', text: TRANSPORT_HOOK })
  })

  // ---- 页面注入：选过远端网关时，把这份页面的 transport 指向远端 Host ----------
  // 远程 Host 的 GUI 由它自己的插件提供 /r/<token> 通道；这里只改 streamBaseUrl，
  // 于是工作区、会话、模型、配置全部来自远端，而界面仍是同一套 DSH UI。
  ctx.effect(() =>
    ctx.webServer.tapIndex(html => {
      const target = activeTargetSync()
      const literal = target
        ? '<script>globalThis.__DSHRA_TARGET__={origin:' + JSON.stringify(target.origin) + ',token:' + JSON.stringify(target.token) + ',name:' + JSON.stringify(target.name) + '};</script>'
        : ''
      if (target) log(`inject: ${target.origin}/r/… for ${target.name}`)
      const script = literal + '<script>' + TRANSPORT_HOOK + '</script>'
      const head = html.search(/<head[^>]*>/i)
      if (head === -1) return html
      const end = html.indexOf('>', head) + 1
      return html.slice(0, end) + script + html.slice(end)
    }),
  )

  // ---- 与 GUI 同源的接口：客户端「远程网关」按钮从这里读本机配置 ----------
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/__remote/gateways',
      handler: async (req, res) => {
        const { gateways, autoOpen } = await readGateways()
        const settings = await loadSettings()
        log(`gateways: target=${settings.target ?? '本机'} ua=${String(req.headers['user-agent'] ?? '').slice(0, 40)}`)
        sendJson(res, 200, {
          gateways: gateways.map(describeGateway),
          target: settings.target ?? null,
          autoOpen,
          upstream: upstream().origin,
          local: { name: '本机 DSH（当前窗口）', origin: upstream().origin },
        })
      },
    }),
  )

  // 选网关：写配置 + 调用方刷新页面后，tapIndex 会把 transport 指到远端
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/__remote/target',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return }
        const origin = String(req.headers.origin ?? '')
        if (origin && origin !== upstream().origin) { sendJson(res, 403, { error: '只接受本页面的请求' }); return }
        let body = ''
        for await (const chunk of req) body += chunk
        let payload = {}
        try { payload = JSON.parse(body || '{}') } catch { payload = {} }
        const id = payload.target ?? null
        if (id !== null) {
          const { gateways } = await readGateways()
          const found = gateways.map(describeGateway).find(gateway => gateway.id === id)
          if (!found) { sendJson(res, 404, { error: '没有这个网关' }); return }
          if (!found.token) { sendJson(res, 400, { error: '网关缺少配对 token' }); return }
        }
        await saveSettings({ target: id })
        log(`target -> ${id ?? '本机'}`)
        sendJson(res, 200, { target: id })
      },
    }),
  )

  // 在界面上直接加/删网关，不用手改 config.json
  const mutateGateways = async (mutate) => {
    const settings = await loadSettings()
    const current = Array.isArray(settings.gateways) ? settings.gateways.slice() : []
    const next = mutate(current)
    await saveSettings({ gateways: next })
    return next.map(describeGateway)
  }

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/__remote/gateway-add',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return }
        const origin = String(req.headers.origin ?? '')
        if (origin && origin !== upstream().origin) { sendJson(res, 403, { error: '只接受本页面的请求' }); return }
        let body = ''
        for await (const chunk of req) body += chunk
        let payload = {}
        try { payload = JSON.parse(body || '{}') } catch { payload = {} }
        const input = String(payload.url ?? '').trim()
        if (!/^https?:\/\//.test(input)) { sendJson(res, 400, { error: '地址要以 http:// 或 https:// 开头' }); return }
        let originUrl = ''
        let token = ''
        try {
          const parsed = new URL(input)
          token = parsed.searchParams.get('pair') ?? ''
          parsed.searchParams.delete('pair')
          originUrl = parsed.origin
        } catch { sendJson(res, 400, { error: '地址格式不对' }); return }
        if (!token) { sendJson(res, 400, { error: '地址里缺 ?pair= 配对 token，请在对方 /pair 页复制整条链接' }); return }
        const name = String(payload.name ?? '').trim() || `${new URL(originUrl).hostname}`
        const gateways = await mutateGateways(list => {
          const rest = list.filter(item => {
            try {
              const parsed = new URL(String(item.url ?? ''))
              parsed.searchParams.delete('pair')
              return parsed.origin !== originUrl
            } catch { return true }
          })
          rest.push({ name, url: input })
          return rest
        })
        log(`gateway added: ${name} (${originUrl})`)
        sendJson(res, 200, { gateways })
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/__remote/gateway-remove',
      handler: async (req, res) => {
        if (req.method !== 'POST') { sendJson(res, 405, { error: 'POST only' }); return }
        const origin = String(req.headers.origin ?? '')
        if (origin && origin !== upstream().origin) { sendJson(res, 403, { error: '只接受本页面的请求' }); return }
        let body = ''
        for await (const chunk of req) body += chunk
        const index = Number(JSON.parse(body || '{}').index)
        const settings = await loadSettings()
        const list = Array.isArray(settings.gateways) ? settings.gateways.slice() : []
        if (!Number.isInteger(index) || index < 0 || index >= list.length) { sendJson(res, 400, { error: '没有这个网关' }); return }
        list.splice(index, 1)
        await saveSettings({ gateways: list })
        sendJson(res, 200, { gateways: list.map(describeGateway) })
      },
    }),
  )

  // 让运行中的 GUI 重新加载（改了 client bundle / 注入脚本后免手动 ⌘R）
  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'exact',
      path: '/__remote/reload',
      handler: async (req, res) => {
        if (!loopbackOnly(req)) { sendJson(res, 403, { error: '只允许本机' }); return }
        try {
          const url = ctx.connection.authenticatedUrl(ctx.webServer.getOrigin() + '/')
          const first = await fetch(url, { redirect: 'manual' })
          const cookie = String(first.headers.get('set-cookie') ?? '').split(';')[0]
          const html = await (await fetch(ctx.webServer.getOrigin() + '/', { headers: { cookie } })).text()
          const rows = ctx.webServer.collectIndexInjections(ctx.connection.browserPeer)
          sendJson(res, 200, {
            indexBytes: html.length,
            hasTarget: html.includes('__DSHRA_TARGET__'),
            hasHook: html.includes('dsh-remote-access] transport hook'),
            rows: rows.map(row => ({ kind: row.kind, placement: row.placement ?? '', name: row.name ?? '', size: (row.text ?? row.src ?? row.html ?? '').length })),
            head: html.slice(0, 160),
          })
          return
        } catch (err) {
          sendJson(res, 500, { error: String(err?.message ?? err) })
          return
        }
        try {
          const electron = await import('electron')
          const windows = electron.BrowserWindow?.getAllWindows?.() ?? []
          const contents = electron.webContents?.getAllWebContents?.() ?? []
          for (const win of windows) win.webContents?.reload?.()
          sendJson(res, 200, {
            reloaded: windows.length,
            windows: windows.length,
            contents: contents.length,
            urls: contents.slice(0, 5).map(item => String(item?.getURL?.() ?? '')),
            pid: process.pid,
          })
        } catch (err) {
          sendJson(res, 500, { error: String(err?.message ?? err) })
        }
      },
    }),
  )

  ctx.effect(() =>
    ctx.webServer.register({
      kind: 'prefix',
      path: '/__remote/client-log',
      handler: async (req, res) => {
        let body = ''
        for await (const chunk of req) body += chunk
        try {
          const parsedBody = JSON.parse(body)
          const file = join(os.homedir(), '.dsh', 'remote-access', 'client-log.jsonl')
          await appendFile(file, JSON.stringify({ at: new Date().toISOString(), entry: parsedBody.entry ?? parsedBody }) + '\n')
          log('client:', typeof parsedBody.entry === 'string' ? parsedBody.entry : JSON.stringify(parsedBody.entry ?? parsedBody))
        } catch (err) {
          log('client-log 写入失败：' + err.message)
        }
        res.writeHead(204, { 'cache-control': 'no-store' })
        res.end()
      },
    }),
  )
}
