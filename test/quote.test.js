import test from 'node:test'
import assert from 'node:assert/strict'
import { quoteRoutes, selectBudget } from '../packages/budget/index.js'
import { plan } from '../packages/planner/index.js'

const key = { poolId: 'garden', windowId: 'week', unit: 'points' }
const sample = { ...key, origin: 'local', trusted: true, sampledAt: 90, validUntil: 160, remaining: 12 }
const hold = { ...key, reserved: 2, validUntil: 150 }
const window = { windowId: 'week', unit: 'points', cost: 10 }
const offer = { quoteId: 'quote-a', deviceId: 'desk', modelId: 'sprout', poolId: 'garden',
  deviceAllowed: true, modelAllowed: true, validUntil: 180, windows: [window] }
const input = { now: 100, sources: [sample], holds: [hold], offers: [offer] }
const routes = patch => quoteRoutes({ ...input, ...patch })

test('a local and remote report for one window give one bounded quote, with no source metadata', () => {
  const remote = { ...sample, origin: 'remote', extra: 'discard' }
  const result = routes({ sources: [sample, remote] })
  assert.deepEqual(result, [{ deviceId: 'desk', pools: [
    { id: 'quote-a', allowed: true, remaining: 12, reserved: 2, cost: 10, validUntil: 150 }
  ] }])
  assert.deepEqual(routes({ sources: [remote] }), result)
  assert.deepEqual(selectBudget(result[0].pools, 100), { poolId: 'quote-a', retryAt: null })
  assert.equal(selectBudget(result[0].pools, 150).poolId, null)
})

test('unknown observations, grants, charges and reservations cannot authorize a route', () => {
  for (const patch of [
    { now: null }, { now: '100' }, { now: -1 }, { sources: null }, { holds: {} }, { offers: undefined },
    { holds: [] }, { sources: [] }, { offers: [] }, { sources: [null] }, { holds: [null] }, { offers: [null] }
  ]) assert.deepEqual(routes(patch), [])
  assert.deepEqual(quoteRoutes(null), [])
  for (const patch of [
    { origin: 'other' }, { trusted: 1 }, { sampledAt: 101 }, { sampledAt: undefined },
    { validUntil: '160' }, { validUntil: 100 }, { remaining: null }, { remaining: -1 },
    { remaining: Infinity }, { unit: 'seconds' }, { poolId: 'other' }, { retryAt: '150' }
  ]) assert.deepEqual(routes({ sources: [{ ...sample, ...patch }] }), [])
  for (const patch of [
    { reserved: undefined }, { reserved: null }, { reserved: -1 }, { validUntil: 100 },
    { validUntil: '140' }, { poolId: 'other' }, { unit: 'seconds' }
  ]) assert.deepEqual(routes({ holds: [{ ...hold, ...patch }] }), [])
  for (const patch of [
    { deviceAllowed: false }, { modelAllowed: 1 }, { modelAllowed: undefined },
    { quoteId: '' }, { deviceId: ' ' }, { modelId: null }, { validUntil: '120' }, { validUntil: 100 },
    { windows: null }, { windows: [] }, { windows: [null] }, { windows: [window, window] },
    { windows: [{ ...window, cost: null }] }, { windows: [{ ...window, cost: -1 }] },
    { windows: [{ ...window, cost: '0' }] }
  ]) assert.deepEqual(routes({ offers: [{ ...offer, ...patch }] }), [])
  const free = routes({ offers: [{ ...offer, windows: [{ ...window, cost: 0 }] }], holds: [{ ...hold, reserved: 0 }] })
  assert.equal(selectBudget(free[0].pools, 100).poolId, offer.quoteId)
})

test('conflicting live readings and ambiguous reservations fail closed regardless of order', () => {
  const remote = { ...sample, origin: 'remote', remaining: 13 }
  for (const other of [remote, { ...remote, unit: 'seconds' }, { ...remote, remaining: null }]) {
    for (const sources of [[sample, other], [other, sample]]) assert.deepEqual(routes({ sources }), [])
  }
  for (const copy of [{ ...remote, validUntil: 100 }, { ...remote, trusted: false }])
    assert.deepEqual(routes({ sources: [copy, sample] }), routes({}))
  assert.deepEqual(routes({ holds: [hold, { ...hold, reserved: 7 }] }), [])
  assert.deepEqual(routes({ offers: [offer, { ...offer, deviceId: 'lamp' }] }), [])
})

