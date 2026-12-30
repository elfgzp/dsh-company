import assert from 'node:assert/strict'
import test from 'node:test'
import { observeSession } from '../packages/sessions/index.js'

const binding = Object.freeze({
  cardId: 'card', version: 3, runId: 'attempt', sessionId: 'selected',
  turn: 2, startSeq: 6, validUntil: 5000,
})
const tick = () => new Promise(resolve => setImmediate(resolve))

function watch(t, options = {}, grant = binding) {
  const listeners = new Map()
  const seen = []
  let stream, signal, request
  const ctx = {
    on(type, callback, scope) {
      assert.equal(scope.global, true)
      listeners.set(type, callback)
      return () => listeners.delete(type)
    },
    sessionController: {
      observeState(input, abort) {
        request = input
        signal = abort
        return new ReadableStream({ start(controller) {
          stream = controller
          abort.addEventListener('abort', () => { try { controller.close() } catch {} })
        } })
      },
    },
  }
  const stop = observeSession(ctx, grant, value => seen.push(value), { now: () => 1000, ...options })
  t.after(stop)
  return {
    seen, stop, latest: () => seen.at(-1), request: () => request,
    closed: () => signal?.aborted && listeners.size === 0,
    async sample(values = {}) {
      stream.enqueue({ cursor: 5, active: true, running: false, queue: [], pendingInput: [], ...values })
      await tick()
    },
    event(type, seq, data = {}, id = 'selected', time = 990) {
      listeners.get('session/event')?.({ id }, { type, seq, time, data: { turn: 2, ...data } })
    },
    dispose(id) { listeners.get('session/disposed')?.({ id }) },
    async disconnect(error) {
      if (error) stream.error(error)
      else stream.close()
      await tick()
    },
  }
}

test('reads only the bound session and separates live presence, pending input and queue occupancy', async t => {
  const host = watch(t)
  assert.deepEqual(host.request(), { sessionId: binding.sessionId })
  await host.sample()
  assert.equal(host.latest().state, 'idle')
  assert.equal(host.latest().busy, false)
  await host.sample({ queue: [{ content: 'private' }] })
  assert.equal(host.latest().state, 'busy')
  assert.equal(host.latest().queued, 1)
  await host.sample({ running: true, cursor: 7 })
  assert.equal(host.latest().active, false)
  assert.equal(host.latest().busy, true)
  await host.sample({ pendingInput: ['approval'], cursor: 7 })
  assert.equal(host.latest().busy, true)
  assert.doesNotMatch(JSON.stringify(host.seen), /private|approval/)
  host.stop()
  host.stop()
  assert.equal(host.closed(), true)
})

test('missing queue evidence, a cold agent and failed observation never imply idle', async t => {
  for (const sample of [{ queue: null }, { active: false, queue: null }, { pendingInput: null }, { running: null }]) {
    const host = watch(t)
    await host.sample(sample)
    assert.equal(host.latest().active, false)
    assert.equal(host.latest().busy, null)
    assert.equal(host.latest().queued, null)
  }
  const seen = []
  const stop = observeSession({}, binding, value => seen.push(value), { now: () => 1000 })
  assert.equal(seen.at(-1).state, 'unknown')
  stop()
})

const start = { type: 'turn/start', data: { turn: 2 }, time: 980, seq: 6 }
const call = { step: 1, callId: 'example-call', arguments: 'private' }
const message = { role: 'tool', source: { kind: 'tool', callId: call.callId },
  toolCallId: call.callId, isError: false, content: ['private'] }
function turn(host) {
  host.event('turn/start', 6, {}, 'selected', 980)
  host.event('tool/call', 7, call)
  host.event('tool/result', 8, { step: 1, message })
}

test('only a successful bound call and matching live cursor can prove activity', async t => {
  const host = watch(t)
  await host.sample()
  turn(host)
  assert.notEqual(host.latest().state, 'idle')
  assert.equal(host.latest().active, false)
  await host.sample({ running: true, cursor: 8, queue: [{}] })
  const result = host.latest()
  assert.equal(result.state, 'active')
  assert.equal(result.busy, true)
  assert.equal(result.queued, 1)
  assert.equal(result.toolSeq, 8)
  assert.equal(result.activeUntil, binding.validUntil)
  for (const field of ['cardId', 'version', 'runId', 'sessionId', 'turn', 'startSeq']) {
    assert.equal(result[field], binding[field])
  }
  assert.doesNotMatch(JSON.stringify(result), /private|example-call/)
  host.event('turn/end', 9, {}, 'unrelated')
  assert.equal(host.latest().active, true)
  host.event('turn/end', 9)
  assert.equal(host.latest().state, 'ended')
  assert.equal(host.latest().active, false)
  assert.equal(host.latest().busy, null)
  assert.equal(host.closed(), true)
})

test('does not claim work from an unobserved start, another turn, an orphan or a failed result', async t => {
  for (const patch of [
    { skipStart: true }, { skipCall: true }, { wrongTurn: true }, { wrongStep: true },
    { data: { message: { ...message, isError: true } } }, { data: { error: {} } },
    { data: { message: { ...message, toolCallId: 'other' } } }, { time: 1001 },
    { data: { message: { ...message, source: { kind: 'tool', callId: 'other' } } } },
  ]) {
    const host = watch(t)
    await host.sample({ running: true, cursor: 8 })
    if (!patch.skipStart) host.event('turn/start', 6)
    host.event(patch.skipCall ? 'step/start' : 'tool/call', 7, call)
    host.event('tool/result', 8, {
      step: patch.wrongStep ? 5 : 1, turn: patch.wrongTurn ? 3 : 2, message, ...patch.data,
    }, 'selected', patch.time)
    assert.equal(host.seen.some(row => row.active), false)
  }
})

