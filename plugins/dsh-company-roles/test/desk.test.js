import test from 'node:test'
import assert from 'node:assert/strict'
import { openDesk } from '../desk.js'

const slot={project:'design',role:'triage',workspaceId:'work',allowCreate:true}
const one={id:'a',project:slot.project,status:'todo',role:null,reviewRole:slot.role,priority:10,version:1,gap:'missingRole'}
const release='1'.repeat(64)
function fixture(t){
 const state={bindings:[slot],rows:[one],reads:[],events:0,mode:'idle'}
 state.desk=openDesk({
  resources:{demand:()=>({release,rows:state.rows}),onUpdate:fn=>{state.update=fn;return ()=>{state.update=null}}},
  deviceId:'machine',bindings:()=>state.bindings,
  slots:{async resolve(s){state.reads.push(s);await state.before?.();return {state:state.mode,sessionId:'s-'+s.workspaceId,created:false}}}
 })
 state.desk.onUpdate(()=>state.events++)
 t.after(()=>state.desk.close())
 return state
}
test('a host-ready writable seat is never a candidate, including a signed successor and a passive member check',async t=>{
 let rows=[{...one,handoffVersion:2}],readOnly=true
 const desk=openDesk({deviceId:'host',bindings:()=>[slot],
  resources:{demand:()=>({release,rows}),onUpdate:()=>()=>{}},
  slots:{resolve:async()=>({state:'idle',sessionId:'seat',created:false,readOnly})}})
 t.after(()=>desk.close())
 await desk.refresh()
 const [prior]=desk.candidates()
 assert.equal(await desk.verify(prior),true)
 readOnly=false
 assert.equal(await desk.verify(prior),false)
 await desk.refresh()
 assert.equal(await desk.probe(slot.project,slot.role),'idle')
 assert.equal(desk.snapshot()[0].hostState,'idle')
 assert.equal(desk.snapshot()[0].state,'permission')
 assert.equal(desk.snapshot()[0].head,null)
 assert.deepEqual(desk.candidates(),[])
 assert.equal(await desk.offer(prior),null)
 rows=[]
 await desk.refresh({passive:true})
 assert.equal(await desk.memberSeat(slot.project,slot.role),null)
})

test('a shared position only nominates the highest priority item, preserving the execution vacancy',async t=>{
 const f=fixture(t)
 f.rows=[{...one,title:'redacted',prompt:'redacted'},{...one,id:'b',priority:140},{...one,id:'c',priority:150,needsOwner:true}]
 await f.desk.refresh()
 const [s]=f.desk.snapshot()
 assert.deepEqual(s,{project:'design',role:'triage',state:'idle',count:2,head:'b'})
 assert.equal(f.reads.length,1)
 assert.equal(await f.desk.offer(one),null)
 const pick=await f.desk.offer(f.rows[1])
 assert.deepEqual(pick,{release,id:'b',version:1,status:'todo',project:'design',role:'triage',
  deviceId:'machine',workspaceId:'work',sessionId:'s-work'})
 assert.equal(one.role,null)
 assert.equal(f.events,1)
 assert.equal(await f.desk.offer({...one,id:'b',version:2}),null)
 f.rows=[one]
 f.update()
 await f.desk.refresh()
 assert.equal((await f.desk.offer(one)).id,'a')
 assert.equal(f.events,2)
})
test('a busy or missing post does not prevent other projects from being reviewed',async t=>{
 const f=fixture(t)
 const other={...one,id:'b',project:'build'}
 f.rows.push(other)
 await f.desk.refresh()
 assert.equal(await f.desk.offer(other),null)
 f.mode='busy'
 assert.equal(await f.desk.offer(one),null)
 f.mode='idle'
 f.bindings.push({...slot,project:'build',workspaceId:'work2'})
 assert.equal((await f.desk.offer(other)).sessionId,'s-work2')
 f.bindings.push({...slot,workspaceId:'work3'})
 assert.equal(await f.desk.offer(one),null)
 assert.equal((await f.desk.offer(other)).sessionId,'s-work2')
 f.bindings=[]
 assert.equal(await f.desk.offer(other),null)
})
test('a change during a check, duplicate cards, unknown evidence and a closing desk fail closed',async t=>{
 const f=fixture(t)
 await f.desk.refresh()
 f.before=()=>{f.rows=[{...one,version:2}];f.before=null}
 assert.equal(await f.desk.offer(one),null)
 f.rows=[one,{...one}]
 assert.equal(await f.desk.offer(one),null)
 f.rows=[one]
 f.before=()=>{f.bindings=[];f.before=null}
 assert.equal(await f.desk.offer(one),null)
 f.bindings=[slot]
 f.mode='uncertain'
 assert.equal(await f.desk.offer(one),null)
 f.desk.close()
 assert.equal(f.update,null)
 assert.equal(await f.desk.offer(one),null)
})
test('live, owner, paused and unmapped cards cannot provision sessions, blocked stage review can',async t=>{
 const f=fixture(t)
 f.rows=[{...one,status:'in_progress'},{...one,id:'b',needsOwner:true},{...one,id:'c',paused:true},{...one,id:'d',reviewRole:null}]
 await f.desk.refresh()
 assert.equal(f.reads.length,0)
 f.rows=[{...one,status:'blocked'}]
 await f.desk.refresh()
 assert.equal((await f.desk.offer(f.rows[0])).status,'blocked')
})

