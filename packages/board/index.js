// Only static markup and whitelisted display fields cross the rendering boundary.
const states = {
  pending: '待分配', todo: '待办', running: '执行中', unverified: '执行待核实',
  blocked: '阻塞', review: '待验收', done: '已完成', canceled: '已取消', unknown: '状态未知'
}
const iconPaths = {
  board: 'M3 4h7v7H3zM14 4h7v4h-7zM3 15h7v5H3zM14 12h7v8h-7z',
  inbox: 'M3 13l3-9h12l3 9v7H3zM3 13h5l2 3h4l2-3h5',
  trace: 'M7 5h10a4 4 0 0 1 0 8H7a3 3 0 0 0 0 6h10 M14 16l3 3-3 3M4 5a1.5 1.5 0 1 1 3 0 1.5 1.5 0 1 1-3 0',
  resources: 'M3 6l9-4 9 4-9 4zM3 12l9 4 9-4M3 18l9 4 9-4',
  all: 'M8 5h13M8 12h13M8 19h13M3 5h.1M3 12h.1M3 19h.1',
  running: 'M2 12h5l3-9 4 18 3-9h5',
  blocked: 'M8 3h8l5 5v8l-5 5H8l-5-5V8zM12 8v5M12 16h.01',
  review: 'M8 5H5v16h14V5h-3M8 3h8v4H8zM8 14l3 3 5-6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  close: 'M6 6l12 12M6 18L18 6',
  next: 'M9 5l7 7-7 7',
  clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l4 2',
  device: 'M3 4h18v12H3zM12 16v4M7 20h10'
}

function icon(name) {
  return `<svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="${iconPaths[name]}"/></svg>`
}

function list(value) {
  return Array.isArray(value) ? value.filter(v => v && typeof v === 'object' && !Array.isArray(v)) : []
}

function has(value) {
  return (typeof value === 'string' && value.trim().length > 0) || Number.isFinite(value)
}

function text(value, fallback = '未提供') {
  if (!has(value)) return fallback
  return String(value).replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;')
    .replaceAll('"','&quot;').replaceAll("'",'&#39;')
}

function valid(at) {
  return Number.isFinite(at) && Number.isFinite(new Date(at).getTime())
}

function stamp(at) {
  if (!valid(at)) return '时间未知'
  const iso = new Date(at).toISOString()
  return `<time datetime="${iso}">${iso.slice(0, 19).replace('T', ' ')} UTC</time>`
}

function stateOf(card, now) {
  if (card.status === 'in_progress') {
    if (card.paused === true || card.active !== true || !has(card.sessionId)) return 'unverified'
    if (!Object.hasOwn(card,'executionUntil')) return 'running'
    const until = card.executionUntil
    return typeof card.sessionId === 'string' && count(now) && valid(now) &&
      count(until) && valid(until) && until > now ? 'running' : 'unverified'
  }
  return ['pending','todo','blocked','review','done','canceled'].includes(card.status) ? card.status : 'unknown'
}

function badge(label, tone = '') {
  return `<span class="badge ${tone}">${label}</span>`
}

function fields(rows) {
  return `<dl>${rows.map(([k,v]) => `<dt>${k}</dt><dd>${v}</dd>`).join('')}</dl>`
}

function stageBadge(card, state) {
  if (card.paused !== true) return badge(states[state],state)
  const label = card.status === 'in_progress' ? '进行中' : states[state]
  return badge(label + ' · 已暂停','paused')
}

const reviewStates = {
  approval:'岗位会话待审批',
  idle:'空闲，待核许可', waiting:'按优先级轮候', busy:'忙碌，不追加消息', offline:'离线，保留原绑定',
  conflict:'登记冲突', unbound:'未登记', uncertain:'待核实'
}

// A review assignment never supplies an execution role, session or receipt.
function reviewInfo(card, state) {
  if (!['pending','todo','blocked','review'].includes(state) ||
      typeof card.reviewRole !== 'string' || !card.reviewRole.trim()) return null
  const status = card.reviewSessionState
  const approval = status === 'approval'
  const pending = !approval && card.handoffPending === true && (state === 'todo' || state === 'blocked') &&
    !card.active && !card.needsOwner && !card.paused && !card.busy
  const label = pending && status === 'idle' ? '空闲，待签收' :
    typeof status === 'string' && Object.hasOwn(reviewStates,status) ? reviewStates[status] : '待核实'
  const canOpen = card.sessionLink == null && card.sessionId == null &&
    !card.active && !card.busy && !card.paused && !card.needsOwner && (approval || status === 'idle' || status === 'waiting')
  return {role:text(card.reviewRole.trim()), label, pending, approval, link:canOpen ? card.reviewLink : null}
}

function machine(link) {
  if (typeof link?.ref !== 'string' || !/^[a-f0-9]{32}$/.test(link.ref) ||
      typeof link.label !== 'string' || !link.label.trim()) return ''
  return `<span class="machine">${icon('device')}${text(link.label)}</span>`
}

function sessionButton(link, label) {
  return `<button type="button" class="open-session" data-session-ref="${link.ref}">${label}${icon('next')}</button>`
}

const approvalHelp = '请在岗位原会话核对请求，同岗任务无需逐张审批。'
function sessionAction(card, state, review) {
  const link = card.sessionLink ?? review?.link
  const device = machine(link)
  if (!device) return ''
  const approval = review?.approval && review.link
  const label = approval ? '查看岗位审批' : review?.link ? '查看岗位会话' : state === 'running' ? '打开当前会话' : '查看原会话'
  return `<div class="session">
    <div class="line">${device}${sessionButton(link,label)}</div>
    <p class="muted" role="status" data-jump-status>${approval ? approvalHelp : '仅定位已有会话，不会派发任务'}</p>
  </div>`
}

// This is a snapshot index. A position can be busy outside this queue.
// Only existing card actions can resolve a session reference.
function positionIndex(items, snapshot) {
  const groups = new Map()
  for (const item of items) {
    const {card,project,review,state} = item
    if (card.paused === true || card.needsOwner === true || !has(card.project)) continue
    const running = state === 'running'
    const role = running ? card.role : review && card.reviewRole
    if (typeof role !== 'string' || !role.trim()) continue
    const key = JSON.stringify([project,role.trim()])
    if (!groups.has(key)) groups.set(key,{id:groups.size, name:text(card.project),role:text(role.trim()),rows:[]})
    const group = groups.get(key)
    item.position = group.id
    group.rows.push(item)
  }
  if (!groups.size) return ''
  let approvals = 0
  const list = Array.from(groups.values(),({id,name,role,rows}) => {
    const running = rows.find(item => item.state === 'running')
    const heads = rows.filter(r => r.card.reviewSessionState === 'idle')
    const other = rows.filter(r => r.review && r.card.reviewSessionState !== 'waiting')
    const conflict = heads.length > 1 || new Set(other.map(r => r.review.label)).size > 1 ||
      (other.length > 0 && !heads.length && other.length !== rows.length)
    const pending = !running && !conflict && rows.every(r => r.review?.approval)
    if (pending) approvals++
    const target = pending ? rows.find(r => machine(r.review.link)) : null
    const focus = running ?? target ?? (conflict ? null : heads[0]) ?? rows[0]
    const label = running ? '本岗执行中' : conflict ? '状态待核实' : focus.review.label
    const filter = `<button type="button" data-position="${id}" data-focus="${focus.index}" aria-pressed="false">
      <span class="line"><b>${role}</b><span>${rows.length} 张</span></span>
      <span class="position-project">${name}</span><span class="position-state">${label}</span>
    </button>`
    if (!target) return filter
    return `<div class="session position-approval">${filter}
      ${sessionButton(target.review.link,'查看岗位审批')}
      <span class="muted" role="status" data-jump-status></span>
    </div>`
  })
  const help = snapshot.executionConnected !== true ? '业务派工未开启，岗位只做复核。' :
    items.some(i=>i.state==='running') ? '执行状态以当前卡片的工具回执为准。' : '还没有已核实的业务执行。'
  return `<details id="positions" class="panel"${approvals ? ' open' : ''}>
    <summary>岗位会话 · ${groups.size}${approvals ? ' · '+approvals+' 个岗位待审批' : ''}<span>${help}</span></summary>
    <p>选择岗位筛选未结任务，在详情中查看已有会话。忙碌时不追加消息。</p>
    ${approvals ? '<p>'+approvalHelp+'</p>' : ''}
    <div class="position-list">${list.join('')}</div>
  </details>`
}

