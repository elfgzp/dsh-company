import test from 'node:test'
import assert from 'node:assert/strict'
import { openTransferQueue } from '../packages/company/index.js'

function fixture(t) {
  const f={time:10,blocked:new Set(),sent:[],tickets:[],writes:[],open:true}
  const offer=(id,priority)=>({eventId:'offer-'+id,card:{id,project:'project',status:'todo',
    role:'review',priority,sessionId:'session-'+id,title:'private'},previousVersion:1,version:2,validUntil:70})
  f.low=offer('other',1);f.high=offer('main',10)
  f.current={complete:true,issuedAt:9,validUntil:60,transfers:[f.low,f.high]}
  const q=openTransferQueue({
    now:()=>f.time,read:()=>f.current,
    inspect:row=>!f.blocked.has(row.card.id)?{priority:row.card.priority}:null,
    publish:rows=>{f.writes.push(rows);f.tickets=rows},
    async attempt(row,valid){
      f.sent.push(row.card.id)
      if(f.pause)await f.pause
      if(!valid())return {status:'hold'}
      return {status:f.results?.[row.card.id]??'accepted'}
    }})
  t.after(q.close)
  return {q,f}
}
test('the budget sees the approved next revision, without command payload or session identifiers',async t=>{
  const {q,f}=fixture(t)
  f.blocked.add('other')
  assert.equal((await q.wake()).status,'accepted')
  assert.deepEqual(f.tickets,[{id:'main',version:2,status:'todo',project:'project',role:'review'}])
  assert.deepEqual(f.sent,['main'])
})
test('coalesces callbacks, skips deferred cards and stops on ambiguous delivery',async t=>{
  const {q,f}=fixture(t)
  f.results={main:'deferred',other:'reconcile'}
  const all=await Promise.all(Array.from({length:58},()=>q.wake()))
  assert.ok(all.every(x=>x.status==='reconcile'))
  assert.deepEqual(f.sent,['main','other'])
  assert.equal(f.writes.length,1)
  f.results.main='reconcile'
  await q.wake()
  assert.deepEqual(f.sent,['main','other','main'])
  assert.equal(f.writes.length,1)
})
test('withdrawal, expiry, conflicting scope or a replaced command cannot reach a worker',async t=>{
  for(const mode of ['notComplete','closed','duplicate','changed','expired','lost','event']){
    const {q,f}=fixture(t)
    let release
    f.pause=new Promise(ok=>{release=ok})
    const result=q.wake()
    await new Promise(resolve=>setImmediate(resolve))
    if(mode==='notComplete')f.current.complete=false
    if(mode==='closed')q.close()
    if(mode==='duplicate')f.current.transfers.push({...f.high})
    if(mode==='changed')f.high.card.sessionId='elsewhere'
    if(mode==='expired')f.time=65
    if(mode==='lost')f.current=null
    if(mode==='event')f.low.eventId=f.high.eventId
    release()
    assert.notEqual((await result).status,'accepted',mode)
    assert.deepEqual(f.sent,['main'],mode)
  }
})
test('deadline and release hints cannot mint approval, stale requests retire',async t=>{
  const {q,f}=fixture(t)
  f.results={main:'deferred',other:'hold'}
  await q.wake()
  assert.equal(f.tickets.length,2)
  f.current.issuedAt=500
  await q.wake()
  assert.deepEqual(f.tickets,[])
  assert.equal(f.sent.length,2)
  q.close()
  assert.equal((await q.wake()).status,'hold')
})

test('one resource read for the entire pass, no stale pass after asynchronous measurement',async()=>{
  const f={measure:0,sent:[],live:true}
  const transfers=Array.from({length:70},(_,i)=>({eventId:'evt'+i,previousVersion:1,version:2,validUntil:100,
    card:{id:'c'+i,project:'p',status:'todo',role:'r'}}))
  const q=openTransferQueue({read:()=>f.live?{issuedAt:5,validUntil:80,complete:true,transfers}:null,
    inspect:()=>({priority:1}),publish:()=>{},now:()=>10,
    async prepare(){f.measure++;if(f.measure===2)f.live=false},
    async attempt(row){f.sent.push(row.eventId);return {status:'deferred'}}})
  await q.wake()
  assert.equal(f.measure,1)
  assert.equal(f.sent.length,70)
  await q.wake()
  assert.equal(f.measure,2)
  assert.equal(f.sent.length,70)
  q.close()
})

test('desk nominations require an inspected and unchanged batch, without repeating admission on every view',async t=>{
 const {q,f}=fixture(t)
 let reads=0
 f.blocked.has=()=>{reads++;return false}
 assert.deepEqual(q.nominations(),[])
 await q.wake()
 const [head]=q.nominations()
 assert.deepEqual(head,{id:'main',version:2,status:'todo',project:'project',role:'review'})
 head.id='modified'
 for(let i=0;i<50;i++)assert.equal(q.nominations()[0].id,'main')
 assert.equal(reads,2)
 f.high.card.sessionId='changed'
 assert.deepEqual(q.nominations(),[])
 await q.wake()
 assert.equal(q.nominations().length,2)
 f.current.transfers.shift()
 assert.deepEqual(q.nominations(),[])
 await q.wake()
 assert.equal(q.nominations().length,1)
 f.time=60
 assert.deepEqual(q.nominations(),[])
 f.time=10
 f.high.validUntil=21
 await q.wake()
 f.time=21
 assert.deepEqual(q.nominations(),[])
 q.close()
 assert.deepEqual(q.nominations(),[])
})
