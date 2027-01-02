// 策略层：由「内网倍率目录 + AA 评分快照」生成有序候选池。
//
// 规范 docs/COST-SCORE-SPEC.md：
//   S = 加权能力分；C = max(M, EPS)^α；V = (S/100)/C；R = 乘法可靠性；K = V×R
//   排序 K 降序；并列 → 倍率低 → S 高 → 恢复早
// 额度不可算 → 降级模式：池收缩为仅 x0.00 内部模型 + 全局 R×0.70 +
// 只读建议 + 显式声明「额度不可算已降级」。

import {
  DEFAULT_ALPHA, bandOf, crossCheckRankings, rankPool, scoreCapabilities,
  scoreEntry,
} from './scoring.js'
import {
  SCORE_ESTIMATES, aliasOf, estimateOf, exclusionOf, isAdvisorOnly,
} from './model-alias.js'
import { multiplierOf, catalogModels, ratingFacts, readRatings } from './catalog-source.js'
import { assessModelQuotaRunway, DEFAULT_RUNWAY_POLICY } from './quota-runway.js'

/** 默认 provider：腾讯内网（倍率用积分口径，可直接横比）。 */
export const DEFAULT_PROVIDER = 'tencent-intranet'

/** 只读建议清单的最大长度（不进自动池，只给人看）。 */
export const ADVICE_LIMIT = 8

/** 内部模型判定（x0.00 + 徽章「内部模型」）。 */
function isInternal(entry, mult) {
  if (mult !== 0) return false
  const tags = Array.isArray(entry?.tags) ? entry.tags : []
  return tags.some(tag => String(tag).includes('内部模型'))
}

/** 目录条目 → 一条候选事实（还没算 K）。 */
function factOf(entry, catalog, options) {
  const id = String(entry?.id ?? '')
  const exclusion = exclusionOf(entry)
  const mult = multiplierOf(entry)
  const alias = aliasOf(id)
  const facts = alias?.slug ? ratingFacts(catalog, alias.slug) : undefined
  let aa = facts?.aa
  let estimated = false
  if (aa === undefined || Object.keys(aa).length === 0) {
    const estimate = estimateOf(id)
    if (estimate !== undefined) {
      const { family, basis, ...parts } = estimate
      aa = parts
      estimated = true
    }
  }
  const S = scoreCapabilities(aa, options.task)
  return {
    id, name: String(entry?.name ?? ''), provider: options.provider,
    slug: alias?.slug ?? null, basis: alias?.basis ?? null,
    mult, credits: entry?.credits ?? null, exclusion,
    disabled: entry?.disabled === true,
    advisor: isAdvisorOnly(id),
    internal: isInternal(entry, mult),
    estimated, aa: aa ?? null, S,
    unscoreable: S === null,
  }
}

/**
 * 构造候选池。
 *
 * @param {object} source - {catalog: 内网目录数据或数组, ratings: 评分快照, cooldown?: object}
 * @param {object} [options] - {provider, task, alpha, quotaAvailable, limit, ratingsStale, tolerance, now}
 * @returns {object} {ok, mode, degraded, reason, pool, advisors, excluded, advice, formula, alpha, ...}
 */
