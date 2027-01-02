import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBackoffService, registerBackoffTools, writeAudit } from '../packages/backoff/host.js'
import { backoffRoute } from '../packages/host/index.js'

const provider = 'tencent-intranet'
const flash = { provider, model: 'hy4.1-flash' }
const std = { provider, model: 'hy4std' }

function home() {
  return mkdtempSync(join(tmpdir(), 'company-backoff-'))
}

function executorService() {
  const state = { routes: [flash, std], models: [], defaults: { defaultCooldownMs: 18000000 } }
  return {
    state,
    snapshot: () => ({ routes: state.routes.map(r => ({ ...r })), models: [], defaults: state.defaults }),
    setRoutes: routes => { state.routes = routes.map(r => ({ ...r })); return { ok: true } },
    clearCooldown: () => ({ ok: true, cleared: 0 }),
  }
}

function hostCtx(service, root) {
  return {
    get(key) {
      if (key === 'ModelRoundRobinService') return service
      if (key === 'dshHomePath') return () => root
      return undefined
    },
    dshHomePath: () => root,
  }
}

test('without the executor every write is refused and nothing is audited', async () => {
  const root = home()
  const service = createBackoffService(hostCtx(undefined, root))
  assert.equal(service.available(), false)
  assert.deepEqual(service.snapshot(), { ok: false, reason: 'executor-unavailable' })
  const result = await service.setRoutes({ provider, models: ['hy4std'] },
    { actor: 'local_ai_16570', reason: 'budget rule' })
  assert.deepEqual(result, { ok: false, reason: 'executor-unavailable' })
})

test('an owner write reaches the executor and leaves an audit trail', async () => {
  const root = home()
  const executor = executorService()
  const service = createBackoffService(hostCtx(executor, root))
  const result = await service.setRoutes({ provider, models: ['hy4std'] },
    { actor: 'local_ai_16570', reason: 'budget rule v2' })
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.deepEqual(executor.state.routes, [std])
  const trail = readFileSync(join(root, 'state', 'company', 'backoff-audit.jsonl'), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line))
  assert.equal(trail.length, 1)
  assert.equal(trail[0].action, 'setRoutes')
  assert.equal(trail[0].actor, 'local_ai_16570')
  assert.equal(trail[0].reason, 'budget rule v2')
  assert.deepEqual(trail[0].before, [flash, std])
  assert.deepEqual(trail[0].after, [std])
})

test('the tools are offered only to the agents the owner allowed to write', async () => {
  const root = home()
  const executor = executorService()
  const service = createBackoffService(hostCtx(executor, root))
  const registered = []
  const ctx = {
    ...hostCtx(executor, root),
    tools: {
      include(scope) {
        registered.push(scope)
        return () => {}
      },
    },
  }
  registerBackoffTools(ctx, service)
  assert.equal(registered.length, 1)
  const scope = registered[0]
  // No writer is allowed yet.
  assert.deepEqual(scope.getAll({ id: 'local_ai_16570' }), [])
  assert.equal(scope.get('company_backoff_snapshot', { id: 'local_ai_16570' }), undefined)

  const allowed = 'local_ai_16570'
  mkdirSync(join(root, 'state', 'company'), { recursive: true })
  writeFileSync(join(root, 'state', 'company', 'backoff-writers.json'), JSON.stringify([allowed]))
  const tools = scope.getAll({ id: allowed })
  assert.equal(tools.length, 3)
  const names = tools.map(tool => tool.name).sort()
  assert.deepEqual(names, ['company_backoff_clear_cooldown', 'company_backoff_set_routes', 'company_backoff_snapshot'])

  // A tool call from an agent that is not allowed is refused.
  const stranger = await tools[0].execute({}, { agent: { id: 'local_ai_16403' } })
  assert.deepEqual(stranger, { ok: false, reason: 'not-authorized' })

  // The allowed agent may read, and may write with a stated reason.
  const snapshot = await scope.get('company_backoff_snapshot', { id: allowed })
    .execute({}, { agent: { id: allowed } })
  assert.equal(snapshot.ok, true)
  assert.deepEqual(snapshot.routes, [flash, std])
  const written = await scope.get('company_backoff_set_routes', { id: allowed })
    .execute({ provider, models: ['hy4std'], reason: 'drop the exhausted model' }, { agent: { id: allowed } })
  assert.equal(written.ok, true)
  assert.deepEqual(executor.state.routes, [std])
})

