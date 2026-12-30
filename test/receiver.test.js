import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openReceiver } from '../packages/receiver/index.js'

function command(n = 1) {
  return {
    operationId: 'operation-' + n, epoch: 1, deviceId: 'desk', runId: 'run-' + n,
    cardId: 'card-' + n, version: 1, domain: 'domain-' + n, sessionId: 'room-' + n,
    poolId: 'quote', reservationId: 'reservation-' + n, validUntil: 1200,
    selection: { quoteId: 'quote', provider: 'garden', modelId: 'fern', poolId: 'plan',
      deviceId: 'desk', windows: [{ windowId: 'week', unit: 'points', cost: 0 }] }
  }
}

function receiver(t, path = ':memory:', now = () => 1000) {
  const ledger = openReceiver(path, { now })
  t.after(() => ledger.close())
  return ledger
}

test('preflight does not reserve and another connection cannot claim the same work twice', t => {
  const dir = mkdtempSync(join(tmpdir(), 'receiver-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'book.db')
  const a = openReceiver(path, { now: () => 1000 })
  const b = receiver(t, path)
  const job = command()
  assert.equal(a.canClaim(job), true)
  assert.equal(b.canClaim(job), true)
  assert.equal(a.claim(job, 'msg-1'), true)
  assert.equal(b.claim(job, 'msg-2'), false)
  assert.equal(b.canClaim(job), false)
  a.close()
  b.close()
  const reopened = receiver(t, path)
  assert.equal(reopened.claim(job, 'msg-1'), false)
  assert.equal(reopened.claim(command(2), 'msg-2'), true)
  for (const text of ['operation-1', 'room-1', 'garden', 'msg-1', 'reservation-1'])
    assert.equal(readFileSync(path).includes(text), false)
})

const proof = { writerStopped: true, reconciled: true }

test('expiry cannot unlock a domain, card or session without exact reconciliation', t => {
  let time = 1000
  const ledger = receiver(t, ':memory:', () => time)
  const job = command()
  assert.equal(ledger.claim(job, 'msg'), true)
  time = 1201
  const next = { ...command(2), validUntil: 1300, version: 2 }
  for (const key of ['cardId', 'domain', 'sessionId']) {
    const clash = { ...next, [key]: job[key] }
    assert.equal(ledger.canClaim(clash), false, key)
    assert.equal(ledger.claim(clash, 'next'), false, key)
  }
  for (const incomplete of [undefined, {}, { writerStopped: true }, { reconciled: true },
    { ...proof, reconciled: 1 }, { ...proof, writerStopped: 'yes' }]) {
    assert.equal(ledger.release(job, 'msg', incomplete), false)
  }
  const changed = structuredClone(job)
  changed.selection.windows[0].cost = 1
  assert.equal(ledger.release(changed, 'msg', proof), false)
  assert.equal(ledger.release(job, 'other', proof), false)
  assert.equal(ledger.release({ ...job, validUntil: 1300 }, 'msg', proof), false)
  assert.equal(ledger.release({ selection: job.selection, ...job }, 'msg', proof), true)
  assert.equal(ledger.release(job, 'msg', proof), false)
  assert.equal(ledger.claim({ ...next, cardId: job.cardId, domain: job.domain,
    sessionId: job.sessionId }, 'next'), true)
})

test('retired claims fence all previous identities and generations', t => {
  const ledger = receiver(t)
  const old = { ...command(), epoch: 3, version: 4 }
  assert.equal(ledger.claim(old, 'msg'), true)
  assert.equal(ledger.release(old, 'msg', proof), true)
  const fresh = command(2)
  for (const clash of [
    { ...fresh, cardId: old.cardId, version: old.version },
    { ...fresh, cardId: old.cardId, version: 3 },
    { ...fresh, runId: old.runId },
    { ...fresh, reservationId: old.reservationId },
    { ...fresh, operationId: old.operationId, epoch: 4 },
    { ...fresh, operationId: old.operationId, cardId: old.cardId, domain: old.domain, version: 5, epoch: 3 },
    { ...fresh, operationId: old.operationId, cardId: old.cardId, domain: old.domain, version: 5, epoch: 1 }
  ]) {
    assert.equal(ledger.canClaim(clash), false)
    assert.equal(ledger.claim(clash, 'new'), false)
  }
  assert.equal(ledger.claim(fresh, 'msg'), false)
  const renewed = { ...old, runId: fresh.runId, reservationId: fresh.reservationId, version: 5, epoch: 4 }
  assert.equal(ledger.canClaim(renewed), true)
  assert.equal(ledger.claim(renewed, 'new'), true)
})

test('invalid or stale commands and ambiguous routes cannot consume a claim', t => {
  const ledger = receiver(t)
  const job = command()
  const { selection } = job
  const [window] = selection.windows
  for (const bad of [null, undefined, {}, { ...job, prompt: 'text' }, { ...job, validUntil: 1000 },
    { ...job, epoch: 0 }, { ...job, version: 1.5 }, { ...job, runId: 'run ' },
    { ...job, sessionId: '\u0000' }, { ...job, validUntil: Infinity },
    ...[null, { ...selection, quoteId: 'plan' }, { ...selection, deviceId: 'other' },
      { ...selection, provider: '' }, { ...selection, poolId: '   ' },
      { ...selection, windows: [] }, { ...selection, windows: [window, window] },
      { ...selection, windows: [{ ...window, cost: -1 }] },
      { ...selection, windows: [{ ...window, cost: NaN }] },
      { ...selection, windows: [{ ...window, unit: '' }] },
      { ...selection, windows: [{ ...window, metadata: 'text' }] }
    ].map(selection => ({ ...job, selection }))]) {
    assert.equal(ledger.canClaim(bad), false)
    assert.equal(ledger.claim(bad, 'msg'), false)
    assert.equal(ledger.release(bad, 'msg', proof), false)
  }
  for (const id of [undefined, '', ' x', 1]) assert.equal(ledger.claim(job, id), false)
  assert.equal(ledger.claim(job, 'msg'), true)
  const reordered = { ...job, selection: { windows: [{ cost: 0, unit: 'points', windowId: 'week' }], ...selection } }
  reordered.selection.windows = [{ cost: 0, unit: 'points', windowId: 'week' }]
  assert.equal(ledger.release(reordered, 'msg', proof), true)
  const unknownTime = receiver(t, ':memory:', () => NaN)
  assert.equal(unknownTime.canClaim(job), false)
  assert.equal(unknownTime.claim(job, 'msg'), false)
})

test('before obtaining a reservation, check durable conflicts without minting a claim', t => {
  const dir = mkdtempSync(join(tmpdir(), 'receiver-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'book.db')
  const first = receiver(t, file)
  const job = command()
  const { reservationId, ...request } = command(2)
  assert.equal(first.canReserve(request), true)
  assert.equal(first.canReserve(command(2)), false)
  assert.equal(first.canReserve({ ...request, selection: {} }), false)
  assert.equal(first.canReserve({ ...request, validUntil: 1000 }), false)
  assert.equal(first.canClaim(request), false)
  assert.equal(first.claim(request, 'incomplete'), false)
  assert.equal(first.claim(job, 'original'), true)
  first.close()
  assert.equal(first.canReserve(request), false)
  const restored = receiver(t, file)
  const waiting = { ...request, domain: job.domain }
  for (const key of ['cardId','operationId','runId','domain','sessionId'])
    assert.equal(restored.canReserve({ ...request, [key]: job[key] }), false, key)
  assert.equal(restored.canReserve(request), true)
  assert.equal(restored.canClaim({ ...request, reservationId: job.reservationId }), false)
  assert.equal(restored.release(job, 'original', proof), true)
  assert.equal(restored.canReserve({ ...request, runId: job.runId }), false)
  assert.equal(restored.canReserve(waiting), true)
  assert.equal(restored.claim({ ...waiting, reservationId }, 'next'), true)
})

test('an independent reader can only attest the exact outstanding claim', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { receiverClaimed } = await import('../packages/receiver/index.js')
  const dir = mkdtempSync(join(tmpdir(), 'claim-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'book.db')
  const a = receiver(t, path)
  const db = new DatabaseSync(path, { readOnly: true })
  t.after(() => { if (db.isOpen) db.close() })
  const job = command()
  assert.equal(receiverClaimed(db, job, 'm'), false)
  assert(a.claim(job, 'm'))
  assert.equal(receiverClaimed(db, job, 'm'), true)
  assert.equal(receiverClaimed(db, job, 'other'), false)
  assert.equal(receiverClaimed(db, job, ''), false)
  for (const key of Object.keys(job))
    assert.equal(receiverClaimed(db, { ...job, [key]: null }, 'm'), false)
  const changed = structuredClone(job)
  changed.selection.windows[0].cost++
  assert.equal(receiverClaimed(db, changed, 'm'), false)
  assert.equal(receiverClaimed(db, { ...job, version: 2 }, 'm'), false)
  assert.equal(receiverClaimed(db, { ...job, validUntil: 1400 }, 'm'), false)
  assert.equal(db.prepare('SELECT count(*) AS n FROM receiver').get().n, 1)
  assert(a.release(job, 'm', proof))
  assert.equal(receiverClaimed(db, job, 'm'), false)
  db.close()
  assert.equal(receiverClaimed(db, job, 'm'), false)
})

test('the observer rejects a ledger row that contradicts its fingerprint', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { receiverClaimed } = await import('../packages/receiver/index.js')
  const dir = mkdtempSync(join(tmpdir(), 'claim-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'book.db')
  const job = command()
  assert(receiver(t, path).claim(job, 'm'))
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  db.exec("UPDATE receiver SET room = 'invalid'")
  assert.equal(receiverClaimed(db, job, 'm'), false)
})
