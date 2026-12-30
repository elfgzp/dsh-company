import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,rmSync} from 'node:fs'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {DatabaseSync} from 'node:sqlite'
import {openSlots} from '../slots.js'
import {openDesk} from '../desk.js'

function fixture(t,n=6){
  t.mock.timers.enable({apis:['Date','setTimeout'],now:1000000})
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'review-recovery-')))
  const file=join(dir,'slots.sqlite')
  const state={workspaceId:'work',release:'a'.repeat(64),deviceId:'local'}
  let sessionId
  const agent={session:{},status:'idle',inbox:{nextTurn:[],nextStep:[]}}
  const ctx={
    workspaceRegistry:{archivedSessionIds:[],list:()=>[{id:state.workspaceId,sessionIds:[sessionId]}]},
    permissionPresets:{current:()=> 'read-only',resolve:()=>({sandbox:'read-only'})},
    sessionController:{state:async()=>({sessionId,active:true,running:false,cursor:1,queue:[],pendingInput:[]})}
  }
  const rows=Array.from({length:n},(_,i)=>({project:'private-project',reviewRole:'worker',version:1,
    id:'private-item-'+i,priority:500-i,status:'todo'}))
  let desk,slots
  const close=()=>{desk?.close();slots?.close()}
  t.after(()=>{close();rmSync(dir,{recursive:true,force:true})})
  async function boot(){
    close()
    const {deviceId,workspaceId}=state
    sessionId=JSON.stringify(['private-session',deviceId,workspaceId,rows[0].project,rows[0].reviewRole])
    agent.id=agent.session.id=sessionId
    ctx.agents=new Map([[sessionId,agent]])
    slots=openSlots(ctx,{dir,deviceId})
    const bindings=()=>[{project:rows[0].project,role:rows[0].reviewRole,workspaceId,sessionId}]
    const resources={onUpdate:()=>()=>{},demand:()=>({release:state.release,rows})}
    desk=openDesk({resources,bindings,slots,deviceId})
    await desk.refresh()
  }
  const head=()=>desk.candidates()[0]
  const move=()=>assert.equal(desk.defer(head(),Date.now()+120000,true),true)
  const db=fn=>{
    const conn=new DatabaseSync(file)
    try{return fn(conn)}finally{conn.close()}
  }
  return {state,agent,rows,close,boot,head,move,db,refresh:()=>desk.refresh(),tick:n=>t.mock.timers.tick(n),
    replay:item=>desk.defer(item,Date.now()+120000,true),changed:()=>desk.changed()}
}

test('restart between defer and rescan moves through the whole long position',async t=>{
  const f=fixture(t,116)
  await f.boot()
  for(let n=0;n<116;n++){
    assert.equal(f.head().id,f.rows[n].id)
    f.move()
    f.tick(30000)
    if((n+1)%30===0)await f.boot()
    else await f.refresh()
  }
  await f.boot()
  assert.equal(f.head().id,f.rows[0].id)
})

test('same binding preserves the remaining wait and arms a wake without a new event',async t=>{
  const f=fixture(t,1)
  await f.boot()
  f.move()
  f.close()
  f.tick(119999)
  await f.boot()
  assert.equal(f.head(),undefined)
  f.tick(1)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(f.head().id,f.rows[0].id)
})

test('a changed release, role, project, stage or revision never inherits a review',async t=>{
  const f=fixture(t)
  await f.boot()
  f.move()
  f.close()
  const first=f.rows[0]
  for(const patch of [{status:'blocked'},{version:2},{id:'new'},{reviewRole:'other'},{project:'other'}]){
    f.rows[0]={...first,...patch}
    await f.boot()
    assert.equal(f.head()?.id,f.rows[0].id)
    f.close()
  }
  f.rows[0]=first
  for(const patch of [{deviceId:'other'},{workspaceId:'other'},{release:'b'.repeat(64)}]){
    const before={...f.state}
    Object.assign(f.state,patch)
    await f.boot()
    assert.equal(f.head()?.id,first.id)
    f.close()
    Object.assign(f.state,before)
  }
})

test('a repeated wake and stale defer cannot skip the next item after first registration',async t=>{
  const f=fixture(t)
  await f.boot()
  const item=f.head()
  f.move()
  assert.equal(f.replay(item),false)
  await f.boot()
  f.changed()
  f.changed()
  await f.refresh()
  assert.equal(f.replay(item),false)
  assert.equal(f.head()?.id,f.rows[1].id)
  assert.equal(f.db(db=>db.prepare('SELECT count(*) AS n FROM slots WHERE ready=1').get().n),1)
})

test('a competing writer does not prevent yielding; a missing hint restarts review',async t=>{
  const f=fixture(t)
  await f.boot()
  const first=f.head()
  f.db(db=>{
    db.exec('BEGIN IMMEDIATE')
    try{f.move()}finally{db.exec('ROLLBACK')}
  })
  await f.refresh()
  assert.equal(f.head()?.id,f.rows[1].id)
  await f.boot()
  assert.deepEqual(f.head(),first)
})

test('a clock rollback, excessive wait or duplicate key invalidates the entire hint',async t=>{
  const f=fixture(t)
  await f.boot()
  const first=f.head()
  for(const corrupt of [
    row=>row.saved++,
    row=>row.entries[0][1]=row.saved+300001,
    row=>row.entries.push(row.entries[0])
  ]){
    f.move()
    f.close()
    f.db(db=>{
      const row=db.prepare('SELECT * FROM role_rotation').get()
      row.entries=JSON.parse(row.payload)
      corrupt(row)
      db.prepare('UPDATE role_rotation SET saved=?,payload=?').run(row.saved,JSON.stringify(row.entries))
    })
    await f.boot()
    assert.deepEqual(f.head(),first)
  }
})

test('read-only delay is optional and isolated from the registered session',async t=>{
  const f=fixture(t)
  await f.boot()
  const first=f.head()
  f.move()
  f.close()
  f.db(db=>{
    const row=db.prepare('SELECT * FROM role_rotation').get()
    assert.doesNotMatch(JSON.stringify(row),/private-|worker|work"/)
    assert.equal(db.prepare('SELECT count(*) AS n FROM slots').get().n,1)
    db.prepare('UPDATE role_rotation SET payload=?').run('invalid')
  })
  await f.boot()
  assert.deepEqual(f.head(),first)
  f.move()
  f.close()
  f.agent.status='running'
  await f.boot()
  assert.equal(f.head(),undefined)
  f.agent.status='idle'
  await f.refresh()
  assert.equal(f.head().id,f.rows[1].id)
})