const duties = new Map(Object.entries({
  clarify:'澄清需求', assign:'待提名执行岗', prepare:'确认待办', correct:'补充交付证据',
  assist:'协助解除阻塞', report:'转交结论', escalate:'上报问题', decide:'裁决问题',
  recheck:'复核恢复条件', return:'确认收到结论', quality:'质量复核', product:'产品复核',
  manager:'项目复核', leader:'负责人复核'
}))
const waits = new Map(Object.entries({
  'await-acceptance':'等待原单正式验收', 'await-source':'等待原单更新', 'await-decision':'等待本人决定',
  'independent-review-required':'等待独立复核岗', 'unknown-blocker':'待核实阻塞原因',
  unregistered:'待登记岗位', occupied:'等待岗位空闲', backoff:'等待复查时间'
}))

const memberPhases = new Map(Object.entries({
  ready:'待岗位核对', device:'设备异常', advisor:'技术协调', manager:'等待裁决',
  'await-source':'等待原单更新', busy:'等待原会话空闲', 'await-proof':'等待核实原单'
}))
const displayLine = (x,limit) => typeof x === 'string' && x.length > 0 && x.length <= limit &&
  x.trim() === x && !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(x)
const positionName = x => displayLine(x,160) && !/[<>]/.test(x)
// A pasted endpoint, operation digest or session UUID is not a display label.
const privateRef = /[a-z][a-z0-9+.-]*:\/\/|\b(?:\d{1,3}\.){3}\d{1,3}\b|[a-f0-9]{64}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/i
const memberText = (x,limit) => displayLine(x,limit) && !privateRef.test(x)
const memberRole = x => positionName(x) && !privateRef.test(x)

function memberStep({workflow,nextRole,deviceReady,seatVerified},duty) {
  const {name,phase,index,work,reason,roles,events} = workflow ?? {}
  if (!memberPhases.has(phase) || !memberText(name,80) || !memberText(work,160) ||
      !memberText(reason,512) || !Array.isArray(roles) || roles.length < 2 || roles.length > 8 ||
      !Array.from(roles).every(memberRole) || new Set(roles).size !== roles.length ||
      !Number.isInteger(index) || index < 0 || index >= roles.length || !Array.isArray(events)) return
  const waiting = ['await-source','busy','await-proof'].includes(phase)
  if (waiting ? nextRole !== null || seatVerified :
      !memberRole(nextRole) || (phase === 'ready' ? nextRole !== roles[index] : roles.includes(nextRole))) return

  // The plan stays on the same step while an exception is handled elsewhere.
  // Only the original card supplies the execution state and navigation target.
  const stage = memberPhases.get(phase)
  const state = !deviceReady || phase === 'device' ? '设备待核实' : seatVerified ? '可领票' : '岗位会话待核实'
  const chain = roles.map((role,i) => i === index ? '<b aria-current="step">'+text(role)+'</b>' : text(role)).join(' → ')
  const recent = events.slice(-3).reverse()
  for (const event of recent) {
    if (!memberText(event?.label,512) || !Number.isSafeInteger(event.at) || event.at < 0 || !valid(event.at)) return
  }
  const history = recent.map(e => '<div>'+stamp(e.at)+' · '+text(e.label)+'</div>').join('')
  return {
    label:waiting ? stage : '流转 · '+text(nextRole)+' · '+state,
    detail:[
      '<b>'+text(name)+'</b> · '+stage,
      '计划成员 · '+chain,
      waiting ? duty : duty+'\n当前责任岗 · '+text(nextRole)+' · '+state,
      text(reason),
      (phase === 'ready' ? '下一步要求' : '原步骤要求')+' · '+text(work),
      '<span class="muted">业务执行仍需原单授权和实际签收。</span>',
      ...(history ? ['<details class="member-log"><summary>最近流转记录</summary>'+history+'</details>'] : [])
    ].join('\n')
  }
}

// A follow-up is display evidence only. Neither the original card nor its
// destination is changed when the optional service reports a different seat.
function positionSteps(snapshot, cards) {
  const result = new Map()
  const name = positionName
  function unique(rows) {
    const index = new Map()
    for (const row of rows) {
      const id = row?.id
      if (name(id)) index.set(id,index.has(id) ? null : row)
    }
    return index
  }
  try {
    const flow = snapshot.positionFlow
    if (snapshot.mode !== 'native' || flow?.schema !== 1 || flow.available === false || !Array.isArray(flow.items) || flow.items.length > 10000) return result
    const observations = unique(flow.items)
    for (const [id,card] of unique(cards)) {
      const item = observations.get(id)
      if (!card || !item || !Number.isSafeInteger(card.version) || card.version <= 0 ||
          !name(card.project) || !['pending','todo','blocked','review'].includes(card.status) ||
          card.paused || card.active || card.busy || card.needsOwner || card.handoffPending ||
          card.blockedBy === 'owner' || card.retryAt > (snapshot.checkedAt ?? snapshot.at ?? Date.now())) continue
      const {version,project,status,reviewRole,step,nextRole,deviceReady,seatVerified} = item
      if (card.version !== version || card.project !== project || card.status !== status ||
          !name(reviewRole) || card.reviewRole != null && card.reviewRole !== reviewRole ||
          typeof deviceReady !== 'boolean' || typeof seatVerified !== 'boolean') continue
      const duty = '跟进岗 · '+text(reviewRole)
      if (step === 'member') {
        const member = memberStep(item,duty)
        if (member) result.set(id,member)
      } else if (nextRole === null && !seatVerified && waits.has(step)) {
        result.set(id,{label:waits.get(step), detail:duty+'\n'+waits.get(step)})
      } else if (name(nextRole) && duties.has(step)) {
        const state = !deviceReady ? '设备待核实' : seatVerified ? '可领票' : '岗位会话待核实'
        result.set(id, {
          label:'流转 · '+text(nextRole)+' · '+state,
          detail:duty+'\n下一岗 · '+text(nextRole)+' · '+duties.get(step)+'\n'+state+'。业务执行仍需原单授权。'
        })
      }
    }
    return result
  } catch { return new Map() }
}

function taskRow({card, state, index, project, priority, review, position, follow, assignment}) {
  const role = review?.pending ? '待签收 · '+review.role : text(card.role,review ? '跟进 · '+review.role : '岗位未知')
  return `<button type="button" class="row" data-index="${index}" data-state="${state}" data-project="${project}"${assignment == null ? '' : ' data-assignment="'+assignment+'"'}
    ${position == null ? '' : 'data-post="'+position+'" '}data-inbox="${card.needsOwner === true ? 'yes' : 'no'}" data-paused="${card.paused === true ? 'yes' : 'no'}" aria-pressed="false">
    <span class="line"><span class="title">${text(card.title,'未提供标题')}</span>${stageBadge(card,state)}</span>
    <span class="line meta"><span>${text(card.project,'项目未知')}</span><span>${role}</span>
      ${follow ? `<span>${follow.label}</span>` : ''}${priority ? `<b>${priority}</b>` : ''}${machine(card.sessionLink)}<code>${text(card.id,'')}</code></span>
  </button>`
}

function eventLabel(type) {
  if (type === 'in_progress') return states.running
  return typeof type === 'string' && Object.hasOwn(states,type) ? states[type] : text(type,'类型未知')
}

function eventRow({card,index,event}) {
  return `<button type="button" class="row event" data-index="${index}" aria-pressed="false">
    <span class="line"><b>${eventLabel(event.type)}</b>${stamp(event.at)}</span>
    <span class="title">${text(card.title,'未提供标题')}</span>
    <span class="decision">${text(event.decision,'未提供结论')}</span>
  </button>`
}