test('the owner route reads and writes the backoff rules of the machine', async () => {
  const root = home()
  const executor = executorService()
  const service = createBackoffService(hostCtx(executor, root))
  const route = backoffRoute(service)
  assert.equal(route.auth, 'required')
  const call = async (method, peer, body) => {
    const response = { setHeader() {}, end(value) { this.body = value } }
    const request = { method, headers: {}, url: '/' }
    if (body !== undefined) {
      request[Symbol.asyncIterator] = async function* () { yield Buffer.from(JSON.stringify(body)) }
    }
    await route.handler(request, response, peer)
    return response
  }
  const owner = { principal: { kind: 'owner' } }
  const read = await call('GET', owner)
  assert.equal(read.statusCode, 200)
  assert.deepEqual(JSON.parse(read.body).routes, [flash, std])
  const guest = await call('GET', { principal: { kind: 'guest' } })
  assert.equal(guest.statusCode, 403)
  const written = await call('POST', owner, { op: 'setRoutes', provider, models: ['hy4std'], reason: 'rule v3' })
  assert.equal(written.statusCode, 200)
  assert.deepEqual(JSON.parse(written.body).routes, [std])
  // A write without a reason is refused before it reaches the executor.
  const silent = await call('POST', owner, { op: 'setRoutes', provider, models: [flash] })
  assert.equal(silent.statusCode, 400)
  assert.deepEqual(executor.state.routes, [std])
  const unknown = await call('POST', owner, { op: 'installPlugin', reason: 'x' })
  assert.equal(unknown.statusCode, 400)
})

test('an audit line is one JSON object per line and never carries a provider message', async () => {
  const root = home()
  const executor = executorService()
  executor.snapshot = () => ({
    routes: [flash, std],
    models: [{ provider, model: 'hy4.1-flash', cooling: true, cooldownUntil: 1, failures: 2,
      message: 'raw provider text' }],
    defaults: {},
  })
  const ctx = hostCtx(executor, root)
  const written = writeAudit(ctx, { action: 'setRoutes', actor: 'a', reason: 'r', at: 1 })
  assert.equal(written.ok, true)
  const line = readFileSync(written.path, 'utf8')
  assert.equal(line.trim().split('\n').length, 1)
  assert.equal(line.includes('raw provider text'), false)
  assert.deepEqual(JSON.parse(line), { action: 'setRoutes', actor: 'a', reason: 'r', at: 1 })
})

// The Host settings service. The executor reads its configuration on every
// request, so this is the half of the channel that really enables the backoff.
function fakeSettings(initial = { routes: [flash, std] }, revision = 7) {
  const state = { routes: initial.routes.map(r => ({ ...r })), revision }
  const calls = []
  return {
    state,
    calls,
    describe() {
      return [{ ns: 'dsh-model-round-robin', value: { routes: state.routes.map(r => ({ ...r })) }, revision: state.revision }]
    },
    async update(ns, patch, expected) {
      calls.push({ ns, patch, expected })
      if (expected !== undefined && expected !== state.revision) return { ok: false, reason: 'settings-conflict' }
      state.routes = (patch?.routes ?? []).map(r => ({ ...r }))
      state.revision += 1
      return { ok: true }
    },
  }
}

function hostWithSettings(service, settings, root) {
  return {
    get(key) {
      if (key === 'ModelRoundRobinService') return service
      if (key === 'settings') return settings
      if (key === 'dshHomePath') return () => root
      return undefined
    },
  }
}

test('a write goes to the stored configuration first, then to the runtime', async () => {
  const root = home()
  const executor = executorService()
  const settings = fakeSettings()
  const service = createBackoffService(hostWithSettings(executor, settings, root))
  const result = await service.setRoutes({ provider, models: ['hy4std'] },
    { actor: 'local_ai_16570', reason: 'budget rule v4' })
  assert.equal(result.ok, true)
  assert.equal(result.changed, true)
  assert.equal(result.durable, true)
  assert.equal(settings.calls.length, 1)
  assert.equal(settings.calls[0].ns, 'dsh-model-round-robin')
  assert.deepEqual(settings.calls[0].patch.routes, [std])
  assert.equal(settings.calls[0].expected, 7)
  assert.deepEqual(settings.state.routes, [std])
  assert.deepEqual(executor.state.routes, [std])
  // The stored rules are part of the snapshot a caller reads.
  const view = service.snapshot()
  assert.deepEqual(view.config.routes, [std])
})

test('the same rules twice change nothing and touch no configuration', async () => {
  const root = home()
  const executor = executorService()
  const settings = fakeSettings()
  const service = createBackoffService(hostWithSettings(executor, settings, root))
  const result = await service.setRoutes({ provider, models: ['hy4.1-flash', 'hy4std'] },
    { actor: 'local_ai_16570', reason: 'budget rule v5' })
  assert.equal(result.ok, true)
  assert.equal(result.changed, false)
  assert.equal(settings.calls.length, 0)
})

