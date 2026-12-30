import test from 'node:test'
import assert from 'node:assert/strict'
import { selectDevice } from '../packages/devices/index.js'

const requirements = { capabilities: ['browser', 'os:a'], memoryMiB: 512, diskMiB: 1024, maxCpuPercent: 75 }
const primary = {
  id: 'alpha', authorized: true, online: true, validUntil: 2000,
  capabilities: ['os:a', 'browser', 'git'], availableMemoryMiB: 512,
  freeDiskMiB: 1024, cpuPercent: 30, active: 0, capacity: 2,
}
const backup = { ...primary, id: 'beta', active: 1 }

test('selects only a trusted online device with unexpired observations', () => {
  assert.equal(selectDevice([primary], requirements, 1000), 'alpha')
  for (const patch of [{ authorized: false }, { online: false }, { validUntil: 1000 }]) {
    assert.equal(selectDevice([{ ...primary, ...patch }], requirements, 1000), null)
  }
})

test('falls back when the primary lacks tools, resources or a free slot', () => {
  for (const patch of [
    { capabilities: ['browser'] }, { capabilities: ['os:a'] }, { availableMemoryMiB: 511 },
    { freeDiskMiB: 1023 }, { cpuPercent: 76 }, { active: 2 }, { active: 3 },
  ]) {
    assert.equal(selectDevice([{ ...primary, ...patch }, backup], requirements, 1000), 'beta')
  }
  assert.equal(selectDevice([{ ...primary, cpuPercent: 75 }], requirements, 1000), 'alpha')
})

test('rejects all duplicate observations before filtering, even stale denials', () => {
  const denied = { ...primary, authorized: false, validUntil: 1 }
  assert.equal(selectDevice([primary, denied, backup], requirements, 1000), 'beta')
  assert.equal(selectDevice([denied, primary], requirements, 1000), null)
  assert.equal(selectDevice([primary, primary], requirements, 1000), null)
})

test('ranks eligible devices by slot utilization, CPU and stable ID without mutating input', () => {
  const wider = Object.freeze({ ...primary, active: 2, capacity: 8 })
  const candidates = Object.freeze([backup, wider])
  assert.equal(selectDevice(candidates, requirements, 1000), 'alpha')
  const sameLoad = { ...backup, active: 0 }
  assert.equal(selectDevice([primary, { ...sameLoad, cpuPercent: 10 }], requirements, 1000), 'beta')
  assert.equal(selectDevice([sameLoad, primary], requirements, 1000), 'alpha')
})

test('invalid requirements or time never relax admission', () => {
  for (const patch of [
    { memoryMiB: -1 }, { diskMiB: '512' }, { maxCpuPercent: 101 },
    { capabilities: null }, { capabilities: [''] }, { capabilities: Array(1) },
  ]) {
    assert.equal(selectDevice([primary], { ...requirements, ...patch }, 1000), null)
  }
  for (const now of [-1, 0.5, '1', null, NaN]) {
    assert.equal(selectDevice([primary], requirements, now), null)
  }
  assert.equal(selectDevice([primary], null, 1000), null)
  assert.equal(selectDevice(null, requirements, 1000), null)
})

test('malformed observations cannot win or prevent a healthy fallback', () => {
  for (const patch of [
    { id: ' ' }, { id: 1 }, { authorized: 1 }, { online: 'true' }, { validUntil: 2000.5 },
    { validUntil: '2000' }, { capabilities: 'browser os:a' }, { capabilities: [...primary.capabilities, null] },
    { availableMemoryMiB: Infinity }, { freeDiskMiB: '1024' }, { cpuPercent: -1 },
    { active: -1 }, { active: 0.5 }, { capacity: 1.5 }, { capacity: Infinity },
  ]) {
    assert.equal(selectDevice([{ ...primary, ...patch }, backup], requirements, 1000), 'beta')
  }
  assert.equal(selectDevice([null, {}, backup], requirements, 1000), 'beta')
})