test('candidates are read-only copies and invalidated before any new asynchronous sample', async t=>{
 const f=fixture(t)
 assert.deepEqual(f.desk.candidates(),[])
 await f.desk.refresh()
 const reads=f.reads.length,copy=f.desk.candidates()
 copy[0].sessionId='changed'
 copy.push({})
 assert.equal(f.desk.candidates().length,1)
 assert.equal(f.desk.candidates()[0].sessionId,'s-work')
 assert.equal(f.reads.length,reads)
 f.update()
 assert.deepEqual(f.desk.candidates(),[])
 await f.desk.refresh()
 f.desk.close()
 assert.deepEqual(f.desk.candidates(),[])
 assert.equal(f.desk.defer(copy[0],Date.now()+2000),false)
})

test('only exact live offers accept a bounded deadline and an expired review wakes once', async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:10000})
 const f=fixture(t)
 f.rows=[one,{...one,id:'b',priority:1}]
 await f.desk.refresh()
 const [a]=f.desk.candidates()
 for(const bad of [null,{}, {...a,extra:true}, ...Object.keys(a).map(k=>({...a,[k]:'other'}))])
  assert.equal(f.desk.defer(bad,12000),false)
 for(const at of [10999,310001,'12000',Infinity,12000.5])assert.equal(f.desk.defer(a,at),false)
 assert.equal(f.desk.defer(a,11000),true)
 assert.equal(f.desk.defer(a,12000),false)
 await f.desk.refresh()
 assert.equal(f.desk.candidates()[0].id,'b')
 assert.deepEqual(f.desk.snapshot()[0],{project:'design',role:'triage',state:'idle',count:2,head:'b'})
 assert.equal(await f.desk.offer(one),null)
 const [b]=f.desk.candidates()
 assert.equal(f.desk.defer(b,310000),true)
 await f.desk.refresh()
 assert.equal(f.desk.snapshot()[0].head,null)
 assert.deepEqual(f.desk.candidates(),[])
 t.mock.timers.tick(999)
 assert.deepEqual(f.desk.candidates(),[])
 t.mock.timers.tick(1)
 await new Promise(resolve=>setImmediate(resolve))
 assert.deepEqual(f.desk.candidates(),[a])
 const reads=f.reads.length
 f.desk.close()
 t.mock.timers.tick(400000)
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(f.reads.length,reads)
})

test('defer inside a change callback cannot lose a wake, transfer a delay to another phase or leave a stale timer',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:10000})
 const f=fixture(t)
 f.rows=[one,{...one,id:'b',priority:1}]
 let deferred
 const off=f.desk.onUpdate(()=>{
  const [item]=f.desk.candidates()
  if(item?.id==='a'&&deferred===undefined)deferred=f.desk.defer(item,12000)
 })
 await f.desk.refresh()
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(deferred,true)
 assert.equal(f.desk.candidates()[0].id,'b')
 off()
 f.rows=[{...one,status:'blocked'}]
 f.update()
 await f.desk.refresh()
 assert.equal(f.desk.candidates()[0].status,'blocked')
 f.rows=[one]
 f.update()
 await f.desk.refresh()
 assert.equal(f.desk.candidates()[0].id,'a')
 const reads=f.reads.length
 t.mock.timers.tick(300000)
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(f.reads.length,reads)
})

