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
