window.__ModuleLoader__.load({
  id: '@elfgzp/dsh-company',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const id = 'company-policies'

    function Panel() {
      const [html, setHtml] = React.useState('')
      const [error, setError] = React.useState('')
      const [version, refresh] = React.useReducer(n => n + 1, 0)
      React.useEffect(() => {
        let current = true
        const path = '/plugins/company-policies/board'
        const transport = globalThis.__DSH_TRANSPORT__
        async function load() {
          const response = location.protocol === 'file:' && transport?.fetch
            ? await transport.fetch(path, { method: 'GET' })
            : await fetch(path, { cache: 'no-store' })
          if (response.status !== 200) throw new Error('Unavailable')
          const page = await response.text()
          if (current) { setHtml(page); setError('') }
        }
        load().catch(() => {
          if (current) { setHtml(''); setError('无法读取看板，请检查机主权限和数据来源。') }
        })
        return () => { current = false }
      }, [version])

      return h('section', { style: { display: 'flex', flexDirection: 'column', height: '100%' } },
        h('div', { style: { padding: '6px 14px', textAlign: 'right', background: '#fff' } },
          h('button', { type: 'button', onClick: refresh, style: { cursor: 'pointer', padding: '5px 12px', fontSize: 12, color: '#086951', borderRadius: 8, border: '1px solid #b4d8ca', background: '#f1faf6' } }, '刷新快照')),
        html ? h('iframe', { title: '一人公司', sandbox: 'allow-scripts', srcDoc: html,
          style: { width: '100%', border: 0, flex: 1 } }) : h('p', { role: 'status' }, error || '正在读取看板…'))
    }

    function Icon({ size = 18 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round' },
      h('path', { d: 'M3 4h18v16H3zM3 9h18M10 9v11M14 13h4M14 16h3' }))
    }
    return { inject: ['slots', 'layout'], apply(ctx) {
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id, label: () => '一人公司', order: 42
      }, Icon))
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id }, Panel))
    } }
  }
})
