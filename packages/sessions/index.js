const number = value => Number.isSafeInteger(value) && value >= 0
const id = value => typeof value === 'string' && value.length > 0 && value.trim() === value

// Passive only. The caller verifies the binding against the original run. When
// attaching in a turn/start callback, pass startEvent: { sessionId, event }.
// The host's "active" denotes an attached agent, not proof of execution.
export function observeSession(ctx, binding, onChange, { now = Date.now, startEvent, ttlMs = 60000 } = {}) {
  const { cardId, version, runId, sessionId, turn, startSeq, validUntil } = binding ?? {}
  const valid = [cardId, runId, sessionId].every(id) && number(version) && version > 0
    && number(turn) && number(startSeq) && number(validUntil) && number(ttlMs) && ttlMs > 0 && ttlMs <= 300000
  const scope = valid ? { cardId, version, runId, sessionId, turn, startSeq } : {}
  const abort = new AbortController()
  const disposers = []
  const calls = new Map()
  let last = null, proof = null, live = null
  let timer, previous
  const stop = () => {
    if (abort.signal.aborted) return
    clearTimeout(timer)
    abort.abort()
    for (const dispose of disposers) {
      try { dispose() } catch { /* Continue detaching the other listeners. */ }
    }
  }
  function publish(state, busy = null, queued = null) {
    if (abort.signal.aborted) return
    const active = state === 'active'
    const toolSeq = active ? proof.seq : null
    const key = [state, busy, queued, toolSeq].join('/')
    if (previous === key) return
    previous = key
    const at = now()
    try {
      onChange({ ...scope, at: number(at) ? at : null, state, busy, queued, active,
        toolSeq, activeUntil: active ? proof.until : null })
    } catch { stop() }
  }
  function finish(state) {
    try { publish(state) } finally { stop() }
  }
  function report() {
    if (abort.signal.aborted) return
    const at = now()
    if (!number(at) || at >= validUntil) return finish('unknown')
    clearTimeout(timer)
    const next = Math.min(validUntil, live?.until > at ? live.until : Infinity,
      proof?.until > at ? proof.until : Infinity)
    timer = setTimeout(report, Math.min(2147483647, next - at))
    timer.unref?.()
    if (!live || live.until <= at || (last !== null && live.cursor < last)) return publish('unknown')
    const { queued, running, waiting, cursor } = live
    const busy = running || queued > 0 || waiting
    const active = running && !waiting && cursor === last && proof && at < proof.until
    publish(active ? 'active' : busy ? 'busy' : 'idle', busy, queued)
  }
  function event(session, entry) {
    if (session?.id !== sessionId || abort.signal.aborted) return
    if (!number(entry?.seq) || !number(entry.time) || entry.time > now()) return finish('unknown')
    const { type, seq, data, time } = entry
    if (last === null) {
      if (seq < startSeq) return
      if (seq !== startSeq || type !== 'turn/start') return finish('unknown')
    } else if (seq !== last + 1 || type === 'turn/start') return finish('unknown')
    last = seq
    if (data?.turn !== undefined && data.turn !== turn) return finish('unknown')
    if (['turn/start', 'turn/end', 'tool/call', 'tool/result'].includes(type) && data?.turn !== turn) {
      return finish('unknown')
    }
    if (type === 'turn/end') return finish('ended')
    if (type === 'tool/call') {
      if (!number(data.step) || !id(data.callId) || calls.has(data.callId)) return finish('unknown')
      calls.set(data.callId, { step: data.step, time })
    }
    if (type === 'tool/result') {
      const message = data.message
      const called = calls.get(message?.toolCallId)
      if (!called || called.step !== data.step || time < called.time || message.role !== 'tool'
        || message.source?.kind !== 'tool' || message.source.callId !== message.toolCallId) return finish('unknown')
      calls.delete(message.toolCallId)
      proof = !data.error && (message.isError === false || message.isError === undefined)
        ? { seq, until: Math.min(validUntil, time + ttlMs) } : null
    }
    // Intermediate events advance the cursor without extending the proof or
    // invalidating a still-current observation while the state stream catches up.
    if (type === 'turn/start' || type === 'tool/result') report()
  }
  async function observe() {
    try {
      const stream = ctx.sessionController.observeState({ sessionId }, abort.signal)
      for await (const sample of stream) {
        if (abort.signal.aborted) return
        if (sample?.active === false && live) return finish('disconnected')
        if (sample?.active !== true || typeof sample.running !== 'boolean' || !Array.isArray(sample.queue)
          || !Array.isArray(sample.pendingInput) || !number(sample.cursor)
          || (live && sample.cursor < live.cursor)) return finish('unknown')
        live = { cursor: sample.cursor, running: sample.running, until: now() + ttlMs,
          queued: sample.queue.length, waiting: sample.pendingInput.length > 0 }
        report()
      }
    } finally {
      finish('disconnected')
    }
  }
  publish('unknown')
  if (!valid || !number(now()) || now() >= validUntil || abort.signal.aborted ||
    (startEvent && startEvent.sessionId !== sessionId)) return stop
  try {
    if (typeof ctx?.sessionController?.observeState !== 'function' || typeof ctx.on !== 'function') return stop
    disposers.push(ctx.on('session/event', event, { global: true }))
    disposers.push(ctx.on('session/disposed', session => {
      if (session?.id === sessionId) finish('disconnected')
    }, { global: true }))
    if (!disposers.every(fn => typeof fn === 'function')) {
      finish('unknown')
      return stop
    }
    if (startEvent) event({ id: startEvent.sessionId }, startEvent.event)
    report()
    if (!abort.signal.aborted) void observe().catch(stop)
  } catch { finish('unknown') }
  return stop
}
