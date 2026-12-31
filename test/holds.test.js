import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openHolds } from '../packages/holds/index.js'

const proof = {writerStopped:true, reconciled:true,accountedAt:101}
const pool = 'shared-allowance'
const request = (n = 1, cost = 4) => ({
  operationId:'operation-'+n, epoch:1, version:1, cardId:'task-'+n,
  runId:'attempt-'+n, domain:'scope-'+n, sessionId:'conversation-'+n,
  deviceId:'device-'+n, poolId:'quote-'+n, validUntil:150,
  selection:{quoteId:'quote-'+n,deviceId:'device-'+n,poolId:pool,provider:'garden',modelId:'fern',
    windows:['hour','week'].map(windowId => ({windowId, unit:'points', cost}))}
})
const capacity = () => ['hour','week'].map(windowId => ({
  windowId, unit:'points', remaining:10, reserved:1, sampledAt:90, validUntil:160
}))

test('a release and its exact evidence digest survive closing both ledger connections', t => {
  const dir=mkdtempSync(join(tmpdir(),'settled-node-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'holds.db')
  let at=100
  const before=book(t,path,()=>at)
  const {confirmed,...command}=before.reserve(request(),capacity())
  const stop={...proof,evidence:'0'.repeat(64)}
  assert.equal(before.isSettled(command,stop),false)
  assert.equal(before.wasSettled(command,stop.evidence),false)
  assert.equal(before.settleWithProof(command,stop),false)
  at=101
  assert.equal(before.settleWithProof(command,stop),true)
  assert.equal(before.reserved(pool,'week','points'),0)
  before.close()
  const after=book(t,path,()=>at)
  assert.equal(after.isSettled(command,stop),true)
  assert.equal(after.wasSettled(command,stop.evidence),true)
  assert.equal(after.wasSettled({...command,reservationId:'different'},stop.evidence),false)
  assert.equal(after.wasSettled(command,'a'.repeat(64)),false)
  assert.equal(after.settleWithProof(command,{...stop,accountedAt:100}),false)
  assert.equal(after.settleWithProof({...command,deviceId:'other'},stop),false)
  assert.equal(after.settleWithProof(command,stop),true)
  assert.equal(after.reserved(pool,'week','points'),0)
})

test('one accounted node backoff permits a new route without replaying the original operation',t=>{
 const dir=mkdtempSync(join(tmpdir(),'reopen-backoff-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const path=join(dir,'holds.db')
 let at=100
 const before=book(t,path,()=>at)
 const job={...request(),runId:'node:original-operation'}
 const {confirmed,...c}=before.reserve(job,capacity())
 const retry={...job,operationId:'next-operation',runId:'node:next-operation',deviceId:'device-2',
   sessionId:'another-session',poolId:'another-quote',validUntil:160,
   selection:{...job.selection,quoteId:'another-quote',deviceId:'device-2',modelId:'fallback'}}
 const stop={...proof,evidence:'2'.repeat(64)}
 assert.equal(before.settleForRetry(c,stop),false)
 at=102
 assert.equal(before.reserve(retry,capacity()),null)
 assert.equal(before.settleForRetry(c,stop),true)
 assert.equal(before.reserved(pool,'week','points'),0)
 before.close()
 const after=book(t,path,()=>at)
 assert.equal(after.wasSettledForRetry(c,stop.evidence),true)
 assert.equal(after.wasSettled(c,stop.evidence),false)
 assert.equal(after.isSettled(c,stop),false)
 assert.equal(after.settleWithProof(c,stop),false)
 assert.equal(after.settleForRetry({...c,reservationId:'incorrect'},stop),false)
 assert.equal(after.settleForRetry(c,{...stop,evidence:'3'.repeat(64)}),false)
 assert.equal(after.reserve(job,capacity()),null)
 assert.equal(after.reserve({...retry,operationId:job.operationId},capacity()),null)
 assert.equal(after.reserve({...retry,cardId:'another',poolId:job.poolId,selection:{...job.selection}},capacity()),null)
 assert.equal(after.reserve(retry,capacity())?.confirmed,true)
 assert.equal(after.settleForRetry(c,stop),true)
 assert.equal(after.reserved(pool,'week','points'),4)
})

test('a provider request can account for only one node even after opening a second ledger connection',t=>{
 const dir=mkdtempSync(join(tmpdir(),'holds-provider-'))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const path=join(dir,'holds.sqlite')
 let at=100
 const first=book(t,path,()=>at)
 const {confirmed:_,...one}=first.reserve({...request(),runId:'node:first'},capacity())
 const {confirmed:__,...two}=first.reserve({...request(2),runId:'node:second'},capacity())
 const requestProof='b'.repeat(64),otherRequest='c'.repeat(64)
 const stop={...proof,evidence:'1'.repeat(64)},otherStop={...proof,evidence:'2'.repeat(64)}
 at=102
 assert.equal(first.settleForRetry(one,stop,{requestProof}),true)
 first.close()
 const second=book(t,path,()=>at)
 assert.equal(second.wasSettledForRetry(one,stop.evidence,{requestProof}),true)
 assert.equal(second.wasSettledForRetry(one,stop.evidence,{requestProof:otherRequest}),false)
 assert.equal(second.settleForRetry(two,otherStop,{requestProof}),false)
 assert.equal(second.reserved(pool,'week','points'),4)
 assert.equal(second.settleForRetry(two,otherStop,{requestProof:otherRequest}),true)
 assert.equal(second.reserved(pool,'week','points'),0)
})

test('a historical release without an evidence row cannot sign a replay', t => {
  let at=100
  const db=book(t,':memory:',()=>at)
  const {confirmed,...command}=db.reserve(request(),capacity())
  at=101
  assert.equal(db.settle(command,proof),true)
  const stop={...proof,evidence:'a'.repeat(64)}
  assert.equal(db.wasSettled(command,stop.evidence),false)
  assert.equal(db.settleWithProof(command,stop),false)
})
test('only exact unstarted evidence releases an expired hold and permits a new attempt on the same card', t => {
  const dir=mkdtempSync(join(tmpdir(),'reopen-unstarted-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'holds.db')
  let at=100
  const db=book(t,path,()=>at)
  const first={...request(),runId:'node:first'}
  const {confirmed,...c}=db.reserve(first,capacity())
  const next={...first,operationId:'another-operation',runId:'node:retry',sessionId:'different-seat',validUntil:160}
  const evidence='1'.repeat(64)
  assert.equal(db.releaseUnstarted(c,evidence),false)
  at=150
  assert.equal(db.releaseUnstarted({...c,deviceId:'another-device'},evidence),false)
  assert.equal(db.releaseUnstarted({...c,reservationId:'incorrect'},evidence),false)
  assert.equal(db.reserve(next,capacity()),null)
  assert.equal(db.releaseUnstarted(c,evidence),true)
  assert.equal(db.reserved(pool,'week','points'),0)
  db.close()
  const after=book(t,path,()=>at)
  assert.equal(after.releaseUnstarted(c,'2'.repeat(64)),false)
  assert.equal(after.releaseUnstarted(c,evidence),true)
  assert.equal(after.wasSettled(c,evidence),false)
  assert.equal(after.reserve({...next,cardId:'unrelated'},capacity()),null)
  assert.equal(after.reserve({...next,selection:{...next.selection,modelId:'different-model'}},capacity()),null)
  assert.equal(after.reserve({...next,operationId:first.operationId},capacity()),null)
  assert.equal(after.reserve(next,capacity())?.confirmed,true)
  assert.equal(after.releaseUnstarted(c,evidence),true)
  assert.equal(after.reserved(pool,'week','points'),4)
})
function book(t,path=':memory:',now=()=>100) {
  const db = openHolds(path,{now})
  t.after(()=>db.close())
  return db
}

test('a confirmed retry returns the same reservation across connections and restarts', t => {
  const dir = mkdtempSync(join(tmpdir(),'holds-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path = join(dir,'holds.db')
  const a = book(t,path)
  const b = book(t,path)
  const job = request(1,8)
  const grant = a.reserve(job, capacity())
  assert.ok(grant?.reservationId)
  assert.deepEqual(grant,{...job,confirmed:true,reservationId:grant.reservationId})
  assert.deepEqual(b.reserve(structuredClone(job),capacity().reverse()),grant)
  assert.equal(b.reserved(pool,'week','points'),8)
  a.close()
  b.close()
  const reopened = book(t,path)
  const command = {...job,reservationId:grant.reservationId}
  assert.equal(reopened.isHeld(command),true)
  assert.deepEqual(reopened.reserve(job,capacity()),grant)
  for (const text of ['conversation-1','garden',pool,'operation-1','quote-1',grant.reservationId])
    assert.equal(readFileSync(path).includes(text),false)
})

test('all windows in the underlying pool constrain every device and quote, atomically', t => {
  const db = book(t)
  assert.equal(db.reserve(request(1),capacity()).confirmed,true)
  const next = request(2,5)
  const low = capacity()
  low[1].remaining=9
  assert.equal(db.reserve(next,low),null)
  assert.equal(db.reserved(pool,'hour','points'),4)
  const changedUnit = structuredClone(next)
  changedUnit.selection.windows[1].unit='credits'
  low[1].unit='credits'
  assert.equal(db.reserve(changedUnit,low),null)
  assert.equal(db.reserved(pool,'week','credits'),null)
  assert.equal(db.reserve(next,capacity()).confirmed,true)
  assert.equal(db.reserved(pool,'week','points'),9)
  assert.equal(db.reserve(request(3,0.01),capacity()),null)
})

test('optional individual floors remain strictly exceeded, even at decimal boundaries', t => {
  const db = book(t)
  const limits = capacity().map(row=>({...row,remaining:0.6,reserved:0.1,floor:0.2}))
  assert.ok(db.reserve(request(1,0.1),limits))
  assert.equal(db.reserve(request(2,0.2),limits),null)
  limits[0].floor=0
  assert.equal(db.reserve(request(2,0.2),limits),null)
  limits[1].floor=0.19
  assert.ok(db.reserve(request(2,0.2),limits))
  assert.equal(db.reserved(pool,'hour','points'),0.3)
  assert.equal(db.reserve(request(3,0.01),limits),null)
})

test('a reservation cannot be rebound to another execution, card, route or writer', t => {
  const db=book(t)
  const job=request(1,1)
  const other=request(2,1)
  const {reservationId}=db.reserve(job,capacity())
  for (const key of ['operationId','runId','cardId','poolId','sessionId','domain']) {
    const clash = structuredClone(other)
    clash[key]=job[key]
    if (key==='poolId') clash.selection.quoteId = job.poolId
    assert.equal(db.reserve(clash,capacity()),null,key)
  }
  for (const delta of [{validUntil:151}, {selection:{...job.selection,provider:'other'}},
    {selection:{...job.selection,modelId:'other'}}, {epoch:2,version:2}]) {
    assert.equal(db.reserve({...job,...delta},capacity()),null)
    assert.equal(db.isHeld({...job,...delta,reservationId}),false)
  }
  assert.equal(db.reserved(pool,'week','points'),1)
  assert.ok(db.reserve(other,capacity()))
})

test('expiry blocks signing but leaves capacity locked until exact stop and reconciliation', t => {
  let now = 100
  const db = book(t,':memory:',()=>now)
  const job = {...request(1),epoch:3,version:4}
  const {reservationId} = db.reserve(job,capacity())
  const cmd = {...job,reservationId}
  assert.equal(db.isHeld(cmd),true)
  now = 150
  assert.equal(db.isHeld(cmd),false)
  assert.equal(db.reserve(job,capacity()),null)
  const next = {...request(2,6),validUntil:160}
  assert.equal(db.reserve(next,capacity()),null)
  for (const invalid of [{}, {writerStopped:true}, {reconciled:true}, {...proof,writerStopped:1}])
    assert.equal(db.settle(cmd,invalid),false)
  assert.equal(db.settle({...cmd,reservationId:'other'},proof),false)
  assert.equal(db.settle({...cmd,sessionId:'other'},proof),false)
  assert.equal(db.reserved(pool,'hour','points'),4)
  assert.equal(db.settle(cmd,proof),true)
  assert.equal(db.reserved(pool,'hour','points'),0)
  assert.equal(db.isHeld(cmd),false)
  assert.equal(db.reserve({...next,cardId:job.cardId,version:4},capacity()),null)
  assert.equal(db.reserve({...next,operationId:job.operationId,cardId:job.cardId,domain:job.domain,version:5},capacity()),null)
  assert.equal(db.reserve({...next,poolId:job.poolId,selection:{...next.selection,quoteId:job.poolId}},capacity()),null)
  assert.ok(db.reserve(next,capacity()))
  assert.equal(db.settle(cmd,proof),false)
  assert.equal(db.reserved(pool,'hour','points'),6)
})

test('full route identity ignores object key order and rejects extra or malformed fields', t => {
  let at=100
  const db = book(t,":memory:",()=>at)
  const job = request()
  const {selection}=job
  const [w]=selection.windows
  for (const candidate of [null,{}, {...job,prompt:'text'}, {...job,epoch:0}, {...job,version:1.5},
    {...job,deviceId:'other'}, {...job,poolId:'other'}, {...job,domain:' padded'},
    ...[{...selection,deviceId:'other'}, {...selection,modelId:''}, {...selection,extra:true},
      {...selection,windows:[]}, {...selection,windows:[w,w]},
      ...[{...w,cost:0},{...w,cost:-1},{...w,cost:NaN},{...w,unit:'tokens'},{...w,extra:1}].map(
        changed=>({...selection,windows:[changed,selection.windows[1]]}))
    ].map(selection=>({...job,selection}))]) {
    assert.equal(db.reserve(candidate,capacity()),null)
  }
  assert.equal(db.reserved(pool,'hour','points'),0)
  const grant=db.reserve(job,capacity())
  const reordered={...job,selection:{windows:selection.windows,...selection}}
  const command={reservationId:grant.reservationId,...reordered}
  assert.equal(db.isHeld(grant),false)
  assert.equal(db.isHeld(command),true)
  at++
  assert.equal(db.settle({...command,confirmed:true},proof),false)
  assert.equal(db.settle(command,proof),true)
  assert.equal(db.reserve(job,capacity()),null)
})

test('missing, stale, duplicate or unknown external capacity fails closed', t => {
  const db = book(t)
  const job = request()
  const [one,two]=capacity()
  for (const c of [null, [], [one], [one,one], [one,two,one],
    ...[{reserved:null},{remaining:-1},{reserved:Infinity},{floor:null},{floor:NaN},{floor:-1},
      {sampledAt:101},{sampledAt:null},{validUntil:149},{unexpected:true},{windowId:'missing'}
    ].map(delta=>[{...one,...delta},two])]) {
    assert.equal(db.reserve(job,c),null)
  }
  assert.equal(db.reserved(pool,'week','points'),0)
  const broken=book(t,':memory:',()=>NaN)
  assert.equal(broken.reserve(job,capacity()),null)
  assert.equal(db.reserved(pool,'week',null),null)
})

test('reentry and a second writer cannot roll back or steal an open reservation', t => {
  const dir = mkdtempSync(join(tmpdir(),'holds-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path = join(dir,'holds.db')
  const second = book(t,path)
  let firstTry=true, local, peer
  const db=book(t,path,()=>{
    if (firstTry) {
      firstTry=false
      local=db.reserve(request(2),capacity())
      peer=second.reserve(request(2),capacity())
    }
    return 100
  })
  const grant=db.reserve(request(1,7),capacity())
  assert.ok(grant)
  assert.equal(local,null)
  assert.equal(peer,null)
  assert.equal(second.reserved(pool,'week','points'),7)
  assert.equal(second.reserve(request(2),capacity()),null)
})

test('settlement cannot predate a reservation or use a reading from the same tick', t => {
  let at=100
  const db=book(t,':memory:',()=>at)
  const job=request()
  const command={...job,reservationId:db.reserve(job,capacity()).reservationId}
  at=110
  for(const accountedAt of [undefined,99,100,111,NaN])
    assert.equal(db.settle(command,{...proof,accountedAt}),false)
  assert.equal(db.settle(command,{...proof,accountedAt:105}),true)
})

test('recovery binds the exact original request, scope and first deadline across connections', t=>{
  const dir=mkdtempSync(join(tmpdir(),'holds-'))
  t.after(()=>rmSync(dir,{recursive:true,force:true}))
  const path=join(dir,'holds.db')
  const db=book(t,path), other=book(t,path), job=request()
  const context={scope:'only-team',requestedUntil:190}
  const {confirmed,...command}=db.reserve(job,capacity(),context)
  const input={...job,validUntil:190}
  assert.deepEqual(other.recover(input,context.scope),command)
  assert.equal(other.recover(job,context.scope),null)
  assert.equal(other.recover(input,'new-team'),null)
  assert.equal(other.isHeld(command,'new-team'),false)
  assert.equal(other.reserve(job,capacity(),{...context,scope:'other'}),null)
  assert.equal(readFileSync(path).includes(context.scope),false)
})
