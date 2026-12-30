import { createRequire } from 'node:module'
import { bindAttempt, reduceReceipt } from '../control/index.js'

const keys = ['operationId', 'epoch', 'deviceId', 'sessionId', 'runId']

// One scheduler, one local database. The caller authenticates the adapter.
// Only action references and recognized facts enter the journal, never raw output.
export function openJournal(path) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA busy_timeout = 1500;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS attempts (id TEXT PRIMARY KEY, state TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS receipts (
      id TEXT, epoch INTEGER, sequence INTEGER, fact TEXT NOT NULL,
      PRIMARY KEY (id, epoch, sequence)
    );
  `)
  const load = db.prepare('SELECT state FROM attempts WHERE id = ?')
  const save = db.prepare('INSERT OR REPLACE INTO attempts VALUES (?, ?)')
  const seen = db.prepare('SELECT fact FROM receipts WHERE id = ? AND epoch = ? AND sequence = ?')
  const record = db.prepare('INSERT INTO receipts VALUES (?, ?, ?, ?)')
  const read = id => JSON.parse(load.get(id)?.state ?? 'null')

  function transact(fn) {
    db.exec('BEGIN IMMEDIATE')
    try {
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
    close: () => db.close(),
    grant: binding => transact(() => {
      const old = read(binding.operationId)
      if (old && keys.every(k => old[k] === binding[k])) return { status: 'duplicate', state: old }
      const state = bindAttempt(old, binding)
      save.run(state.operationId, JSON.stringify(state))
      return { status: 'bound', state }
    }),
    receive: event => transact(() => {
      const state = read(event.operationId)
      if (!state || keys.some(k => state[k] !== event[k])) return { status: 'mismatch' }
      if (!Number.isSafeInteger(event.sequence) || event.sequence < 1) return { status: 'invalid' }
      const key = [event.operationId, event.epoch, event.sequence]
      const fact = JSON.stringify([event.type, event.evidenceRef, event.activeUntil,
        event.writerStopped, event.reconciled])
      const previous = seen.get(...key)
      if (previous) return { status: previous.fact === fact ? 'duplicate' : 'conflict', state }
      if (event.sequence > state.sequence + 1) return { status: 'gap', state }
      const next = reduceReceipt(state, event)
      if (next === state) return { status: 'ignored', state }
      record.run(...key, fact)
      save.run(next.operationId, JSON.stringify(next))
      return { status: 'applied', state: next }
    })
  }
}
