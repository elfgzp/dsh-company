import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,writeFileSync,rmSync,chmodSync,renameSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readRoster} from '../index.js'

test('enrollment requires a private roster tied to this device and release',t=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'roles-')))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const file=join(dir,'roster.json')
 const binding={project:'demo',role:'manager',workspaceId:'ws',allowCreate:true}
 const grant={release:'a'.repeat(64),deviceId:'local',canCreate:true}
 const roster={schema:1,release:grant.release,deviceId:'local',bindings:[binding]}
 assert.throws(()=>readRoster(dir,grant))
 writeFileSync(file,JSON.stringify(roster),{mode:0o600})
 assert.deepEqual(readRoster(dir,grant),[binding])
 assert.deepEqual(readRoster(dir,{...grant,canCreate:false}),[{...binding,allowCreate:false}])
 assert.throws(()=>readRoster(dir,{...grant,release:'b'.repeat(64)}))
 assert.throws(()=>readRoster(dir,{...grant,deviceId:'other'}))
 chmodSync(file,0o644)
 assert.throws(()=>readRoster(dir,grant))
 renameSync(file,file+'.old')
 assert.throws(()=>readRoster(dir,grant))
})

import {existsSync,lstatSync,mkdirSync,readFileSync,readdirSync,symlinkSync,unlinkSync} from 'node:fs'
import {createHash,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {setTimeout as sleep} from 'node:timers/promises'
import {apply} from '../index.js'

function fixture(t){
 const root=realpathSync(mkdtempSync(join(tmpdir(),'role-space-')))
 const dir=join(root,'state/company-roles')
 mkdirSync(dir,{mode:0o700,recursive:true})
 const original=process.env.DSH_HOME
 process.env.DSH_HOME=root
 const listeners=new Set(),disposers=[]
 t.after(()=>{
   for(const off of disposers)off()
   if(original===undefined)delete process.env.DSH_HOME
   else process.env.DSH_HOME=original
   rmSync(root,{recursive:true,force:true})
 })
 const device={deviceId:'local',release:'a'.repeat(64),canCreate:true}
 const positions=[{project:'Demo',role:'Reviewer'},{project:'Sample',role:'Editor'}]
 const request={schema:1,release:device.release,deviceId:device.deviceId,positions}
 const file=join(dir,'roster.json'),grant=join(dir,'enroll.json')
 const spaces=[],created=[]
 const host={workspaceRegistry:{
   async findByMainDirectory(path){return spaces.filter(w=>w.path===path)},
   async create(path,title){
     assert.equal(lstatSync(path).mode&0o777,0o700)
     assert.deepEqual(readdirSync(path),[])
     const item={path,title,id:'slot-'+created.length,sessionIds:[]}
     created.push(item)
     spaces.push(item)
     return item
   }
 },companyResources:{version:1,roleDevice:()=>device,demand:()=>({release:device.release,rows:[]}),
   onUpdate(fn){listeners.add(fn);return ()=>listeners.delete(fn)}},
   effect(fn){disposers.push(fn())},on(){return ()=>{}},reflect:{provide(){return ()=>{}}}}
 return {dir,device,request,host,created,spaces,grant,file,registry:host.workspaceRegistry,
   directory:join(dir,'workspaces',createHash('sha256').update(JSON.stringify(['Demo','Reviewer'])).digest('hex')),
   start:config=>apply(host,config),stop:()=>disposers.pop()(),listeners,emit:()=>{for(const fn of listeners)fn()},
   enroll:(obj=request,mode=0o600)=>writeFileSync(grant,JSON.stringify(obj),{mode})}
}
async function expectFile(file){
  for(let i=0;i<80&&!existsSync(file);i++)await sleep(10)
  assert(existsSync(file),'role roster was not published')
}

test('private enrollment creates only dedicated workspaces once and stops on withdrawal',async t=>{
 const f=fixture(t)
 f.enroll()
 f.start();f.start()
 for(let i=0;i<12;i++)f.emit()
 await expectFile(f.file)
 assert.equal(lstatSync(f.file).mode&0o777,0o600)
 assert.deepEqual(f.created.map(w=>w.title),['Demo · Reviewer','Sample · Editor'])
 assert.equal(f.created[0].path,f.directory)
 assert.deepEqual(readRoster(f.dir,f.device),f.request.positions.map((p,i)=>({...p,workspaceId:'slot-'+i,allowCreate:true})))
 const before=readFileSync(f.file)
 f.start()
 f.emit()
 await sleep(25)
 assert.deepEqual(readFileSync(f.file),before)
 assert.equal(f.created.length,2)
 unlinkSync(f.grant)
 assert.throws(()=>readRoster(f.dir,f.device))
})

test('enrollment waits for available device and approved file while leaving manual registrations alone',async t=>{
 const f=fixture(t)
 f.device.canCreate=false
 f.start()
 f.enroll()
 f.emit()
 await sleep(20)
 assert.equal(f.created.length,0)
 f.device.canCreate=true
 f.emit()
 await expectFile(f.file)
 assert.equal(f.created.length,2)
})

test('missing, wrong, unsafe, conflicting and duplicate enrollment never creates',async t=>{
 const f=fixture(t)
 f.start()
 for(const patch of [{deviceId:'elsewhere'},{release:'e'.repeat(64)},{positions:[]},
     {positions:[f.request.positions[0],f.request.positions[0]]},{positions:[{project:'A',role:'B',path:'other'}]},
     {positions:[{project:'A',role:'\n'}]}]){
   f.enroll({...f.request,...patch});f.emit();await sleep(5)
 }
 chmodSync(f.grant,0o644);f.enroll();f.emit();await sleep(10)
 chmodSync(f.grant,0o600)
 mkdirSync(f.directory,{recursive:true,mode:0o700});f.emit();await sleep(10)
 assert.equal(f.created.length,0)
 assert(!existsSync(f.file))
})
test('refuses symlink registration folder and never overwrites an existing roster',async t=>{
 const f=fixture(t)
 f.enroll()
 symlinkSync(f.dir,join(f.dir,'workspaces'))
 f.start()
 await sleep(10)
 unlinkSync(join(f.dir,'workspaces'))
 writeFileSync(f.file,'manual',{mode:0o600})
 f.emit();await sleep(10)
 assert.equal(f.created.length,0)
 assert.equal(readFileSync(f.file,'utf8'),'manual')
})
test('revocation during asynchronous create leaves no roster or second create',async t=>{
 const f=fixture(t)
 const create=f.registry.create
 f.registry.create=async(...args)=>{const w=await create(...args);unlinkSync(f.grant);return w}
 f.enroll();f.start()
 await sleep(30)
 assert.equal(f.created.length,1)
 assert(!existsSync(f.file))
})
test('uncertain create result is not retried or accepted as an enrolled workspace',async t=>{
 const f=fixture(t)
 const create=f.registry.create
 f.registry.create=async(...args)=>{await create(...args);throw Error('lost response')}
 f.enroll();f.start();await sleep(15)
 f.start();f.emit();await sleep(20)
 assert.equal(f.created.length,1)
 assert(!existsSync(f.file))
})
test('an owner roster that arrives during creation wins the race',async t=>{
 const f=fixture(t)
 const create=f.registry.create
 f.registry.create=async(...args)=>{const w=await create(...args);writeFileSync(f.file,'owner',{mode:0o600});return w}
 f.enroll();f.start();await sleep(25)
 assert.equal(f.created.length,1)
 assert.equal(readFileSync(f.file,'utf8'),'owner')
})

test('generated roster is bound to its original contents and is not regenerated after removal',async t=>{
 const f=fixture(t)
 f.enroll();f.start()
 await expectFile(f.file)
 const roster=JSON.parse(readFileSync(f.file))
 roster.bindings[0].workspaceId='unrelated'
 writeFileSync(f.file,JSON.stringify(roster))
 assert.throws(()=>readRoster(f.dir,f.device))
 unlinkSync(f.file)
 f.start();f.emit();await sleep(20)
 assert(!existsSync(f.file))
 assert.equal(f.created.length,2)
})

test('unsuitable registries and device states cannot consume a creation slot',async t=>{
 const f=fixture(t)
 const find=f.registry.findByMainDirectory
 delete f.registry.findByMainDirectory
 f.enroll();f.start()
 await sleep(15)
 assert(!existsSync(f.directory))
 f.registry.findByMainDirectory=find
 f.device.canCreate=1
 f.emit();await sleep(15)
 assert(!existsSync(f.directory))
 f.device.canCreate=true
 f.emit()
 await expectFile(f.file)
})

test('a different or busy registry entry is not adopted by path or title',async t=>{
 const f=fixture(t)
 const create=f.registry.create
 f.registry.create=async(...args)=>{
   const w=await create(...args)
   w.sessionIds.push('unrelated')
   return w
 }
 f.enroll();f.start();await sleep(25)
 assert.equal(f.created.length,1)
 assert(!existsSync(f.file))
})

const digest=b=>createHash('sha256').update(b).digest('hex')
async function previous(t){
 const f=fixture(t)
 f.enroll()
 f.start()
 await expectFile(f.file)
 f.stop()
 const old={...f.device},sqlite=join(f.dir,'slots.sqlite')
 const calls={writes:0,states:0}
 const forbidden=()=>{calls.writes++;throw Error('unexpected mutation')}
 f.registry.list=()=>f.spaces
 f.registry.archivedSessionIds=[]
 f.host.permissionPresets={resolve:()=>({sandbox:'read-only'}),current:()=> 'read-only',set:forbidden}
 const agents=f.host.agents=new Map()
 f.host.sessionController={create:forbidden,rename:forbidden,activate:forbidden,resolveAgent:forbidden,prompt:forbidden,
  async state({sessionId}){
   calls.states++
   await f.wait?.()
   return {active:true,sessionId,running:false,queue:[],pendingInput:[],cursor:0}
  }}
 const bindings=readRoster(f.dir,old)
 const db=new DatabaseSync(sqlite)
 try{
  for(const [i,b] of bindings.entries()){
   const id='session-'+randomUUID()
   f.spaces[i].sessionIds.push(id)
   agents.set(id,{id,session:{id},status:'idle',inbox:{nextTurn:[],nextStep:[]}})
   const key=digest(JSON.stringify([old.deviceId,b.project,b.role,b.workspaceId]))
   db.prepare('INSERT INTO slots VALUES(?,?,1)').run(key,id)
  }
 }finally{db.close()}
 const pins=()=>({release:old.release,roster:digest(readFileSync(f.file)),slots:digest(readFileSync(sqlite))})
 Object.assign(f.device,{release:'b'.repeat(64),canCreate:false,carry:pins()})
 f.host.companyResources.demand=()=>({release:f.device.release,rows:bindings.map((b,i)=>({
  project:b.project,reviewRole:b.role,id:'work-'+i,status:'todo',version:1,priority:5-i}))})
 f.host.reflect.provide=(_,service)=>{f.service=service;return ()=>{}}
 t.after(()=>assert.equal(calls.writes,0))
 return Object.assign(f,{old,sqlite,pins,bindings,agents,calls,read:()=>readRoster(f.dir,f.device)})
}

test('carry pins every automatic binding to its existing ready session on a different release',async t=>{
 const f=await previous(t)
 const before=f.pins()
 assert.deepEqual(f.read(),f.bindings.map((b,i)=>({...b,allowCreate:false,sessionId:f.spaces[i].sessionIds[0]})))
 assert.deepEqual(f.pins(),before)
 assert.deepEqual(readRoster(f.dir,f.old),f.bindings)
 assert.throws(()=>readRoster(f.dir,{...f.device,carry:undefined}))
 assert.throws(()=>readRoster(f.dir,{...f.device,release:f.old.release}))
 assert.throws(()=>readRoster(f.dir,{...f.device,deviceId:'other'}))
 for(const canCreate of [null,true,0,undefined])assert.throws(()=>readRoster(f.dir,{...f.device,canCreate}))
 for(const carry of [null,{}, {...before,other:1},{...before,release:'c'.repeat(64)},
    {...before,roster:'0'.repeat(64)},{...before,slots:'0'.repeat(64)},
    {...before,[Symbol('other')]:true},Object.create(before)]){
  assert.throws(()=>readRoster(f.dir,{...f.device,carry}))
 }
})
test('a manual roster or any supplied carry, even on the current release, cannot bypass enrollment',async t=>{
 const f=fixture(t)
 const data={...f.request,bindings:[{...f.request.positions[0],workspaceId:'manual'}]}
 writeFileSync(f.file,JSON.stringify(data),{mode:0o600})
 f.device.carry={release:'b'.repeat(64),roster:digest(readFileSync(f.file)),slots:'f'.repeat(64)}
 assert.throws(()=>readRoster(f.dir,f.device))
 unlinkSync(f.file)
 f.enroll();f.start();f.emit()
 await sleep(30)
 assert.equal(f.created.length,0)
})
test('revocation during workspace creation stops automatic enrollment if carry becomes present',async t=>{
 const f=fixture(t)
 const create=f.registry.create
 f.registry.create=async(...args)=>{const space=await create(...args);f.device.carry={};return space}
 f.enroll();f.start()
 await sleep(30)
 assert.equal(f.created.length,1)
 assert(!existsSync(f.file))
})
test('the original roster bytes, enrollment, directory receipts, pin and rollback state must all agree',async t=>{
 const f=await previous(t)
 assert.equal(f.read().length,2)
 for(const path of [f.file,f.grant,f.directory+'.json',join(f.dir,'slots.pin'),
  join(f.dir,'workspaces','published-'+JSON.parse(readFileSync(f.file)).enrollment)]){
  const original=readFileSync(path)
  writeFileSync(path,'{}')
  assert.throws(f.read)
  writeFileSync(path,original)
  assert.equal(f.read().length,2)
 }
 for(const suffix of ['-journal','-wal','-shm']){
  const path=f.sqlite+suffix
  writeFileSync(path,'',{mode:0o600})
  assert.throws(f.read)
  unlinkSync(path)
 }
 renameSync(f.directory,f.directory+'-retained')
 mkdirSync(f.directory,{mode:0o700})
 assert.throws(f.read)
})
test('a new digest cannot authorize unready, missing, duplicate, extra or unrelated slots',async t=>{
 for(const sql of ['UPDATE slots SET ready=0 WHERE rowid=1','DELETE FROM slots WHERE rowid=1',
  "UPDATE slots SET slot='unrelated' WHERE rowid=1",
  "INSERT INTO slots VALUES('other','other',1)",
  'CREATE TABLE duplicate AS SELECT slot,(SELECT session FROM slots LIMIT 1) AS session,ready FROM slots; DROP TABLE slots; ALTER TABLE duplicate RENAME TO slots']){
  const f=await previous(t)
  const db=new DatabaseSync(f.sqlite)
  try{db.exec(sql)}finally{db.close()}
  f.device.carry=f.pins()
  assert.throws(f.read)
 }
})
test('carry survives restart without activating offline agents and coalesces repeated refreshes',async t=>{
 const f=await previous(t)
 const [id,agent]=f.agents.entries().next().value
 f.agents.delete(id)
 f.start()
 await f.service.refresh()
 assert.equal(await f.service.probe('Demo','Reviewer'),'offline')
 assert.equal(f.service.candidates().length,1)
 f.agents.set(id,agent)
 const before=f.calls.states
 await Promise.all(Array.from({length:20},()=>f.service.refresh()))
 assert.equal(f.calls.states-before,2)
 const offers=f.service.candidates()
 assert.equal(offers.length,2)
 assert.equal(offers[0].sessionId,id)
 assert.equal(offers[0].release,f.device.release)
 assert.equal(await f.service.verify(offers[0]),true)
 assert.deepEqual(f.device.carry,f.pins())
 f.stop()
 assert.equal(f.listeners.size,0)
})
test('an in-flight check cannot survive withdrawal or silently rebind a changed slot',async t=>{
 const f=await previous(t)
 f.start()
 assert.equal(await f.service.refresh(),true)
 let resume,enter
 const entered=new Promise(resolve=>{enter=resolve})
 f.wait=()=>new Promise(resolve=>{resume=resolve;enter()})
 const inflight=f.service.probe('Demo','Reviewer')
 await entered
 const db=new DatabaseSync(f.sqlite)
 try{db.exec('DELETE FROM slots WHERE rowid=2')}finally{db.close()}
 f.wait=null
 resume()
 assert.notEqual(await inflight,'idle')
 assert.deepEqual(f.service.candidates(),[])
 assert.equal(await f.service.refresh(),false)
 const after=new DatabaseSync(f.sqlite,{readOnly:true})
 try{assert.equal(after.prepare('SELECT COUNT(*) AS n FROM slots').get().n,1)}finally{after.close()}
})
test('a checkpointed WAL database must not recreate auxiliary files during read-only validation',async t=>{
 const f=await previous(t)
 const db=new DatabaseSync(f.sqlite)
 try{db.exec('PRAGMA journal_mode=WAL')}finally{db.close()}
 const clean=()=>assert(!['-wal','-shm','-journal'].some(x=>existsSync(f.sqlite+x)))
 clean()
 f.device.carry=f.pins()
 assert.throws(f.read)
 clean()
})
test('a changed release or withdrawn grant cannot keep an old offer alive',async t=>{
 const f=await previous(t)
 f.start()
 assert.equal(await f.service.refresh(),true)
 const [offer]=f.service.candidates()
 assert(offer)
 const demand=f.host.companyResources.demand
 f.host.companyResources.demand=()=>({...demand(),release:f.old.release})
 assert.deepEqual(f.service.candidates(),[])
 f.host.companyResources.demand=demand
 f.wait=()=>{delete f.device.carry}
 assert.equal(await f.service.verify(offer),false)
 assert.deepEqual(f.service.candidates(),[])
 assert.equal(f.created.length,2)
})

function dormant(f){
 const [id,agent]=f.agents.entries().next().value
 f.agents.delete(id)
 const {project,role}=f.bindings[0]
 const header={id,cwd:join(f.dir,'workspaces',digest(JSON.stringify([project,role]))),delegationDepth:0,isSeeded:false}
 const events=['permission/preset','sandbox/mode','approval/policy','team/mode','permission/preset','sandbox/mode',
   'approval/policy','session/title'].map((type,seq)=>({type,seq,data:{}}))
 events[4].data={preset:'read-only'}
 events[5].data={mode:'read-only'}
 events[6].data={policy:'ask'}
 events[7].data={source:{kind:'user'},title:project+' · '+role,messageSeqs:[]}
 const sample={source:'prepared',header,events,cursor:7,persistedEventCount:8,inheritedEventCount:0,
   data:{async readEvents(){return events}},[Symbol.dispose](){}}
 const cold={active:false,cursor:7,running:false,queue:null,pendingInput:[]}
 const info={count:0}
 const ordinary=f.host.sessionController.state
 f.host.sessionController.state=async v=>v.sessionId===id&&!f.agents.has(id)?cold:ordinary(v)
 f.host.sessionQuery={observeSession:async target=>{assert.equal(target,id);return sample}}
 f.host.sessionController.resolveAgent=async target=>{
   assert.equal(target,id)
   info.count++
   f.agents.set(id,agent)
   return {agent}
 }
 return {id,agent,header,events,sample,cold,info}
}
test('one pending role approval is a revocable route, never a work offer or a reason to revive the session',async t=>{
 const f=await previous(t)
 const [id,agent]=f.agents.entries().next().value
 const {project,role,workspaceId}=f.bindings[0]
 const demand=f.host.companyResources.demand()
 demand.rows.push({...demand.rows[0],id:'other'})
 f.host.companyResources.demand=()=>demand
 const sample={active:true,running:true,cursor:41,pendingInput:['approval'],queue:[],reason:'private'}
 const ordinary=f.host.sessionController.state
 f.host.sessionController.state=async v=>v.sessionId===id?{...sample}:ordinary(v)
 agent.status='running'
 f.start()
 await f.service.refresh()
 assert.deepEqual(f.service.snapshot()[0],{project,role,count:2,state:'approval',head:null})
 const pick={release:f.device.release,project,role,deviceId:'local',workspaceId,sessionId:id,cursor:41}
 assert.deepEqual(f.service.approvals(),[pick])
 assert.deepEqual(f.service.candidates().map(item=>item.id),['work-1'])
 assert.equal(await f.service.offer(demand.rows[0]),null)
 assert.equal(await f.service.verify(pick),false)
 assert.equal(await f.service.verifyApproval(pick),true)
 for(const changed of [{cursor:40},{sessionId:'other'},{id:'work-0'},{role:'other'},{release:f.old.release}])
  assert.equal(await f.service.verifyApproval({...pick,...changed}),false)
 sample.cursor++
 assert.equal(await f.service.verifyApproval(pick),false)
 sample.cursor--
 sample.pendingInput=['question']
 assert.equal(await f.service.verifyApproval(pick),false)
 sample.pendingInput=['approval']
 const v=dormant(f)
 assert.equal(await f.service.verifyApproval(pick),false)
 assert.equal(v.info.count,0)
 assert.deepEqual(f.device.carry,f.pins())
})

test('approval notifications trigger a new controller read, never an answer, and only the end of work restores the offer',async t=>{
 const f=await previous(t)
 const [id,agent]=f.agents.entries().next().value
 let event
 f.host.on=(topic,listener)=>{if(topic==='session/event')event=listener;return ()=>{}}
 agent.status='running'
 const sample={active:true,running:true,cursor:10,pendingInput:[],queue:[]}
 const ordinary=f.host.sessionController.state
 f.host.sessionController.state=async v=>v.sessionId===id?{...sample}:ordinary(v)
 f.start()
 await f.service.refresh()
 const state=()=>f.service.snapshot()[0].state
 const until=async expected=>{
  for(let n=0;n<100&&state()!==expected;n++)await sleep(5)
  assert.equal(state(),expected)
 }
 assert.equal(state(),'busy')
 // The audit event precedes publication of the live remote request.
 for(let n=0;n<5;n++)event(agent.session,{type:'approval/asked'})
 await sleep(30)
 sample.cursor++;sample.pendingInput=['approval']
 await until('approval')
 assert.deepEqual(f.service.approvals().map(a=>a.cursor),[11])
 event(agent.session,{type:'approval/decided'})
 sample.cursor++;sample.pendingInput=[]
 await until('busy')
 assert.deepEqual(f.service.approvals(),[])
 assert.equal(f.service.candidates().length,1)
 agent.status='idle';sample.running=false
 event(agent.session,{type:'turn/end'})
 await until('idle')
 assert.equal(f.service.candidates().length,2)
})

test('a persisted untouched read-only role reopens by pinned id exactly once, then checks both live queues',async t=>{
 const f=await previous(t)
 const v=dormant(f)
 v.agent.inbox.nextTurn.push({id:'already queued'})
 f.start()
 await Promise.all(Array.from({length:6},()=>f.service.refresh()))
 assert.equal(v.info.count,1)
 assert.equal(await f.service.probe('Demo','Reviewer'),'busy')
 assert.equal(f.service.candidates().length,1)
 v.agent.inbox.nextTurn.length=0
 await f.service.refresh()
 assert.equal(f.service.candidates()[0].sessionId,v.id)
 assert.equal(v.info.count,1)
})
test('never reopen any archived, touched, queued, edited or unproven session',async t=>{
 for(const edit of [
   v=>v.header.id='another',v=>v.header.cwd='/other',v=>v.sample.source='live',v=>v.cold.pendingInput.push({}),
   v=>v.cold.running=true,v=>v.cold.cursor++,v=>v.sample.persistedEventCount--,v=>v.sample.inheritedEventCount++,
   v=>v.events[0].type='agent/inbox/spliced',v=>v.events[4].data.preset='other',v=>v.events[7].data.title='changed',
   v=>v.events.push({seq:8,type:'user/message'}),(v,f)=>f.registry.archivedSessionIds.push(v.id)
 ]){
  const f=await previous(t)
  const v=dormant(f)
  edit(v,f)
  f.start()
  await f.service.refresh()
  assert.equal(v.info.count,0)
  assert(!f.service.candidates().some(x=>x.sessionId===v.id))
  f.stop()
 }
})
test('compact initialization inherits ask when the read-only preset leaves it unchanged',async t=>{
 const f=await previous(t)
 const v=dormant(f)
 v.events[2].data={policy:'ask'}
 v.events.splice(6,1)
 v.events.splice(3,1)
 v.events.forEach((e,i)=>e.seq=i)
 v.sample.persistedEventCount=6
 v.cold.cursor=v.sample.cursor=5
 f.start()
 await f.service.refresh()
 assert.equal(v.info.count,1)
 assert.equal(f.service.candidates().length,2)
})
test('recovery does not retry an uncertain open or continue after revocation',async t=>{
 for(const revoke of [true,false]){
   const f=await previous(t)
   const v=dormant(f)
   if(revoke)v.sample.data.readEvents=async()=>{delete f.device.carry;return v.events}
   f.host.sessionController.resolveAgent=async()=>{v.info.count++;throw Error('unknown result')}
   f.start()
   for(let i=0;i<3;i++)await f.service.refresh()
   assert.equal(v.info.count,revoke?0:1)
   assert(!f.service.candidates().some(c=>c.sessionId===v.id))
   f.stop()
 }
})

test('subsequent restart accepts only the exact empty end-seed marker after a pristine role',async t=>{
 for(const tail of [
   [{seq:8,type:'session/end-seed',data:{}}],
   [{seq:8,type:'session/end-seed',data:{inherited:true}}],
   [{seq:8,type:'user/message',data:{}}],
   [{seq:9,type:'session/end-seed',data:{}}],
   [{seq:8,type:'session/end-seed',data:{}},{seq:9,type:'session/end-seed',data:{}}]
 ]){
   const f=await previous(t)
   const v=dormant(f)
   v.events.push(...tail)
   v.cold.cursor=v.sample.cursor=v.events.length-1
   v.sample.persistedEventCount=v.events.length
   f.start()
   await f.service.refresh()
   const allowed=tail.length===1&&tail[0].seq===8&&tail[0].type==='session/end-seed'&&!tail[0].data.inherited
   assert.equal(v.info.count,Number(allowed))
   f.stop()
 }
})

test('a missed approval event only resamples open requests until the gateway clears',async t=>{
 const f=await previous(t)
 const [id,agent]=f.agents.entries().next().value
 const sample={active:true,running:true,cursor:4,pendingInput:['approval'],queue:[]}
 const ordinary=f.host.sessionController.state
 let reads=0
 f.host.sessionController.state=async v=>{
   if(v.sessionId!==id)return ordinary(v)
   reads++
   return structuredClone(sample)
 }
 agent.status='running'
 f.start()
 await f.service.refresh()
 assert.equal(f.service.approvals().length,1)
 for(let i=0;i<3;i++)await f.service.refresh()
 // Drain filesystem notifications from the initial roster installation.
 await sleep(175)
 const before=reads,others=f.calls.states
 for(let i=0;i<60&&reads===before;i++)await sleep(50)
 assert.equal(reads,before+1)
 assert.equal(f.calls.states,others)
 assert.equal(f.service.approvals().length,1)
 sample.pendingInput=[]
 sample.running=false
 agent.status='idle'
 for(let i=0;i<60&&f.service.approvals().length;i++)await sleep(50)
 assert.equal(f.service.approvals().length,0)
 assert.equal(f.service.candidates().length,2)
 assert.equal(f.calls.writes,0)
})

test('companyRoles v1 memberSeat uses a carried idle seat without waking, assigning or mutating it',async t=>{
 const f=await previous(t)
 f.host.companyResources.demand=()=>({release:f.device.release,rows:[]})
 const cold=dormant(f),before=f.pins()
 f.start()
 await f.service.refresh({passive:true})
 const {project,role,workspaceId}=f.bindings[0]
 const check=()=>f.service.memberSeat(project,role)
 assert.equal(await check(),null)
 assert.equal(cold.info.count,0)
 f.agents.set(cold.id,cold.agent)
 assert.deepEqual(await check(),{project,role,deviceId:'local',workspaceId,sessionId:cold.id})
 cold.agent.inbox.nextTurn.push('queued')
 assert.equal(await check(),null)
 cold.agent.inbox.nextTurn=[]
 f.host.sessionController.state=async({sessionId})=>({active:true,sessionId,running:true,queue:[],pendingInput:['approval'],cursor:7})
 assert.equal(await check(),null)
 f.host.permissionPresets.current=()=> 'write'
 assert.equal(await check(),null)
 assert.deepEqual(f.service.candidates(),[])
 assert.deepEqual(f.pins(),before)
 f.stop()
 assert.equal(await check(),null)
})

test('host policy changes never rewrite an enrolled session or make a writable session eligible',async t=>{
 const f=await previous(t)
 const {project,role}=f.bindings[0],id=f.spaces[0].sessionIds[0]
 const agent=f.agents.get(id),before=f.pins()
 let notify
 f.host.on=(event,fn)=>{if(event==='session/event')notify=fn;return ()=>{}}
 f.host.permissionPresets.defaultPreset='workspace-write'
 f.host.permissionPresets.resolve=preset=>({sandbox:preset,approval:'ask'})
 f.host.permissionPresets.current=session=>session.preset??'read-only'
 f.start({permissionPolicy:[{project,role,mode:'inherit'}]})
 await f.service.refresh()
 const current=()=>f.service.permission(project,role)
 assert.deepEqual(current(),{mode:'inherit',preset:'read-only',sandbox:'read-only',approval:'ask'})
 assert.equal(f.service.permission(project,'not registered'),null)
 const pick=f.service.candidates().find(row=>row.role===role)
 assert.ok(pick)
 agent.session.preset='workspace-write'
 notify(agent.session,{type:'permission/preset'})
 assert.equal(f.service.candidates().some(row=>row.role===role),false)
 await f.service.refresh()
 assert.equal(await f.service.verify(pick),false)
 assert.deepEqual(current(),{mode:'inherit',preset:'workspace-write',sandbox:'workspace-write',approval:'ask'})
 assert.equal(await f.service.probe(project,role),'idle')
 assert.deepEqual(f.service.snapshot().find(s=>s.project===project),{
   project,role,state:'permission',hostState:'idle',readOnly:false,count:1,head:null
 })
 assert.equal(f.service.candidates().some(row=>row.role===role),false)
 assert.equal(await f.service.offer(pick),null)
 assert.equal(await f.service.memberSeat(project,role),null)
 const demand=f.host.companyResources.demand
 f.host.companyResources.demand=()=>({release:f.device.release,rows:[]})
 await f.service.refresh({passive:true})
 assert.equal(await f.service.memberSeat(project,role),null)
 f.host.companyResources.demand=demand
 agent.session.preset='read-only'
 notify(agent.session,{type:'sandbox/mode'})
 await f.service.refresh()
 assert.equal(await f.service.verify(pick),true)
 f.host.sessionController.state=async({sessionId})=>({active:true,sessionId,running:true,queue:[],pendingInput:['approval'],cursor:4})
 await f.service.refresh()
 assert.equal(f.service.approvals().length,2)
 assert.equal(f.service.candidates().length,0)
 assert.equal(current().preset,'read-only')
 f.agents.delete(id)
 assert.equal(current(),null)
 assert.deepEqual(f.pins(),before)
 f.stop()
 assert.equal(current(),null)
})

async function memberHost(t,mode='read-only'){
 const f=fixture(t)
 const {host,device,registry}=f
 const {project,role}=f.request.positions[0]
 const workspaceId='dedicated'
 const spec={project,role,workspaceId,allowCreate:true}
 const {release,deviceId}=device
 const input={project,role,deviceId,release,id:'work',version:1}
 const row={project,id:input.id,version:input.version,priority:1,status:'todo',reviewRole:'Lead',role:null,needsOwner:false}
 const space={id:workspaceId,sessionIds:[]}
 const save=(bindings=[spec])=>writeFileSync(f.file,JSON.stringify({schema:1,deviceId,release,bindings}),{mode:0o600})
 save()
 f.spaces.push(space)
 registry.list=()=>f.spaces
 registry.archivedSessionIds=[]
 const agents=host.agents=new Map(),calls=[]
 const controller=new AbortController(),options={signal:controller.signal,current:()=>true}
 host.companyResources.demand=()=>({release,rows:[row]})
 host.reflect.provide=(_,service)=>{f.service=service;return ()=>{}}
 host.permissionPresets={defaultPreset:'workspace-write',current:s=>s.preset,
   resolve:preset=>({sandbox:preset,approval:'ask'}),set(s,preset){calls.push('set');s.preset=preset}}
 host.sessionController={
   async create({sessionId,workspaceId:id}){
     calls.push('create')
     assert.equal(id,workspaceId)
     await f.beforeCreate?.()
     agents.set(sessionId,{id:sessionId,session:{id:sessionId,preset:'workspace-write'},status:'idle',inbox:{nextTurn:[],nextStep:[]}})
     space.sessionIds.push(sessionId)
     return {sessionId}
   },
   async rename({title}){calls.push('rename');await f.beforeRename?.();return {title}},
   async state({sessionId}){
     await f.beforeState?.()
     return {sessionId,active:true,running:false,queue:[],pendingInput:[],cursor:0,...f.state}
   },
   prompt(){calls.push('prompt')},resolveAgent(){calls.push('resume')},activate(){calls.push('activate')}
 }
 f.start({permissionPolicy:[{project,role,mode}]})
 await f.service.refresh({passive:true})
 const ensure=(request=input,opts=options)=>f.service.ensureMemberSeat(request,opts)
 const read=()=>f.service.memberSeat(project,role)
 return Object.assign(f,{ensure,read,input,options,controller,space,spec,save,row,calls,agents})
}

test('a current member request creates exactly one blank enrolled seat, including across a restart',async t=>{
 const f=await memberHost(t)
 assert.equal(await f.read(),null)
 assert.deepEqual(f.calls,[])
 const [seat,duplicate]=await Promise.all([f.ensure(),f.ensure()])
 const {project,role,workspaceId}=f.spec
 assert.deepEqual(seat,{project,role,workspaceId,deviceId:'local',sessionId:f.space.sessionIds[0]})
 assert.equal(duplicate,null)
 assert.deepEqual(f.calls,['create','set','rename'])
 assert.deepEqual(await f.read(),seat)
 assert.deepEqual(await f.ensure(),seat)
 assert.deepEqual(f.service.candidates(),[])
 const prior=f.service
 f.stop()
 f.start()
 await f.service.refresh({passive:true})
 assert.equal(await prior.ensureMemberSeat(f.input,f.options),null)
 assert.deepEqual(await f.ensure(),seat)
 f.state={pendingInput:['approval']}
 assert.equal(await f.ensure(),null)
 f.state={queue:['one']}
 assert.equal(await f.ensure(),null)
 f.state={running:true}
 assert.equal(await f.ensure(),null)
 assert.deepEqual(f.calls,['create','set','rename'])
})

test('only this allocation may identify itself once the completed slot is visible',async t=>{
 const f=await memberHost(t),seen=[]
 const db=new DatabaseSync(join(f.dir,'slots.sqlite'),{readOnly:true})
 t.after(()=>db.close())
 f.options.current=bound=>{
   const row=db.prepare('SELECT session,ready FROM slots').get()
   if(!row?.ready)return bound===undefined
   seen.push(bound)
   return bound?.sessionId===row.session&&bound.workspaceId===f.space.id
 }
 const seat=await f.ensure()
 assert.ok(seat)
 assert.ok(seen.length>0)
 for(const bound of seen)assert.deepEqual(bound,{workspaceId:f.space.id,sessionId:seat.sessionId})
 f.options.current=bound=>{seen.push(bound);return bound===undefined}
 assert.deepEqual(await f.ensure(),seat)
 assert.equal(seen.at(-1),undefined)
 assert.deepEqual(f.calls,['create','set','rename'])
})

test('a revoked or replaced slot after publication cannot be returned or created twice',async t=>{
 for(const revoke of ['abort','rebind']){
   const f=await memberHost(t)
   let published=false
   f.options.current=bound=>{
     if(!bound)return true
     published=true
     if(revoke==='abort')f.controller.abort()
     return revoke!=='rebind'
   }
   assert.equal(await f.ensure(),null)
   assert.equal(published,true)
   assert.deepEqual(f.calls,['create','set','rename'])
   f.stop()
 }
})

test('member creation requires exact live demand, identity, capacity, opt-in and an exclusive workspace',async t=>{
 const f=await memberHost(t), {ensure,spec,device,host,input,options,row,save}=f
 for(const request of [null,{role:input.role},...[
     {project:'other'},{id:'absent'},{version:2},{role:'other'},{deviceId:'other'},{release:'f'.repeat(64)},
     {sessionId:'supplied'},{workspaceId:'supplied'},{allowCreate:true}].map(x=>({...input,...x}))])
   assert.equal(await ensure(request),null)
 for(const bad of [null,{}, {current:()=>true},{signal:options.signal},{...options,current:()=>1},
   {...options,current:()=>{throw Error()}},{...options,signal:AbortSignal.abort()}])assert.equal(await ensure(input,bad),null)
 for(const value of [undefined,false,1,null]){
   device.canCreate=value
   assert.equal(await ensure(),null)
 }
 device.canCreate=true
 device.carry={}
 assert.equal(await ensure(),null)
 delete device.carry
 const demand=host.companyResources.demand
 for(const rows of [[],[row,row],[{...row,status:'review'}],[{...row,reviewRole:null}],
   [{...row,occupied:true}],[{...row,sessionId:'already-assigned'}],[{...row,priority:null}],
   [{...row,authorized:true}],[{...row,writerStopped:false}],[{...row,retryAt:Date.now()+60000}],
   [{...row,busy:true}],[{...row,needsOwner:true}],[{...row,handoffVersion:2}],
   [row,{...row,id:'alternate',reviewRole:spec.role}],[row,{...row,id:'alternate',role:spec.role}]]){
   host.companyResources.demand=()=>({release:device.release,rows})
   assert.equal(await ensure(),null)
 }
 host.companyResources.demand=demand
 for(const roster of [[],[spec,spec],[spec,{...spec,role:'other'}],[{...spec,allowCreate:false}],
   [{...spec,allowCreate:undefined}],[{...spec,sessionId:'existing'}],[{...spec,scope:'unknown'}]]){
   save(roster)
   assert.equal(await ensure(),null)
 }
 save()
 f.space.sessionIds.push('unregistered')
 assert.equal(await ensure(),null)
 f.space.sessionIds=[]
 f.registry.archivedSessionIds=null
 assert.equal(await ensure(),null)
 assert.deepEqual(f.calls,[])
})

test('a member inherits only the configured host preset and cannot become a read-only candidate',async t=>{
 const f=await memberHost(t,'inherit')
 assert.equal(await f.ensure(),null)
 assert.equal(await f.read(),null)
 assert.equal(await f.ensure(),null)
 assert.deepEqual(f.calls,['create','rename'])
 assert.deepEqual(f.service.candidates(),[])
 assert.equal(f.service.permission(f.spec.project,f.spec.role).preset,'workspace-write')
})

test('a cancelled or replaced member request cannot complete setup or allocate a replacement',async t=>{
 for(const revoke of [f=>{f.device.canCreate=false},f=>{f.row.busy=true},
   f=>{f.host.companyResources={...f.host.companyResources}},f=>{f.host.sessionController={...f.host.sessionController}},
   f=>{f.allowed=false},f=>{f.controller.abort()},f=>{f.save([])},f=>{f.space.sessionIds.push('other')}]){
   const f=await memberHost(t)
   f.options.current=()=>f.allowed!==false
   f.beforeCreate=()=>revoke(f)
   assert.equal(await f.ensure(),null)
   f.device.canCreate=true
   f.row.busy=false
   f.allowed=true
   f.save()
   f.stop()
   f.start()
   await f.service.refresh({passive:true})
   assert.equal(await f.ensure(f.input,{signal:new AbortController().signal,current:()=>true}),null)
   assert.deepEqual(f.calls,['create'])
   f.stop()
 }
})

test('cancellation while the controller is pending returns promptly and discards its late reply',async t=>{
 const f=await memberHost(t)
 let release
 f.beforeCreate=()=>new Promise(ok=>{release=ok;queueMicrotask(()=>f.controller.abort())})
 try{
   assert.equal(await Promise.race([f.ensure(),sleep(200,'timeout',{ref:false})]),null)
   assert.equal(await f.ensure(f.input,{signal:new AbortController().signal,current:()=>true}),null)
 }finally{release?.()}
 await sleep(5)
 assert.deepEqual(f.calls,['create'])
 assert.equal(await f.read(),null)
})

test('member checks recognize Cordis service wrappers but never an exchanged underlying service',async t=>{
 const f=await memberHost(t)
 const key=Symbol.for('cordis.original')
 const target=f.host.permissionPresets
 f.stop()
 let active=target
 Object.defineProperty(f.host,'permissionPresets',{get:()=>new Proxy(active,{
   get:(service,name)=>name===key?service:service[name]
 })})
 f.start()
 await f.service.refresh({passive:true})
 assert.ok(await f.ensure())
 assert.deepEqual(f.calls,['create','set','rename'])
 active={...target}
 assert.equal(await f.ensure(),null)
})

test('member preparation will not allocate against an outstanding host allocation',async t=>{
 const f=await memberHost(t)
 const db=new DatabaseSync(join(f.dir,'slots.sqlite'))
 try{db.prepare('INSERT INTO slots VALUES(?,?,0)').run(digest('other'), 'pending')}
 finally{db.close()}
 assert.equal(await f.ensure(),null)
 assert.deepEqual(f.calls,[])
})

test('a stale grant during controller checks or naming leaves no usable binding',async t=>{
 for(const key of ['beforeState','beforeRename']){
   const f=await memberHost(t)
   f[key]=()=>{f.row.version++}
   assert.equal(await f.ensure(),null)
   assert.equal(await f.read(),null)
   assert.deepEqual(f.calls,key==='beforeState'?['create']:['create','set','rename'])
   f.stop()
 }
})
