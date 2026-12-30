import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as runtime from '../packages/runtime/index.js'

const grant = { operationId: 'work', runId: 'first', sessionId: 'thread', deviceId: 'one', epoch: 1 }
const receipt = { ...grant, type: 'accepted', sequence: 1 }

test('the original grant and callback survive reconnection, restart and replay', t => {
  const dir = mkdtempSync(join(tmpdir(), 'company-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'journal.db')
  const a = runtime.openJournal(path)
  const b = runtime.openJournal(path)
  assert.equal(a.grant(grant).status, 'bound')
  assert.equal(b.grant(grant).status, 'duplicate')
  assert.equal(b.receive(receipt).status, 'applied')
  assert.equal(a.receive(receipt).status, 'duplicate')
  a.close()
  b.close()

  const restored = runtime.openJournal(path)
  assert.equal(restored.read('work').phase, 'accepted')
  assert.equal(restored.receive(receipt).status, 'duplicate')
  assert.equal(restored.receive({ ...receipt, type: 'stopped' }).status, 'conflict')
  assert.equal(restored.receive({ ...receipt, sequence: 3 }).status, 'gap')
  assert.equal(restored.receive({ ...receipt, deviceId: 'rogue', sequence: 2 }).status, 'mismatch')
  assert.throws(() => restored.grant({ ...grant, epoch: 2, runId: 'second' }))
  assert.equal(restored.read('work').sequence, 1)
  restored.close()
})

test('an unresolved writer holds the domain across cards and cannot be evicted by age', () => {
  const db = runtime.openJournal(':memory:')
  try {
    const other = { ...grant, operationId: 'other', deviceId: 'two', runId: 'next', sessionId: 'another' }
    assert.equal(db.grant({ ...grant, domain: 'document' }).status, 'bound')
    assert.equal(db.grant({ ...other, domain: 'document' }).status, 'occupied')
    assert.equal(db.grant({ ...other, domain: 'unrelated', sessionId: grant.sessionId }).status, 'occupied')
    const stop = { ...grant, domain: 'document', sequence: 1, type: 'stopped', writerStopped: true, reconciled: true }
    assert.equal(db.receive(stop).status, 'applied')
    assert.equal(db.grant({ ...other, domain: 'document' }).status, 'bound')
    assert.equal(db.receive(stop).status, 'duplicate')
    assert.equal(db.read('other').phase, 'pending')
  } finally { db.close() }
})

test('every bound identity must match before releasing another writer or reservation', t => {
  const db = runtime.openJournal(':memory:')
  t.after(() => db.close())
  const full = { ...grant, cardId: 'entry', version: 1, domain: 'site', poolId: 'p', reservationId: 'first' }
  const stop = { ...full, sequence: 1, type: 'stopped', writerStopped: true, reconciled: true }
  assert.equal(db.grant(full).status, 'bound')
  for (const key of ['domain','cardId','version','poolId','reservationId']) {
    for (const value of [undefined,'other'])
      assert.equal(db.receive({ ...stop, [key]: value }).status, 'mismatch')
  }
  assert.equal(db.read(full.operationId).phase, 'pending')
  const moved = { ...full, domain:'other', sessionId:'another', operationId:'new', runId:'later' }
  assert.equal(db.grant({ ...moved, reservationId:'other' }).status, 'occupied')
  assert.equal(db.grant({ ...moved, cardId:'other' }).status, 'occupied')
  assert.equal(db.receive(stop).status, 'applied')
  assert.equal(db.grant({ ...moved, cardId:'other' }).status, 'occupied')
})