test('a verified start callback can attach without opening or replaying a session', async t => {
  const host = watch(t, { startEvent: { sessionId: binding.sessionId, event: start } })
  host.event('tool/call', 7, call)
  host.event('tool/result', 8, { step: 1, message })
  await host.sample({ running: true, cursor: 8 })
  assert.equal(host.latest().active, true)
  await host.sample({ running: true, cursor: 8, pendingInput: ['approval'] })
  assert.equal(host.latest().active, false)
  assert.equal(host.latest().busy, true)
})

test('stream loss, disposal and event gaps invalidate active evidence and remove all listeners', async t => {
  for (const interrupt of [
    host => host.dispose(binding.sessionId),
    host => host.disconnect(),
    host => host.disconnect(new Error('private')),
    host => host.event('tool/call', 10, call),
    host => host.event('turn/start', 9, { turn: 3 }),
  ]) {
    const host = watch(t)
    turn(host)
    await host.sample({ running: true, cursor: 8 })
    host.dispose('other')
    assert.equal(host.latest().active, true)
    await interrupt(host)
    assert.equal(host.latest().active, false)
    assert.ok(['unknown', 'disconnected'].includes(host.latest().state))
    assert.equal(host.closed(), true)
    assert.doesNotMatch(JSON.stringify(host.seen), /private/)
  }
})

test('rejects missing, stale or malformed bindings before subscribing', t => {
  for (const patch of [
    { version: 0 }, { cardId: '' }, { sessionId: '  ' }, { runId: null }, { turn: -1 },
    { startSeq: null }, { validUntil: 1000 }, { validUntil: Infinity },
  ]) {
    const host = watch(t, {}, { ...binding, ...patch })
    assert.equal(host.request(), undefined)
    assert.equal(host.latest().state, 'unknown')
  }
  assert.equal(watch(t, { ttlMs: -1 }).request(), undefined)
  assert.equal(watch(t, { now: () => NaN }).request(), undefined)
  assert.equal(watch(t, { startEvent: { sessionId: 'other', event: start } }).request(), undefined)
})

test('activity ages out without new callbacks and observation ends at the grant deadline', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let clock = 1000
  const host = watch(t, { now: () => clock, ttlMs: 100 })
  turn(host)
  await host.sample({ running: true, cursor: 8 })
  assert.equal(host.latest().activeUntil, 1090)
  clock = 1090
  t.mock.timers.tick(90)
  assert.equal(host.latest().active, false)
  clock = 1100
  t.mock.timers.tick(10)
  assert.equal(host.latest().state, 'unknown')
  clock = 5000
  t.mock.timers.tick(3900)
  assert.equal(host.closed(), true)
})

test('a regressed cursor cannot make active work appear idle', async t => {
  const host = watch(t)
  turn(host)
  await host.sample({ running: true, cursor: 8 })
  await host.sample({ cursor: 7 })
  assert.equal(host.closed(), true)
  assert.equal(host.latest().busy, null)
})

test('emits changes only, without duplicate callback storms or leaking errors', async t => {
  const host = watch(t)
  await host.sample()
  const count = host.seen.length
  await host.sample()
  assert.equal(host.seen.length, count)
  let disposed = false
  const broken = {
    sessionController: { observeState() { assert.fail('must not subscribe') } },
    on(type) {
      if (type === 'session/disposed') throw Error('private')
      return () => { disposed = true }
    },
  }
  const states = []
  const stop = observeSession(broken, binding, row => states.push(row), { now: () => 1000 })
  assert.equal(disposed, true)
  assert.equal(states.at(-1).state, 'unknown')
  assert.doesNotMatch(JSON.stringify(states), /private/)
  stop()
})

test('intermediate step events do not flicker the active state or refresh tool evidence', async t => {
  const host = watch(t)
  turn(host)
  await host.sample({ running: true, cursor: 8 })
  const count = host.seen.length
  host.event('step/end', 9, { step: 1 })
  await host.sample({ running: true, cursor: 9 })
  host.event('step/start', 10, { step: 2 })
  await host.sample({ running: true, cursor: 10 })
  assert.equal(host.seen.length, count)
  assert.equal(host.latest().toolSeq, 8)
  host.event('tool/call', 11, { ...call, step: 2, callId: 'another-call' })
  host.event('tool/result', 12, { step: 2, message: {
    ...message, toolCallId: 'another-call', source: { kind: 'tool', callId: 'another-call' }, isError: true,
  } })
  await host.sample({ running: true, cursor: 12 })
  assert.equal(host.latest().active, false)
})

test('losing the live agent or crossing a turn without the expected end invalidates proof', async t => {
  const host = watch(t)
  turn(host)
  await host.sample({ running: true, cursor: 8 })
  host.event('step/start', 9, { turn: 3, step: 2 })
  assert.equal(host.closed(), true)
  assert.equal(host.latest().active, false)
  const cold = watch(t)
  turn(cold)
  await cold.sample({ running: true, cursor: 8 })
  await cold.sample({ active: false, queue: null, cursor: 8 })
  assert.equal(cold.latest().state, 'disconnected')
  assert.equal(cold.closed(), true)
})
