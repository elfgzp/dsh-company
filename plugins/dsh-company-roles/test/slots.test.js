import test from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, lstatSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openSlots } from '../slots.js'

const role = { project: 'demo', role: 'review', workspaceId: 'work' }
const create = { ...role, allowCreate: true, title: 'Demo review' }
function fixture(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'role-slots-')))
  const opens = [], spaces = [{ id: 'work', sessionIds: [] }, { id: 'other', sessionIds: [] }]
  const agents = new Map()
  const calls = { create: [], rename: [], set: [], unexpected: 0 }
  const forbidden = () => { calls.unexpected++; throw Error('unexpected command') }
  const f = { calls, dir, agents, spaces }
  f.seed = (id, workspaceId = 'work') => {
    const agent = { id, session: { id, preset: 'read-only' }, status: 'idle',
      inbox: { nextTurn: [], nextStep: [] }, followup: forbidden, steer: forbidden, inject: forbidden,
      state: { active: true, running: false, queue: [], pendingInput: [], cursor: 1 } }
    agents.set(id, agent)
    spaces.find(s => s.id === workspaceId).sessionIds.push(id)
    return agent
  }
  const ctx = f.ctx = {
    agents, workspaceRegistry: { list: () => spaces, archivedSessionIds: [] },
    permissionPresets: {
      current: s => s.preset, resolve: () => ({ sandbox: 'read-only' }),
      set: (s, preset) => { calls.set.push(s.id); s.preset = preset }
    },
    sessionController: {
      async create(input) {
        calls.create.push(input)
        await f.beforeCreate?.(input)
        const { sessionId, workspaceId } = input
        f.seed(sessionId, workspaceId).session.preset = 'default'
        return { sessionId }
      },
      async rename(input) {
        calls.rename.push(input)
        await f.beforeRename?.()
        return { title: input.title, seq: 2 }
      },
      async state({ sessionId }, signal) {
        assert.ok(signal instanceof AbortSignal)
        const state = agents.get(sessionId)?.state
        await f.duringState?.()
        return state
      },
      resolveAgent: forbidden, prompt: forbidden, selectModel: forbidden
    }
  }
  f.open = (deviceId = 'local', permissionPolicy) => {
    const store = openSlots(ctx, { dir, deviceId, permissionPolicy })
    opens.push(store)
    return store
  }
  t.after(() => {
    for (const store of opens) store.close()
    rmSync(dir, { force: true, recursive: true })
    assert.equal(calls.unexpected, 0)
  })
  return f
}

test('never adopts a personal session or creates without explicit opt-in', async t => {
  const f = fixture(t), store = f.open()
  f.seed('personal')
  assert.deepEqual(await store.resolve(role), { state: 'unbound', created: false })
  for (const bad of [{ ...role, allowCreate: 1 }, { ...create, sessionId: '' },
    { ...create, role: ' ' }, { ...create, prompt: 'unapproved' }, { ...create, title: 'bad\nname' }]) {
    assert.equal((await store.resolve(bad)).state, 'conflict')
  }
  assert.equal(f.calls.create.length, 0)
  assert.equal(f.calls.rename.length, 0)
  assert.equal(f.calls.set.length, 0)
})

test('one durable claim for two concurrent owners, one real create and no replacement across restart', async t => {
  const f = fixture(t), a = f.open(), b = f.open()
  f.seed('personal')
  let entered, resume
  const ready = new Promise(resolve => { entered = resolve })
  f.beforeCreate = () => new Promise(resolve => { resume = resolve; entered() })
  const first = a.resolve(create)
  await ready
  const second = await b.resolve(create)
  assert.equal(second.state, 'uncertain')
  assert.equal(second.created, false)
  resume()
  const result = await first
  const id = result.sessionId
  assert.match(id, /^session-[0-9a-f-]{36}$/)
  assert.equal(id, second.sessionId)
  assert.deepEqual(result, { state: 'idle', sessionId: id, created: true })
  assert.deepEqual(f.calls.create, [{ workspaceId: 'work', sessionId: id }])
  assert.deepEqual(f.calls.set, [id])
  assert.deepEqual(f.calls.rename, [{ sessionId: id, title: create.title }])
  a.close(); b.close()
  assert.deepEqual(await f.open().resolve(create), { ...result, created: false })
  assert.equal(f.calls.create.length, 1)
  assert.equal(f.calls.rename.length, 1)
  assert.equal(f.calls.set.length, 1)
})

