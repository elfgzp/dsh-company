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

// Only the host can configure creation. Never derive a mode from work items,
// existing bindings, or the current default of a previously opened session.
export function creationPolicy(rows = []) {
  check(Array.isArray(rows) && rows.length <= 128 && Reflect.ownKeys(rows).length === rows.length + 1)
  const seen = new Set(), result = []
  for (let i = 0; i < rows.length; i++) {
    const row = Object.getOwnPropertyDescriptor(rows, i)?.value
    check(row && [Object.prototype, null].includes(Object.getPrototypeOf(row)) &&
      Reflect.ownKeys(row).length === 3 && ['project','role','mode'].every(key => {
        const field = Object.getOwnPropertyDescriptor(row, key)
        return field?.enumerable && text(field.value)
      }))
    const { project, role, mode } = row, key = JSON.stringify([project, role])
    check(['read-only','inherit'].includes(mode) && !seen.has(key))
    seen.add(key)
    result.push(Object.freeze({ project, role, mode }))
  }
  return Object.freeze(result)
}

function presetInfo(presets, preset) {
  // A session-only auto selection may mask an explicit approval override.
  check(text(preset) && !['custom','auto'].includes(preset))
  const { sandbox, approval } = presets.resolve(preset)
  check(text(sandbox) && text(approval))
  return { preset, sandbox, approval }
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

export async function bounded(fn, ms, parent) {
  const abort = new AbortController()
  check(!parent?.aborted)
  let timer, cancel
  const timeout = new Promise((_, reject) => {
    cancel = () => { abort.abort(); reject(Error('Session response unavailable')) }
    timer = setTimeout(cancel, ms)
    parent?.addEventListener('abort', cancel, {once:true})
  })
  try { return await Promise.race([fn(abort.signal), timeout]) }
  finally { clearTimeout(timer); parent?.removeEventListener('abort', cancel) }
}

// Read both the live inbox and the controller. No implicit activation, queue
// mutation or model request. An idle sample is not permission to dispatch.
async function inspect(ctx, spec, id, current, { preparing = false, inherit = false, signal } = {}) {
  const agent = ctx.agents.get(id), session = agent?.session
  let permission
  // A host can be idle without satisfying the business receiver's read-only
  // contract. Preserve that distinction for the desk and passive probes.
  function observed(state) {
    return permission && permission.preset !== 'read-only' ? { state, readOnly:false } : { state }
  }
  function local() {
    current()
    const mismatch = placement(ctx, spec.workspaceId, id)
    if (mismatch) return mismatch
    if (!agent) return 'offline'
    if (ctx.agents.get(id) !== agent || agent.session !== session) return 'uncertain'
    if (agent.id !== id || session?.id !== id) return 'conflict'
    if (!preparing) {
      const presets = ctx.permissionPresets, preset = presets.current(session)
      if (inherit) {
        const info = presetInfo(presets, preset)
        if (permission && (permission.preset !== preset || permission.sandbox !== info.sandbox ||
            permission.approval !== info.approval)) return 'uncertain'
        permission = info
      } else if (preset !== 'read-only') return 'conflict'
      if (preset === 'read-only' && (permission ?? presets.resolve(preset))?.sandbox !== 'read-only') return 'conflict'
    }
    const { nextTurn, nextStep } = agent.inbox ?? {}
    if (!Array.isArray(nextTurn) || !Array.isArray(nextStep)) return 'uncertain'
    if (agent.status === 'running' || nextTurn.length || nextStep.length) return 'busy'
    if (agent.status !== 'idle') return 'uncertain'
  }
  const initial = local()
  // A tool awaiting a human decision still has a running agent. Only the
  // controller can distinguish that wait from ordinary work or a question.
  if (initial && (preparing || initial !== 'busy')) return { state:initial }
  const state = await bounded(child => ctx.sessionController.state({ sessionId: id }, child), 2000, signal)
  const changed = local()
  if (changed && changed !== 'busy') return { state:changed }
  if (state?.sessionId !== undefined && state.sessionId !== id) return { state:'conflict' }
  if (state?.active === false) return { state:'offline' }
  if (state?.active !== true || !Number.isSafeInteger(state.cursor) || state.cursor < 0 ||
      !Array.isArray(state.queue) || !Array.isArray(state.pendingInput)) return { state:'uncertain' }
  if (!preparing && typeof state.running === 'boolean' && state.pendingInput.includes('approval')) {
    if (session.seq !== undefined && session.seq - 1 !== state.cursor) return { state:'uncertain' }
    return { ...observed('approval'), cursor: state.cursor }
  }
  if (initial === 'busy' || changed === 'busy' || state.running === true || state.queue.length || state.pendingInput.length)
    return observed('busy')
  if (state.running !== false) return { state:'uncertain' }
  return observed('idle')
}

export function openSlots(ctx, { dir, deviceId, permissionPolicy }) {
  check(text(deviceId))
  // Cordis may issue a fresh context proxy on every service read.
  const original = service => service?.[Symbol.for('cordis.original')] ?? service
  const services = ['companyResources','workspaceRegistry','sessionController','permissionPresets','agents']
    .map(key => [key, original(ctx[key])])
  const policy = creationPolicy(permissionPolicy)
  const modeFor = ({project,role}) => policy.find(p => p.project === project && p.role === role)?.mode ?? 'read-only'
  const slotKey = ({project,role,workspaceId}) =>
    createHash('sha256').update(JSON.stringify([deviceId, project, role, workspaceId])).digest('hex')
  const { db, guard } = storage(dir)
  let closed = false
  try {
    const read = db.prepare('SELECT session,ready FROM slots WHERE slot=?')
    const registered = db.prepare('SELECT 1 FROM slots WHERE session=? AND ready=1')
    const claim = db.prepare('INSERT INTO slots(slot,session,ready) VALUES(?,?,?) ON CONFLICT DO NOTHING')
    const claimMember = db.prepare(`INSERT INTO slots(slot,session,ready)
      SELECT ?,?,0 WHERE NOT EXISTS(SELECT 1 FROM slots WHERE ready=0) ON CONFLICT DO NOTHING`)
    const complete = db.prepare('UPDATE slots SET ready=1 WHERE slot=? AND session=? AND ready=0')
    function tracks(id) {
      try {
        if (closed || !text(id)) return false
        guard()
        return !!registered.get(id)
      } catch { return false }
    }
    function permission(spec) {
      try {
        if (closed || !valid(spec)) return null
        guard()
        const key = slotKey(spec), row = read.get(key)
        if (row?.ready !== 1 || (spec.sessionId && spec.sessionId !== row.session)) return null
        const id = row.session, agent = ctx.agents.get(id), session = agent?.session
        const active = () => agent?.id === id && session?.id === id && ctx.agents.get(id) === agent &&
          agent.session === session && !placement(ctx, spec.workspaceId, id)
        if (!active()) return null
        const presets = ctx.permissionPresets
        const info = presetInfo(presets, presets.current(session))
        guard()
        const latest = read.get(key)
        if (latest?.ready !== 1 || latest.session !== id || !active() || presets.current(session) !== info.preset) return null
        return { mode:modeFor(spec), ...info }
      } catch { return null }
    }
    async function resolve(input, options) {
      let id, created = false
      const result = state => ({ state, ...(id ? { sessionId: id } : {}), created })
      try {
        if (!valid(input)) return result('conflict')
        const spec = { ...input }
        const { project, role, workspaceId, sessionId } = spec
        const key = slotKey(spec), inherit = modeFor(spec) === 'inherit'
        const member = options?.member, signal = member?.signal
        let committed
        // The workflow cannot choose a session or share a member workspace.
        // A late reply after cancellation must leave the reservation unready.
        const current = () => {
          check(!closed)
          guard()
          if (!member) return
          check(!sessionId && spec.allowCreate === true && !signal.aborted && member.current(committed) === true &&
            !closed && !signal.aborted && services.every(([key, value]) => original(ctx[key]) === value))
          const spaces = ctx.workspaceRegistry.list().filter(w => w.id === workspaceId)
          const ids = spaces[0]?.sessionIds
          check(spaces.length === 1 && Array.isArray(ids) &&
            (id ? ids.length === 1 && ids[0] === id : ids.length === 0))
        }
        check(!closed)
        guard()
        let row = read.get(key)
        id = row?.session
        if (member) current()
        if (!row) {
          if (options?.passive || (!sessionId && spec.allowCreate !== true)) return result('unbound')
          id = sessionId
          const problem = placement(ctx, workspaceId, id)
          if (problem) return result(problem)
          let expected, defaultPreset
          if (!sessionId) {
            const api = ctx.sessionController, presets = ctx.permissionPresets
            check([api?.create, api?.rename, api?.state, presets?.current, presets?.resolve, ctx.agents?.get]
              .every(fn => typeof fn === 'function'))
            defaultPreset = presets.defaultPreset
            if (inherit) expected = presetInfo(presets, defaultPreset)
            else check(typeof presets.set === 'function' && presets.resolve('read-only')?.sandbox === 'read-only')
            id = 'session-' + randomUUID()
          }
          // Commit before the first await. A competing process can observe the
          // reservation but cannot issue a second create, even after a crash.
          const won = (member ? claimMember.run(key, id) : claim.run(key, id, sessionId ? 1 : 0)).changes === 1
          row = read.get(key)
          if (!row) return result('conflict')
          if (won && !sessionId) {
            const reply = await bounded(() => ctx.sessionController.create({ workspaceId, sessionId: id }), 15000, signal)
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
            const initial = ctx.permissionPresets.current(session), seq = session.seq
            if (defaultPreset !== undefined && initial !== defaultPreset) return result('uncertain')
            if ((await inspect(ctx, spec, id, current, {preparing:true,signal})).state !== 'idle') return result('uncertain')
            if (!blank() || seq !== session.seq || !text(initial) ||
                ctx.permissionPresets.current(session) !== initial) return result('uncertain')
            // DSH pins its default during agent/created. Inheritance never
            // calls set, even if setup fails or the host default changes.
            if (!inherit) {
              const presets = ctx.permissionPresets
              check(presets.resolve('read-only')?.sandbox === 'read-only')
              await bounded(() => presets.set(session, 'read-only'), 5000, signal)
            }
            const confirmed = () => {
              if (!blank()) return false
              const presets = ctx.permissionPresets, preset = presets.current(session)
              if (!inherit) return preset === 'read-only' && presets.resolve(preset)?.sandbox === 'read-only'
              const actual = presetInfo(presets, preset)
              return preset === expected.preset && actual.sandbox === expected.sandbox && actual.approval === expected.approval
            }
            if (!confirmed()) return result('uncertain')
            const title = spec.title ?? project + ' · ' + role
            const named = await bounded(() => ctx.sessionController.rename({ sessionId: id, title }), 5000, signal)
            if (!text(named?.title) || !confirmed())
              return result('uncertain')
            check(complete.run(key, id).changes === 1)
            row = read.get(key)
            check(row?.ready === 1 && row.session === id)
            // Only our own successful reservation can now appear in the
            // navigation registry. Existing or unready slots never get this.
            if (member) committed = Object.freeze({ workspaceId, sessionId: id })
          }
        }
        id = row.session
        if (sessionId && sessionId !== id) return result('conflict')
        if (row.ready !== 1) return result('uncertain')
        const sample = await inspect(ctx, spec, id, current, {inherit,signal})
        // A roster without a pinned session relies on this row. The database
        // may have been updated in place while the controller was reading.
        const latest = read.get(key)
        if (latest?.session !== id || latest.ready !== 1) return result('conflict')
        return { ...sample, sessionId:id, created }
      } catch { return result('uncertain') }
    }
    function close() {
      if (!closed) db.close()
      closed = true
    }
    return Object.freeze({ resolve, permission, tracks, close })
  } catch (error) { db.close(); throw error }
}
