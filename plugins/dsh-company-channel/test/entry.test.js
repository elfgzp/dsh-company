import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { install } from '../index.js'
import { openChannel } from '../channel.js'

test('requires an explicit directory, and only the paired thread gets one passive notice', async t=>{
  let registry,called=0
  const root=mkdtempSync(join(tmpdir(),'sample-pair-'))
  const ctx={tools:{include(x){registry=x;return ()=>{registry=null}}}}
  const agent={id:'test',session:{id:'test'}}
  assert.equal(install(ctx,undefined),undefined)
  assert.equal(registry,undefined)
  const thread={id:'thread',sessionId:'thread',parentThreadId:null,forkedFromId:null,ephemeral:false,
    source:'cli',status:{type:'idle'}}
  const methods=[]
  const stop=install(ctx,root,()=>async(method,params)=>{
    methods.push(method)
    if(method==='thread/list')return {nextCursor:null,data:[thread]}
    if(method==='thread/read')return {thread}
    assert.equal(params.threadId,'thread')
    assert.ok(!JSON.stringify(params).includes('just a test'))
    called++
    return {}
  })
  const mailbox=openChannel(root)
  t.after(()=>{stop();mailbox.close();rmSync(root,{recursive:true,force:true})})
  assert.equal(registry.getAll(agent).length,0)
  writeFileSync(join(root,'pair.json'),JSON.stringify({enabled:true,dsh:'test',codex:'thread'}),{mode:0o600})
  const send=registry.get('company_channel_send',agent)
  for(let i=0;i<2;i++)assert.equal((await send.execute({id:'once',text:'just a test'},{agent})).status,'pending')
  assert.equal(called,1)
  assert.deepEqual(methods,['thread/list','thread/read','thread/inject_items'])
  assert.equal(mailbox.status('codex','thread','once').status,'pending')
  assert.equal(mailbox.receive('codex','thread').text,'just a test')
  stop()
  assert.equal(registry,null)
})
