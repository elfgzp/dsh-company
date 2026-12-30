import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCompany } from '../packages/company/index.js'

const devices = () => [{ id:'desk', authorized:true, online:true, validUntil:1000, capabilities:[],
  availableMemoryMiB:128, freeDiskMiB:128, cpuPercent:5, capacity:1, active:0 }]
const source = { source:'queue', eventId:'initial', version:8, card:{
  id:'tile', project:'studio', status:'todo', sessionId:'draft', active:false, needsOwner:false, paused:false,
  writerStopped:true, busy:false, authorized:true, retryAt:null,
  requirements:{capabilities:[],memoryMiB:1,diskMiB:1,maxCpuPercent:70},
  routes:[{ deviceId:'desk', pools:[{ id:'pool',remaining:5,reserved:0,cost:1,validUntil:900,allowed:true }] }] } }
async function start(t) {
  const dir=mkdtempSync(join(tmpdir(),'receipt-'))
  const file=join(dir,'one.db')
  let at=10, command
  const observed=[],sent=[]
  const app=openCompany(file,{id:'sample',version:1,projects:['studio']},{
    devices, now:()=>at, onChange:({cause,subscriptions})=>observed.push([cause,subscriptions[0]?.status]),
    authority:()=>({confirmed:true,domain:'tile',operationId:'step',epoch:1,runId:'run',poolId:'pool',
      cardId:'tile',version:8,reservationId:'grant',deviceId:'desk',sessionId:'draft',validUntil:300}),
    async acceptIfIdle(input){
      command=input
      sent.push(input)
      return {...input,type:'accepted',sequence:1}
    }
  })
  const db=new DatabaseSync(file)
  t.after(async()=>{db.close();await app.close();rmSync(dir,{recursive:true,force:true})})
  app.receive(source)
  await app.settled()
  const event=(sequence,patch={})=>({...command,sequence,type:'tool.result',activeUntil:210,
    evidenceRef:'sample',turn:4,startSeq:5,toolSeq:9,...patch})
  const row=()=>app.snapshot()[0]
  return {app,db,row,event,sent,observed,advance:time=>at=time}
}
test('a stage write failure rolls back the receipt, attempt, card and subscription together',async t=>{
  const {app,db,event,row,observed,sent}=await start(t)
  assert.equal(row().status,'todo')
  assert.equal(row().active,false)
  db.exec("CREATE TRIGGER deny BEFORE INSERT ON company_stages BEGIN SELECT RAISE(ABORT,'test failure'); END")
  assert.throws(()=>app.receipt(event(2)),/test failure/)
  assert.equal(app.readAttempt('step').phase,'accepted')
  assert.equal(app.readAttempt('step').sequence,1)
  assert.equal(row().status,'todo')
  assert.equal(app.registry().subscriptions[0].epoch,1)
  db.exec('DROP TRIGGER deny')
  assert.equal(app.receipt(event(2)).status,'applied')
  assert.equal(app.receive(source),'duplicate')
  assert.equal(row().status,'in_progress')
  assert.equal(row().version,8)
  assert.equal(row().active,true)
  assert.equal(app.registry().subscriptions[0].epoch,2)
  assert.deepEqual(observed.at(-1),['receipt','in_progress'])
  assert.equal(sent.length,1)
})
test('a previously seen tool cannot restart activity after losing observation',async t=>{
  const {app,event,row,advance,sent}=await start(t)
  assert.equal(app.receipt(event(2)).status,'applied')
  assert.equal(app.receipt(event(2,{turn:6})).status,'conflict')
  assert.equal(app.receipt(event(3,{type:'unobserved',toolSeq:undefined})).status,'applied')
  assert.equal(row().status,'blocked')
  assert.equal(row().writerStopped,false)
  for(const bad of [{},{turn:5,toolSeq:10},{startSeq:6,toolSeq:10},{toolSeq:10,activeUntil:301},
    {toolSeq:10,activeUntil:10},{toolSeq:undefined},{turn:undefined,startSeq:undefined,toolSeq:undefined}]){
    assert.notEqual(app.receipt(event(4,bad)).status,'applied')
  }
  assert.equal(app.receipt(event(4,{toolSeq:10})).status,'applied')
  assert.equal(row().status,'in_progress')
  advance(211)
  assert.equal(row().active,false)
  assert.equal(app.registry().subscriptions[0].status,'blocked')
  assert.equal(app.readAttempt('step').sequence,4)
  const stopped={type:'stopped',writerStopped:true,reconciled:true}
  // The default fixture cursor (9) predates the renewal at 10.
  assert.equal(app.receipt(event(5,stopped)).status,'ignored')
  assert.equal(row().writerStopped,false)
  assert.equal(app.receipt(event(5,{...stopped,toolSeq:10})).status,'applied')
  assert.equal(row().writerStopped,true)
  assert.equal(row().active,false)
  assert.equal(sent.length,1)
})

test('a grant with no activity must wake review without releasing or resending',async t=>{
  const {app,row,advance,sent,observed}=await start(t)
  advance(301)
  assert.equal(row().status,'blocked')
  assert.equal(row().writerStopped,false)
  assert.equal(app.readAttempt('step').sequence,1)
  assert.deepEqual(observed.at(-1),['receipt','blocked'])
  assert.equal(sent.length,1)
})
test('proof expiry does not suppress the simultaneous deadline of another original',async t=>{
  const {app,event,advance,observed}=await start(t)
  app.receipt(event(2))
  app.receive({...source,eventId:'second',card:{...source.card,id:'second',sessionId:'next',retryAt:210,authorized:false}})
  advance(210)
  app.snapshot()
  assert.equal(observed.at(-1)[0],'deadline')
})

test('writer preflight is read-only and checks the whole grant, including historical reservation ids',async t=>{
  const {app,event,db}=await start(t)
  const grant={domain:'next',operationId:'other',epoch:1,runId:'worker',poolId:'pool',
    cardId:'second',version:9,reservationId:'new',deviceId:'desk',sessionId:'elsewhere',validUntil:300}
  assert.equal(app.canBind(grant),true)
  assert.equal(app.isOccupied('another','draft'),true)
  for(const change of [{domain:'tile'},{operationId:'step'},{cardId:'tile'},{sessionId:'draft'},
    {reservationId:'grant'},{epoch:0},{selectionHash:'wrong'}]){
    assert.equal(app.canBind({...grant,...change}),false)
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM reservations').get().n,1)
  assert.equal(app.receipt(event(2,{type:'stopped',writerStopped:true,reconciled:true,
    turn:undefined,startSeq:undefined,toolSeq:undefined})).status,'applied')
  assert.equal(app.canBind({...grant,domain:'tile'}),true)
  assert.equal(app.canBind({...grant,reservationId:'grant'}),false)
})