export function buildPool(source, options = {}) {
  const provider = options.provider ?? DEFAULT_PROVIDER
  const task = options.task ?? 'coding'
  const alpha = Number.isFinite(options.alpha) ? options.alpha : DEFAULT_ALPHA
  const catalog = source?.ratings ?? source?.catalog?.ratings
  if (catalog === null || typeof catalog !== 'object' || !Array.isArray(catalog.models)) {
    return { ok: false, reason: 'ratings-unavailable', mode: 'degraded', degraded: true,
      declaration: '额度不可算已降级', pool: [], advisors: [], excluded: [], advice: [] }
  }
  const ratingsStale = options.ratingsStale === true
  const degraded = options.quotaAvailable !== true
  const cooldown = source?.cooldown ?? {}
  const facts = catalogModels(source?.catalog ?? source?.models).map(entry => factOf(entry, catalog, { provider, task }))

  const excluded = []
  const advisors = []
  const scored = []
  for (const fact of facts) {
    if (fact.exclusion !== null) { excluded.push({ id: fact.id, reason: fact.exclusion }); continue }
    if (fact.mult === null) { excluded.push({ id: fact.id, reason: 'credits-unparseable' }); continue }
    if (fact.advisor) {
      advisors.push({ id: fact.id, provider, mult: fact.mult, S: fact.S,
        estimated: fact.estimated, slug: fact.slug, reason: 'advisor-only' })
      continue
    }
    const state = cooldown?.models?.[`${provider}/${fact.id}`] ?? {}
    const rateLimits = Array.isArray(state.rateLimits) ? state.rateLimits : []
    const now = Number.isFinite(options.now) ? options.now : Date.now()
    const recent429 = rateLimits.filter(ts => Number.isFinite(ts) && now - ts <= 30 * 60 * 1000).length
    const flags = {
      internal: fact.internal, estimated: fact.estimated,
      unscoreable: fact.unscoreable, stale: ratingsStale, degraded,
      rateLimit429: recent429,
    }
    const parts = scoreEntry({ S: fact.S, mult: fact.mult, alpha, flags })
    scored.push({
      id: fact.id, provider, model: fact.id, mult: fact.mult, credits: fact.credits,
      S: fact.S, slug: fact.slug, estimated: fact.estimated, internal: fact.internal,
      unscoreable: fact.unscoreable, strategyScored: true, band: bandOf(fact.mult),
      cooldownUntil: Number.isFinite(state.cooldownUntil) ? state.cooldownUntil : undefined,
      recent429, flags, ...parts,
    })
  }

  let check = { flagged: [], details: [], comparable: 0 }
  const rankingForCheck = rankPool(scored)
  try {
    check = crossCheckRankings(rankingForCheck, {
      ratings: (() => { const m = new Map(); for (const e of catalog.models) if (e?.slug) m.set(e.slug, e); return m })(),
      tolerance: options.tolerance,
    })
  } catch { /* 交叉校验失败不影响池的构造，只少一层置信度标注。 */ }
  const suspects = new Set(check.flagged.map(row => row.id))
  for (const row of scored) {
    if (!suspects.has(row.id)) continue
    row.flags.suspect = true
    row.suspect = true
    const parts = scoreEntry({ S: row.S, mult: row.mult, alpha, flags: row.flags })
    row.R = parts.R; row.K = parts.K; row.V = parts.V
  }

  let pool = rankPool(scored)
  const runway = []
  const runwayPolicy = { ...DEFAULT_RUNWAY_POLICY, ...(options.runwayPolicy ?? {}) }
  if (options.runwayByModel !== undefined) {
    const factsByModel = options.runwayByModel ?? {}
    pool = rankPool(pool.map(row => {
      const assessment = assessModelQuotaRunway(factsByModel[row.id], Number.isSafeInteger(options.now) ? options.now : Date.now(),
        { ...DEFAULT_RUNWAY_POLICY, ...runwayPolicy })
      const adjusted = { ...row, sustainabilityStatus: assessment.status }
      if (runwayPolicy.enabled === true && assessment.status === 'at-risk' && Number.isFinite(assessment.factor)) {
        adjusted.sustainabilityFactor = assessment.factor
        adjusted.K = row.K * assessment.factor
      }
      if (Number.isSafeInteger(assessment.runwayMs)) adjusted.runwayMs = assessment.runwayMs
      if (Number.isSafeInteger(assessment.resetAt)) adjusted.quotaResetAt = assessment.resetAt
      if (typeof assessment.windowId === 'string') adjusted.quotaWindow = assessment.windowId
      runway.push({ id: row.id, status: adjusted.sustainabilityStatus,
        ...(adjusted.runwayMs == null ? {} : { runwayMs: adjusted.runwayMs }),
        ...(adjusted.quotaResetAt == null ? {} : { resetAt: adjusted.quotaResetAt }),
        ...(adjusted.quotaWindow == null ? {} : { windowId: adjusted.quotaWindow }) })
      return adjusted
    }))
  }
  const advice = []
  if (degraded) {
    // 降级：只用 x0.00 内部模型；其它候选退到「只读建议」清单，不下发。
    const kept = pool.filter(row => row.mult === 0)
    advice.push(...pool.filter(row => row.mult !== 0).slice(0, ADVICE_LIMIT).map(row => ({
      id: row.id, mult: row.mult, S: row.S, K: row.K, reason: 'degraded-readonly',
    })))
    pool = kept
  }
  return {
    ok: true,
    mode: degraded ? 'degraded' : 'normal',
    degraded,
    declaration: degraded ? '额度不可算已降级' : null,
    reason: degraded ? 'quota-unavailable' : 'quota-available',
    provider, task, alpha, ratingsStale,
    pool, advisors, excluded, advice, runway,
    crossCheck: { comparable: check.comparable, suspect: check.flagged.map(row => row.id), tolerance: check.tolerance },
    formula: 'K = (S/100)/max(M,0.05)^α × R',
    signature: signatureOf(pool, options.policyVersion),
  }
}

