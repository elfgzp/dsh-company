import test from 'node:test'
import assert from 'node:assert/strict'
import * as plugin from '../index.js'

test('a DSH host exposes one service, a read-only board and an owner backoff route, with no implicit jobs', async () => {
  const services = {}
  const routes = []
  const cleanup = []
  plugin.apply({
    effect(fn) { cleanup.push(fn()) },
    inject(deps, fn) { if (deps.includes('tools') && typeof fn === 'function') return fn({}) ; return () => {} },
    reflect: { provide(k, v) { services[k] = v; return () => delete services[k] } },
    webServer: { register(route) { routes.push(route); return () => routes.pop() } }
  })
  assert.equal(routes.length, 2)
  assert.equal(services.companyPolicies.version, 1)
  const board = routes.find(route => route.path === '/plugins/company-policies/board')
  const backoff = routes.find(route => route.path === '/plugins/company-policies/backoff')
  assert.ok(board)
  assert.ok(backoff)
  const off = services.companyPolicies.registerView(() => ({
    mode: 'shadow', cards: [{ id: 'demo', title: 'Example card', status: 'blocked' }]
  }))
  const res = { setHeader() {}, end(value) { this.body = value } }
  await board.handler({ method: 'GET' }, res, { principal: { kind: 'owner' } })
  assert.equal(res.statusCode, 200)
  assert.ok(res.body.includes('Example card'))
  // The backoff route is owner-only and refuses a caller that is not the owner.
  const denied = { setHeader() {}, end(value) { this.body = value } }
  await backoff.handler({ method: 'GET' }, denied, { principal: { kind: 'guest' } })
  assert.equal(denied.statusCode, 403)
  // Without the executor mounted the route reports that it cannot serve.
  const missing = { setHeader() {}, end(value) { this.body = value } }
  await backoff.handler({ method: 'GET' }, missing, { principal: { kind: 'owner' } })
  assert.equal(missing.statusCode, 200)
  assert.equal(JSON.parse(missing.body).reason, 'executor-unavailable')
  off()
  for (const dispose of cleanup.reverse()) dispose()
  assert.equal(routes.length, 0)
  assert.deepEqual(services, {})
})

test('optional flow summaries are linked without dispatch and never prove active work', async () => {
  let integration, service, off, read, sent = 0
  plugin.apply({
    effect(fn) { fn() },
    inject(names, fn) { if (names.includes('flowboardSources')) integration = fn },
    reflect: { provide(k, v) { service = v } },
    webServer: { register(route) { if (route.path.endsWith('/board')) read = route } }
  })
  let notify
  off = integration({ flowboardSources: {
    subscribeState(fn) { notify = fn; return () => { notify = null } },
    getStateSummary() { return { revision: 1, flows: [{ id: 'fb-0123456789abcdef', status: 'running' }] } },
    registerKind() { sent++ }
  } })
  assert.equal(service.flowSummary().flows.length, 1)
  const res = { setHeader() {}, end(html) { this.html = html } }
  await read.handler({method:'GET'}, res, {principal:{kind:'owner'}})
  assert.ok(res.html.includes('已接入流程摘要'))
  assert.ok(!res.html.includes('fb-0123456789abcdef'))
  assert.equal(sent, 0)
  off()
  assert.equal(notify, null)
  assert.equal(service.flowSummary(), null)
})

test('subscribers reconcile disconnected flows and expose only fixed failure types',()=>{
  let attach,s,listener,revision=1
  plugin.apply({
    effect(fn){fn()},inject(names,fn){if(names.includes('flowboardSources'))attach=fn},
    reflect:{provide(k,value){s=value}},webServer:{register(){}}
  })
  const changes=[]
  const unsubscribe=s.onFlowChange(()=>changes.push(s.flowSummary()?.revision??null))
  const stop=attach({flowboardSources:{
    subscribeState(fn){listener=fn; return ()=>{}},
    getStateSummary(){return {revision,flows:[
      {id:'fb-abcdefabcdefabcd',status:'waiting_human',errorCause:'report_missing'},
      {id:'fb-abcdefabcdefaaaa',status:'waiting_human',errorCause:'private notes'},
    ]}}
  }})
  assert.equal(s.flowSummary().flows[0].missingReport,true)
  assert.equal(s.flowSummary().flows[1].missingReport,false)
  assert.ok(!JSON.stringify(s.flowSummary()).includes('private notes'))
  revision++;listener();listener();stop();unsubscribe()
  assert.deepEqual(changes,[1,2,null])
  assert.equal(typeof s.observeSession,'function')
})

test('personal task filter follows the original board and disappears on detach', async () => {
  let attach, service, route
  plugin.apply({
    effect(fn){fn()},
    inject([name],fn){if(name==='positionTasks') attach=fn},
    reflect:{provide(k,v){service=v}}, webServer:{register(r){route=r}}
  })
  const card={project:'P',role:'Dev',owner:'<A>',status:'blocked',sessionId:'private-id'}
  service.registerView(()=>({cards:[card]}))
  const read=async()=>{
    const res={setHeader(){},end(body){this.body=body}}
    await route.handler({method:'GET'},res,{principal:{kind:'owner'}})
    assert.equal(res.statusCode,200)
    return res.body
  }
  const off=attach({positionTasks:{version:1,groups:rows=>{
    assert.deepEqual(Object.keys(rows[0]).sort(),['owner','project','role'])
    return [[0]]
  }}})
  assert.match(await read(),/P · Dev · &lt;A&gt;（1）/)
  assert.doesNotMatch((await read()).match(/<select id="assignment"[^]*?<\/select>/)[0],/private-id/)
  off()
  assert.doesNotMatch(await read(),/id="assignment"/)
  attach({positionTasks:{version:1,groups(){throw Error('offline')}}})
  assert.doesNotMatch(await read(),/id="assignment"/)
})
