import { openInbox } from '../events/index.js'
import { plan } from '../planner/index.js'

function later(fn, delay) {
  const timer = setTimeout(fn, Math.min(delay, 2147483647))
  timer.unref()
  return () => clearTimeout(timer)
}

// One wake-up for the whole installation. onChange is a read-only projection;
// a candidate still needs authenticated acceptance and a single-writer grant.
export function openLoop(path, { company, now = Date.now, schedule = later, devices = () => [],
  onChange = () => {}, onError = () => {} } = {}) {
  const db = openInbox(path, company)
  let cancel, generation = 0, closed = false
  let depth = 0, dirty = false
  function reconcile() {
    if (closed) return
    const tick = ++generation
    cancel?.()
    cancel = null
    const at = now()
    const cards = db.snapshot()
    const result = plan(cards, devices(), at)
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
