import test from 'node:test'
import assert from 'node:assert/strict'
import * as planner from '../packages/planner/index.js'

const device = { id: 'a', online: true, authorized: true, validUntil: 200,
  capabilities: ['text'], availableMemoryMiB: 256, freeDiskMiB: 400,
  cpuPercent: 40, active: 0, capacity: 1 }
const requirements = { capabilities: ['text'], memoryMiB: 32, diskMiB: 128, maxCpuPercent: 80 }
const pool = { id: 'p', allowed: true, remaining: 10, cost: 2, reserved: 0, validUntil: 240 }
const task = { id: 'draft', status: 'todo', authorized: true, busy: false, active: false, retryAt: null, needsOwner: false,
  priority: 2, requirements, routes: [{ deviceId: 'a', pools: [pool] }] }

test('rank across projects, defer an unavailable route and keep evaluating', () => {
  const cards = [
    { ...task, priority: 1, id: 'later' }, task,
    { ...task, priority: 3, id: 'first', routes: [{ deviceId: 'a', pools: [{ ...pool, retryAt: 140 }] }] }
  ]
  const result = planner.plan(cards, [device], 100)
  assert.equal(result.candidate.id, 'draft')
  assert.equal(result.candidate.deviceId, 'a')
  assert.equal(result.candidate.poolId, 'p')
  assert.equal(result.decisions.find(d => d.id === 'first').retryAt, 140)
  assert.equal(planner.plan(cards, [device], 141).candidate.id, 'first')
  assert.equal(planner.plan(cards, [device], 201).candidate, null)
})

test('an alternate device cannot bypass a shared pool limit, but an independent route can work', () => {
  const other = { ...device, id: 'b' }
  const card = { ...task, routes: [
    { deviceId: 'a', pools: [{ ...pool, retryAt: 140 }] },
    { deviceId: 'b', pools: [pool] }
  ] }
  assert.equal(planner.plan([card], [device, other], 100).candidate, null)
  card.routes[1].pools.push({ ...pool, id: 'different' })
  const pick = planner.plan([card], [device, other], 100).candidate
  assert.equal(pick.deviceId, 'b')
  assert.equal(pick.poolId, 'different')
  assert.equal(planner.plan([{ ...card, busy: undefined }], [device, other], 100).candidate, null)
  assert.equal(planner.plan([card, card], [device, other], 100).candidate, null)
})
