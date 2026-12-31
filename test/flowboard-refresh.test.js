import test from 'node:test'
import assert from 'node:assert/strict'
import { apply } from '../index.js'

function host() {
  let attach, service, route
  apply({
    inject(keys, fn) { if (keys.includes('flowboardSources')) attach = fn },
    effect(fn) { fn() },
    reflect: { provide(key, value) { service = value } },
    webServer: { register(value) { route = value } }
  })
  const notifications = []
  service.onFlowChange(() => notifications.push(service.flowSummary()?.revision ?? null))
  return {
    service, notifications,
    attach: source => attach({ flowboardSources:source }),
    async render() {
      const response = { setHeader() {}, end() {} }
      await route.handler({ method:'GET' }, response, { principal:{ kind:'owner' } })
      assert.equal(response.statusCode, 200)
    }
  }
}
const data = (revision, status) => ({ revision, flows:[
  { id:'fb-0123456789abcdef', status, round:2, updatedAt:101, body:'omitted' }
] })
function feed(value) {
  return {
    reads:0, value, detached:false,
    subscribeState(fn) { this.notify = fn; return () => { this.detached = true } },
    getStateSummary() { this.reads++; return this.value }
  }
}
const fresh = { fresh:true }

test('only an explicit read repairs a missed notification without a feedback wake', async () => {
  const { attach, service, notifications, render } = host()
  const source = feed(data(2,'running'))
  const stop = attach(source)
  source.value = data(3,'done')
  await render()
  for (const option of [undefined,{},false,{fresh:1},{fresh:false}])
    assert.equal(service.flowSummary(option).flows[0].status,'running')
  assert.equal(source.reads,1)
  const repaired = service.flowSummary(fresh)
  assert.deepEqual(repaired, {revision:3,flows:[
    {id:'fb-0123456789abcdef',status:'done',missingReport:false,round:2,updatedAt:101}
  ]})
  repaired.flows[0].status = 'changed'
  source.value.flows[0].body = 'private'
  assert.equal(service.flowSummary().flows[0].status,'done')
  assert.equal(source.reads,2)
  source.notify()
  assert.deepEqual(notifications,[2])
  source.value = data(4,'abandoned')
  source.notify()
  assert.deepEqual(notifications,[2,4])
  stop()
})

test('invalid snapshots invalidate the cache without forgetting the highest trusted revision', () => {
  const { attach, service, notifications } = host()
  const source = feed(data(7,'running'))
  const stop = attach(source)
  for (const invalid of [data(6,'done'), data(7,'done'), null, {revision:8,flows:null},
    data(Number.MAX_SAFE_INTEGER + 1,'done'), {revision:8,flows:[null]},
    {revision:8,flows:[...data(8,'done').flows,...data(8,'running').flows]}]) {
    source.value = invalid
    assert.equal(service.flowSummary(fresh),null)
    assert.equal(service.flowSummary(),null)
    source.value = data(3,'running')
    assert.equal(service.flowSummary(fresh),null)
    source.value = data(7,'running')
    assert.equal(service.flowSummary(fresh).revision,7)
  }
  source.getStateSummary = () => { throw Error('not available') }
  assert.equal(service.flowSummary(fresh),null)
  assert.equal(service.flowSummary(),null)
  assert.deepEqual(notifications,[7])
  source.getStateSummary = () => data(8,'done')
  source.notify()
  assert.deepEqual(notifications,[7,8])
  stop()
})

test('an unavailable first read and a failed push recover through the same connection', () => {
  const { attach, service, notifications } = host()
  const source = feed(null)
  source.getStateSummary = () => { throw Error('temporary') }
  const stop = attach(source)
  assert.equal(service.flowSummary(),null)
  source.getStateSummary = () => data(0,'running')
  assert.equal(service.flowSummary(fresh).revision,0)
  source.getStateSummary = () => undefined
  source.notify()
  source.notify()
  assert.equal(service.flowSummary(),null)
  source.getStateSummary = () => data(0,'running')
  source.notify()
  assert.equal(service.flowSummary().revision,0)
  assert.deepEqual(notifications.slice(-2),[null,0])
  stop()
})

test('a retired connection cannot overwrite or clear the replacement feed', () => {
  const { attach, service, notifications } = host()
  const first = feed(data(9,'running'))
  const second = feed(data(0,'done'))
  const old = attach(first)
  const stop = attach(second)
  assert.equal(first.detached,true)
  first.value = data(10,'abandoned')
  first.notify()
  old()
  assert.equal(first.reads,1)
  assert.equal(service.flowSummary(fresh).flows[0].status,'done')
  stop()
  stop()
  second.notify()
  assert.equal(service.flowSummary(fresh),null)
  assert.deepEqual(notifications,[9,0,null])
})

test('a delivery during a fresh read cannot notify, re-enter or publish a detached result', () => {
  const { attach, service, notifications } = host()
  const source = feed(data(1,'running'))
  const stop = attach(source)
  source.getStateSummary = () => { source.notify(); return data(2,'done') }
  assert.equal(service.flowSummary(fresh).revision,2)
  assert.deepEqual(notifications,[1])
  source.getStateSummary = () => { stop(); return data(3,'running') }
  assert.equal(service.flowSummary(fresh),null)
  assert.equal(service.flowSummary(),null)
  assert.deepEqual(notifications,[1,null])
})

test('re-injecting the same active provider keeps revision checks and only the latest lease', () => {
  const { attach, service } = host()
  const source = feed(data(5,'running'))
  const old = attach(source)
  source.value = data(4,'done')
  const stop = attach(source)
  old()
  assert.equal(service.flowSummary(fresh),null)
  source.value = data(6,'done')
  source.notify()
  assert.equal(service.flowSummary().revision,6)
  stop()
  assert.equal(service.flowSummary(),null)
})

test('switching to an unavailable feed invalidates consumers even before it recovers', () => {
  const { attach, service, notifications } = host()
  attach(feed(data(3,'running')))
  const next = feed(undefined)
  const stop = attach(next)
  assert.equal(service.flowSummary(),null)
  next.notify()
  assert.deepEqual(notifications,[3,null])
  next.value = data(0,'done')
  next.notify()
  assert.deepEqual(notifications,[3,null,0])
  stop()
})
