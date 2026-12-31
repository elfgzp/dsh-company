// Make one review proposal per project position. This contains no model,
// messaging, dispatch or authority adapter. An offer is never a grant.
import {isDeepStrictEqual as same} from 'node:util'
const text=s=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=160&&!/[\u0000-\u001f]/.test(s)
const key=(project,role)=>JSON.stringify([project,role])
// Older slots expose only read-only sessions. An inherited slot explicitly
// reports false when available to its owner but ineligible for this receiver.
const readOnlyIdle=slot=>slot.state==='idle'&&(slot.readOnly===undefined||slot.readOnly===true)
// A verified successor is still only a nomination. It must not inherit a
// delay from the prior review, or let that review defer a newer proposal.
const stage=({project,id,version,status,role,release,handoffVersion})=>JSON.stringify([project,id,version,status,role,release,handoffVersion])
const compare=(a,b)=>b.priority-a.priority||Number(!!b.handoffVersion)-Number(!!a.handoffVersion)||a.id.localeCompare(b.id)
function exact(offer,expected){
  return !!offer&&Object.getPrototypeOf(offer)===Object.prototype&&
    Reflect.ownKeys(offer).length===Object.keys(expected).length&&Object.entries(expected).every(([k,v])=>{
      const d=Object.getOwnPropertyDescriptor(offer,k)
      return d?.enumerable&&d.value===v
    })
}
function group({release,rows},bindings){
  if(!/^[0-9a-f]{64}$/.test(release)||!Array.isArray(rows)||rows.length>10000||
    !Array.isArray(bindings)||bindings.length>128)throw Error('Invalid inputs')
  const groups=new Map(),seen=new Set()
  for(const row of rows){
    const {id,project,reviewRole:role,status,priority,version}=row
    if(!text(id)||seen.has(id))throw Error('Ambiguous item')
    seen.add(id)
    if(!text(project)||!text(role)||!Number.isSafeInteger(priority)||!Number.isSafeInteger(version)||version<=0||
       row.needsOwner||row.paused||row.active||row.busy||row.blockedBy==='owner'||
       !['todo','blocked','pending','review'].includes(status))continue
    const k=key(project,role)
    if(!groups.has(k)){
      const matches=bindings.filter(s=>s.project===project&&s.role===role)
      const spec=matches.length===1?structuredClone(matches[0]):null
      groups.set(k,{project,role,spec,state:matches.length?'conflict':'unbound',items:[]})
    }
    const {handoffVersion}=row
    const successor=Number.isSafeInteger(handoffVersion)&&handoffVersion>version&&
      (status==='todo'||status==='blocked'&&row.continuation===true)?{handoffVersion}:{}
    groups.get(k).items.push({release,id,project,role,status,priority,version,...successor,gap:row.gap,continuation:row.continuation})
  }
  for(const g of groups.values())g.items.sort(compare)
  return [...groups.values()].sort((a,b)=>compare(a.items[0],b.items[0]))
}
export function openDesk({resources,slots,deviceId,bindings}){
  if(!text(deviceId))throw Error('Invalid device')
  let pending,allocating=false,closed=false,invalid=false,last='',report=[],ready=[],approvals=[]
  let timer,interactionTimer,rescan=false,published
  let observed=new Set()
  const waiting=new Map(),reviewed=new Set()
  const listeners=new Set()
  const read=()=>group(resources.demand(),bindings())
  // Share a single deadline across positions. Never poll an empty queue.
  function arm(){
    clearTimeout(timer)
    if(closed||!waiting.size)return
    const due=Math.min(...waiting.values())
    timer=setTimeout(()=>{
      if(closed)return
      const now=Date.now()
      for(const [k,at] of waiting)if(at<=now)waiting.delete(k)
      arm()
      changed()
    },Math.max(1,Math.min(300000,due-Date.now())))
    timer.unref?.()
  }
  function defer(offer,retryAt,rotate=false){
    const delay=Number.isSafeInteger(retryAt)?retryAt-Date.now():0
    if(closed||invalid||delay<1000||delay>300000)return false
    try{
      const hit=ready.find(item=>exact(offer,item))
      if(!hit)return false
      let revision
      try{revision=JSON.stringify(read())}catch{changed();return false}
      if(published!==revision){changed();return false}
      if(closed||invalid||!ready.includes(hit))return false
      waiting.set(stage(hit),retryAt)
      if(rotate===true)reviewed.add(stage(hit))
      ready=ready.filter(item=>item!==hit)
      arm()
      // An onUpdate consumer may defer during publication. Its wake must
      // outlive the scan that published the offer.
      rescan=true
      void refresh()
      return true
    }catch{return false}
  }
  async function scan(readOnly){
    const list=read(),revision=JSON.stringify(list),next=[],offers=[],prompts=[]
    const at=Date.now(),live=new Set(),finished=[],sessions=new Set()
    const ordered=list.map(g=>{
      for(const item of g.items)live.add(stage(item))
      // Let the rest of this position get a turn when a short delay
      // expires. A new version joins in priority order without inheriting it.
      const due=item=>!(waiting.get(stage(item))>at)
      const first=g.items.find(item=>!reviewed.has(stage(item))&&due(item))
      if(!first&&g.items.every(item=>reviewed.has(stage(item))))finished.push(...g.items)
      return {...g,first:first??g.items.find(due)}
    }).sort((a,b)=>a.first&&b.first?compare(a.first,b.first):Number(!!b.first)-Number(!!a.first))
    // Probe independent, previously registered seats in small batches.
    // Allocation and explicit enrollment must remain strictly serial.
    const passive=({spec})=>!spec||spec.allowCreate===false&&(!spec.sessionId||slots.carried===true)
    async function probe({spec,state}){
      if(!spec)return {state}
      try{
        if(!readOnly)return await slots.resolve(spec)
        // An explicit sessionId would register a missing slot. Inspect by
        // position only and compare any manual binding to the existing slot.
        const {sessionId,...position}=spec
        const sample=await slots.resolve({...position,allowCreate:false},{passive:true})
        return sessionId!==undefined&&sample.sessionId!==sessionId?{state:'conflict'}:sample
      }catch{return {state:'uncertain'}}
    }
    for(let i=0;i<ordered.length;){
      if(closed||invalid||rescan)return false
      const group=[ordered[i++]]
      if(passive(group[0]))while(i<ordered.length&&group.length<4&&passive(ordered[i]))group.push(ordered[i++])
      const results=await Promise.all(group.map(probe))
      for(const [index,{project,role,spec,items,first}] of group.entries()){
        const slot=results[index]
        if(text(slot.sessionId)&&['idle','busy','approval'].includes(slot.state))sessions.add(slot.sessionId)
        const approval=slot.state==='approval'
        // Some consumers use an idle snapshot to revalidate a yielded
        // candidate. Do not expose a writable host as an idle business seat.
        const restricted=slot.state==='idle'&&!readOnlyIdle(slot)
        next.push({project,role,state:restricted?'permission':slot.state,count:items.length,
          head:approval||restricted?null:first?.id??null,
          ...(restricted?{hostState:slot.state,readOnly:false}:{})})
        // Approval belongs to the position. Never attach its identity to
        // a card, or expose its route as an execution candidate.
        if(approval&&slot.created===false&&text(slot.sessionId)&&text(spec?.workspaceId)&&
           Number.isSafeInteger(slot.cursor)&&slot.cursor>=0){
          prompts.push({release:items[0].release,project,role,deviceId,workspaceId:spec.workspaceId,
            sessionId:slot.sessionId,cursor:slot.cursor})
        }
        if(first&&readOnlyIdle(slot)&&text(slot.sessionId)&&text(spec?.workspaceId)){
          const {release,id,status,version,handoffVersion}=first
          offers.push({release,id,version,...(handoffVersion?{handoffVersion}:{}),status,project,role,deviceId,workspaceId:spec.workspaceId,sessionId:slot.sessionId})
        }
      }
    }
    if(closed||invalid||rescan||revision!==JSON.stringify(read()))return false
    for(const item of finished)reviewed.delete(stage(item))
    for(const k of reviewed)if(!live.has(k))reviewed.delete(k)
    const size=waiting.size
    for(const [k,until] of waiting)if(!live.has(k)||until<=at)waiting.delete(k)
    if(size!==waiting.size)arm()
    published=revision
    observed=sessions
    publish(next,offers,prompts)
    return true
  }
  function publish(next,offers,prompts=[]){
    report=next
    ready=offers
    approvals=prompts
    const state=JSON.stringify([report,ready,approvals])
    if(state===last||closed)return
    last=state
    for(const fn of listeners)try{Promise.resolve(fn()).catch(()=>{})}catch{}
  }
  function refresh(options){
    if(closed)return Promise.resolve(false)
    // Reviewers will verify each position against the host independently.
    // A current, non-empty index needs no second device-wide probe. A change
    // to any binding or subscription invalidates it before the next read.
    if(options?.individual===true&&ready.length&&current())return Promise.resolve(true)
    if(!pending)pending=Promise.resolve().then(async()=>{
      for(let i=0;i<2&&!closed;i++){
        invalid=false
        rescan=false
        try{if(await scan(options?.passive===true))return true}catch{break}
      }
      publish([],[])
      return false
    }).finally(()=>{pending=null;if(rescan&&!closed)void refresh()})
    return pending
  }
  function changed(){invalid=true;ready=[];approvals=[];void refresh()}
  function interaction(id){
    // DSH publishes the live request after the audit event. Merge a burst
    // into one delayed read without moving the deadline or waking a seat.
    if(closed||!observed.has(id)||interactionTimer)return
    interactionTimer=setTimeout(()=>{
      interactionTimer=undefined
      if(closed)return
      invalid=true
      ready=[]
      approvals=[]
      void refresh({passive:true})
    },120)
    interactionTimer.unref?.()
  }
  function current(){
    try{return !closed&&!invalid&&published===JSON.stringify(read())}catch{return false}
  }
  async function memberSeat(project,role){
    if(!text(project)||!text(role))return null
    const matches=s=>s.project===project&&s.role===role
    function available(session){
      if(closed||invalid)return null
      const roster=bindings(),demand=resources.demand()
      const seats=roster.filter(matches)
      if(seats.length!==1||!text(seats[0].workspaceId))return null
      const spec=seats[0],id=session??spec.sessionId
      if(spec.sessionId!==undefined&&(!text(spec.sessionId)||spec.sessionId!==id))return null
      if(id&&roster.some(r=>r!==spec&&r.sessionId===id))return null
      // Check live demand too: the next regular offer may still be in flight.
      if(group(demand,roster).some(g=>matches(g)&&g.items.some(item=>!(waiting.get(stage(item))>Date.now())))||
        [...ready,...approvals].some(item=>matches(item)||item.sessionId===id))return null
      return {release:demand.release,spec:structuredClone(spec)}
    }
    try{
      const before=available()
      if(!before)return null
      const {workspaceId}=before.spec
      // Never pass a session id: it could register a missing manual slot.
      const slot=await slots.resolve({project,role,workspaceId,allowCreate:false},{passive:true})
      if(!readOnlyIdle(slot)||slot.created!==false||!text(slot.sessionId)||
        !same(before,available(slot.sessionId)))return null
      return {project,role,deviceId,workspaceId,sessionId:slot.sessionId}
    }catch{return null}
  }
  // Only the trusted workflow knows the current action and its local grant.
  // Keep provisioning separate from passive reads, offers and verification.
  async function ensureMemberSeat(request,options){
    if(allocating||closed||slots.carried||!request)return null
    allocating=true
    try{
      const {id,version,release,project,role}=request
      const {signal,current:authorized}=options??{}
      if(!exact(request,{id,version,release,project,role,deviceId})||
        ![id,project,role].every(text)||!Number.isSafeInteger(version)||version<=0||
        !(signal instanceof AbortSignal)||typeof authorized!=='function')return null
      const matches=row=>row.project===project&&row.role===role
      function readMember(committed){
        if(closed||invalid||signal.aborted||authorized(committed)!==true)return null
        const host=resources.roleDevice()
        if(host?.deviceId!==deviceId||host.release!==release||host.canCreate!==true||'carry' in host)return null
        const roster=bindings(),demand=resources.demand(),seats=roster.filter(matches)
        const spec=seats[0]
        if(seats.length!==1||spec.allowCreate!==true||'sessionId' in spec||!text(spec.workspaceId)||
          roster.some(s=>s!==spec&&s.workspaceId===spec.workspaceId)||demand.release!==release)return null
        // Validate the whole demand set, including the uniqueness of the item.
        if(!group(demand,roster).some(g=>g.items.some(r=>r.id===id)))return null
        const row=demand.rows.find(r=>r.id===id)
        if(row.project!==project||row.version!==version||row.status!=='todo'||row.needsOwner!==false||
          row.role!=null||row.sessionId!=null||row.handoffVersion!==undefined||
          ['active','paused','busy','occupied','authorized','reviewOnly','continuation'].some(k=>k in row&&row[k]!==false)||
          'writerStopped' in row&&row.writerStopped!==true||
          row.retryAt!=null&&(!Number.isSafeInteger(row.retryAt)||row.retryAt>Date.now())||
          demand.rows.some(r=>r.project===project&&(r.reviewRole===role||r.role===role))||
          [...ready,...approvals].some(matches)||closed||invalid||signal.aborted)return null
        return structuredClone({spec,row})
      }
      const before=readMember()
      if(!before)return null
      const current=committed=>same(before,readMember(committed))
      const slot=await slots.resolve(before.spec,{member:{signal,current}})
      if(!readOnlyIdle(slot)||!text(slot.sessionId))return null
      const committed=slot.created?{workspaceId:before.spec.workspaceId,sessionId:slot.sessionId}:undefined
      if(!current(committed))return null
      return {project,role,deviceId,workspaceId:before.spec.workspaceId,sessionId:slot.sessionId}
    }catch{return null}
    finally{allocating=false}
  }
  async function verify(input){
    try{
      const pick=ready.find(item=>exact(input,item))
      if(!pick||!current())return false
      const {project,role,workspaceId}=pick
      const ref=await slots.resolve({project,role,workspaceId,allowCreate:false})
      return readOnlyIdle(ref)&&ref.sessionId===pick.sessionId&&current()&&ready.some(item=>exact(pick,item))
    }catch{return false}
  }
  async function verifyApproval(input){
    try{
      const pick=approvals.find(item=>exact(input,item))
      if(!pick||!current())return false
      const {project,role,workspaceId}=pick
      const ref=await slots.resolve({project,role,workspaceId,allowCreate:false},{passive:true})
      return ref.created===false&&ref.state==='approval'&&ref.sessionId===pick.sessionId&&
        ref.cursor===pick.cursor&&current()&&approvals.some(item=>exact(pick,item))
    }catch{return false}
  }
  const off=resources.onUpdate(changed)
  return Object.freeze({
    version:1,refresh,changed,interaction,defer,memberSeat,ensureMemberSeat,
    // A signed proposal can only point at a unique seat carried by this
    // installation. Registration says nothing about idleness or authority.
    registered(input){
      try{
        if(closed||input?.deviceId!==deviceId||!['project','role','workspaceId','sessionId'].every(k=>text(input[k])))return false
        const seats=bindings().filter(b=>b.project===input.project&&b.role===input.role)
        return seats.length===1&&seats[0].allowCreate===false&&
          seats[0].workspaceId===input.workspaceId&&seats[0].sessionId===input.sessionId&&!closed
      }catch{return false}
    },
    verify,candidates:()=>current()?structuredClone(ready):[],
    verifyApproval,approvals:()=>current()?structuredClone(approvals):[],
    snapshot:()=>closed?[]:structuredClone(report),
    onUpdate(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    async offer(input,options){
      const {id,version,project,status}=input
      if(options?.individual===true){
        if(!current())return null
        const hit=ready.find(x=>exact(input,x))
        return hit?{...hit}:null
      }
      if(!await refresh()||closed||invalid)return null
      const hit=ready.find(x=>x.id===id&&x.version===version&&x.project===project&&x.status===status)
      return hit?{...hit}:null
    },
    async probe(project,role){
      if(closed)return 'offline'
      try{
        const set=bindings().filter(s=>s.project===project&&s.role===role)
        if(set.length!==1)return 'unbound'
        const {state}=await slots.resolve({...set[0],allowCreate:false})
        return closed?'offline':state
      }catch{return 'uncertain'}
    },
    close(){
      if(closed)return
      closed=true
      clearTimeout(timer)
      clearTimeout(interactionTimer)
      waiting.clear()
      reviewed.clear()
      observed.clear()
      ready=[]
      approvals=[]
      report=[]
      listeners.clear()
      off()
    }
  })
}
