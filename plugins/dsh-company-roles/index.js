import {lstatSync,readFileSync,realpathSync,watch} from 'node:fs'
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
export function readRoster(dir,device){
  const file=join(dir,'roster.json')
  owner(dir,true)
  owner(file)
  const row=JSON.parse(readFileSync(file))
  if(!device||!device.deviceId||!(/^[a-f0-9]{64}$/).test(device.release)||row.schema!==1||
    row.release!==device.release||row.deviceId!==device.deviceId||
    !Array.isArray(row.bindings)||row.bindings.length>128)throw Error('Roster not enrolled')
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
    let desk,slots,closed=false,observer,timer,local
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
    const wake=()=>{if(!closed)ready()?.changed()}
    const first=resources.onUpdate(()=>{if(!desk)wake()})
    const event=ctx.on('session/event',(_,e)=>{
      if(e.type==='turn/start'||e.type==='turn/end')wake()
    },{global:true})
    const off=ctx.reflect.provide('companyRoles',service)
    const detach=resources.attachRoleDesk?.(service)
    function inspect(){
      if(closed)return
      if(!observer)try{
        observer=watch(dir,{persistent:false},(_,file)=>{if(!file||file==='roster.json')wake()})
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