function details({card,state,events,index,checkedAt,priority,review,follow}) {
  const trace = events.map(event => `<li><div class="line"><b>${eventLabel(event.type)}</b>${stamp(event.at)}</div>
    <div class="note">${text(event.decision,'未提供结论')}</div></li>`).join('')
  const reason = card.paused === true ? '暂停原因' : ({
    running:'当前进度', blocked:'阻塞原因', review:'验收内容', done:'完成结果',
    canceled:'取消原因', unverified:'核实原因', todo:'待办说明', pending:'分配说明'
  })[state] || '当前情况'
  return `<article data-index="${index}" hidden>
    <div class="line">${stageBadge(card,state)}<code>${text(card.id,'未提供卡号')}</code></div>
    <h2>${text(card.title,'未提供标题')}</h2>
    <div class="context">${text(card.project,'项目未知')}${review ? '' : ' · '+text(card.role,'岗位未知')}${priority ? ' · '+priority : ''}</div>
    <div class="summary ${state}">
      ${state === 'unverified' && card.paused !== true ? '<strong>缺少活跃会话证据</strong>' : ''}
      <h3>${reason}</h3><div class="note">${text(card.reason)}</div>
      <h3>下一步</h3><div class="note">${card.paused === true ? '等待明确恢复后再核对' : text(card.next)}</div>
      ${follow ? `<h3>岗位流转</h3><div class="note">${follow.detail}</div>` : ''}
      ${card.paused !== true && valid(card.retryAt) ? `<div class="retry">${icon('clock')}${card.retryAt <= checkedAt ? '原定复查已到期' : '下次复查'} ${stamp(card.retryAt)}</div>` : ''}
    </div>
    ${sessionAction(card,state,review)}
    ${fields([
      ['负责人',text(card.owner)],
      ...(review?.pending ? [['候选执行岗',review.role],['岗位固定会话',review.label]] :
        review ? [['执行岗',text(card.role,'待核实')],['跟进岗',review.role],['岗位固定会话',review.label]] : []),
      ...(machine(card.sessionLink) ? [] : [[review ? '执行会话' : '关联会话',has(card.sessionId) ? text(card.sessionId)+' · 设备未核实' : '暂无已核实的会话']]),
      ['派生自',text(card.parent)],['流程模板',text(card.template)]
    ])}
    <h3 class="section">回调记录 <span>${events.length}</span></h3>
    ${trace ? `<ol>${trace}</ol>` : '<p class="muted">暂无回调记录</p>'}
  </article>`
}

function coverageKnown({coverage, at, tracked, authority}, now) {
  if (!coverage || typeof coverage !== 'object' || Array.isArray(coverage)) return false
  const {missingRole, missingScope, missingQuote, ready} = coverage
  return recent(at, now) && [missingRole,missingScope,missingQuote,ready,coverage.tracked].every(count) &&
    coverage.tracked === tracked && missingRole + missingScope + missingQuote + ready === tracked &&
    (!ready || authority === true || authority === undefined)
}

function budgetBasis({coverage}, known) {
  if (coverage == null) return ''
  const {missingRole, missingScope, missingQuote, ready} = coverage
  return `<section class="basis native-line"><h3>预算依据</h3>
    ${known ? `<span>缺岗位 <strong>${missingRole}</strong></span><span>缺授权范围 <strong>${missingScope}</strong></span>
      <span>缺报价 <strong>${missingQuote}</strong></span><span>依据齐全 <strong>${ready}</strong></span>` : '未知'}
  </section>`
}

function budgetDecisions(health, grouped) {
  const {authority, tracked, coverage, scopeChecked, scopeDenied, scopeUnknown, quoteRequested, quoted} = health
  const legacy = !['scopeChecked','scopeDenied','scopeUnknown','quoteRequested'].some(k=>Object.hasOwn(health,k))
  const complete = `<span>完整报价 <strong>${quoted}</strong></span>`
  const unknown = '<span class="muted">许可范围与报价未知</span>'
  const connected = authority === true || !Object.hasOwn(health,'authority')
  if (legacy) return connected ? complete : unknown
  // A legacy provider can receive a quote request before establishing scope.
  // A lost connection can also leave an observed request without a decision.
  if (!grouped || ![scopeChecked,scopeDenied,scopeUnknown,quoteRequested].every(count) ||
      scopeChecked + scopeUnknown + coverage.missingRole !== tracked || scopeDenied > scopeChecked ||
      scopeDenied + scopeUnknown !== coverage.missingScope || quoted !== coverage.ready ||
      quoteRequested > scopeChecked - scopeDenied + scopeUnknown || quoted > quoteRequested) return unknown
  const unresolved = `<span>范围未知 <strong>${scopeUnknown}</strong></span>`
  const requests = `<span>已请求报价 <strong>${quoteRequested}</strong></span>`
  if (!connected) return authority === false ?
    (scopeUnknown ? unresolved : '') + requests + unknown : unknown
  return `<span>范围已判定 <strong>${scopeChecked}</strong></span>
    <span>其中未获许可 <strong>${scopeDenied}</strong></span>${unresolved}${requests}${complete}`
}

function executionNotice(snapshot) {
  return snapshot.executionConnected === true ? '执行接口已接入，开工须逐单授权' : '业务派工未开启'
}

function budgetSummary(snapshot) {
  if (snapshot.mode !== 'native' || (snapshot.budgetHealth == null && snapshot.executionConnected !== true)) return ''
  const health = snapshot.budgetHealth ?? {}
  const { at, tracked, assessed, quoted, sourceCount, windows, cooling, remote, nextCheckAt } = health
  const now = snapshot.checkedAt ?? snapshot.at
  const grouped = coverageKnown(health,now)
  const known = recent(at,now) &&
    [tracked,assessed,quoted,sourceCount,windows,cooling,remote].every(count) &&
    quoted <= assessed && assessed <= tracked && sourceCount <= windows &&
    (!windows || sourceCount > 0) && (!quoted || windows > 0) &&
    (nextCheckAt === null || (count(nextCheckAt) && valid(nextCheckAt)))
  const next = !known || nextCheckAt === null ? '下次复查时间未定' :
    (nextCheckAt <= now ? '复查已到期 ' : '下次复查 ') + stamp(nextCheckAt)
  return `<section class="panel health" aria-label="预算核对">
    <div><h3>额度读数 ${known ? stamp(at) : '未知'}</h3>
      ${known ? `<div class="native-line"><span>实测来源 <strong>${sourceCount}</strong></span>
        <span>有效读数 <strong>${windows}</strong></span><span>退避模型 <strong>${cooling}</strong></span>
        <span>上报预算的远端设备 <strong>${remote}</strong></span></div>` : '请重新核对采集时间和统计数据'}
    </div>
    <div><h3>派工许可 <span class="notice">${executionNotice(snapshot)}</span></h3>
      ${known ? `<div class="native-line"><span>需跟进 <strong>${tracked}</strong></span>
        <span>资源快照覆盖 <strong>${assessed}</strong></span></div>
        <div class="native-line budget-decisions">${budgetDecisions(health,grouped)}</div>
        <div class="muted">${next}</div>
        ${health.authority===false ? '<p class="notice">未收到预算岗的核价凭据。余额只供查看，暂不能预占。</p>' : ''}` : '预算核对结果未知'}
    </div>
    ${budgetBasis(health,grouped)}
  </section>`
}

function modelCatalog({ at, checkedAt, budgetHealth, mode }) {
  const catalog = budgetHealth?.catalog
  if (mode !== 'native' || catalog == null) return ''
  const now = checkedAt ?? at
  const unknown = '<section class="catalog panel"><h3>模型目录 未知</h3><p class="muted">未取得有效的目录快照</p></section>'
  if (!recent(catalog.at,now) || !Array.isArray(catalog.sources) || !count(catalog.failed)) return unknown
  const named = row => typeof row?.id === 'string' && row.id.trim() !== ''
  const sources = new Map()
  for (const row of catalog.sources) {
    if (!named(row) || !Array.isArray(row.models)) return unknown
    const key = row.id.trim()
    if (!sources.has(key)) sources.set(key,{ label:row.label, models:new Map() })
    const {models} = sources.get(key)
    for (const model of row.models) {
      if (!named(model)) return unknown
      const id = model.id.trim()
      const prior = models.get(id)
      const {multiplier, retryAt} = model
      // Only consistent rates may be displayed. A shorter delay cannot release a cooldown.
      models.set(id,{
        multiplier: Number.isFinite(multiplier) && multiplier >= 0 && (!prior || prior.multiplier === multiplier)
          ? multiplier : null,
        retryAt: Math.max(prior?.retryAt ?? 0, count(retryAt) && valid(retryAt) ? retryAt : 0)
      })
    }
  }
  let total = 0
  const rows = Array.from(sources.values(), ({label,models}) => {
    total += models.size
    const items = Array.from(models, ([id, {multiplier,retryAt}]) =>
      `<li><span>${text(id)}</span><span>${multiplier == null ? '倍率未知' : multiplier+'×'}</span>
        ${retryAt > now ? `<span class="cooldown">冷却至 ${stamp(retryAt)}</span>` : ''}</li>`)
    return `<details><summary>${text(label,'来源未命名')} <span class="muted">${models.size} 个模型</span></summary>
      <ul>${items.join('')}</ul></details>`
  })
  const totals = !sources.size && catalog.failed ? '未知' : sources.size+' 个来源 · '+total+' 个模型条目'
  return `<details class="catalog panel"><summary>模型目录 <span class="muted">${totals}</span>
    ${catalog.failed ? `<span class="cooldown">${catalog.failed} 个来源采集失败</span>` : ''}</summary>
    <p class="muted">仅作目录，派工前还需核实额度、授权和设备。采集于 ${stamp(catalog.at)}</p>
    ${rows.join('')}
  </details>`
}

