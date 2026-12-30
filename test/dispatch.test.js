import assert from 'node:assert/strict'
import test from 'node:test'
import { openJournal } from '../packages/runtime/index.js'
import * as dispatch from '../packages/dispatch/index.js'

const original = { id: 'a', version: 7, status: 'todo', authorized: true, active: false,
  busy: false, needsOwner: false, retryAt: null, writerStopped: true, sessionId: 'room',
  requirements: { memoryMiB: 1, diskMiB: 1, maxCpuPercent: 80, capabilities: ['review'] },
  routes: [{ deviceId: 'local', pools: [
    { id: 'a', remaining: 1, reserved: 0, cost: 1, allowed: true, validUntil: 200, retryAt: 170 },
    { id: 'b', remaining: 1, reserved: 0, cost: 1, allowed: true, validUntil: 200 }
  ] }] }
const worker = { id: 'local', authorized: true, online: true, validUntil: 200,
  availableMemoryMiB: 50, freeDiskMiB: 100, cpuPercent: 10, capacity: 1, active: 0, capabilities: ['review'] }
const binding = { cardId: 'a', version: 7, domain: 'doc', operationId: 'a-check', epoch: 1,
  runId: 'demo-run', deviceId: 'local', sessionId: 'room', poolId: 'b', validUntil: 180,
  confirmed: true, reservationId: 'hold-a' }
function input(journal, acceptIfIdle) {
  return { card: original, devices: [worker], binding, journal, acceptIfIdle, now: 120 }
}

test('one accepted command on the independent pool, even with simultaneous callbacks', async t => {
  const journal = openJournal(':memory:')
  t.after(() => journal.close())
  const sent = []
  const accept = async command => {
    sent.push(command)
    return { ...command, sequence: 1, type: 'accepted' }
  }
  const results = await Promise.all([1,2].map(() => dispatch.dispatchOnce(input(journal, accept))))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].poolId, 'b')
  assert.deepEqual(results.map(r => r.status).sort(), ['accepted','duplicate'])
  assert.equal(journal.read(binding.operationId).phase, 'accepted')
})

test('ambiguous delivery survives retry and reports the original reservation for recovery', async t => {
  const journal = openJournal(':memory:')
  t.after(() => journal.close())
  let sent = 0
  const request = input(journal, async () => { sent++; throw Error('disconnect') })
  for (const invalid of [{ confirmed: false }, { version: 6 }, { poolId: 'a' }, { validUntil: 120 }]) {
    assert.equal((await dispatch.dispatchOnce({ ...request, binding: { ...binding, ...invalid } })).status, 'hold')
  }
  assert.equal(sent, 0)
  assert.equal((await dispatch.dispatchOnce(request)).status, 'reconcile')
  assert.equal((await dispatch.dispatchOnce(request)).status, 'duplicate')
  assert.equal(sent, 1)
  const pending = journal.read(binding.operationId)
  assert.equal(pending.phase, 'pending')
  assert.equal(pending.reservationId, 'hold-a')
  assert.equal(pending.poolId, 'b')
  assert.equal(pending.version, 7)
})
