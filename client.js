/**
 * dsh-remote-access/client：侧栏底部的「网关」入口 + 整窗工作区容器。
 *
 * 选远端网关 → POST /__remote/target（记住选择）+ 在窗口里铺一层 <webview>，里面就是
 * 那台机器的 DSH；远端那份以 ?embed=1 打开，自己的侧栏隐藏，看起来就像换了工作区。
 * 右下角一个小胶囊「← 本机」切回本机，不画顶栏、不弹新页。
 *
 * 之所以不用「改写 transport 直连远端 Host」：DSH Desktop 的 transport 由壳在隔离世界注入，
 * 页面世界拿不到（client-log 实测 hook 能跑、但永远看不到 __DSH_TRANSPORT__）。
 */
window.__ModuleLoader__.load({
  id: '@local/dsh-remote-access',
  factory(require) {
    const React = require('react')
    const h = React.createElement

    const IS_ZH = typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')
    const t = {
      button: IS_ZH ? '网关' : 'Gateway',
      title: IS_ZH ? '切换工作区网关' : 'Switch workspace gateway',
      local: IS_ZH ? '本机 DSH（当前窗口）' : 'Local DSH (this window)',
      localHint: IS_ZH ? '用这台机器自己的会话与模型' : 'Sessions and models on this machine',
      remoteHint: IS_ZH ? '连接后工作区、会话、模型都来自这台机器' : 'Workspaces, sessions and models come from this machine',
      current: IS_ZH ? '当前' : 'current',
      connect: IS_ZH ? '连接' : 'Connect',
      back: IS_ZH ? '切回本机' : 'Back to local',
      empty: IS_ZH ? '还没有配置远端网关。' : 'No remote gateway configured.',
      emptyHint: IS_ZH ? '在 ~/.dsh/remote-access/config.json 的 gateways 里加一条：' : 'Add one under gateways in ~/.dsh/remote-access/config.json:',
      noToken: IS_ZH ? '缺少配对 token' : 'missing pair token',
      reloadHint: IS_ZH ? '切换后会重新加载页面，界面不变、数据换成那台机器的' : 'The page reloads; the UI stays, the data comes from that machine',
      failed: IS_ZH ? '读不到网关列表' : 'Cannot read gateway list',
      switching: IS_ZH ? '切换中…' : 'Switching…',
      add: IS_ZH ? '＋ 添加网关' : '+ Add gateway',
      save: IS_ZH ? '保存' : 'Save',
      cancel: IS_ZH ? '取消' : 'Cancel',
      remove: IS_ZH ? '移除这个网关' : 'Remove this gateway',
      namePlaceholder: IS_ZH ? '名字（例如 hspc）' : 'Name (e.g. hspc)',
    }

    /** 被嵌进来的那一份 GUI 不画入口、并隐藏自己的侧栏，看起来只是一个内容区。 */
    const EMBED = (() => {
      try {
        return new URLSearchParams(location.search).get('embed') === '1'
      } catch {
        return false
      }
    })()

    const IS_ELECTRON = typeof navigator !== 'undefined' && /Electron/i.test(navigator.userAgent || '')

    /** 当前正在展示的远端工作区（null = 本机）。 */
    const remote = {
      active: null,
      listeners: new Set(),
      set(next) {
        remote.active = next
        for (const fn of remote.listeners) fn()
      },
      subscribe(fn) {
        remote.listeners.add(fn)
        return () => remote.listeners.delete(fn)
      },
    }

    function useRemote() {
      const [, force] = React.useState(0)
      React.useEffect(() => remote.subscribe(() => force(n => n + 1)), [])
      return remote.active
    }

    function embeddedUrl(url) {
      try {
        const parsed = new URL(url, location.href)
        parsed.searchParams.set('embed', '1')
        return parsed.toString()
      } catch {
        return url
      }
    }

    function endpointOf(url) {
      try {
        return new URL(url).host
      } catch {
        return String(url ?? '')
      }
    }

    const chip = {
      padding: '1px 6px',
      borderRadius: 5,
      fontSize: 11,
      background: 'var(--dsw-alias-bg-layer-2)',
      color: 'var(--dsw-alias-label-secondary)',
      marginLeft: 6,
    }

    async function addGateway(name, url) {
      const res = await fetch('/__remote/gateway-add', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name, url }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || String(res.status))
      return data
    }

    async function removeGateway(index) {
      const res = await fetch('/__remote/gateway-remove', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ index }),
      })
      const data = await res.json().catch(() => ({}))
      if (!res.ok) throw new Error(data.error || String(res.status))
      return data
    }

    async function selectTarget(id) {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 8000)
      try {
        const res = await fetch('/__remote/target', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ target: id }),
          signal: controller.signal,
        })
        if (!res.ok) throw new Error(String(res.status))
      } finally {
        clearTimeout(timer)
      }
    }

    function Panel({ state, close, onChanged }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const [form, setForm] = React.useState(false)
      const [draftName, setDraftName] = React.useState('')
      const [draftUrl, setDraftUrl] = React.useState('')
      const inputStyle = {
        width: '100%',
        boxSizing: 'border-box',
        padding: '6px 8px',
        borderRadius: 6,
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        color: 'var(--dsw-alias-label-primary)',
        font: 'inherit',
        fontSize: 12,
      }
      const submitDraft = async () => {
        setBusy(true)
        setError('')
        try {
          await addGateway(draftName.trim(), draftUrl.trim())
          setForm(false)
          setDraftName('')
          setDraftUrl('')
          if (typeof onChanged === 'function') await onChanged()
        } catch (err) {
          setBusy(false)
          setError(`${t.failed}: ${err.message}`)
        }
      }
      const drop = async index => {
        setBusy(true)
        try {
          await removeGateway(index)
          if (typeof onChanged === 'function') await onChanged()
        } catch (err) {
          setBusy(false)
          setError(`${t.failed}: ${err.message}`)
        }
      }
      const { gateways, target } = state
      const targetName = target ? (gateways.find(gateway => gateway.id === target)?.name ?? target) : ''

      const pick = async id => {
        setBusy(true)
        setError('')
        try {
          await selectTarget(id)
          if (id === null) remote.set(null)
          else {
            const gateway = gateways.find(item => item.id === id)
            if (gateway) remote.set({ id, name: gateway.name, url: embeddedUrl(gateway.url) })
          }
          setBusy(false)
          close()
        } catch (err) {
          setBusy(false)
          setError(`${t.failed}: ${err.message}`)
        }
      }

      const rowStyle = active => ({
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        width: '100%',
        padding: '8px 10px',
        border: 'none',
        borderRadius: 6,
        background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
        color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer',
        textAlign: 'left',
        font: 'inherit',
      })

      const rows = [
        h(
          'button',
          { key: 'local', type: 'button', disabled: busy, onClick: () => pick(null), style: rowStyle(!target) },
          h('span', { style: { fontSize: 13 } }, t.local),
          !target ? h('span', { style: chip }, t.current) : null,
          h(
            'span',
            { style: { marginLeft: 'auto', fontSize: 11, color: !target ? 'var(--dsw-alias-label-secondary)' : 'var(--dsw-alias-brand-primary)', whiteSpace: 'nowrap' } },
            !target ? t.localHint : t.back,
          ),
        ),
      ]

      for (const gateway of gateways) {
        const active = target === gateway.id
        const usable = Boolean(gateway.origin && gateway.token)
        const index = gateways.indexOf(gateway)
        rows.push(
          h(
            'div',
            { key: gateway.id, style: { display: 'flex', alignItems: 'center', gap: 2 } },
            h(
              'button',
              {
                type: 'button',
                disabled: !usable || busy,
                title: usable ? gateway.url : t.noToken,
                onClick: () => usable && pick(gateway.id),
                style: { ...rowStyle(active), flex: 1, minWidth: 0, opacity: usable ? 1 : 0.6, cursor: usable ? 'pointer' : 'not-allowed' },
              },
              h(
                'span',
                { style: { display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 } },
                h('span', { style: { fontSize: 13 } }, gateway.name),
                h(
                  'span',
                  { style: { fontSize: 11, color: 'var(--dsw-alias-label-secondary)', overflow: 'hidden', textOverflow: 'ellipsis' } },
                  endpointOf(gateway.url),
                ),
              ),
              active ? h('span', { style: chip }, t.current) : null,
              h(
                'span',
                {
                  style: {
                    marginLeft: 'auto',
                    fontSize: 11,
                    color: usable ? 'var(--dsw-alias-brand-primary)' : 'var(--dsw-alias-label-secondary)',
                    whiteSpace: 'nowrap',
                  },
                },
                usable ? t.connect : t.noToken,
              ),
            ),
            h(
              'button',
              {
                type: 'button',
                title: '在浏览器打开',
                disabled: !usable || busy,
                onClick: () => window.open(gateway.url, '_blank'),
                style: {
                  flex: '0 0 auto',
                  width: 22,
                  height: 22,
                  border: 'none',
                  borderRadius: 5,
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-secondary)',
                  cursor: usable ? 'pointer' : 'default',
                  fontSize: 12,
                  lineHeight: 1,
                },
              },
              '↗',
            ),
            h(
              'button',
              {
                type: 'button',
                title: t.remove,
                disabled: busy,
                onClick: () => drop(index),
                style: {
                  flex: '0 0 auto',
                  width: 22,
                  height: 22,
                  border: 'none',
                  borderRadius: 5,
                  background: 'transparent',
                  color: 'var(--dsw-alias-label-secondary)',
                  cursor: busy ? 'default' : 'pointer',
                  fontSize: 13,
                  lineHeight: 1,
                },
              },
              '×',
            ),
          ),
        )
      }

      rows.push(
        form
          ? h(
              'div',
              { style: { display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 4px 2px' }, onMouseDown: event => event.stopPropagation() },
              h('input', {
                value: draftName,
                placeholder: t.namePlaceholder,
                onChange: event => setDraftName(event.target.value),
                style: inputStyle,
              }),
              h('input', {
                value: draftUrl,
                placeholder: 'http://10.0.0.2:8790/?pair=…',
                onChange: event => setDraftUrl(event.target.value),
                onKeyDown: event => { if (event.key === 'Enter') submitDraft() },
                style: inputStyle,
              }),
              h(
                'div',
                { style: { display: 'flex', gap: 6, justifyContent: 'flex-end' } },
                h('button', {
                  type: 'button',
                  disabled: busy,
                  onClick: () => { setForm(false); setError('') },
                  style: { border: '1px solid var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', borderRadius: 6, padding: '4px 10px', fontSize: 12, cursor: 'pointer' },
                }, t.cancel),
                h('button', {
                  type: 'button',
                  disabled: busy || !draftUrl.trim(),
                  onClick: submitDraft,
                  style: { border: 'none', background: 'var(--dsw-alias-brand-primary)', color: '#fff', borderRadius: 6, padding: '4px 12px', fontSize: 12, cursor: 'pointer' },
                }, t.save),
              ),
            )
          : h(
              'button',
              {
                type: 'button',
                disabled: busy,
                onClick: () => { setForm(true); setError('') },
                style: { width: '100%', marginTop: 6, padding: '6px 10px', border: '1px dashed var(--dsw-alias-border-l2)', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', borderRadius: 6, fontSize: 12, cursor: 'pointer' },
              },
              t.add,
            ),
      )

      return h(
        'div',
        {
          style: {
            position: 'fixed',
            left: 12,
            bottom: 56,
            width: 328,
            maxWidth: 'calc(100vw - 24px)',
            padding: 10,
            borderRadius: 10,
            border: '1px solid var(--dsw-alias-border-l2)',
            background: 'var(--dsw-alias-bg-base)',
            boxShadow: '0 12px 32px rgba(0,0,0,0.18)',
            zIndex: 10001,
          },
          onMouseDown: event => event.stopPropagation(),
        },
        h(
          'div',
          { style: { display: 'flex', alignItems: 'center', padding: '2px 4px 8px' } },
          h('span', { style: { fontWeight: 600, fontSize: 12, color: 'var(--dsw-alias-label-primary)' } }, t.title),
          h(
            'button',
            {
              type: 'button',
              onClick: close,
              style: { marginLeft: 'auto', border: 'none', background: 'transparent', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer', fontSize: 14, padding: 0 },
            },
            '×',
          ),
        ),
        state.error || error
          ? h('div', { style: { padding: '6px 4px', fontSize: 12, color: 'var(--dsw-alias-state-error-primary)' } }, state.error || error)
          : null,
        ...rows,
        gateways.length === 0
          ? h(
              'div',
              { style: { padding: '8px 4px 2px', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.6 } },
              t.empty,
              h('div', { style: { marginTop: 4 } }, t.emptyHint),
              h(
                'pre',
                { style: { margin: '4px 0 0', padding: 8, borderRadius: 6, background: 'var(--dsw-alias-bg-layer-1)', overflow: 'auto', fontSize: 10 } },
                '{\n  "gateways": [\n    { "name": "hspc", "url": "http://10.168.189.219:8790/?pair=<token>" }\n  ]\n}',
              ),
            )
          : null,
        h(
          'div',
          { style: { padding: '8px 4px 2px', fontSize: 11, color: 'var(--dsw-alias-label-secondary)', borderTop: '1px solid var(--dsw-alias-border-l1)', marginTop: 8 } },
          busy ? t.switching : t.reloadHint,
        ),
      )
    }

    function GatewayButton(props) {
      const [open, setOpen] = React.useState(false)
      const [state, setState] = React.useState({ gateways: [], target: null, error: '' })

      const load = React.useCallback(() => {
        fetch('/__remote/gateways', { cache: 'no-store' })
          .then(res => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
          .then(data => {
            const gateways = Array.isArray(data.gateways) ? data.gateways : []
            setState({ gateways, target: data.target ?? null, error: '' })
            // 页面重载后把上次选中的远端恢复出来（不再改写 transport，只是把 webview 铺回去）
            const saved = data.target ? gateways.find(item => item.id === data.target) : null
            if (saved && !remote.active) remote.set({ id: saved.id, name: saved.name, url: embeddedUrl(saved.url) })
            if (!saved && remote.active) remote.set(null)
          })
          .catch(() => setState(prev => ({ ...prev, error: t.failed })))
      }, [])

      React.useEffect(() => {
        load()
      }, [open, load])

      const active = state.target ? state.gateways.find(gateway => gateway.id === state.target) : null
      const applied = Boolean(globalThis.__DSHRA_TARGET__ || globalThis.__DSHRA_APPLIED__)
      const label = active?.name ? `${t.button}：${active.name}${applied ? '' : '（未生效）'}` : t.button

      return h(
        React.Fragment,
        null,
        h(
          'button',
          {
            type: 'button',
            title: active ? `${t.remoteHint}（${endpointOf(active.origin)}）` : t.title,
            onClick: () => setOpen(value => !value),
            style: {
              display: 'flex',
              alignItems: 'center',
              gap: props.wide ? 8 : 0,
              justifyContent: props.wide ? 'flex-start' : 'center',
              width: '100%',
              height: 32,
              padding: props.wide ? '0 10px' : 0,
              border: 'none',
              borderRadius: 8,
              background: active ? 'var(--dsw-alias-bg-layer-2)' : 'transparent',
              color: 'var(--dsw-alias-label-primary)',
              cursor: 'pointer',
              font: 'inherit',
              fontSize: 13,
            },
          },
          h(
            'span',
            { style: { display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 } },
            h(
              'span',
              { style: { width: 14, height: 14, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', borderRadius: 3, background: active ? 'var(--dsw-alias-brand-primary)' : 'transparent', color: active ? '#fff' : 'currentColor', fontSize: 10 } },
              '⇄',
            ),
            props.wide ? h('span', { style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } }, label) : null,
          ),
        ),
        open ? h(Panel, { state, close: () => setOpen(false), onChanged: load }) : null,
      )
    }

    /** 整窗的远端工作区：一个 webview + 右下角「← 本机」胶囊，不画顶栏。 */
    function RemoteWorkspace() {
      const active = useRemote()
      const hostRef = React.useRef(null)
      const [status, setStatus] = React.useState({ kind: 'loading' })

      React.useEffect(() => {
        const host = hostRef.current
        if (!active || !host) return undefined
        const view = document.createElement('webview')
        view.setAttribute('partition', 'persist:dsh-remote-access')
        view.setAttribute('allowpopups', '')
        view.setAttribute('src', active.url)
        view.style.cssText = 'display:flex;flex:1 1 auto;width:100%;height:100%;border:0;background:var(--dsw-alias-bg-base)'
        view.setAttribute('allowpopups', '')
        const fail = event => {
          const code = event?.errorCode ?? ''
          const desc = event?.errorDescription ?? ''
          if (code === -3) return // 主动中止不算失败
          setStatus({ kind: 'failed', code: String(code), desc: String(desc) })
        }
        view.addEventListener('did-fail-load', fail)
        view.addEventListener('did-finish-load', () => setStatus({ kind: 'ok' }))
        host.appendChild(view)
        return () => {
          view.removeEventListener('did-fail-load', fail)
          view.remove()
        }
      }, [active && active.url])

      if (!active) return null
      return h(
        'div',
        {
          style: {
            position: 'fixed',
            inset: 0,
            zIndex: 9990,
            display: 'flex',
            background: 'var(--dsw-alias-bg-base)',
          },
        },
        h('div', { ref: hostRef, style: { flex: '1 1 auto', display: 'flex', minWidth: 0 } }),
        status.kind === 'failed'
          ? h(
              'div',
              {
                style: {
                  position: 'absolute',
                  left: 24,
                  top: 24,
                  maxWidth: 520,
                  padding: '14px 16px',
                  borderRadius: 10,
                  border: '1px solid var(--dsw-alias-border-l1)',
                  background: 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1))',
                  color: 'var(--dsw-alias-label-primary)',
                  boxShadow: '0 10px 30px rgba(0,0,0,.18)',
                  font: 'inherit',
                  fontSize: 13,
                  lineHeight: 1.55,
                  zIndex: 9992,
                },
              },
              h('div', { style: { fontWeight: 600, marginBottom: 6 } }, IS_ZH ? '远端页面没打开' : 'Remote page failed to load'),
              h('div', { style: { color: 'var(--dsw-alias-label-secondary)', wordBreak: 'break-all' } },
                active.url,
                h('br'),
                `${status.code} ${status.desc}`,
              ),
              h(
                'div',
                { style: { marginTop: 10, display: 'flex', gap: 8 } },
                h(
                  'button',
                  {
                    type: 'button',
                    onClick: () => window.open(active.url, '_blank'),
                    style: {
                      height: 28,
                      padding: '0 12px',
                      borderRadius: 6,
                      border: '1px solid var(--dsw-alias-border-l1)',
                      background: 'var(--dsw-alias-bg-layer-2)',
                      color: 'var(--dsw-alias-label-primary)',
                      cursor: 'pointer',
                      font: 'inherit',
                      fontSize: 12,
                    },
                  },
                  IS_ZH ? '用浏览器打开试试' : 'Open in browser',
                ),
              ),
            )
          : null,
        h(
          'button',
          {
            type: 'button',
            onClick: () => remote.set(null),
            title: IS_ZH ? '回到本机工作区' : 'Back to local workspace',
            style: {
              position: 'fixed',
              right: 16,
              bottom: 16,
              zIndex: 9991,
              display: 'inline-flex',
              alignItems: 'center',
              gap: 6,
              height: 30,
              padding: '0 12px',
              borderRadius: 999,
              border: '1px solid var(--dsw-alias-border-l1)',
              background: 'var(--dsw-alias-bg-overlay, var(--dsw-alias-bg-layer-1))',
              color: 'var(--dsw-alias-label-primary)',
              boxShadow: '0 6px 18px rgba(0,0,0,.16)',
              cursor: 'pointer',
              font: 'inherit',
              fontSize: 12,
            },
          },
          IS_ZH ? '← 本机' : '← Local',
        ),
      )
    }

    /** embed=1 的那份：隐藏自己的侧栏，只留内容区。 */
    function hideChromeForEmbed() {
      try {
        const style = document.createElement('style')
        style.textContent = [
          '[class*="_sidebarCol"]{display:none!important}',
          '[class*="_frame"]{grid-template-columns:0 1fr!important}',
        ].join('\n')
        document.head.appendChild(style)
      } catch {
        /* 忽略 */
      }
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        if (EMBED) {
          hideChromeForEmbed()
          return
        }
        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register({ name: 'sidebar.footer.action', id: 'remote-gateway', order: 9 }, GatewayButton),
        )
        ctx.slots.inject('shell.overlay', () =>
          ctx.slots.register({ name: 'shell.overlay', id: 'remote-workspace', order: 20 }, RemoteWorkspace),
        )
      },
    }
  },
})
