// Host-side wiring of the company backoff channel.
//
// The company process runs inside the DeepSeek Harness Host, so the executor
// is reached through the Cordis service registry — no socket, no file, no
// second process. The Remote service of dsh-model-round-robin publishes
// `snapshot()`, `setRoutes(routes)` and `clearCooldown(key)` under the ctx key
// `ModelRoundRobinService`.

import { appendFileSync, mkdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { applyPolicy, assertAction, clearCooldown, readSnapshot, KNOWN_MODELS, KNOWN_PROVIDERS } from './index.js'

/** The ctx key of the executor's Remote service. */
export const EXECUTOR_KEY = 'ModelRoundRobinService'

/** The ctx key of the Host settings service. */
export const SETTINGS_KEY = 'settings'

/** The settings namespace of the round-robin plugin, which is its profile entry id. */
export const SETTINGS_NS = 'dsh-model-round-robin'

/** Where the audit trail lives, relative to the DSH home. */
export const AUDIT_PATH = ['state', 'company', 'backoff-audit.jsonl']

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const routeMetadataKeys = ['score', 'cost', 'value', 'reliability', 'sustainabilityFactor', 'policyRateLimitHits',
  'sustainabilityStatus', 'runwayMs', 'quotaResetAt', 'quotaWindow', 'estimated', 'internal', 'unrated', 'strategyScored']
function storedRoute(entry) {
  const row = { provider: entry.provider, model: entry.model }
  for (const key of routeMetadataKeys) {
    const value = entry[key]
    if (key === 'sustainabilityStatus' && !['unknown', 'at-risk', 'sustainable'].includes(value)) continue
    if (key === 'quotaWindow' && (typeof value !== 'string' || value.length > 96)) continue
    if (['estimated', 'internal', 'unrated', 'strategyScored'].includes(key)) { if (value === true) row[key] = true; continue }
    const valid = key === 'sustainabilityFactor'
      ? Number.isFinite(value) && value >= 0 && value <= 1
      : key === 'policyRateLimitHits'
        ? Number.isSafeInteger(value) && value >= 0 && value <= 1000
      : Number.isFinite(value) && value >= 0
    if (value !== undefined && typeof value === 'number' && valid) row[key] = value
  }
  return row
}

function dshHome(ctx) {
  try {
    const home = ctx?.get?.('dshHomePath')?.()
    if (typeof home === 'string' && home.length > 0) return home
  } catch { /* Fall through to the environment. */ }
  const env = process.env.DSH_HOME
  if (typeof env === 'string' && env.length > 0) return env
  return join(homedir(), '.dsh')
}

/**
 * Append one record to the audit trail. The trail is append-only and private
 * to the machine. A failed write is reported, never silently swallowed.
 *
 * @param {object} ctx - the Host context.
 * @param {object} record - the record to append.
 * @returns {{ok: boolean, path?: string, reason?: string}} the outcome.
 */
export function writeAudit(ctx, record) {
  try {
    const path = join(dshHome(ctx), ...AUDIT_PATH)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    appendFileSync(path, `${JSON.stringify(record)}\n`, { mode: 0o600 })
    return { ok: true, path }
  } catch (error) {
    return { ok: false, reason: 'audit-unavailable' }
  }
}

/**
 * Read the agent ids that may write backoff rules. The list is a private
 * machine-local file, written by the machine owner. An absent or unreadable
 * list grants nothing.
 *
 * @param {object} ctx - the Host context.
 * @returns {string[]} the allowed agent ids.
 */
export function readWriters(ctx) {
  try {
    const path = join(dshHome(ctx), 'state', 'company', 'backoff-writers.json')
    const parsed = JSON.parse(readFileSync(path, 'utf8'))
    if (!Array.isArray(parsed)) return []
    return parsed.filter(id => typeof id === 'string' && /^local_ai_[1-9][0-9]{0,15}$/.test(id))
  } catch { return [] }
}

/**
 * Create the company backoff service.
 *
 * The service is the only writer of the executor's priority list on this
 * machine. It accepts a budget policy, never a raw route list from a caller
 * that has not been checked, and it refuses every action outside the
 * infrastructure layer.
 *
 * @param {object} ctx - the Host context.
 * @param {{target?: string, writers?: () => string[]}} [options] - the wiring options.
 * @returns {object} the service.
 */
export function createBackoffService(ctx, options = {}) {
  const target = options.target ?? 'default'
  const writers = options.writers ?? (() => readWriters(ctx))
  const audit = record => writeAudit(ctx, record)
  // 候选池文件由策略层 5h 自愈维护：预算部的受控写入白名单跟着实算链走，
  // 不写死模型清单。没有池文件时回落到最初的两模型基线。
  const catalog = options.catalog ?? (() => readPoolCatalog(dshHome(ctx)))
  // The executor is read live from the service registry. A Host that does not
  // publish it simply has no backoff channel, and every write is refused.
  const executor = () => {
    try {
      const service = ctx?.get?.(EXECUTOR_KEY)
      return service ?? undefined
    } catch { return undefined }
  }
  // The stored rules live in the plugin configuration. The executor reads
  // them on every request, so this is the half that actually enables the
  // backoff; the runtime write below only makes it take effect at once.
  const settings = () => {
    try {
      const service = ctx?.get?.(SETTINGS_KEY)
      return service ?? undefined
    } catch { return undefined }
  }
  const readConfig = () => {
    const service = settings()
    if (service === undefined || typeof service.describe !== 'function') return undefined
    let forms
    try { forms = service.describe() } catch { return undefined }
    const list = Array.isArray(forms) ? forms : []
    const form = list.find(entry => entry?.ns === SETTINGS_NS) ??
      list.find(entry => entry?.id === SETTINGS_NS)
    if (form === undefined || form === null) return undefined
    const value = form.value ?? {}
    const section = Array.isArray(value.namespaces)
      ? value.namespaces.find(entry => entry?.ns === SETTINGS_NS)?.value ?? value
      : value
    const routes = Array.isArray(section.routes) ? section.routes : []
    const config = { routes: routes
      .filter(entry => entry !== null && typeof entry === 'object')
      .map(storedRoute) }
    const revision = form.revision ?? value.revision
    if (Number.isSafeInteger(revision)) config.revision = revision
    return config
  }
  const writeConfig = async (routes, revision) => {
    const service = settings()
    if (service === undefined || typeof service.update !== 'function') return { ok: false, reason: 'settings-unavailable' }
    try {
      await service.update(SETTINGS_NS, { routes: routes.map(storedRoute) }, revision)
      return { ok: true }
    } catch { return { ok: false, reason: 'settings-rejected' } }
  }
  const backoffTarget = () => {
    const service = executor()
    if (service === undefined) return undefined
    return {
      snapshot: () => service.snapshot(),
      setRoutes: routes => service.setRoutes(routes),
      clearCooldown: key => service.clearCooldown(key),
      readConfig,
      writeConfig,
    }
  }

  const facade = {
    version: 1,
    /** Whether the executor is mounted in this Host. */
    available() { return executor() !== undefined },
    /** The stored rules of this machine, when the Host publishes them. */
    config() { return readConfig() },
    /** The current backoff state of this machine. */
    snapshot() {
      const service = backoffTarget()
      if (service === undefined) return { ok: false, reason: 'executor-unavailable' }
      const view = { ok: true, ...readSnapshot(service) }
      const config = readConfig()
      if (config !== undefined) view.config = config
      return view
    },
    /**
     * Set the priority list of this machine.
     *
     * @param {object} policy - the budget policy.
     * @param {{actor?: string, reason?: string}} [meta] - who and why.
     * @returns {Promise<object>} the outcome.
     */
    async setRoutes(policy, meta = {}) {
      const service = backoffTarget()
      if (service === undefined) return { ok: false, reason: 'executor-unavailable' }
      const allowed = catalog()
      return applyPolicy(service, {
        policy, actor: meta?.actor, reason: meta?.reason, audit, target,
        options: { providers: KNOWN_PROVIDERS, catalog: allowed },
      })
    },
    /** 本次受控写入允许的模型 id（按 provider）。 */
    catalog() { return catalog() },
    /**
     * Clear the cooldown of one model, or of every model.
     *
     * @param {string} [key] - the `provider/model` key.
     * @param {{actor?: string, reason?: string}} [meta] - who and why.
     * @returns {Promise<object>} the outcome.
     */
    async clearCooldown(key, meta = {}) {
      const service = backoffTarget()
      if (service === undefined) return { ok: false, reason: 'executor-unavailable' }
      return clearCooldown(service, { key, actor: meta?.actor, reason: meta?.reason, audit, target })
    },
    /** The actions this service may perform. */
    actions() { return assertAction('setRoutes') },
    /** The agent ids that may write on this machine. */
    writers() { return writers() },
    dispose() { /* Nothing to release: the executor is read live. */ },
  }
  return facade
}

const identifier = { type: 'string', pattern: '^local_ai_[1-9][0-9]{0,15}$' }
const reason = { type: 'string', minLength: 1, maxLength: 200 }
const models = { type: 'array', items: { type: 'string', minLength: 1, maxLength: 64 }, minItems: 1, maxItems: 8 }
const output = {
  schema: { type: 'object', additionalProperties: true },
  render: (_args, value) => [{ type: 'text', text: JSON.stringify(value) }],
}


/** 从候选池文件读出受控写入白名单；缺文件或非法形状时回落基线。 */
function readPoolCatalog(home) {
  let data
  try { data = JSON.parse(readFileSync(join(home, ...['state', 'company', 'backoff-pool.v1.json']), 'utf8')) }
  catch { return { ...KNOWN_MODELS } }
  const routes = Array.isArray(data?.routes) ? data.routes : []
  const allowed = {}
  for (const entry of routes) {
    if (entry === null || typeof entry !== 'object') continue
    if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
    if (!KNOWN_PROVIDERS.includes(entry.provider)) continue
    if (!Array.isArray(allowed[entry.provider])) allowed[entry.provider] = []
    if (!allowed[entry.provider].includes(entry.model)) allowed[entry.provider].push(entry.model)
  }
  return Object.keys(allowed).length > 0 ? allowed : { ...KNOWN_MODELS }
}

/**
 * Register the backoff tools with the Host, so a role inside the company flow
 * can read and set the backoff rules of this machine.
 *
 * @param {object} ctx - the Host context.
 * @param {object} service - the backoff service.
 * @returns {() => void} the disposer.
 */
export function registerBackoffTools(ctx, service) {
  // 老宿主（DevCloud 的 0.4.0-rc.2）用 Cordis `inject('tools')` 才允许读 ctx.tools。
  // 不注入就访问会抛 `cannot get property "tools" without inject`，整条公司插件链
  // 卡在 pending。新版宿主没有 inject 或注入为 no-op，行为保持原样。
  try {
    if (typeof ctx?.inject === 'function') {
      let release = () => {}
      // Cordis 的 inject(inject, callback) 会开一个子 fiber：子 ctx 里
      // `tools` 才可读，且 callback 在依赖就绪后自动执行。
      ctx.inject(['tools'], (injectedCtx) => {
        release = registerBackoffToolsNow(injectedCtx ?? ctx, service)
      })
      return () => { try { release() } catch { /* 已释放 */ } }
    }
  } catch { /* 注入失败按无工具面处理，不阻塞其它公司插件。 */ }
  return registerBackoffToolsNow(ctx, service)
}

/** 真正做注册的那半（ctx.tools 已可读）。 */
function registerBackoffToolsNow(ctx, service) {
  const releases = []
  const tools = new Map()
  const definitions = {
    company_backoff_snapshot: [
      '读取本机模型退避状态：优先级列表、各模型冷却情况和默认冷却时长。只读，不消耗任何额度。',
      {},
    ],
    company_backoff_set_routes: [
      '设置本机模型退避规则：给出互为退避的模型优先级顺序。只能设置基础设施层退避规则，不授权付费用量、不改执行器本体、不派单、不外发。必须写明依据。',
      { provider: { type: 'string', minLength: 1, maxLength: 64 }, models, reason },
    ],
    company_backoff_clear_cooldown: [
      '清除本机某个模型的冷却状态（provider/model），或省略 key 清除全部。不得用于绕过配额，不得授权付费用量。必须写明依据。',
      { key: { type: 'string', minLength: 1, maxLength: 128 }, reason },
    ],
  }
  for (const [name, [description, properties]] of Object.entries(definitions)) {
    const parameters = {
      type: 'object', properties, additionalProperties: false,
      required: Object.keys(properties).filter(key => key !== 'key'),
    }
    tools.set(name, {
      name, description, output, parameters,
      async execute(input, exec) {
        if (exec?.signal?.aborted) return { ok: false, reason: 'aborted' }
        if (!plain(input) || !parameters.required.every(key => Object.hasOwn(input, key))) {
          return { ok: false, reason: 'bad-request' }
        }
        const id = writerId(exec?.agent)
        if (id === undefined) return { ok: false, reason: 'not-authorized' }
        const agent = id
        try {
          if (name === 'company_backoff_snapshot') return service.snapshot()
          if (name === 'company_backoff_set_routes') {
            const planned = service.setRoutes({ provider: input.provider, models: input.models },
              { actor: agent, reason: input.reason })
            return planned
          }
          return service.clearCooldown(input.key, { actor: agent, reason: input.reason })
        } catch { return { ok: false, reason: 'unavailable' } }
      },
    })
  }
  // HTalk 的 DSH 执行器在不同版本里把 agent 身份放在 id / name / agentId /
  // 嵌套 agent.id；只要其中一个精确命中机主名单就放行，不放宽到模糊匹配。
  const writerId = agent => {
    if (typeof agent !== 'object' || agent === null) return undefined
    const candidates = [agent.id, agent.name, agent.agentId, agent.agent?.id]
    return candidates.find(id => typeof id === 'string' && service.writers().includes(id))
  }
  const admitted = agent => writerId(agent) !== undefined
  // A Host without a tool registry offers no tool surface at all.
  if (typeof ctx?.tools?.include !== 'function' && typeof ctx?.tools?.register !== 'function') {
    return () => {}
  }
  try {
    if (typeof ctx.tools.include === 'function') {
      releases.push(ctx.tools.include({
        get: (name, agent) => {
          if (!tools.has(name)) return undefined
          return admitted(agent) ? tools.get(name) : undefined
        },
        getAll: agent => admitted(agent) ? [...tools.values()] : [],
      }))
    } else {
      for (const tool of tools.values()) {
        releases.push(ctx.tools.register(tool, { when: ({ agent }) => service.writers().includes(agent?.id) }))
      }
    }
  } catch (error) {
    for (const release of releases.splice(0).reverse()) {
      try { release() } catch { /* Continue removing the remaining hooks. */ }
    }
    throw error
  }
  return () => {
    for (const release of releases.splice(0).reverse()) {
      try { release() } catch { /* Continue removing the remaining hooks. */ }
    }
  }
}
