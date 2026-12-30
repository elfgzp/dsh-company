import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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

test('changing operation ids cannot recycle a card run or epoch, including after restart', t => {
  const dir = mkdtempSync(join(tmpdir(), 'card-replay-'))
  const path = join(dir, 'journal.db')
  let journal = runtime.openJournal(path)
  t.after(() => { journal.close(); rmSync(dir, { recursive:true, force:true }) })
  const first = { ...grant, cardId:'a', version:2, domain:'shared', reservationId:'one' }
  const stop = binding => ({ ...binding, type:'stopped', sequence:1, writerStopped:true, reconciled:true })
  assert.equal(journal.grant(first).status, 'bound')
  assert.equal(journal.receive(stop(first)).status, 'applied')
  journal.close()
  journal = runtime.openJournal(path)
  const next = { ...first, operationId:'change', version:3, runId:'second', epoch:2, reservationId:'two' }
  for (const patch of [{ epoch:1, runId:first.runId }, { epoch:1 }, { runId:first.runId }]) {
    const replay = { ...next, ...patch }
    assert.equal(journal.canBind(replay), false)
    assert.equal(journal.grant(replay).status, 'occupied')
    assert.equal(journal.read(next.operationId), null)
  }
  assert.equal(journal.grant(first).status, 'duplicate')
  // Rejection must not have consumed the next reservation.
  assert.equal(journal.canBind(next), true)
  assert.equal(journal.grant(next).status, 'bound')
  const other = { ...first, cardId:'b', operationId:'separate', sessionId:'other', domain:'other', reservationId:'parallel' }
  assert.equal(journal.canBind(other), true)
  assert.equal(journal.grant(other).status, 'bound')
  assert.equal(journal.receive(stop(next)).status, 'applied')
  const third = { ...next, version:4, runId:'third', epoch:3, reservationId:'three' }
  assert.equal(journal.grant(third).status, 'bound')
  assert.equal(journal.receive(stop(third)).status, 'applied')
  journal.close()
  journal = runtime.openJournal(path)
  // Switching back to a prior operation cannot lower the current epoch.
  const oldRun = { ...third, version:5, operationId:first.operationId, epoch:4, reservationId:'four' }
  assert.equal(journal.canBind(oldRun), false)
  assert.equal(journal.grant(oldRun).status, 'occupied')
  assert.equal(journal.canBind({ ...oldRun, runId:'fourth', epoch:3 }), false)
  assert.equal(journal.grant({ ...oldRun, runId:'fourth' }).status, 'bound')
})

test('a scoped stop must identify the latest tool after restart without consuming a rejected sequence', t => {
  const dir = mkdtempSync(join(tmpdir(), 'tool-stop-'))
  const path = join(dir, 'journal.db')
  let journal = runtime.openJournal(path)
  t.after(() => { journal.close(); rmSync(dir, { recursive:true, force:true }) })
  const binding = { ...grant, cardId:'a', version:3, domain:'one' }
  assert.equal(journal.grant(binding).status, 'bound')
  assert.equal(journal.receive({ ...binding, type:'accepted', sequence:1 }).status, 'applied')
  const turn = { ...binding, turn:4, startSeq:10 }
  for (const [sequence, toolSeq] of [[2,11],[3,15]]) {
    assert.equal(journal.receive({ ...turn, sequence, toolSeq, type:'tool.result',
      activeUntil:800, evidenceRef:'proof' }).status, 'applied')
  }
  journal.close()
  journal = runtime.openJournal(path)
  const stop = { ...turn, sequence:4, type:'stopped', writerStopped:true, reconciled:true }
  for (const toolSeq of [11, 16, null, '15']) {
    assert.equal(journal.receive({ ...stop, toolSeq }).status, 'ignored')
    assert.equal(journal.read(binding.operationId).sequence, 3)
    assert.equal(journal.isOccupied(binding.cardId, binding.sessionId), true)
  }
  assert.equal(journal.receive({ ...stop, toolSeq:15 }).status, 'applied')
  assert.equal(journal.isOccupied(binding.cardId, binding.sessionId), false)
})

test('a legacy journal scopes execution identity to the same card and writer domain', t => {
  const dir = mkdtempSync(join(tmpdir(), 'old-run-'))
  const path = join(dir, 'journal.db')
  t.after(() => rmSync(dir, { recursive:true, force:true }))
  const legacy = new DatabaseSync(path)
  const released = { ...grant, cardId:'a', domain:'desk', version:1, epoch:4, phase:'released', sequence:1, activeUntil:0 }
  legacy.exec('CREATE TABLE attempts (id TEXT PRIMARY KEY, state TEXT NOT NULL)')
  legacy.prepare('INSERT INTO attempts VALUES (?,?)').run(grant.operationId,JSON.stringify(released))
  legacy.close()
  const journal = runtime.openJournal(path)
  try {
    const next = { ...grant, cardId:'a', domain:'desk', version:2, operationId:'new', epoch:5 }
    assert.equal(journal.canBind(next), false)
    assert.equal(journal.grant({ ...next, runId:'another', epoch:3 }).status, 'occupied')
    assert.equal(journal.canBind({ ...next, domain:'independent', epoch:1 }), true)
    assert.equal(journal.canBind({ ...next, cardId:'b', epoch:1 }), true)
    assert.equal(journal.grant({ ...next, runId:'another' }).status, 'bound')
    assert.deepEqual(journal.read(grant.operationId), released)
  } finally { journal.close() }
})
