// 数据层只读入口：倍率 M 与评分 S 都从「宿主已有的那份数据」取。
//
// 这里刻意不实现评分抓取：宿主已装 @sieuno/dsh-native-collab，
// 自带 get_model_ratings 工具和维护的快照。策略层与宿主同源，不另写一套。
// 倍率来自腾讯内网模型目录（credits），只认 ^x\d+(\.\d+)?$。

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { RATINGS_SNAPSHOT } from './model-alias.js'

/** 评分快照缓存上限：12h（与 @sieuno/dsh-native-collab 的 CACHE_MAX_AGE_MS 一致）。 */
export const RATINGS_MAX_AGE_MS = 12 * 60 * 60 * 1000

/** 内网目录条目里倍率字段的形式。 */
export const CREDITS_PATTERN = /^x\d+(?:\.\d+)?$/

/** 从目录条目里读倍率；格式不对返回 null（不猜）。 */
export function multiplierOf(entry) {
  const raw = entry?.credits
  if (typeof raw !== 'string' || !CREDITS_PATTERN.test(raw)) return null
  const value = Number(raw.slice(1))
  return Number.isFinite(value) ? value : null
}

/** 从目录数据里取模型条目数组（容忍 {models:[]} 与裸数组两种形状）。 */
export function catalogModels(data) {
  const list = Array.isArray(data) ? data : data?.models
  return Array.isArray(list) ? list : []
}

/** 评分快照的默认路径（DSH home 下）。 */
export function ratingsPath(dshHome) {
  return join(String(dshHome ?? ''), ...RATINGS_SNAPSHOT)
}

/**
 * 读取评分快照。
 *
 * @param {object} [options] - {dshHome, path, now}；path 优先。
 * @returns {{ok: true, catalog: object, stale: boolean, ageMs: number, fetchedAt: string}
 *   |{ok: false, reason: string}}
 */
export function readRatings(options = {}) {
  const path = options.path ?? ratingsPath(options.dshHome)
  let raw
  try { raw = JSON.parse(readFileSync(path, 'utf8')) } catch { return { ok: false, reason: 'ratings-unreadable' } }
  if (raw === null || typeof raw !== 'object' || !Array.isArray(raw.models)) {
    return { ok: false, reason: 'ratings-shape' }
  }
  const fetchedAt = typeof raw.fetchedAt === 'string' ? raw.fetchedAt : ''
  const parsed = Date.parse(fetchedAt)
  const now = Number.isFinite(options.now) ? options.now : Date.now()
  if (!Number.isFinite(parsed)) return { ok: false, reason: 'ratings-no-timestamp' }
  const ageMs = Math.max(0, now - parsed)
  return { ok: true, catalog: raw, stale: ageMs > RATINGS_MAX_AGE_MS, ageMs, fetchedAt }
}

/** 快照里的 slug → 条目索引（供 scoring 的交叉校验直接复用）。 */
export function ratingsBySlug(catalog) {
  const map = new Map()
  for (const entry of Array.isArray(catalog?.models) ? catalog.models : []) {
    if (typeof entry?.slug === 'string') map.set(entry.slug, entry)
  }
  return map
}

/** 给一个 slug 取评分分量 aa 与报价（同一份快照，不另抓）。 */
export function ratingFacts(catalog, slug) {
  const entry = ratingsBySlug(catalog).get(slug)
  if (entry === undefined) return undefined
  return {
    aa: entry.aa && typeof entry.aa === 'object' ? entry.aa : undefined,
    inputPrice: entry.inputPricePerMillion,
    outputPrice: entry.outputPricePerMillion,
    rated: entry.rated === true,
  }
}
