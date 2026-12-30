import { createRequire } from 'node:module'
import { createHash } from 'node:crypto'
import { bindChecks } from '../loop/checks.js'
import { bindJournal } from '../runtime/index.js'
import { bindRegistry } from '../projects/registry.js'
import { assessCard } from '../workflow/index.js'

const terminal = status => status === 'done' || status === 'canceled'
const text = v => typeof v === 'string' && v.length <= 240 && !/[\u0000-\u001f]/.test(v)
const key = v => text(v) && v.length > 0 && v.trim() === v
const flag = v => typeof v === 'boolean'
function time(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError('invalid time')
  return value
}
const flags = ['active', 'needsOwner', 'paused', 'busy', 'authorized', 'resolved',
  'progress', 'hasNext', 'writerStopped', 'delivered', 'reviewed']
const fields = [
  'id', 'status', 'project', 'role', 'owner', 'priority', 'title', 'parent', 'template', 'sessionId',
  'retryAt', 'blockedBy', ...flags,
]

// Fixed projection order makes callback identity independent of JSON key order.
function pick(data, keys) {
  const clean = {}
  for (const key of keys) {
    // A prototype default cannot express an explicit resume in a callback.
    if (key === 'paused' && !Object.hasOwn(data, key)) continue
    const value = data[key]
    if (value === undefined) continue
    if (value !== null && !flag(value) && !Number.isFinite(value) && !text(value))
      throw new TypeError('invalid field')
    clean[key] = value
  }
  return clean
}

function project(input) {
  const card = pick(input, fields)
  if (!key(card.id) || !['pending','todo','in_progress','blocked','review','done','canceled'].includes(card.status) ||
      !flag(card.active) || !flag(card.needsOwner) || flags.some(k => k in card && !flag(card[k])))
    throw new TypeError('invalid card')
  // Keep an explicit navigation scope separate from candidate dispatch routes.
  if (key(card.sessionId) && key(input.deviceId) && key(input.workspaceId)) {
    card.deviceId = input.deviceId
    card.workspaceId = input.workspaceId
  }
  if (card.retryAt !== null) time(card.retryAt)
  if (input.requirements != null) {
    const { capabilities } = input.requirements
    if (!Array.isArray(capabilities) || ![...capabilities].every(key))
      throw new TypeError('invalid capabilities')
    card.requirements = pick(input.requirements, ['memoryMiB', 'diskMiB', 'maxCpuPercent'])
    card.requirements.capabilities = [...capabilities]
  }
  if (input.routes != null && !Array.isArray(input.routes)) throw new TypeError('invalid routes')
  if (input.routes != null) card.routes = input.routes.map(route => ({
    ...pick(route, ['deviceId']),
    pools: route.pools.map(pool => pick(pool, ['id', 'allowed', 'validUntil', 'remaining', 'reserved', 'cost', 'retryAt'])),
  }))
  return card
}

