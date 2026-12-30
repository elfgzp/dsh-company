import {createHash,randomUUID} from 'node:crypto'
import {linkSync,mkdirSync,readdirSync,unlinkSync,writeFileSync,lstatSync,readFileSync,realpathSync,watch} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {openSlots} from './slots.js'
import {openDesk} from './desk.js'

export const name='company-roles'
export const inject=['companyResources','agents','sessionController','workspaceRegistry','permissionPresets']

function owner(path,folder=false){
  const stat=lstatSync(path)
  if(realpathSync(path)!==path||stat.mode&0o077||process.getuid&&stat.uid!==process.getuid()||
    !(folder?stat.isDirectory():stat.isFile()&&stat.nlink===1&&stat.size<=65536))throw Error('Private roster required')
}
const hash=data=>createHash('sha256').update(data).digest('hex')
const present=path=>!!lstatSync(path,{throwIfNoEntry:false})
const label=s=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=96&&!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s)
const requirePrivate=ok=>{if(!ok)throw Error('Invalid enrollment')}
function identity(path,folder=true){
  owner(path,folder)
  const st=lstatSync(path,{bigint:true})
  requirePrivate((st.mode&0o7777n)===(folder?0o700n:0o600n))
  return [st.dev,st.ino,st.birthtimeNs].join('/')
}
function enrollment(dir,device){
  const path=join(dir,'enroll.json')
  const root=identity(dir)
  identity(path,false)
  const bytes=readFileSync(path)
  const data=JSON.parse(bytes)
  const {schema,deviceId,release,positions}=data
  requirePrivate(schema===1&&Object.keys(data).length===4&&label(deviceId)&&deviceId===device?.deviceId&&
    typeof release==='string'&&/^[0-9a-f]{64}$/.test(release)&&release===device.release&&
    Array.isArray(positions)&&positions.length>0&&positions.length<=128)
  const seen=new Set()
  for(const item of positions){
    requirePrivate(item&&Object.keys(item).length===2&&label(item.project)&&label(item.role))
    seen.add(JSON.stringify([item.project,item.role]))
  }
  requirePrivate(seen.size===positions.length)
  return {schema,release,deviceId,positions,token:hash(root+':'+hash(bytes))}
}

// A directory is the cross-process claim. Never retry an uncertain create or
// adopt an existing directory on its name alone. Receipts live outside the
// workspace so the role never needs access to its enrollment records.
async function enroll(dir,registry,current){
  const file=join(dir,'roster.json'),base=join(dir,'workspaces')
  const device=current()
  if(device?.canCreate!==true||present(file)||!present(join(dir,'enroll.json'))||
    typeof registry?.findByMainDirectory!=='function'||typeof registry.create!=='function')return
  const {schema,release,deviceId,positions,token}=enrollment(dir,device)
  const complete=join(base,'published-'+token)
  function check(){
    const info=current()
    requirePrivate(info?.canCreate===true&&!present(file)&&enrollment(dir,info).token===token)
  }
  check()
  if(!present(base))mkdirSync(base,{mode:0o700})
  const parent=identity(base)
  if(present(complete))return
  const bindings=[],confirmed=[]
  for(const {project,role} of positions){
    const path=join(base,hash(JSON.stringify([project,role])))
    const proof=path+'.json'
    const title=project+' · '+role
    check()
    requirePrivate(identity(base)===parent)
    const fresh=!present(path)
    if(fresh){
      requirePrivate(!present(proof))
      mkdirSync(path,{mode:0o700})
    }
    const folder=identity(path)
    function guard(){
      check()
      requirePrivate(identity(base)===parent&&identity(path)===folder&&!readdirSync(path).length)
    }
    guard()
    let workspaceId
    if(fresh){
      const previous=await registry.findByMainDirectory(path)
      guard()
      requirePrivate(Array.isArray(previous)&&!previous.length)
      const created=await registry.create(path,title)
      guard()
      workspaceId=created?.id
    }else{
      identity(proof,false)
      const row=JSON.parse(readFileSync(proof))
      requirePrivate(row.token===token&&row.folder===folder)
      workspaceId=row.workspaceId
    }
    requirePrivate(label(workspaceId)&&!bindings.some(row=>row.workspaceId===workspaceId))
    const found=await registry.findByMainDirectory(path)
    const verify=()=>{
      guard()
      requirePrivate(Array.isArray(found)&&found.length===1&&found[0].id===workspaceId&&found[0].title===title&&
        Array.isArray(found[0].sessionIds)&&found[0].sessionIds.length===0)
    }
    verify()
    if(fresh)writeFileSync(proof,JSON.stringify({token,folder,workspaceId}),{mode:0o600,flag:'wx',flush:true})
    bindings.push({project,role,workspaceId,allowCreate:true})
    confirmed.push(verify)
  }
  for(const verify of confirmed)verify()
  const bytes=Buffer.from(JSON.stringify({schema,release,deviceId,bindings,enrollment:token}))
  requirePrivate(bytes.length<=65536)
  const stage=join(base,randomUUID()+'.tmp')
  writeFileSync(stage,bytes,{mode:0o600,flag:'wx',flush:true})
  try{
    check()
    writeFileSync(complete,hash(bytes),{mode:0o600,flag:'wx',flush:true})
    linkSync(stage,file)
  }finally{unlinkSync(stage)}
}

