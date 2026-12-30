import test from 'node:test'
import assert from 'node:assert/strict'
import { followAttempt } from '../packages/sessions/index.js'
import { openJournal } from '../packages/runtime/index.js'

const command = Object.freeze({
  operationId:'job', epoch:1, deviceId:'device', runId:'attempt', sessionId:'session',
  cardId:'card', version:2, domain:'workspace', poolId:'pool', reservationId:'hold'
})
const binding = Object.freeze({ ...command, turn:3, startSeq:20, validUntil:5000 })
const startEvent = { sessionId:'session', event:{ type:'turn/start', seq:20, time:990, data:{ turn:3 } } }
const tick = () => new Promise(resolve => setImmediate(resolve))

function host(t) {
  let state = { ...command, phase:'accepted', sequence:1 }
  const listeners = new Map(), events = [], streams = []
  const ctx = {
    on(type, callback) {
      if (!listeners.has(type)) listeners.set(type,new Set())
      const group = listeners.get(type)
      group.add(callback)
      return () => group.delete(callback)
    },
    sessionController:{ observeState(input,signal) {
      return new ReadableStream({ start(controller) {
        streams.push({controller,signal,input})
        signal.addEventListener('abort', () => { try { controller.close() } catch {} })
      } })
    } }
  }
  const company = {
    readAttempt(key) { return key === command.operationId ? structuredClone(state) : null },
    receipt(event) {
      events.push(event)
      const active = event.type === 'tool.result'
      state = { ...state, sequence:event.sequence, phase:active ? 'active' : 'accepted',
        turn:event.turn, startSeq:event.startSeq, toolSeq:event.toolSeq ?? state.toolSeq,
        activeUntil:event.activeUntil ?? 0 }
      return { status:'applied', state:structuredClone(state) }
    }
  }
  function event(type,seq,data={},time=995) {
    for (const fn of listeners.get('session/event') ?? [])
      fn({id:'session'},{type,seq,time,data:{turn:3,...data}})
  }
  return {
    events, streams, company, ctx,
    get attempt() { return state },
    follow(patch={},options={}) {
      const stop = followAttempt(ctx, { ...binding, ...patch }, company, {now:()=>1000,startEvent,...options})
      t.after(stop)
      return stop
    },
    event,
    proof(seq=22, time=995) {
      const callId = 'sensitive-'+seq
      event('tool/call',seq-1,{step:1,callId},time)
      event('tool/result',seq,{step:1,message:{role:'tool',source:{kind:'tool',callId},
        toolCallId:callId,content:'do not retain'}},time)
    },
    async sample(patch={}) {
      streams.at(-1).controller.enqueue({cursor:22,active:true,running:true,queue:[],pendingInput:[],...patch})
      await tick()
    }
  }
}

test('follows a signed turn and records only the reference to each live tool result', async t => {
  const h = host(t)
  const stop = h.follow()
  assert.equal(typeof stop,'function')
  assert.deepEqual(h.streams[0].input,{sessionId:'session'})
  h.proof()
  assert.deepEqual(h.events,[])
  await h.sample()
  await h.sample({queue:[{body:'do not retain'}]})
  assert.deepEqual(h.events,[{ ...command, type:'tool.result', sequence:2, turn:3, startSeq:20,
    toolSeq:22, evidenceRef:'tool:3:20:22', activeUntil:5000 }])
  h.event('turn/end',23)
  assert.deepEqual(h.events[1],{...command,type:'unobserved',sequence:3,turn:3,startSeq:20})
  assert.equal(h.attempt.phase,'accepted')
  stop()
  stop()
  assert.equal(h.events.length,2)
  assert.equal(h.streams[0].signal.aborted,true)
})

