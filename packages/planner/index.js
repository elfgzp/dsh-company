import { selectDevice } from '../devices/index.js'
import { selectBudget } from '../budget/index.js'
import { assessCard } from '../workflow/index.js'

// Providers attest to a complete, task-specific set of windows on each route.
// Device A's quote cannot be reused to justify running on device B.
function assess(card, devices, now) {
  const base = { id: card.id, ...assessCard(card, now) }
  if (!['eligible', 'resume'].includes(base.action)) return base
  if (card.busy !== false) return { id: card.id, action: 'hold', reason: '空闲状态未知', next: '核对在途执行' }
  const routes = Array.isArray(card.routes) ? card.routes : []
  const windows = routes.flatMap(r => Array.isArray(r?.pools) ? r.pools : [])
  const quotes = new Map()
  let retryAt = null
  for (const route of routes) {
    if (!route || quotes.has(route.deviceId)) continue
    const local = devices.filter(d => d?.id === route.deviceId)
    if (routes.filter(r => r?.deviceId === route.deviceId).length !== 1) continue
    if (!selectDevice(local, card.requirements, now)) continue
    const scoped = Array.isArray(route.pools) ? route.pools : []
    const ids = new Set(scoped.map(p => p?.id))
    const quote = selectBudget([...scoped, ...windows.filter(p => ids.has(p?.id))], now)
    quotes.set(route.deviceId, quote)
    if (quote.retryAt !== null) retryAt = Math.min(retryAt ?? Infinity, quote.retryAt)
  }
  const ready = devices.filter(d => d && quotes.get(d.id)?.poolId)
  const deviceId = selectDevice(ready, card.requirements, now)
  if (deviceId) return { ...base, deviceId, poolId: quotes.get(deviceId).poolId }
  return { id: card.id, action: 'hold', retryAt,
    reason: quotes.size ? '没有有效的可用额度' : '没有合格的设备与执行路径',
    next: quotes.size ? '等待预算变化或到期复核' : '等待设备或岗位恢复' }
}

// Input order is the stable tie-breaker; callers can interleave equal-tier projects.
export function plan(cards, devices, now) {
  const rank = c => Number.isFinite(c.priority) ? c.priority : 0
  const counts = new Map()
  for (const c of cards) counts.set(c.id, (counts.get(c.id) || 0) + 1)
  const decisions = [...cards].sort((a, b) => rank(b) - rank(a)).map(card =>
    counts.get(card.id) > 1
      ? { id: card.id, action: 'hold', reason: '卡片编号重复', next: '核对唯一归属' }
      : assess(card, devices, now))
  return { decisions, candidate: decisions.find(d => d.deviceId) ?? null }
}