function resourcePanels(snapshot) {
  const devices = list(snapshot.devices)
  const pools = new Map()
  for (const p of list(snapshot.pools)) {
    const key = has(p.id) ? p.id : Symbol()
    if (!pools.has(key)) pools.set(key, [])
    pools.get(key).push(p)
  }
  const amount = (value, unit) => Number.isFinite(value) ? text(value) + (has(unit) ? ' ' + text(unit) : '') : '未提供'
  const deviceRows = devices.map(d => {
    const status = d.online === true ? badge('在线','running') : d.online === false ? badge('离线') : badge('状态未知')
    return `<article><div class="line"><b>${text(d.id,'未提供设备名')}</b>${status}</div>
      ${fields([['当前并发',text(d.active)],['并发上限',text(d.capacity)],
        ['处理器占用',amount(d.cpuPercent,'%')],['可用内存',amount(d.availableMemoryMiB,'MiB')],
        ['可用磁盘',amount(d.freeDiskMiB,'MiB')]])}</article>`
  })
  function windowRow(p) {
    const at = snapshot.checkedAt ?? snapshot.at
    const known = valid(at)
    const stale = known && valid(p.validUntil) && p.validUntil <= at
    const wait = known && valid(p.retryAt) && p.retryAt > at
    const tags = [stale && badge('已过期','blocked'), wait && badge('退避中','review')].filter(Boolean)
    if (!tags.length) tags.push(known && valid(p.validUntil) ? badge('有效期内') : badge('时效未知'))
    return `<div class="line"><b>${text(p.window,'额度窗口')}</b>${tags.join('')}</div>
      ${fields([...(valid(p.sampledAt) ? [['采集时间',stamp(p.sampledAt)]] : []),
        [stale ? '历史读数' : '记录剩余',amount(stale ? p.lastRemaining ?? p.remaining : p.remaining,p.unit)],['已预留',text(p.reserved)],['有效至',stamp(p.validUntil)],
        ...(valid(p.retryAt) ? [['复查时间',stamp(p.retryAt)]] : [])])}`
  }
  const poolRows = Array.from(pools.values(), windows =>
    `<article><h3>${text(windows[0].label ?? windows[0].id, '未提供额度池名称')}</h3>${windows.map(windowRow).join('')}</article>`)
  return `<section id="resources" class="grid" hidden>
    ${budgetSummary(snapshot)}
    ${modelCatalog(snapshot)}
    <section class="panel"><h2 class="resource-title">${icon('device')} 设备 <span>${devices.length}</span></h2>
      ${deviceRows.join('') || '<p class="empty">暂无设备记录</p>'}</section>
    <section class="panel"><h2 class="resource-title">${icon('resources')} 额度池 <span>${pools.size}</span></h2>
      ${poolRows.join('') || '<p class="empty">暂无额度记录</p>'}</section>
  </section>`
}

const count = n => Number.isSafeInteger(n) && n >= 0
const recent = (at, now) => count(at) && count(now) && valid(now) && at <= now && now-at < 300000

function handoverSummary({ handover, checkedAt, at }) {
  if (handover == null) return ''
  const { complete, peers, pages, listed, candidates, matched, absent, shared, checked } = handover
  const fresh = recent(handover.at, checkedAt ?? at)
  const { reason, rosterKnown, remotePeers, onlinePeers, scannedPeers } = handover
  const legacy = [reason,rosterKnown,remotePeers,onlinePeers,scannedPeers].every(v => v === undefined)
  const roster = fresh && rosterKnown === true &&
    [remotePeers,onlinePeers,peers,scannedPeers].every(count) &&
    remotePeers >= onlinePeers && onlinePeers >= peers && peers >= scannedPeers &&
    (complete === true && reason === 'complete' && scannedPeers === peers ||
      complete === false && (reason === 'scanIncomplete' || reason === 'noEligible' && peers === 0))
  const devices = roster ? `<span>远端名册 ${remotePeers} · 在线 ${onlinePeers} · 可核目录 ${peers} · 已扫描 ${scannedPeers}</span>` : ''
  const known = fresh && (legacy || roster) && complete === true &&
    [peers,pages,listed,candidates,matched,absent,shared,checked].every(count) &&
    matched+absent+shared === candidates && checked <= matched && matched <= listed &&
    (!candidates || (peers > 0 && pages > 0))
  const ratio = (part, total) => !known ? '未知' : total ? part + ' / ' + total : '0'
  const {matchPeers,listOnlyPeers,cold,unregistered,unknown} = handover
  const detailed = known && [matchPeers,listOnlyPeers,cold,unregistered,unknown].every(count) &&
    matchPeers + listOnlyPeers === peers && cold + unregistered + unknown + checked === matched &&
    (matchPeers > 0 || !checked && !cold && !unregistered)
  const coverage = !detailed ? '' : `
    <span>支持队列核对 ${matchPeers} · 仅支持目录 ${listOnlyPeers}</span>
    <span>未加载 ${cold} · 未登记 ${unregistered} · 队列未知 ${unknown}</span>
    ${absent ? '<span class="notice">目录未命中不代表会话不存在，需核对原设备的工作区登记和归档状态</span>' : ''}`
  const notes = new Map([
    ['devicesFailed','设备列表读取失败，在线数量待核'], ['rosterRejected','设备列表校验失败，在线数量待核'],
    ['rosterChanged','设备列表已变化，等待重查'], ['readerUnavailable','等待跨机只读连接'],
    ['noCandidates','本轮没有待核对的会话'], ['localOnly','本轮只核对本机'],
    ['sourceUnavailable','原会话索引待核']
  ])
  const note = !fresh ? '请重新核对采集时间' : roster && reason === 'noEligible' ?
    '没有可核目录的远端' : notes.get(reason) ?? (complete !== true ? '目录核对未完成' : '统计待复核')
  return `<section class="handover native-line" aria-label="会话核对">
    <b>目录匹配 ${ratio(matched,candidates)}</b><b>队列可核 ${ratio(checked,matched)}</b>
    ${devices}
    ${known ? `<span>未找到 ${absent} · 重复关联 ${shared}</span>
      <span class="scan">${legacy ? peers+' 台设备 · ' : ''}${pages} 页 · ${listed} 条记录</span>${stamp(handover.at)}${coverage}`
      : `<span class="notice">${note}</span>`}
  </section>`
}

function nativeSummary(snapshot, inbox) {
  const part = (n, total) => count(total) && count(n) && n <= total ? n : '未知'
  const { subscriptionCount, flowCount, flowWaiting, flowMissing, automation } = snapshot
  const tracking = count(subscriptionCount) ? '已登记 ' + subscriptionCount + ' 张原单' : '登记数未知'
  const flows = count(flowCount) ? '原生流程 ' + flowCount + ' 条' : '原生流程数未知'
  const rules = count(automation?.total) ? '旧规则 ' + automation.total + ' 条' : '旧规则数未知'
  const enabled = part(automation?.enabled, automation?.total)
  const enabledText = enabled === '未知' ? '启用数未知' : '启用 ' + enabled + ' 条'
  return `<section class="native" aria-label="原生跟进概览">
    <div>
      <div class="native-line"><b>${tracking} · ${snapshot.executionConnected === true ? '逐单核验' : '只读跟进'}</b><span class="notice">${executionNotice(snapshot)}</span></div>
      <div class="native-line"><span>${flows}</span><span>流程等待 ${part(flowWaiting,flowCount)}</span>
        <span>缺报告 ${part(flowMissing,flowCount)}</span><strong>本人待确认 ${inbox}</strong></div>
    </div>
    <div class="origin">
      <div class="native-line"><span>迁入源采集 ${stamp(snapshot.importedAt)}</span>
        <span>旧规则核对 ${stamp(automation?.checkedAt)}</span></div>
      <div class="native-line"><span>${rules} · ${enabledText}（仅迁入时）</span></div>
    </div>
    ${handoverSummary(snapshot)}
  </section>`
}

