import test from 'node:test'
import assert from 'node:assert/strict'
import * as control from '../packages/control/index.js'

const grant = {
  operationId: 'write-a', deviceId: 'node-a', sessionId: 'room-a',
  runId: 'run-a', epoch: 1
}

test('one operation cannot acquire another writer while its previous run is unresolved', () => {
  const state = control.bindAttempt(null, grant)
  assert.equal(state.phase, 'pending')
  assert.throws(() => control.bindAttempt(state, { ...grant, epoch: 2, deviceId: 'node-b' }))
  assert.throws(() => control.bindAttempt(null, { ...grant, sessionId: '' }))
})

test('only matching in-order tool evidence counts, until it expires', () => {
  const first = control.bindAttempt(null, grant)
  const ack = { ...grant, sequence: 1, type: 'accepted' }
  const waiting = control.reduceReceipt(first, ack)
  assert.equal(control.isRunning(waiting, 100), false)
  assert.equal(control.reduceReceipt(waiting, ack), waiting)
  const proof = { ...grant, type: 'tool.result', sequence: 2, evidenceRef: 'output', activeUntil: 150 }
  for (const change of [{runId:'stale'}, {sessionId:'other'}, {deviceId:'other'},
    {operationId:'other'}, {epoch:0}, {sequence:4}, {evidenceRef:''}]) {
    assert.equal(control.reduceReceipt(waiting, { ...proof, ...change }), waiting)
  }
  const active = control.reduceReceipt(waiting, proof)
  assert.equal(control.isRunning(active, 120), true)
  assert.equal(control.isRunning(active, 150), false)
  assert.equal(control.reduceReceipt(active, proof), active)
})

test('a confirmed stop and reconciliation are both required for handoff', () => {
  const state = control.bindAttempt(null, grant)
  const stop = { ...grant, type: 'stopped', sequence: 1, writerStopped: true }
  assert.equal(control.reduceReceipt(state, stop), state)
  const closed = control.reduceReceipt(state, { ...stop, reconciled: true })
  assert.equal(closed.phase, 'released')
  const other = { ...grant, epoch: 2, runId: 'run-b', deviceId: 'node-b', sessionId: 'room-b' }
  assert.throws(() => control.bindAttempt(closed, { ...other, epoch: 1 }))
  const current = control.bindAttempt(closed, other)
  assert.equal(control.reduceReceipt(current, { ...stop, reconciled: true }), current)
})
