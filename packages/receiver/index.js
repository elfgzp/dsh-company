import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

const requestKeys = ['operationId', 'deviceId', 'runId', 'cardId', 'domain', 'sessionId', 'poolId']
const commandKeys = [...requestKeys, 'reservationId']
const routeKeys = ['quoteId', 'provider', 'modelId', 'poolId', 'deviceId']
const named = value => typeof value === 'string' && !!value && value === value.trim() && !/[\u0000-\u001f\u007f]/.test(value)
const positive = value => Number.isSafeInteger(value) && value > 0
const exact = (obj, keys) => obj && typeof obj === 'object' && !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length && keys.every(key => Object.hasOwn(obj, key))

function identity(command, preflight = false) {
  const keys = preflight ? requestKeys : commandKeys
  if (!exact(command, [...keys, 'epoch', 'version', 'validUntil', 'selection']) ||
      !keys.every(k => named(command[k]))) return null
  const { cardId, domain, sessionId, epoch, version, validUntil, selection } = command
  if (![epoch, version, validUntil].every(positive) || !exact(selection, [...routeKeys, 'windows']) ||
      !routeKeys.every(k => named(selection[k])) || command.poolId !== selection.quoteId ||
      command.deviceId !== selection.deviceId || !Array.isArray(selection.windows) ||
      !selection.windows.length) return null
  const windows = new Map()
  for (const w of selection.windows) {
    if (!exact(w, ['windowId', 'unit', 'cost']) || !named(w.windowId) || !named(w.unit) ||
        !Number.isFinite(w.cost) || w.cost < 0 || windows.has(w.windowId)) return null
    windows.set(w.windowId, [w.unit, w.cost])
  }
  // Before a budget hold exists, only its id and the final fingerprint
  // are unknown. SQL NULL cannot match either NOT NULL column. The actual
  // claim always requires both and repeats the entire conflict check.
  const fingerprint = preflight ? null : digest([commandKeys.map(k => command[k]), epoch, version, validUntil,
    routeKeys.map(k => selection[k]), [...windows]])
  return { card: digest(cardId), domain: digest(domain), room: digest(sessionId),
    operation: digest(command.operationId), epoch, version,
    run: digest(command.runId), reservation: preflight ? null : digest(command.reservationId),
    fingerprint }
}

// Query a separately opened ledger without performing schema writes. Expiry
// does not erase an outstanding claim. The caller must check authority,
// time, session events and the actual stop independently.
export function receiverClaimed(db, command, messageId) {
  try {
    const record = identity(command)
    if (!record || !named(messageId)) return false
    return !!db.prepare(`SELECT 1 FROM receiver WHERE released=0
      AND fingerprint=:fingerprint AND message=:message AND card=:card AND domain=:domain
      AND room=:room AND operation=:operation AND epoch=:epoch AND version=:version
      AND run=:run AND reservation=:reservation`).get({ ...record, message: digest(messageId) })
  } catch {
    return false
  }
}

// A local fence for trusted issuers, not a grant of authority. A crash after
// claiming is ambiguous: keep the fence until explicit stop and reconciliation.
export function openReceiver(path, { now = Date.now } = {}) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(path)
  db.exec(`PRAGMA synchronous=FULL;
    CREATE TABLE IF NOT EXISTS receiver (
      fingerprint TEXT PRIMARY KEY, message TEXT UNIQUE NOT NULL,
      card TEXT NOT NULL, domain TEXT NOT NULL, room TEXT NOT NULL,
      operation TEXT NOT NULL, epoch INTEGER NOT NULL, version INTEGER NOT NULL,
      run TEXT UNIQUE NOT NULL, reservation TEXT UNIQUE NOT NULL,
      released INTEGER NOT NULL DEFAULT 0, UNIQUE(operation,epoch), UNIQUE(card,version)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS receiver_card ON receiver(card) WHERE released=0;
    CREATE UNIQUE INDEX IF NOT EXISTS receiver_domain ON receiver(domain) WHERE released=0;
    CREATE UNIQUE INDEX IF NOT EXISTS receiver_room ON receiver(room) WHERE released=0`)
  // A successful preflight is advisory. Check generation fences inside the
  // INSERT so concurrent connections cannot race the high-water marks.
  const conflict = `SELECT 1 FROM receiver WHERE fingerprint=:fingerprint
    OR run=:run OR reservation=:reservation OR (card=:card AND version>=:version)
    OR (operation=:operation AND (epoch>=:epoch OR card<>:card OR domain<>:domain))
    OR (released=0 AND (card=:card OR domain=:domain OR room=:room))`
  const seen = db.prepare(conflict)
  const insert = db.prepare(`INSERT INTO receiver
    (fingerprint,message,card,domain,room,operation,epoch,version,run,reservation)
    SELECT :fingerprint,:message,:card,:domain,:room,:operation,:epoch,:version,:run,:reservation
    WHERE NOT EXISTS (${conflict}) ON CONFLICT DO NOTHING`)
  const release = db.prepare('UPDATE receiver SET released=1 WHERE fingerprint=? AND message=? AND released=0')
  let closed = false
  function attempt(command, effect, { fresh = true, preflight = false } = {}) {
    if (closed) return false
    try {
      const record = identity(command, preflight)
      if (!record) return false
      if (fresh) {
        const at = now()
        if (!Number.isSafeInteger(at) || at < 0 || command.validUntil <= at) return false
      }
      return effect(record)
    } catch {
      // Includes busy or failed writes. No caller may deliver on uncertainty.
      return false
    }
  }
  return Object.freeze({
    canReserve(request) {
      return attempt(request, record => !seen.get(record), { preflight: true })
    },
    canClaim(command) {
      return attempt(command, record => !seen.get(record))
    },
    claim(command, messageId) {
      return named(messageId) && attempt(command, record =>
        insert.run({ ...record, message: digest(messageId) }).changes === 1)
    },
    release(command, messageId, proof) {
      return named(messageId) && proof?.writerStopped === true && proof.reconciled === true &&
        attempt(command, record => release.run(record.fingerprint, digest(messageId)).changes === 1, { fresh: false })
    },
    close() {
      if (!closed) db.close()
      closed = true
    }
  })
}
