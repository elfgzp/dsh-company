const unknown = (reason = '缺少有效的跨机授权或绑定') => ({ state: 'unknown', reason })
const id = x => typeof x === 'string' && x.length > 0 && x.length <= 256 &&
  x.trim() === x && !/[\u0000-\u001f]/.test(x)
const time = x => Number.isSafeInteger(x) && x >= 0

// call(payload) is the authenticated Hopper relay.session client. It unwraps
// both result envelopes, rejects denials and returns only devices or metadata.
// Both readers must use bounded, uncached requests and a common clock in ms.
// An idle observation is neither an execution receipt nor a reservation.
export async function inspectHopper(binding, adapter) {
  try {
    return await inspect(binding, adapter)
  } catch {
    return unknown('无法确认远端连接或访问权限')
  }
}

async function inspect(binding, { call, occupancy, now = Date.now }) {
  const { authorized, validUntil, self, sourceInstance, deviceId, instance, workspaceId, sessionId } = binding ?? {}
  const started = now()
  if (authorized !== true || !time(started) || !time(validUntil) || started >= validUntil ||
      self === deviceId || ![self, sourceInstance, deviceId, instance, workspaceId, sessionId].every(id))
    return unknown()

  const expected = { authorized, validUntil, self, sourceInstance, deviceId, instance, workspaceId, sessionId }
  const valid = at => time(at) && at >= started && at < validUntil &&
    Object.keys(expected).every(k => binding[k] === expected[k])
  async function connected() {
    const roster = await call({ op: 'devices' })
    if (roster?.self !== self || roster.instance !== sourceInstance || !Array.isArray(roster.peers)) return false
    const rows = roster.peers.filter(p => p?.id === deviceId)
    const peer = rows[0]
    // allowControl is the reverse grant. The target checks our grant during read.
    return rows.length === 1 && peer.instance === instance && peer.local === false &&
      peer.online === true && peer.capable === true && peer.mutual === true
  }
  if (!await connected()) return unknown('设备离线、未配对或连接已改变')
  if (!valid(now())) return unknown()
  const view = await call({ op: 'read', target: deviceId, instance, workspaceId, sessionId })
  if (!valid(now())) return unknown()
  if (view?.id !== sessionId || view.workspaceId !== workspaceId || typeof view.busy !== 'boolean')
    return unknown('原会话或工作区未核实')
  if (view.busy) return { state: 'busy', reason: '原会话正在执行' }

  // Hopper exposes running state but no queue depth. A second trusted reader
  // must cover both pending submissions and the target's execution queue.
  if (typeof occupancy !== 'function') return unknown('缺少队列读数')
  const ref = Object.freeze({ deviceId, instance, workspaceId, sessionId })
  const sample = await occupancy(ref)
  const at = now()
  if (!sample || Object.keys(ref).some(k => sample[k] !== ref[k]) ||
      !valid(at) || !time(sample.observedAt) || sample.observedAt < started || sample.observedAt > at ||
      !time(sample.validUntil) || at >= sample.validUntil || typeof sample.active !== 'boolean' ||
      !Number.isSafeInteger(sample.queued) || sample.queued < 0)
    return unknown('在途和队列读数缺失、过期或不匹配')
  if (sample.active || sample.queued > 0) return { state: 'busy', reason: '已有在途或排队请求' }
  const expires = sample.validUntil
  if (!await connected()) return unknown('连接已改变，请重新核对')
  const end = now()
  if (!valid(end) || end < at || end >= expires) return unknown('设备授权或队列读数已失效')
  return { state: 'idle', reason: '本次核查未见在途或排队，不代表授权' }
}
