// Company-process backoff policy.
//
// This is the only place where a budget decision becomes a routing
// instruction for the execution layer. It may set the *infrastructure* backoff
// rules of one machine: which models back each other up, in which order, and
// how long a default cooldown lasts. It may not authorize paid usage, modify
// the executor, dispatch work, or reach outside the company.
//
// The executor is the Host-side Remote service of dsh-model-round-robin:
// `snapshot()`, `setRoutes(routes)` and `clearCooldown(key)`. The service is
// injected, so this module never reaches for a file, a socket or a process.

/** The only actions the budget role may perform on the execution layer. */
export const BACKOFF_ACTIONS = Object.freeze(['snapshot', 'setRoutes', 'clearCooldown'])

/**
 * Model ids that really exist under the approved providers. A model id that
 * is missing here would be accepted by the executor and then silently route
 * nowhere, so the check happens before any write.
 */
export const KNOWN_MODELS = Object.freeze({
  'tencent-intranet': Object.freeze(['hy4.1-flash', 'hy4std']),
})

/** The approved providers. Anything else is a different entitlement. */
export const KNOWN_PROVIDERS = Object.freeze(Object.keys(KNOWN_MODELS))

/** A priority list longer than this is not a backoff order. */
export const MAX_ROUTES = 8

/** The longest cooldown the infrastructure layer accepts, in milliseconds. */
export const MAX_COOLDOWN_MS = 86400000

const providerId = /^[a-z0-9][a-z0-9-]{0,63}$/
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = value => typeof value === 'string' && value.trim().length > 0 && value.trim().length <= 200

function routeView(entry) {
  const route = { provider: entry.provider, model: entry.model }
  for (const key of ['score', 'cost', 'value', 'reliability', 'sustainabilityFactor', 'policyRateLimitHits']) {
    const value = entry[key]
    const valid = key === 'sustainabilityFactor'
      ? Number.isFinite(value) && value >= 0 && value <= 1
      : key === 'policyRateLimitHits'
        ? Number.isSafeInteger(value) && value >= 0 && value <= 1000
      : Number.isFinite(value) && value >= 0
    if (typeof value === 'number' && valid) route[key] = value
  }
  for (const key of ['estimated', 'internal', 'unrated']) if (entry[key] === true) route[key] = true
  if (entry.strategyScored === true) route.strategyScored = true
  if (['sustainable', 'at-risk', 'unknown'].includes(entry.sustainabilityStatus)) route.sustainabilityStatus = entry.sustainabilityStatus
  if (Number.isSafeInteger(entry.runwayMs) && entry.runwayMs >= 0) route.runwayMs = entry.runwayMs
  if (Number.isSafeInteger(entry.quotaResetAt) && entry.quotaResetAt > 0) route.quotaResetAt = entry.quotaResetAt
  if (typeof entry.quotaWindow === 'string' && entry.quotaWindow.length <= 96) route.quotaWindow = entry.quotaWindow
  return route
}

const stable = value => Array.isArray(value) ? value.map(stable) :
  plain(value) ? Object.fromEntries(Object.keys(value).filter(key => value[key] !== undefined).sort()
    .map(key => [key, stable(value[key])])) : value

/**
 * Decide whether an action stays inside the infrastructure layer.
 *
 * @param {unknown} action - the requested action.
 * @returns {{ok: true}|{ok: false, reason: string}} the decision.
 */
export function assertAction(action) {
  return typeof action === 'string' && BACKOFF_ACTIONS.includes(action)
    ? { ok: true }
    : { ok: false, reason: 'action-not-allowed' }
}

/**
 * Map a budget backoff policy onto the executor's priority list.
 *
 * Two policy shapes are accepted: `{provider, models}` where the order of
 * `models` is the priority, and `{routes}` where the order is already the
 * priority list. The provider of a model is never guessed.
 *
 * @param {unknown} policy - the budget policy.
 * @param {{providers?: string[], catalog?: Record<string, string[]>}} [options] - the approved ids.
 * @returns {{ok: true, routes: Array<{provider: string, model: string}>}|{ok: false, reason: string}}
 */
