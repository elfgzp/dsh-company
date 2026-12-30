// Make one review proposal per project position. This contains no model,
// messaging, dispatch or authority adapter. An offer is never a grant.
const text=s=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=160&&!/[\u0000-\u001f]/.test(s)
const key=(project,role)=>JSON.stringify([project,role])
const stage=({project,id,version,status,role,release,workspaceId})=>JSON.stringify([project,id,version,status,role,release,workspaceId])
const compare=(a,b)=>b.priority-a.priority||a.id.localeCompare(b.id)
function exact(offer,expected){
  return !!offer&&Object.getPrototypeOf(offer)===Object.prototype&&
    Reflect.ownKeys(offer).length===Object.keys(expected).length&&Object.entries(expected).every(([k,v])=>{
      const d=Object.getOwnPropertyDescriptor(offer,k)
      return d?.enumerable&&d.value===v
    })
}
function group(source,bindings){
  const {release,rows}=source.demand()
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
    const g=groups.get(k)
    g.items.push({release,id,project,role,status,priority,version,gap:row.gap,continuation:row.continuation,workspaceId:g.spec?.workspaceId})
  }
  for(const g of groups.values())g.items.sort(compare)
  return [...groups.values()].sort((a,b)=>compare(a.items[0],b.items[0]))
}
export function openDesk({resources,slots,deviceId,bindings}){
  if(!text(deviceId))throw Error('Invalid device')
  let pending,closed=false,invalid=false,last='',report=[],ready=[]
  let timer,rescan=false,published,restored=false
  const waiting=new Map(),reviewed=new Set()
  const listeners=new Set()
  const read=()=>group(resources,bindings())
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
      slots.checkpoint?.(waiting,reviewed)
      ready=ready.filter(item=>item!==hit)
      arm()
      // An onUpdate consumer may defer during publication. Its wake must
      // outlive the scan that published the offer.
      rescan=true
      void refresh()
      return true
    }catch{return false}
  }
  async function scan(){
    const list=read(),revision=JSON.stringify(list),next=[],offers=[]
    const at=Date.now(),live=new Set(list.flatMap(g=>g.items.map(stage))),finished=[]
    if(!restored&&live.size){
      restored=true
      for(const [k,until,rotated] of slots.restore?.(live,at)??[]){
        if(rotated)reviewed.add(k)
        if(until>at)waiting.set(k,until)
      }
      if(waiting.size)arm()
    }
    const ordered=list.map(g=>{
      // Let the rest of this position get a turn when a short delay
      // expires. A new version joins in priority order without inheriting it.
      const due=item=>!(waiting.get(stage(item))>at)
      const first=g.items.find(item=>!reviewed.has(stage(item))&&due(item))
      if(!first&&g.items.every(item=>reviewed.has(stage(item))))finished.push(...g.items)
      return {...g,first:first??g.items.find(due)}
    }).sort((a,b)=>a.first&&b.first?compare(a.first,b.first):Number(!!b.first)-Number(!!a.first))
    // Bound positions can check independent controllers concurrently. Keep
    // both registration paths (explicit session or creation) out of this pass.
    const bound=new Map()
    const enrolled=ordered.filter(g=>g.spec)
    const width=8
    for(let i=0;i<enrolled.length;i+=width){
      if(closed||invalid||rescan)return false
      await Promise.all(enrolled.slice(i,i+width).map(async({spec})=>{
        try{bound.set(spec,await slots.resolve(spec,true))}
        catch{bound.set(spec,{state:'uncertain'})}
      }))
    }
    for(const {project,role,spec,state,items,first} of ordered){
      if(closed||invalid||rescan)return false
      let slot=spec?bound.get(spec):{state}
      if(spec&&slot.state==='unbound'&&(spec.allowCreate===true||spec.sessionId)){
        // Roster authority may have changed while the probes were in flight.
        if(revision!==JSON.stringify(read()))return false
        try{slot=await slots.resolve(spec)}catch{slot={state:'uncertain'}}
      }
      next.push({project,role,state:slot.state,count:items.length,head:first?.id??null})
      if(first&&slot.state==='idle'&&text(slot.sessionId)&&text(spec?.workspaceId)){
        const {release,id,status,version}=first
        offers.push({release,id,version,status,project,role,deviceId,workspaceId:spec.workspaceId,sessionId:slot.sessionId})
      }
    }
    if(closed||invalid||rescan||revision!==JSON.stringify(read()))return false
    const prior=reviewed.size
    for(const item of finished)reviewed.delete(stage(item))
    for(const k of reviewed)if(!live.has(k))reviewed.delete(k)
    const size=waiting.size
    for(const [k,until] of waiting)if(!live.has(k)||until<=at)waiting.delete(k)
    if(size!==waiting.size)arm()
    if(prior!==reviewed.size||size!==waiting.size)slots.checkpoint?.(waiting,reviewed)
    published=revision
    publish(next,offers)
    return true
  }
  function publish(next,offers){
    report=next
    ready=offers
    const state=JSON.stringify([report,ready])
    if(state===last||closed)return
    last=state
    for(const fn of listeners)try{Promise.resolve(fn()).catch(()=>{})}catch{}
  }
  function refresh(){
    if(closed)return Promise.resolve(false)
    if(!pending)pending=Promise.resolve().then(async()=>{
      for(let i=0;i<2&&!closed;i++){
        invalid=false
        rescan=false
        try{if(await scan())return true}catch{break}
      }
      publish([],[])
      return false
    }).finally(()=>{pending=null;if(rescan&&!closed)void refresh()})
    return pending
  }
  function changed(){invalid=true;ready=[];void refresh()}
  function current(){
    try{return !closed&&!invalid&&published===JSON.stringify(read())}catch{return false}
  }
  async function verify(input){
    try{
      const pick=ready.find(item=>exact(input,item))
      if(!pick||!current())return false
      const {project,role,workspaceId}=pick
      const ref=await slots.resolve({project,role,workspaceId,allowCreate:false})
      return ref.state==='idle'&&ref.sessionId===pick.sessionId&&current()&&ready.some(item=>exact(pick,item))
    }catch{return false}
  }
  const off=resources.onUpdate(changed)
  return Object.freeze({
    version:1,refresh,changed,defer,
    verify,candidates:()=>current()?structuredClone(ready):[],
    snapshot:()=>closed?[]:structuredClone(report),
    onUpdate(fn){listeners.add(fn);return ()=>listeners.delete(fn)},
    async offer({id,version,project,status}){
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
    close(){if(!closed){closed=true;clearTimeout(timer);waiting.clear();reviewed.clear();ready=[];report=[];listeners.clear();off()}}
  })
}
