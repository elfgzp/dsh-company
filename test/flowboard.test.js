import assert from 'node:assert/strict'
import test from 'node:test'
import * as flow from '../packages/flowboard/index.js'

test('follow persisted changes and detach without waking an executor', () => {
  let listener, revision = 0
  const source = {
    subscribeState(fn) { listener = fn; return () => { listener = null } },
    getStateSummary() {
      assert.ok(listener)
      return { revision, flows: [{ id: 'fb-0123456789abcdef', status: 'running', round: 2, body: 'omit' }] }
    }
  }
  const seen = []
  const detach = flow.observeFlows(source, row => seen.push(row))
  listener({ revision: 0 })
  revision = 2
  listener({ revision: 2 })
  listener({ revision: 1 })
  detach()
  assert.equal(listener, null)
  assert.deepEqual(seen.map(s => s.revision), [0, 2])
  assert.equal(seen[1].flows[0].status, 'running')
  assert.ok(!JSON.stringify(seen).includes('omit'))
  assert.throws(() => flow.observeFlows({}, () => {}), /unsupported/)
})
