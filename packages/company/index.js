import { isDeepStrictEqual } from 'node:util'
import { deriveProjects } from '../projects/index.js'
import { openLoop, withBudget } from '../loop/index.js'
import { dispatchOnce } from '../dispatch/index.js'

// One instance per trusted company and dedicated local database.
// Only the adapter can approve a reservation or call a worker.
export function openCompany(path, definition, adapters = {}) {
  const company = structuredClone(definition)
  const now = adapters.now ?? Date.now
  const devices = adapters.devices ?? (() => [])
  const budget = adapters.budget
  // An empty rule set still opts into observation-only deadlines. Only
  // callers omitting checks retain the legacy delivery path on a timer.
  const checks = adapters.checks
  const observeDeadlines = checks !== undefined
  let current = { complete: true, projects: [], subscriptions: [] }
  deriveProjects(company, [], current)
  let journal
  const running = new Set()
  let generation = 0
  let closed = false, ready = false
  let startup = true
  function update({ cards, decisions, at, registry, cause }) {
    const tick = ++generation
    const subscriptions = registry.subscriptions
    const was = new Set(current.subscriptions.map(s=>s.key))
    const still = new Set(subscriptions.map(s=>s.key))
    const changes = startup ? { createProjects:[], retire:[], subscribe:[] } : {
      createProjects:registry.projects.filter(id=>!current.projects.includes(id)),
      retire:current.subscriptions.filter(s=>!still.has(s.key)),
      subscribe:subscriptions.filter(s=>!was.has(s.key))
    }
    current = registry
    const byId = new Map(cards.map(c => [c.id, c]))
    const active = new Map(subscriptions.map(s => [s.cardId, s]))
    const candidates = decisions.filter(row => {
      const card = byId.get(row.id)
      return row.deviceId && active.has(row.id) && card.writerStopped === true &&
        typeof card.sessionId === 'string' && card.sessionId.trim() &&
        !journal.isOccupied(card.id, card.sessionId)
    })
    adapters.onChange?.(structuredClone({
      at, cause, changes, subscriptions, decisions, candidate: candidates[0] ?? null
    }))
    // With derived checks, time and refreshed caches supply observations only.
    // Only the ordinary event/explicit refresh path may seek a fresh grant.
    if (cause === 'receipt' || cause === 'check' || (observeDeadlines && cause === 'deadline')) return
    if (!ready || company.paused || !adapters.authority || !adapters.acceptIfIdle) return
    async function tryCandidates() {
      for (const candidate of candidates) {
        if (closed || tick !== generation) return
        const card = byId.get(candidate.id)
        const subscription = active.get(candidate.id)
        const binding = adapters.authority(structuredClone({ card, candidate, subscription }))
        if (!binding || binding.confirmed !== true) continue
        const fresh = devices()
        if (closed || tick !== generation) return
        const quoted = withBudget(card, budget, now())
        if (closed || tick !== generation) return
        const result = await dispatchOnce({ card: quoted, devices: fresh, journal, binding,
          acceptIfIdle: adapters.acceptIfIdle, now: now() })
        // Only local refusals prove that this call never reached a worker.
        const skipped = ['occupied', 'hold', 'duplicate'].includes(result.status)
        await adapters.onResult?.(result)
        if (!skipped) return
      }
    }
    const task = tryCandidates()
      .catch(() => adapters.onError?.(new Error('Delivery needs reconciliation')))
      .finally(() => running.delete(task))
    running.add(task)
  }

  const loop = openLoop(path, {
    company, devices, budget, now, checks, schedule: adapters.schedule,
    attachJournal(value) { journal = value },
    onError: adapters.onError, onChange: update
  })
  startup = false
  ready = true
  return {
    receive(event) {
      if (!company.projects.includes(event.card?.project)) throw new Error('Unmanaged project')
      // The trusted adapter may omit origin. Reject any explicit non-root
      // marker before the inbox strips transport metadata.
      for (const row of [event, event.card]) {
        if (Object.hasOwn(row, 'origin') && row.origin !== 'original') throw new Error('Expected an original card')
      }
      return loop.receive(event)
    },
    receipt: loop.receipt,
    readAttempt: journal.read,
    isOccupied: journal.isOccupied,
    canBind: journal.canBind,
    snapshot: loop.snapshot,
    registry: loop.registry,
    batch: loop.batch,
    invalidate: loop.invalidate,
    checkState: loop.checkState,
    refresh: loop.refresh,
    settled: async () => { await loop.settled(); return Promise.all([...running]) },
    async close() {
      if (closed) return
      closed = true
      await Promise.allSettled([...running])
      loop.close()
    }
  }
}

