// 预算部持续自愈的宿主接线：5h 同频、幂等、降级不空转、可读本机数据。
import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mountSelfHeal, selfHealRequest, readQuotaAvailability, readQuotaRunway, DEFAULT_SOURCES } from '../packages/backoff/self-heal.js'

const provider = 'tencent-intranet'
const models = ['hy4std', 'hy4.1-flash', 'kimi-k3.2-flash']

function home() {
  const root = mkdtempSync(join(tmpdir(), 'self-heal-'))
  mkdirSync(join(root, 'state', 'company'), { recursive: true })
  mkdirSync(join(root, 'native-collab'), { recursive: true })
  const catalog = models.map((id, i) => ({ id, name: id, credits: i === 0 ? 'x0.00' : `x0.0${i + 6}`,
    tags: i === 0 ? ['badge:内部模型:#3B82F6'] : [] }))
  writeFileSync(join(root, ...DEFAULT_SOURCES.catalog), catalog.map(x => JSON.stringify(x)).join('\n') + '\n')
  writeFileSync(join(root, ...DEFAULT_SOURCES.ratings), JSON.stringify({
    fetchedAt: '2027-01-02T06:00:00.000Z',
    models: [
      { slug: 'tencent/hy4', rated: true, aa: { intelligence: 32, engineering: 38 }, inputPricePerMillion: 0.4, outputPricePerMillion: 1.2 },
      { slug: 'tencent/hy4.1-flash', rated: true, aa: { intelligence: 32, engineering: 35 }, inputPricePerMillion: 0.035, outputPricePerMillion: 0.14 },
      { slug: 'moonshotai/kimi-k3.2-flash', rated: true, aa: { intelligence: 44, engineering: 47, codingAgent: 47 }, inputPricePerMillion: 0.3, outputPricePerMillion: 1.2 },
    ],
  }))
  writeFileSync(join(root, ...DEFAULT_SOURCES.pool), JSON.stringify({
    routes: models.map(model => ({ provider, model })), pool: models.map(id => ({ id })),
  }))
  return root
}

function executor() {
  const state = { cfg: [], rev: 0, runtime: [], audit: [], writes: 0 }
  return {
    state,
    snapshot: () => ({ routes: state.runtime.map(r => ({ ...r })), models: [], defaults: {} }),
    readConfig: () => ({ routes: state.cfg.map(r => ({ ...r })), revision: state.rev }),
    writeConfig: async (routes, revision) => { if (revision !== state.rev) return { ok: false }; state.cfg = routes.map(r => ({ ...r })); state.rev++; return { ok: true } },
    setRoutes: routes => { state.writes++; state.runtime = routes.map(r => ({ ...r })); return { ok: true } },
    clearCooldown: () => ({ ok: true }),
  }
}

test('selfHealRequest reads the live catalog and ratings, and defaults to degraded', () => {
  const root = home()
  const req = selfHealRequest({ home: root, now: Date.parse('2027-01-02T06:01:00Z') })
  assert.equal(req.source.catalog.length, 3)
  assert.equal(req.source.ratings.models.length, 3)
  assert.equal(req.options.quotaAvailable, false)
  assert.equal(readQuotaAvailability(root), false)
})

test('an explicit quota-availability file enables the normal mode', () => {
  const root = home()
  writeFileSync(join(root, ...DEFAULT_SOURCES.quota), JSON.stringify({ available: true }))
  const req = selfHealRequest({ home: root, now: Date.parse('2027-01-02T06:01:00Z') })
  assert.equal(req.options.quotaAvailable, true)
})

test('fresh runway snapshot enters strategy options, while stale/malformed snapshots stay unknown', () => {
  const root = home()
  const sampledAt = Date.parse('2027-01-02T06:00:00Z')
  const models = { 'kimi-k3.2-flash': [{ poolId: 'kimi-month', windowId: 'monthly', unit: 'credits',
    remaining: 100, reserved: 0, resetAt: sampledAt + 60_000, sampledAt, samples: [] }] }
  writeFileSync(join(root, ...DEFAULT_SOURCES.runway), JSON.stringify({ version: 1, sampledAt, applyFactor: false, models }))
  const fresh = selfHealRequest({ home: root, now: sampledAt + 1000 })
  assert.equal(fresh.options.runwayPolicy.enabled, false)
  assert.ok(fresh.options.runwayByModel)
  assert.equal(fresh.options.runwayByModel['kimi-k3.2-flash'][0].poolId, 'kimi-month')
  const stale = selfHealRequest({ home: root, now: sampledAt + 11 * 60_000 })
  assert.deepEqual(stale.options.runwayByModel, {})
  writeFileSync(join(root, ...DEFAULT_SOURCES.runway), '{broken')
  assert.equal(readQuotaRunway(root, DEFAULT_SOURCES, sampledAt + 1000), undefined)
})

