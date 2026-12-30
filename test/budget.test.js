import assert from 'node:assert/strict'
import test from 'node:test'
import { selectBudget } from '../packages/budget/index.js'

const now = 1000
const base = Object.freeze({
  id: 'first', allowed: true, validUntil: 5000, remaining: 3, reserved: 1, cost: 2,
})
const backup = Object.freeze({ ...base, id: 'second' })
const hold = { poolId: null, retryAt: null }

test('preserves preference order when the available amount covers the cost', () => {
  assert.deepEqual(selectBudget(Object.freeze([base, backup]), now), { poolId: 'first', retryAt: null })
  assert.deepEqual(selectBudget([backup, base], now), { poolId: 'second', retryAt: null })
})

test('unknown pools or invalid clocks never grant admission', () => {
  for (const pools of [null, {}, [], [null, {}, { ...base, id: ' ' }, { ...base, id: 1 }]]) {
    assert.deepEqual(selectBudget(pools, now), hold)
  }
  for (const clock of [undefined, -1, 1.5, NaN, Infinity, '1000']) {
    assert.deepEqual(selectBudget([base], clock), hold)
  }
})

test('one bad window vetoes its entire pool while an independent pool can run', () => {
  for (const bad of [
    { allowed: false }, { allowed: 1 }, { validUntil: now }, { validUntil: Infinity },
    { remaining: null }, { remaining: 0, reserved: 0, cost: 0 }, { remaining: 2.5 },
    { reserved: -1 }, { reserved: 3, cost: 0 }, { reserved: NaN },
    { cost: -1 }, { cost: '1' }, { cost: undefined },
  ]) {
    const otherWindow = { ...base, ...bad }
    assert.deepEqual(selectBudget([base, otherWindow], now), hold)
    assert.deepEqual(selectBudget([base, backup, otherWindow], now), { poolId: 'second', retryAt: null })
  }
})

test('waits for the last reset per pool and rechecks the earliest independent pool', () => {
  const windows = [{ ...base, retryAt: 4000 }, { ...base, retryAt: 2000 }]
  assert.deepEqual(selectBudget(windows, now), { poolId: null, retryAt: 4000 })
  assert.deepEqual(selectBudget([...windows, { ...backup, retryAt: 3000 }], now), {
    poolId: null, retryAt: 3000,
  })
  assert.deepEqual(selectBudget([...windows, backup], now), { poolId: 'second', retryAt: null })
  assert.deepEqual(selectBudget(windows, 4000), { poolId: 'first', retryAt: null })
})

test('a future reset prompts a fresh check and never replenishes an exhausted balance', () => {
  const empty = { ...base, remaining: 0, retryAt: 3000 }
  assert.deepEqual(selectBudget([empty], now), { poolId: null, retryAt: 3000 })
  assert.deepEqual(selectBudget([empty], 3000), hold)
  assert.deepEqual(selectBudget([empty, { ...base, allowed: false }], now), hold)
  assert.deepEqual(selectBudget([{ ...empty, validUntil: now }], now), hold)
})

test('invalid retry hints cannot enable a shared pool or schedule a retry', () => {
  for (const retryAt of [null, -1, 2.5, '3000', Infinity, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(selectBudget([base, { ...base, retryAt }], now), hold)
  }
})
