const ids = ['operationId', 'deviceId', 'sessionId', 'runId']
const validId = value => typeof value === 'string' && value.trim().length > 0

// Grants must come from the sole scheduler, never from a receipt.
export function bindAttempt(previous, grant) {
  if (!ids.every(id => validId(grant?.[id])) ||
      !Number.isSafeInteger(grant.epoch) || grant.epoch < 1) {
    throw new TypeError('Incomplete grant')
  }
  if (previous !== null && (previous?.phase !== 'released' ||
      previous.operationId !== grant.operationId ||
      !(grant.epoch > previous.epoch) || grant.runId === previous.runId)) {
    throw new Error('Previous attempt not reconciled or grant not fresh')
  }
  const binding = Object.fromEntries(ids.map(key => [key, grant[key]]))
  return { ...binding, epoch: grant.epoch, sequence: 0, phase: 'pending', activeUntil: 0 }
}

// The caller authenticates the source and persists input and decision together.
// An ignored receipt returns the very same state and must not emit a command.
export function reduceReceipt(state, event) {
  if (!state || state.phase === 'released' || !event ||
      event.epoch !== state.epoch || ids.some(id => event[id] !== state[id]) ||
      !Number.isSafeInteger(event.sequence) || event.sequence !== state.sequence + 1) return state

  const next = { ...state, sequence: event.sequence }
  if (event.type === 'stopped' && event.writerStopped === true && event.reconciled === true) {
    // An independent stop can be command-scoped. A turn-scoped stop must
    // match the observed turn, even after its activity expired. A supplied
    // tool position must identify the most recent verified result.
    if ((event.turn !== undefined || event.startSeq !== undefined || event.toolSeq !== undefined) &&
        (state.turn === undefined || event.turn !== state.turn || event.startSeq !== state.startSeq)) return state
    if (event.toolSeq !== undefined && event.toolSeq !== state.toolSeq) return state
    return { ...next, phase: 'released', activeUntil: 0 }
  }
  if (event.type === 'accepted' && state.phase === 'pending') {
    return { ...next, phase: 'accepted' }
  }
  if (!['accepted','active'].includes(state.phase)) return state
  if (event.type === 'unobserved' && state.phase === 'active') {
    // A signed observer can withdraw legacy activity without granting any
    // authority to release a writer or renew its evidence.
    if (event.turn !== undefined || event.startSeq !== undefined) {
      if (![event.turn,event.startSeq].every(v => Number.isSafeInteger(v) && v >= 0) ||
          (state.turn !== undefined && (event.turn !== state.turn || event.startSeq !== state.startSeq))) return state
    }
    return { ...next, phase: 'accepted', activeUntil: 0 }
  }
  if (event.type === 'tool.result' && validId(event.evidenceRef) &&
      Number.isSafeInteger(event.activeUntil) && event.activeUntil > 0) {
    const { turn, startSeq, toolSeq } = event
    // Without a cursor, only the first result immediately after acceptance
    // is verifiable. Expiry preserves sequence, so it cannot reset this gate.
    if (state.turn !== undefined || [turn,startSeq,toolSeq].some(v => v !== undefined)) {
      if (![turn,startSeq,toolSeq].every(v => Number.isSafeInteger(v) && v >= 0) ||
          toolSeq <= startSeq || (state.turn !== undefined &&
          (turn !== state.turn || startSeq !== state.startSeq || toolSeq <= state.toolSeq))) return state
      Object.assign(next, {turn, startSeq, toolSeq})
    } else if (state.phase !== 'accepted' || state.sequence !== 1) return state
    return { ...next, phase: 'active', activeUntil: event.activeUntil }
  }
  return state
}

export function isRunning(state, now) {
  return state?.phase === 'active' && Number.isSafeInteger(now) && now >= 0 && state.activeUntil > now
}
