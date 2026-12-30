const number = value => Number.isSafeInteger(value) && value >= 0
const id = value => typeof value === 'string' && value.length > 0 && value.trim() === value

// Passive only. The caller verifies the binding against the original run. When
// attaching in a turn/start callback, pass startEvent: { sessionId, event }.
// The host's "active" denotes an attached agent, not proof of execution.
export function observeSession(ctx, binding, onChange, { now = Date.now, startEvent, ttlMs = 60000, onClose } = {}) {
  const { cardId, version, runId, sessionId, turn, startSeq, validUntil } = binding ?? {}
  const valid = [cardId, runId, sessionId].every(id) && number(version) && version > 0
    && number(turn) && number(startSeq) && number(validUntil) && number(ttlMs) && ttlMs > 0 && ttlMs <= 300000
  const scope = valid ? { cardId, version, runId, sessionId, turn, startSeq } : {}
  const abort = new AbortController()
  const disposers = []
  const calls = new Map()
  let last = null, proof = null, live = null, startedAt
  let timer, previous
  const stop = () => {
    if (abort.signal.aborted) return
    clearTimeout(timer)
    abort.abort()
    for (const dispose of disposers) {
      try { dispose() } catch { /* Continue detaching the other listeners. */ }
    }
    onClose?.()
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
      startedAt = time
    } else if (seq !== last + 1 || type === 'turn/start') return finish('unknown')
    if (time < startedAt) return finish('unknown')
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
        if (sample?.sessionId !== undefined && sample.sessionId !== sessionId) return finish('unknown')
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
    (startEvent && startEvent.sessionId !== sessionId)) { stop(); return stop }
  try {
    if (typeof ctx?.sessionController?.observeState !== 'function' || typeof ctx.on !== 'function') { stop(); return stop }
    disposers.push(ctx.on('session/event', event, { global: true }))
    disposers.push(ctx.on('session/disposed', session => {
      if (session?.id === sessionId) finish('disconnected')
    }, { global: true }))
    if (!disposers.every(fn => typeof fn === 'function')) {
      finish('unknown')
      return stop
    }
    // The receiver can see the start and first tool call before the
    // durable acceptance callback. Feed that prefix through the same checks.
    if (startEvent) {
      const {following = []} = startEvent
      if (!Array.isArray(following) || following.length > 128) {
        finish('unknown')
        return stop
      }
      event({ id: sessionId }, startEvent.event)
      for (const entry of following) event({ id: sessionId }, entry)
    }
    report()
    if (!abort.signal.aborted) void observe().catch(stop)
  } catch { finish('unknown') }
  return stop
}

const identity = ['operationId','epoch','deviceId','sessionId','runId','cardId','version','domain','poolId','reservationId']
const noop = () => {}
const followers = new WeakMap()

// The signer binds the accepted command to this exact turn before attachment.
// Loss of evidence withdraws activity only. It is never a writer-stop signal.
export function followAttempt(ctx, binding, company, options = {}) {
  const command = Object.fromEntries(identity.map(k => [k,binding?.[k]]))
  const { turn, startSeq, validUntil } = binding ?? {}
  const { now = Date.now, startEvent, ttlMs = 60000 } = options
  const positive = n => number(n) && n > 0
  const at = now()
  if (!identity.every(k => k === 'epoch' || k === 'version' ? positive(command[k]) : id(command[k])) ||
      !number(turn) || !number(startSeq) || !number(validUntil) || !number(at) || at >= validUntil ||
      !positive(ttlMs) || ttlMs > 300000 || typeof company?.receipt !== 'function') return noop
  const start = startEvent?.event
  if (startEvent && (startEvent.sessionId !== command.sessionId || start?.type !== 'turn/start' ||
      start.seq !== startSeq || start.data?.turn !== turn || !number(start.time) || start.time > at)) return noop
  const matches = state => state && identity.every(k => state[k] === command[k]) &&
    ['accepted','active'].includes(state.phase) && positive(state.sequence) &&
    (state.validUntil === undefined || state.validUntil === validUntil) &&
    (state.turn === undefined && state.startSeq === undefined && state.toolSeq === undefined ||
      state.turn === turn && state.startSeq === startSeq &&
      (state.toolSeq === undefined || (number(state.toolSeq) && state.toolSeq > startSeq)))
  const read = () => {
    try { return company.readAttempt(command.operationId) } catch { return null }
  }
  const initial = read()
  if (!matches(initial) || !number(initial.sequence+1)) return noop
  const key = JSON.stringify([command.operationId,command.epoch])
  const attached = followers.get(company) ?? new Set()
  if (attached.has(key)) return noop
  attached.add(key)
  followers.set(company,attached)
  let sequence = initial.sequence, high = initial.toolSeq ?? startSeq
  let detach = noop, closed = false
  function finish() {
    if (closed) return
    closed = true
    attached.delete(key)
    detach()
  }
  function change(sample) {
    if (closed) return
    const state = read()
    if (!matches(state) || state.sequence !== sequence || !number(sequence+1) ||
        (state.toolSeq !== undefined && state.toolSeq !== high)) return finish()
    const event = { ...command, turn, startSeq, sequence:sequence+1 }
    const checkedAt = sample.active ? now() : null
    const active = sample.active && number(checkedAt) && number(sample.at) && sample.at <= checkedAt &&
      number(sample.activeUntil) && checkedAt < sample.activeUntil && sample.activeUntil <= validUntil
    if (active) {
      if (sample.toolSeq <= high) return
      high = sample.toolSeq
      Object.assign(event,{type:'tool.result',toolSeq:high,activeUntil:sample.activeUntil,
        evidenceRef:`tool:${turn}:${startSeq}:${high}`})
    } else if (state.phase === 'active') event.type = 'unobserved'
    else return
    try {
      const result = company.receipt(event)
      const next = result?.state
      if (result?.status !== 'applied' || !matches(next) || next.sequence !== sequence + 1 ||
          next.phase !== (active ? 'active' : 'accepted') ||
          (next.activeUntil !== undefined && next.activeUntil !== (active ? sample.activeUntil : 0)) ||
          (next.toolSeq !== undefined && next.toolSeq !== high)) return finish()
      sequence = next.sequence
    } catch { finish() }
  }
  detach = observeSession(ctx, { ...command, turn, startSeq, validUntil }, change,
    { now, startEvent, ttlMs, onClose:finish })
  if (closed) detach()
  return () => { change({ active:false }); finish() }
}