test('a configuration that refuses the write leaves the runtime untouched', async () => {
  const root = home()
  const executor = executorService()
  const settings = fakeSettings()
  settings.update = async () => { throw new Error('settings-rejected') }
  const service = createBackoffService(hostWithSettings(executor, settings, root))
  const result = await service.setRoutes({ provider, models: ['hy4std'] },
    { actor: 'local_ai_16570', reason: 'probe' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'write-rejected')
  assert.deepEqual(executor.state.routes, [flash, std])
  assert.deepEqual(settings.state.routes, [flash, std])
})

test('a wrong answer after the write puts both the configuration and the runtime back', async () => {
  const root = home()
  const executor = executorService()
  const settings = fakeSettings()
  let reads = 0
  executor.snapshot = () => {
    reads++
    if (reads === 2) return { routes: [], models: [], defaults: {} }
    return { routes: executor.state.routes.map(r => ({ ...r })), models: [], defaults: {} }
  }
  const service = createBackoffService(hostWithSettings(executor, settings, root))
  const result = await service.setRoutes({ provider, models: ['hy4std'] },
    { actor: 'local_ai_16570', reason: 'probe' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'verify-failed')
  assert.equal(result.rolledBack, true)
  assert.deepEqual(settings.state.routes, [flash, std])
  assert.deepEqual(executor.state.routes, [flash, std])
})

test('without the settings service the write stays runtime-only and says so', async () => {
  const root = home()
  const executor = executorService()
  const service = createBackoffService(hostWithSettings(executor, undefined, root))
  const result = await service.setRoutes({ provider, models: ['hy4std'] },
    { actor: 'local_ai_16570', reason: 'probe' })
  assert.equal(result.ok, true)
  assert.equal(result.durable, false)
  assert.deepEqual(executor.state.routes, [std])
  assert.equal(service.config(), undefined)
})

// 预算部工具面必须能设置整条性价比链，而不只是最初的两条内部模型。
test('the owner write accepts the cost-score chain when a pool file exists', async () => {
  const root = home()
  const executor = executorService()
  const poolDir = join(root, 'state', 'company')
  mkdirSync(poolDir, { recursive: true })
  const chain = ['hy4std', 'hy4.1-flash', 'kimi-k3.2-flash', 'glm-5.3-flash-ioa',
    'gpt-6-luna', 'deepseek-v4.1-flash-ioa', 'mimo-v2.6-pro', 'glm-5.3-flashx-ioa']
  writeFileSync(join(poolDir, 'backoff-pool.v1.json'), JSON.stringify({
    routes: chain.map(model => ({ provider, model })),
    pool: chain.map(model => ({ id: model, mult: 0.1, S: 30, K: 1 })),
  }))
  const ctx = hostCtx(executor, root)
  const service = createBackoffService(ctx)
  const models = service.catalog?.()[provider] ?? []
  assert.deepEqual(models, chain)
  const result = await service.setRoutes({ provider, models: chain },
    { actor: 'local_ai_16570', reason: 'budget cost-score chain' })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(result.changed, true)
  assert.deepEqual(executor.state.routes.map(r => r.model), chain)
  // 池外模型仍要拒绝，不能因为开放了候选池就丢掉白名单。
  const denied = await service.setRoutes({ provider, models: ['echo'] },
    { actor: 'local_ai_16570', reason: 'must be refused' })
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'unknown-model')
})

test('without a pool file the owner write keeps the two-model baseline', async () => {
  const root = home()
  const executor = executorService()
  const service = createBackoffService(hostCtx(executor, root))
  assert.deepEqual(service.catalog()[provider], ['hy4.1-flash', 'hy4std'])
  const denied = await service.setRoutes({ provider, models: ['kimi-k3.2-flash'] },
    { actor: 'local_ai_16570', reason: 'outside baseline' })
  assert.equal(denied.reason, 'unknown-model')
})

// 宿主把 ctx.tools 作为注入服务：静态 inject 声明之外，注册必须在子 fiber 里做。
test('tools are registered through the injected tools service', async () => {
  const root = home()
  const executor = executorService()
  mkdirSync(join(root, 'state', 'company'), { recursive: true })
  writeFileSync(join(root, 'state', 'company', 'backoff-writers.json'),
    JSON.stringify(['local_ai_16570']))
  const service = createBackoffService(hostCtx(executor, root))
  const registry = { scopes: [] }
  const child = {
    tools: {
      include(scope) { registry.scopes.push(scope); return () => {} },
    },
  }
  const seen = []
  const ctx = {
    ...hostCtx(executor, root),
    inject(deps, callback) {
      seen.push(deps)
      if (deps.includes('tools')) callback(child)
      return () => {}
    },
  }
  registerBackoffTools(ctx, service)
  assert.ok(seen.some(deps => deps.includes('tools')), 'tools dependency must be injected')
  assert.equal(registry.scopes.length, 1)
  assert.equal(registry.scopes[0].getAll({ id: 'local_ai_16570' }).length, 3)
})

// HTalk 的 DSH 执行器可能把 agent 身份放在 name/agentId 字段里。
test('writer admission accepts the identity fields DSH passes for an agent', async () => {
  const root = home()
  const executor = executorService()
  mkdirSync(join(root, 'state', 'company'), { recursive: true })
  writeFileSync(join(root, 'state', 'company', 'backoff-writers.json'), JSON.stringify(['local_ai_16570']))
  const service = createBackoffService(hostCtx(executor, root))
  const registered = []
  const ctx = { ...hostCtx(executor, root), tools: { include(scope) { registered.push(scope); return () => {} } } }
  registerBackoffTools(ctx, service)
  const scope = registered[0]
  for (const shape of [{ name: 'local_ai_16570' }, { agentId: 'local_ai_16570' },
    { id: 'local_ai_16570' }, { agent: { id: 'local_ai_16570' } }]) {
    assert.equal(scope.getAll(shape).length, 3, JSON.stringify(shape))
  }
  assert.equal(scope.getAll({ name: 'someone-else' }).length, 0)
})