test('the charged windows must be complete and each must cover its own cost after reservations', () => {
  const hour = { ...sample, windowId: 'hour', remaining: 50, unit: '%' }
  const hourHold = { ...hold, windowId: 'hour', reserved: 31, unit: '%' }
  const two = { ...offer, windows: [window, { windowId: 'hour', unit: '%', cost: 20 }] }
  const both = { offers: [two], holds: [hold, hourHold], sources: [sample, hour] }
  assert.deepEqual(routes({ ...both, sources: [sample] }), [])
  assert.deepEqual(routes({ ...both, holds: [hold] }), [])
  assert.deepEqual(routes({ ...both, offers: [offer] }), [])
  assert.deepEqual(routes({ ...both, sources: [sample, { ...hour, remaining: 101 }] }), [])
  assert.equal(selectBudget(routes(both)[0].pools, 100).poolId, null)
  const valid = routes({ ...both, holds: [hold, { ...hourHold, reserved: 30 }] })
  assert.equal(valid[0].pools.length, 2)
  assert.equal(selectBudget(valid[0].pools, 100).poolId, offer.quoteId)
})

function candidate(routes, now = 100) {
  const device = { online: true, authorized: true, validUntil: 500,
    capabilities: ['draw'], availableMemoryMiB: 64, freeDiskMiB: 200, cpuPercent: 20, active: 0, capacity: 1 }
  const card = { id: 'poster', status: 'todo', busy: false, authorized: true, active: false,
    retryAt: null, needsOwner: false, routes,
    requirements: { capabilities: ['draw'], memoryMiB: 16, diskMiB: 16, maxCpuPercent: 70 } }
  return plan([card], [{ ...device, id: 'desk' }, { ...device, id: 'lamp' }], now)
}

test('the planner evaluates device prices independently and groups all offers on a device', () => {
  const second = { ...offer, deviceId: 'lamp', quoteId: 'quote-b' }
  const high = { ...offer, windows: [{ ...window, cost: 11 }] }
  const alternatives = routes({ offers: [high, second, { ...high, quoteId: 'quote-c', modelId: 'fern' }] })
  assert.equal(alternatives.length, 2)
  assert.equal(alternatives[0].pools.length, 2)
  assert.equal(candidate(alternatives).candidate.deviceId, 'lamp')
  assert.equal(candidate(alternatives).candidate.poolId, 'quote-b')
  const cooled = routes({ offers: [{ ...offer, retryAt: 120 }, second] })
  assert.equal(candidate(cooled).candidate.deviceId, 'lamp')
})

test('a shared cooldown follows the pool across devices and reopening requires a new sample', () => {
  const offers = [offer, { ...offer, deviceId: 'lamp', quoteId: 'quote-b' }]
  const sources = [{ ...sample, retryAt: 117 }, { ...sample, origin: 'remote', retryAt: 126 }]
  const cooling = routes({ offers, sources })
  assert.equal(candidate(cooling).candidate, null)
  assert.equal(candidate(cooling).decisions[0].retryAt, 126)
  assert.equal(candidate(cooling, 126).candidate, null)
  assert.equal(candidate(routes({ offers, sources, now: 126 }), 126).candidate, null)
  const fresh = routes({ offers, sources: [{ ...sample, sampledAt: 126 }], now: 126 })
  assert.ok(candidate(fresh, 126).candidate)
  const other = { poolId: 'orchard' }
  const fallback = routes({ offers: [...offers, { ...offer, ...other, quoteId: 'quote-c' }],
    sources: [...sources, { ...sample, ...other }], holds: [hold, { ...hold, ...other }] })
  assert.equal(candidate(fallback).candidate.poolId, 'quote-c')
})