/** 幂等键：有序链 + 策略版本，链不变则不下发。 */
export function signatureOf(pool, policyVersion = 1) {
  const chain = (Array.isArray(pool) ? pool : []).map(row => `${row.provider}/${row.id}`)
  return `v${policyVersion}:${chain.join('>')}`
}

/** 候选池 → 执行器 routes（带价格元信息，供运行层算 K / tiebreak）。 */
export function routesOf(pool, limit = 8) {
  return (Array.isArray(pool) ? pool : []).slice(0, Math.max(1, limit)).map(row => ({
    provider: row.provider,
    model: row.model ?? row.id,
    score: Number.isFinite(row.S) ? row.S : undefined,
    cost: Number.isFinite(row.mult) ? row.mult : undefined,
    value: Number.isFinite(row.V) ? row.V
      : (Number.isFinite(row.K) && Number.isFinite(row.R) && row.R > 0 ? row.K / row.R : undefined),
    reliability: Number.isFinite(row.R) ? row.R : undefined,
    policyRateLimitHits: Number.isSafeInteger(row.recent429) && row.recent429 >= 0 ? row.recent429 : undefined,
    strategyScored: true,
    ...(row.estimated ? { estimated: true } : {}),
    ...(row.internal ? { internal: true } : {}),
    ...(row.unscoreable ? { unrated: true } : {}),
    ...(Number.isFinite(row.sustainabilityFactor) ? { sustainabilityFactor: row.sustainabilityFactor } : {}),
    ...(typeof row.sustainabilityStatus === 'string' ? { sustainabilityStatus: row.sustainabilityStatus } : {}),
    ...(Number.isSafeInteger(row.runwayMs) ? { runwayMs: row.runwayMs } : {}),
    ...(Number.isSafeInteger(row.quotaResetAt) ? { quotaResetAt: row.quotaResetAt } : {}),
    ...(typeof row.quotaWindow === 'string' ? { quotaWindow: row.quotaWindow } : {}),
  })).map(row => Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)))
}

/**
 * 从文件读一份目录 + 评分，跑一次全链路（供预算部周期任务调用）。
 *
 * @param {object} options - {catalogPath, ratingsPath, dshHome, cooldown, ...buildPool 选项}
 * @returns {object} buildPool 的结果，附带数据来源与新鲜度。
 */
export function buildPoolFromFiles(options = {}) {
  let models = []
  try { models = JSON.parse(readFileSync(options.catalogPath, 'utf8')) } catch { /* 下面按不可用处理 */ }
  const ratings = readRatings({ path: options.ratingsPath, dshHome: options.dshHome, now: options.now })
  if (!ratings.ok) {
    return { ok: false, reason: ratings.reason, mode: 'degraded', degraded: true,
      declaration: '额度不可算已降级', pool: [], advisors: [], excluded: [], advice: [] }
  }
  const result = buildPool({ catalog: models, ratings: ratings.catalog, cooldown: options.cooldown }, {
    ...options, ratingsStale: ratings.stale,
  })
  return { ...result, sources: { catalog: options.catalogPath ?? null, ratings: options.ratingsPath ?? null,
    fetchedAt: ratings.fetchedAt, ageMs: ratings.ageMs } }
}

// 仅 buildPoolFromFiles 用到；单独 import 避免顶部引入 fs 影响纯函数测试。
import { readFileSync } from 'node:fs'
