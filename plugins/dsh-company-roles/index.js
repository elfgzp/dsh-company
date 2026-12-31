import {createHash,randomUUID} from 'node:crypto'
import {linkSync,mkdirSync,readdirSync,unlinkSync,writeFileSync,lstatSync,readFileSync,realpathSync,watch} from 'node:fs'
import {join} from 'node:path'
import {homedir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {isDeepStrictEqual as same} from 'node:util'
import {openSlots,placement,bounded,creationPolicy} from './slots.js'
import {openDesk} from './desk.js'

export const name='company-roles'
export const inject=['companyResources','agents','sessionController','sessionQuery','workspaceRegistry','permissionPresets']

function owner(path,folder=false,max=65536){
  const stat=lstatSync(path)
  if(realpathSync(path)!==path||stat.mode&0o077||process.getuid&&stat.uid!==process.getuid()||
    !(folder?stat.isDirectory():stat.isFile()&&stat.nlink===1&&stat.size<=max))throw Error('Private roster required')
}
const hash=data=>createHash('sha256').update(data).digest('hex')
const present=path=>!!lstatSync(path,{throwIfNoEntry:false})
const label=s=>typeof s==='string'&&s.trim()===s&&s.length>0&&s.length<=96&&!/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(s)
const requirePrivate=ok=>{if(!ok)throw Error('Invalid enrollment')}
function identity(path,folder=true,max){
  owner(path,folder,max)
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
  if(device?.canCreate!==true||'carry' in device||present(file)||!present(join(dir,'enroll.json'))||
    typeof registry?.findByMainDirectory!=='function'||typeof registry.create!=='function')return
  const {schema,release,deviceId,positions,token}=enrollment(dir,device)
  const complete=join(base,'published-'+token)
  function check(){
    const info=current()
    requirePrivate(info?.canCreate===true&&!('carry' in info)&&!present(file)&&enrollment(dir,info).token===token)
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

const digest=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value)
function carryPins(device){
  const pins=Object.getOwnPropertyDescriptor(device,'carry')?.value
  requirePrivate(device.canCreate===false&&pins&&[Object.prototype,null].includes(Object.getPrototypeOf(pins))&&
    Reflect.ownKeys(pins).length===3&&['release','roster','slots'].every(key=>{
      const field=Object.getOwnPropertyDescriptor(pins,key)
      return field?.enumerable&&digest(field.value)
    })&&digest(device.release)&&device.release!==pins.release)
  return {...pins}
}

// Reject partial registries. No registration, session lookup or database
// creation is allowed while checking a previous deployment's evidence.
function carriedSessions(dir,expected,count){
  const path=join(dir,'slots.sqlite'),pin=join(dir,'slots.pin')
  function verify(){
    const key=identity(dir)+'/'+identity(path,false,4*1024*1024)
    identity(pin,false)
    requirePrivate(!['-wal','-shm','-journal'].some(suffix=>present(path+suffix))&&readFileSync(pin,'utf8')===key)
    // A checkpointed WAL file can create sidecars even when opened read-only.
    // The stored write/read format bytes must both indicate rollback mode.
    const bytes=readFileSync(path)
    requirePrivate(bytes[18]===1&&bytes[19]===1&&hash(bytes)===expected)
    return key
  }
  const key=verify()
  const db=new DatabaseSync(path,{readOnly:true})
  try{
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN')
    requirePrivate(db.prepare("SELECT type FROM sqlite_schema WHERE name='slots'").get()?.type==='table')
    const rows=db.prepare('SELECT slot,session,ready FROM slots LIMIT 129').all()
    const sessions=new Map(rows.map(r=>[r.slot,r.session]))
    requirePrivate(rows.length===count&&sessions.size===count&&new Set(sessions.values()).size===count&&
      rows.every(r=>r.ready===1&&typeof r.session==='string'&&
        /^session-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(r.session)))
    return sessions
  }finally{db.close();requirePrivate(verify()===key)}
}

function reuse(dir,row,device,pins){
  const base=join(dir,'workspaces')
  identity(base)
  const {token,positions}=enrollment(dir,{deviceId:device.deviceId,release:pins.release})
  requirePrivate(Object.keys(row).length===5&&row.enrollment===token&&row.bindings.length===positions.length)
  const proof=join(base,'published-'+token)
  identity(proof,false)
  requirePrivate(readFileSync(proof,'utf8')===pins.roster)
  const sessions=carriedSessions(dir,pins.slots,positions.length)
  const workspaces=new Set()
  return positions.map(({project,role},i)=>{
    const spec=row.bindings[i],workspaceId=spec.workspaceId
    requirePrivate(same(spec,{project,role,workspaceId,allowCreate:true})&&label(workspaceId)&&!workspaces.has(workspaceId))
    workspaces.add(workspaceId)
    const path=join(base,hash(JSON.stringify([project,role])))
    identity(path+'.json',false)
    requirePrivate(same(JSON.parse(readFileSync(path+'.json')),{token,folder:identity(path),workspaceId}))
    const key=hash(JSON.stringify([device.deviceId,project,role,workspaceId]))
    const sessionId=sessions.get(key)
    requirePrivate(sessionId)
    return {project,role,workspaceId,allowCreate:false,sessionId}
  })
}

export function readRoster(dir,device){
  const file=join(dir,'roster.json')
  owner(dir,true)
  owner(file)
  const bytes=readFileSync(file)
  const row=JSON.parse(bytes)
  if(!device||!device.deviceId||!digest(device.release)||row.schema!==1||row.deviceId!==device.deviceId||
    !Array.isArray(row.bindings)||row.bindings.length>128)throw Error('Roster not enrolled')
  if('carry' in device){
    const pins=carryPins(device)
    identity(file,false)
    requirePrivate(row.release===pins.release&&hash(bytes)===pins.roster)
    return reuse(dir,row,device,pins)
  }
  requirePrivate(row.release===device.release)
  if(Object.hasOwn(row,'enrollment')){
    const {token}=enrollment(dir,device)
    const proof=join(dir,'workspaces','published-'+token)
    identity(proof,false)
    requirePrivate(token===row.enrollment&&readFileSync(proof,'utf8')===hash(bytes))
  }
  return row.bindings.map(spec=>device.canCreate===true?spec:{...spec,allowCreate:false})
}
// A cold controller can read the stored cursor, but has no live inbox. Only
// reopen a pinned, untouched enrollment. Never retry an uncertain open, resume
// a queue or turn a passive sample into an idle verdict.
async function reopen(ctx,dir,binding,valid,attempted){
  const {project,role,workspaceId,sessionId}=binding
  const api=ctx.sessionController
  const query=ctx.sessionQuery
  const path=join(dir,'workspaces',hash(JSON.stringify([project,role])))
  const compact=['permission/preset','sandbox/mode','approval/policy','permission/preset','sandbox/mode','session/title']
  const full=['permission/preset','sandbox/mode','approval/policy','team/mode',
    'permission/preset','sandbox/mode','approval/policy','session/title']
  const layouts=[compact,full].flatMap(types=>[types,[...types,'session/end-seed']])
  function check(signal){
    requirePrivate(!signal.aborted&&!attempted.has(sessionId)&&valid()&&!ctx.agents.get(sessionId)&&
      !placement(ctx,workspaceId,sessionId)&&ctx.permissionPresets.resolve('read-only')?.sandbox==='read-only')
  }
  async function inactive(signal,expected){
    check(signal)
    const s=await api.state({sessionId},signal)
    check(signal)
    requirePrivate(s?.active===false&&s.running===false&&s.queue===null&&same(s.pendingInput,[])&&
      (s.sessionId===undefined||s.sessionId===sessionId))
    const types=layouts.find(row=>row.length-1===s.cursor)
    requirePrivate(types&&(!expected||types===expected))
    return types
  }
  await bounded(async signal=>{
    const types=await inactive(signal)
    const matches=await ctx.workspaceRegistry.findByMainDirectory(path)
    check(signal)
    requirePrivate(Array.isArray(matches)&&matches.length===1&&matches[0].id===workspaceId)
    const obs=await query.observeSession(sessionId,{projectionMode:'none',signal})
    try{
      check(signal)
      requirePrivate(obs.source==='prepared'&&obs.header?.id===sessionId&&obs.header.cwd===path&&
        !obs.header.isSeeded&&!obs.header.delegationDepth&&obs.inheritedEventCount===0&&
        obs.persistedEventCount===types.length&&obs.cursor===types.length-1)
      const events=await obs.data.readEvents(0,types.length)
      check(signal)
      requirePrivate(Array.isArray(events)&&events.length===types.length&&
        types.every((type,i)=>events[i].seq===i&&events[i].type===type))
      // On first load, the Web host persists this empty lifecycle marker.
      // A seeded suffix, any input or an extra marker is not a clean restart.
      if(types.at(-1)==='session/end-seed')requirePrivate(same(events.at(-1).data,{}))
      const short=types.length<=compact.length+1
      const p=short?3:4,policy=short?2:6,title=events[types.indexOf('session/title')].data
      requirePrivate(
        events[p].data.preset==='read-only'&&events[p+1].data.mode==='read-only'&&
        events[policy].data.policy==='ask'&&title.source?.kind==='user'&&
        title.title===project+' · '+role&&same(title.messageSeqs,[]))
    }finally{obs?.[Symbol.dispose]()}
    await inactive(signal,types)
    check(signal)
    attempted.add(sessionId)
    const reply=await api.resolveAgent(sessionId)
    requirePrivate(reply?.agent&&ctx.agents.get(sessionId)===reply.agent&&valid())
  },5000)
}

// openSlots accepts an explicit session id as a request to register a
// missing entry. A carry must only inspect an existing entry. Recheck the
// pinned roster both before and after the asynchronous host state request.
function carriedDesk(resources,slots,bindings,release,ctx,dir){
  const attempted=new Set()
  return {
    resources:{
      demand(){
        const data=resources.demand()
        requirePrivate(data.release===release)
        return data
      },
      onUpdate:fn=>resources.onUpdate(fn)
    },
    slots:{
      carried:true,
      async resolve({project,role,workspaceId,sessionId},options){
        const lookup=()=>bindings().find(r=>r.project===project&&r.role===role&&r.workspaceId===workspaceId)
        const before=lookup()
        requirePrivate(before&&(!sessionId||sessionId===before.sessionId))
        const valid=()=>same(before,lookup())
        const inspect=async()=>{
          const result=await slots.resolve({project,role,workspaceId,allowCreate:false},options)
          requirePrivate(result.created===false&&result.sessionId===before.sessionId&&valid())
          return result
        }
        const result=await inspect()
        if(options?.passive||result.state!=='offline'||ctx.agents.get(before.sessionId))return result
        try{await reopen(ctx,dir,before,valid,attempted)}catch{return result}
        return inspect()
      }
    }
  }
}

export function apply(ctx,config={}){
  const permissionPolicy=creationPolicy(config.permissionPolicy)
  const root=realpathSync(process.env.DSH_HOME||join(homedir(),'.dsh'))
  const dir=join(root,'state/company-roles')
  if(!lstatSync(dir,{throwIfNoEntry:false}))return
  owner(dir,true)
  const resources=ctx.companyResources
  if(resources.version!==1||typeof resources.roleDevice!=='function')return
  ctx.effect(()=>{
    let desk,slots,closed=false,observer,timer,local,creating,carrying=false,readPermission
    function device(){
      const info=resources.roleDevice()
      if(!info||local&&local!==info.deviceId)throw Error('Host not enrolled')
      return info
    }
    const listeners=new Set()
    // A gateway cancellation can have no corresponding turn event. Only
    // sample existing pending positions while the gateway is waiting.
    let pendingTimer,sampling=false
    function followApprovals(){
      if(closed||!desk?.approvals().length){
        clearTimeout(pendingTimer)
        pendingTimer=undefined
        return
      }
      if(sampling||pendingTimer)return
      pendingTimer=setTimeout(async()=>{
        pendingTimer=undefined
        sampling=true
        try{
          const picks=desk.approvals()
          for(const pick of picks){
            if(closed)return
            if(!await desk.verifyApproval(pick)){
              desk.interaction(pick.sessionId)
              break
            }
          }
        }finally{
          sampling=false
          followApprovals()
        }
      },2000)
      pendingTimer.unref?.()
    }
    function ready(){
      if(closed)return
      if(desk)return desk
      try{
        const info=device(),{deviceId,release}=info
        carrying='carry' in info
        const pins=carrying?carryPins(info):null
        const bindings=()=>{
          const current=device()
          requirePrivate(!closed&&current.deviceId===deviceId&&
            (pins?current.release===release&&same(carryPins(current),pins):!('carry' in current)))
          return readRoster(dir,current)
        }
        bindings()
        local=deviceId
        slots=openSlots(ctx,{dir,deviceId,permissionPolicy})
        const ports=pins?carriedDesk(resources,slots,bindings,release,ctx,dir):{resources,slots}
        desk=openDesk({...ports,deviceId,bindings})
        readPermission=(project,role)=>{
          const seats=()=>bindings().filter(b=>b.project===project&&b.role===role)
          const before=seats()
          if(before.length!==1)return null
          const result=slots.permission(before[0])
          return result&&same(before,seats())?result:null
        }
        desk.onUpdate(()=>{
          followApprovals()
          for(const fn of listeners)try{Promise.resolve(fn()).catch(()=>{})}catch{}
        })
        return desk
      }catch{slots?.close();slots=null}
    }
    const service=Object.freeze({
      version:1,
      snapshot(){return desk?.snapshot()??[]},
      permission(project,role){
        try{return !closed&&desk?readPermission(project,role):null}catch{return null}
      },
      // The desk always checks the current bindings before returning candidates.
      candidates:()=>desk?.candidates()??[],
      approvals:()=>desk?.approvals()??[],
      verifyApproval:async input=>await desk?.verifyApproval(input)??false,
      registered:input=>carrying&&desk?.registered(input)===true,
      memberSeat:async(project,role)=>await desk?.memberSeat(project,role)??null,
      ensureMemberSeat:(request,options)=>desk?.ensureMemberSeat(request,options)??Promise.resolve(null),
      verify:async input=>await desk?.verify(input)??false,
      defer:(offer,retryAt,rotate)=>desk?.defer(offer,retryAt,rotate)??false,
      refresh:async options=>await ready()?.refresh(options)??false,
      probe:async(project,role)=>await ready()?.probe(project,role)??'offline',
      offer:async(item,options)=>await ready()?.offer(item,options)??null,
      onUpdate(fn){listeners.add(fn);return ()=>listeners.delete(fn)}
    })
    function wake(){
      if(closed)return
      const current=ready()
      if(current)return current.changed()
      if(carrying||creating)return
      creating=enroll(dir,ctx.workspaceRegistry,()=>closed?null:device())
        .then(()=>ready()?.changed()).catch(()=>{}).finally(()=>{creating=null})
    }
    const first=resources.onUpdate(()=>{if(!desk)wake()})
    const event=ctx.on('session/event',(session,e)=>{
      if(e.type==='turn/start'||e.type==='turn/end')wake()
      if(['permission/preset','sandbox/mode','approval/policy'].includes(e.type)&&slots?.tracks(session?.id))desk?.changed()
      if(e.type==='approval/asked'||e.type==='approval/decided')desk?.interaction(session?.id)
    },{global:true})
    const off=ctx.reflect.provide('companyRoles',service)
    const detach=resources.attachRoleDesk?.(service)
    function inspect(){
      if(closed)return
      if(!observer)try{
        observer=watch(dir,{persistent:false},(_,file)=>{
          if(!file||file==='roster.json'||file==='enroll.json'||carrying&&file.startsWith('slots.'))wake()
        })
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
      clearTimeout(pendingTimer)
      listeners.clear()
      for(const stop of [off,detach,event,first,()=>desk?.close(),()=>slots?.close()])try{stop?.()}catch{}
    }
  },'company: role sessions')
}