test('bind an explicitly identified session exactly once and never mutate permissions or title', async t => {
  const f = fixture(t), store = f.open()
  const a = f.seed('named')
  const explicit = { ...role, sessionId: 'named', title: 'Ignore this' }
  const expected = { state: 'idle', sessionId: 'named', created: false }
  assert.deepEqual(await store.resolve(explicit), expected)
  assert.deepEqual(await store.resolve(create), expected)
  for (const change of [{ project: 'another' }, { role: 'other' }, { workspaceId: 'other' }, { sessionId: 'other' }]) {
    assert.equal((await store.resolve({ ...explicit, ...change })).state, 'conflict')
  }
  assert.equal((await f.open('remote').resolve(explicit)).state, 'conflict')
  a.session.preset = 'default'
  assert.deepEqual(await store.resolve(create), { ...expected, state: 'conflict' })
  f.agents.delete('named')
  assert.deepEqual(await store.resolve(create), { ...expected, state: 'offline' })
  f.spaces[0].sessionIds = []
  assert.deepEqual(await f.open().resolve(create), { ...expected, state: 'offline' })
  assert.deepEqual(f.calls, { create: [], rename: [], set: [], unexpected: 0 })
})

test('live agent and controller must both be quiet, permission and workspace must still match after awaiting', async t => {
  for (const [expected, change] of [
    ['busy', a => { a.status = 'running' }], ['busy', a => a.inbox.nextStep.push({})],
    ['busy', a => a.inbox.nextTurn.push({})], ['busy', a => { a.state.running = true }],
    ['busy', a => a.state.queue.push({})], ['busy', a => a.state.pendingInput.push('question')],
    ['offline', a => { a.state.active = false; a.state.queue = null }],
    ['uncertain', a => { a.state.queue = null }], ['uncertain', a => { a.state.cursor = -1 }],
    ['uncertain', () => { throw Error('missing sample') }],
    ['conflict', a => { a.session.preset = 'other' }],
    ['conflict', (a,f) => f.ctx.workspaceRegistry.archivedSessionIds.push(a.id)],
    ['conflict', (a,f) => f.spaces[1].sessionIds.push(a.id)],
    ['uncertain', (a,f) => f.agents.set(a.id, { ...a })]
  ]) {
    const f = fixture(t), store = f.open(), a = f.seed('bound')
    await store.resolve({ ...role, sessionId: a.id })
    f.duringState = () => change(a, f)
    assert.deepEqual(await store.resolve(create), { state: expected, sessionId: a.id, created: false }, String(change))
    assert.equal(f.calls.create.length, 0)
  }
})

test('only a live approval input can distinguish a waiting role from a running or queued agent', async t => {
  const f = fixture(t), store = f.open(), a = f.seed('bound')
  await store.resolve({ ...role, sessionId: a.id })
  a.status = 'running'
  a.inbox.nextTurn.push({id:'private-message'})
  a.state = { ...a.state, running: true, cursor: 45, pendingInput: ['question', 'approval'], reason: 'private' }
  const expected = { state: 'approval', sessionId: a.id, created: false, cursor: 45 }
  assert.deepEqual(await store.resolve(role), expected)
  a.session.seq = 46 // DSH next event, cursor is the latest committed event.
  assert.deepEqual(await store.resolve(role), expected)
  a.session.seq++
  assert.equal((await store.resolve(role)).state, 'uncertain')
  a.session.seq--
  for (const change of [{ pendingInput:['question'] }, { pendingInput:[] }, { pendingInput:['other'] },
    { sessionId:'another' }, { active:false }, { cursor:-1 }, { running:null }, { queue:null }]) {
    const before = a.state
    a.state = { ...before, ...change }
    const next = await store.resolve(role)
    assert.ok(!['idle', 'approval'].includes(next.state))
    assert.ok(!('cursor' in next))
    a.state = before
  }
  f.duringState = () => { a.session = { ...a.session } }
  assert.equal((await store.resolve(role)).state, 'uncertain')
  assert.deepEqual(f.calls, { create: [], rename: [], set: [], unexpected: 0 })
})

