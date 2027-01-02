import assert from 'node:assert/strict'
import test from 'node:test'
import {
  BACKOFF_ACTIONS,
  applyPolicy,
  assertAction,
  clearCooldown,
  createWriterLock,
  planRoutes,
  readSnapshot,
} from '../packages/backoff/index.js'

const provider = 'tencent-intranet'
const flash = { provider, model: 'hy4.1-flash' }
const std = { provider, model: 'hy4std' }

// A stand-in for the Host-side Remote service of dsh-model-round-robin.
// It keeps the same contract: snapshot(), setRoutes(routes), clearCooldown(key).
function fakeService(initial = { routes: [flash, std], models: [], defaults: {} }) {
  const state = {
    routes: initial.routes.map(r => ({ ...r })),
    models: initial.models ?? [],
    defaults: initial.defaults ?? { defaultCooldownMs: 18000000, includeSubagents: true },
    writes: 0,
  }
  return {
    state,
    snapshot() {
      return {
        routes: state.routes.map(r => ({ ...r })),
        models: state.models.map(m => ({ ...m })),
        defaults: { ...state.defaults },
      }
    },
    setRoutes(routes) {
      state.writes++
      if (!Array.isArray(routes)) return { ok: false, reason: 'not-an-array' }
      state.routes = routes.map(r => ({ ...r }))
      return { ok: true, routes: state.routes.map(r => ({ ...r })) }
    },
    clearCooldown(key) {
      const wanted = typeof key === 'string' && key !== '' ? key : undefined
      const before = state.models.length
      state.models = wanted === undefined
        ? []
        : state.models.filter(m => `${m.provider}/${m.model}` !== wanted)
      return { ok: true, cleared: before - state.models.length }
    },
  }
}

test('the allowed action set stays inside the infrastructure layer', () => {
  assert.deepEqual([...BACKOFF_ACTIONS], ['snapshot', 'setRoutes', 'clearCooldown'])
  for (const action of BACKOFF_ACTIONS) assert.deepEqual(assertAction(action), { ok: true })
  // Everything the budget role may never do.
  for (const action of ['authorizePaidUsage', 'modifyExecutor', 'dispatch', 'sendExternal', 'buyQuota']) {
    assert.deepEqual(assertAction(action), { ok: false, reason: 'action-not-allowed' })
  }
  assert.deepEqual(assertAction('setRoutes '), { ok: false, reason: 'action-not-allowed' })
  assert.deepEqual(assertAction(''), { ok: false, reason: 'action-not-allowed' })
})

test('a priority model list maps to ordered routes of one provider', () => {
  const planned = planRoutes({ provider, models: ['hy4.1-flash', 'hy4std'] })
  assert.deepEqual(planned, { ok: true, routes: [flash, std] })
})

test('a model that does not exist in the provider is refused before any write', () => {
  // hy4 and hy4-flash do not exist under tencent-intranet; writing them
  // would silently disable the route instead of failing.
  for (const model of ['hy4', 'hy4-flash', 'gpt-6-luna']) {
    const planned = planRoutes({ provider, models: [model] })
    assert.equal(planned.ok, false, model)
    assert.equal(planned.reason, 'unknown-model')
  }
  const planned = planRoutes({ provider, models: ['hy4std', 'hy4std'] })
  assert.equal(planned.ok, false)
  assert.equal(planned.reason, 'duplicate-model')
  const empty = planRoutes({ provider, models: [] })
  assert.equal(empty.ok, false)
  assert.equal(empty.reason, 'no-models')
})

test('a provider outside the approved list is refused', () => {
  const planned = planRoutes({ provider: 'openai', models: ['gpt-6-luna'] })
  assert.equal(planned.ok, false)
  assert.equal(planned.reason, 'provider-not-allowed')
  const mixed = planRoutes({ routes: [flash, { provider: 'openai', model: 'gpt-6-luna' }] })
  assert.equal(mixed.ok, false)
  assert.equal(mixed.reason, 'provider-not-allowed')
})

test('the snapshot a caller reads never carries provider free text', () => {
  const service = fakeService({
    routes: [flash, std],
    models: [{ provider, model: 'hy4.1-flash', cooling: true, cooldownUntil: 1893456725000,
      failures: 3, code: 429, message: 'secret provider text' }],
    defaults: { defaultCooldownMs: 18000000, includeSubagents: true },
  })
  const view = readSnapshot(service)
  assert.deepEqual(view.routes, [flash, std])
  assert.deepEqual(view.models, [{
    provider, model: 'hy4.1-flash', cooling: true, cooldownUntil: 1893456725000, failures: 3,
  }])
  assert.equal(JSON.stringify(view).includes('secret'), false)
})

test('route policy preserves only bounded runway metadata across validation and snapshots', () => {
  const route = { provider, model: 'hy4std', score: 40, cost: 0.1, value: 4, reliability: 0.8,
    policyRateLimitHits: 2,
    sustainabilityFactor: 0.25, sustainabilityStatus: 'at-risk', runwayMs: 30000,
    quotaResetAt: 123000, quotaWindow: 'independent-window', internal: true,
    providerMessage: 'must not cross the boundary' }
  const planned = planRoutes({ routes: [route] })
  assert.equal(planned.ok, true)
  assert.equal(planned.routes[0].sustainabilityFactor, 0.25)
  assert.equal(planned.routes[0].policyRateLimitHits, 2)
  assert.equal(planned.routes[0].quotaWindow, 'independent-window')
  assert.equal('providerMessage' in planned.routes[0], false)
  const invalid = planRoutes({ routes: [{ ...route, sustainabilityFactor: 1.5 }] })
  assert.equal(invalid.routes[0].sustainabilityFactor, undefined)
  const view = readSnapshot({ snapshot: () => ({ routes: planned.routes, models: [], defaults: {} }) })
  assert.deepEqual(view.routes, [planned.routes[0]])
})

