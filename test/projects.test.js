import test from 'node:test'
import assert from 'node:assert/strict'
import { deriveProjects } from '../packages/projects/index.js'

const company = Object.freeze({ id: 'org', version: 1, projects: Object.freeze(['tools', 'design']) })
const card = Object.freeze({ origin: 'original', id: 'a', project: 'tools', status: 'todo', version: 1 })
const baseline = { complete: true, projects: ['tools'], subscriptions: [] }
const none = { createProjects: [], retire: [], subscribe: [] }

test('creates only missing projects and derives one subscription per original card', () => {
  const plan = deriveProjects(company, [card], baseline)
  assert.deepEqual(plan.createProjects, ['design'])
  assert.equal(plan.subscribe.length, 1)
  assert.deepEqual(plan.retire, [])
  const { key, ...details } = plan.subscribe[0]
  assert.equal(typeof key, 'string')
  assert.deepEqual(details, { companyId: 'org', templateVersion: 1,
    project: 'tools', cardId: 'a', status: 'todo', version: 1 })
})

test('replay is a no-op and a new card or template version replaces exactly one subscription', () => {
  const first = deriveProjects(company, [card], baseline)
  const current = { complete: true, projects: company.projects, subscriptions: first.subscribe }
  assert.deepEqual(deriveProjects(company, [card], current), none)
  for (const [definition, update] of [
    [company, { ...card, version: 2 }],
    [company, { ...card, version: 2, status: 'in_progress' }],
    [company, { ...card, version: 2, project: 'design' }],
    [{ ...company, version: 2 }, card],
  ]) {
    const plan = deriveProjects(definition, [update], current)
    assert.deepEqual(plan.retire, first.subscribe)
    assert.equal(plan.subscribe.length, 1)
    assert.notEqual(plan.subscribe[0].key, first.subscribe[0].key)
    assert.equal(plan.subscribe[0].status, update.status)
    assert.equal(plan.subscribe[0].project, update.project)
    assert.deepEqual(deriveProjects(definition, [update], { ...current, subscriptions: plan.subscribe }), none)
  }
})

test('terminal cards and confirmed removals retire old subscriptions without replacements', () => {
  const subscriptions = deriveProjects(company, [card], baseline).subscribe
  const current = { complete: true, projects: company.projects, subscriptions }
  for (const status of ['done', 'canceled']) {
    const closed = { ...card, status, version: 2 }
    assert.deepEqual(deriveProjects(company, [closed], current), { ...none, retire: subscriptions })
    assert.deepEqual(deriveProjects(company, [closed], { ...current, subscriptions: [] }), none)
  }
  assert.deepEqual(deriveProjects(company, [], current), { ...none, retire: subscriptions })
})

test('an incomplete snapshot or paused company cannot cause any change', () => {
  const subscriptions = deriveProjects(company, [card], baseline).subscribe
  const partial = { projects: ['tools'], subscriptions }
  for (const complete of [false, undefined, 'true']) {
    assert.deepEqual(deriveProjects(company, [], { ...partial, complete }), none)
    assert.deepEqual(deriveProjects(company, [{ ...card, version: 2 }], { ...partial, complete }), none)
  }
  assert.deepEqual(deriveProjects({ ...company, paused: true }, [card], baseline), none)
})

test('never recreates paused work or overrides a manually paused subscription', () => {
  const [old] = deriveProjects(company, [card], baseline).subscribe
  const current = { complete: true, projects: company.projects, subscriptions: [old] }
  const paused = { ...card, version: 2, paused: true }
  assert.deepEqual(deriveProjects(company, [paused], current), { ...none, retire: [old] })
  assert.deepEqual(deriveProjects(company, [paused], { ...current, subscriptions: [] }), none)
  const manual = { ...current, subscriptions: [{ ...old, paused: true }] }
  assert.deepEqual(deriveProjects({ ...company, version: 2 }, [{ ...card, version: 2 }], manual), none)
})

test('rejects ambiguous ownership, duplicate active stages and recursive generation', () => {
  const [old] = deriveProjects(company, [card], baseline).subscribe
  const [replacement] = deriveProjects(company, [{ ...card, version: 2, status: 'blocked' }], baseline).subscribe
  for (const other of [card, { ...card, version: 2 }, { ...card, project: 'design' }])
    assert.throws(() => deriveProjects(company, [card, other], baseline), /duplicate/)
  for (const other of [old, replacement])
    assert.throws(() => deriveProjects(company, [card], { ...baseline, subscriptions: [old, other] }), /duplicate/)
  for (const invalid of [old, { ...card, origin: 'subscription' }, { ...card, origin: undefined }])
    assert.throws(() => deriveProjects(company, [invalid], baseline), /original/)
  assert.throws(() => deriveProjects({ ...company, projects: ['tools', 'tools'] }, [card], baseline), /duplicate/)
})

test('rejects stale or conflicting versions, foreign subscriptions and malformed snapshots', () => {
  const newer = { ...card, version: 2 }
  const [old] = deriveProjects(company, [newer], baseline).subscribe
  const current = { ...baseline, subscriptions: [old] }
  assert.throws(() => deriveProjects(company, [card], current))
  assert.throws(() => deriveProjects(company, [{ ...newer, status: 'review' }], current))
  assert.throws(() => deriveProjects(company, [{ ...newer, project: 'design' }], current))
  for (const patch of [{ key: 'other' }, { cardId: 'b' }, { companyId: 'other' }, { paused: 1 }])
    assert.throws(() => deriveProjects(company, [], { ...current, subscriptions: [{ ...old, ...patch }] }))
  for (const patch of [{ id: ' ' }, { version: 0 }, { version: 1.5 }, { project: 'unlisted' },
    { status: 'other' }, { paused: 'false' }])
    assert.throws(() => deriveProjects(company, [{ ...card, ...patch }], baseline))
  assert.throws(() => deriveProjects(company, '', current))
  assert.throws(() => deriveProjects({ ...company, version: 0 }, [], current))
  const advanced = deriveProjects({ ...company, version: 2 }, [card], baseline).subscribe
  assert.throws(() => deriveProjects(company, [], { ...current, subscriptions: advanced }))
})

test('emits stable scoped plans without carrying adapter details into operations', () => {
  const other = { ...card, id: 'b', status: 'pending' }
  const reversed = { ...company, projects: [...company.projects].reverse() }
  const current = { ...baseline, projects: [] }
  const expected = deriveProjects(company, [card, other], current)
  assert.deepEqual(deriveProjects(reversed, [other, card], current), expected)
  const active = expected.subscribe.map(row => Object.freeze({ ...row, extra: 'omitted' }))
  const inventory = { ...baseline, projects: company.projects, subscriptions: active.reverse() }
  assert.deepEqual(deriveProjects(company, [], inventory).retire, expected.subscribe)
})