test('a silent version change cannot defer the next version',async t=>{
 const f=fixture(t)
 await f.desk.refresh()
 const [a]=f.desk.candidates()
 f.rows=[{...one,version:2}]
 assert.equal(f.desk.defer(a,Date.now()+3000),false)
 await f.desk.refresh()
 assert.equal(f.desk.candidates()[0].version,2)
})

test('a changed or unavailable authority cannot leave stale ready proposals visible',async t=>{
 const f=fixture(t)
 await f.desk.refresh()
 const [offer]=f.desk.candidates()
 f.rows=[one,one]
 assert.equal(f.desk.defer(offer,Date.now()+2000),false)
 assert.deepEqual(f.desk.candidates(),[])
})

test('simultaneous deferrals preserve cross-project priority and the earliest deadline',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:20000})
 const f=fixture(t)
 f.bindings.push({...slot,project:'build',workspaceId:'another'})
 f.rows=[{...one,priority:100},{...one,id:'b',priority:1},{...one,id:'c',project:'build',priority:50}]
 await f.desk.refresh()
 const [a,c]=f.desk.candidates()
 assert.equal(f.desk.defer(a,22000),true)
 assert.deepEqual(f.desk.candidates(),[c])
 await f.desk.refresh()
 assert.deepEqual(f.desk.candidates().map(r=>r.id),['c','b'])
 assert.equal(f.desk.defer(c,21000),true)
 await f.desk.refresh()
 t.mock.timers.tick(1000)
 await new Promise(resolve=>setImmediate(resolve))
 assert.deepEqual(f.desk.candidates().map(r=>r.id),['c','b'])
 t.mock.timers.tick(1000)
 await new Promise(resolve=>setImmediate(resolve))
 assert.deepEqual(f.desk.candidates(),[a,c])
})

test('an approval burst schedules one passive recheck and cannot redirect a changed manual binding',async t=>{
 t.mock.timers.enable({apis:['setTimeout']})
 const f=fixture(t)
 await f.desk.refresh()
 const reads=f.reads.length
 f.desk.interaction('personal')
 t.mock.timers.tick(150)
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(f.reads.length,reads)
 for(let n=0;n<5;n++)f.desk.interaction('s-work')
 f.bindings=[{...slot,sessionId:'another'}]
 t.mock.timers.tick(150)
 await new Promise(resolve=>setImmediate(resolve))
 assert.equal(f.reads.length,reads+1)
 assert.equal(f.reads.at(-1).allowCreate,false)
 assert.deepEqual(f.desk.candidates(),[])
 assert.equal(f.desk.snapshot()[0].state,'conflict')
})

test('a click rechecks the registered idle position without allowing provisioning or exposing a stale route',async t=>{
 const f=fixture(t)
 await f.desk.refresh()
 const [pick]=f.desk.candidates()
 assert.equal(await f.desk.verify(pick),true)
 assert.equal(f.reads.at(-1).allowCreate,false)
 assert.equal(await f.desk.verify({...pick,sessionId:'wrong'}),false)
 f.mode='busy'
 assert.equal(await f.desk.verify(pick),false)
 f.mode='idle'
 f.before=()=>{f.bindings=[]}
 assert.equal(await f.desk.verify(pick),false)
 assert.deepEqual(f.desk.candidates(),[])
})

test('expiring short delays cannot starve the next item in a long position queue',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:20000})
 const f=fixture(t)
 f.rows=Array.from({length:116},(_,i)=>({...one,id:'task-'+i,priority:200-i}))
 await f.desk.refresh()
 for(let i=0;i<f.rows.length;i++){
  const [hit]=f.desk.candidates()
  assert.equal(hit.id,f.rows[i].id)
  assert(f.desk.defer(hit,Date.now()+1500,true))
  await f.desk.refresh()
  t.mock.timers.tick(1600)
  await f.desk.refresh()
 }
 assert.equal(f.desk.candidates()[0].id,'task-0')
 assert.equal(f.desk.candidates()[0].sessionId,'s-work')
})

