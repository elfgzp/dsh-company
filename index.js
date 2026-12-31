import { observeSession, followAttempt } from './packages/sessions/index.js'
import { openCompany, openTransferQueue } from './packages/company/index.js'
import { deriveProjects } from './packages/projects/index.js'
import { classifyMessage, renderOwnerQuestion } from './packages/messages/index.js'
import { planRecovery } from './packages/recovery/index.js'
import { openLoop } from './packages/loop/index.js'
import { createFlowFeed, observeFlows } from './packages/flowboard/index.js'
import { inspectHopper } from './packages/hopper/index.js'
import { openInbox } from './packages/events/index.js'
import { boardRoute, createWorkspace } from './packages/host/index.js'
import { renderBoard } from './packages/board/index.js'
import { plan } from './packages/planner/index.js'
import { quoteRoutes } from './packages/budget/index.js'
import { assessCard } from './packages/workflow/index.js'
import { openJournal } from './packages/runtime/index.js'
import { isRunning } from './packages/control/index.js'

export const name = 'dsh-company'
export const provide = 'companyPolicies'
export const inject = ['connection', 'connection.authentication', 'webServer']

export function apply(ctx) {
  const workspace = createWorkspace()
  let binding
  const listeners = new Set()
  const change = () => {
    for (const fn of [...listeners]) {
      try { Promise.resolve(fn()).catch(()=>{}) } catch {}
    }
  }
  const service = Object.freeze({
    version: 1, openLoop, openTransferQueue, observeFlows, inspectHopper, openInbox, plan, assessCard, openJournal, isRunning,
    observeSession, followAttempt, quoteRoutes,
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
  ctx.effect(() => ctx.webServer.register(boardRoute(workspace, render, ctx.connection)),
    'company: owner board')
}
