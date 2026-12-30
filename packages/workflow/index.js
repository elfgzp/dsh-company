const result = (action, reason, next) => ({ action, reason, next })
const validTime = n => Number.isSafeInteger(n) && n >= 0
const stages = ['pending', 'todo', 'in_progress', 'blocked', 'review']
const blockers = ['budget', 'device', 'owner', 'reviewer', 'advisor', 'evidence', 'dependency']
const flags = ['busy', 'paused', 'resolved', 'writerStopped', 'progress', 'hasNext', 'delivered', 'reviewed']

// Advice only. The caller must independently verify resource and execution receipts.
export function assessCard(card, now) {
  if (typeof card?.id !== 'string' || !card.id.trim()) return result('hold', '缺少工单编号', '核对原单')
  if (card.status === 'done' || card.status === 'canceled')
    return result('retire', '工单已结束', '核对记录后停止跟进')
  if (card.paused) return result('hold', '已人工暂停', '等明确恢复后重新检查')
  if (!stages.includes(card.status) || typeof card.active !== 'boolean' || typeof card.needsOwner !== 'boolean' ||
      flags.some(key => card[key] !== undefined && typeof card[key] !== 'boolean'))
    return result('hold', '工单状态缺失或无效', '刷新原单和执行状态')
  if (card.blockedBy != null && !blockers.includes(card.blockedBy))
    return result('hold', '阻塞类型未知', '核对原始阻塞原因')
  if (!validTime(now) || (card.retryAt !== null && !validTime(card.retryAt)))
    return result('hold', '检查时间或退避时间无效', '核对时钟和原始回执')
  if (card.busy) return result('observe', '当前正忙', '等空闲后复查，不重复排队')
  const session = typeof card.sessionId === 'string' && card.sessionId.trim()
  if (card.active && !session) return result('recheck', '运行标记缺少会话', '核对原执行和会话绑定')
  if (card.active) return result('observe', '原会话正在执行', '等待本轮结果，不重复投递')

  const resource = new Map([['budget', '预算'], ['device', '设备'], ['dependency', '外部依赖']]).get(card.blockedBy)
  if (card.retryAt > now) return result('hold', (resource ?? '工单') + '退避中', '到期后重新核对')
  if (card.resolved) return result('recheck', '阻塞已标记解除', '重新核对授权、在途和资源')
  if (resource) return result('recheck', resource + '待复核', '核实恢复凭证和下次检查时间')

  if (card.blockedBy === 'evidence') return result('review', '交付证据不足', '由原岗位补齐同版材料')
  if (card.blockedBy === 'advisor') return result('review', '技术分歧待核', '由顾问复核原件和内部意见')
  if (card.status === 'review' || card.delivered === true) {
    if (!card.delivered) return result('review', '交付材料待核', '由原岗位补齐同版交付证据')
    if (!card.reviewed) return result('review', '独立复核尚未确认', '核查交付版本和独立复核回执')
    if (!card.needsOwner) return result('recheck', '已标记交付并复核', '核对正式验收结论')
  }
  if (card.needsOwner === true) return result('ask-owner', '需要本人处理', '先查原答，列明需求、障碍、选项和建议')
  if (card.blockedBy === 'owner') return result('recheck', '本人介入条件未核实', '由内部先复核')
  if (card.status === 'pending') return result('clarify', '需求待确认', '核对原需求和已有答复')
  if (card.status === 'blocked' || card.blockedBy === 'reviewer')
    return result('review', '阻塞待内部审核', '核对原委托和交付缺口，技术分歧交顾问')

  if (card.authorized !== true) return result('hold', '未核实执行授权', '确认原委托范围')
  if (card.writerStopped === false) return result('hold', '原执行尚未停写', '等待停写回执')
  if (card.status === 'todo') return result('eligible', '待办已授权且空闲', '先核设备与预算，再决定能否执行')

  if (!session) return result('recheck', '缺少原会话', '先核对执行记录和会话绑定')
  if (card.writerStopped !== true) return result('recheck', '停写状态未知', '回查原执行是否仍在写入')
  if (card.progress !== true) return result('recheck', '尚无可核实的进展', '回查本轮工具和执行结果')
  if (card.hasNext !== true) return result('recheck', '尚未确认下一步', '核对交付结果和剩余任务')
  return result('resume', '原会话已停写且有后续步骤', '复核设备和预算后沿原会话继续')
}
