import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import * as runtime from '../packages/runtime/index.js'

const grant = { operationId: 'work', runId: 'first', sessionId: 'thread', deviceId: 'one', epoch: 1 }
const receipt = { ...grant, type: 'accepted', sequence: 1 }

test('the original grant and callback survive reconnection, restart and replay', t => {
  const dir = mkdtempSync(join(tmpdir(), 'company-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'journal.db')
  const a = runtime.openJournal(path)
  const b = runtime.openJournal(path)
  assert.equal(a.grant(grant).status, 'bound')
  assert.equal(b.grant(grant).status, 'duplicate')
  assert.equal(b.receive(receipt).status, 'applied')
  assert.equal(a.receive(receipt).status, 'duplicate')
  a.close()
  b.close()

  const restored = runtime.openJournal(path)
  assert.equal(restored.read('work').phase, 'accepted')
  assert.equal(restored.receive(receipt).status, 'duplicate')
  assert.equal(restored.receive({ ...receipt, type: 'stopped' }).status, 'conflict')
  assert.equal(restored.receive({ ...receipt, sequence: 3 }).status, 'gap')
  assert.equal(restored.receive({ ...receipt, deviceId: 'rogue', sequence: 2 }).status, 'mismatch')
  assert.throws(() => restored.grant({ ...grant, epoch: 2, runId: 'second' }))
  assert.equal(restored.read('work').sequence, 1)
  restored.close()
})
