import test from 'node:test'
import assert from 'node:assert/strict'
import { assessCard } from '../packages/workflow/index.js'

const card = Object.freeze({
  id: 'card-a', status: 'todo', role: 'worker', title: 'Sample', priority: 1,
  active: false, needsOwner: false, retryAt: null, authorized: true,
})

function check(fields, action, explanation) {
  const result = assessCard(Object.freeze({ ...card, ...fields }), 1000)
  assert.deepEqual(Object.keys(result).sort(), ['action', 'next', 'reason'])
  assert.equal(result.action, action)
  assert.match(result.reason, /\p{Script=Han}/u)
  assert.match(result.next, /\p{Script=Han}/u)
  assert.match(result.reason + result.next, explanation)
}

test('terminal cards retire and paused cards stay on hold', () => {
  for (const status of ['done', 'canceled']) check({ status }, 'retire', /结束|完成|取消/)
  check({ paused: true, needsOwner: true }, 'hold', /暂停/)
})

test('observes busy work and flags a missing session without duplicating work', () => {
  check({ busy: true, needsOwner: true }, 'observe', /忙/)
  check({ status: 'in_progress', active: true, sessionId: 'run-a' }, 'observe', /会话/)
  check({ status: 'in_progress', active: true }, 'recheck', /会话/)
})

test('resource holds wait for the deadline then require fresh evidence', () => {
  for (const [blockedBy, label] of [['device', /设备/], ['budget', /预算/], ['dependency', /依赖/]]) {
    const row = { blockedBy, status: 'blocked' }
    check({ ...row, retryAt: 1001 }, 'hold', label)
    check({ ...row, retryAt: 1000 }, 'recheck', label)
    check(row, 'recheck', label)
  }
  check({ retryAt: 1200 }, 'hold', /退避/)
  check({ status: 'blocked', resolved: true }, 'recheck', /解除/)
  check({ resolved: true }, 'recheck', /解除/)
})

test('routes open questions internally unless owner intervention is explicit', () => {
  check({ status: 'pending' }, 'clarify', /原需求/)
  check({ status: 'pending', needsOwner: true }, 'ask-owner', /本人/)
  const row = { status: 'blocked' }
  check(row, 'review', /内部/)
  check({ ...row, blockedBy: 'reviewer' }, 'review', /内部/)
  check({ ...row, blockedBy: 'advisor' }, 'review', /顾问/)
  check({ ...row, blockedBy: 'evidence' }, 'review', /证据/)
  check({ ...row, blockedBy: 'owner' }, 'recheck', /本人/)
  check({ ...row, blockedBy: 'owner', needsOwner: true }, 'ask-owner', /本人/)
})

test('acceptance checks distinguish missing evidence from independent review', () => {
  check({ status: 'review', needsOwner: true }, 'review', /交付/)
  check({ status: 'review', delivered: true }, 'review', /独立/)
  check({ status: 'review', delivered: true, reviewed: true }, 'recheck', /验收/)
  check({ status: 'in_progress', delivered: true }, 'review', /独立/)
})

test('only explicitly authorized idle work can proceed to resource checks', () => {
  check({}, 'eligible', /预算/)
  for (const authorized of [false, undefined, 'true']) check({ authorized }, 'hold', /授权/)
  check({ writerStopped: false }, 'hold', /停写/)
})

test('resume requires an idle original session, verified progress, next step and stopped writer', () => {
  const step = { status: 'in_progress', sessionId: 'run-a', progress: true, hasNext: true, writerStopped: true }
  check(step, 'resume', /原会话/)
  check({ ...step, busy: true }, 'observe', /忙/)
  check({ ...step, authorized: false }, 'hold', /授权/)
  check({ ...step, sessionId: ' ' }, 'recheck', /会话/)
  check({ ...step, progress: false }, 'recheck', /进展/)
  check({ ...step, hasNext: undefined }, 'recheck', /下一步/)
  check({ ...step, writerStopped: undefined }, 'recheck', /停写/)
  check({ ...step, writerStopped: false }, 'hold', /停写/)
})

test('incomplete or contradictory snapshots cannot authorize a start', () => {
  check({ id: ' ' }, 'hold', /编号/)
  check({ status: 'unknown' }, 'hold', /状态/)
  check({ active: undefined }, 'hold', /状态/)
  check({ needsOwner: undefined }, 'hold', /状态/)
  check({ blockedBy: 'unknown' }, 'hold', /阻塞/)
  check({ retryAt: '200' }, 'hold', /时间/)
  check({ busy: 0 }, 'hold', /状态/)
  check({ writerStopped: 'false' }, 'hold', /状态/)
  assert.equal(assessCard(null, 1000).action, 'hold')
  assert.equal(assessCard(card, NaN).action, 'hold')
})
