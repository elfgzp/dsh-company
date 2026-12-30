const fields = ['windowId', 'unit', 'total', 'reserved', 'baseCosts']
const alias = s => typeof s === 'string' && /^[a-zA-Z0-9_.:-]{1,96}$/.test(s)
const quantity = n => Number.isFinite(n) && n >= 0 && n <= Number.MAX_SAFE_INTEGER

function data(obj, key) {
  const d = Object.getOwnPropertyDescriptor(obj, key)
  return d?.enumerable && Object.hasOwn(d, 'value')
}

function record(obj) {
  return obj && typeof obj === 'object' && [null, Object.prototype].includes(Object.getPrototypeOf(obj)) &&
    Reflect.ownKeys(obj).length === fields.length && fields.every(k => data(obj, k))
}

function dense(list) {
  if (!Array.isArray(list) || Object.getPrototypeOf(list) !== Array.prototype ||
      !list.length || Reflect.ownKeys(list).length !== list.length + 1) return false
  for (let i = 0; i < list.length; i++) if (!data(list, i)) return false
  return true
}

// The caller identifies one trusted cohort of settled requests for one route.
// All windows refer to those same requests. Return the base cost so the planner
// applies its multiplier only once. Token meters measure volume directly.
export function estimateWindows(windows, multiplier) {
  try {
    if (!quantity(multiplier) || !dense(windows)) return null
    const estimates = []
    const seen = new Set()
    let count
    for (const window of windows) {
      if (!record(window)) return null
      const { windowId, unit, total, reserved, baseCosts } = window
      if (!alias(windowId) || seen.has(windowId) || !(unit === '%' || alias(unit)) ||
          !quantity(total) || !total || (unit === '%' && total !== 100) ||
          !quantity(reserved) || reserved > total || !dense(baseCosts)) return null
      count ??= baseCosts.length
      if (baseCosts.length !== count || unit !== windows[0].unit) return null
      seen.add(windowId)

      const factor = unit === 'tokens' ? 1 : multiplier
      for (const value of baseCosts) {
        if (!quantity(value) || !value || (unit === '%' && value > 100)) return null
        const charge = value * factor
        if (!quantity(charge) || !charge || charge > total) return null
      }
      const sorted = baseCosts.slice().sort((a, b) => a - b)
      estimates.push({ windowId, unit, total, reserved, cost: sorted[Math.ceil(count * 9 / 10) - 1] })
    }
    return estimates
  } catch {
    return null
  }
}
