import { createRequire } from 'node:module'
import { bindAttempt, reduceReceipt } from '../control/index.js'

const validHash = value => value === undefined || (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value))
const keys = ['operationId', 'epoch', 'deviceId', 'sessionId', 'runId', 'cardId', 'version', 'domain', 'poolId', 'reservationId']

// One scheduler, one local database. The caller authenticates the adapter.
// Only action references and recognized facts enter the journal, never raw output.
export function openJournal(path) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(path)
  try {
    return { ...bindJournal(db), close: () => db.close() }
  } catch (error) { db.close(); throw error }
}

// For company installations the inbox owns the connection. Its version fence,
// execution journal and stage projection must share one transaction.
export function bindJournal(db, { check, project, now } = {}) {
  db.exec(`
    PRAGMA busy_timeout = 1500;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS reservations (id TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS receipts (
      id TEXT, epoch INTEGER, sequence INTEGER, fact TEXT NOT NULL,
      PRIMARY KEY (id, epoch, sequence)
    );
  `)
  const load = db.prepare('SELECT state FROM attempts WHERE id = ?')
  const save = db.prepare('INSERT OR REPLACE INTO attempts VALUES (?, ?)')
  const seen = db.prepare('SELECT fact FROM receipts WHERE id = ? AND epoch = ? AND sequence = ?')
  const record = db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?)')
  // An active writer excludes the entire domain, session or card. After
  // release, only the same card in the same domain must advance its epoch
  // and use a fresh run, even if the issuer changes the operation id.
  const occupied = db.prepare(`
    SELECT 1 FROM attempts
    WHERE (json_extract(state, '$.phase') <> 'released'
      AND (COALESCE(json_extract(state, '$.domain'), id) = :domain
        OR json_extract(state, '$.sessionId') = :sessionId
        OR json_extract(state, '$.cardId') = :cardId))
      OR (json_extract(state, '$.cardId') = :cardId
        AND COALESCE(json_extract(state, '$.domain'), id) = :domain
        AND (json_extract(state, '$.epoch') >= :epoch OR json_extract(state, '$.runId') = :runId))
    LIMIT 1`)
  function unavailable(domain, { sessionId, cardId, epoch, runId }) {
    return !!occupied.get({domain, sessionId:sessionId ?? null, cardId:cardId ?? null,
      epoch:epoch ?? null, runId:runId ?? null})
  }
  const reserved = db.prepare('SELECT 1 FROM reservations WHERE id=?')
  const reserve = db.prepare('INSERT OR IGNORE INTO reservations VALUES (?)')
  const read = id => JSON.parse(load.get(id)?.state ?? 'null')
  const deadline = `CASE WHEN json_extract(state,'$.phase')='active' THEN json_extract(state,'$.activeUntil')
    WHEN json_extract(state,'$.phase') IN ('pending','accepted') AND json_extract(state,'$.sequence')<=1
      AND json_extract(state,'$.timedOut') IS NULL THEN json_extract(state,'$.validUntil') END`
  const due = db.prepare(`SELECT state FROM attempts WHERE (${deadline})<=?`)
  const next = db.prepare(`SELECT min(${deadline}) AS at FROM attempts`)
  function commit(state, type, at) {
    save.run(state.operationId, JSON.stringify(state))
    project?.(state, type, at)
  }

  function transact(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
      check?.()
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  return {
    read,
    isOccupied: (cardId, sessionId) => unavailable(null, { cardId, sessionId }),
    // Read-only preflight before advancing an imported source revision.
    // grant() repeats the checks inside its write transaction.
    canBind(binding) {
      try {
        const old = read(binding.operationId)
        bindAttempt(old,binding)
        const domain = binding.domain ?? binding.operationId
        return validHash(binding.selectionHash) && typeof domain === 'string' && !!domain.trim() && domain.trim() === domain &&
          (!old?.domain || domain === old.domain) && (!old?.cardId || old.cardId === binding.cardId) &&
          !unavailable(domain, binding) &&
          (binding.reservationId == null || !reserved.get(binding.reservationId))
      } catch { return false }
    },
    nextDeadline: () => next.get().at ?? Infinity,
    expire(at) {
      if (!due.get(at)) return false
      return transact(() => {
        const rows = due.all(at)
        for (const row of rows) {
          const state = JSON.parse(row.state)
          // Local expiry never spends a remote receipt sequence or releases a writer.
          if (state.phase==='active') commit({ ...state, activeUntil:0, phase:'accepted' }, 'expired', at)
          else commit({ ...state, timedOut:true }, 'timeout', at)
        }
        return rows.length > 0
      })
    },
    grant: binding => transact(() => {
      const old = read(binding.operationId)
      if (old && keys.every(k => old[k] === binding[k])) return { status: 'duplicate', state: old }
      const state = bindAttempt(old, binding)
      const domain = binding.domain ?? binding.operationId
      if (typeof domain !== 'string' || !domain.trim() || domain !== domain.trim() ||
          (old?.domain && old.domain !== domain) || (old?.cardId && old.cardId !== binding.cardId)) throw new Error('Invalid write domain')
      if (unavailable(domain, binding)) return { status: 'occupied' }
      if (binding.reservationId != null && !reserve.run(binding.reservationId).changes) return { status: 'occupied' }
      if (binding.selectionHash !== undefined) {
        if (!validHash(binding.selectionHash))
          throw new Error('Invalid selection fingerprint')
        state.selectionHash = binding.selectionHash
      }
      if (binding.domain !== undefined) state.domain = domain
      for (const key of ['cardId','poolId','reservationId']) {
        if (typeof binding[key] === 'string') state[key] = binding[key]
      }
      if (Number.isSafeInteger(binding.version)) state.version = binding.version
      if (Number.isSafeInteger(binding.validUntil)) state.validUntil = binding.validUntil
      commit(state, 'bound', now?.())
      return { status: 'bound', state }
    }),
    receive: event => transact(() => {
      const state = read(event.operationId)
      if (!state || keys.some(k => state[k] !== event[k])) return { status: 'mismatch' }
      if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) return { status: 'invalid' }
      const key = [event.operationId, event.epoch, event.sequence]
      const fields = [event.type, event.evidenceRef, event.activeUntil, event.writerStopped, event.reconciled]
      // Preserve the stored representation of pre-cursor receipts.
      if (event.turn !== undefined || event.startSeq !== undefined || event.toolSeq !== undefined)
        fields.push(event.turn, event.startSeq, event.toolSeq)
      const fact = JSON.stringify(fields)
      const previous = seen.get(...key)
      if (previous) return { status: previous.fact === fact ? 'duplicate' : 'conflict', state }
      if (event.sequence > state.sequence + 1) return { status: 'gap', state }
      const at = now?.()
      if (event.type === 'tool.result' && ((now && (!Number.isSafeInteger(at) || at < 0 ||
          event.activeUntil <= at || event.activeUntil > at + 300000)) ||
          (state.validUntil !== undefined && event.activeUntil > state.validUntil))) return { status:'invalid', state }
      const next = reduceReceipt(state, event)
      if (next === state) return { status: 'ignored', state }
      record.run(...key, fact)
      commit(next, event.type, at)
      return { status: 'applied', state: next }
    })
  }
}
