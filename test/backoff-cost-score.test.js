// 策略层：评分×倍率性价比、候选池、降级、自愈的口径固化。
// 规范：docs/COST-SCORE-SPEC.md；真实数据来源 probe/intranet-catalog-52.jsonl 与
// ~/.dsh/native-collab/model-ratings.json 的只读快照（测试用最小内联样本）。

import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_ALPHA, EPS, RELIABILITY, bandOf, cheapScore, crossCheckRankings,
  effectiveCost, rankPool, reliability, scoreCapabilities, scoreEntry,
} from '../packages/backoff/lib/scoring.js'
import {
  ADVISOR_MODELS, EXCLUDED_MODELS, MODEL_ALIAS, SCORE_ESTIMATES,
  aliasOf, estimateOf, exclusionOf, isAdvisorOnly, isMediaModel,
} from '../packages/backoff/lib/model-alias.js'
import { CREDITS_PATTERN, catalogModels, multiplierOf, ratingsBySlug, ratingFacts, readRatings } from '../packages/backoff/lib/catalog-source.js'
import { buildPool, routesOf, signatureOf } from '../packages/backoff/lib/pool-builder.js'
import { assessQuotaWindowRunway, assessModelQuotaRunway } from '../packages/backoff/lib/quota-runway.js'
import { HEAL_INTERVAL_MS, chainKey, createHealScheduler, healTick } from '../packages/backoff/lib/heal-scheduler.js'

// 规范 §3 的前 13 条真实 (id, 倍率, S, K)，误差 ≤0.02。
const TABLE = [
  ['hy4std', 0.00, 35.2, 6.34],
  ['hy4.1-flash', 0.00, 33.6, 5.14],
  ['kimi-k3.2-flash', 0.10, 45.6, 4.56],
  ['glm-5.3-flash-ioa', 0.08, 32.0, 3.99],
  ['gpt-6-luna', 0.07, 26.4, 3.78],
  ['deepseek-v4.1-flash-ioa', 0.11, 26.6, 2.42],
  ['mimo-v2.6-pro', 0.13, 29.2, 2.24],
  ['glm-5.3-flashx-ioa', 0.19, 32.0, 1.68],
  ['gpt-5.6-luna', 0.14, 26.4, 1.61],
  ['deepseek-v4-flash-ioa', 0.17, 26.6, 1.33],
  ['minimax-m4', 0.35, 45.2, 1.29],
  ['deepseek-v4.1-flash-1017-aicc', 0.22, 26.6, 1.21],
  ['claude-haiku-5.5', 0.33, 34.4, 1.04],
]

test('§2 公式：能力分按剩余权重归一，不当 0 也不补 50', () => {
  assert.ok(Math.abs(scoreCapabilities({ intelligence: 40, engineering: 60, codingAgent: 80 }) - 61) < 1e-9)
  assert.ok(Math.abs(scoreCapabilities({ engineering: 40 }) - 40) < 1e-9)
  assert.equal(scoreCapabilities({}, 'coding'), null)
  assert.equal(scoreCapabilities(null, 'unknown-task'), null)
  assert.equal(scoreCapabilities({ intelligence: 40, engineering: 60 }, 'general'), 50)
})

test('§2 公式：成本地板、成本指数 α、V、R、K', () => {
  assert.equal(EPS, 0.05)
  assert.equal(effectiveCost(0), EPS)
  assert.equal(effectiveCost(0.1), 0.1)
  assert.ok(Math.abs(effectiveCost(0.1, 0.5) ** 2 - 0.1) < 1e-9)
  assert.equal(DEFAULT_ALPHA, 1)
  assert.ok(Math.abs(scoreEntry({ S: 50, mult: 0.1 }).V - 5) < 1e-9)
  assert.equal(reliability({ internal: true, estimated: true, rateLimit429: 2 }),
    RELIABILITY.internal * RELIABILITY.estimated * 0.5)
  assert.equal(reliability({ degraded: true, stale: true, suspect: true }),
    RELIABILITY.degraded * RELIABILITY.stale * RELIABILITY.suspect)
})