// The adapter authenticates the source before calling ingest.
export function openInbox(path, company, rules, clock) {
  const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite')
  const db = new DatabaseSync(path)
  db.exec(`
    PRAGMA busy_timeout = 3000;
    CREATE TABLE IF NOT EXISTS inbox_receipts (
      source TEXT NOT NULL, event_id TEXT NOT NULL, id TEXT NOT NULL,
      version INTEGER NOT NULL, digest TEXT NOT NULL, PRIMARY KEY (source, event_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS inbox_versions ON inbox_receipts (id, version);
    CREATE TABLE IF NOT EXISTS inbox_cards (
      id TEXT PRIMARY KEY, source TEXT NOT NULL, version INTEGER NOT NULL,
      card TEXT NOT NULL, history TEXT NOT NULL
    ) STRICT;
  `)
  let registry, checks
  db.exec('BEGIN IMMEDIATE')
  try {
    if (company) registry = bindRegistry(db, company)
    else if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='company_definition'").get())
      throw Error('company definition required')
    if (rules !== undefined) checks = bindChecks(db, structuredClone(company), rules, registry?.check)
    db.exec('COMMIT')
  } catch (error) {
    db.exec('ROLLBACK')
    db.close()
    throw error
  }
  const store = db.prepare('INSERT OR REPLACE INTO inbox_cards VALUES (?, ?, ?, ?, ?)')
  const current = db.prepare('SELECT * FROM inbox_cards WHERE id = ?')
  const receipt = db.prepare('SELECT digest FROM inbox_receipts WHERE source = ? AND event_id = ?')
  const prior = db.prepare('SELECT digest FROM inbox_receipts WHERE id = ? AND version = ?')
  const remember = db.prepare('INSERT INTO inbox_receipts VALUES (?, ?, ?, ?, ?)')

  function ingest({ source, eventId, version, card: input }, now) {
    time(now)
    if (!key(source) || !key(eventId) || !Number.isSafeInteger(version) || version <= 0)
      throw new TypeError('invalid event')
    const card = project(input)
    let payload = JSON.stringify(card)
    const digest = createHash('sha256').update(JSON.stringify([version, payload])).digest('hex')
    db.exec('BEGIN IMMEDIATE')
    try {
      registry?.check()
      const old = current.get(card.id)
      if (old && old.source !== source) throw new Error('card source conflict')
      const seen = receipt.get(source, eventId)
      const known = prior.get(card.id, version)
      if ((seen && seen.digest !== digest) || (known && known.digest !== digest))
        throw new Error('event or version conflict')
      if (!seen) remember.run(source, eventId, card.id, version, digest)
      const outcome = known ? 'duplicate' : old && version < old.version ? 'stale' : 'accepted'
      if (outcome === 'accepted') {
        const previous = old && JSON.parse(old.card)
        if (previous && terminal(previous.status) && previous.status !== card.status)
          throw new Error('terminal card cannot change state')
        // Deduplicate the source revision above, but persist the effective pause
        // with the stage change. Only an explicit false resumes a paused card.
        if (previous?.paused === true && card.paused === undefined) {
          card.paused = true
          payload = JSON.stringify(card)
        }
        const history = old ? JSON.parse(old.history) : []
        history.unshift({ type: card.status, at: now, decision: assessCard(card, now).reason })
        // Keep the display short without forgetting event IDs or version digests.
        registry?.apply(card, version)
        store.run(card.id, source, version, payload, JSON.stringify(history.slice(0, 8)))
      }
      db.exec('COMMIT')
      return outcome
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  // Local execution facts never mint an upstream version. Keep the original
  // event digest for replays. Later source revisions take precedence.
  function projectExecution(state, type, at) {
    const row = current.get(state.cardId)
    const card = row && JSON.parse(row.card)
    const same = row && row.version === state.version && card.sessionId === state.sessionId &&
      !company.paused && !card.paused && !terminal(card.status) && card.status !== 'review'
    if (type === 'bound' && (!same || card.writerStopped !== true || card.authorized !== true ||
        card.active || card.busy !== false || !['eligible','resume'].includes(assessCard(card, at).action)))
      throw Error('Card changed before reservation')
    if (!same) return
    time(at)
    const running = type === 'tool.result'
    const stopped = type === 'stopped'
    const pending = type === 'bound' || type === 'accepted'
    card.writerStopped = stopped
    card.active = running
    if (!pending) {
      card.status = running ? 'in_progress' : 'blocked'
      card.blockedBy = running ? null : 'evidence'
      card.busy = running
      card.retryAt = null
      card.hasNext = false
      if (running) card.progress = true
    }
    if (running) card.executionUntil = state.activeUntil
    else delete card.executionUntil
    const decision = {
      bound: '已为原会话预留资源，等待执行端签收',
      accepted: '执行端已签收，等待本轮工具结果',
      'tool.result': '原会话已返回本轮工具结果，等待后续回执',
      unobserved: '原会话的执行状态待核，保留写入保护',
      timeout: '签收或工具结果未在授权期内到达，核对原会话，保留写入保护',
      expired: '工具结果已过期，核对原会话，保留写入保护',
      stopped: '原执行已确认停写，核对交付物和下一步'
    }[type]
    const history = [{ type, at, decision }, ...JSON.parse(row.history)].slice(0,8)
    registry.apply(card, row.version)
    store.run(card.id, row.source, row.version, JSON.stringify(card), JSON.stringify(history))
  }

  const journal = clock && bindJournal(db, {check: registry.check, project: projectExecution, now: clock})
  const all = db.prepare('SELECT * FROM inbox_cards ORDER BY id')
  const elapsed = db.prepare(`SELECT * FROM inbox_cards
    WHERE json_extract(card, '$.retryAt') <= ?
      AND json_extract(card, '$.status') NOT IN ('done', 'canceled')
    ORDER BY json_extract(card, '$.retryAt'), id`)
  function view(row, now) {
    const card = JSON.parse(row.card)
    const events = JSON.parse(row.history)
    return { ...card, version: row.version, ...assessCard(card, now ?? events[0].at), events }
  }
  return {
    ingest, checks, journal, registry: registry?.snapshot,
    snapshot: () => all.all().map(row => view(row)),
    due: now => elapsed.all(time(now)).map(row => view(row, now)),
    close() { checks?.close(); db.close() },
  }
}