test('new urgent versions bypass a past round but busy and ambiguous inputs still cannot nominate',async t=>{
 t.mock.timers.enable({apis:['Date','setTimeout'],now:20000})
 const f=fixture(t)
 f.rows=[one,{...one,id:'b',priority:2}]
 await f.desk.refresh()
 assert(f.desk.defer(f.desk.candidates()[0],Date.now()+12000,true))
 await f.desk.refresh()
 f.rows[0]={...one,version:2}
 f.mode='busy'
 await f.desk.refresh()
 assert.equal(f.desk.candidates().length,0)
 f.mode='idle'
 await f.desk.refresh()
 assert.equal(f.desk.candidates()[0].version,2)
})

test('a verified handoff wakes the original seat before a review delay expires, once per version',async t=>{
 const f=fixture(t)
 const wait=async()=>{
   const [pick]=f.desk.candidates()
   assert.equal(f.desk.defer(pick,Date.now()+120000,true),true)
   await f.desk.refresh()
   assert.equal(f.desk.candidates().length,0)
   return pick
 }
 await f.desk.refresh()
 const baseline=await wait()
 for(const handoffVersion of [null,0,one.version,'2',Infinity]){
   f.rows=[{...one,handoffVersion}]
   await f.desk.refresh()
   assert.equal(f.desk.candidates().length,0)
 }
 f.rows=[{...one,handoffVersion:2}]
 f.update()
 await f.desk.refresh()
 const [approved]=f.desk.candidates()
 assert.equal(approved?.id,one.id)
 assert.equal(approved.version,one.version)
 assert.equal(approved.sessionId,baseline.sessionId)
 assert.equal(await f.desk.verify(baseline),false)
 await wait()
 f.rows=[{...one,handoffVersion:2,gap:'missingQuote',updatedAt:Date.now()}]
 f.update()
 await f.desk.refresh()
 assert.equal(f.desk.candidates().length,0)
 f.rows=[{...one,handoffVersion:3}]
 f.update()
 await f.desk.refresh()
 assert.equal(f.desk.candidates()[0].handoffVersion,3)
 assert.equal(f.desk.defer(approved,Date.now()+120000),false)
 f.rows=[one]
 f.update()
 await f.desk.refresh()
 assert.deepEqual(f.desk.candidates(),[baseline])
})
test('within a priority tier pick the signed handoff before an unsigned review, never ahead of higher priority',async t=>{
 const f=fixture(t)
 f.rows=[one,{...one,id:'z',handoffVersion:2},{...one,id:'high',priority:20}]
 await f.desk.refresh()
 assert.equal(f.desk.candidates()[0].id,'high')
 f.rows.pop()
 f.update()
 await f.desk.refresh()
 assert.equal(f.desk.candidates()[0].id,'z')
})

test('registration checks only carried bindings without opening a workspace or revealing another target',t=>{
 const f=fixture(t)
 const input={deviceId:'machine',project:'design',role:'triage',workspaceId:'work',sessionId:'session'}
 const seat={...slot,sessionId:'session',allowCreate:false}
 f.bindings=[seat]
 assert.equal(f.desk.registered(input),true)
 for(const key of Object.keys(input))assert.equal(f.desk.registered({...input,[key]:'other'}),false)
 for(const bindings of [[],[seat,seat],[{...seat,allowCreate:true}],[slot],[{...seat,sessionId:''}]]){
  f.bindings=bindings
  assert.equal(f.desk.registered(input),false)
 }
 assert.equal(f.reads.length,0)
 f.bindings=[seat]
 f.desk.close()
 assert.equal(f.desk.registered(input),false)
})

