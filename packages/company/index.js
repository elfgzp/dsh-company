import { deriveProjects } from '../projects/index.js'
import { openLoop, withBudget } from '../loop/index.js'
import { openJournal } from '../runtime/index.js'
import { dispatchOnce } from '../dispatch/index.js'

// One instance per trusted company and dedicated local database.
// Only the adapter can approve a reservation or call a worker.
export function openCompany(path, definition, adapters = {}) {
  const company = structuredClone(definition)
  const now = adapters.now ?? Date.now
  const devices = adapters.devices ?? (() => [])
  const budget = adapters.budget
  // An empty rule set still opts into observation-only deadlines. Only
  // callers omitting checks retain the legacy delivery path on a timer.
  const checks = adapters.checks
  const observeDeadlines = checks !== undefined
  let current = { complete: true, projects: [], subscriptions: [] }
  deriveProjects(company, [], current)
  const journal = openJournal(path)
  const running = new Set()
  let generation = 0
  let closed = false, ready = false
  let startup = true
  function update({ cards, decisions, at, registry, cause }) {
    const tick = ++generation
    const subscriptions = registry.subscriptions
    const was = new Set(current.subscriptions.map(s=>s.key))
    const still = new Set(subscriptions.map(s=>s.key))
    const changes = startup ? { createProjects:[], retire:[], subscribe:[] } : {
      createProjects:registry.projects.filter(id=>!current.projects.includes(id)),
      retire:current.subscriptions.filter(s=>!still.has(s.key)),
      subscribe:subscriptions.filter(s=>!was.has(s.key))
    }
    current = registry
    const byId = new Map(cards.map(c => [c.id, c]))
    const active = new Map(subscriptions.map(s => [s.cardId, s]))
    const candidates = decisions.filter(row => {
      const card = byId.get(row.id)
      return row.deviceId && active.has(row.id) && card.writerStopped === true &&
        typeof card.sessionId === 'string' && card.sessionId.trim() &&
        !journal.isOccupied(card.id, card.sessionId)
    })
    adapters.onChange?.(structuredClone({
      at, cause, changes, subscriptions, decisions, candidate: candidates[0] ?? null
    }))
    // With derived checks, time and refreshed caches supply observations only.
    // Only the ordinary event/explicit refresh path may seek a fresh grant.
    if (cause === 'check' || (observeDeadlines && cause === 'deadline')) return
    if (!ready || company.paused || !adapters.authority || !adapters.acceptIfIdle) return
    async function tryCandidates() {
      for (const candidate of candidates) {
        if (closed || tick !== generation) return
        const card = byId.get(candidate.id)
        const subscription = active.get(candidate.id)
        const binding = adapters.authority(structuredClone({ card, candidate, subscription }))
        if (!binding || binding.confirmed !== true) continue
        const fresh = devices()
        if (closed || tick !== generation) return
        const quoted = withBudget(card, budget, now())
        if (closed || tick !== generation) return
        const result = await dispatchOnce({ card: quoted, devices: fresh, journal, binding,
          acceptIfIdle: adapters.acceptIfIdle, now: now() })
        // Only local refusals prove that this call never reached a worker.
        const skipped = ['occupied', 'hold', 'duplicate'].includes(result.status)
        await adapters.onResult?.(result)
        if (!skipped) return
      }
    }
    const task = tryCandidates()
      .catch(() => adapters.onError?.(new Error('Delivery needs reconciliation')))
      .finally(() => running.delete(task))
    running.add(task)
  }

  let loop
  try {
    loop = openLoop(path, {
      company, devices, budget, now, checks, schedule: adapters.schedule,
      onError: adapters.onError, onChange: update
    })
  } catch (error) { journal.close(); throw error }
  startup = false
  ready = true
  return {
    receive(event) {
      if (!company.projects.includes(event.card?.project)) throw new Error('Unmanaged project')
      // The trusted adapter may omit origin. Reject any explicit non-root
      // marker before the inbox strips transport metadata.
      for (const row of [event, event.card]) {
        if (Object.hasOwn(row, 'origin') && row.origin !== 'original') throw new Error('Expected an original card')
      }
      return loop.receive(event)
    },
    receipt: journal.receive,
    readAttempt: journal.read,
    snapshot: loop.snapshot,
    registry: loop.registry,
    batch: loop.batch,
    invalidate: loop.invalidate,
    checkState: loop.checkState,
    refresh: loop.refresh,
    settled: async () => { await loop.settled(); return Promise.all([...running]) },
    async close() {
      if (closed) return
      closed = true
      loop.close()
      await Promise.allSettled([...running])
      journal.close()
    }
  }
}
