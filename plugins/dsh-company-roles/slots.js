import { createHash, randomUUID } from 'node:crypto'
import { closeSync, lstatSync, openSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const check = ok => { if (!ok) throw Error('Role registry unavailable') }
const text = s => typeof s === 'string' && s.length > 0 && s.length <= 240 && s.trim() === s &&
  !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s)
const keys = ['project', 'role', 'workspaceId', 'sessionId', 'allowCreate', 'title']
function valid(spec) {
  if (!spec || ![Object.prototype, null].includes(Object.getPrototypeOf(spec))) return false
  const own = Reflect.ownKeys(spec)
  return ['project', 'role', 'workspaceId'].every(k => own.includes(k)) && own.every(k => {
    const field = Object.getOwnPropertyDescriptor(spec, k)
    return keys.includes(k) && field.enumerable && Object.hasOwn(field, 'value') &&
      (k === 'allowCreate' ? typeof field.value === 'boolean' : text(field.value))
  })
}

// Protect the binding history across restarts. A missing or replaced database
// in a registered directory requires reconciliation, never a fresh create.
function storage(dir) {
  const file = join(dir, 'slots.sqlite'), pin = join(dir, 'slots.pin')
  function inspect(path, directory = false) {
    const s = lstatSync(path, { bigint: true, throwIfNoEntry: false })
    if (!s) return
    check(!process.getuid || s.uid === BigInt(process.getuid()))
    check(directory ? s.isDirectory() && (s.mode & 0o7777n) === 0o700n :
      s.isFile() && s.nlink === 1n && (s.mode & 0o7777n) === 0o600n)
    return [s.dev, s.ino, s.birthtimeNs].join('/')
  }
  function identity() {
    check(isAbsolute(dir) && realpathSync(dir) === dir)
    const home = inspect(dir, true)
    check(home && !inspect(file + '-wal') && !inspect(file + '-shm'))
    const current = inspect(file)
    const journal = inspect(file + '-journal')
    check(current || !journal)
    return current && home + '/' + current
  }
  const first = identity()
  if (!first) {
    check(!inspect(pin))
    closeSync(openSync(file, 'wx', 0o600))
  }
  const expected = first || identity()
  function guard() {
    check(expected && identity() === expected && inspect(pin) && lstatSync(pin).size <= 256 &&
      readFileSync(pin, 'utf8') === expected)
  }
  if (first) guard()
  const db = new DatabaseSync(file)
  try {
    db.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA busy_timeout=1000')
    if (!first) {
      db.exec(`CREATE TABLE slots (
        slot TEXT PRIMARY KEY, session TEXT UNIQUE NOT NULL,
        ready INTEGER NOT NULL CHECK(ready IN (0,1))
      ) STRICT`)
      writeFileSync(pin, expected, { flag: 'wx', mode: 0o600, flush: true })
    }
    guard()
    return { db, guard }
  } catch (error) { db.close(); throw error }
}

export function placement(ctx, workspaceId, sessionId) {
  const registry = ctx.workspaceRegistry
  const spaces = registry.list()
  if (!Array.isArray(spaces) || !Array.isArray(registry.archivedSessionIds) ||
      spaces.some(s => !Array.isArray(s?.sessionIds))) return 'uncertain'
  const targets = spaces.filter(w => w.id === workspaceId)
  if (!targets.length) return 'offline'
  if (targets.length !== 1) return 'conflict'
  if (!sessionId) return
  if (registry.archivedSessionIds.includes(sessionId)) return 'conflict'
  const members = spaces.filter(w => w.sessionIds.includes(sessionId))
  if (!members.length) return 'offline'
  if (members.length !== 1 || members[0] !== targets[0] ||
      members[0].sessionIds.filter(id => id === sessionId).length !== 1) return 'conflict'
}

export async function bounded(fn, ms) {
  const abort = new AbortController()
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => { abort.abort(); reject(Error('Session response unavailable')) }, ms)
  })
  try { return await Promise.race([fn(abort.signal), timeout]) }
  finally { clearTimeout(timer) }
}

// Read both the live inbox and the controller. No implicit activation, queue
// mutation or model request. An idle sample is not permission to dispatch.
async function inspect(ctx, spec, id, current, preparing = false) {
  const agent = ctx.agents.get(id), session = agent?.session
  function local() {
    current()
    const mismatch = placement(ctx, spec.workspaceId, id)
    if (mismatch) return mismatch
    if (!agent) return 'offline'
    if (ctx.agents.get(id) !== agent || agent.session !== session) return 'uncertain'
    if (agent.id !== id || session?.id !== id) return 'conflict'
    if (ctx.permissionPresets.resolve('read-only')?.sandbox !== 'read-only' ||
        (!preparing && ctx.permissionPresets.current(session) !== 'read-only')) return 'conflict'
    const { nextTurn, nextStep } = agent.inbox ?? {}
    if (!Array.isArray(nextTurn) || !Array.isArray(nextStep)) return 'uncertain'
    if (agent.status === 'running' || nextTurn.length || nextStep.length) return 'busy'
    if (agent.status !== 'idle') return 'uncertain'
  }
  const initial = local()
  // A tool awaiting a human decision still has a running agent. Only the
  // controller can distinguish that wait from ordinary work or a question.
  if (initial && (preparing || initial !== 'busy')) return initial
  const state = await bounded(signal => ctx.sessionController.state({ sessionId: id }, signal), 2000)
  const changed = local()
  if (changed && changed !== 'busy') return changed
  if (state?.sessionId !== undefined && state.sessionId !== id) return 'conflict'
  if (state?.active === false) return 'offline'
  if (state?.active !== true || !Number.isSafeInteger(state.cursor) || state.cursor < 0 ||
      !Array.isArray(state.queue) || !Array.isArray(state.pendingInput)) return 'uncertain'
  if (!preparing && typeof state.running === 'boolean' && state.pendingInput.includes('approval')) {
    if (session.seq !== undefined && session.seq - 1 !== state.cursor) return 'uncertain'
    return { state: 'approval', cursor: state.cursor }
  }
  if (initial === 'busy' || changed === 'busy' || state.running === true || state.queue.length || state.pendingInput.length) return 'busy'
  if (state.running !== false) return 'uncertain'
  return 'idle'
}