export function planRoutes(policy, options = {}) {
  if (!plain(policy)) return { ok: false, reason: 'bad-policy' }
  const providers = options.providers ?? KNOWN_PROVIDERS
  const catalog = options.catalog ?? KNOWN_MODELS
  let entries
  if (Array.isArray(policy.routes)) {
    entries = policy.routes
  } else if (Array.isArray(policy.models)) {
    if (typeof policy.provider !== 'string' || !providerId.test(policy.provider)) {
      return { ok: false, reason: 'bad-provider' }
    }
    entries = policy.models.map(model => ({ provider: policy.provider, model }))
  } else {
    return { ok: false, reason: 'bad-policy' }
  }
  if (entries.length === 0) return { ok: false, reason: 'no-models' }
  if (entries.length > MAX_ROUTES) return { ok: false, reason: 'too-many-models' }
  const routes = []
  const seen = new Set()
  for (const entry of entries) {
    if (!plain(entry)) return { ok: false, reason: 'bad-route' }
    const { provider, model } = entry
    if (typeof provider !== 'string' || !providerId.test(provider)) return { ok: false, reason: 'bad-provider' }
    if (typeof model !== 'string' || model.length === 0 || model.length > 64 || /\s/.test(model)) {
      return { ok: false, reason: 'bad-model' }
    }
    if (!providers.includes(provider)) return { ok: false, reason: 'provider-not-allowed' }
    const known = catalog[provider]
    if (Array.isArray(known) && !known.includes(model)) return { ok: false, reason: 'unknown-model' }
    const key = `${provider}/${model}`
    if (seen.has(key)) return { ok: false, reason: 'duplicate-model' }
    seen.add(key)
    const route = { provider, model }
    for (const key of ['score', 'cost', 'value', 'reliability', 'sustainabilityFactor', 'policyRateLimitHits']) {
      const value = entry[key]
      const valid = key === 'sustainabilityFactor'
        ? Number.isFinite(value) && value >= 0 && value <= 1
        : key === 'policyRateLimitHits'
          ? Number.isSafeInteger(value) && value >= 0 && value <= 1000
        : Number.isFinite(value) && value >= 0
      if (typeof value === 'number' && valid) route[key] = value
    }
    if (entry.strategyScored === true) route.strategyScored = true
    for (const key of ['estimated', 'internal', 'unrated']) if (entry[key] === true) route[key] = true
    if (['sustainable', 'at-risk', 'unknown'].includes(entry.sustainabilityStatus)) {
      route.sustainabilityStatus = entry.sustainabilityStatus
    }
    if (Number.isSafeInteger(entry.runwayMs) && entry.runwayMs >= 0) route.runwayMs = entry.runwayMs
    if (Number.isSafeInteger(entry.quotaResetAt) && entry.quotaResetAt > 0) route.quotaResetAt = entry.quotaResetAt
    if (typeof entry.quotaWindow === 'string' && entry.quotaWindow.length <= 96) route.quotaWindow = entry.quotaWindow
    routes.push(route)
  }
  return { ok: true, routes }
}

/**
 * Read the executor's state without leaking provider free text.
 *
 * @param {{snapshot?: () => object}} service - the executor service.
 * @returns {{routes: Array<{provider: string, model: string}>, models: object[], defaults: object}} the view.
 */
export function readSnapshot(service) {
  let raw
  try { raw = service?.snapshot?.() } catch { raw = undefined }
  const routes = []
  for (const entry of Array.isArray(raw?.routes) ? raw.routes : []) {
    if (!plain(entry)) continue
    if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
    routes.push(routeView(entry))
  }
  const models = []
  for (const entry of Array.isArray(raw?.models) ? raw.models : []) {
    if (!plain(entry)) continue
    if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
    const row = { provider: entry.provider, model: entry.model }
    if (typeof entry.cooling === 'boolean') row.cooling = entry.cooling
    if (Number.isSafeInteger(entry.cooldownUntil)) row.cooldownUntil = entry.cooldownUntil
    if (Number.isSafeInteger(entry.failures)) row.failures = entry.failures
    models.push(row)
  }
  const defaults = {}
  if (Number.isSafeInteger(raw?.defaults?.defaultCooldownMs)) {
    defaults.defaultCooldownMs = raw.defaults.defaultCooldownMs
  }
  if (typeof raw?.defaults?.includeSubagents === 'boolean') {
    defaults.includeSubagents = raw.defaults.includeSubagents
  }
  return { routes, models, defaults }
}

const sameRoutes = (left, right) => JSON.stringify(stable(left ?? [])) === JSON.stringify(stable(right ?? []))

/**
 * A process-wide single-writer lock. One machine may have one writer at a
 * time; different machines never block each other.
 *
 * @returns {{run: (target: string, fn: () => Promise<any>) => Promise<any>}} the lock.
 */