test('bounded parallel inspection keeps priority order and never overlaps enrollment',async t=>{
 const f=fixture(t)
 f.rows=Array.from({length:9},(_,i)=>({...one,id:'task'+i,project:'p'+i,priority:90-i}))
 f.bindings=f.rows.map(({project},i)=>({...slot,project,workspaceId:'w'+i,allowCreate:i===4}))
 let active=0,peak=0,creation=0
 f.before=async()=>{
   active++
   if(f.reads.at(-1).allowCreate)creation=active
   peak=Math.max(peak,active)
   await new Promise(done=>setImmediate(done))
   active--
 }
 await f.desk.refresh()
 assert.equal(peak,4)
 assert.equal(creation,1)
 assert.deepEqual(f.desk.candidates().map(c=>c.id),f.rows.map(c=>c.id))
 const total=f.reads.length
 const [pick]=f.desk.candidates()
 assert(await f.desk.refresh({individual:true}))
 assert.deepEqual(await f.desk.offer(pick,{individual:true}),pick)
 assert.equal(await f.desk.offer({...pick,id:'other'},{individual:true}),null)
 assert.equal(f.reads.length,total)
 f.mode='busy'
 assert.equal(await f.desk.verify(pick),false)
 assert.equal(f.reads.length,total+1)
 f.rows[0].version++
 assert.equal(await f.desk.offer(pick,{individual:true}),null)
})

test('memberSeat passively inspects an existing position outside the queue and never registers a supplied id',async t=>{
  const spec={...slot,sessionId:'existing'},calls=[]
  const desk=openDesk({
    resources:{demand:()=>({release,rows:[]}),onUpdate:()=>()=>{}},
    deviceId:'machine',bindings:()=>[spec],
    slots:{async resolve(input,options){
      calls.push([input,options])
      return {state:'idle',created:false,sessionId:'existing',extra:'private'}
    }}
  })
  t.after(()=>desk.close())
  const {project,role,workspaceId,sessionId}=spec
  assert.deepEqual(await desk.memberSeat(project,role),{project,role,workspaceId,deviceId:'machine',sessionId})
  assert.deepEqual(calls,[[{project,role,workspaceId,allowCreate:false},{passive:true}]])
  assert.deepEqual(desk.candidates(),[])
  assert.deepEqual(desk.snapshot(),[])
  assert.equal(await desk.memberSeat(project,'missing'),null)
  assert.equal(calls.length,1)
})

test('memberSeat denies a regular candidate or any change during its host read',async t=>{
  const {project,role}=slot
  const f=fixture(t)
  await f.desk.refresh()
  assert.equal(await f.desk.memberSeat(project,role),null)
  assert.equal(f.reads.length,1)
  for(const change of [
    x=>x.bindings[0].workspaceId='moved',
    x=>x.bindings.push({...slot}),
    x=>x.rows.push(one),
    x=>x.desk.close()
  ]){
    const x=fixture(t)
    x.rows=[]
    x.bindings=[{...slot}]
    x.before=()=>change(x)
    assert.equal(await x.desk.memberSeat(project,role),null)
    assert.equal(x.reads.length,1)
  }
})

test('memberSeat fails closed on unavailable, ambiguous and unproven seats',async t=>{
  const {project,role}=slot
  const x=fixture(t)
  x.rows=[]
  x.bindings=[{...slot,sessionId:'wrong'}]
  assert.equal(await x.desk.memberSeat(project,role),null)
  x.bindings=[slot,{...slot,role:'another',sessionId:'s-work'}]
  assert.equal(await x.desk.memberSeat(project,role),null)
  x.bindings=[slot]
  for(const state of ['busy','approval','offline','unbound','uncertain','conflict']){
    x.mode=state
    assert.equal(await x.desk.memberSeat(project,role),null,state)
  }
  x.mode='idle'
  assert.equal((await x.desk.memberSeat(project,role)).sessionId,'s-work')
  assert.deepEqual(x.desk.candidates(),[])
})

test('memberSeat will not return a session across release changes or incomplete passive checks',async t=>{
  let current=release,result={state:'idle',sessionId:'s',created:false}
  const desk=openDesk({deviceId:'host',bindings:()=>[slot],
    resources:{demand:()=>({release:current,rows:[]}),onUpdate:()=>()=>{}},
    slots:{resolve:async()=>{current='2'.repeat(64);return result}}})
  t.after(()=>desk.close())
  assert.equal(await desk.memberSeat(slot.project,slot.role),null)
  for(const created of [true,undefined]){
    result={...result,created}
    assert.equal(await desk.memberSeat(slot.project,slot.role),null)
  }
})