export function openSlots(ctx, { dir, deviceId }) {
  check(text(deviceId))
  const { db, guard } = storage(dir)
  let closed = false
  try {
    const read = db.prepare('SELECT session,ready FROM slots WHERE slot=?')
    const claim = db.prepare('INSERT INTO slots(slot,session,ready) VALUES(?,?,?) ON CONFLICT DO NOTHING')
    const complete = db.prepare('UPDATE slots SET ready=1 WHERE slot=? AND session=? AND ready=0')
    async function resolve(input, options) {
      let id, created = false
      const result = state => ({ state, ...(id ? { sessionId: id } : {}), created })
      try {
        if (!valid(input)) return result('conflict')
        const spec = { ...input }
        const { project, role, workspaceId, sessionId } = spec
        const key = createHash('sha256').update(JSON.stringify([deviceId, project, role, workspaceId])).digest('hex')
        const current = () => { check(!closed); guard() }
        current()
        let row = read.get(key)
        if (!row) {
          if (options?.passive || (!sessionId && spec.allowCreate !== true)) return result('unbound')
          id = sessionId
          const problem = placement(ctx, workspaceId, id)
          if (problem) return result(problem)
          if (!sessionId) {
            const api = ctx.sessionController, presets = ctx.permissionPresets
            check([api?.create, api?.rename, api?.state, presets?.set, presets?.current, ctx.agents?.get]
              .every(fn => typeof fn === 'function') && presets.resolve('read-only')?.sandbox === 'read-only')
            id = 'session-' + randomUUID()
          }
          // Commit before the first await. A competing process can observe the
          // reservation but cannot issue a second create, even after a crash.
          const won = claim.run(key, id, sessionId ? 1 : 0).changes === 1
          row = read.get(key)
          if (!row) return result('conflict')
          if (won && !sessionId) {
            const reply = await bounded(() => ctx.sessionController.create({ workspaceId, sessionId: id }), 15000)
            if (reply?.sessionId !== id) return result('uncertain')
            created = true
            current()
            const agent = ctx.agents.get(id), session = agent?.session
            // Recheck after every asynchronous setup operation. Neither a
            // newly started turn nor an agent replacement may inherit setup.
            const blank = () => {
              current()
              if (ctx.agents.get(id) !== agent || agent?.session !== session || session?.id !== id ||
                  agent.status !== 'idle' || agent.inbox?.nextTurn?.length !== 0 ||
                  agent.inbox?.nextStep?.length !== 0 || placement(ctx, workspaceId, id)) return false
              if (!ctx.agents.turnBoundaryOf) return true
              const boundary = ctx.agents.turnBoundaryOf(session)
              return boundary?.lastTurn === 0 && boundary.openTurnStartSeq === null
            }
            if (await inspect(ctx, spec, id, current, true) !== 'idle') return result('uncertain')
            if (!blank()) return result('uncertain')
            await bounded(() => ctx.permissionPresets.set(session, 'read-only'), 5000)
            if (!blank() || ctx.permissionPresets.current(session) !== 'read-only') return result('uncertain')
            const title = spec.title ?? project + ' · ' + role
            const named = await bounded(() => ctx.sessionController.rename({ sessionId: id, title }), 5000)
            if (!blank() || !text(named?.title) || ctx.permissionPresets.current(session) !== 'read-only')
              return result('uncertain')
            check(complete.run(key, id).changes === 1)
            row = read.get(key)
          }
        }
        id = row.session
        if (sessionId && sessionId !== id) return result('conflict')
        if (row.ready !== 1) return result('uncertain')
        const sample = await inspect(ctx, spec, id, current)
        // A roster without a pinned session relies on this row. The database
        // may have been updated in place while the controller was reading.
        const latest = read.get(key)
        if (latest?.session !== id || latest.ready !== 1) return result('conflict')
        return sample.state === 'approval' ? { ...result('approval'), cursor: sample.cursor } : result(sample)
      } catch { return result('uncertain') }
    }
    function close() {
      if (!closed) db.close()
      closed = true
    }
    return Object.freeze({ resolve, close })
  } catch (error) { db.close(); throw error }
}
