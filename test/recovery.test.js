import assert from 'node:assert/strict'
import test from 'node:test'
import { planRecovery } from '../packages/recovery/index.js'

const now = 1_000_000
const key = Object.freeze({ id: 'example', revision: 'v2', questionId: 'scope' })
const base = Object.freeze({ ...key, status: 'blocked', issue: 'ordinary', question: null })
const receipt = (state, age = 10) => Object.freeze({ ...key, at: now - age, validUntil: now + 5000, state })
const internal = receipt('unresolved', 30)
const advisor = receipt('unresolved', 20)
const plan = changes => planRecovery(Object.freeze({ ...base, ...changes }), now)

test('routes unresolved work through internal review and technical advice in order', () => {
  const first = plan({})
  assert.equal(first.action, 'review')
  assert.equal(first.target, 'internal')
  assert.ok(first.missing.includes('internal'))
  const second = plan({ internal })
  assert.equal(second.action, 'review')
  assert.equal(second.target, 'advisor')
  assert.ok(second.missing.includes('advisor'))
  const normal = plan({ internal, advisor, needsOwner: true })
  assert.equal(normal.target, 'project')
  assert.notEqual(normal.action, 'ask-owner')
  assert.ok(normal.reason && normal.next)
})

test('only exceptional issues with both reviews may be proposed to the owner', () => {
  for (const issue of ['physical', 'owner_permission', 'critical_scope']) {
    assert.equal(plan({ issue }).target, 'internal')
    assert.equal(plan({ issue, internal }).target, 'advisor')
    const decision = plan({ issue, internal, advisor })
    assert.equal(decision.action, 'ask-owner')
    assert.equal(decision.target, 'owner')
    assert.equal(decision.retryAt, null)
  }
  assert.notEqual(plan({ issue: 'unknown', internal, advisor }).target, 'owner')
})

const escalation = Object.freeze({ internal, advisor, issue: 'physical' })

test('a matched outcome returns to project checks, never directly to execution', () => {
  for (const inputs of [
    { internal: receipt('resolved') },
    { internal, advisor: receipt('resolved') },
    { question: receipt('answered') },
    { ...escalation, question: receipt('answered') },
  ]) {
    const decision = plan(inputs)
    assert.equal(decision.action, 'recheck')
    assert.equal(decision.target, 'project')
    assert.deepEqual(decision.missing, ['authority', 'budget', 'device', 'writerStopped'])
    assert.equal(decision.retryAt, null)
  }
})

test('a prior question or review in flight cannot produce another request', () => {
  for (const source of ['question', 'internal', 'advisor']) {
    const decision = plan({ ...escalation, [source]: receipt('pending') })
    assert.equal(decision.action, 'hold')
    assert.notEqual(decision.target, 'owner')
    assert.ok(decision.retryAt > now)
  }
})

test('reconciles uncertain delivery, stale answers and mismatched card or question identifiers', () => {
  const answer = receipt('answered')
  for (const question of [
    undefined, {}, receipt('sent'), receipt('unknown'), receipt('failed'),
    { ...answer, id: 'unrelated' }, { ...answer, questionId: 'other' }, { ...answer, revision: 'v1' },
    { ...answer, validUntil: now }, { ...answer, at: now + 1 }, { ...answer, validUntil: Infinity },
  ]) {
    const decision = plan({ ...escalation, question })
    assert.equal(decision.action, 'reconcile')
    assert.equal(decision.target, 'project')
    assert.ok(decision.missing.includes('question'))
    assert.ok(decision.retryAt > now)
  }
})

test('stale, unbound, conflicting or unordered reviews cannot authorize escalation', () => {
  for (const invalid of [
    { internal: { ...internal, revision: 'v1' } }, { advisor: { ...advisor, id: 'other' } },
    { advisor: { ...advisor, questionId: 'unrelated' } }, { advisor: { ...advisor, validUntil: now } },
    { advisor: receipt('unknown') }, { internal: receipt('sent') }, { internal: null },
    { advisor: internal }, { advisor: receipt('unresolved', 40) }, { internal: receipt('resolved') },
  ]) {
    assert.equal(plan({ ...escalation, ...invalid }).action, 'reconcile')
  }
})

test('a confirmed unavailable reviewer can fail over without granting owner escalation', () => {
  const availability = { internal: false, advisor: true }
  const fallback = plan({ availability })
  assert.equal(fallback.action, 'failover')
  assert.equal(fallback.target, 'advisor')
  const failed = receipt('failed', 30)
  assert.equal(plan({ internal: failed, availability }).target, 'advisor')
  assert.equal(plan({ internal: failed, availability, advisor: receipt('resolved') }).action, 'recheck')
  assert.equal(plan({ ...escalation, internal: failed, availability }).target, 'project')
  assert.equal(plan({ ...escalation, internal, advisor: receipt('failed') }).target, 'project')
  assert.equal(plan({ ...escalation, advisor: null, availability: { advisor: false } }).action, 'failover')
  const offline = plan({ availability: { internal: false, advisor: false } })
  assert.equal(offline.target, 'project')
  assert.ok(offline.retryAt > now)
  assert.notEqual(plan({ availability: { internal: false } }).target, 'advisor')
})

test('reconciliation and exhausted routes back off to a bounded deadline without posting', () => {
  for (const changes of [
    { question: receipt('unknown') }, { internal, advisor }, { availability: { internal: false } },
  ]) {
    assert.equal(plan(changes).retryAt, now + 30000)
    assert.equal(plan({ ...changes, attempts: 2 }).retryAt, now + 120000)
    assert.equal(plan({ ...changes, attempts: 500 }).retryAt, now + 900000)
  }
  const delay = plan({ ...escalation, retryAt: now + 4000 })
  assert.equal(delay.action, 'hold')
  assert.equal(delay.retryAt, now + 4000)
  assert.equal(plan({ ...escalation, retryAt: now }).action, 'ask-owner')
})

test('paused, busy, shadow, malformed and non-blocked inputs cannot trigger recovery', () => {
  for (const invalid of [
    { paused: true }, { busy: true }, { mode: 'shadow' }, { status: 'done' }, { status: 'todo' },
    { paused: 'false' }, { busy: 0 }, { id: '' }, { revision: null }, { questionId: '  ' },
    { attempts: -1 }, { retryAt: Infinity }, { availability: { internal: 'yes' } },
  ]) {
    const decision = plan({ ...escalation, ...invalid })
    assert.equal(decision.action, 'hold')
    assert.notEqual(decision.target, 'owner')
  }
  assert.equal(planRecovery(null, now).action, 'hold')
  assert.equal(planRecovery(base, NaN).action, 'hold')
  assert.equal(planRecovery(base, Number.MAX_SAFE_INTEGER).action, 'hold')
})

test('a review in flight takes precedence even when the assigned reviewer is offline', () => {
  const result = plan({ internal: receipt('pending'), availability: { internal: false, advisor: true } })
  assert.equal(result.action, 'hold')
  assert.equal(result.retryAt, now + 5000)
  assert.equal(plan({ ...escalation, paused: true, retryAt: now + 2000 }).retryAt, null)
})
