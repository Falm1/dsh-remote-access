/**
 * dsh-remote-access/client：侧栏底部的「网关」入口（不嵌页面、不覆盖）。
 *
 * 选一个远端网关 → POST /__remote/target → 页面重载。Host 半个在 index 里注入的启动脚本
 * 会把这份页面的 transport 指到 `http://<远端>:8790/r/<token>`，于是工作区、会话、模型、
 * 配置全部来自那台机器，而界面还是同一套 DSH UI。选「本机 DSH」就切回来。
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

    async function selectTarget(id) {
      const res = await fetch('/__remote/target', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: id }),
      })
      if (!res.ok) throw new Error(String(res.status))
      location.reload()
    }

    function Panel({ state, close }) {
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState('')
      const { gateways, target } = state
      const targetName = target ? (gateways.find(gateway => gateway.id === target)?.name ?? target) : ''

      const pick = async id => {
        setBusy(true)
        setError('')
        try {
          await selectTarget(id)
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
        rows.push(
          h(
            'button',
            {
              key: gateway.id,
              type: 'button',
              disabled: !usable || busy,
              title: usable ? gateway.url : t.noToken,
              onClick: () => usable && pick(gateway.id),
              style: { ...rowStyle(active), opacity: usable ? 1 : 0.6, cursor: usable ? 'pointer' : 'not-allowed' },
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
        )
      }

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

      React.useEffect(() => {
        let cancelled = false
        fetch('/__remote/gateways', { cache: 'no-store' })
          .then(res => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
          .then(data => {
            if (cancelled) return
            setState({ gateways: Array.isArray(data.gateways) ? data.gateways : [], target: data.target ?? null, error: '' })
          })
          .catch(() => {
            if (!cancelled) setState(prev => ({ ...prev, error: t.failed }))
          })
        return () => {
          cancelled = true
        }
      }, [open])

      const active = state.target ? state.gateways.find(gateway => gateway.id === state.target) : null
      const applied = Boolean(globalThis.__DSHRA_TARGET__)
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
        open ? h(Panel, { state, close: () => setOpen(false) }) : null,
      )
    }

    return {
      inject: ['slots'],
      apply(ctx) {
        // 先同步 transport，再挂 UI：页面配置与这份页面实际用的 transport 不一致时刷新一次。
        // 只尝试一次：真正的重试由人来做（⌘R），避免配置不一致时把窗口刷成循环。
        const attempt = () => {
          const key = 'dshra-reload-tried'
          if (sessionStorage.getItem(key) === '1') return
          fetch('/__remote/gateways', { cache: 'no-store' })
            .then(res => (res.ok ? res.json() : null))
            .then(data => {
              if (!data) return
              const applied = Boolean(globalThis.__DSHRA_TARGET__)
              const wanted = Boolean(data.target)
              if (applied === wanted) {
                sessionStorage.removeItem(key)
                return
              }
              sessionStorage.setItem(key, '1')
              location.reload()
            })
            .catch(() => {})
        }
        attempt()

        ctx.slots.inject('sidebar.footer.action', () =>
          ctx.slots.register({ name: 'sidebar.footer.action', id: 'remote-gateway', order: 9 }, GatewayButton),
        )
      },
    }
  },
})
