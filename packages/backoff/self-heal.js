// 预算部持续自愈的宿主接线：5h 同频重算 → 仅链变化才下发 → 审计。
//
// 规范 §6：周期与用量核算同频；幂等键 = hash(有序链 + 策略版本)；
// 下发走 applyPolicy（单写者锁、写前读回、写后核对、不符回滚、审计 JSONL）；
// 降级模式（额度不可算）不下发、不空转，只发只读建议与声明。

import { readFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { routesOf } from './lib/pool-builder.js'
import { healTick, HEAL_INTERVAL_MS, chainKey } from './lib/heal-scheduler.js'
import { writeAudit } from './host.js'

/** 默认 5 小时；可由 options 覆盖便于测试。 */
export const DEFAULT_SELF_HEAL_INTERVAL_MS = HEAL_INTERVAL_MS

/** 目录/评分/额度数据的默认落盘位置（相对 DSH home）。 */
export const DEFAULT_SOURCES = Object.freeze({
  catalog: ['state', 'company', 'intranet-catalog.jsonl'],
  ratings: ['native-collab', 'model-ratings.json'],
  pool: ['state', 'company', 'backoff-pool.v1.json'],
  quota: ['state', 'company', 'quota-availability.json'],
})

/** 把 jsonl 或 JSON 数组读成目录数据；读不到返回 undefined。 */
function readCatalog(path) {
  let text
  try { text = readFileSync(path, 'utf8') } catch { return undefined }
  const lines = text.split('\n').map(line => line.trim()).filter(Boolean)
  if (lines.length === 0) return undefined
  const rows = []
  for (const line of lines) {
    if (!line.startsWith('{')) continue
    try { rows.push(JSON.parse(line)) } catch { /* 跳过坏行，不猜 */ }
  }
  return rows.length > 0 ? rows : undefined
}

/**
 * 额度是否可算：只在预算部明确写了 `available=true` 的可信企业积分数据时
 * 解除降级。规范 §5「防止预算部门没有额度计算」：拿不到额度就收缩到
 * x0.00 内部模型 + 只读建议，绝不凭其它来源（如 ChatGPT 订阅周窗）猜额度。
 * 预算部拿到企业积分池用量后写 `state/company/quota-availability.json`：
 * `{"available":true,"source":"...","observedAt":<epoch>,"windowId":"..."}`。
 */
export function readQuotaAvailability(home, paths = DEFAULT_SOURCES) {
  const file = join(home, ...paths.quota)
  if (!existsSync(file)) return false
  try {
    const data = JSON.parse(readFileSync(file, 'utf8'))
    return data?.available === true
  } catch { return false }
}

/**
 * 造一次 tick 的输入（只读，不写盘）。
 *
 * @param {object} options - {home, paths, now, quotaAvailable}
 * @returns {object} healTick 的 request 基础字段（service 由宿主注入）。
 */
export function selfHealRequest(options = {}) {
  const home = options.home ?? ''
  const paths = options.paths ?? DEFAULT_SOURCES
  const now = options.now ?? Date.now()
  const catalog = readCatalog(join(home, ...paths.catalog))
  const ratingsPath = join(home, ...paths.ratings)
  const poolPath = join(home, ...paths.pool)
  let pool
  try { pool = JSON.parse(readFileSync(poolPath, 'utf8')) } catch { pool = undefined }
  // 目录/评分齐备时按实时数据重算；缺任一份就退回已落盘的策略池（仍按 K 排序核对）。
  let source
  if (catalog) {
    source = { catalog, ratings: (() => {
      try { return JSON.parse(readFileSync(ratingsPath, 'utf8')) } catch { return undefined }
    })() }
  }
  const quotaAvailable = options.quotaAvailable === true ||
    (options.quotaAvailable === undefined && readQuotaAvailability(home, paths))
  // 目录/评分缺任一份时不猜数据：用已落盘策略池的 routes 作只读源，
  // 让 healTick 走降级判定；评分不可读时 buildPool 会返回 ratings-unavailable。
  return {
    source: source?.ratings ? source : { catalog: [], ratings: pool?.ratings },
    options: { quotaAvailable, now },
    now,
    actor: options.actor ?? 'budget-self-heal',
    reason: options.reason ?? '5h 同频自愈重算',
    audit: options.audit ?? (() => {}),
    notify: options.notify ?? (() => {}),
  }
}

/**
 * 挂到宿主 Cordis effect 上的自愈循环。
 *
 * @param {object} ctx - Host context（需要 interval / get('dshHomePath')）。
 * @param {object} service - createBackoffService 返回的受控写入 service。
 * @param {object} [options] - {intervalMs, home, paths, setTimeoutFn, clearTimeoutFn, now, quotaAvailable}
 * @returns {() => void} disposer。
 */
export function mountSelfHeal(ctx, service, options = {}) {
  const intervalMs = Number.isFinite(options.intervalMs) ? options.intervalMs : DEFAULT_SELF_HEAL_INTERVAL_MS
  const home = options.home ?? (() => {
    try { return ctx?.get?.('dshHomePath')?.() } catch { return undefined }
  })() ?? ''
  const paths = options.paths ?? DEFAULT_SOURCES
  let lastKey
  let stopped = false
  let timer
  const setTimer = options.setTimeoutFn ?? ((fn, ms) => setTimeout(fn, ms))
  const clearTimer = options.clearTimeoutFn ?? (id => clearTimeout(id))
  const audit = record => writeAudit(ctx, record)
  const tick = async () => {
    if (stopped) return
    try {
      const base = selfHealRequest({ home, paths, now: options.now?.() ?? Date.now(), quotaAvailable: options.quotaAvailable })
      const result = await healTick({ ...base, service, lastKey, audit })
      if (result?.key) lastKey = result.key
    } catch { /* 单次失败不终止循环，下次同频重试 */ }
    if (!stopped) timer = setTimer(tick, intervalMs)
  }
  timer = setTimer(tick, options.startImmediately === false ? intervalMs : 0)
  return () => {
    stopped = true
    if (timer !== undefined) clearTimer(timer)
  }
}

export { routesOf, chainKey }