test('mountSelfHeal ticks on the 5h cadence, writes the chain once, then stays idempotent', async () => {
  const root = home()
  writeFileSync(join(root, ...DEFAULT_SOURCES.quota), JSON.stringify({ available: true }))
  const ex = executor()
  const service = {
    snapshot: ex.snapshot, readConfig: ex.readConfig, writeConfig: ex.writeConfig,
    setRoutes: ex.setRoutes, clearCooldown: ex.clearCooldown,
  }
  const scheduled = []
  const dispose = mountSelfHeal({ get: () => () => root }, service, {
    intervalMs: 5000, home: root,
    setTimeoutFn: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length },
    clearTimeoutFn: () => {},
  })
  assert.equal(scheduled[0].ms, 0)
  await scheduled[0].fn()
  assert.equal(ex.state.runtime.length, 3)
  assert.equal(ex.state.runtime[0].model, 'hy4std')
  assert.equal(scheduled[1].ms, 5000)
  await scheduled[1].fn()
  assert.equal(ex.state.rev, 1, 'same chain must not write again')
  dispose()
})

test('degraded mode never writes through the self-heal loop', async () => {
  const root = home()
  const ex = executor()
  const service = { snapshot: ex.snapshot, readConfig: ex.readConfig, writeConfig: ex.writeConfig,
    setRoutes: ex.setRoutes, clearCooldown: ex.clearCooldown }
  const scheduled = []
  const dispose = mountSelfHeal({ get: () => () => root }, service, {
    intervalMs: 5000, home: root,
    setTimeoutFn: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length },
    clearTimeoutFn: () => {},
  })
  await scheduled[0].fn()
  assert.equal(ex.state.runtime.length, 0)
  assert.equal(ex.state.rev, 0)
  const auditPath = join(root, 'state', 'company', 'backoff-audit.jsonl')
  assert.ok(!existsSync(auditPath) || readFileSync(auditPath, 'utf8').trim() === '')
  dispose()
})

// 宿主接线必须把 createBackoffService 的 facade 适配成 healTick 需要的 target。
test('mountSelfHeal drives the real backoff service facade, not a raw object', async () => {
  const root = home()
  writeFileSync(join(root, ...DEFAULT_SOURCES.quota), JSON.stringify({ available: true }))
  writeFileSync(join(root, 'state', 'company', 'backoff-writers.json'), JSON.stringify(['local_ai_16570']))
  const ex = executor()
  const ctx = { get: k => k === 'ModelRoundRobinService' ? ex : k === 'dshHomePath' ? () => root : undefined,
    dshHomePath: () => root }
  const chain = ['hy4std', 'hy4.1-flash', 'kimi-k3.2-flash', 'glm-5.3-flash-ioa',
    'gpt-6-luna', 'deepseek-v4.1-flash-ioa', 'mimo-v2.6-pro', 'glm-5.3-flashx-ioa']
  writeFileSync(join(root, ...DEFAULT_SOURCES.pool), JSON.stringify({ routes: chain.map(model => ({ provider, model })) }))
  const now = Date.now()
  const resetAt = now + 100_000
  const quotaWindow = { poolId: 'test-entitlement', windowId: 'monthly', unit: 'credits',
    remaining: 1, reserved: 0, resetAt, sampledAt: now,
    samples: [0, 1, 2].map((i) => ({ poolId: 'test-entitlement', windowId: 'monthly',
      unit: 'credits', resetAt, at: now - 2000 + i * 1000, used: i * 10 })) }
  writeFileSync(join(root, ...DEFAULT_SOURCES.runway), JSON.stringify({ version: 1, sampledAt: now,
    applyFactor: true, models: { 'kimi-k3.2-flash': [quotaWindow] } }))
  const { createBackoffService } = await import('../packages/backoff/host.js')
  const facade = createBackoffService(ctx)
  const scheduled = []
  const dispose = mountSelfHeal(ctx, facade, {
    intervalMs: 5000, home: root,
    setTimeoutFn: (fn, ms) => { scheduled.push({ fn, ms }); return scheduled.length },
    clearTimeoutFn: () => {},
  })
  await scheduled[0].fn()
  assert.equal(ex.state.runtime.length, 3, 'the facade must receive the chain through applyPolicy')
  assert.equal(ex.state.runtime[0].model, 'hy4std')
  const kimi = ex.state.runtime.find(route => route.model === 'kimi-k3.2-flash')
  assert.equal(kimi.strategyScored, true)
  assert.equal(kimi.sustainabilityStatus, 'at-risk')
  assert.ok(kimi.sustainabilityFactor < 1)
  assert.ok(kimi.value * kimi.reliability * kimi.sustainabilityFactor < 1)
  await scheduled[1].fn()
  assert.equal(ex.state.runtime.length, 3, 'same chain must stay idempotent')
  const writesBeforeMetadataRepair = ex.state.writes
  ex.state.runtime = ex.state.runtime.map(({ sustainabilityFactor, sustainabilityStatus, runwayMs, quotaResetAt, quotaWindow, ...route }) => route)
  await scheduled[2].fn()
  assert.equal(ex.state.runtime.length, 3)
  assert.ok(ex.state.writes > writesBeforeMetadataRepair, 'same route order with a missing runway factor must be refreshed')
  assert.ok(ex.state.runtime.find(route => route.model === 'kimi-k3.2-flash').sustainabilityFactor < 1)
  assert.equal(scheduled.length >= 2, true)
  dispose()
})
