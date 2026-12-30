import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

test('sidebar and main panel share one plugin key', () => {
  const registrations = []
  const loader = { load(spec) {
    spec.factory(() => ({})).apply({ slots: {
      inject: (_, f) => f(),
      register: definition => registrations.push(definition)
    } })
  } }
  vm.runInNewContext(readFileSync(new URL('../client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: loader }
  })
  assert.equal(registrations.length, 2)
  assert.equal(registrations[0].id, 'company-policies')
  assert.equal(registrations[1].key, registrations[0].id)
})
