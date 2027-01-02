// 预算部「持续自愈」调度：周期重算 → 仅链变化才下发 → 幂等/回滚/审计。
//
// 规范 §6：周期 5h 重算；幂等键 = hash(sorted chain + policy version)；
// 每次下发前读回 → 差异比对 → 写入 → 回读校验 → 不符自动回滚 + 告警；
// 单写者锁由 applyPolicy 提供；审计 JSONL 由 applyPolicy/host 写入。
// 降级模式（额度不可算）不自愈下发，只出只读建议与声明。

import { buildPool, routesOf, signatureOf } from './pool-builder.js'
import { applyPolicy, MAX_ROUTES } from '../index.js'

/** 自愈周期：5 小时（与预算部用量核算同频）。 */
export const HEAL_INTERVAL_MS = 5 * 60 * 60 * 1000

/** 有序链 + 策略版本的稳定幂等键（FNV-1a 32bit，纯函数）。 */
export function chainKey(pool, policyVersion = 1) {
  const signature = signatureOf(pool, policyVersion)
  let hash = 0x811c9dc5
  for (let i = 0; i < signature.length; i += 1) {
    hash ^= signature.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return `fnv1a-${hash.toString(16).padStart(8, '0')}:${signature.length}`
}

/**
 * 一次自愈 tick（纯决策 + 注入式写入，不自己起定时器/读文件）。
 *
 * @param {object} request - {source, service, actor, reason, options?, now?, audit?, lastKey?,
 *   policyVersion?, limit?, lock?, target?, notify?}
 * @returns {Promise<object>} tick 结果（含 changed/chainKey/audit 记录）。
 */
export async function healTick(request = {}) {
  const { service, actor, reason, now, audit, notify } = request
  const at = Number.isSafeInteger(now) ? now : Date.now()
  const options = { ...(request.options ?? {}), now: at }
  const built = buildPool(request.source ?? {}, options)
  const record = {
    action: 'heal', at, actor: String(actor ?? ''), reason: String(reason ?? ''),
    mode: built.mode, degraded: built.degraded === true,
    declaration: built.declaration ?? null,
    chainKey: null, changed: false,
  }
  if (!built.ok) {
    record.result = 'pool-unavailable'
    record.advisoryOnly = true
    try { notify?.(record) } catch { /* 通报失败不改变结果 */ }
    return { ok: false, reason: built.reason, ...record, built }
  }
  const key = chainKey(built.pool, request.policyVersion)
  const routes = routesOf(built.pool, Math.min(MAX_ROUTES, request.limit ?? MAX_ROUTES))
  // 实际下发的是链的头部（MAX_ROUTES 条），运行态幂等键按这段算。
  const routeKey = chainKey(routes.map(row => ({ provider: row.provider, id: row.model })), request.policyVersion)
  const metadataSignature = routeMetadata(routes)
  record.chainKey = key
  record.routeKey = routeKey
  record.poolSize = built.pool.length
  record.excluded = built.excluded.map(row => row.id)
  record.suspect = built.crossCheck?.suspect ?? []
  record.alpha = built.alpha
  record.ratingsStale = built.ratingsStale === true

  // 降级：不自愈下发，只读建议 + 显式声明。
  if (built.degraded) {
    record.result = 'degraded-readonly'
    record.advisoryOnly = true
    record.advice = built.advice.map(row => row.id)
    try { notify?.(record) } catch { /* 同上 */ }
    return { ok: true, changed: false, ...record, built }
  }
  // 同链：零写入、零审计噪声。
  // 幂等以「实际生效的链」为准：lastKey 只作为快速短路，
  // 运行态链不同时仍要走一次受控写入（applyPolicy 内部再做写前读回）。
  const live = readLiveChain(service)
  if (request.lastKey === key && live === routeKey &&
      readLiveMetadata(service) === metadataSignature) {
    record.result = 'unchanged'
    return { ok: true, changed: false, ...record, built }
  }
  record.routes = routes.map(row => `${row.provider}/${row.model}`)
  // 白名单直接由本次实算的候选池派生：目录里真有、且没被排除/顾问隔离的
  // 模型才允许下发，避免执行器把错 id 静默路由到空处。
  const catalog = { [built.provider]: built.pool.map(row => row.id) }
  const outcome = await applyPolicy(service, {
    policy: { routes }, actor, reason, now: at, audit,
    lock: request.lock, target: request.target,
    options: { providers: [built.provider], catalog },
  })
  record.result = outcome.ok ? (outcome.changed ? 'applied' : 'unchanged') : outcome.reason
  record.changed = outcome.changed === true
  record.rolledBack = outcome.rolledBack === true
  const final = { ok: outcome.ok, changed: record.changed, ...record, outcome, built, key }
  try { notify?.(final) } catch { /* 同上 */ }
  return final
}

/** 读运行态链并算它的幂等键；读不到返回 null。 */
function readLiveChain(service) {
  let raw
  try { raw = service?.snapshot?.() } catch { return null }
  const routes = Array.isArray(raw?.routes) ? raw.routes : []
  const chain = routes.filter(row => row && typeof row.provider === 'string' && typeof row.model === 'string')
    .map(row => ({ provider: row.provider, id: row.model }))
  return chainKey(chain, 1)
}

function readLiveMetadata(service) {
  try {
    const rows = service?.snapshot?.()?.routes
    if (!Array.isArray(rows)) return null
    return routeMetadata(rows)
  } catch { return null }
}

function routeMetadata(rows) {
  return JSON.stringify((Array.isArray(rows) ? rows : []).map(row => ({
      provider: row.provider, model: row.model, score: row.score, cost: row.cost, value: row.value, policyRateLimitHits: row.policyRateLimitHits,
      reliability: row.reliability, estimated: row.estimated, internal: row.internal, unrated: row.unrated,
      strategyScored: row.strategyScored,
      sustainabilityFactor: row.sustainabilityFactor, sustainabilityStatus: row.sustainabilityStatus,
      runwayMs: row.runwayMs, quotaResetAt: row.quotaResetAt, quotaWindow: row.quotaWindow,
    })))
}

/**
 * 造一个周期调度器（注入 clock，便于测试；不自己 setInterval 以免宿主退出后泄漏）。
 *
 * @param {object} options - {tick: () => Promise<object>, intervalMs?, now?, setTimeoutFn?, clearTimeoutFn?}
 * @returns {{start, stop, state}} 控制器。
 */
export function createHealScheduler(options = {}) {
  const interval = Number.isFinite(options.intervalMs) ? options.intervalMs : HEAL_INTERVAL_MS
  const setTimer = options.setTimeoutFn ?? setTimeout
  const clearTimer = options.clearTimeoutFn ?? clearTimeout
  const state = { running: false, timer: undefined, ticks: 0, lastKey: undefined, lastResult: undefined }
  const run = async () => {
    if (!state.running) return
    state.ticks += 1
    try {
      const result = await options.tick?.({ lastKey: state.lastKey })
      state.lastResult = result
      if (result?.changed === true && result?.key) state.lastKey = result.key
    } finally {
      if (state.running) state.timer = setTimer(run, interval)
    }
  }
  return {
    state,
    start(immediate = true) {
      if (state.running) return false
      state.running = true
      if (immediate) setTimer(run, 0)
      else state.timer = setTimer(run, interval)
      return true
    },
    stop() {
      state.running = false
      if (state.timer !== undefined) clearTimer(state.timer)
      state.timer = undefined
    },
  }
}