test('refuses incomplete, mismatched, expired and unsigned attempts before observation', t => {
  for (const key of Object.keys(command)) {
    const h = host(t)
    h.follow({[key]:typeof command[key]==='string'?'other':9})
    assert.equal(h.streams.length,0,key)
  }
  for (const patch of [{phase:'pending'},{phase:'released'},{sequence:0},{sequence:Number.MAX_SAFE_INTEGER},
    {turn:4},{startSeq:19},{validUntil:6000},{toolSeq:15},{toolSeq:22,turn:3}]){
    const h = host(t)
    Object.assign(h.attempt,patch)
    h.follow()
    assert.equal(h.streams.length,0,JSON.stringify(patch))
    assert.equal(h.events.length,0)
  }
  for (const patch of [{sessionId:'other'},{event:{...startEvent.event,seq:17}},
    {event:{...startEvent.event,data:{turn:4}}},{event:{...startEvent.event,time:1001}}]){
    const h = host(t)
    h.follow({},{startEvent:{...startEvent,...patch}})
    assert.equal(h.streams.length,0)
  }
  for (const readAttempt of [()=>null,()=>{throw Error('closed')},()=>Promise.resolve(command)]){
    const h = host(t)
    h.company.readAttempt=readAttempt
    h.follow()
    assert.equal(h.streams.length,0)
  }
})

test('validates the current lease on every transition and rejects old proof times', async t => {
  for (const patch of [{epoch:2},{turn:8},{sequence:7},{phase:'released'},{runId:'next'},{validUntil:4999}]){
    const h = host(t)
    h.follow()
    h.proof()
    Object.assign(h.attempt,patch)
    await h.sample()
    assert.deepEqual(h.events,[])
    assert.equal(h.streams[0].signal.aborted,true)
  }
  const h = host(t)
  h.follow()
  await h.sample()
  h.proof(22,980)
  assert.equal(h.events.length,0)
})

test('withdraws activity on loss of proof without claiming a writer has stopped', async t => {
  for (const drop of [
    h=>h.sample({running:false}), h=>h.sample({pendingInput:['question']}),
    h=>h.sample({cursor:23}), h=>h.sample({active:false,queue:null}), h=>h.sample({sessionId:'different'}),
    h=>h.event('step/start',23,{turn:4}), h=>h.streams[0].controller.close(),
    h=>h.streams[0].controller.error(Error('private')), (h,stop)=>stop()
  ]){
    const h = host(t)
    const stop = h.follow()
    h.proof()
    await h.sample()
    await drop(h,stop)
    await tick()
    assert.equal(h.attempt.phase,'accepted')
    stop()
    assert.deepEqual(h.events.map(e=>e.type),['tool.result','unobserved'])
    assert.equal(h.attempt.phase,'accepted')
    assert.equal(h.attempt.sequence,3)
    assert.equal(h.attempt.toolSeq,22)
    assert.equal(h.streams[0].signal.aborted,true)
  }
})

test('one observer per command; reattachment requires a newer tool result in the same turn', async t => {
  const h = host(t)
  const stop = h.follow()
  const duplicate = h.follow()
  assert.equal(h.streams.length,1)
  h.proof()
  await h.sample()
  duplicate()
  assert.equal(h.events.length,1)
  stop()
  assert.equal(h.events[1].type,'unobserved')
  h.follow({turn:5,startSeq:40},{startEvent:undefined})
  assert.equal(h.streams.length,1)
  h.follow()
  assert.equal(h.streams.length,2)
  h.proof()
  await h.sample()
  assert.equal(h.events.length,2)
  h.proof(24)
  await h.sample({cursor:24})
  stop()
  assert.equal(h.events[2].toolSeq,24)
  assert.equal(h.events[2].sequence,4)
  assert.equal(h.events.length,3)
})

test('conflicts and ambiguous responses end observation without guessing a new sequence',async t=>{
  for (const reply of [()=>({status:'conflict'}),()=>({status:'duplicate'}),
    ()=>({status:'applied',state:{...command,phase:'active',sequence:5}}),()=>{throw Error('closed')}]){
    const h = host(t)
    h.company.receipt = e => { h.events.push(e); return reply() }
    const stop = h.follow()
    h.proof()
    await h.sample()
    assert.equal(h.streams[0].signal.aborted,true)
    stop()
    assert.deepEqual(h.events.map(e=>e.sequence),[2])
  }
})