export function createWriterLock() {
  const chains = new Map()
  return {
    run(target, fn) {
      const key = String(target ?? 'default')
      const previous = chains.get(key) ?? Promise.resolve()
      const next = previous.then(fn, fn)
      chains.set(key, next.then(() => {}, () => {}))
      return next
    },
  }
}

/**
 * Read the stored configuration of a target, when it has one.
 *
 * @param {BackoffTarget} service - the target.
 * @returns {{routes: object[], revision?: number}|undefined} the stored rules.
 */
function readConfig(service) {
  if (typeof service?.readConfig !== 'function') return undefined
  let raw
  try { raw = service.readConfig() } catch { return undefined }
  if (!plain(raw)) return undefined
  const routes = []
  for (const entry of Array.isArray(raw.routes) ? raw.routes : []) {
    if (!plain(entry)) continue
    if (typeof entry.provider !== 'string' || typeof entry.model !== 'string') continue
    routes.push(routeView(entry))
  }
  const config = { routes }
  if (Number.isSafeInteger(raw.revision)) config.revision = raw.revision
  return config
}

/**
 * Put the old rules back. The configuration is restored first, because the
 * executor reads it on every request.
 *
 * @param {BackoffTarget} service - the target.
 * @param {{routes: object[], revision?: number}|undefined} configBefore - the stored rules before the write.
 * @param {object[]} routes - the rules to restore.
 * @returns {Promise<{routes: object[]}>} the state after the rollback.
 */
async function rollback(service, configBefore, routes) {
  if (configBefore !== undefined && typeof service?.writeConfig === 'function') {
    // The revision of the failed write is already spent, so the restore reads
    // the current revision. A concurrent change then refuses the restore
    // instead of overwriting it, and the outcome says so.
    const current = readConfig(service)
    try { await service.writeConfig(configBefore.routes, current?.revision) } catch { /* Reported below. */ }
  }
  try { await service?.setRoutes?.(routes) } catch { /* Reported below. */ }
  return readSnapshot(service)
}

/** The lock every caller shares unless it passes its own. */
const sharedLock = createWriterLock()

/**
 * The durable half of the backoff rules.
 *
 * The executor re-seeds its priority list from the plugin configuration on
 * every request, and it passes a request straight through while that
 * configuration is empty. A runtime-only write therefore cannot enable the
 * backoff at all. A target that can read and write the configuration exposes
 * `readConfig()` and `writeConfig(routes, revision)`; the write goes to the
 * configuration first and to the runtime second.
 *
 * @typedef {object} BackoffTarget
 * @property {() => object} snapshot - the runtime state of the executor.
 * @property {(routes: object[]) => object} setRoutes - the runtime write.
 * @property {() => {routes?: object[], revision?: number}} [readConfig] - the stored configuration.
 * @property {(routes: object[], revision?: number) => object} [writeConfig] - the configuration write.
 */

/**
 * Set the backoff rules of one machine.
 *
 * The write is read back before it is believed. A target that reports a
 * different list than it stored is rolled back to the old routes, so a failed
 * verification never leaves the machine without a working priority list.
 *
 * @param {BackoffTarget} service - the executor service and, when present, its configuration.
 * @param {{policy: unknown, actor?: string, reason?: string, now?: number, audit?: (record: object) => void,
 *   lock?: {run: Function}, target?: string, options?: object}} request - the write request.
 * @returns {Promise<object>} the outcome.
 */