test('creation or setup uncertainty survives restart, late results after close do not take ownership', async t => {
  for (const failure of ['create', 'rename', 'close', 'different']) {
    const f = fixture(t), store = f.open()
    const fail = () => { throw Error('no acknowledgement') }
    if (failure === 'create') f.beforeCreate = fail
    if (failure === 'rename') f.beforeRename = fail
    if (failure === 'close') f.beforeCreate = () => store.close()
    if (failure === 'different') f.ctx.sessionController.create = async input => {
      f.calls.create.push(input)
      return { sessionId: 'unrelated' }
    }
    const one = await store.resolve(create)
    assert.equal(one.state, 'uncertain')
    assert.ok(one.sessionId)
    store.close()
    assert.deepEqual(await f.open().resolve(create), { state: 'uncertain', sessionId: one.sessionId, created: false })
    assert.equal(f.calls.create.length, 1)
    if (failure !== 'rename') assert.equal(f.calls.set.length, 0)
  }
})

test('reject untrusted placement and lost storage rather than resetting create history', async t => {
  const f = fixture(t)
  chmodSync(f.dir, 0o755)
  assert.throws(() => f.open())
  chmodSync(f.dir, 0o700)
  const store = f.open()
  await store.resolve(create)
  const file = join(f.dir, 'slots.sqlite')
  assert.equal(lstatSync(file).mode & 0o777, 0o600)
  renameSync(file, file + '.old')
  assert.equal((await store.resolve(create)).state, 'uncertain')
  store.close()
  assert.throws(() => f.open())
  const next = fixture(t)
  symlinkSync(join(next.dir, 'elsewhere'), join(next.dir, 'slots.sqlite-journal'))
  assert.throws(() => next.open())
})

test('an unexpected turn or session replacement during setup cannot take over an existing conversation', async t => {
  for (const mode of ['started', 'swapped', 'busy']) {
    const f = fixture(t), store = f.open()
    f.ctx.agents.turnBoundaryOf = () => ({ lastTurn: mode === 'started' ? 1 : 0, openTurnStartSeq: null })
    f.duringState = () => {
      const a = f.agents.get(f.calls.create[0].sessionId)
      if (mode === 'swapped') a.session = { ...a.session }
      if (mode === 'busy') a.inbox.nextTurn.push({})
    }
    const first = await store.resolve(create)
    assert.equal(first.state, 'uncertain')
    assert.equal((await f.open().resolve(create)).state, 'uncertain')
    assert.equal(f.calls.create.length, 1)
    assert.equal(f.calls.rename.length, 0)
    assert.equal(f.calls.set.length, 0)
  }
})

test('a second process cannot recreate an incomplete slot after an ambiguous host response', async t => {
  const { spawnSync } = await import('node:child_process')
  const f = fixture(t), store = f.open()
  f.beforeCreate = () => { throw Error('ambiguous') }
  const pending = await store.resolve(create)
  const url = new URL('../slots.js', import.meta.url).href
  const script = `
    import { openSlots } from ${JSON.stringify(url)}
    import { readFileSync } from 'node:fs'
    const {dir,spec} = JSON.parse(readFileSync(0,'utf8'))
    const db = openSlots({}, {dir,deviceId:'local'})
    console.log(JSON.stringify(await db.resolve(spec)))
    db.close()
  `
  const child = spawnSync(process.execPath, ['--input-type=module', '-e', script],
    { encoding: 'utf8', input: JSON.stringify({ dir: f.dir, spec: create }), timeout: 3000 })
  assert.equal(child.status, 0)
  assert.deepEqual(JSON.parse(child.stdout), pending)
})

test('wait for a deferred permission write and recheck ownership before naming', async t => {
  for (const lose of [true, false]) {
    const f = fixture(t), store = f.open()
    f.ctx.permissionPresets.set = async (s, preset) => {
      await Promise.resolve()
      s.preset = preset
      if (lose) f.agents.delete(s.id)
    }
    const result = await store.resolve(create)
    assert.equal(result.state, lose ? 'uncertain' : 'idle')
    assert.equal(f.calls.rename.length, lose ? 0 : 1)
  }
})

