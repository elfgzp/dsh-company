import test from 'node:test'
import assert from 'node:assert/strict'
import * as api from '../packages/loop/index.js'

const event = (version, patch) => ({ eventId: 'demo' + version, version, source: 'sample',
  card: { id: 'note', status: 'blocked', retryAt: 150, blockedBy: 'budget',
    authorized: false, active: false, needsOwner: false, ...patch } })

test('one wake-up per current stage, with no polling on an unchanged hold', t => {
  let now = 100
  const timeouts = new Map()
  const changes = []
  const loop = api.openLoop(':memory:', {
    now: () => now,
    schedule: (fn, delay) => { timeouts.set(fn, delay); return () => timeouts.delete(fn) },
    onChange: s => changes.push(s)
  })
  t.after(() => loop.close())
  loop.receive(event(1))
  loop.receive(event(1))
  assert.equal(changes.length, 1)
  assert.equal(changes[0].decisions[0].action, 'hold')
  assert.deepEqual([...timeouts.values()], [50])
  now = 150
  const callback = [...timeouts.keys()][0]
  callback()
  assert.equal(changes.at(-1).decisions[0].action, 'recheck')
  assert.equal(timeouts.size, 0)
  loop.receive(event(2, { status: 'done', retryAt: null }))
  callback()
  assert.equal(changes.length, 3)
  assert.equal(changes.at(-1).decisions[0].action, 'retire')
  assert.equal(timeouts.size, 0)
})

test('an imported batch publishes a single decision and timers from superseded stages do nothing', () => {
  const runs = []
  const timers = []
  const loop = api.openLoop(':memory:', { now: () => 100,
    schedule: fn => { timers.push(fn); return () => {} },
    onChange: snapshot => runs.push(snapshot) })
  try {
    loop.batch(() => {
      loop.receive(event(1))
      loop.receive(event(2, { retryAt: 260 }))
    })
    assert.equal(runs.length, 1)
    assert.equal(timers.length, 1)
    loop.receive(event(3, { status: 'canceled' }))
    timers[0]()
    assert.equal(runs.length, 2)
    assert.equal(runs[1].decisions[0].action, 'retire')
  } finally { loop.close() }
})