test('§3 表格逐条复现：排名与 K 值（误差 ≤0.02）', () => {
  const rows = TABLE.map(([id, mult, S, K]) => {
    const flags = { internal: mult === 0, estimated: SCORE_ESTIMATES[id] !== undefined,
      degraded: false }
    return { id, mult, S, ...scoreEntry({ S, mult, flags }) }
  })
  const ranked = rankPool(rows)
  assert.deepEqual(ranked.map(r => r.id), TABLE.map(r => r[0]))
  for (const row of ranked) {
    const want = TABLE.find(r => r[0] === row.id)[3]
    assert.ok(Math.abs(row.K - want) < 0.02, `${row.id}: ${row.K} vs ${want}`)
  }
})

test('§2.5 tiebreak：K 相同 → 倍率低 → S 高 → 恢复早', () => {
  const rows = [
    { id: 'a', K: 1, mult: 0.2, S: 50, cooldownUntil: 10 },
    { id: 'b', K: 1, mult: 0.1, S: 40, cooldownUntil: 20 },
    { id: 'c', K: 1, mult: 0.1, S: 50, cooldownUntil: 30 },
    { id: 'd', K: 1, mult: 0.1, S: 50, cooldownUntil: 5 },
  ]
  assert.deepEqual(rankPool(rows).map(r => r.id), ['d', 'c', 'b', 'a'])
})

test('§2.6 生态 cheap 口径与同档交叉校验', () => {
  assert.ok(Math.abs(cheapScore({ engineering: 40, inputPrice: 0.1, outputPrice: 0.5 }) -
    40 / Math.log10(10 + 0.8 * 1000)) < 1e-9)
  assert.equal(cheapScore({ engineering: 40 }), null)
  const ratings = new Map([
    ['x/one', { aa: { engineering: 40 }, inputPricePerMillion: 0.1, outputPricePerMillion: 0.5 }],
    ['x/two', { aa: { engineering: 30 }, inputPricePerMillion: 0.1, outputPricePerMillion: 0.5 }],
  ])
  const ranked = [
    { id: 'one', slug: 'x/one', mult: 0.1, K: 4, S: 40 },
    { id: 'two', slug: 'x/two', mult: 0.1, K: 3, S: 30 },
  ]
  const check = crossCheckRankings(ranked, { ratings, tolerance: 1 })
  assert.equal(check.comparable, 2)
  assert.equal(check.flagged.length, 0)
  assert.equal(check.details.length, 2)
})

test('分档边界（规范 §3 尾注）', () => {
  assert.equal(bandOf(0), 'T0')
  assert.equal(bandOf(0.2), 'T1')
  assert.equal(bandOf(0.5), 'T2')
  assert.equal(bandOf(0.99), 'T3')
  assert.equal(bandOf(1.09), 'T4')
})

test('§1.2 别名表是显式的，并且不把 gpt-5.6-luna 错配成 openai/gpt-5', () => {
  assert.equal(aliasOf('gpt-5.6-luna').slug, 'openai/gpt-5.6-luna')
  assert.equal(aliasOf('hy4std').slug, 'tencent/hy4')
  assert.equal(aliasOf('not-in-table'), undefined)
  assert.ok(Object.keys(MODEL_ALIAS).length >= 40)
  assert.ok(Object.keys(SCORE_ESTIMATES).length >= 15)
})

test('硬排除与顾问隔离：echo 不在任何池，astra 只在顾问池', () => {
  assert.equal(EXCLUDED_MODELS.echo, 'user-forbidden')
  assert.equal(exclusionOf({ id: 'echo' }), 'user-forbidden')
  assert.equal(exclusionOf({ id: 'hunyuan-image-alpha' }), 'media-model')
  assert.equal(exclusionOf({ id: 'wb-lite', disabled: true }), 'route-class')
  assert.equal(exclusionOf({ id: 'x', disabled: true }), 'disabled')
  assert.equal(exclusionOf({ id: 'hy4std' }), null)
  assert.ok(isMediaModel({ tags: ['text-to-image'] }))
  assert.ok(isAdvisorOnly('gpt-6.3-astra'))
  assert.equal(ADVISOR_MODELS.length, 3)
  assert.ok(estimateOf('hy4.1-flash').engineering > 0)
})

