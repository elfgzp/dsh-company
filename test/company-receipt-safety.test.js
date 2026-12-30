import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCompany } from '../packages/company/index.js'

const company = { id: 'workshop', projects: ['origami'], version: 1 }
const event = (version, patch = {}) => ({
  source: 'patterns', eventId: 'fold-' + version, version,
  card: { id: 'crane', project: 'origami', status: 'todo', sessionId: 'paper',
    active: false, busy: false, writerStopped: true, authorized: true, needsOwner: false, retryAt: null,
    requirements: { capabilities: [], memoryMiB: 4, diskMiB: 8, maxCpuPercent: 60 },
    routes: [{ deviceId: 'bench', pools: [{ id: 'stock', allowed: true, validUntil: 800,
      cost: 1, remaining: 4, reserved: 0 }] }], ...patch }
})
const turn = { turn: 6, startSeq: 11 }
const proof = { ...turn, type: 'tool.result', toolSeq: 17, evidenceRef: 'opaque-proof-marker', activeUntil: 120 }
const lost = { ...turn, type: 'unobserved' }
const stopped = { type: 'stopped', writerStopped: true, reconciled: true }

async function start(t, { acknowledge = true, persistent = false } = {}) {
  const dir = persistent && mkdtempSync(join(tmpdir(), 'fold-'))
  const file = dir ? join(dir, 'steps.db') : ':memory:'
  let at = 40, app
  const sent = [], alarms = new Map(), views = []
  const open = () => openCompany(file, company, {
    now: () => at,
    schedule(fn, delay) {
      alarms.set(fn, at + delay)
      return () => alarms.delete(fn)
    },
    devices: () => [{ id: 'bench', authorized: true, online: true, validUntil: 800, capabilities: [],
      availableMemoryMiB: 64, freeDiskMiB: 64, cpuPercent: 5, capacity: 1, active: 0 }],
    authority({ card, candidate }) {
      const n = sent.length + 1
      return { confirmed: true, cardId: card.id, version: card.version, sessionId: card.sessionId,
        deviceId: candidate.deviceId, poolId: candidate.poolId, domain: 'folds', validUntil: 700,
        reservationId: 'sheet-' + n, operationId: 'crease-' + n, epoch: 1, runId: 'cut-' + n }
    },
    acceptIfIdle(command) {
      sent.push(command)
      if (acknowledge) return { ...command, sequence: 1, type: 'accepted' }
    },
    onChange(view) { views.push(view) }
  })
  app = open()
  t.after(async () => {
    await app.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  app.receive(event(1))
  await app.settled()
  assert.equal(sent.length, 1)
  return {
    get app() { return app }, sent, views,
    fact: (sequence, patch) => app.receipt({ ...sent[0], sequence, ...patch }).status,
    attempt: () => app.readAttempt(sent[0].operationId),
    async restart(time = at) {
      await app.close()
      at = time
      app = open()
      await app.settled()
    },
    async advance(time) {
      at = time
      for (const [fn, deadline] of [...alarms]) {
        if (deadline <= at && alarms.delete(fn)) fn()
      }
      await app.settled()
    }
  }
}

function stage(app, status, active) {
  const [card] = app.snapshot()
  assert.deepEqual([card.status, card.active, card.sessionId, card.version], [status, active, 'paper', 1])
  const rows = app.registry().subscriptions.map(s => [s.cardId, s.status, s.version])
  assert.deepEqual(rows, [['crane', status, 1]])
}

test('a tool result cannot establish its own missing acceptance', async t => {
  const { app, fact, attempt } = await start(t, { acknowledge: false })
  assert.equal(attempt().phase, 'pending')
  assert.ok(['ignored', 'invalid'].includes(fact(1, proof)))
  assert.equal(app.snapshot()[0].active, false)
  assert.equal(fact(1, { type: 'accepted' }), 'applied')
  assert.equal(fact(2, proof), 'applied')
  await app.settled()
  stage(app, 'in_progress', true)
})

test('only fresh matching tool evidence advances the card and its stage, without disclosing the proof', async t => {
  const { app, sent, views, fact, attempt } = await start(t)
  assert.equal(attempt().phase, 'accepted')
  assert.equal(app.snapshot()[0].active, false)
  for (const patch of [{ sessionId: 'other' }, { version: 2 }, { runId: 'other' }, { epoch: 2 },
    { cardId: 'other' }, { evidenceRef: ' ' }, { sequence: 3 }]) {
    assert.notEqual(fact(2, { ...proof, ...patch }), 'applied')
    assert.equal(app.snapshot()[0].active, false)
  }
  assert.equal(fact(2, proof), 'applied')
  await app.settled()
  stage(app, 'in_progress', true)
  const projection = [app.snapshot(), app.registry()]
  assert.equal(fact(2, proof), 'duplicate')
  assert.equal(fact(2, { ...proof, activeUntil: 700 }), 'conflict')
  assert.equal(app.receive(event(1)), 'duplicate')
  assert.deepEqual([app.snapshot(), app.registry()], projection)
  assert.doesNotMatch(JSON.stringify([projection, views]), /evidenceRef|opaque-proof-marker/)
  assert.equal(sent.length, 1)
})

test('observation loss blocks immediately and keeps the writer until reconciliation', async t => {
  const { app, sent, fact, attempt } = await start(t)
  assert.equal(fact(2, proof), 'applied')
  assert.equal(fact(3, lost), 'applied')
  await app.settled()
  stage(app, 'blocked', false)
  assert.notEqual(attempt().phase, 'released')
  assert.equal(fact(3, lost), 'duplicate')
  assert.equal(fact(2, proof), 'duplicate')
  stage(app, 'blocked', false)
  // A second original cannot use this session, even with a fresh grant.
  app.receive({ ...event(1, { id: 'swan' }), eventId: 'swan-1' })
  await app.settled()
  assert.equal(sent.length, 1)
  assert.equal(fact(4, stopped), 'applied')
  await app.settled()
  assert.equal(attempt().phase, 'released')
  assert.equal(sent.length, 1, 'release alone must not dispatch another original')
  app.refresh()
  await app.settled()
  assert.deepEqual(sent.map(command => command.cardId), ['crane', 'swan'])
})

test('only a reconciled stop releases an active writer and it cannot revive via late evidence', async t => {
  const { app, fact, sent, attempt } = await start(t)
  assert.equal(fact(2, proof), 'applied')
  for (const patch of [{ reconciled: false }, { writerStopped: false }]) {
    assert.equal(fact(3, { ...stopped, ...patch }), 'ignored')
    assert.notEqual(attempt().phase, 'released')
  }
  assert.equal(fact(3, stopped), 'applied')
  await app.settled()
  stage(app, 'blocked', false)
  assert.equal(attempt().phase, 'released')
  assert.equal(fact(3, stopped), 'duplicate')
  assert.notEqual(fact(4, { ...proof, toolSeq: 23 }), 'applied')
  await app.settled()
  stage(app, 'blocked', false)
  assert.equal(sent.length, 1)
})

test('renewal moves the expiry alarm and expiry blocks without authorizing a retry', async t => {
  const { app, advance, fact, sent, attempt, views } = await start(t)
  assert.equal(fact(2, proof), 'applied')
  await advance(90)
  assert.equal(fact(3, { ...proof, toolSeq: 23, activeUntil: 200 }), 'applied')
  await advance(120)
  stage(app, 'in_progress', true)
  await advance(200)
  assert.equal(views.at(-1).subscriptions[0].status, 'blocked', 'a timer must publish without a board read')
  stage(app, 'blocked', false)
  assert.notEqual(attempt().phase, 'released')
  app.refresh()
  await app.settled()
  assert.equal(sent.length, 1)
})

test('a proof that expires at the instant of receipt cannot project a running stage', async t => {
  const { app, fact, views, sent, attempt } = await start(t)
  const prior = [app.snapshot(), app.registry(), attempt()]
  assert.notEqual(fact(2, { ...proof, activeUntil: 40 }), 'applied')
  await app.settled()
  stage(app, 'todo', false)
  assert.equal(attempt().phase, 'accepted')
  assert.equal(attempt().sequence, 1)
  assert.deepEqual([app.snapshot(), app.registry(), attempt()], prior)
  assert.equal(views.some(view => view.subscriptions.some(s => s.status === 'in_progress')), false)
  assert.equal(fact(2, proof), 'applied')
  assert.equal(sent.length, 1)
})

test('legacy evidence may omit all cursor fields but cannot supply a partial cursor', async t => {
  const { app, fact, attempt } = await start(t)
  const legacy = { type: 'tool.result', evidenceRef: 'older-reader', activeUntil: 110 }
  for (const partial of [{ turn: 6 }, { startSeq: 11 }, { toolSeq: 17 }, turn]) {
    assert.notEqual(fact(2, { ...legacy, ...partial }), 'applied')
    assert.equal(attempt().sequence, 1)
  }
  assert.equal(fact(2, legacy), 'applied')
  await app.settled()
  stage(app, 'in_progress', true)
})

test('reopening a file preserves live evidence but never revives an elapsed receipt', async t => {
  const run = await start(t, { persistent: true })
  assert.equal(run.fact(2, proof), 'applied')
  await run.restart(80)
  stage(run.app, 'in_progress', true)
  assert.equal(run.fact(2, proof), 'duplicate')
  await run.restart(121)
  stage(run.app, 'blocked', false)
  assert.equal(run.fact(2, proof), 'duplicate')
  assert.notEqual(run.attempt().phase, 'released')
  assert.equal(run.sent.length, 1)
})

for (const [condition, patch] of Object.entries({
  pause: { paused: true }, replacement: { sessionId: 'foil' }, revision: { priority: 2 },
  completion: { status: 'done' }, cancellation: { status: 'canceled' }
})) {
  test('late receipts cannot rewrite a newer original after ' + condition, async t => {
    const { app, fact, advance, sent } = await start(t)
    assert.equal(fact(2, proof), 'applied')
    assert.equal(app.receive(event(2, patch)), 'accepted')
    await app.settled()
    const current = () => [app.snapshot(), app.registry()]
    const before = current()
    assert.equal(before[0][0].version, 2)
    assert.equal(before[0][0].active, false)
    fact(3, { ...proof, toolSeq: 23, activeUntil: 170 })
    await app.settled()
    assert.deepEqual(current(), before)
    await advance(170)
    assert.deepEqual(current(), before)
    fact(4, stopped)
    await app.settled()
    assert.deepEqual(current(), before)
    assert.equal(sent.length, 1)
  })
}

test('a stop carrying another or an incomplete turn cannot release this writer', async t => {
  const { fact, attempt } = await start(t)
  assert.equal(fact(2, proof), 'applied')
  for (const patch of [{ ...turn, turn: 8 }, { ...turn, startSeq: 9 }, { turn: 6 },
    { startSeq: 11 }, { turn: null, startSeq: null }, { toolSeq: 17 }]) {
    assert.equal(fact(3, { ...stopped, ...patch }), 'ignored')
    assert.equal(attempt().phase, 'active')
  }
  assert.equal(fact(3, lost), 'applied')
  assert.equal(fact(4, { ...stopped, ...turn, turn: 8 }), 'ignored')
  assert.equal(fact(4, { ...stopped, ...turn }), 'applied')
})

test('legacy evidence cannot renew, replay after disconnect or revive after expiry', async t => {
  const run = await start(t)
  const legacy = { type: 'tool.result', evidenceRef: 'older-reader', activeUntil: 110 }
  assert.equal(run.fact(2, legacy), 'applied')
  assert.equal(run.fact(3, { ...legacy, activeUntil: 120 }), 'ignored')
  assert.equal(run.fact(3, { type: 'unobserved' }), 'applied')
  assert.equal(run.fact(4, legacy), 'ignored')
  assert.equal(run.attempt().phase, 'accepted')
  assert.equal(run.fact(4, proof), 'applied')

  const expired = await start(t)
  assert.equal(expired.fact(2, legacy), 'applied')
  await expired.advance(110)
  assert.equal(expired.fact(3, { ...legacy, activeUntil: 120 }), 'ignored')
  assert.equal(expired.attempt().phase, 'accepted')
})

test('a signed observer can withdraw legacy activity without unlocking the writer', async t => {
  const { fact, attempt } = await start(t)
  assert.equal(fact(2, { type: 'tool.result', evidenceRef: 'older-reader', activeUntil: 110 }), 'applied')
  assert.equal(fact(3, lost), 'applied')
  assert.equal(attempt().phase, 'accepted')
  assert.equal(fact(4, proof), 'applied')
})
