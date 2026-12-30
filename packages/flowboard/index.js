import { isDeepStrictEqual } from 'node:util'

const statuses = new Set(['running', 'waiting_human', 'done', 'abandoned'])

function project({ revision, flows }, previous) {
  if (!Number.isSafeInteger(revision) || revision < (previous?.revision ?? 0) || !Array.isArray(flows))
    return null
  const ids = new Set(), rows = []
  for (const { id, status, errorCause, round, updatedAt } of flows) {
    if (typeof id !== 'string' || !/^fb-[0-9a-f]{16}$/.test(id) || ids.has(id) || !statuses.has(status))
      return null
    ids.add(id)
    rows.push({ id, status,
      missingReport: status === 'waiting_human' && errorCause === 'report_missing',
      round: Number.isSafeInteger(round) && round > 0 ? round : null,
      updatedAt: Number.isSafeInteger(updatedAt) && updatedAt >= 0 ? updatedAt : null
    })
  }
  if (revision === previous?.revision) return isDeepStrictEqual(rows, previous.flows) ? previous : null
  return { revision, flows: rows }
}

// A revision is only a wake-up hint for this connection, never a card revision.
// No source registration, model call or implicit mapping to a live session.
export function createFlowFeed(source, onChange) {
  if (typeof source?.subscribeState !== 'function' || typeof source.getStateSummary !== 'function')
    throw new TypeError('unsupported flow source')
  let current, previous, off, closed = false, reading = false
  function read(notify) {
    if (closed || reading) return
    reading = true
    let next = null
    try { next = project(source.getStateSummary(), previous) } catch { /* keep the subscription for recovery */ }
    finally { reading = false }
    if (closed || current === next) return
    // Keep the high water mark across a failed read, but never serve it as current.
    if (next) previous = next
    current = next
    if (notify) onChange()
  }
  function stop() {
    if (closed) return
    closed = true
    current = previous = null
    off?.()
  }
  return {
    start() {
      if (closed) return
      if (!off) {
        off = source.subscribeState(() => read(true))
        if (closed) return off()
      }
      try { read(true) } catch (error) { stop(); throw error }
    },
    snapshot(options) {
      if (options?.fresh === true) read(false)
      return structuredClone(current ?? null)
    },
    stop
  }
}

export function observeFlows(source, onSummary) {
  const feed = createFlowFeed(source, () => onSummary(feed.snapshot()))
  feed.start()
  return feed.stop
}
