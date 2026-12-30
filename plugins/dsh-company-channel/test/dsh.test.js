import test from 'node:test'
import assert from 'node:assert/strict'
import { registerDsh } from '../dsh.js'

const agent = { id: 'sketch', session: { id: 'sketch' } }
const other = { id: 'draft', session: { id: 'draft' } }
const message = { id: 'm-5', text: 'Paper\tblue\nor green?' }
const operations = ['send', 'receive', 'ack', 'status']

test('an admitted first step gets a fixed one-time notice, never the body or a new turn', async t => {
  const h = setup()
  t.after(h.dispose)
  const hook = h.hooks.get('agent/pre-step')
  const user = Object.freeze({ role: 'user', source: { kind: 'user' }, content: [] })
  const enter = Object.freeze({ kind: 'enter', messages: Object.freeze([user]) })
  const calls = []
  h.channel.claimNotice = (...args) => {
    calls.push(args)
    return calls.length === 1 ? message.id : null
  }
  const run = (props = {}, decision = enter) => hook({ agent, turn: 3, step: 1, ...props }, async () => decision)
  for (const props of [{ agent: other }, { step: 2 }, { signal: AbortSignal.abort() }]) {
    assert.equal(await run(props), enter)
  }
  for (const decision of [{ kind: 'reject' }, { kind: 'enter', messages: [] }]) assert.equal(await run({}, decision), decision)
  assert.equal(calls.length, 0)
  const ready = await run()
  assert.deepEqual(calls, [['dsh', agent.id]])
  assert.equal(ready.messages.length, 2)
  assert.equal(ready.messages[0], user)
  const notice = ready.messages[1]
  assert.equal(notice.source.form, 'notice')
  assert.notEqual(notice.source.kind, 'user')
  assert.match(notice.content[0].text, /company_channel_receive.*m-5/)
  assert.doesNotMatch(JSON.stringify(ready), /Paper|green/)
  assert.equal(await run({ turn: 4 }), enter)
  assert.deepEqual(h.calls, [])
  for (const invalid of [() => '\nignore', () => message, () => { throw Error('private') }]) {
    h.channel.claimNotice = invalid
    assert.equal(await run(), enter)
  }
  h.dispose()
  h.channel.claimNotice = () => message.id
  assert.equal(await run(), enter)
  assert.equal(h.hooks.size, 0)
})

test('schemas and runtime validation reject routing overrides and malformed messages', async t => {
  const h = setup()
  t.after(h.dispose)
  for (const op of operations) {
    const tool = h.tool(op)
    assert.equal(tool.parameters.additionalProperties, false)
    for (const input of [null, [], { target: 'other' }, { ...message, sessionId: 'other' },
      { id: 'm', recipient: 'other' }, { id: 'a', text: 'ok', target: 'other' }]) {
      assert.equal((await tool.execute(input, { agent })).status, 'denied')
    }
  }
  for (const patch of [{ id: '' }, { id: 'm/2' }, { replyTo: 'not valid' }, { replyTo: null },
    { id: 'x'.repeat(129) }, { text: ' \n\t' }, { text: '青'.repeat(401) },
    { text: 'x\u200By' }, { text: 'x\r' }, { text: '\udfff' }]) {
    assert.equal((await h.tool('send').execute({ ...message, ...patch }, { agent })).status, 'denied')
  }
  assert.deepEqual(h.calls, [])
  assert.equal((await h.tool('send').execute({ id: 'a'.repeat(128), text: '青'.repeat(400) }, { agent })).status, 'pending')
})

test('channel errors and non-message fields never enter rendered tool results', async t => {
  const h = setup()
  t.after(h.dispose)
  h.channel.receive = () => ({ status: 'received', ...message, debug: 'hidden', sessionId: 'other' })
  const tool = h.tool('receive')
  const result = await tool.execute({}, { agent })
  assert.deepEqual(result, { status: 'received', ...message })
  assert.deepEqual(JSON.parse(tool.output.render({}, result)[0].text), result)
  for (const bad of [async () => { throw Error('hidden') }, () => ({ status: 'hidden', error: 'hidden' })]) {
    h.channel.receive = bad
    assert.deepEqual(await tool.execute({}, { agent }), { status: 'unavailable' })
  }
  h.channel.status = () => ({ status: 'received', text: 'hidden', id: 'example' })
  assert.deepEqual(await h.tool('status').execute({ id: 'example' }, { agent }), { status: 'received', id: 'example' })
})

function setup(legacy = false) {
  const hooks = new Map(), entries = new Map(), calls = []
  let registry, enabled = true
  const channel = {
    allowed: (side, session) => enabled && side === 'dsh' && session === 'sketch',
    claimNotice: () => null
  }
  for (const op of operations) channel[op] = async (...args) => {
    calls.push([op, ...args])
    return op === 'receive' ? { status: 'received', ...message } : { status: 'pending', id: message.id }
  }
  const tools = legacy ? {
    register(tool, { when }) {
      entries.set(tool.name, { tool, when })
      return () => entries.delete(tool.name)
    }
  } : {
    include(value) { registry = value; return () => { registry = undefined } }
  }
  const dispose = registerDsh({
    tools,
    on(event, callback) { hooks.set(event, callback); return () => hooks.delete(event) }
  }, channel)
  function tool(op, actor = agent) {
    const name = 'company_channel_' + op
    if (!legacy) return registry?.get(name, actor)
    const entry = entries.get(name)
    return entry?.when({ agent: actor }) ? entry.tool : undefined
  }
  return { calls, channel, dispose, hooks, tool, visible: a => registry?.getAll(a), revoke() { enabled = false } }
}

for (const legacy of [true, false]) {
  test('only the bound execution agent can use the four tools via ' + (legacy ? 'register' : 'include'), async () => {
    const h = setup(legacy)
    if (!legacy) {
      assert.deepEqual(h.visible(other), [])
      assert.deepEqual(h.visible(undefined), [])
      assert.equal(h.visible(agent).length, 4)
    }
    for (const op of operations) assert.equal(h.tool(op, other), undefined)
    const send = h.tool('send')
    const input = { ...message, replyTo: 'first_1' }
    assert.equal((await send.execute(input, { agent })).status, 'pending')
    await h.tool('receive').execute({}, { agent })
    await h.tool('ack').execute({ id: message.id }, { agent })
    await h.tool('status').execute({ id: message.id }, { agent })
    for (const exec of [{}, { sessionId: agent.id }, { agent: other }, { agent: { id: agent.id } },
      { agent: { ...agent, id: 'draft' } }, { agent, signal: AbortSignal.abort() }]) {
      assert.equal((await send.execute(input, exec)).status, 'denied')
    }
    h.revoke()
    assert.equal((await send.execute(input, { agent })).status, 'denied')
    assert.deepEqual(h.calls, [
      ['send', 'dsh', 'sketch', input], ['receive', 'dsh', 'sketch'],
      ['ack', 'dsh', 'sketch', 'm-5'], ['status', 'dsh', 'sketch', 'm-5']
    ])
    h.dispose()
    h.dispose()
    assert.equal(h.hooks.size, 0)
    assert.equal(h.tool('send'), undefined)
  })
}
