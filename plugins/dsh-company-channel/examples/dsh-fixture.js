// Only the rehearsal's synthetic adapter may drive this disposable workspace.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

export const inject = ['llm', 'agentDefaultModel', 'workspaceRegistry', 'sessionController']
const provider = 'channel-echo'
const calls = [
  { id: 'read-sample', name: 'company_channel_receive', args: {} },
  { id: 'reply-sample', name: 'company_channel_send',
    args: { id: 'pong-1', replyTo: 'ping-1', text: 'Sample ready' } }
]

function adapter(progress) {
  const model = { provider, id: 'echo', name: 'Local echo', inputModalities: ['text'] }
  return {
    providerInfo: () => ({ id: provider, name: 'Local echo' }),
    providerRetryPolicy: () => undefined,
    imageRequestPricing: () => undefined,
    async listModels() { return [model] },
    async resolveModel(source, id) {
      assert(source === provider && id === model.id)
      return { ...model, context: { contextWindow: 256000 } }
    },
    async prepareCall(source, id) {
      return { model: await this.resolveModel(source, id), stream: options => this.stream(options) }
    },
    async *stream({ purpose, signal }) {
      signal?.throwIfAborted()
      if (!purpose && progress.results < calls.length) {
        assert.equal(progress.calls, progress.results)
        const { id, name, args } = calls[progress.results]
        const input = JSON.stringify(args)
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: input }
        yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: input } }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      const text = 'Sample complete'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
}

export function apply(ctx) {
  const { HOME: home, DSH_HOME: root, DEMO_WORKSPACE: cwd, CHANNEL_DEMO: dir } = process.env
  assert(process.env.COMPANY_ECHO_ONLY === '1' && root === join(home, '.dsh'))
  assert(cwd === join(home, 'demo') && realpathSync(process.cwd()) === realpathSync(cwd))
  assert(readdirSync(cwd).length === 0 && process.env.DSH_COMPANY_CHANNEL_DIR === join(dir, 'pair'))
  const selected = ctx.agentDefaultModel.currentSelection()
  assert(selected.provider === provider && selected.model === 'echo')
  const count = { turns: 0, calls: 0, results: 0, notices: 0 }
  ctx.llm.registerAdapter([provider], adapter(count))
  let phase = 'workspace', failed = false, ended = false
  function finish(stage) {
    const output = join(root, 'rehearsal.json')
    writeFileSync(output + '.tmp', JSON.stringify({ stage, phase, ...count }), { mode: 0o600 })
    renameSync(output + '.tmp', output)
  }
  async function run() {
    await ctx.workspaceRegistry.create(cwd, 'Sample')
    const [workspace] = await ctx.workspaceRegistry.findByMainDirectory(cwd)
    phase = 'session'
    const { sessionId } = await ctx.sessionController.create({ workspaceId: workspace.id })
    assert(sessionId && workspace.sessionIds.length === 1)
    const stop = ctx.on('session/event', (session, event) => {
      if (session.id !== sessionId || failed) return
      try {
        const { type, data } = event
        if (type === 'turn/start') assert.equal(++count.turns, 1)
        if (type === 'user/message' && data.source.kind === 'company-channel') {
          assert.match(data.content[0].text, /ping-1/)
          assert(!data.content[0].text.includes('Check sample'))
          count.notices++
        }
        if (type === 'tool/call') {
          const call = calls[count.calls]
          assert.equal(data.callId, call.id)
          assert.equal(data.name, call.name)
          count.calls++
        }
        if (type === 'tool/result') {
          const msg = data.message
          assert(!msg.isError && !data.error)
          assert.equal(msg.toolCallId, calls[count.results].id)
          const value = JSON.parse(msg.content.find(part => part.type === 'text').text)
          if (count.results === 0) {
            assert.deepEqual(value, { status: 'received', id: 'ping-1', text: 'Check sample' })
            phase = 'reply'
          } else assert.deepEqual(value, { status: 'pending', id: 'pong-1' })
          count.results++
        }
        if (type === 'turn/end') ended = true
      } catch { failed = true }
    }, { global: true })
    try {
      phase = 'ready'
      const idFile = join(dir, 'dsh-id')
      writeFileSync(idFile + '.tmp', sessionId, { flag: 'wx', mode: 0o600 })
      renameSync(idFile + '.tmp', idFile)
      while (!existsSync(join(dir, 'ready'))) await wait(60)
      phase = 'receive'
      const receipt = await ctx.sessionController.prompt({
        sessionId, requestId: randomUUID(), mode: 'queue',
        content: [{ type: 'text', text: 'Run the fixed channel sample.' }]
      }, AbortSignal.timeout(3000))
      assert(receipt.accepted)
      while (!failed && !ended) await wait(40)
      assert(!failed && ended)
      assert.deepEqual(count, { turns: 1, calls: 2, results: 2, notices: 1 })
      assert.deepEqual(workspace.sessionIds, [sessionId])
      phase = 'complete'
      finish('done')
    } finally { stop() }
  }
  const timer = setTimeout(() => run().catch(() => finish('failed')), 400)
  ctx.effect(() => () => clearTimeout(timer))
}