// The trusted issuer is the only durable source of pending transfers.
// A wake is a hint, never an instruction to replay a stored command.
export function openTransferQueue({ read, inspect, publish, prepare=()=>{}, attempt, now=Date.now }) {
  if (![read,inspect,publish,prepare,attempt,now].every(f=>typeof f==='function'))
    throw new TypeError('Incomplete transfer adapter')
  let closed=false, running, dirty=false, published=[], inspected
  const hold=()=>({status:'hold'})
  const key=s=>typeof s==='string' && s.length>0 && s.length<=240 && s.trim()===s
  function readLive() {
    if(closed)return null
    let batch
    try {batch=structuredClone(read())}catch{return null}
    const at=now()
    if(!Number.isSafeInteger(at)||batch?.complete!==true||!Number.isSafeInteger(batch.issuedAt)||
       batch.issuedAt<0||batch.issuedAt>at||!Number.isSafeInteger(batch.validUntil)||
       batch.validUntil<=at||batch.validUntil-batch.issuedAt>300000||
       !Array.isArray(batch.transfers)||batch.transfers.length>256)return null
    return batch.transfers
  }
  function snapshot(transfers=readLive()) {
    if(!transfers)return []
    const at=now()
    const seen=new Set(), conflicts=new Set()
    for(const row of transfers){
      if(!key(row?.card?.id)||!key(row?.eventId))return []
      for(const id of ['c:'+row.card.id,'e:'+row.eventId]){
        if(seen.has(id))conflicts.add(id)
        seen.add(id)
      }
    }
    const result=[]
    for(const row of transfers){
      const {id,role,status,project}=row?.card??{}
      if(![id,role,status,project,row?.eventId].every(key)||
        conflicts.has('c:'+id)||conflicts.has('e:'+row.eventId)||
        !Number.isSafeInteger(row.version)||!Number.isSafeInteger(row.previousVersion)||
        row.version<=row.previousVersion||row.previousVersion<1||
        !Number.isSafeInteger(row.validUntil)||row.validUntil<=at)continue
      let policy
      try{policy=inspect(structuredClone(row))}catch{continue}
      if(!Number.isFinite(policy?.priority))continue
      result.push({row,priority:policy.priority,ticket:{id,version:row.version,status,project,role}})
    }
    return result.sort((a,b)=>b.priority-a.priority)
  }
  function update(entries) {
    const next=entries.map(e=>e.ticket)
    if(isDeepStrictEqual(next,published))return
    published=next
    publish(structuredClone(next))
  }
  async function pass() {
    const transfers=readLive()
    const entries=snapshot(transfers)
    inspected=entries.length?{transfers,entries}:null
    update(entries)
    if(closed||!entries.length)return hold()
    try{await prepare()}catch{return hold()}
    for(const entry of entries){
      // Re-read after quota I/O, at reservation and immediately before delivery.
      // A newer or ambiguous batch invalidates the earlier priority decision.
      const valid=()=>!closed&&entry.row.validUntil>now()&&isDeepStrictEqual(transfers,readLive())
      if(!valid())return hold()
      const result=await attempt(structuredClone(entry.row),valid)
      if(!['deferred','hold'].includes(result?.status))
        return {status:result?.status==='accepted'?'accepted':'reconcile'}
      if(!valid())return hold()
    }
    return hold()
  }
  function wake(){
    if(closed)return Promise.resolve(hold())
    if(running){dirty=true;return running}
    running=Promise.resolve().then(async()=>{
      // Collapse event bursts and allow at most one trailing re-read.
      for(let i=0;i<2;i++){
        dirty=false
        const result=await pass()
        if(closed||result.status!=='hold'||!dirty)return result
      }
      return hold()
    }).catch(()=>({status:'reconcile'})).finally(()=>{running=null})
    return running
  }
  return Object.freeze({
    wake,
    tickets:()=>snapshot().map(e=>e.ticket),
    // Read-only position hints for the last inspected batch. Never use
    // these for admission or budgeting. A source change hides every hint
    // until another pass, without inspecting the whole batch per ticket.
    nominations(){
      const last=inspected
      if(!last||closed||!isDeepStrictEqual(last.transfers,readLive())||inspected!==last)return []
      const at=now()
      return last.entries.filter(e=>e.row.validUntil>at).map(e=>({...e.ticket}))
    },
    close(){if(!closed){closed=true;inspected=null;update([])}}
  })
}
