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
    return { ...next, phase: 'released', activeUntil: 0 }
  }
  if (event.type === 'accepted' && state.phase === 'pending') {
    return { ...next, phase: 'accepted' }
  }
  if (event.type === 'tool.result' && validId(event.evidenceRef) &&
      Number.isSafeInteger(event.activeUntil) && event.activeUntil > 0) {
    return { ...next, phase: 'active', activeUntil: event.activeUntil }
  }
  return state
}

export function isRunning(state, now) {
  return state?.phase === 'active' && Number.isSafeInteger(now) && now >= 0 && state.activeUntil > now
}
