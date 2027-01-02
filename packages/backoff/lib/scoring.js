// 性价比评分：能力分 S、成本轴、可靠性因子 R、排序键 K。
//
// 这是规范（docs/COST-SCORE-SPEC.md §2）的**唯一实现**，纯函数、无网络依赖：
// 数据层负责喂进来「倍率 M」和「评分分量」，这里只算数字。
//
// 关键口径：
// - S 按任务加权，缺失分量**按剩余权重归一**（不当 0，也不补 50）。
// - 成本地板 EPS=0.05：x0.00 内部模型不再除零。
// - 成本指数 α（策略参数）：成本地板先取 max，再取 α 次幂。
//   α=1 时退化为规范 §2.3 的 V = s/C，与 §3 候选池表格逐位一致；
//   α<1 更偏能力，α>1 更偏省钱。
// - R 是乘法因子，逐条对应规范 §2.4 的表格。

/** 成本地板：倍率低于它就按它算，避免 x0.00 除零。 */
export const EPS = 0.05

/** 默认成本指数 α：1 = 纯性价比（每分钱买多少能力）。 */
export const DEFAULT_ALPHA = 1

/** 任务加权表。缺失分量按剩余权重归一。 */
export const TASK_WEIGHTS = Object.freeze({
  // 研发/编码场景（DSH 默认）
  coding: Object.freeze({ intelligence: 0.30, engineering: 0.35, codingAgent: 0.35 }),
  // 通用/对话场景
  general: Object.freeze({ intelligence: 0.50, engineering: 0.50 }),
})

/** 可靠性因子（乘法）。 */
export const RELIABILITY = Object.freeze({
  base: 1.00,
  internal: 0.90,   // 内部模型：免费但限流频繁、共享企业额度
  estimated: 0.85,  // 评分是同族保守估计：置信度折价
  unscoreable: 0.60, // 评分完全不可算（且不进自动池）
  stale: 0.90,      // 评分快照过期（fetchedAt 超过 12h）
  suspect: 0.85,    // 两套口径排序差异过大：数据可疑
  degraded: 0.70,   // 额度不可算：全局降级
})

/** 429 次数惩罚：近 30 分钟 n 次 429 → ×1/(1+0.5n)。 */
export const RATE_LIMIT_PENALTY = (count) => 1 / (1 + 0.5 * (Number.isFinite(count) && count > 0 ? count : 0))

/** 成本档位（规范 §3 的分档用途）。 */
export const COST_BANDS = Object.freeze([
  { band: 'T0', max: 0.0 },
  { band: 'T1', max: 0.2 },
  { band: 'T2', max: 0.5 },
  { band: 'T3', max: 1.0 }, // 规范 §3 表格：x0.5~1.0；x1.09 起为 T4（强模型档）
  { band: 'T4', max: Infinity },
])

/**
 * 倍率落在哪个成本档。
 *
 * @param {number} mult - 倍率 M。
 * @returns {string} 档位名。
 */
export function bandOf(mult) {
  const value = Number.isFinite(mult) ? mult : 0
  for (const band of COST_BANDS) {
    if (value <= band.max) return band.band
  }
  return 'T4'
}

/**
 * 任务加权能力分 S。
 *
 * 缺失分量按剩余权重归一：既不当 0，也不补 50。
 *
 * @param {object} aa - 评分分量 `{intelligence, engineering, codingAgent}`。
 * @param {'coding'|'general'} [task] - 任务类型。
 * @returns {number|null} S（0~100）；一个分量都没有时为 null。
 */
