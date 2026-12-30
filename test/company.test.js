import test from 'node:test'
import assert from 'node:assert/strict'
import * as api from '../packages/company/index.js'

const company = { id: 'studio', version: 1, projects: ['posters'] }
const worker = {id: 'desk', authorized: true, online: true, validUntil: 500,
  capabilities: [], availableMemoryMiB: 100, freeDiskMiB: 100, cpuPercent: 0, capacity: 1, active: 0}
const original = {
  id: 'layout', project: 'posters', sessionId: 'canvas', status: 'todo', authorized: true,
  writerStopped: true, busy: false, active: false, needsOwner: false, retryAt: null,
  requirements: { capabilities: [], memoryMiB: 10, diskMiB: 2, maxCpuPercent: 90 },
  routes: [{ deviceId: 'desk', pools: [{ id: 'base', allowed: true, validUntil: 500,
    cost: 1, remaining: 5, reserved: 0 }] }]
}
const event = (version, patch) => ({ source: 'demo', eventId: 'event-' + version,
  version, card: { ...original, ...patch } })

test('events generate a current subscription and drive a bound adapter until independent review', async t => {
  const accepted = []
  const sent = []
  const visible = []
  const instance = api.openCompany(':memory:', company, {
    devices: () => [worker], now: () => 100, onChange: view => visible.push(view),
    authority({ card, candidate }) {
      return { confirmed: true, cardId: card.id, version: card.version, deviceId: candidate.deviceId,
        poolId: candidate.poolId, sessionId: card.sessionId, domain: 'canvas',
        reservationId: 'reserve', operationId: 'layout-step', epoch: 1,
        runId: 'layout-first', validUntil: 200 }
    },
    async acceptIfIdle(command) {
      sent.push(command)
      return { ...command, type: 'accepted', sequence: 1 }
    },
    onResult: result => accepted.push(result.status)
  })
  t.after(() => instance.close())
  instance.receive(event(1, { blockedBy: 'device', status: 'blocked' }))
  assert.equal(sent.length, 0)
  assert.equal(visible.at(-1).subscriptions[0].status, 'blocked')
  instance.receive(event(2))
  instance.receive(event(2))
  await instance.settled()
  assert.equal(sent.length, 1)
  assert.equal(accepted[0], 'accepted')
  assert.equal(visible.at(-1).subscriptions.length, 1)
  assert.equal(visible.at(-1).subscriptions[0].status, 'todo')
  assert.equal(visible.at(-1).changes.retire.length, 1)
  instance.receive(event(3, {status: 'in_progress', busy: true}))
  instance.receive(event(4, {status: 'review', delivered: true}))
  assert.equal(visible.at(-1).decisions[0].action, 'review')
  instance.receive(event(5, {status: 'done'}))
  assert.equal(visible.at(-1).subscriptions.length, 0)
  assert.equal(sent.length, 1)
})

test('a busy, unverified or declined head of line never starves another qualified card', async t => {
  const sent = []
  const instance = api.openCompany(':memory:', company, {
    devices: () => [{ ...worker, capacity: 3 }], now: () => 100,
    authority({ card, candidate }) {
      if (card.id === 'declined') return null
      return { confirmed: true, cardId: card.id, version: card.version, deviceId: candidate.deviceId,
        poolId: candidate.poolId, sessionId: card.sessionId, domain: card.id,
        reservationId: card.id, operationId: card.id, epoch: 1, runId: card.id, validUntil: 200 }
    },
    async acceptIfIdle(command) {
      sent.push(command.cardId)
      return { ...command, type: 'accepted', sequence: 1 }
    }
  })
  t.after(() => instance.close())
  instance.receive(event(1, {priority: 5}))
  await instance.settled()
  instance.batch(() => {
    instance.receive(event(2, { id: 'unknown', priority: 4, sessionId: 'maybe', writerStopped: undefined }))
    instance.receive(event(3, { id: 'declined', priority: 3, sessionId: 'unavailable' }))
    instance.receive(event(4, { id: 'eligible', priority: 1, sessionId: 'other' }))
  })
  await instance.settled()
  instance.refresh()
  await instance.settled()
  assert.deepEqual(sent, ['layout', 'eligible'])
})

test('skips an occupied domain and expired grant once each without redelivering', async t => {
  const sent = []
  const checked = []
  const instance = api.openCompany(':memory:', company, {
    devices: () => [{ ...worker, capacity: 3 }], now: () => 100,
    authority({ card, candidate }) {
      const id = card.id
      checked.push(id)
      return { confirmed: true, cardId: id, version: card.version, deviceId: candidate.deviceId,
        poolId: candidate.poolId, sessionId: card.sessionId, domain: id === 'waiting' ? 'layout' : id,
        reservationId: id, operationId: id, epoch: 1, runId: id, validUntil: id === 'expired' ? 99 : 200 }
    },
    async acceptIfIdle(command) {
      sent.push(command.cardId)
      return { ...command, type: 'accepted', sequence: 1 }
    }
  })
  t.after(() => instance.close())
  instance.receive(event(1, { priority: 5 }))
  await instance.settled()
  instance.batch(() => {
    instance.receive(event(2, { id: 'waiting', priority: 4, sessionId: 'session-b' }))
    instance.receive(event(3, { id: 'expired', priority: 3, sessionId: 'session-c' }))
    instance.receive(event(4, { id: 'other', priority: 2, sessionId: 'session-d' }))
    instance.receive(event(5, { id: 'later', priority: 1, sessionId: 'session-e' }))
  })
  await instance.settled()
  assert.deepEqual(checked, ['layout', 'waiting', 'expired', 'other'])
  assert.deepEqual(sent, ['layout', 'other'])
})

test('rejects non-original events before projection, including conflicting provenance', async t => {
  const seen = []
  const instance = api.openCompany(':memory:', company, {
    now: () => 100, devices: () => [worker], onChange: view => seen.push(view)
  })
  t.after(() => instance.close())
  for (const input of [
    event(1, { origin: 'subscription' }),
    { ...event(1, { origin: 'original' }), origin: 'generated' },
    { ...event(1, { origin: 'derived' }), origin: 'original' },
    event(1, { origin: null }),
  ]) assert.throws(() => instance.receive(input), /original/)
  assert.deepEqual(instance.snapshot(), [])
  assert.deepEqual(seen, [])
  assert.equal(instance.receive(event(1, { origin: 'original' })), 'accepted')
  assert.equal(seen[0].subscriptions.length, 1)
})

test('an uncertain delivery ends this pass and its unresolved card cannot be sent again', async t => {
  const sent = []
  const instance = api.openCompany(':memory:', company, {
    devices: () => [{ ...worker, capacity: 3 }], now: () => 100,
    authority({ card, candidate }) {
      const id = card.id
      return { confirmed: true, cardId: id, version: card.version, deviceId: candidate.deviceId,
        poolId: candidate.poolId, sessionId: card.sessionId, domain: id,
        reservationId: id, operationId: id, epoch: 1, runId: id, validUntil: 200 }
    },
    async acceptIfIdle(command) {
      sent.push(command.cardId)
      throw Error('connection lost')
    }
  })
  t.after(() => instance.close())
  instance.batch(() => {
    instance.receive(event(1, { priority: 2 }))
    instance.receive(event(2, { id: 'other', priority: 1, sessionId: 'another' }))
  })
  await instance.settled()
  assert.deepEqual(sent, ['layout'])
  assert.equal(instance.readAttempt('layout').phase, 'pending')
  instance.refresh()
  await instance.settled()
  assert.deepEqual(sent, ['layout', 'other'])
})
