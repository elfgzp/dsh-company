// The adapter owns authentication, delivery reservations and the original thread.
// Never derive identity, message intent or an option from free-form chat text.
const version = n => Number.isSafeInteger(n) && n > 0
const key = s => typeof s === 'string' && s.length > 0 && s.length <= 240 &&
  s.trim() === s && s.isWellFormed() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(s)
const ref = s => key(s) && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(s)
const line = (s, limit = 120) => key(s) && s.length <= limit &&
  !/(?:[<>\\]|\/\/|www\.|(?:data|mailto|javascript|file):|\]\s*\()/iu.test(s)

function validQuestion(q) {
  if (!ref(q?.id) || !ref(q.cardId) || !version(q.version) || q.open !== true ||
      !Array.isArray(q.options) || q.options.length < 2 || q.options.length > 4) return false
  const labels = new Set()
  for (const [index, option] of q.options.entries()) {
    if (option?.id !== 'ABCD'[index] || !line(option.label,40) || !line(option.impact,72)) return false
    labels.add(option.label.normalize('NFKC').toLowerCase())
  }
  return labels.size === q.options.length && q.options.some(option => option.id === q.recommended)
}

// The caller supplies reviewed public copy. No body, attachment, link or
// adapter-specific metadata is interpolated. Never truncate decision context.
export function renderOwnerQuestion(q) {
  if (!validQuestion(q) || ![q.context,q.request,q.progress,q.blocker,q.rationale].every(s => line(s)))
    throw new TypeError('Invalid decision question')
  const text = [
    '【需要你决定】' + q.context,
    '工单 ' + q.cardId + ' · 题号 ' + q.id + ' · 版本 ' + q.version,
    '【原始诉求】' + q.request,
    '【当前进展】' + q.progress,
    '【卡点】' + q.blocker,
    ...q.options.map(option => option.id + '　' + option.label + '（影响为' + option.impact + '）'),
    '建议选 ' + q.recommended + '，因为' + q.rationale,
    '请回到原题，在该问题下回复 ' + q.options.map(option => option.id).join(' 或 ') + ' 中的一个字母。',
  ].join('\n')
  if (text.length > 600) throw new TypeError('Decision question exceeds 600 characters')
  return text
}

const hold = reason => ({ action:'hold', reason })

// Classification only. A request conveys no grant. While work is in flight,
// retain a verified reply with the original card and recheck it when idle.
export function classifyMessage(message, binding) {
  const actor = binding?.actor
  if (!key(message?.id) || !key(binding?.agentId) || !key(binding.threadId) ||
      message.agentId !== binding.agentId || message.threadId !== binding.threadId)
    return hold('unbound-thread')
  if (actor?.verified !== true || !key(actor.id) || message.senderId !== actor.id ||
      !['person','bot'].includes(actor.kind)) return hold('unverified-actor')
  if (actor.kind === 'bot' || actor.id === binding.agentId) return { action:'ignore',reason:'bot-echo' }
  if (!Array.isArray(binding.processedIds) || !binding.processedIds.every(key)) return hold('unknown-deliveries')
  if (binding.processedIds.includes(message.id)) return { action:'ignore',reason:'duplicate' }

  const intent = message.intent === undefined ? 'consult' : message.intent
  if (!['consult','request','supplement','reply'].includes(intent)) return hold('unknown-intent')
  if (intent !== 'reply' && (message.questionId !== undefined || message.optionId !== undefined))
    return hold('ambiguous-reply')
  if ((message.cardId !== undefined && (!key(binding.cardId) || message.cardId !== binding.cardId)) ||
      (message.version !== undefined && (!version(binding.version) || message.version !== binding.version)))
    return hold('stale-card')

  if (intent === 'reply') {
    const q = binding.question
    if (!key(binding.ownerId) || actor.id !== binding.ownerId) return hold('not-owner')
    if (!validQuestion(q) || q.id !== message.questionId || q.cardId !== binding.cardId ||
        q.cardId !== message.cardId || q.version !== binding.version || q.version !== message.version ||
        !q.options.some(option => option.id === message.optionId)) return hold('unmatched-reply')
  }

  if (typeof binding.active !== 'boolean' || !Number.isSafeInteger(binding.queued) || binding.queued < 0 ||
      (binding.busy !== undefined && typeof binding.busy !== 'boolean')) return hold('unknown-occupancy')
  const busy = binding.active || binding.busy || binding.queued > 0
  if (busy || intent === 'supplement') {
    if (!key(binding.cardId) || !version(binding.version)) return hold('unbound-card')
    return { action:'supplement', reason:busy ? 'in-flight' : 'existing-card' }
  }
  if (intent === 'reply') return {
    action:'answer', reason:'verified-option', cardId:binding.cardId,
    questionId:message.questionId, version:binding.version, optionId:message.optionId,
  }
  return intent === 'request'
    ? { action:'request',reason:'explicit-request' }
    : { action:'consult',reason:'conversation' }
}
