import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openCompany } from '../packages/company/index.js'

const definition = { id: 'atelier', version: 1, projects: ['mosaics'] }
const event = (version, patch = {}) => ({
  eventId: 'revision-' + version, source: 'sketchbook', version,
  card: { id: 'tiles', project: 'mosaics', status: 'todo', sessionId: 'drawing',
    authorized: true, active: false, busy: false, writerStopped: true, needsOwner: false, retryAt: null,
    requirements: { capabilities: [], memoryMiB: 32, diskMiB: 16, maxCpuPercent: 70 },
    routes: [{ deviceId: 'tablet', pools: [{ id: 'colors', allowed: true, validUntil: 900,
      cost: 2, remaining: 20, reserved: 0 }] }], ...patch }
})

test('an explicit empty check list observes deadlines but still allows an explicit refresh', async t => {
  let now = 20, wake
  const actions = [], observations = []
  const app = openCompany(':memory:', definition, {
    checks: [], now: () => now,
    schedule(fn) { wake = fn; return () => { wake = null } },
    devices: () => [{ id: 'tablet', online: true, authorized: true, validUntil: 900, capabilities: [],
      availableMemoryMiB: 128, freeDiskMiB: 128, cpuPercent: 5, capacity: 1, active: 0 }],
    onChange({ cause, candidate }) { if (candidate) observations.push(cause) },
    authority({ card, candidate }) {
      actions.push('grant')
      return { confirmed: true, cardId: card.id, version: card.version, sessionId: card.sessionId,
        deviceId: candidate.deviceId, poolId: candidate.poolId, domain: 'pattern', epoch: 1,
        reservationId: 'palette', operationId: 'shade', runId: 'draft', validUntil: 850 }
    },
    acceptIfIdle(command) {
      actions.push('send')
      return { ...command, type: 'accepted', sequence: 1 }
    }
  })
  t.after(() => app.close())
  app.receive(event(1, { retryAt: 80 }))
  now = 80
  wake()
  await app.settled()
  assert.deepEqual(observations, ['deadline'])
  assert.deepEqual(actions, [])
  assert.equal(app.readAttempt('shade'), null)
  app.refresh()
  await app.settled()
  assert.deepEqual(actions, ['grant', 'send'])
})

test('a pause survives partial revisions, replay and restart until an explicit resume', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mosaic-'))
  const path = join(dir, 'inbox.db')
  let app = openCompany(path, definition)
  t.after(async () => {
    await app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  app.receive(event(1))
  app.receive(event(2, { paused: true }))
  const revision = event(3, { priority: 4 })
  assert.equal(app.receive(revision), 'accepted')
  assert.deepEqual(app.registry().subscriptions, [])
  assert.equal(app.snapshot()[0].paused, true)
  assert.equal(app.snapshot()[0].priority, 4)
  await app.close()
  app = openCompany(path, definition)
  assert.equal(app.receive({ ...revision, eventId: 'retry' }), 'duplicate')
  assert.throws(() => app.receive(event(3, { priority: 4, paused: false })), /conflict/)
  const defaults = event(4)
  defaults.card = Object.assign(Object.create({ paused: false }), defaults.card)
  app.receive(defaults)
  assert.deepEqual(app.registry().subscriptions, [])
  app.receive(event(6, { status: 'blocked' }))
  assert.throws(() => app.receive(event(4, { paused: false })), /conflict/)
  assert.equal(app.receive(event(5, { paused: false })), 'stale')
  app.refresh()
  assert.equal(app.snapshot()[0].action, 'hold')
  assert.deepEqual(app.registry().subscriptions, [])
  app.receive(event(7, { paused: false }))
  assert.deepEqual(app.registry().subscriptions.map(row => row.epoch), [2])
  assert.equal(app.receive(revision), 'duplicate')
  assert.equal(app.snapshot()[0].paused, false)
})