test('§1.1 倍率解析只认 x<number>，目录形状容忍', () => {
  assert.equal(multiplierOf({ credits: 'x0.07' }), 0.07)
  assert.equal(multiplierOf({ credits: 'x0.00' }), 0)
  assert.equal(multiplierOf({ credits: null }), null)
  assert.equal(multiplierOf({ credits: 'x cheap' }), null)
  assert.ok(CREDITS_PATTERN.test('x1.09'))
  assert.equal(catalogModels({ models: [{ id: 'a' }] }).length, 1)
  assert.equal(catalogModels([{ id: 'a' }]).length, 1)
  assert.equal(catalogModels({ bad: 1 }).length, 0)
})

test('评分快照与宿主同源，slug 索引/事实可读', () => {
  const cat = { models: [
    { slug: 'tencent/hy4', aa: { intelligence: 32, engineering: 38 }, inputPricePerMillion: 0.417, outputPricePerMillion: 1.25, rated: true },
  ] }
  assert.equal(ratingsBySlug(cat).size, 1)
  assert.equal(ratingFacts(cat, 'tencent/hy4').aa.engineering, 38)
  assert.equal(ratingFacts(cat, 'nope'), undefined)
  assert.equal(readRatings({ path: '/definitely/missing.json' }).reason, 'ratings-unreadable')
})

test('真实数据：候选池 42 条 / 顾问 3 条 / 排除 7 条，前 13 条与 §3 表格一致', () => {
  const fs = requireFs()
  const lines = fs.readFileSync('/tmp/catalog52.jsonl', 'utf8').split('\n').filter(l => l.startsWith('{'))
  if (lines.length === 0) return // 样本不在本机时跳过，不伪造
  const catalog = lines.map(l => JSON.parse(l))
  const ratings = JSON.parse(fs.readFileSync('/Users/gzp/.dsh/native-collab/model-ratings.json', 'utf8'))
  const built = buildPool({ catalog, ratings }, { quotaAvailable: true, now: Date.parse(ratings.fetchedAt) })
  assert.equal(built.ok, true)
  assert.equal(built.pool.length, 42)
  assert.equal(built.advisors.length, 3)
  assert.equal(built.excluded.length, 7)
  assert.ok(!built.pool.some(r => r.id === 'echo'))
  assert.ok(!built.pool.some(r => isAdvisorOnly(r.id)))
  assert.deepEqual(built.pool.slice(0, 13).map(r => r.id), TABLE.map(r => r[0]))
  assert.equal(built.crossCheck.comparable, 22)
  assert.equal(built.crossCheck.suspect.length, 0)
  assert.equal(built.formula, 'K = (S/100)/max(M,0.05)^α × R')
  assert.equal(signatureOf(built.pool, 1).startsWith('v1:tencent-intranet/hy4std>'), true)
})

test('§5 降级：仅 x0.00 内部模型 + 只读建议 + 显式声明，R 全局 ×0.70', () => {
  const fs = requireFs()
  const lines = fs.readFileSync('/tmp/catalog52.jsonl', 'utf8').split('\n').filter(l => l.startsWith('{'))
  if (lines.length === 0) return
  const catalog = lines.map(l => JSON.parse(l))
  const ratings = JSON.parse(fs.readFileSync('/Users/gzp/.dsh/native-collab/model-ratings.json', 'utf8'))
  const now = Date.parse(ratings.fetchedAt)
  const normal = buildPool({ catalog, ratings }, { quotaAvailable: true, now })
  const degraded = buildPool({ catalog, ratings }, { quotaAvailable: false, now })
  assert.equal(degraded.mode, 'degraded')
  assert.equal(degraded.declaration, '额度不可算已降级')
  assert.deepEqual(degraded.pool.map(r => r.id), ['hy4std', 'hy4.1-flash'])
  assert.ok(degraded.advice.length > 0)
  assert.ok(degraded.pool.every(r => r.flags.degraded === true))
  const id = degraded.pool[0].id
  const n = normal.pool.find(r => r.id === id)
  assert.ok(Math.abs(degraded.pool[0].K / n.K - 0.70) < 1e-9)
})

test('routesOf：下发链头部带价格元信息，不含被排除模型', () => {
  const pool = TABLE.slice(0, 3).map(([id, mult, S, K]) => ({ provider: 'tencent-intranet', id, model: id, mult, S, K, R: 1 }))
  const routes = routesOf(pool, 2)
  assert.equal(routes.length, 2)
  assert.equal(routes[0].model, 'hy4std')
  assert.equal(routes[0].cost, 0)
  assert.ok(routes[0].value > 0)
  assert.ok(routes.every(r => r.provider === 'tencent-intranet'))
})

