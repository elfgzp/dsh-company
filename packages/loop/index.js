import { openInbox } from '../events/index.js'
import { plan } from '../planner/index.js'
import { quoteRoutes } from '../budget/index.js'
import { assessCard } from '../workflow/index.js'

// Quotas are short-lived and independent of the card revision. The callback
// only reads an authenticated in-memory cache. It cannot change the task,
// unlock a paused project or grant a device permission.
export function withBudget(card, budget, at, rechecks) {
  if (budget === undefined) return card
  const closed = { ...card, routes: [] }
  if (typeof budget !== 'function' || card.busy !== false ||
      !['eligible', 'resume'].includes(assessCard(card, at).action)) return closed
  const { id, version, project, status } = card
  try {
    const value = budget(Object.freeze({ id, version, project, status, at }))
    if (value?.then) {
      Promise.resolve(value).catch(() => {})
      return closed
    }
    const { sources, offers, holds } = value ?? {}
    const routes = quoteRoutes({ sources, offers, holds, now: at })
    if (rechecks && Array.isArray(sources) && Array.isArray(offers)) {
      // A rate-limit response may omit the balance entirely. Its deadline
      // can wake reconciliation, but cannot be used as a spending window.
      const authorized = offers.filter(o => o?.modelAllowed === true && o.deviceAllowed === true &&
        typeof o.poolId === 'string' && o.poolId && Number.isSafeInteger(o.validUntil) && o.validUntil > at)
      const ids = new Set(authorized.map(o => o.poolId))
      const active = sources.filter(o => o?.trusted === true && ['local', 'remote'].includes(o.origin) &&
        ids.has(o.poolId) && Number.isSafeInteger(o.sampledAt) && o.sampledAt >= 0 && o.sampledAt <= at &&
        Number.isSafeInteger(o.validUntil) && o.validUntil > at)
      for (const { retryAt } of [...active, ...authorized]) {
        if (Number.isSafeInteger(retryAt) && retryAt > at)
          rechecks.set(card.id, Math.min(retryAt, rechecks.get(card.id) ?? Infinity))
      }
    }
    return { ...card, routes }
  } catch {
    return closed
  }
}

function later(fn, delay) {
  const timer = setTimeout(fn, Math.min(delay, 2147483647))
  timer.unref()
  return () => clearTimeout(timer)
}

// One wake-up for the whole installation. onChange is a read-only projection;
// a candidate still needs authenticated acceptance and a single-writer grant.
export function openLoop(path, { company, now = Date.now, schedule = later, devices = () => [],
  budget, onChange = () => {}, onError = () => {} } = {}) {
  const db = openInbox(path, company)
  let cancel, generation = 0, closed = false
  let depth = 0, dirty = false
  function reconcile() {
    if (closed) return
    const tick = ++generation
    cancel?.()
    cancel = null
    const at = now()
    const rechecks = new Map()
    const cards = db.snapshot().map(card => withBudget(card, budget, at, rechecks))
    const result = plan(cards, devices(), at)
    for (const row of result.decisions) {
      if (row.action === 'hold' && rechecks.has(row.id) && row.retryAt == null)
        row.retryAt = rechecks.get(row.id)
    }
    const deadlines = [...cards, ...result.decisions]
      .filter(row => !['done', 'canceled'].includes(row.status) && !row.paused && row.retryAt > at)
      .map(row => row.retryAt)
    if (deadlines.length) {
      cancel = schedule(() => {
        if (tick !== generation || closed) return
        try { reconcile() } catch (error) { onError(error) }
      }, Math.min(...deadlines) - at)
    }
    if (cards.length) onChange({ ...result, at, cards, registry:db.registry?.() })
  }
  try { reconcile() } catch (error) { cancel?.(); db.close(); throw error }
  return {
    // Synchronous coalescing only. Every accepted fact retains its own transaction.
    batch(fn) {
      depth++
      try { return fn() } finally {
        depth--
        if (!depth && dirty) { dirty = false; reconcile() }
      }
    },
    receive(event) {
      const outcome = db.ingest(event, now())
      if (outcome === 'accepted') {
        if (depth) dirty = true
        else reconcile()
      }
      return outcome
    },
    refresh: reconcile,
    snapshot: db.snapshot,
    registry: db.registry,
    close() {
      if (closed) return
      closed = true
      cancel?.()
      db.close()
    }
  }
}
