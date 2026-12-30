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
import {createHash} from 'node:crypto'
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
   start:()=>apply(host),emit:()=>{for(const fn of listeners)fn()},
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
