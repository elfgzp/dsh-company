import { observeSession, followAttempt } from './packages/sessions/index.js'
import { openCompany, openTransferQueue } from './packages/company/index.js'
import { deriveProjects } from './packages/projects/index.js'
import { classifyMessage, renderOwnerQuestion } from './packages/messages/index.js'
import { planRecovery } from './packages/recovery/index.js'
import { openLoop } from './packages/loop/index.js'
import { createFlowFeed, observeFlows } from './packages/flowboard/index.js'
import { inspectHopper } from './packages/hopper/index.js'
import { openInbox } from './packages/events/index.js'
import { backoffRoute, boardRoute, createWorkspace } from './packages/host/index.js'
import { createBackoffService, registerBackoffTools } from './packages/backoff/host.js'
import { mountSelfHeal } from './packages/backoff/self-heal.js'
import { renderBoard } from './packages/board/index.js'
import { plan } from './packages/planner/index.js'
import { quoteRoutes } from './packages/budget/index.js'
import { assessCard } from './packages/workflow/index.js'
import { openJournal } from './packages/runtime/index.js'
import { isRunning } from './packages/control/index.js'

export const name = 'dsh-company'
export const provide = 'companyPolicies'
export const inject = ['connection', 'connection.authentication', 'webServer', 'tools']

export function apply(ctx) {
  const workspace = createWorkspace()
  let binding
  const listeners = new Set()
  // The company flow owns the infrastructure backoff rules of this machine.
  // The executor is the Host-side Remote service of dsh-model-round-robin, so
  // no socket and no second process are involved.
  const backoff = createBackoffService(ctx)
  const change = () => {
    for (const fn of [...listeners]) {
      try { Promise.resolve(fn()).catch(()=>{}) } catch {}
    }
  }
  const service = Object.freeze({
    version: 1, openLoop, openTransferQueue, observeFlows, inspectHopper, openInbox, plan, assessCard, openJournal, isRunning,
    observeSession, followAttempt, quoteRoutes, backoff,
    onFlowChange(fn) {
      if (typeof fn !== 'function') throw new TypeError('Expected listener')
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    openCompany, deriveProjects, classifyMessage, renderOwnerQuestion, planRecovery,
    registerView: workspace.registerView, flowSummary: options => binding?.feed.snapshot(options) ?? null
  })
  let tasks
  ctx.inject?.(['positionTasks'], child => {
    const source = child.positionTasks
    if (source?.version !== 1) return
    tasks = source
    return () => { if (tasks === source) tasks = undefined }
  })
  ctx.inject?.(['flowboardSources'], child => {
    const source = child.flowboardSources
    if (!source?.subscribeState || !source.getStateSummary) return
    const prior = binding
    const feed = prior?.source === source ? prior.feed : createFlowFeed(source, change)
    const current = binding = { source, feed }
    const detach = () => {
      if (binding !== current) return
      binding = undefined
      try { feed.stop() } finally { change() }
    }
    try {
      if (prior && prior.feed !== feed) prior.feed.stop()
      feed.start()
    } catch (error) { detach(); throw error }
    return detach
  })
  let positionProvider
  ctx.inject?.(['companyPositionFlow'], child => {
    const provider = positionProvider = {flow:child.companyPositionFlow}
    return () => { if (positionProvider === provider) positionProvider = undefined }
  })
  const render = data => {
    const summary = service.flowSummary()
    let positionFlow
    if (data.mode === 'native') try {
      positionFlow = positionProvider?.flow?.snapshot()
      if (positionFlow?.then) {
        void Promise.resolve(positionFlow).catch(()=>{})
        positionFlow = undefined
      }
    } catch {}
    return renderBoard({ ...data, positionFlow, flowCount: summary?.flows.length,
      flowWaiting: summary?.flows.filter(row => row.status === 'waiting_human').length,
      flowMissing: summary?.flows.filter(row => row.missingReport).length }, tasks)
  }
  ctx.effect(() => ctx.reflect.provide(provide, service), 'company: policies')
  // The board is the primary page, so it is registered last: a Host that keeps
  // only the most recent route still serves the board.
  ctx.effect(() => ctx.webServer.register(backoffRoute(backoff, ctx.connection)),
    'company: owner backoff')
  ctx.effect(() => ctx.webServer.register(boardRoute(workspace, render, ctx.connection)),
    'company: owner board')
  // ctx.tools 是注入服务：在声明了 tools 的静态 inject 之后，用子 fiber 拿
  // 到带 tools 的 ctx 再注册，避免老宿主报 "cannot get property tools without inject"。
  ctx.effect(() => ctx.inject(['tools'], child => registerBackoffTools(child, backoff)),
    'company: backoff tools')
  // 预算部持续自愈：5h 同频重算，仅链变化才经受控通道下发；降级不空转。
  // 只有在宿主能给出 DSH home（即真实本机数据可读）时才挂循环，
  // 避免测试/无宿主上下文里留下真实定时器。
  const selfHealHome = (() => { try { return ctx?.get?.('dshHomePath')?.() } catch { return undefined } })()
  if (typeof selfHealHome === 'string' && selfHealHome.length > 0) {
    ctx.effect(() => mountSelfHeal(ctx, backoff, { home: selfHealHome }), 'company: backoff self-heal')
  }
}