function latest(a,b) {
  if (!valid(a.at)) return valid(b.at) ? 1 : 0
  return valid(b.at) ? b.at - a.at : -1
}

function personalFilter(items, tasks) {
  if (!tasks) return ''
  try {
    const keys = items.map(({card:{project,role,owner}}) => ({project,role,
      owner: typeof owner === 'string' && owner.trim() === owner && owner ? owner : null}))
    const groups = tasks.groups(structuredClone(keys))
    const index = new Map()
    const options = groups.map((rows,id) => {
      const first = keys[rows[0]]
      if (!Array.isArray(rows) || !first || !has(first.project) || !has(first.role)) throw Error()
      for (const i of rows) {
        const key = keys[i]
        if (!Number.isInteger(i) || index.has(i) || key.project !== first.project ||
            key.role !== first.role || key.owner !== first.owner) throw Error()
        index.set(i,id)
      }
      return `<option value="${id}">${text(first.project)} · ${text(first.role)} · ${text(first.owner,'未指定')}（${rows.length}）</option>`
    })
    if (!options.length) return ''
    for (const [i,id] of index) items[i].assignment = id
    return `<select id="assignment" aria-label="按项目、岗位和负责人筛选"><option value="">全部岗位和负责人</option>${options.join('')}</select>`
  } catch { return '' }
}

export function renderBoard(snapshot = {}, tasks) {
  snapshot ??= {}
  const checkedAt = snapshot.checkedAt ?? snapshot.at
  const projects = new Map()
  const cards = list(snapshot.cards)
  const steps = positionSteps(snapshot,cards)
  const items = cards.map((card,index) => {
    const name = has(card.project) ? String(card.project) : ''
    if (!projects.has(name)) projects.set(name,projects.size)
    const priority = text(has(card.priorityLabel) ? card.priorityLabel : card.priority, '')
    const state = stateOf(card,checkedAt)
    return {card, index, priority, checkedAt, project:projects.get(name), state, review:reviewInfo(card,state),
      follow:steps.get(card.id), events:list(card.events).sort(latest)}
  })
  const events = items.flatMap(({card,index,events}) => events.map(event => ({card,index,event})))
    .sort((a,b) => latest(a.event,b.event))
  const inbox = items.filter(({card}) => card.needsOwner === true).length
  const views = [['board','工作台'],['inbox','收件箱'],['trace','流程追踪'],['resources','资源']]
  const native = snapshot.mode === 'native'
  const mode = new Map([['native','原生模式'],['shadow','影子模式'],['live','运行快照'],['demo','演示数据']]).get(snapshot.mode) || '模式未知'
  const age = valid(snapshot.at) && valid(snapshot.checkedAt) && snapshot.checkedAt >= snapshot.at
    ? ' · 读取时距采集 ' + Math.floor((snapshot.checkedAt - snapshot.at) / 60000) + ' 分钟' : ''
  const metrics = [['all','全部任务'],['running','执行中'],['blocked','阻塞'],['review','待验收']]
  return `<!doctype html>
<html lang="zh-CN"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; base-uri 'none'; form-action 'none'">
<title>工作看板</title><style>${styles}</style></head>
<body><header><div class="wrap">
  <div class="head"><span class="mark">${icon('board')}</span><h1>工作看板</h1><span class="mode">${mode}</span>
    <span class="date">${native ? '本次核对 ' + stamp(snapshot.at) : '快照 · ' + stamp(snapshot.at) + age}</span></div>
  <nav aria-label="视图">${views.map(([key,name]) => `<button data-view="${key}" aria-pressed="${key==='board'}">
    ${icon(key)}${name}${key==='inbox' ? `<small>${inbox}</small>` : ''}</button>`).join('')}</nav>
</div></header>
<main class="wrap">
  ${native ? nativeSummary(snapshot, inbox) : Number.isSafeInteger(snapshot.flowCount) ? `<p class="muted">已接入流程摘要 ${snapshot.flowCount} 条 · 按卡片证据核实执行</p>` : ''}
  ${snapshot.mode === 'shadow' && Number.isSafeInteger(snapshot.subscriptionCount) ? `<p class="muted">拟跟进 ${snapshot.subscriptionCount} 张卡 · 仅对照，未派发</p>` : ''}
  <section id="metrics" aria-label="全部任务概览">${metrics.map(([state,label]) => `<button class="${state}" data-filter="${state}" aria-pressed="${state==='all'}">
    <span>${icon(state)}${label}</span><strong>${state==='all' ? items.length : items.filter(i=>i.state===state).length}</strong></button>`).join('')}</section>
  ${native ? positionIndex(items,snapshot) : ''}
  <div id="work" class="grid">
    <section class="panel results"><div class="tools">
      <div class="line"><h2><span id="heading">任务列表</span> <span id="count" aria-live="polite">${items.length}</span></h2>
        <button id="clear" type="button" disabled>清除筛选</button></div>
      <div class="filters">
        <label>${icon('search')}<input type="search" id="query" placeholder="搜索标题、卡号、负责人或设备" aria-label="搜索"></label>
        ${personalFilter(items,tasks)}
        <select id="project" aria-label="按项目筛选"><option value="">全部项目</option>${Array.from(projects,([name,id])=>`<option value="${id}">${text(name,'项目未知')}</option>`).join('')}</select>
        <select id="status" aria-label="按状态筛选"><option value="all">全部状态</option>${items.some(i => i.card.paused === true) ? '<option value="paused">已暂停</option>' : ''}${Object.entries(states).map(([k,v])=>`<option value="${k}">${v}</option>`).join('')}</select>
      </div></div>
      <div id="rows">${items.map(taskRow).join('')}</div>
      <div id="events" hidden>${events.map(eventRow).join('')}</div>
      <p id="empty" class="empty" hidden></p>
    </section>
    <aside id="aside" class="panel" aria-label="任务详情">
      <div id="detail"><div class="detail-head"><b>任务详情</b><button id="close" aria-label="关闭详情">${icon('close')}</button></div>
        <p class="empty" id="hint">选择任务查看详情</p>${items.map(details).join('')}</div>
    </aside>
  </div>
  ${resourcePanels(snapshot)}
</main>
<dialog id="sheet" class="panel" aria-label="任务详情"></dialog>
<script>${client}</script></body></html>`
}

