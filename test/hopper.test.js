import test from 'node:test'
import assert from 'node:assert/strict'
import { inspectHopper } from '../packages/hopper/index.js'

const target = { deviceId: 'node-b', instance: 'join-b', workspaceId: 'space', sessionId: 'session' }
const binding = Object.freeze({ ...target, authorized: true, validUntil: 2000, self: 'node-a', sourceInstance: 'join-a' })

function fixture() {
  const peer = { id: target.deviceId, instance: target.instance, local: false,
    online: true, capable: true, mutual: true, allowControl: false }
  const roster = { self: binding.self, instance: binding.sourceInstance, peers: [peer] }
  const view = { id: target.sessionId, workspaceId: target.workspaceId, busy: false,
    get messages() { throw Error('unexpected transcript access') } }
  const sample = { ...target, observedAt: 1000, validUntil: 1500, active: false, queued: 0 }
  const calls = []
  const adapter = {
    now: () => 1000,
    call: async request => {
      calls.push(request)
      if (request.op === 'devices') return roster
      if (request.op === 'read') return view
      throw Error('unexpected operation')
    },
    occupancy: async ref => ({ ...sample }),
  }
  return { peer, roster, view, sample, adapter, calls }
}

test('rejects unknown, unauthorized, expired or local bindings before reading', async () => {
  const { adapter, calls } = fixture()
  for (const patch of [{ authorized: false }, { authorized: 1 }, { validUntil: 1000 },
    { sessionId: '' }, { instance: undefined }, { workspaceId: ' ' }, { self: target.deviceId }]) {
    assert.equal((await inspectHopper({ ...binding, ...patch }, adapter)).state, 'unknown')
  }
  assert.equal((await inspectHopper(null, adapter)).state, 'unknown')
  assert.deepEqual(calls, [])
})

test('checks both live instances and the unique remote peer before a session read', async () => {
  for (const patch of [
    { local: true }, { online: false }, { capable: false }, { mutual: false },
    { id: 'wrong' }, { instance: 'changed' }, { instance: '' },
  ]) {
    const { adapter, peer, calls } = fixture()
    Object.assign(peer, patch)
    assert.equal((await inspectHopper(binding, adapter)).state, 'unknown')
    assert.deepEqual(calls, [{ op: 'devices' }])
  }
  for (const patch of [{ self: 'other' }, { instance: 'changed' }, { peers: [] }, { peers: null }]) {
    const { adapter, roster, calls } = fixture()
    Object.assign(roster, patch)
    assert.equal((await inspectHopper(binding, adapter)).state, 'unknown')
    assert.equal(calls.length, 1)
  }
  const { adapter, roster, peer, calls } = fixture()
  roster.peers.push({ ...peer })
  assert.equal((await inspectHopper(binding, adapter)).state, 'unknown')
  assert.equal(calls.length, 1)
})

test('uses only the bound session and never treats a missing busy flag as idle', async () => {
  for (const patch of [{ busy: true }, { busy: 0 }, { busy: undefined }, { id: 'wrong' }, { workspaceId: 'wrong' }]) {
    const { adapter, calls, view } = fixture()
    Object.assign(view, patch)
    assert.equal((await inspectHopper(binding, adapter)).state, patch.busy === true ? 'busy' : 'unknown')
    assert.deepEqual(calls, [{ op: 'devices' },
      { op: 'read', target: 'node-b', instance: 'join-b', workspaceId: 'space', sessionId: 'session' }])
  }
})

test('requires separate, fresh occupancy evidence for the exact target', async () => {
  const { adapter } = fixture()
  assert.equal((await inspectHopper(binding, { ...adapter, occupancy: undefined })).state, 'unknown')
  for (const patch of [
    { queued: 1 }, { active: true }, { queued: -1 }, { queued: '0' }, { queued: undefined },
    { active: undefined }, { observedAt: 999 }, { observedAt: 1001 }, { validUntil: 1000 },
    { deviceId: 'other' }, { instance: 'other' }, { workspaceId: 'other' }, { sessionId: 'other' },
  ]) {
    const { sample, adapter } = fixture()
    Object.assign(sample, patch)
    const result = await inspectHopper(binding, adapter)
    assert.equal(result.state, patch.queued === 1 || patch.active === true ? 'busy' : 'unknown')
  }
})

test('idle is only a read-only observation and requires a final connection check', async () => {
  const { adapter, calls, sample } = fixture()
  let observed
  adapter.occupancy = async ref => { observed = ref; return sample }
  const result = await inspectHopper(binding, adapter)
  assert.equal(result.state, 'idle')
  assert.deepEqual(Object.keys(result).sort(), ['reason', 'state'])
  assert.deepEqual(observed, target)
  assert.deepEqual(calls.map(c => c.op), ['devices', 'read', 'devices'])
})

test('never accepts a reconnect, revoked grant or elapsed observation during asynchronous reads', async () => {
  for (const event of ['local', 'remote', 'grant', 'lease', 'sample', 'clock']) {
    const { adapter, roster, peer } = fixture()
    const permit = { ...binding }
    let at = 1000
    let reads = 0
    const original = adapter.call
    adapter.now = () => at
    adapter.call = async request => {
      if (++reads === 3) {
        if (event === 'local') roster.instance = 'changed'
        if (event === 'remote') peer.instance = 'changed'
        if (event === 'grant') permit.authorized = false
        if (event === 'lease') at = 2000
        if (event === 'sample') at = 1500
        if (event === 'clock') at = 999
      }
      return original(request)
    }
    assert.equal((await inspectHopper(permit, adapter)).state, 'unknown', event)
  }
})

test('connection and clock failures stay private and never fall back to another session', async () => {
  for (const broken of ['devices', 'read', 'occupancy', 'now']) {
    const { adapter, calls } = fixture()
    const fail = () => { throw Error('private diagnostic') }
    const original = adapter.call
    if (broken === 'now' || broken === 'occupancy') adapter[broken] = fail
    else adapter.call = request => request.op === broken ? fail() : original(request)
    const result = await inspectHopper(binding, adapter)
    assert.equal(result.state, 'unknown')
    assert.equal(JSON.stringify(result).includes('private diagnostic'), false)
    assert.ok(calls.every(c => c.op === 'devices' || c.op === 'read'))
  }
})