test('writing the same routes again changes nothing and records no write', async () => {
  const service = fakeService()
  const audit = []
  const result = await applyPolicy(service, {
    policy: { provider, models: ['hy4.1-flash', 'hy4std'] },
    actor: 'local_ai_16570', reason: 'budget rule v1', now: 1000, audit: r => audit.push(r),
  })
  assert.equal(result.ok, true)
  assert.equal(result.changed, false)
  assert.equal(service.state.writes, 0)
  assert.deepEqual(result.routes, [flash, std])
  assert.equal(audit.length, 1)
  assert.equal(audit[0].action, 'setRoutes')
  assert.equal(audit[0].changed, false)
  assert.equal(audit[0].actor, 'local_ai_16570')
})

test('a write is read back, and a wrong answer is rolled back to the old routes', async () => {
  const service = fakeService()
  const audit = []
  const result = await applyPolicy(service, {
    policy: { routes: [{ provider, model: 'hy4std' }] },
    actor: 'local_ai_16570', reason: 'drop the exhausted model', now: 1000, audit: r => audit.push(r),
  })
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.deepEqual(result.routes, [std])
  assert.deepEqual(result.before.routes, [flash, std])
  assert.deepEqual(result.after.routes, [std])

  // A service that reports a different list than it stored must not be trusted.
  const lying = fakeService()
  let reads = 0
  lying.setRoutes = routes => { lying.state.routes = routes.map(r => ({ ...r })); return { ok: true } }
  lying.snapshot = () => {
    reads++
    // The first read is the old state and the third read is the restored
    // state; the second read reports a list the service never stored.
    if (reads === 2) return { routes: [], models: [], defaults: {} }
    return { routes: lying.state.routes.map(r => ({ ...r })), models: [], defaults: {} }
  }
  const failed = await applyPolicy(lying, {
    policy: { routes: [{ provider, model: 'hy4std' }] },
    actor: 'local_ai_16570', reason: 'probe', now: 1000,
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.reason, 'verify-failed')
  assert.equal(failed.rolledBack, true)
})

test('a rejected write leaves the old routes in place', async () => {
  const service = fakeService()
  service.setRoutes = () => ({ ok: false, reason: 'write-failed' })
  const result = await applyPolicy(service, {
    policy: { routes: [{ provider, model: 'hy4std' }] },
    actor: 'local_ai_16570', reason: 'probe', now: 1000,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'write-rejected')
  assert.deepEqual(result.before.routes, [flash, std])
})

test('a write without an accountable actor or a reason is refused', async () => {
  const service = fakeService()
  for (const request of [
    { policy: { routes: [std] }, reason: 'x', now: 1 },
    { policy: { routes: [std] }, actor: 'local_ai_16570', now: 1 },
    { policy: { routes: [std] }, actor: '', reason: 'x', now: 1 },
    { policy: { routes: [std] }, actor: 'local_ai_16570', reason: '  ', now: 1 },
  ]) {
    const result = await applyPolicy(service, request)
    assert.equal(result.ok, false)
    assert.equal(result.reason, 'missing-attribution')
    assert.equal(service.state.writes, 0)
  }
})

test('only one writer changes one machine at a time', async () => {
  const service = fakeService({ routes: [], models: [], defaults: {} })
  const lock = createWriterLock()
  let inside = 0
  let overlapped = false
  service.setRoutes = async routes => {
    inside++
    if (inside > 1) overlapped = true
    await new Promise(resolve => setTimeout(resolve, 20))
    inside--
    service.state.routes = routes.map(x => ({ ...x }))
    return { ok: true, routes }
  }
  await Promise.all([
    applyPolicy(service, { policy: { routes: [flash] }, actor: 'a', reason: 'r', now: 1, lock, target: 'host-1' }),
    applyPolicy(service, { policy: { routes: [std] }, actor: 'b', reason: 'r', now: 1, lock, target: 'host-1' }),
  ])
  assert.equal(overlapped, false)

  // Two different machines never wait for each other.
  let other = 0
  let otherOverlap = false
  service.setRoutes = async routes => {
    other++
    if (other > 1) otherOverlap = true
    await new Promise(resolve => setTimeout(resolve, 20))
    other--
    service.state.routes = routes.map(x => ({ ...x }))
    return { ok: true, routes }
  }
  await Promise.all([
    applyPolicy(service, { policy: { routes: [flash] }, actor: 'a', reason: 'r', now: 1, lock, target: 'host-1' }),
    applyPolicy(service, { policy: { routes: [std] }, actor: 'b', reason: 'r', now: 1, lock, target: 'host-2' }),
  ])
  assert.equal(otherOverlap, false)
})

test('clearing one cooldown leaves the other routes alone', async () => {
  const service = fakeService({
    routes: [flash, std],
    models: [{ provider, model: 'hy4.1-flash', cooling: true, cooldownUntil: 1, failures: 1 }],
    defaults: {},
  })
  const audit = []
  const result = await clearCooldown(service, {
    key: `${provider}/hy4.1-flash`, actor: 'local_ai_16570', reason: 'reset window passed', now: 1,
    audit: r => audit.push(r),
  })
  assert.equal(result.ok, true)
  assert.deepEqual(result.routes, [flash, std])
  assert.equal(audit[0].action, 'clearCooldown')
})

test('a policy that names an unknown model never reaches the service', async () => {
  const service = fakeService()
  const result = await applyPolicy(service, {
    policy: { provider, models: ['hy4.1-flash', 'hy4'] },
    actor: 'local_ai_16570', reason: 'typo', now: 1,
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'unknown-model')
  assert.equal(service.state.writes, 0)
})
