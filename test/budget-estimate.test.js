import test from 'node:test'
import assert from 'node:assert/strict'
import { estimateWindows } from '../packages/budget/estimate.js'

const row = { windowId: 'week', unit: '%', total: 100, reserved: 0, baseCosts: [1] }

test('p90 uses the numeric nearest rank per window and leaves the multiplier for the caller', () => {
  const samples = Object.freeze([1, 2, 4, 3, 6, 7, 20, 8, 5, 10])
  const input = Object.freeze([
    Object.freeze({ ...row, baseCosts: samples }),
    Object.freeze({ ...row, windowId: 'hour', reserved: 2.5, baseCosts: samples.map(n => n / 10) })
  ])
  assert.deepEqual(estimateWindows(input, 2), [
    { windowId: 'week', unit: '%', total: 100, reserved: 0, cost: 10 },
    { windowId: 'hour', unit: '%', total: 100, reserved: 2.5, cost: 1 }
  ])
  assert.deepEqual(estimateWindows([{ ...row, baseCosts: [4, 1, 2] }], 0.25)[0].cost, 4)
})

test('zero multiplier still consumes the positive measured token volume', () => {
  const tokens = { ...row, unit: 'tokens', total: 500, baseCosts: [320] }
  assert.deepEqual(estimateWindows([tokens], 0),
    [{ windowId: 'week', unit: 'tokens', total: 500, reserved: 0, cost: 320 }])
  assert.equal(estimateWindows([row], 0), null)
  assert.equal(estimateWindows([{ ...row, unit: 'points' }], 0), null)
})

test('all windows need distinct ids, a single unit and the same nonempty sample cohort', () => {
  for (const windows of [null, {}, [], [null], [row, row], [row, { ...row, windowId: 'other', unit: 'points' }],
    [row, { ...row, windowId: 'other', baseCosts: [2, 3] }], [{ ...row, windowId: '' }],
    [{ ...row, windowId: 'week ' }], [{ ...row, unit: ' ' }]]) {
    assert.equal(estimateWindows(windows, 1), null)
  }
  for (const baseCosts of [null, [], [1, , 2], new Float32Array([1]), [{ value: 5 }], [0], [-1],
    [1, NaN], [1, '5'], [Infinity], [1, 1, 1, 1, 1, 1, 1, 1, 1, 101]]) {
    assert.equal(estimateWindows([{ ...row, baseCosts }], 1), null)
  }
})

test('unknown reservations, invalid units of measurement and impossible effective costs fail the batch', () => {
  for (const multiplier of [undefined, null, true, '1', -1, NaN, Infinity, Number.MAX_VALUE])
    assert.equal(estimateWindows([row], multiplier), null)
  for (const fields of [{ total: 90 }, { total: null }, { unit: 'points', total: 0 },
    { reserved: null }, { reserved: -1 }, { reserved: 101 }, { reserved: Infinity },
    { unit: 'tokens', total: 5, baseCosts: [6] }])
    assert.equal(estimateWindows([{ ...row, ...fields }], 1), null)
  assert.equal(estimateWindows([{ ...row, baseCosts: [51] }], 2), null)
  assert.equal(estimateWindows([{ ...row, baseCosts: [Number.MIN_VALUE] }], 0.1), null)
})

test('only plain records and dense scalar arrays are accepted, never extra identities or computed fields', () => {
  let called = false
  const getter = () => { called = true; return 1 }
  for (const windows of [
    [{ ...row, source: 'other' }],
    [{ ...row, [Symbol('extra')]: true }],
    [Object.assign(Object.create({ actor: 'other' }), row)],
    [Object.defineProperty({ ...row }, 'reserved', { enumerable: true, get: getter })],
    [{ ...row, baseCosts: Object.defineProperty([1], 0, { get: getter }) }],
    [{ ...row, baseCosts: Object.assign([1], { source: 'other' }) }],
    Object.assign([row], { source: 'other' }),
    Object.defineProperty([row], 0, { get: getter })
  ]) assert.equal(estimateWindows(windows, 1), null)
  assert.equal(called, false)
})
