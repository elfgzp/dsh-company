// Trusted adapters read facts. Only the original event and dispatch paths can
// authorize work. No job definitions or executable data come from a card.
const validId = (v) =>
  typeof v === 'string' && v.length > 0 && v.length <= 240 && v === v.trim() && !/[\u0000-\u001f]/.test(v)
const duration = (v) => Number.isSafeInteger(v) && v > 0 && v <= 31536000000
const limit = 4
const defaultTimeoutMs = 30000
const retryBaseMs = 1000
const maxBackoffMs = 900000
const maxFailures = 11

function nextRead(entry, at, value) {
  const { rule, target } = entry
  if (!rule.nextAt) return rule.everyMs ? at + rule.everyMs : null
  const next = rule.nextAt(at, value, target)
  if (next === null) return null
  if (!Number.isSafeInteger(next) || next <= at) throw TypeError('Expected a future deadline')
  return next
}

export function bindChecks(db, company, rules, checkVersion) {
  if (!company || !Array.isArray(rules)) throw TypeError('Expected company and check definitions')
  const ids = new Set()
  const definitions = rules.map((rule) => {
    if (
      !validId(rule?.id) ||
      ids.has(rule.id) ||
      !['company', 'project', 'stage'].includes(rule.scope) ||
      typeof rule.read !== 'function' ||
      (rule.publish !== undefined && typeof rule.publish !== 'function') ||
      (rule.scope === 'stage' && typeof rule.targets !== 'function') ||
      (rule.nextAt !== undefined && typeof rule.nextAt !== 'function') ||
      (rule.everyMs !== undefined && (!duration(rule.everyMs) || rule.nextAt)) ||
      (rule.timeoutMs !== undefined && !duration(rule.timeoutMs))
    )
      throw TypeError('Invalid check definition')
    ids.add(rule.id)
    return Object.freeze({ ...rule })
  })
  const key = (id, target) => JSON.stringify([company.id, company.version, id, target])
  db.exec(`CREATE TABLE IF NOT EXISTS company_checks (
    key TEXT PRIMARY KEY, due INTEGER, failures INTEGER NOT NULL, last_read INTEGER
  ) STRICT`)
  const load = db.prepare('SELECT * FROM company_checks')
  const save = db.prepare('INSERT OR REPLACE INTO company_checks VALUES (?,?,?,?)')
  const remove = db.prepare('DELETE FROM company_checks WHERE key=?')
  const restored = new Map(load.all().map((row) => [row.key, row]))
  const pending = new Set()
  let entries = new Map(),
    closed = false
  function persist(e) {
    save.run(e.key, e.due, e.failures, e.last)
  }
  function current(e) {
    return !closed && entries.get(e.key) === e
  }
  function sync(cards, registry, at) {
    const desired = new Map()
    const byId = new Map(cards.map((c) => [c.id, c]))
    function add(rule, target, sub) {
      if (!validId(target)) throw TypeError('Invalid check target')
      const k = key(rule.id, target)
      if (!desired.has(k)) desired.set(k, { rule, target, key: k, subscriptions: [] })
      if (sub) desired.get(k).subscriptions.push(sub)
    }
    for (const rule of definitions) {
      if (company.paused) break
      if (rule.scope === 'company') add(rule, company.id)
      if (rule.scope === 'project') for (const project of registry.projects) add(rule, project)
      if (rule.scope === 'stage')
        for (const sub of registry.subscriptions) {
          const targets = rule.targets(structuredClone(byId.get(sub.cardId)), structuredClone(sub))
          if (!Array.isArray(targets)) throw TypeError('Expected check targets')
          for (const target of new Set(targets)) add(rule, target, sub)
        }
    }
    const next = new Map()
    db.exec('BEGIN IMMEDIATE')
    try {
      checkVersion()
      for (const [k, e] of desired) {
        const old = entries.get(k)
        if (old) {
          next.set(k, old)
          continue
        }
        const saved = restored.get(k)
        e.due = saved ? saved.due : nextRead(e, at)
        e.failures = saved?.failures ?? 0
        e.last = saved?.last_read ?? null
        if (!saved) persist(e)
        next.set(k, e)
      }
      for (const k of [...entries.keys(), ...restored.keys()]) if (!next.has(k)) remove.run(k)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
    restored.clear()
    for (const [k, e] of entries) {
      if (!next.has(k)) e.run?.abort.abort()
      else {
        const subs = desired.get(k).subscriptions
        if (
          e.run &&
          (subs.length !== e.subscriptions.length ||
            subs.some((s, i) => s.key !== e.subscriptions[i].key || s.epoch !== e.subscriptions[i].epoch))
        )
          e.run.again = true
        e.subscriptions = subs
      }
    }
    entries = next
  }
  function deadline(e) {
    const retry = e.failures ? Infinity : e.retries[0] ?? Infinity
    return Math.min(e.due ?? Infinity, retry)
  }
  function refreshRetries(cards, append = false) {
    const times = new Map(cards.map((c) => [c.id, c.retryAt]))
    for (const e of entries.values()) {
      const retries = e.subscriptions
        .map((s) => times.get(s.cardId))
        .filter((at) => Number.isSafeInteger(at) && at > (e.last ?? -1))
      e.retries = (append ? e.retries.concat(retries) : retries).sort((a, b) => a - b)
    }
  }
  function invalidate(id, target, at) {
    if (closed || !validId(id) || !validId(target)) return false
    checkVersion()
    const e = entries.get(key(id, target))
    if (!e) return false
    if (e.failures && e.due > at) return true
    if (e.run) e.run.again = true
    if (e.due === null || e.due > at) {
      e.due = at
      persist(e)
    }
    return true
  }
  function next() {
    let at = Infinity
    for (const e of entries.values()) {
      if (e.run) at = Math.min(at, e.run.until)
      else if (pending.size < limit) at = Math.min(at, deadline(e))
    }
    return at
  }
  function start(e, { now, changed, arm, report }) {
    const abort = new AbortController()
    const ctx = { target: e.target, subscriptions: structuredClone(e.subscriptions), signal: abort.signal }
    const sampledAt = now()
    const run = { abort, until: sampledAt + (e.rule.timeoutMs ?? defaultTimeoutMs), again: false }
    e.run = run
    const stopped = new Promise((_, reject) =>
      abort.signal.addEventListener('abort', () => reject(Error('Check canceled')), { once: true })
    )
    // Keep the old due time durable until the read is acknowledged. A crash
    // can repeat a read, never a dispatch. Late results have no publication path.
    const task = (async () => {
      let update = false,
        failed = false,
        due = null
      try {
        const sample = Promise.resolve().then(() => {
          if (current(e) && !abort.signal.aborted && !run.again) return e.rule.read(ctx)
        })
        const value = await Promise.race([stopped, sample])
        if (!current(e)) return
        checkVersion()
        if (abort.signal.aborted || now() >= run.until) throw Error('Expired read')
        if (!run.again) {
          due = nextRead(e, now(), value)
          const result = e.rule.publish?.(value, ctx)
          if (result?.then) {
            Promise.resolve(result).catch(() => {})
            throw TypeError('Publish must be synchronous')
          }
          update = result === true
        }
      } catch {
        if (!current(e)) return
        failed = true
      }
      if (!current(e)) return
      checkVersion()
      const at = now()
      e.failures = failed ? Math.min(maxFailures, e.failures + 1) : 0
      if (!failed && !run.again) {
        e.last = sampledAt
        e.retries = e.retries.filter((time) => time > sampledAt)
      }
      e.due = run.again ? at : due
      if (failed) e.due = at + Math.min(maxBackoffMs, retryBaseMs * 2 ** (e.failures - 1))
      persist(e)
      if (failed) report(Error('Check read failed'))
      if (update && !run.again) changed()
    })()
      .catch(() => {
        // A newer company definition or an unavailable store fences this reader.
        closed = true
        report(Error('Check store needs reconciliation'))
      })
      .finally(() => {
        pending.delete(task)
        e.run = null
        arm()
      })
    pending.add(task)
  }
  return {
    sync(cards, registry, at) {
      sync(cards, registry, at)
      refreshRetries(cards)
    },
    includeQuotes: (rows) => refreshRetries(rows, true),
    invalidate,
    next: () => (closed ? Infinity : next()),
    tick(hooks) {
      if (closed) return
      checkVersion()
      const at = hooks.now()
      const due = []
      for (const e of entries.values()) {
        if (e.run) {
          if (e.run.until <= at) {
            e.run.until = Infinity
            e.run.abort.abort()
          }
        } else if (deadline(e) <= at) {
          // Record every due resource, even those waiting for a free slot.
          // A subsequent quote refresh can legitimately drop its old deadline.
          if (e.due === null || e.due > at) {
            e.due = deadline(e)
            persist(e)
          }
          due.push(e)
        }
      }
      due.sort((a, b) => deadline(a) - deadline(b))
      for (const e of due) {
        if (pending.size >= limit) break
        if (current(e)) start(e, hooks)
      }
    },
    state: () =>
      [...entries.values()].map((e) => ({
        id: e.rule.id,
        target: e.target,
        waiting: e.subscriptions.length,
        running: !!e.run,
        failures: e.failures,
        nextAt: Number.isFinite(deadline(e)) ? deadline(e) : null,
        lastReadAt: e.last
      })),
    settled: () => Promise.all([...pending]),
    close() {
      closed = true
      for (const e of entries.values()) e.run?.abort.abort()
    }
  }
}