export async function applyPolicy(service, request = {}) {
  const { policy, actor, reason, now, audit } = request
  if (!text(actor) || !text(reason)) return { ok: false, reason: 'missing-attribution' }
  const planned = planRoutes(policy, request.options)
  if (!planned.ok) return { ok: false, reason: planned.reason }
  const lock = request.lock ?? sharedLock
  const target = request.target ?? 'default'
  return lock.run(target, async () => {
    const before = readSnapshot(service)
    const configBefore = readConfig(service)
    const durable = configBefore !== undefined
    const stored = durable ? configBefore.routes : undefined
    const unchanged = durable
      ? sameRoutes(stored, planned.routes) && sameRoutes(before.routes, planned.routes)
      : sameRoutes(before.routes, planned.routes)
    if (unchanged) {
      const record = {
        action: 'setRoutes', at: Number.isSafeInteger(now) ? now : Date.now(),
        actor: actor.trim(), reason: reason.trim(), changed: false, before: before.routes, after: before.routes,
      }
      try { audit?.(record) } catch { /* An audit failure never changes the outcome. */ }
      return { ok: true, changed: false, durable, routes: before.routes, before, after: before }
    }
    // The configuration first: the executor reads it on every request.
    if (durable) {
      let stored2
      try { stored2 = await service?.writeConfig?.(planned.routes, configBefore.revision) } catch { stored2 = undefined }
      if (!plain(stored2) || stored2.ok !== true) {
        const record = {
          action: 'setRoutes', at: Number.isSafeInteger(now) ? now : Date.now(),
          actor: actor.trim(), reason: reason.trim(), changed: false, failed: true,
          before: before.routes, after: before.routes,
        }
        try { audit?.(record) } catch { /* An audit failure never changes the outcome. */ }
        return { ok: false, reason: 'write-rejected', durable, before, after: before }
      }
    }
    let written
    try { written = await service?.setRoutes?.(planned.routes) } catch { written = undefined }
    if (!plain(written) || written.ok !== true) {
      await rollback(service, configBefore, before.routes)
      const record = {
        action: 'setRoutes', at: Number.isSafeInteger(now) ? now : Date.now(),
        actor: actor.trim(), reason: reason.trim(), changed: false, failed: true,
        before: before.routes, after: before.routes,
      }
      try { audit?.(record) } catch { /* An audit failure never changes the outcome. */ }
      return { ok: false, reason: 'write-rejected', durable, before, after: before }
    }
    const after = readSnapshot(service)
    const configAfter = readConfig(service)
    const verified = sameRoutes(after.routes, planned.routes) &&
      (configAfter === undefined || sameRoutes(configAfter.routes, planned.routes))
    if (!verified) {
      const restored = await rollback(service, configBefore, before.routes)
      const rolledBack = sameRoutes(restored.routes, before.routes) &&
        (configAfter === undefined || sameRoutes(readConfig(service)?.routes, before.routes))
      const record = {
        action: 'setRoutes', at: Number.isSafeInteger(now) ? now : Date.now(),
        actor: actor.trim(), reason: reason.trim(), changed: false, rolledBack,
        before: before.routes, after: restored.routes,
      }
      try { audit?.(record) } catch { /* An audit failure never changes the outcome. */ }
      return { ok: false, reason: 'verify-failed', rolledBack, durable, before, after: restored }
    }
    const record = {
      action: 'setRoutes', at: Number.isSafeInteger(now) ? now : Date.now(),
      actor: actor.trim(), reason: reason.trim(), changed: true, durable,
      before: before.routes, after: after.routes,
    }
    try { audit?.(record) } catch { /* An audit failure never changes the outcome. */ }
    return { ok: true, changed: true, durable, routes: after.routes, before, after }
  })
}

/**
 * Clear the cooldown of one model, or of every model.
 *
 * @param {{snapshot?: () => object, clearCooldown?: (key?: string) => object}} service - the executor service.
 * @param {{key?: string, actor?: string, reason?: string, now?: number, audit?: (record: object) => void,
 *   lock?: {run: Function}, target?: string}} request - the clear request.
 * @returns {Promise<object>} the outcome.
 */
export async function clearCooldown(service, request = {}) {
  const { key, actor, reason, now, audit } = request
  if (!text(actor) || !text(reason)) return { ok: false, reason: 'missing-attribution' }
  if (key !== undefined && (typeof key !== 'string' || key.length === 0 || key.length > 128 || /\s/.test(key))) {
    return { ok: false, reason: 'bad-key' }
  }
  const lock = request.lock ?? sharedLock
  const target = request.target ?? 'default'
  return lock.run(target, async () => {
    const before = readSnapshot(service)
    let written
    try { written = await service?.clearCooldown?.(key) } catch { written = undefined }
    if (!plain(written) || written.ok !== true) {
      const record = {
        action: 'clearCooldown', at: Number.isSafeInteger(now) ? now : Date.now(),
        actor: actor.trim(), reason: reason.trim(), changed: false, failed: true,
      }
      try { audit?.(record) } catch { /* An audit failure never changes the outcome. */ }
      return { ok: false, reason: 'write-rejected', before, after: before }
    }
    const after = readSnapshot(service)
    const record = {
      action: 'clearCooldown', at: Number.isSafeInteger(now) ? now : Date.now(),
      actor: actor.trim(), reason: reason.trim(), changed: !sameRoutes(before.models, after.models),
      key: key ?? null,
    }
    try { audit?.(record) } catch { /* An audit failure never changes the outcome. */ }
    return { ok: true, cleared: written.cleared, routes: after.routes, before, after }
  })
}