// All controls operate on this snapshot; no background polling or workflow actions.
const client = String.raw`
const el = id => document.getElementById(id)
const tabs = [...document.querySelectorAll('nav button')]
const metrics = [...el('metrics').children]
const rows = [...el('rows').children]
const events = [...el('events').children]
const details = [...el('detail').querySelectorAll('article')]
const positions = el('positions')
const posts = positions ? [...positions.querySelectorAll('button[data-position]')] : []
let position = ''
const query = el('query')
const statusFilter = el('status')
const project = el('project')
const assignment = el('assignment')
const compact = window.matchMedia('(max-width: 860px)')
const sheet = el('sheet')
let view = 'board'
let current = null
let jumping
let hostOrigin
function restoreSelection(ref, saved) {
  if (!saved || !['board','inbox','trace'].includes(saved.view)) return
  const matches = details.filter(d => d.querySelector('.open-session')?.dataset.sessionRef === ref)
  if (matches.length !== 1) return
  const item = matches[0]
  const option = [...project.options].find(o => o.textContent === saved.project)
  const tab = tabs.find(t => t.dataset.view === saved.view)
  if (!tab || !option || ![...statusFilter.options].some(o => o.value === saved.status)) return
  tab.click()
  position = ''
  project.value = option.value
  statusFilter.value = saved.status
  query.value = saved.query
  refresh()
  const list = view === 'trace' ? events : rows
  const row = list.find(r => !r.hidden && r.dataset.index === item.dataset.index)
  if (!row) { resetFilters(); return }
  select(row, true)
  row.scrollIntoView({block:'nearest'})
}
function finishJump(message) {
  if (!jumping) return
  clearTimeout(jumping.timeout)
  jumping.status.textContent = message || jumping.hint
  jumping.status.classList.toggle('warning', !!message)
  jumping.button.firstChild.nodeValue = jumping.label
  jumping.button.removeAttribute('aria-busy')
  jumping = null
}
function cancelJump() {
  if (!jumping) return
  parent.postMessage({type:'company:cancel',ref:jumping.ref},'*')
  finishJump()
}
window.addEventListener('message', event => {
  if (event.source !== parent || parent === window) return
  const data = event.data
  if (data?.type === 'company:theme' && ['light','dark'].includes(data.theme)) {
    hostOrigin = event.origin
    document.documentElement.dataset.theme = data.theme
  }
  if (data?.type === 'company:restore' && event.origin === hostOrigin) restoreSelection(data.ref, data.selection)
  if (jumping && data?.type === 'company:result' && data.ref === jumping.ref) {
    finishJump(data.message)
  } else if (data?.type === 'company:result' && data.message && current) {
    const action = details[current.dataset.index].querySelector('.open-session')
    if (action?.dataset.sessionRef === data.ref) {
      const status = action.closest('.session').querySelector('[data-jump-status]')
      status.classList.add('warning')
      status.textContent = data.message
    }
  }
})
for (const button of document.querySelectorAll('.open-session')) {
  button.addEventListener('click', event => {
    if (!event.isTrusted) return
    if (jumping) { if (button === jumping.button) cancelJump(); return }
    const status = button.closest('.session').querySelector('[data-jump-status]')
    const hint = status.dataset.hint ??= status.textContent
    if (parent === window) {
      status.textContent = '请从 DSH 的一人公司看板打开会话'
      return
    }
    const ref = button.dataset.sessionRef
    const label = button.firstChild.nodeValue
    button.firstChild.nodeValue = '取消打开'
    button.setAttribute('aria-busy','true')
    status.classList.remove('warning')
    status.textContent = '正在核对设备、工作区和会话…'
    jumping = {button,ref,status,label,hint,timeout:setTimeout(() => {
      cancelJump()
      status.textContent = '连接超时，请检查设备后重试'
      status.classList.add('warning')
    },90000)}
    const selection = hostOrigin && hostOrigin !== 'null' ? {
      view, status:statusFilter.value, project:project.selectedOptions[0].textContent, query:query.value
    } : null
    parent.postMessage({type:'company:session',ref,selection},selection ? hostOrigin : '*')
  })
}

const format = new Intl.DateTimeFormat('zh-CN', {
  year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'
})
for (const time of document.querySelectorAll('time')) {
  time.textContent = format.format(new Date(time.dateTime))
}
const terms = details.map(d => d.textContent.toLowerCase())
function select(row, open = false) {
  if (row !== current) cancelJump()
  current?.setAttribute('aria-pressed','false')
  if (current) details[current.dataset.index].hidden = true
  current = row
  el('hint').hidden = !!row
  if (!row) return
  row.setAttribute('aria-pressed','true')
  details[row.dataset.index].hidden = false
  el('aside').scrollTop = 0
  if (open && compact.matches) {
    sheet.append(el('detail'))
    sheet.showModal()
    sheet.scrollTop = 0
  }
}

function refresh() {
  const trace = view === 'trace'
  const inbox = view === 'inbox'
  const term = query.value.trim().toLowerCase()
  const state = statusFilter.value
  for (const post of posts) post.setAttribute('aria-pressed',post.dataset.position === position)
  const filtered = !!assignment?.value || position !== '' || !!term || project.value !== '' || state !== 'all'
  const duty = posts.find(post=>post.dataset.position === position)
  el('heading').textContent = trace ? '回调时间线' : inbox ? '待本人处理' :
    duty ? duty.querySelector('b').textContent + ' · 任务' : '任务列表'
  el('clear').disabled = !filtered
  el('rows').hidden = trace
  el('events').hidden = !trace
  for (const button of metrics) button.setAttribute('aria-pressed',button.dataset.filter === state)
  for (const row of rows) {
    row.hidden = (assignment?.value && row.dataset.assignment !== assignment.value) || (position !== '' && row.dataset.post !== position) || (inbox && row.dataset.inbox !== 'yes') ||
      (project.value !== '' && row.dataset.project !== project.value) ||
      (state === 'paused' ? row.dataset.paused !== 'yes' : state !== 'all' && row.dataset.state !== state) ||
      (term !== '' && !terms[row.dataset.index].includes(term))
  }
  if (trace) for (const event of events) event.hidden = rows[event.dataset.index].hidden
  const visible = (trace ? events : rows).filter(row => !row.hidden)
  el('count').textContent = visible.length
  el('empty').hidden = visible.length > 0
  el('empty').textContent = filtered ? '没有匹配的记录，请调整筛选条件。' :
    trace ? '暂无回调记录' : inbox ? '暂无需要本人处理的任务' : '暂无任务记录'
  if (!visible.includes(current)) select(visible[0])
}

for (const item of [...events,...rows]) item.addEventListener('click',() => select(item,true))
for (const post of posts) post.addEventListener('click', () => {
  if (position === post.dataset.position) return resetFilters()
  const row = rows[Number(post.dataset.focus)]
  if (!row || row.dataset.post !== post.dataset.position) return
  if (assignment) assignment.value = ''
  position = post.dataset.position
  project.value = row.dataset.project
  statusFilter.value = 'all'
  query.value = ''
  refresh()
  select(row,true)
  if (!compact.matches) row.scrollIntoView({block:'nearest'})
})
function resetFilters() {
  if (assignment) assignment.value = ''
  position = ''
  query.value = project.value = ''
  statusFilter.value = 'all'
  refresh()
}
for (const tab of tabs) tab.addEventListener('click', () => {
  if (tab.dataset.view === view) return
  cancelJump()
  view = tab.dataset.view
  for (const button of tabs) button.setAttribute('aria-pressed',tab === button)
  if (positions) positions.hidden = view !== 'board'
  el('metrics').hidden = view !== 'board'
  el('work').hidden = view === 'resources'
  el('resources').hidden = view !== 'resources'
  if (view !== 'resources') resetFilters()
})
for (const button of metrics) button.addEventListener('click', () => {
  statusFilter.value = button.dataset.filter
  if (statusFilter.value === 'all') resetFilters()
  else refresh()
})
query.addEventListener('input',refresh)
assignment?.addEventListener('change', () => {
  position = ''
  project.value = ''
  refresh()
})
project.addEventListener('change',() => { if (assignment) assignment.value = ''; position = ''; refresh() })
statusFilter.addEventListener('change',refresh)
el('clear').addEventListener('click',resetFilters)
el('close').addEventListener('click',() => sheet.close())
sheet.addEventListener('close',() => {cancelJump();el('aside').append(el('detail'))})
compact.addEventListener('change',() => { if (sheet.open && !compact.matches) sheet.close() })
refresh()
`

