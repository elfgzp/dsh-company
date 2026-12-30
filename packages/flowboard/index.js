const statuses = new Set(['running', 'waiting_human', 'done', 'abandoned'])

// A revision is only a wake-up hint for this connection, never a card revision.
// No source registration, model call or implicit mapping to a live session.
export function observeFlows(source, onSummary) {
  if (typeof source?.subscribeState !== 'function' || typeof source.getStateSummary !== 'function')
    throw new TypeError('unsupported flow source')
  let last = -1
  function read() {
    const { revision, flows } = source.getStateSummary()
    if (!Number.isSafeInteger(revision) || revision <= last || !Array.isArray(flows)) return
    const summary = flows.filter(row => typeof row?.id === 'string' &&
      /^fb-[0-9a-f]{16}$/.test(row.id) && statuses.has(row.status)).map(row => ({
        id: row.id, status: row.status,
        missingReport: row.status === 'waiting_human' && row.errorCause === 'report_missing',
        round: Number.isSafeInteger(row.round) ? row.round : null,
        updatedAt: Number.isSafeInteger(row.updatedAt) ? row.updatedAt : null
      }))
    onSummary({ revision, flows: summary })
    last = revision
  }
  const off = source.subscribeState(read)
  try { read() } catch (error) { off(); throw error }
  return off
}