export function scoreCapabilities(aa, task = 'coding') {
  const weights = TASK_WEIGHTS[task]
  if (weights === undefined) return null
  if (aa === null || typeof aa !== 'object') return null
  let sum = 0
  let weight = 0
  for (const [key, w] of Object.entries(weights)) {
    const value = aa[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    sum += value * w
    weight += w
  }
  if (weight === 0) return null
  return sum / weight
}

/**
 * 有效成本：先取成本地板，再按成本指数 α 取幂。
 *
 * 成本地板 EPS 是对倍率的**下限**（规范 §2.2），不是加项；所以指数作用在
 * `max(M, EPS)` 上：α=1 时正好等于规范 §2.3 的 C = max(M, EPS)。
 *
 * @param {number} mult - 倍率 M。
 * @param {number} [alpha] - 成本指数 α。
 * @returns {number} 有效成本 C。
 */
export function effectiveCost(mult, alpha = DEFAULT_ALPHA) {
  const base = Math.max(Number.isFinite(mult) ? mult : 0, EPS)
  const exponent = Number.isFinite(alpha) ? alpha : DEFAULT_ALPHA
  return Math.pow(base, exponent)
}

/**
 * 原始性价比 V = s / C。
 *
 * @param {number} S - 能力分。
 * @param {number} cost - 有效成本 C。
 * @returns {number} V。
 */
export function valueOf(S, cost) {
  if (!Number.isFinite(S) || !Number.isFinite(cost) || cost <= 0) return 0
  return (S / 100) / cost
}

/**
 * 可靠性因子 R。
 *
 * @param {object} flags - 因子开关。
 * @param {boolean} [flags.internal] - 内部模型（x0.00 + 内部模型徽章）。
 * @param {boolean} [flags.estimated] - 评分为同族保守估计。
 * @param {boolean} [flags.unscoreable] - 评分完全不可算。
 * @param {boolean} [flags.stale] - 评分快照过期。
 * @param {boolean} [flags.suspect] - 两套口径排序差异过大。
 * @param {boolean} [flags.degraded] - 额度不可算（降级模式）。
 * @param {number} [flags.rateLimit429] - 近 30 分钟 429 次数。
 * @returns {number} R。
 */
export function reliability(flags = {}) {
  let R = RELIABILITY.base
  if (flags.internal === true) R *= RELIABILITY.internal
  if (flags.estimated === true) R *= RELIABILITY.estimated
  if (flags.unscoreable === true) R *= RELIABILITY.unscoreable
  if (flags.stale === true) R *= RELIABILITY.stale
  if (flags.suspect === true) R *= RELIABILITY.suspect
  if (flags.degraded === true) R *= RELIABILITY.degraded
  if (Number.isFinite(flags.rateLimit429) && flags.rateLimit429 > 0) R *= RATE_LIMIT_PENALTY(flags.rateLimit429)
  return R
}

/**
 * 排序键 K = V × R。
 *
 * @param {{S?: number, mult?: number, alpha?: number, flags?: object}} entry - 候选。
 * @returns {{S: number|null, s: number, C: number, V: number, R: number, K: number}} 各项。
 */
export function scoreEntry(entry) {
  const alpha = entry?.alpha ?? DEFAULT_ALPHA
  const S = Number.isFinite(entry?.S) ? entry.S : null
  const C = effectiveCost(entry?.mult, alpha)
  const s = S === null ? 0 : S / 100
  const V = valueOf(S, C)
  const R = reliability(entry?.flags ?? {})
  return { S, s, C, V, R, K: V * R }
}

/** Apply an optional strategy-layer sustainability factor. Unknown data is neutral. */
export function applySustainability(entry, assessment) {
  if (assessment?.status === 'unknown' || assessment == null) return { ...entry, sustainabilityStatus: 'unknown' }
  if (!['sustainable', 'at-risk'].includes(assessment.status) || !Number.isFinite(assessment.factor) ||
      assessment.factor < 0 || assessment.factor > 1) return { ...entry, sustainabilityStatus: 'unknown' }
  const factor = assessment.status === 'sustainable' ? 1 : assessment.factor
  return {
    ...entry,
    sustainabilityStatus: assessment.status,
    sustainabilityFactor: factor,
    ...(Number.isSafeInteger(assessment.runwayMs) ? { runwayMs: assessment.runwayMs } : {}),
    ...(Number.isSafeInteger(assessment.resetAt) ? { quotaResetAt: assessment.resetAt } : {}),
    ...(typeof assessment.windowId === 'string' ? { quotaWindow: assessment.windowId } : {}),
    K: (Number.isFinite(entry?.K) ? entry.K : 0) * factor,
  }
}

/**
 * 给候选池排序。
 *
 * K 降序；并列时 ① 倍率低优先 ② S 高优先 ③ 冷却恢复早优先。
 *
 * @param {object[]} entries - 候选（已含 `K`）。
 * @returns {object[]} 排好序的新数组。
 */
export function rankPool(entries) {
  return [...entries].sort((a, b) => {
    const ka = Number.isFinite(a?.K) ? a.K : 0
    const kb = Number.isFinite(b?.K) ? b.K : 0
    if (ka !== kb) return kb - ka
    const ma = Number.isFinite(a?.mult) ? a.mult : Infinity
    const mb = Number.isFinite(b?.mult) ? b.mult : Infinity
    if (ma !== mb) return ma - mb
    const sa = Number.isFinite(a?.S) ? a.S : -1
    const sb = Number.isFinite(b?.S) ? b.S : -1
    if (sa !== sb) return sb - sa
    const ca = Number.isFinite(a?.cooldownUntil) ? a.cooldownUntil : Infinity
    const cb = Number.isFinite(b?.cooldownUntil) ? b.cooldownUntil : Infinity
    return ca - cb
  })
}

/**
 * 生态既有口径（`@sieuno/dsh-native-collab` 的 cheap 任务）的分数。
 *
 * `score = engineering / log10(10 + blended×1000)`，`blended = inputPrice×3 + outputPrice`。
 * 这里的输入价目取自**同一份**评分快照里的 OpenRouter 报价，不是另抓一套。
 *
 * @param {{engineering?: number, inputPrice?: number, outputPrice?: number}} model - 模型事实。
 * @returns {number|null} cheap 分数；缺分量时为 null。
 */
export function cheapScore(model) {
  const engineering = model?.engineering
  const input = model?.inputPrice
  const output = model?.outputPrice
  if (!Number.isFinite(engineering) || !Number.isFinite(input) || !Number.isFinite(output)) return null
  const blended = input * 3 + output
  if (blended < 0) return null
  return engineering / Math.log10(10 + blended * 1000)
}

/**
 * 交叉校验：比较「我们的排序」与「生态 cheap 口径的排序」。
 *
 * 两套口径的**成本轴不同**（我们用内网倍率 M，生态用 OpenRouter USD 参考价），
 * 所以全局名次差异天然很大，直接拿全局名次判可疑会把所有模型都标上。
 * 因此只在**同一成本档内**比较：档内成本量级可比，名次差异才反映评分数据可疑。
 *
 * @param {object[]} ranked - 我们的有序候选（含 `K`、`mult`、`S`）。
 * @param {object} options - 校验参数。
 * @param {Record<string, {inputPrice?: number, outputPrice?: number}>} [options.prices] - slug → 价目。
 * @param {Map<string, object>|object} [options.ratings] - slug → 评分条目（含 aa 与价目）。
 * @param {number} [options.tolerance] - 同一档内允许的名次位移。
 * @returns {{flagged: object[], details: object[], comparable: number, tolerance: number}} 校验结果。
 */
export function crossCheckRankings(ranked, options = {}) {
  const tolerance = Number.isFinite(options.tolerance) ? options.tolerance : 6
  const rows = Array.isArray(ranked) ? ranked : []
  const priced = []
  for (const row of rows) {
    const slug = row?.slug
    if (typeof slug !== 'string' || slug.length === 0) continue
    const entry = readRatingEntry(options.ratings, slug)
    if (entry === undefined) continue
    const price = options.prices?.[slug] ?? {
      inputPrice: entry.inputPricePerMillion,
      outputPrice: entry.outputPricePerMillion,
    }
    const engineering = entry.aa?.engineering
    const score = cheapScore({ engineering, inputPrice: price?.inputPrice, outputPrice: price?.outputPrice })
    if (score === null) continue
    priced.push({ ...row, cheapScore: score, engineering })
  }
  const byBand = new Map()
  for (const row of priced) {
    const band = bandOf(row.mult)
    if (!byBand.has(band)) byBand.set(band, [])
    byBand.get(band).push(row)
  }
  const details = []
  const flagged = []
  for (const [band, bandRows] of byBand) {
    if (bandRows.length < 2) continue
    const ours = [...bandRows].sort((a, b) => b.K - a.K)
    const theirs = [...bandRows].sort((a, b) => b.cheapScore - a.cheapScore)
    const oursRank = new Map(ours.map((row, index) => [row.id, index + 1]))
    const theirsRank = new Map(theirs.map((row, index) => [row.id, index + 1]))
    for (const row of bandRows) {
      const ourRank = oursRank.get(row.id)
      const theirRank = theirsRank.get(row.id)
      const delta = theirRank - ourRank
      const detail = {
        id: row.id,
        band,
        ourRank,
        theirRank,
        delta,
        tolerance,
        suspect: Math.abs(delta) >= tolerance,
        ourS: row.S ?? null,
        theirEngineering: row.engineering ?? null,
        ourK: row.K,
        theirCheapScore: row.cheapScore,
      }
      details.push(detail)
      if (detail.suspect) flagged.push(detail)
    }
  }
  details.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
  flagged.sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))
  return { flagged, details, comparable: priced.length, tolerance }
}

/**
 * 从评分快照里取一个 slug 的条目。
 *
 * @param {Map<string, object>|object|undefined} ratings - 评分快照（Map 或 slug→条目对象）。
 * @param {string} slug - slug。
 * @returns {object|undefined} 条目。
 */
function readRatingEntry(ratings, slug) {
  if (ratings === undefined || ratings === null) return undefined
  if (ratings instanceof Map) return ratings.get(slug)
  if (typeof ratings === 'object') return ratings[slug]
  return undefined
}
