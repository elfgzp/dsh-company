import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openCompany } from '../packages/company/index.js'

const company = { id: 'studio', version: 1, projects: ['prints'] }
const devices = () => [{id: 'desk', authorized: true, online: true, validUntil: 500,
  capabilities: [], availableMemoryMiB: 100, freeDiskMiB: 100, cpuPercent: 0, capacity: 1, active: 0}]
const event = { source: 'test', eventId: 'first', version: 1, card: {
  id: 'p1', project: 'prints', sessionId: 'kept', status: 'todo', authorized: true,
  writerStopped: true, busy: false, active: false, needsOwner: false, retryAt: null,
  requirements: { capabilities: [], memoryMiB: 10, diskMiB: 2, maxCpuPercent: 90 },
  routes: [{ deviceId: 'desk', pools: [{ id: 'old', allowed: true, validUntil: 500,
    cost: 1, remaining: 1000, reserved: 0 }] }]
}}
const key = { windowId: 'week', unit:'points' }
function budget(poolId, remaining, retryAt, sampledAt = 90) {
  return {
    sources: [{ ...key, poolId, origin: 'remote', trusted: true, sampledAt, validUntil: 450, remaining, retryAt }],
    holds: [{ ...key, poolId, reserved: 0, validUntil: 400 }],
    offers: [{ quoteId: 'quote-' + poolId, poolId, modelId: 'ink', deviceId: 'desk',
      modelAllowed: true, deviceAllowed: true, validUntil: 400, windows: [{ ...key, cost: 2 }] }]
  }
}

test('a live callback never falls back to the stored quote and cooldown wakes the same card', async t => {
  let at = 100, wake, delay, visible, reads = 0
  let live
  const app = openCompany(':memory:', company, {
    devices, now: () => at, budget(input) {
      reads++
      assert.deepEqual(input, { id: 'p1', version: 1, project: 'prints', status: 'todo', at })
      return live
    },
    schedule(fn, ms) { wake = fn; delay = ms; return () => {} },
    onChange(view) { visible = view }
  })
  t.after(() => app.close())
  app.receive(event)
  assert.equal(visible.candidate, null)
  live = budget('blue', 10, 175)
  app.refresh()
  assert.equal(delay, 75)
  assert.equal(visible.candidate, null)
  at = 175
  wake()
  assert.equal(visible.candidate, null)
  live = budget('blue', 10, 175, at)
  app.refresh()
  assert.equal(visible.candidate.poolId, 'quote-blue')
  assert.ok(reads >= 4)
  assert.equal(app.snapshot()[0].routes[0].pools[0].id, 'old')
  assert.equal(app.registry().subscriptions.length, 1)
})

test('check the live quote again before accepting, without sending twice or switching reservations', async t => {
  const sent = [], transitions = []
  let live = budget('blue', 12)
  const app = openCompany(':memory:', company, { devices, now: () => 100, budget: () => live,
    authority({card, candidate}){
      if (candidate.poolId === 'quote-blue') live = budget('orange', 20)
      return { confirmed: true, cardId: card.id, version: card.version, deviceId: candidate.deviceId,
        poolId: candidate.poolId, sessionId: card.sessionId, domain: 'art', reservationId: 'reserve',
        operationId: 'print', epoch: 1, runId: 'step', validUntil: 220 }
    },
    acceptIfIdle(command) { sent.push(command.poolId); return { ...command, type:'accepted', sequence:1 } },
    onResult: r => transitions.push(r.status)
  })
  t.after(() => app.close())
  app.receive(event)
  await app.settled()
  assert.deepEqual(sent, [])
  assert.deepEqual(transitions, ['hold'])
  app.refresh()
  await app.settled()
  app.refresh()
  await app.settled()
  assert.deepEqual(sent, ['quote-orange'])
})

test('missing, broken or untrusted budget inputs veto only their own card', async t => {
  let visible
  const app = openCompany(':memory:', company, { devices, now: () => 100,
    budget: ({id}) => {
      if(id === 'p1') throw Error('private')
      return budget('blue', 8)
    },
    onChange: view => { visible = view }
  })
  t.after(() => app.close())
  app.batch(() => {
    app.receive(event)
    app.receive({...event,eventId:'second',card:{...event.card,id:'p2',sessionId:'s2'}})
  })
  assert.equal(visible.candidate.id,'p2')
  assert.ok(!JSON.stringify(visible).includes('private'))
})

test('cooldown with no balance rechecks exactly once and never implies credit', async t => {
  let now = 100, visible, wake, delay
  const app = openCompany(':memory:', company, { devices, now: () => now,
    schedule(fn, ms) { delay = ms; wake = fn; return () => {} },
    budget: () => budget('blue', null, 210),
    onChange(view){ visible = view }
  })
  t.after(() => app.close())
  app.receive(event)
  assert.equal(visible.candidate, null)
  assert.equal(delay, 110)
  now = 210
  delay = null
  wake()
  assert.equal(delay, null)
  assert.equal(visible.candidate, null)
})
test('a fresh quote from a second approved model is selected within the same turn', async t => {
  const first = budget('blue', null, 220), second = budget('yellow', 9)
  second.offers[0].modelId = 'paint'
  let visible
  const app = openCompany(':memory:', company, { devices, now: () => 100,
    budget: () => Object.fromEntries(['sources','holds','offers'].map(key => [key,[...first[key],...second[key]]])),
    onChange(view) { visible = view }
  })
  t.after(() => app.close())
  app.receive(event)
  assert.equal(visible.candidate.poolId,'quote-yellow')
})