export function readRoster(dir,device){
  const file=join(dir,'roster.json')
  owner(dir,true)
  owner(file)
  const bytes=readFileSync(file)
  const row=JSON.parse(bytes)
  if(!device||!device.deviceId||!(/^[a-f0-9]{64}$/).test(device.release)||row.schema!==1||
    row.release!==device.release||row.deviceId!==device.deviceId||
    !Array.isArray(row.bindings)||row.bindings.length>128)throw Error('Roster not enrolled')
  if(Object.hasOwn(row,'enrollment')){
    const {token}=enrollment(dir,device)
    const proof=join(dir,'workspaces','published-'+token)
    identity(proof,false)
    requirePrivate(token===row.enrollment&&readFileSync(proof,'utf8')===hash(bytes))
  }
  return row.bindings.map(spec=>device.canCreate===true?spec:{...spec,allowCreate:false})
}
export function apply(ctx){
  const root=realpathSync(process.env.DSH_HOME||join(homedir(),'.dsh'))
  const dir=join(root,'state/company-roles')
  if(!lstatSync(dir,{throwIfNoEntry:false}))return
  owner(dir,true)
  const resources=ctx.companyResources
  if(resources.version!==1||typeof resources.roleDevice!=='function')return
  ctx.effect(()=>{
    let desk,slots,closed=false,observer,timer,local,creating
    function device(){
      const info=resources.roleDevice()
      if(!info||local&&local!==info.deviceId)throw Error('Host not enrolled')
      return info
    }
    const listeners=new Set()
    function ready(){
      if(closed)return
      if(desk)return desk
      try{
        const info=device()
        readRoster(dir,info)
        const deviceId=local=info.deviceId
        slots=openSlots(ctx,{dir,deviceId})
        desk=openDesk({resources,slots,deviceId,bindings:()=>readRoster(dir,device())})
        desk.onUpdate(()=>{
          for(const fn of listeners)try{Promise.resolve(fn()).catch(()=>{})}catch{}
        })
        return desk
      }catch{slots?.close();slots=null}
    }
    const service=Object.freeze({
      version:1,
      snapshot(){return desk?.snapshot()??[]},
      candidates(){
        try{if(desk&&readRoster(dir,device()).length)return desk.candidates()}catch{}
        return []
      },
      verify:async input=>await desk?.verify(input)??false,
      defer:(offer,retryAt,rotate)=>desk?.defer(offer,retryAt,rotate)??false,
      refresh:async()=>await ready()?.refresh()??false,
      probe:async(project,role)=>await ready()?.probe(project,role)??'offline',
      offer:async item=>await ready()?.offer(item)??null,
      onUpdate(fn){listeners.add(fn);return ()=>listeners.delete(fn)}
    })
    function wake(){
      if(closed)return
      const current=ready()
      if(current)return current.changed()
      if(creating)return
      creating=enroll(dir,ctx.workspaceRegistry,()=>closed?null:device())
        .then(()=>ready()?.changed()).catch(()=>{}).finally(()=>{creating=null})
    }
    const first=resources.onUpdate(()=>{if(!desk)wake()})
    const event=ctx.on('session/event',(_,e)=>{
      if(e.type==='turn/start'||e.type==='turn/end')wake()
    },{global:true})
    const off=ctx.reflect.provide('companyRoles',service)
    const detach=resources.attachRoleDesk?.(service)
    function inspect(){
      if(closed)return
      if(!observer)try{
        observer=watch(dir,{persistent:false},(_,file)=>{if(!file||file==='roster.json'||file==='enroll.json')wake()})
        observer.on('error',()=>{observer?.close();observer=null;wake()})
      }catch{}
      wake()
      timer=setTimeout(inspect,30000)
      timer.unref?.()
    }
    inspect()
    return ()=>{
      closed=true
      clearTimeout(timer)
      observer?.close()
      listeners.clear()
      for(const stop of [off,detach,event,first,()=>desk?.close(),()=>slots?.close()])try{stop?.()}catch{}
    }
  },'company: role sessions')
}
