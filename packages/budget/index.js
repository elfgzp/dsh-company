const timestamp = value => Number.isSafeInteger(value) && value >= 0
const amount = value => Number.isFinite(value) && value >= 0

function valid(w, now) {
  return w.allowed === true && timestamp(w.validUntil) && w.validUntil > now
    && amount(w.remaining) && amount(w.reserved) && amount(w.cost)
    && (w.retryAt === undefined || timestamp(w.retryAt))
}

function usable({ remaining, reserved, cost }) {
  return remaining > reserved && remaining - reserved >= cost
}

export function selectBudget(pools, now) {
  const hold = { poolId: null, retryAt: null }
  if (!Array.isArray(pools) || !timestamp(now)) return hold

  // Collect all windows before choosing, even when a veto arrives last.
  const groups = new Map()
  for (const window of pools) {
    const id = window?.id
    if (typeof id !== 'string' || !id.trim()) continue
    if (!groups.has(id)) groups.set(id, [])
    groups.get(id).push(window)
  }
  for (const [poolId, windows] of groups) {
    if (!windows.every(w => valid(w, now))) continue
    const reset = windows.reduce((latest, w) => Math.max(latest, w.retryAt ?? 0), 0)
    // A reset is a reason to recheck, never a credit to the balance.
    if (reset > now) {
      if (hold.retryAt === null || reset < hold.retryAt) hold.retryAt = reset
    } else if (windows.every(usable)) {
      return { poolId, retryAt: null }
    }
  }
  return hold
}

const alias = s => typeof s === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(s)
const fresh = (row, now) => timestamp(row?.validUntil) && row.validUntil > now
const optionalTime = t => t == null || timestamp(t)
const quantity = (n, unit) => amount(n) && n <= (unit === '%' ? 100 : Number.MAX_SAFE_INTEGER)

// All trusted observers of one entitlement share its limits. A fresh
// disagreement must be reconciled before any device can use that pool.
function observations(sources, now) {
  const pools = new Map()
  for (const row of sources) {
    if (!alias(row?.poolId) || row.trusted !== true || !['local', 'remote'].includes(row.origin) ||
        !fresh(row, now) || !timestamp(row.sampledAt) || row.sampledAt > now) continue
    const { poolId, windowId, unit, remaining, validUntil, retryAt } = row
    if (!pools.has(poolId)) pools.set(poolId, { windows: new Map(), retryAt: 0 })
    const pool = pools.get(poolId)
    const prior = pool.windows.get(windowId)
    if (!alias(windowId) || !(unit === '%' || alias(unit)) || !quantity(remaining, unit) ||
        !optionalTime(retryAt) || (prior && (prior.unit !== unit || prior.remaining !== remaining))) {
      pool.conflict = true
      continue
    }
    pool.retryAt = Math.max(pool.retryAt, retryAt ?? 0)
    pool.windows.set(windowId, { unit, remaining, sampledAt: Math.max(prior?.sampledAt ?? 0, row.sampledAt),
      validUntil: Math.min(prior?.validUntil ?? Infinity, validUntil) })
  }
  return pools
}

function price(offer, pool, holds, now) {
  if (!pool || pool.conflict || !fresh(offer, now) || offer.deviceAllowed !== true ||
      offer.modelAllowed !== true || ![offer.quoteId, offer.deviceId, offer.modelId].every(alias) ||
      !optionalTime(offer.retryAt) || !Array.isArray(offer.windows) ||
      offer.windows.length !== pool.windows.size) return []

  const retryAt = Math.max(pool.retryAt, offer.retryAt ?? 0)
  const quotes = []
  const seen = new Set()
  for (const window of offer.windows) {
    const sample = pool.windows.get(window?.windowId)
    if (!sample || sample.unit !== window.unit || seen.has(window.windowId) ||
        !quantity(window.cost, window.unit)) return []
    seen.add(window.windowId)
    const matching = holds.filter(h => h?.poolId === offer.poolId && h.windowId === window.windowId)
    const hold = matching[0]
    if (matching.length !== 1 || !fresh(hold, now) || hold.unit !== window.unit ||
        !quantity(hold.reserved, hold.unit)) return []
    // Expiring a cooldown only triggers a recheck. Old quotes cannot reopen
    // themselves, even when the planner runs again without a new observation.
    if (retryAt <= now && sample.sampledAt < retryAt) return []
    const validUntil = Math.min(sample.validUntil, hold.validUntil, offer.validUntil,
      retryAt > now ? retryAt : Infinity)
    quotes.push({ id: offer.quoteId, allowed: true, remaining: sample.remaining,
      reserved: hold.reserved, cost: window.cost, validUntil, ...(retryAt > now ? { retryAt } : {}) })
  }
  return quotes
}

/**
 * Quote one task. The adapter authenticates reports, assigns opaque aliases,
 * and supplies trusted offers and aggregate reservations. All times are Unix
 * milliseconds. Local and remote rows use the same schema. Example input:
 *
 *   sources: [{ origin: 'remote', trusted: true, poolId: 'garden', windowId: 'week',
 *     unit: 'points', sampledAt: 90, validUntil: 160, remaining: 12, retryAt: null }]
 *   offers: [{ quoteId: 'quote-a', deviceId: 'desk', modelId: 'sprout', poolId: 'garden',
 *     deviceAllowed: true, modelAllowed: true, validUntil: 180,
 *     windows: [{ windowId: 'week', unit: 'points', cost: 10 }] }]
 *   holds: [{ poolId: 'garden', windowId: 'week', unit: 'points', reserved: 2, validUntil: 150 }]
 *   now: 100
 *
 * A pool represents one shared entitlement with a complete window set.
 * A source retry applies to the pool, an offer retry to that execution path.
 * Use exactly one aggregate hold per window, including explicit zeroes.
 * The planner joins identical ids. Emit a unique quoteId per offer so prices
 * remain device-specific. Resolve candidate.poolId back to that offer before
 * reserving the shared pool atomically. Quoting never reserves or dispatches.
 */
export function quoteRoutes(input) {
  const { sources, offers, holds, now } = input ?? {}
  if (!timestamp(now) || ![sources, offers, holds].every(Array.isArray)) return []
  const pools = observations(sources, now)
  const routes = new Map()
  const counts = new Map()
  for (const offer of offers) counts.set(offer?.quoteId, (counts.get(offer?.quoteId) ?? 0) + 1)
  for (const offer of offers) {
    if (!offer || counts.get(offer.quoteId) !== 1) continue
    const windows = price(offer, pools.get(offer.poolId), holds, now)
    if (!windows.length) continue
    if (!routes.has(offer.deviceId)) routes.set(offer.deviceId, [])
    routes.get(offer.deviceId).push(...windows)
  }
  return [...routes].map(([deviceId, pools]) => ({ deviceId, pools }))
}