test('passive memberSeat fails if the slot changes during a controller read', async t => {
  const { DatabaseSync } = await import('node:sqlite')
  const { openDesk } = await import('../desk.js')
  const f = fixture(t), slots = f.open()
  f.seed('original')
  assert.equal((await slots.resolve({ ...role, sessionId:'original' })).state, 'idle')
  const desk = openDesk({ deviceId:'local', slots, bindings:()=>[create],
    resources:{ demand:()=>({ release:'1'.repeat(64), rows:[] }), onUpdate:()=>()=>{} } })
  t.after(()=>desk.close())
  const sample = ()=>desk.memberSeat(role.project,role.role)
  assert.equal((await sample()).sessionId,'original')
  let changed = 0
  f.duringState = () => {
    const db = new DatabaseSync(join(f.dir,'slots.sqlite'))
    try { changed = db.prepare("UPDATE slots SET session='replacement' WHERE session='original'").run().changes }
    finally { db.close() }
  }
  assert.equal(await sample(),null)
  assert.equal(changed,1)
  assert.deepEqual(f.calls,{ create:[], rename:[], set:[], unexpected:0 })
})

test('passive slot verification never enrolls an explicit id or allocates a session', async t => {
  const f = fixture(t), slots = f.open()
  f.seed('manual')
  for (const input of [{...role,sessionId:'manual'},create]) {
    assert.deepEqual(await slots.resolve(input,{passive:true}), {state:'unbound',created:false})
  }
  assert.deepEqual(await slots.resolve(role),{state:'unbound',created:false})
  assert.deepEqual(f.calls,{create:[],rename:[],set:[],unexpected:0})
})

const inherited = { project: role.project, role: role.role, mode: 'inherit' }
function permissionHost(f) {
  f.ctx.permissionPresets.defaultPreset = 'workspace-write'
  f.ctx.permissionPresets.resolve = preset => {
    if (!['workspace-write','read-only'].includes(preset)) throw Error('unknown')
    return { sandbox:preset, approval:'ask' }
  }
  const original = f.ctx.sessionController.create
  f.ctx.sessionController.create = async input => {
    const reply = await original(input)
    f.agents.get(reply.sessionId).session.preset = f.ctx.permissionPresets.defaultPreset
    return reply
  }
}

test('a host default belongs to a new session of the exact opted-in position only', async t => {
  const f = fixture(t)
  permissionHost(f)
  const policy = [{...inherited}, {...inherited,role:'observer',mode:'read-only'}]
  const slots = f.open('local',policy)
  policy[0].mode = 'read-only'
  const created = await slots.resolve(create)
  assert.equal(created.created,true)
  assert.equal(f.calls.set.length,0)
  assert.equal(f.agents.get(created.sessionId).session.preset,'workspace-write')
  assert.equal(created.state,'idle')
  assert.equal(created.readOnly,false)
  assert.deepEqual(slots.permission(role),{
    mode:'inherit',preset:'workspace-write',sandbox:'workspace-write',approval:'ask'
  })
  for (const changed of [{role:'observer'},{project:'another'}]) {
    const input = {...create,...changed}
    const fixed = await slots.resolve(input)
    assert.equal(fixed.state,'idle')
    assert.deepEqual(slots.permission(input),{mode:'read-only',preset:'read-only',sandbox:'read-only',approval:'ask'})
  }
  assert.equal(f.calls.set.length,2)
  slots.close()
  const reopened = f.open()
  assert.notEqual((await reopened.resolve(create)).state,'idle')
  assert.equal(reopened.permission(role).preset,'workspace-write')
  assert.equal(f.calls.set.length,2)
  assert.equal(f.calls.create.length,3)
})

