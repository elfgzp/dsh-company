const exceptional = ['physical', 'owner_permission', 'critical_scope']
const timestamp = n => Number.isSafeInteger(n) && n >= 0
const key = s => typeof s === 'string' && s.trim() !== ''
const flag = value => value === undefined || typeof value === 'boolean'
const maxDelay = 900000
const result = (action, target, reason, next, missing = [], retryAt = null) =>
  ({ action, target, reason, next, missing, retryAt })

function valid(input, now) {
  const a = input?.availability
  return timestamp(now) && now <= Number.MAX_SAFE_INTEGER - maxDelay
    && key(input?.id) && key(input.questionId) && (key(input.revision) || timestamp(input.revision))
    && flag(input.paused) && flag(input.busy) && timestamp(input.attempts ?? 0)
    && (input.retryAt == null || timestamp(input.retryAt))
    && (a === undefined || (a && typeof a === 'object' && !Array.isArray(a) && flag(a.internal) && flag(a.advisor)))
}

function matches(input, receipt, now) {
  return receipt?.id === input.id && receipt.revision === input.revision
    && receipt.questionId === input.questionId && timestamp(receipt.at) && receipt.at <= now
    && timestamp(receipt.validUntil) && receipt.validUntil > now
}

function recheck() {
  return result('recheck', 'project', '已匹配本卡同版结论', '重新核对授权、预算、设备和原执行停写回执',
    ['authority', 'budget', 'device', 'writerStopped'])
}

// Recommendations only. The adapter owns verified evidence, delivery and durable deduplication.
export function planRecovery(input, now) {
  if (!valid(input, now)) return result('hold', null, '复核条件不完整', '核对卡片、版本、原题和时间', ['binding'])
  if (input.mode === 'shadow' || input.paused || (input.status !== undefined && input.status !== 'blocked')) {
    return result('hold', null, '当前不参与阻塞复核', '保留原状态')
  }
  const retry = now + Math.min(maxDelay, 30000 * 2 ** Math.min(input.attempts ?? 0, 5))
  if (input.retryAt > now) return result('hold', null, '退避中', '到期后重新核对原记录', [], input.retryAt)
  if (input.busy) return result('hold', null, '已有工作在途', '等待当前执行回执', ['receipt'], retry)

  const reconcile = source => result('reconcile', 'project', '投递或回执未核实',
    '核对原题、卡片版本和投递记录，确认前不重发', [source], retry)
  const transfer = source => result('failover', 'project', '本轮复核无法解决',
    '核实原任务已停止后，寻找具备权限和能力的替补岗位', [source], retry)

  // Only explicit null attests that the adapter checked for a prior owner request.
  for (const source of ['question', 'internal', 'advisor']) {
    const receipt = input[source]
    if (receipt === null || (source !== 'question' && receipt === undefined)) continue
    if (!matches(input, receipt, now)) return reconcile(source)
    if (receipt.state === 'pending') {
      return result('hold', 'project', '已有请求在途', '只查原请求，不重复投递',
        [source], Math.min(retry, receipt.validUntil))
    }
    if (source === 'question' ? receipt.state !== 'answered' : !['resolved', 'unresolved', 'failed'].includes(receipt.state)) {
      return reconcile(source)
    }
  }
  const { internal, advisor, availability } = input
  const unavailable = internal?.state === 'failed' || (!internal && availability?.internal === false)
  if (advisor && ((!unavailable && internal?.state !== 'unresolved') || (internal && advisor.at <= internal.at))) {
    return reconcile('advisor')
  }
  if (input.question || internal?.state === 'resolved' || advisor?.state === 'resolved') return recheck()
  // An alternate reviewer may resolve the problem. A failed review never counts toward escalation.
  if (unavailable) {
    if (!advisor && availability?.advisor === true) {
      return result('failover', 'advisor', '内部复核岗不可用', '由有资格的技术顾问接替复核', ['internal'])
    }
    return transfer('internal')
  }
  if (!internal) return result('review', 'internal', '缺少内部复核结论', '核对原题、范围和已有交付', ['internal'])
  if (advisor?.state === 'failed' || (!advisor && availability?.advisor === false)) return transfer('advisor')
  if (!advisor) return result('review', 'advisor', '内部复核未解决', '技术顾问复核同版材料和内部意见', ['advisor'])
  if (exceptional.includes(input.issue)) {
    return result('ask-owner', 'owner', '两级复核仍需本人决定', '沿用原题，说明原需求、障碍、可选方案和建议', ['answer'])
  }
  return transfer('resolution')
}