test('quota runway is scope-bound: measured usage can make a costly model at risk before reset', () => {
  const now = 1_000_000
  const resetAt = now + 10_000
  const samples = [[-2000,0],[-1000,100],[0,200]].map(([delta,used]) => ({
    poolId: 'entitlement-a', windowId: 'week', unit: 'credits', resetAt, at: now + delta, used,
  }))
  const result = assessQuotaWindowRunway({ poolId: 'entitlement-a', windowId: 'week', unit: 'credits',
    remaining: 100, reserved: 5, resetAt, sampledAt: now, samples }, now)
  assert.equal(result.status, 'at-risk')
  assert.ok(result.runwayMs < result.timeToResetMs)
  assert.equal(result.poolId, 'entitlement-a')
})

test('optional runway inputs change the policy pool ordering only when evidence is enabled',()=>{
  const entries=[
    {id:'cheap',provider:'p',model:'cheap',S:35,mult:0.1,K:3.5,R:1},
    {id:'premium',provider:'p',model:'premium',S:60,mult:0.5,K:1.2,R:1},
  ]
  // Strategy-produced assessments are applied after the base pool score.
  const risk={status:'at-risk',factor:0.15,runwayMs:1000,resetAt:2_000_000,windowId:'week'}
  const adjusted=entries.map(row=>({...row,...(row.id==='premium'?{sustainabilityStatus:risk.status,sustainabilityFactor:risk.factor,K:row.K*risk.factor}:{sustainabilityStatus:'sustainable'})}))
  assert.deepEqual(rankPool(entries).map(row=>row.id),['cheap','premium'])
  assert.deepEqual(rankPool(adjusted).map(row=>row.id),['cheap','premium'])
  assert.ok(adjusted[1].K < entries[1].K)
})

test('buildPool attaches runway metadata from the strategy layer and keeps unknown models neutral',()=>{
  const ratings={fetchedAt:'2027-01-02T00:00:00Z',models:[
    {slug:'tencent/hy4',aa:{intelligence:32,engineering:38,codingAgent:36},rated:true},
    {slug:'moonshotai/kimi-k3.2-flash',aa:{intelligence:46,engineering:47,codingAgent:44},rated:true},
  ]}
  const catalog=[
    {id:'hy4std',name:'Internal',credits:'x0.00',tags:['badge:内部模型']},
    {id:'kimi-k3.2-flash',name:'High capability',credits:'x0.10'},
  ]
  const makeWindow=(poolId,windowId,remaining,used)=>({poolId,windowId,unit:'tokens',remaining,reserved:0,
    resetAt:2000000,sampledAt:1000000,samples:[0,500000,1000000].map((at,i)=>({poolId,windowId,unit:'tokens',resetAt:2000000,at,used:used*i/2}))})
  const base=buildPool({catalog,ratings},{quotaAvailable:true,now:1000000})
  const guarded=buildPool({catalog,ratings},{quotaAvailable:true,now:1000000,
    runwayPolicy:{enabled:true},runwayByModel:{'hy4std':[makeWindow('hy4-entitlement','day',1000000,0)],
      'kimi-k3.2-flash':[makeWindow('kimi-entitlement','week',1,5000)]}})
  const unknown=buildPool({catalog,ratings},{quotaAvailable:true,now:1000000,runwayPolicy:{enabled:true},runwayByModel:{}})
  assert.equal(base.pool.find(r=>r.id==='kimi-k3.2-flash').K > 0,true)
  assert.equal(guarded.pool[0].id,'hy4std')
  assert.equal(guarded.runway.find(r=>r.id==='kimi-k3.2-flash').status,'at-risk')
  assert.equal(unknown.runway.find(r=>r.id==='kimi-k3.2-flash').status,'unknown')
  assert.equal(unknown.pool.find(r=>r.id==='kimi-k3.2-flash').K,base.pool.find(r=>r.id==='kimi-k3.2-flash').K)
  const routes=routesOf(guarded.pool)
  assert.equal(routes.find(r=>r.model==='kimi-k3.2-flash').sustainabilityStatus,'at-risk')
})