const styles = `
:root{--ink:#162c38;--muted:#5a6d78;--line:#e2e8eb;--mint:#006753;--tint:#e8f7f1;--paper:#fff;--wash:#f3f6f7}
*{box-sizing:border-box}
[hidden]{display:none!important}
body{margin:0;background:var(--wash);color:var(--ink);font:14px/1.55 system-ui,-apple-system,"PingFang SC","Microsoft Yahei",sans-serif;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
button,input,select{color:inherit;font:inherit;min-width:0}
button,select{cursor:pointer}
button{border:0;background:transparent;padding:0}
button:disabled{color:var(--muted);opacity:.72;cursor:default}
button:focus-visible,input:focus-visible,select:focus-visible{outline:3px solid #278675;outline-offset:-3px}
svg{fill:none;stroke:currentColor;stroke-width:1.9;stroke-linecap:round;stroke-linejoin:round;flex-shrink:0}
h1,h2,h3,p,ol,dl,dd{margin:0}
h1{font-size:21px;letter-spacing:.03em}
h2{font-size:17px;line-height:1.46}
h3{font-size:13px}
code,time,.muted,.meta,.context,.decision,dt,.date{color:var(--muted);font-size:13px}
code{font:12px/1.5 ui-monospace,"SFMono-Regular",monospace}
.wrap{width:min(1180px,94%);margin:auto}
header{background:var(--paper);border-bottom:1px solid var(--line)}
.head,.line,.mark,nav,nav button,.detail-head,.retry,.resource-title,.badge,#metrics span{display:flex;align-items:center;gap:10px;min-width:0}
.head{padding:21px 0 10px}
.mark{background:var(--mint);width:34px;height:34px;border-radius:10px;justify-content:center;color:white}
.mark svg{width:21px;height:21px}
.mode,small,#count,.resource-title span,.section span{display:inline-block;font-size:12px;font-weight:600;color:var(--muted);background:var(--wash);padding:2px 8px;border-radius:8px;vertical-align:middle}
.date{margin-left:auto}
nav{gap:30px}
nav button{font-weight:600;color:var(--muted);padding:15px 3px 13px;border-bottom:3px solid transparent;gap:7px}
nav button[aria-pressed=true]{color:var(--mint);border-color:currentColor}
small{color:var(--mint);background:var(--tint);border-radius:99px}
main{padding:22px 0 40px}
.native{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));align-items:center;gap:12px 20px;margin:0 0 16px;padding:12px 16px;border:1px solid var(--line);border-radius:14px;background:var(--paper);font-size:13px}
.native-line{display:flex;align-items:center;flex-wrap:wrap;gap:3px 14px;min-width:0}
.native-line+.native-line{margin-top:4px}
.native b{font-size:14px;color:var(--mint)}
.native strong{border-left:1px solid var(--line);padding-left:14px}
.notice{display:inline-block;background:var(--wash);font-size:12px;border-radius:6px;padding:2px 7px}
.origin{color:var(--muted);border-left:1px solid var(--line);padding-left:20px}
.origin,.origin time{font-size:12px}
.handover{grid-column:1/-1;border-top:1px solid var(--line);padding-top:8px;color:var(--muted)}
.handover .scan{margin-left:auto}
.handover time{font-size:inherit}
#positions{margin:0 0 18px;padding:0 18px}
#positions summary{cursor:pointer;line-height:1.6;font-weight:650;padding:12px 0}
#positions summary span,#positions p,.position-project{color:var(--muted);font-size:13px;font-weight:400}
#positions summary span{margin-left:14px}
.position-list{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,180px),1fr));gap:10px;padding:12px 0 16px}
.position-list button[data-position]{display:grid;min-width:0;gap:4px;border-radius:10px;padding:12px;background:var(--wash);border:1px solid var(--line);text-align:left;overflow-wrap:anywhere}
.position-list button[aria-pressed=true],.position-list button[data-position]:hover{background:var(--tint);border-color:var(--mint)}
.position-list .position-approval{display:grid;align-content:start;gap:5px;min-width:0;margin:0;padding:0;border:0}
.position-approval [data-jump-status]:empty{display:none}
.position-list .line span{color:var(--muted);font-size:13px;flex-shrink:0}
.position-state{font-size:13px;color:var(--mint);font-weight:600}
@media(max-width:620px){#positions{padding:0 12px}#positions summary span{display:block;margin:4px 0 0}.position-list{grid-template-columns:repeat(2,minmax(0,1fr))}.position-list button[data-position]{padding:9px}.position-list>:only-child{grid-column:1/-1}}
#metrics{display:grid;grid-template-columns:repeat(4,1fr);gap:14px;margin-bottom:20px}
.panel,#metrics button{background:var(--paper);border:1px solid var(--line);border-radius:15px;box-shadow:0 2px 4px #0c344004}
#metrics button{text-align:left;padding:16px 19px;border-top:3px solid transparent;background-clip:padding-box}
#metrics button[aria-pressed=true]{border-color:var(--mint);border-width:1px;box-shadow:inset 0 0 0 1px var(--mint);padding-top:18px}
#metrics span{font-size:14px;color:var(--muted);font-weight:600}
#metrics svg{color:var(--tone,var(--mint))}
#metrics strong{display:block;color:var(--tone,var(--ink));font-size:32px;line-height:1.2;margin-top:6px}
.grid{display:grid;grid-template-columns:minmax(0,1.55fr) minmax(330px,1fr);gap:20px;align-items:start}
.panel{min-width:0}
.line{justify-content:space-between}
.tools{padding:18px 20px 16px}
#clear{font-size:13px}
#clear:enabled{color:var(--mint);font-weight:600}
.filters #assignment{grid-column:1/-1}
.filters{display:grid;grid-template-columns:1.75fr 1fr 1fr;gap:9px;margin-top:14px}
.filters label{position:relative;min-width:0}
.filters svg{position:absolute;top:11px;left:11px;color:var(--muted)}
input,select{border-radius:9px;border:1px solid #d8e0e4;height:40px;background:var(--paper);padding:0 8px;font-size:13px;width:100%;text-overflow:ellipsis}
input{padding-left:36px}
.row{width:100%;display:block;text-align:left;padding:17px 20px;border-top:1px solid var(--line)}
.row:last-of-type{border-radius:0 0 14px 14px}
.row .line{align-items:flex-start}
.title{font-weight:650;font-size:15px}
.meta{margin-top:7px;justify-content:start;align-items:baseline;gap:12px;flex-wrap:wrap;row-gap:4px}
.meta code{margin-left:auto}
.meta b{font-size:12px}
.badge{display:inline-flex;color:var(--tone,var(--muted));background:var(--bg,var(--wash));border-radius:7px;font-size:12px;padding:3px 9px;font-weight:650;flex-shrink:0;gap:5px}
.badge:before{content:"";height:6px;width:6px;border-radius:50%;background:currentColor}
.running{--tone:#00705a;--bg:#e6f7ef}
.paused{--tone:#586776;--bg:#edf1f5}
.blocked{--tone:#a14a17;--bg:#fff1e4}
.review{--tone:#4a53a1;--bg:#eeefff}
.unverified{--tone:#94571b;--bg:#fff7d7}
.done{--tone:#356879;--bg:#edf4f8}
aside{position:sticky;top:14px;max-height:calc(100dvh - 28px);overflow:auto}
.detail-head{justify-content:space-between;border-bottom:1px solid var(--line);background:var(--paper);padding:16px 21px;font-size:15px}
#close{display:none}
article{padding:20px 21px}
article h2{margin:12px 0 5px;font-size:19px}
.summary{background:var(--wash);border-radius:11px;padding:14px 16px;margin:18px 0}
.summary h3{color:var(--muted);margin-bottom:3px}
.summary h3:not(:first-child){margin-top:13px}
.summary strong,.summary.blocked h3:first-child{color:var(--tone)}
.note{white-space:pre-wrap}
.note [aria-current=step]{color:var(--mint);background:var(--tint);padding:1px 5px;border-radius:5px}
.member-log{white-space:normal;font-size:13px}
.member-log summary{cursor:pointer;color:var(--mint);font-weight:600}
.member-log div{margin-top:6px}
.retry{margin-top:12px;gap:6px;flex-wrap:wrap;color:var(--muted);font-size:12px}
.retry svg{width:15px}
dl{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:10px 20px;align-items:baseline}
.section{padding:16px 0;border-top:1px solid var(--line);margin-top:18px;font-size:15px}
ol{list-style:none;padding:0 0 0 5px}
ol li{position:relative;border-left:1px solid #c9deda;padding:0 0 17px 17px}
ol li:last-child{border-color:transparent;padding-bottom:0}
ol li:before{width:8px;height:8px;position:absolute;left:-4.5px;top:7px;background:var(--mint);border-radius:50%;content:""}
li .note,.decision{margin-top:5px;color:var(--muted)}
.event b,li b{color:var(--mint)}
.event .title,.decision{display:block}
.event .line{margin-bottom:5px}
.empty{text-align:center;padding:40px 14px;color:var(--muted)}
#resources{grid-template-columns:repeat(2,minmax(0,1fr))}
.health{grid-column:1/-1;display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;padding:14px 20px}
.health>div+div{border-left:1px solid var(--line);padding-left:20px}
.health h3{display:flex;align-items:center;gap:4px 12px;flex-wrap:wrap;margin-bottom:6px;font-size:15px}
.health time,.health .notice{color:var(--muted);font-weight:400}
.health strong{color:var(--mint);font-size:16px}
.health .muted{margin-top:4px}
.budget-decisions{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,8.5em),1fr))}
.budget-decisions>.muted{grid-column:1/-1}
.basis{grid-column:1/-1;border-top:1px solid var(--line);padding-top:9px}
.health .basis h3{margin:0}
.catalog{grid-column:1/-1;padding:0 clamp(14px,3vw,20px)}
.catalog h3{padding-top:12px;font-size:15px}
.catalog summary{cursor:pointer;font-weight:600;padding:12px 0;font-size:15px}
.catalog summary::marker{color:var(--mint)}
.catalog summary span{font-weight:400;margin-left:6px;display:inline-block;max-width:calc(100% - 6px)}
.catalog summary:focus-visible{outline:2px solid var(--mint);outline-offset:-2px}
@media(max-width:480px){.catalog summary .cooldown{display:block;margin:4px 0 0 1.25em}}
.catalog p{padding-bottom:12px}
.catalog details{border-top:1px solid var(--line)}
.catalog ul{list-style:none;padding:0;margin:0 0 10px}
.catalog li{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,30%);gap:4px 12px;padding:7px 10px}
.catalog li:nth-child(odd){background:var(--wash);border-radius:7px}
.catalog li span:nth-child(2){text-align:right}
.catalog .cooldown{grid-column:1/-1;color:#96521b;color:light-dark(#96521b,#ffb581);font-size:13px}
.catalog .cooldown time{color:inherit}
.resource-title{padding:18px 21px}
.resource-title svg{color:var(--mint)}
#resources article{border-top:1px solid var(--line)}
#resources .line{flex-wrap:wrap;margin-bottom:13px}
#resources b{margin-right:auto;font-size:16px}
#resources dd{text-align:right}
@media(hover:hover){.row:hover,#metrics button:hover{background:#f7fbfa}}
@media(min-width:861px){.row[aria-pressed=true]{box-shadow:inset 4px 0 var(--mint);background:#eff9f5}}
@media(max-width:860px){
  .native{grid-template-columns:minmax(0,1fr);gap:7px}
  .origin{border-left:0;border-top:1px solid var(--line);padding:6px 0 0}
  .handover .scan{margin-left:0}
  #work,#resources{grid-template-columns:minmax(0,1fr)}
  .health{grid-template-columns:minmax(0,1fr);padding:12px 15px;font-size:13px}
  .health>div+div{border:0;border-top:1px solid var(--line);padding:10px 0 0}
  aside{display:none}
  body:has(dialog[open]){overflow:hidden}
  #sheet{margin:auto auto 0;color:var(--ink);width:min(100%,610px);max-width:100%;padding:0 0 env(safe-area-inset-bottom);max-height:91dvh;border-radius:20px 20px 0 0;overscroll-behavior:contain}
  #sheet::backdrop{background:#0f233c66}
  .detail-head{position:sticky;top:0;z-index:1;padding:8px 14px 8px 18px}
  #close{display:grid;place-items:center;width:40px;height:40px;border-radius:50%;background:var(--wash)}
}
@media(max-width:620px){
  .wrap{width:calc(100% - 24px)}
  main{padding-top:14px}
  .native{font-size:12px;padding:10px 12px;margin-bottom:12px}
  .native b{font-size:13px}
  .native-line{column-gap:9px}
  .native strong{padding-left:0;border:0}
  .origin,.origin time{font-size:11px}
  .head{gap:7px;padding:14px 0 4px;flex-wrap:wrap}
  h1{font-size:18px}
  .mark{height:29px;width:29px;border-radius:9px}
  .mark svg{width:18px}
  .date,.date time,.mode{font-size:11px}
  .mode{padding:2px 5px}
  nav{gap:0;justify-content:space-between}
  nav svg,#metrics svg{display:none}
  nav button{gap:4px;font-size:14px;padding:15px 4px 11px}
  small{padding:1px 6px}
  #metrics{gap:6px;margin-bottom:14px}
  #metrics button{padding:10px;border-radius:11px;border-top-width:1px}
  #metrics button[aria-pressed=true]{padding-top:10px}
  #metrics span{font-size:12px}
  #metrics strong{font-size:24px}
  .tools,.row,article{padding:15px}
  .filters{grid-template-columns:1fr 1fr}
  .filters label{grid-column:span 2}
  input,select{font-size:16px;height:42px}
  .meta{font-size:12px;gap:7px}
  .meta code{font-size:11px}
  .badge{padding:3px 7px}
  time{font-size:12px}
}
@media(max-width:365px){
  .native{padding:8px;font-size:11px}
  .native b{font-size:12px}
  .notice{padding:2px 4px;font-size:11px}
  .native-line{column-gap:6px}
  #metrics button{padding-inline:6px}
}
/* DSH wins over the OS. Standalone boards follow system changes live. */
:root{--action-ink:#fff}
@supports (color:light-dark(white,black)){
  :root{
    color-scheme:light;
    --ink:light-dark(#162c38,#e6eef4);--muted:light-dark(#536772,#a7bac8);
    --paper:light-dark(#fff,#18232d);--wash:light-dark(#f3f6f7,#101820);
    --line:light-dark(#dfe7ea,#31424f);--field:light-dark(#afbec5,#526978);
    --mint:light-dark(#006753,#66e1bd);--action-ink:light-dark(#fff,#082b24);
    --tint:light-dark(#e8f7f1,#183e38);--hover:light-dark(#f4faf8,#20323c);
    --selected:light-dark(#edf9f4,#1b3836);
  }
  @media(prefers-color-scheme:dark){:root{color-scheme:dark}}
  :root[data-theme=light]{color-scheme:light}
  :root[data-theme=dark]{color-scheme:dark}
  .running{--tone:light-dark(#00705a,#78e7bf);--bg:light-dark(#e6f7ef,#163f36)}
  .paused{--tone:light-dark(#536372,#c2cdda);--bg:light-dark(#edf1f5,#303e4e)}
  .blocked{--tone:light-dark(#a14a17,#ffb581);--bg:light-dark(#fff1e4,#4a2e22)}
  .review{--tone:light-dark(#4a53a1,#bbc1ff);--bg:light-dark(#eeefff,#303557)}
  .unverified{--tone:light-dark(#885012,#f7d57a);--bg:light-dark(#fff7d7,#443920)}
  .done{--tone:light-dark(#356879,#98d4ee);--bg:light-dark(#edf4f8,#213c4a)}
  .mark{color:var(--action-ink)}
  input,select{border-color:var(--field)}
  input::placeholder{color:var(--muted);opacity:1}
  button:focus-visible,input:focus-visible,select:focus-visible{outline-color:var(--mint)}
  ol li:not(:last-child){border-color:light-dark(#c9deda,#3b5d5c)}
  #sheet::backdrop{background:light-dark(#0f233c66,#02070dc2)}
  @media(hover:hover){
    .row:hover,#metrics button:hover{background-color:var(--hover)}
    nav button:hover,#close:hover{color:var(--mint)}
    input:hover,select:hover{border-color:var(--mint)}
  }
  #metrics button{border-top-color:var(--line);border-top-width:1px;padding-top:18px}
  @media(max-width:620px){#metrics button{padding-top:10px}}
  #metrics button[aria-pressed=true]{background-color:var(--selected)}
  @media(min-width:861px){.row[aria-pressed=true]{background-color:var(--selected)}}
}

.machine,.open-session{display:inline-flex;align-items:center;gap:6px;min-width:0}
.machine svg{width:15px;height:15px}
.session{margin:0 0 18px;padding-bottom:16px;border-bottom:1px solid var(--line)}
.session .line{flex-wrap:wrap}
.session .machine{font-weight:650}
.session p{margin-top:6px;font-size:12px}
.open-session{flex-shrink:0;justify-content:center;min-height:38px;padding:6px 12px;border-radius:9px;font-weight:600;font-size:13px;background:var(--mint);color:var(--action-ink)}
.session .warning{color:#a14a17;color:light-dark(#a14a17,#ffb581);font-weight:600}
.open-session:focus-visible{outline-offset:3px}
.open-session:hover{filter:brightness(1.1)}
.open-session[aria-busy=true]{color:var(--mint);background:var(--tint)}
.open-session svg{width:15px}
@media(max-width:620px){.open-session{min-height:44px}}
`
