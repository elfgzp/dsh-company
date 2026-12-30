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
  budget, checks: rules, attachJournal, onChange = () => {}, onError = () => {} } = {}) {
  const db = openInbox(path, company, rules, attachJournal && now)
  const journal = db.journal
  if (journal) attachJournal({
    ...journal,
    grant(binding) {
      const result = journal.grant(binding)
      if (result.status === 'bound') {
        proofDue = journal.nextDeadline()
        arm()
      }
      return result
    }
  })
  const checks = db.checks
  let cancel, generation = 0, closed = false, armed = Infinity
  let depth = 0, dirty = false, deadlines = [], queued = false, proofDue = Infinity
  const report = error => { try { onError(error) } catch { /* keep the next alarm */ } }
  function changed() {
    if (closed || queued) return
    queued = true
    queueMicrotask(() => {
      queued = false
      try { reconcile('check') } catch (error) { report(error) }
    })
  }
  function arm() {
    if (closed) return
    const next = Math.min(proofDue, deadlines[0] ?? Infinity, checks?.next() ?? Infinity)
    if (next === armed) return
    const tick = ++generation
    cancel?.()
    cancel = null
    armed = next
    if (next === Infinity) return
    cancel = schedule(() => {
      if (closed || tick !== generation) return
      cancel?.()
      cancel = null
      armed = Infinity
      // A quote can lose its retryAt as soon as its cooldown expires.
      // Claim the due read before projecting the next set of deadlines.
      try {
        checks?.tick({now, arm, report, changed})
      } catch (error) { checks?.close(); report(error) }
      if (proofDue <= now() || deadlines[0] <= now()) {
        try { reconcile(proofDue <= now() ? 'receipt' : 'deadline') } catch (error) { report(error) }
      }
      arm()
    }, Math.max(0, next-now()))
  }
  function reconcile(cause='facts') {
    if (closed) return
    const at = now()
    // A late timer or snapshot can share a proof expiry with another card's retry.
    if (cause === 'receipt' && deadlines[0] <= at) cause = 'deadline'
    try {
      journal?.expire(at)
      const registry = db.registry?.()
      const originals = db.snapshot()
      proofDue = journal?.nextDeadline() ?? Infinity
      checks?.sync(originals,registry,at)
      const rechecks = new Map()
      const cards = originals.map(card => withBudget(card, budget, at, rechecks))
      const result = plan(cards, devices(), at)
      for (const row of result.decisions) {
        if (row.action === 'hold' && rechecks.has(row.id) && row.retryAt == null)
          row.retryAt = rechecks.get(row.id)
      }
      checks?.includeQuotes(result.decisions)
      deadlines = company?.paused ? [] : [...cards, ...result.decisions]
        .filter(row => !['done', 'canceled'].includes(row.status) && !row.paused && row.retryAt > at)
        .map(row => row.retryAt).sort((a,b)=>a-b)
      if (cards.length) onChange({ ...result, at, cards, registry, cause })
    } catch (error) {
      // Keep later deadlines even if an adapter fails before planning finishes.
      if (proofDue <= at) proofDue = at+1000
      deadlines = [...deadlines.filter(t=>t>at),at+30000].sort((a,b)=>a-b)
      throw error
    } finally { arm() }
  }
  try { reconcile('startup') } catch (error) { cancel?.(); db.close(); throw error }
  return {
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
    invalidate(id,target) {
      if (closed || !checks?.invalidate(id,target,now())) return false
      arm()
      return true
    },
    checkState:()=>checks?.state() ?? [],
    settled:()=>checks?.settled() ?? Promise.resolve(),
    refresh: () => reconcile(),
    snapshot() {
      if (proofDue <= now()) reconcile('receipt')
      return db.snapshot()
    },
    registry: db.registry && (() => {
      if (proofDue <= now()) reconcile('receipt')
      return db.registry()
    }),
    receipt(event) {
      const outcome = journal.receive(event)
      if (outcome.status === 'applied') reconcile('receipt')
      return outcome
    },
    close() {
      if (closed) return
      closed = true
      cancel?.()
      db.close()
    }
  }
}