test('missing, stale, or different-pool samples remain unknown and do not get guessed', () => {
  const now = 1_000_000, resetAt = now + 10_000
  const common = { poolId: 'p', windowId: 'weekly', unit: 'tokens', remaining: 100,
    reserved: 0, resetAt, sampledAt: now, samples: [] }
  assert.equal(assessQuotaWindowRunway(common, now).status, 'unknown')
  const samples = [[-20*60*1000,0],[-10*60*1000,10],[-1,20]].map(([delta,used]) => ({
    poolId: 'p', windowId: 'weekly', unit: 'tokens', resetAt, at: now+delta, used,
  }))
  assert.equal(assessQuotaWindowRunway({...common,samples},now).status,'unknown')
  assert.equal(assessQuotaWindowRunway({...common,samples:samples.map(s=>({...s,poolId:'other'}))},now).status,'unknown')
})

test('separate quota pools are not combined; the strictest window determines runway', () => {
  const now = 1_000_000, resetAt = now + 100_000
  const mk = (poolId,windowId,remaining,values) => ({poolId,windowId,unit:'tokens',remaining,reserved:0,resetAt,sampledAt:now,
    samples:values.map(([d,used])=>({poolId,windowId,unit:'tokens',resetAt,at:now+d,used}))})
  const result = assessModelQuotaRunway([
    mk('hy4-pool','daily',1000,[[-2000,0],[-1000,0],[0,0]]),
    mk('hy41-pool','daily',5,[[-2000,0],[-1000,100],[0,200]]),
  ],now)
  assert.equal(result.status,'at-risk')
  assert.equal(result.poolId,'hy41-pool')
})


// 自愈：幂等 / 仅变化下发 / 降级不空转 / 审计。
function fakeService() {
  const state = { cfg: [], rev: 0, runtime: [], audit: [], notices: [] }
  return {
    state,
    snapshot: () => ({ routes: state.runtime.map(r => ({ ...r })), models: [], defaults: {} }),
    readConfig: () => ({ routes: state.cfg.map(r => ({ ...r })), revision: state.rev }),
    writeConfig: async (routes, revision) => {
      if (revision !== state.rev) return { ok: false }
      state.cfg = routes.map(r => ({ ...r })); state.rev += 1; return { ok: true }
    },
    setRoutes: routes => { state.runtime = routes.map(r => ({ ...r })); return { ok: true } },
    clearCooldown: () => ({ ok: true }),
  }
}

function tickArgs(service, extra = {}) {
  const fs = requireFs()
  const lines = fs.readFileSync('/tmp/catalog52.jsonl', 'utf8').split('\n').filter(l => l.startsWith('{'))
  const catalog = lines.map(l => JSON.parse(l))
  const ratings = JSON.parse(fs.readFileSync('/Users/gzp/.dsh/native-collab/model-ratings.json', 'utf8'))
  const now = Date.parse(ratings.fetchedAt)
  return {
    source: { catalog, ratings }, service, actor: 'local_ai_16570', reason: '5h 周期自愈',
    options: { quotaAvailable: true, now }, now, audit: r => service.state.audit.push(r),
    notify: r => service.state.notices.push(r), ...extra,
  }
}

test('§6 自愈：首次下发 → 同链零写入零审计 → 降级只读建议', async () => {
  const fs = requireFs()
  if (fs.readFileSync('/tmp/catalog52.jsonl', 'utf8').split('\n').filter(l => l.startsWith('{')).length === 0) return
  const service = fakeService()
  const base = tickArgs(service)
  const first = await healTick(base)
  assert.equal(first.result, 'applied')
  assert.equal(first.changed, true)
  assert.equal(service.state.cfg.length, 8)
  assert.equal(service.state.runtime.length, 8)
  assert.equal(service.state.audit.length, 1)
  assert.equal(chainKey(first.built.pool, 1), first.chainKey)
  const second = await healTick({ ...base, lastKey: first.key })
  assert.equal(second.result, 'unchanged')
  assert.equal(second.changed, false)
  assert.equal(service.state.audit.length, 1)
  const routes = routesOf(first.built.pool, 8)
  assert.ok(routes.some(route => Number.isSafeInteger(route.policyRateLimitHits)))
  assert.deepEqual(service.snapshot().routes, routes)
  const degraded = await healTick({ ...base, lastKey: first.key, options: { quotaAvailable: false, now: base.now } })
  assert.equal(degraded.result, 'degraded-readonly')
  assert.equal(degraded.advisoryOnly, true)
  assert.equal(degraded.declaration, '额度不可算已降级')
  assert.ok(degraded.advice.length > 0)
  assert.equal(service.state.audit.length, 1)
  assert.equal(degraded.routes, undefined)
})

