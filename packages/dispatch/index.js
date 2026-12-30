import { plan } from '../planner/index.js'

const key = value => typeof value === 'string' && value.length > 0 && value.trim() === value

// For trusted, in-process adapters only. A binding is issued by the one owner
// after an external resource reservation. The receiver must reject a busy queue
// atomically and remember the operation and epoch before any side effect.
export async function dispatchOnce({ card, devices, binding, journal, acceptIfIdle, now }) {
  const { candidate } = plan([card], devices, now)
  if (!candidate || binding?.confirmed !== true || binding.cardId !== card.id ||
      !Number.isSafeInteger(card.version) || card.version <= 0 || binding.version !== card.version ||
      !Number.isSafeInteger(binding.validUntil) || binding.validUntil <= now ||
      !key(binding.domain) || !key(binding.reservationId) || !key(binding.sessionId) ||
      binding.poolId !== candidate.poolId || binding.deviceId !== candidate.deviceId ||
      card.writerStopped !== true || card.sessionId !== binding.sessionId ||
      typeof acceptIfIdle !== 'function') return { status: 'hold' }

  const fields = ['operationId', 'deviceId', 'runId', 'sessionId', 'epoch', 'domain', 'poolId',
    'cardId', 'version', 'reservationId', 'validUntil']
  const command = Object.freeze(Object.fromEntries(fields.map(k => [k, binding[k]])))
  const grant = journal.grant(binding.selectionHash === undefined ? command :
    { ...command, selectionHash: binding.selectionHash })
  if (grant.status !== 'bound') return { status: grant.status }
  try {
    const receipt = await acceptIfIdle(command)
    if (receipt?.type === 'accepted' && receipt.operationId === command.operationId &&
        receipt.epoch === command.epoch && journal.receive(receipt).status === 'applied') {
      return { status: 'accepted' }
    }
  } catch {
    // Ambiguous delivery retains both the reservation and writer protection.
  }
  return { status: 'reconcile' }
}