test('never publishes a proof that expired during synchronous journal lookup', async t => {
  let clock = 1000, advance = false
  const h = host(t)
  const read = h.company.readAttempt
  h.company.readAttempt = key => {
    if (advance) clock = 1095
    return read(key)
  }
  h.follow({}, { now:()=>clock,ttlMs:100 })
  h.proof()
  advance = true
  await h.sample()
  assert.equal(h.events.length,0)
})

test('a real journal retains the writer when activity expires, across detach and reattach', async t => {
  t.mock.timers.enable({apis:['setTimeout']})
  let clock = 1000
  const db = openJournal(':memory:')
  const company = { readAttempt:db.read, receipt:db.receive }
  t.after(()=>db.close())
  assert.equal(db.grant({...command,validUntil:binding.validUntil}).status,'bound')
  assert.equal(db.receive({...command,sequence:1,type:'accepted'}).status,'applied')
  const h = host(t)
  const options = {now:()=>clock,startEvent,ttlMs:100}
  const stop = followAttempt(h.ctx,binding,company,options)
  h.proof()
  await h.sample()
  assert.equal(db.read('job').activeUntil,1095)
  clock = 1095
  t.mock.timers.tick(95)
  assert.equal(db.read('job').phase,'accepted')
  assert.equal(db.read('job').sequence,3)
  assert.equal(db.isOccupied('card','session'),true)
  stop()
  const next = followAttempt(h.ctx,binding,company,options)
  h.proof(22,1095)
  await h.sample()
  assert.equal(db.read('job').sequence,3)
  h.proof(24,1095)
  await h.sample({cursor:24})
  assert.equal(db.read('job').phase,'active')
  assert.equal(db.read('job').toolSeq,24)
  next()
  assert.equal(db.read('job').phase,'accepted')
  assert.equal(db.isOccupied('card','session'),true)
  assert.equal(db.receive({...command,sequence:6,type:'stopped',writerStopped:true,reconciled:true}).status,'applied')
  assert.equal(db.isOccupied('card','session'),false)
})

test('without an initial callback the observer still requires the exact signed start', async t => {
  const h = host(t)
  h.follow({},{startEvent:undefined})
  await h.sample()
  h.event('turn/start',20)
  h.proof()
  assert.equal(h.events.length,1)
  await h.sample({running:false})
  await h.sample()
  assert.deepEqual(h.events.map(e=>e.type),['tool.result','unobserved'])
  h.proof(24)
  h.attempt.toolSeq=25
  await h.sample({cursor:24})
  assert.equal(h.events.length,2)
  assert.equal(h.streams[0].signal.aborted,true)
})

test('early tool callbacks require a contiguous bounded replay and a live matching cursor',async t=>{
  const following=[
    {type:'tool/call',time:994,seq:21,data:{turn:3,step:1,callId:'a'}},
    {type:'tool/result',time:995,seq:22,data:{turn:3,step:1,message:{
      role:'tool',source:{kind:'tool',callId:'a'},toolCallId:'a'}}}
  ]
  for(const invalid of [[following[1]], [...following,...Array(127).fill({})],{}]){
    const h=host(t)
    h.follow({},{startEvent:{...startEvent,following:invalid}})
    assert.equal(h.streams.length,0)
    assert.deepEqual(h.events,[])
  }
  const h=host(t)
  h.follow({},{startEvent:{...startEvent,following}})
  assert.deepEqual(h.events,[])
  await h.sample({cursor:21})
  assert.deepEqual(h.events,[])
  await h.sample()
  assert.equal(h.attempt.phase,'active')
  assert.equal(h.attempt.toolSeq,22)
})