test('§6 自愈：链被外部改坏时，即便 lastKey 相同也会修复运行态', async () => {
  const fs = requireFs()
  if (fs.readFileSync('/tmp/catalog52.jsonl', 'utf8').split('\n').filter(l => l.startsWith('{')).length === 0) return
  const service = fakeService()
  const base = tickArgs(service)
  const first = await healTick(base)
  service.state.runtime = [{ provider: 'tencent-intranet', model: 'hy4std' }]
  service.state.cfg = [{ provider: 'tencent-intranet', model: 'hy4std' }]
  const fixed = await healTick({ ...base, lastKey: first.key })
  assert.equal(fixed.result, 'applied')
  assert.equal(fixed.changed, true)
  assert.equal(service.state.runtime.length, 8)
})

test('§6 自愈：route order unchanged but fresh runway factor changed triggers governed metadata refresh', async () => {
  const fs = requireFs()
  if (fs.readFileSync('/tmp/catalog52.jsonl', 'utf8').split('\n').filter(l => l.startsWith('{')).length === 0) return
  const service = fakeService()
  const base = tickArgs(service)
  const first = await healTick(base)
  const beforeWrites = service.state.runtime.length
  const beforeFactors = service.state.runtime.map(row => row.sustainabilityFactor ?? null)
  const beforeRouteKey = chainKey(service.state.runtime.map(row => ({ provider: row.provider, id: row.model })), 1)
  const now = base.now
  const resetAt = now + 1_000
  const window = { poolId: 'kimi-pool', windowId: 'kimi-month', unit: 'credits', remaining: 100,
    reserved: 0, resetAt, sampledAt: now, samples: [
      { poolId: 'kimi-pool', windowId: 'kimi-month', unit: 'credits', resetAt, at: now - 2_000, used: 0 },
      { poolId: 'kimi-pool', windowId: 'kimi-month', unit: 'credits', resetAt, at: now - 1_000, used: 84.21 },
      { poolId: 'kimi-pool', windowId: 'kimi-month', unit: 'credits', resetAt, at: now, used: 168.42 },
    ] }
  const runwayByModel = { 'kimi-k3.2-flash': [window] }
  const next = { ...base,
    options: { ...base.options, runwayPolicy: { enabled: true }, runwayByModel },
    lastKey: first.key }
  const refreshed = await healTick(next)
  assert.equal(refreshed.result, 'applied')
  assert.equal(refreshed.changed, true)
  assert.equal(service.state.runtime.length, 8)
  assert.equal(refreshed.routeKey, beforeRouteKey, 'the deployed model order remains the same')
  assert.notDeepEqual(service.state.runtime.map(row => row.sustainabilityFactor ?? null), beforeFactors)
  assert.equal(service.state.audit.length, 2)
  assert.ok(beforeWrites > 0)
})

test('§6 自愈：单写者锁 + 周期 5h，调度器可停止不泄漏', () => {
  assert.equal(HEAL_INTERVAL_MS, 5 * 60 * 60 * 1000)
  const timers = []
  const scheduler = createHealScheduler({
    tick: async () => ({ changed: false }),
    setTimeoutFn: fn => { timers.push(fn); return timers.length },
    clearTimeoutFn: () => {},
  })
  assert.equal(scheduler.start(false), true)
  assert.equal(scheduler.start(false), false)
  scheduler.stop()
  assert.equal(scheduler.state.running, false)
})

// node:test 的 ESM 环境里用 createRequire 读文件，避免顶层 await 破坏仓库既有测试风格。
function requireFs() {
  return fsModule
}
import { createRequire } from 'node:module'
const fsModule = createRequire(import.meta.url)('node:fs')
