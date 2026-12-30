import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openInbox } from '../packages/events/index.js'

const task = { id: 'a', status: 'todo', priority: 3, authorized: true, active: false,
  busy: false, needsOwner: false, retryAt: null }
const event = (version, patch, eventId = 'update-' + version) =>
  ({ source: 'demo', eventId, version, card: { ...task, ...patch } })

function file(t) {
  const dir = mkdtempSync(join(tmpdir(), 'test-inbox-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'inbox.sqlite')
}

test('stores one current card and a read-only assessment across restarts', t => {
  const path = file(t)
  const first = openInbox(path)
  assert.equal(first.ingest(event(1), 100), 'accepted')
  first.close()
  const db = openInbox(path)
  t.after(() => db.close())
  const [card] = db.snapshot()
  assert.equal(card.version, 1)
  assert.equal(card.action, 'eligible')
  assert.deepEqual(card.events, [{ type: 'todo', at: 100, decision: card.reason }])
  card.events.length = 0
  assert.equal(db.snapshot()[0].events.length, 1)
})

test('serializes two connections and rejects conflicting identities atomically', t => {
  const path = file(t)
  const a = openInbox(path)
  const b = openInbox(path)
  t.after(() => { a.close(); b.close() })
  const first = event(1)
  assert.equal(a.ingest(first, 1), 'accepted')
  assert.equal(b.ingest(first, 2), 'duplicate')
  assert.equal(b.ingest(event(1, {}, 'alias'), 3), 'duplicate')
  assert.throws(() => a.ingest(event(2, {}, 'alias'), 4), /conflict/)
  assert.throws(() => b.ingest(event(1, { status: 'blocked' }, 'fresh'), 5), /conflict/)
  assert.throws(() => b.ingest({ ...event(2), source: 'other' }, 6), /source/)
  assert.equal(a.ingest(event(2, { status: 'blocked' }, 'fresh'), 7), 'accepted')
  assert.equal(b.ingest({ ...event(1, { id: 'b' }), source: 'other' }, 8), 'accepted')
  assert.deepEqual(a.snapshot().map(c => c.events.map(e => e.at)), [[7, 1], [8]])
})

test('remembers ignored event IDs and never revives terminal work', t => {
  const db = openInbox(':memory:')
  t.after(() => db.close())
  for (const status of ['done', 'canceled']) {
    const terminal = event(3, { id: status, status }, status)
    db.ingest(terminal, 1)
    const older = event(2, { id: status }, 'late-' + status)
    assert.equal(db.ingest(older, 2), 'stale')
    assert.equal(db.ingest(older, 3), 'duplicate')
    assert.throws(() => db.ingest(event(4, { id: status }, older.eventId), 4), /conflict/)
    assert.throws(() => db.ingest(event(4, { id: status }), 5), /terminal/)
    assert.equal(db.snapshot().find(c => c.id === status).action, 'retire')
  }
  assert.deepEqual(db.snapshot().map(c => c.events.length), [1, 1])
})

test('reads only due current work and never consumes or advances it', t => {
  const db = openInbox(':memory:')
  t.after(() => db.close())
  db.ingest(event(1, { status: 'blocked', blockedBy: 'device', retryAt: 120 }), 100)
  db.ingest(event(2, { status: 'blocked', blockedBy: 'budget', retryAt: 150 }), 110)
  db.ingest(event(3, { id: 'b', status: 'done', retryAt: 100 }), 120)
  assert.deepEqual(db.due(149), [])
  assert.deepEqual(db.due(150).map(c => [c.id, c.version, c.action]), [['a', 2, 'recheck']])
  assert.match(db.due(151)[0].reason, /预算/)
  assert.equal(db.snapshot()[0].action, 'hold')
  db.ingest(event(4), 152)
  assert.deepEqual(db.due(153), [])
  assert.equal(db.snapshot()[0].action, 'eligible')
})

test('persists only board and planning fields, including nested resource limits', async t => {
  const { plan } = await import('../packages/planner/index.js')
  const path = file(t)
  const db = openInbox(path)
  const note = 'excluded-private-placeholder'
  const requirements = { capabilities: ['text'], memoryMiB: 8, diskMiB: 64, maxCpuPercent: 90, note }
  const pool = { id: 'p', allowed: true, validUntil: 2000, remaining: 20, cost: 1, reserved: 0, note }
  const routes = [{ deviceId: 'local', pools: [pool], note }]
  const update = event(1, { requirements, routes, body: note, events: [note], reason: note, title: 'Draft' })
  db.ingest(update, 1000)
  const cards = db.snapshot()
  assert.equal(cards[0].title, 'Draft')
  assert.equal(JSON.stringify(cards).includes(note), false)
  const devices = [{ id: 'local', authorized: true, online: true, validUntil: 2000, capabilities: ['text'],
    availableMemoryMiB: 32, freeDiskMiB: 128, cpuPercent: 15, active: 0, capacity: 1 }]
  assert.equal(plan(cards, devices, 1000).candidate.poolId, 'p')
  const reversed = Object.fromEntries(Object.entries(update.card).reverse())
  assert.equal(db.ingest({ ...update, card: reversed }, 1001), 'duplicate')
  db.close()
  assert.equal(readFileSync(path).includes(note), false)
})

test('rejects incomplete or malformed callbacks without keeping partial state', t => {
  const db = openInbox(':memory:')
  t.after(() => db.close())
  for (const version of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1])
    assert.throws(() => db.ingest(event(version), 1))
  for (const patch of [{ source: '' }, { eventId: ' ' }, { source: 'bad\nsource' }])
    assert.throws(() => db.ingest({ ...event(1), ...patch }, 1))
  for (const patch of [
    { id: '' }, { status: 'other' }, { needsOwner: 'yes' }, { active: undefined }, { retryAt: -1 },
    { title: { body: 'invalid' } }, { title: 'multi\nline' }, { routes: {} }, { authorized: 1 },
    { requirements: { capabilities: ['bad\nvalue'] } },
  ]) assert.throws(() => db.ingest(event(1, patch), 1))
  assert.throws(() => db.ingest(event(1), NaN))
  assert.throws(() => db.due('1'))
  assert.deepEqual(db.snapshot(), [])
})

test('bounds displayed history without losing replay protection', t => {
  const db = openInbox(':memory:')
  t.after(() => db.close())
  for (let n = 1; n <= 12; n++) db.ingest(event(n, { priority: n }), n)
  const [card] = db.snapshot()
  assert.deepEqual(card.events.map(e => e.at), [12, 11, 10, 9, 8, 7, 6, 5])
  assert.equal(db.ingest(event(1, { priority: 1 }), 13), 'duplicate')
  assert.throws(() => db.ingest(event(1, { priority: 2 }, 'late'), 14), /conflict/)
})

test('preserves explicit session scope across read-only snapshots and rejects conflicting bindings',t=>{
  const db=openInbox(':memory:')
  t.after(()=>db.close())
  const binding={sessionId:'same',deviceId:'peer-a',workspaceId:'desk'}
  db.ingest(event(1,binding),1)
  const [row]=db.snapshot()
  assert.equal(row.deviceId,binding.deviceId)
  assert.equal(row.workspaceId,binding.workspaceId)
  assert.throws(()=>db.ingest(event(1,{...binding,deviceId:'peer-b'}),2),/conflict/)
  db.ingest(event(2,{...binding,workspaceId:undefined}),3)
  assert.equal(db.snapshot()[0].deviceId,undefined)
})