test('inherit does not require a read-only setter and never falls back to writing permissions', async t => {
  for (const mode of ['ok','missing','overridden','approval','changed']) {
    const f = fixture(t)
    permissionHost(f)
    const presets = f.ctx.permissionPresets
    delete presets.set
    if (mode==='missing') delete presets.defaultPreset
    if (mode==='overridden') f.beforeCreate=()=>{presets.defaultPreset='read-only'}
    if (mode==='approval') f.duringState=()=>{f.agents.get(f.calls.create[0].sessionId).state.pendingInput=['approval']}
    if (mode==='changed') f.beforeRename=()=>{f.agents.get(f.calls.create[0].sessionId).session.preset='read-only'}
    const slots = f.open('local',[inherited])
    const result = await slots.resolve(create)
    if (mode==='missing') assert.equal(f.calls.create.length,0)
    if (mode==='ok') assert.equal(slots.permission(role).preset,'workspace-write')
    else {
      assert.equal(result.state,'uncertain')
      assert.equal(slots.permission(role),null)
      assert.equal((await slots.resolve(create)).state,'uncertain')
    }
    assert.equal(f.calls.set.length,0)
  }
})

test('an owner change while checking a fresh session is never overwritten by fixed read-only', async t => {
  const f = fixture(t)
  permissionHost(f)
  f.duringState=()=>{f.agents.get(f.calls.create[0].sessionId).session.preset='read-only'}
  const slots = f.open()
  assert.equal((await slots.resolve(create)).state,'uncertain')
  assert.deepEqual(f.calls.set,[])
  assert.deepEqual(f.calls.rename,[])
})

test('a Cordis service wrapper may change identity without changing its underlying preset',async t=>{
  for (const inherit of [true,false]) {
    const f=fixture(t)
    permissionHost(f)
    const service=f.ctx.permissionPresets
    Object.defineProperty(f.ctx,'permissionPresets',{get:()=>new Proxy(service,{})})
    const slots=f.open('local',inherit?[inherited]:[])
    const result=await slots.resolve(create)
    assert.equal(slots.permission(role)?.preset,inherit?'workspace-write':'read-only')
    assert.equal(result.state,'idle')
    if (inherit) assert.equal(result.readOnly,false)
    assert.equal(f.calls.set.length,inherit?0:1)
  }
})

test('a preset already changed by an owner before create replies is never reset',async t=>{
  const f=fixture(t)
  permissionHost(f)
  const original=f.ctx.sessionController.create
  f.ctx.sessionController.create=async input=>{
    const reply=await original(input)
    f.agents.get(reply.sessionId).session.preset='owner-choice'
    return reply
  }
  assert.equal((await f.open().resolve(create)).state,'uncertain')
  assert.equal(f.calls.set.length,0)
})

test('invalid, ambiguous or per-card permission overrides cannot authorize inheritance', async t => {
  const f = fixture(t)
  for (const bad of [null, {}, [null], [inherited,inherited], [{...inherited,mode:'all'}],
    [{...inherited,role:' '}], [{...inherited,extra:true}], [{...inherited,project:undefined}]]) {
    assert.throws(()=>f.open('local',bad))
  }
  const slots = f.open()
  assert.equal((await slots.resolve({...create,permissionPolicy:[inherited]})).state,'conflict')
  assert.equal((await slots.resolve({...create,mode:'inherit'})).state,'conflict')
  assert.equal(f.calls.create.length,0)
})

test('host readiness under an inherited preset survives restart, busy work and approvals without a new grant',async t=>{
  const f=fixture(t)
  permissionHost(f)
  const first=f.open('local',[inherited])
  const {sessionId}=await first.resolve(create)
  first.close()
  const slots=f.open('local',[inherited]), a=f.agents.get(sessionId)
  f.ctx.permissionPresets.defaultPreset='read-only'
  const ready={state:'idle',readOnly:false,created:false,sessionId}
  assert.deepEqual(await slots.resolve(role),ready)
  a.inbox.nextTurn.push({})
  assert.deepEqual(await slots.resolve(role),{...ready,state:'busy'})
  a.status='running'
  a.state={...a.state,pendingInput:['approval'],running:true,cursor:19}
  assert.deepEqual(await slots.resolve(role),{...ready,state:'approval',cursor:19})
  a.status='idle'
  a.inbox.nextTurn=[]
  a.state={...a.state,pendingInput:[],running:false}
  f.duringState=()=>{a.session.preset='read-only'}
  assert.equal((await slots.resolve(role)).state,'uncertain')
  f.duringState=null
  assert.equal((await slots.resolve(role)).state,'idle')
  a.session.preset='custom'
  assert.equal((await slots.resolve(role)).state,'uncertain')
  assert.equal(f.calls.set.length,0)
  assert.equal(f.calls.create.length,1)
})
