window.__ModuleLoader__.load({
  id: '@elfgzp/dsh-company',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const id = 'company-policies'

    const path = '/plugins/company-policies/board'
    const theme = () => document.body.hasAttribute('data-ds-dark-theme') ? 'dark' : 'light'
    const validRef = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
    const validId = value => typeof value === 'string' && !!value.trim() && value.length <= 256 &&
      value.trim() === value && !/[\u0000-\u001f]/.test(value)
    const changed = '会话关联已变化或失效，请刷新快照后重试'
    const offline = '设备离线或连接已变化，请检查跨机连接后重试'
    const failure = '未能打开会话，请检查设备和访问权限'
    let host, catalog, back, expiry
    // DSH unmounts the panel on local navigation. Keep one transient selection
    // in this plugin instance only. A different task binding cannot restore it.
    function remember(job) {
      clearTimeout(expiry)
      back = { type:'company:restore', ref:job.ref, selection:job.selection }
      expiry = setTimeout(() => { back = null }, 300000)
    }
    function restore(frame) {
      if (!back) return
      clearTimeout(expiry)
      frame.contentWindow?.postMessage(back, '*')
      back = null
    }

    function getBoard(headers, signal) {
      const transport = globalThis.__DSH_TRANSPORT__
      if (location.protocol === 'file:' && transport?.fetch)
        return transport.fetch(path, { method: 'GET', headers })
      const url = new URL(path.slice(1), document.baseURI)
      if (url.origin !== location.origin) throw new Error('Invalid board origin')
      return fetch(url, { headers, signal, cache: 'no-store' })
    }

    function openLocal({workspaceId, sessionId}) {
      const sessions = catalog?.sessions.list.getSnapshot()
      const workspaces = catalog?.workspaces.list.getSnapshot()
      if (sessions?.phase !== 'ready' || workspaces?.phase !== 'ready' ||
          !Object.hasOwn(sessions.byId, sessionId) || workspaces.archivedSessionIds.includes(sessionId)) return false
      const rows = workspaces.items.filter(w => w.sessionIds.includes(sessionId))
      if (rows.length !== 1 || rows[0].workspaceId !== workspaceId ||
          workspaces.items.filter(w => w.workspaceId === workspaceId).length !== 1 ||
          rows[0].sessionIds.filter(id => id === sessionId).length !== 1) return false
      host.uiWorkspace.openSession(sessionId)
      return true
    }

    // All addresses come from the owner route. The sandbox can only select a reference.
    function navigation(board, mount, show) {
      let active
      function stop(message = '', notify = true) {
        if (!active) return
        const job = active
        active = null
        clearTimeout(job.timer)
        job.controller.abort()
        job.frame?.remove()
        show('')
        if (notify) board.contentWindow?.postMessage({ type:'company:result', ref:job.ref, message }, '*')
      }

      async function open(job) {
        const signal = job.controller.signal
        const result = await getBoard({ 'x-company-session':job.ref }, signal)
        if (active !== job) return
        if (result.status !== 200) return stop(result.status === 409 ? changed : failure)
        const target = JSON.parse(await result.text())
        if (active !== job) return
        const { deviceId, instance, workspaceId, sessionId, local } = target
        if (![deviceId, workspaceId, sessionId].every(validId)) return stop(changed)
        if (local === true) {
          if (!openLocal(target)) return stop(changed)
          remember(job)
          return stop()
        }
        if (local !== false || !validRef(instance)) return stop(changed)
        if (!['http:','https:'].includes(location.protocol) && location.origin !== 'dsh-app://app')
          return stop('请在 DSH Web 看板打开跨机会话')
        const url = new URL('dsh-native/' + instance + '/', document.baseURI)
        if (url.origin !== location.origin) return stop(failure)
        const reply = await host.connection.rpc.call('/dsh-relay', 'relay.session', {op:'devices'}, signal)
        if (active !== job) return
        const roster = reply?.ok && reply.value?.ok && reply.value.value
        const peers = roster?.peers?.filter(p => p.id === deviceId)
        const peer = peers?.[0]
        if (roster?.self === deviceId || peers?.length !== 1 || peer.instance !== instance ||
            peer.local !== false || peer.native !== true || peer.online !== true ||
            peer.capable !== true || peer.mutual !== true) return stop(offline)

        const frame = document.createElement('iframe')
        frame.title = deviceId + ' · 原会话'
        frame.referrerPolicy = 'no-referrer'
        frame.style.cssText = 'visibility:hidden;width:100%;height:100%;display:block;border:0'
        frame.src = url.href + '#dsh-relay-native=1'
        const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), b => b.toString(16).padStart(2,'0')).join('')
        Object.assign(job, { frame, nonce, deviceId, instance, workspaceId, sessionId })
        mount.append(frame)
      }

      function receive(event) {
        const data = event.data
        if (event.origin === 'null' && event.source === board.contentWindow && validRef(data?.ref)) {
          if (data.type === 'company:cancel' && active?.ref === data.ref && !active.opened) stop('', false)
          if (data.type !== 'company:session' || active) return
          const job = active = { ref:data.ref, selection:data.selection, controller:new AbortController() }
          job.timer = setTimeout(() => stop('连接超时，请检查设备后重试'), 85000)
          open(job).catch(() => { if (active === job) stop(failure) })
          return
        }
        const job = active
        if (!job?.frame?.contentWindow || event.source !== job.frame.contentWindow ||
            event.origin !== location.origin) return
        const {frame, nonce, deviceId, instance, workspaceId, sessionId} = job
        if (data?.type === 'relay-native-error' && (!data.nonce || data.nonce === nonce))
          return stop(data.code === 'OFFLINE' ? offline : changed)
        if (data?.type === 'relay-native-navigated') {
          if (!job.opened || data.nonce !== nonce) return
          if (data.target !== deviceId || data.instance !== instance || data.previous !== sessionId ||
              data.previousWorkspaceId !== workspaceId) return stop(changed)
          if (data.workspaceId !== workspaceId || data.sessionId !== sessionId)
            return stop('已离开原会话，已返回看板。可重新打开这张卡的会话。')
          return
        }
        if (!['relay-native-ready','relay-native-opened'].includes(data?.type)) return
        if (data.target !== deviceId || data.instance !== instance) return stop(offline)
        if (data.type === 'relay-native-ready') {
          if (job.sent) return stop(changed)
          job.sent = true
          frame.contentWindow.postMessage({ type:'relay-native-open', target:deviceId, instance,
            workspaceId, sessionId, nonce }, location.origin)
        } else if (job.sent && data.nonce === nonce && !job.opened) {
          if (data.workspaceId !== workspaceId || data.sessionId !== sessionId) return stop(changed)
          clearTimeout(job.timer)
          job.opened = true
          frame.style.visibility = 'visible'
          show(deviceId)
          board.contentWindow.postMessage({type:'company:result', ref:job.ref}, '*')
        }
      }
      window.addEventListener('message', receive)
      return { stop, dispose() { window.removeEventListener('message', receive); stop() } }
    }

    function Panel() {
      const [html, setHtml] = React.useState('')
      const [error, setError] = React.useState('')
      const [device, show] = React.useState('')
      const [mode, setMode] = React.useState(theme)
      const [version, refresh] = React.useReducer(n => n + 1, 0)
      const board = React.useRef(null)
      const mount = React.useRef(null)
      const nav = React.useRef(null)
      const syncTheme = () => {
        const value = theme()
        setMode(value)
        board.current?.contentWindow?.postMessage({type:'company:theme',theme:value}, '*')
      }
      React.useEffect(() => {
        const observer = new MutationObserver(syncTheme)
        observer.observe(document.body, { attributes:true, attributeFilter:['data-ds-dark-theme'] })
        syncTheme()
        return () => observer.disconnect()
      }, [])
      React.useEffect(() => {
        const controller = new AbortController()
        const { signal } = controller
        const timer = setTimeout(() => {
          controller.abort()
          setError('看板读取超时，请刷新快照重试。')
        }, 20000)
        async function load() {
          const response = await getBoard(undefined, signal)
          if (signal.aborted) return
          if (response.status === 401 || response.status === 403) setHtml('')
          if (response.status !== 200) throw new Error('Unavailable')
          const page = await response.text()
          if (!signal.aborted) { setHtml(page); setError('') }
        }
        load().catch(() => {
          if (!signal.aborted) setError('无法读取看板，请检查机主权限和数据来源。')
        }).finally(() => clearTimeout(timer))
        return () => { clearTimeout(timer); controller.abort() }
      }, [version])
      React.useLayoutEffect(() => {
        if (!html) return
        const controller = navigation(board.current, mount.current, show)
        nav.current = controller
        return () => { controller.dispose(); nav.current = null }
      }, [html])

      const dark = mode === 'dark'
      const action = { cursor:'pointer', padding:'6px 12px', fontSize:13, fontWeight:550, color:dark?'#66e1bd':'#006753',
        borderRadius:8, border:'1px solid '+(dark?'#31574e':'#b4d8ca'), background:dark?'#183e38':'#f1faf6' }
      return h('section', { style:{ display:'flex', flexDirection:'column', height:'100%', minHeight:0,
        background: dark ? '#18232d' : '#fff', color: dark ? '#e6eef4' : '#162c38' } },
        h('div', { style:{ display:'flex', alignItems:'center', gap:12, padding:'6px 3%', fontSize:13,
          justifyContent:device ? 'flex-start' : 'flex-end' } },
          h('button', { type:'button', style:action, onClick:() => {
            nav.current?.stop()
            if (!device) refresh()
          } }, device ? '‹ 返回看板' : '刷新快照'),
          device && h('b', { style:{overflowWrap:'anywhere'} }, device)),
        html && error && !device && h('div', {role:'status',style:{padding:'4px 3%',fontSize:13}},
          error + ' 仍显示上次快照。'),
        html ? h('iframe', { ref:board, title:'一人公司', sandbox:'allow-scripts', srcDoc:html, onLoad:event => { syncTheme(); restore(event.currentTarget) },
          style:{ width:'100%', minHeight:0, border:0, flex:1, display:device ? 'none' : 'block' } })
          : h('p', { role:'status' }, error || '正在读取看板…'),
        h('div', { ref:mount, style:{ flex:1, minHeight:0, display:device ? 'block' : 'none' } }))
    }

    function Icon({ size = 18 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
        stroke: 'currentColor', strokeWidth: 1.8, strokeLinejoin: 'round' },
      h('path', { d: 'M3 4h18v16H3zM3 9h18M10 9v11M14 13h4M14 16h3' }))
    }
    return { inject: ['slots', 'layout', 'connection', 'uiWorkspace'], apply(ctx) {
      host = ctx
      ctx.inject?.(['sessions','workspaces'], scope => {
        catalog = scope
        return () => { if (catalog === scope) catalog = null }
      })
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist', id, label: () => '一人公司', order: 42
      }, Icon))
      ctx.slots.inject('main', () => ctx.slots.register({ name: 'main', key: id }, Panel))
    } }
  }
})
