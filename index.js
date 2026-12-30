import { openCompany } from './packages/company/index.js'
import { deriveProjects } from './packages/projects/index.js'
import { classifyMessage, renderOwnerQuestion } from './packages/messages/index.js'
import { planRecovery } from './packages/recovery/index.js'
import { openLoop } from './packages/loop/index.js'
import { observeFlows } from './packages/flowboard/index.js'
import { inspectHopper } from './packages/hopper/index.js'
import { openInbox } from './packages/events/index.js'
import { boardRoute, createWorkspace } from './packages/host/index.js'
import { renderBoard } from './packages/board/index.js'
import { plan } from './packages/planner/index.js'
import { assessCard } from './packages/workflow/index.js'
import { openJournal } from './packages/runtime/index.js'
import { isRunning } from './packages/control/index.js'

export const name = 'dsh-company'
export const provide = 'companyPolicies'
export const inject = ['connection', 'connection.authentication', 'webServer']

export function apply(ctx) {
  const workspace = createWorkspace()
  let summary = null
  const service = Object.freeze({
    version: 1, openLoop, observeFlows, inspectHopper, openInbox, plan, assessCard, openJournal, isRunning,
    openCompany, deriveProjects, classifyMessage, renderOwnerQuestion, planRecovery,
    registerView: workspace.registerView, flowSummary: () => structuredClone(summary)
  })
  ctx.inject?.(['flowboardSources'], child => {
    const source = child.flowboardSources
    if (!source?.subscribeState || !source.getStateSummary) return
    const stop = observeFlows(source, value => { summary = value })
    return () => { stop(); summary = null }
  })
  const render = data => renderBoard({ ...data, flowCount: summary?.flows.length })
  ctx.effect(() => ctx.reflect.provide(provide, service), 'company: policies')
  ctx.effect(() => ctx.webServer.register(boardRoute(workspace, render, ctx.connection)),
    'company: owner board')
}
