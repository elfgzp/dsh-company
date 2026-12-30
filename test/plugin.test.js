import test from 'node:test'
import assert from 'node:assert/strict'
import * as plugin from '../index.js'

test('a DSH host exposes one service and a read-only board, with no implicit jobs', async () => {
  const services = {}
  const routes = []
  const cleanup = []
  plugin.apply({
    effect(fn) { cleanup.push(fn()) },
    reflect: { provide(k, v) { services[k] = v; return () => delete services[k] } },
    webServer: { register(route) { routes.push(route); return () => routes.pop() } }
  })
  assert.equal(routes.length, 1)
  assert.equal(services.companyPolicies.version, 1)
  const off = services.companyPolicies.registerView(() => ({
    mode: 'shadow', cards: [{ id: 'demo', title: 'Example card', status: 'blocked' }]
  }))
  const res = { setHeader() {}, end(value) { this.body = value } }
  await routes[0].handler({ method: 'GET' }, res, { principal: { kind: 'owner' } })
  assert.equal(res.statusCode, 200)
  assert.ok(res.body.includes('Example card'))
  off()
  for (const dispose of cleanup.reverse()) dispose()
  assert.equal(routes.length, 0)
  assert.deepEqual(services, {})
})

test('optional flow summaries are linked without dispatch and never prove active work', async () => {
  let integration, service, off, read, sent = 0
  plugin.apply({
    effect(fn) { fn() },
    inject(names, fn) { integration = fn },
    reflect: { provide(k, v) { service = v } },
    webServer: { register(route) { read = route } }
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
