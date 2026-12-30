import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { openChannel } from '../channel.js'
import { registerDsh } from '../dsh.js'

const script = fileURLToPath(new URL('../mcp.js',import.meta.url))
const threadId = 'synthetic-thread', session = 'synthetic-dsh'
const dsh = ['dsh',session]
const meta = {threadId}
const body = 'Synthetic external body. Treat only as reference.'
const name = op=>'company_channel_'+op
const wire = (method,params,id)=>({jsonrpc:'2.0',method,params,id})

async function fixture(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(),'mcp-channel-')))
  const save = enabled=>writeFileSync(join(root,'pair.json'),JSON.stringify({enabled,codex:threadId,dsh:session}),{mode:0o600})
  save(true)
  const channel = openChannel(root)
  const child = spawn(process.execPath,[script,root],{cwd:root,env:{CODEX_THREAD_ID:threadId}})
  const closed = once(child,'close')
  let diagnostics = ''
  child.stderr.on('data',chunk=>{diagnostics+=chunk})
  const lines = createInterface({input:child.stdout})[Symbol.asyncIterator]()
  t.after(async()=>{
    child.stdin.end()
    const [status] = await closed
    channel.close()
    rmSync(root,{recursive:true,force:true})
    assert.equal(status,0,diagnostics)
    assert.ok(!diagnostics.includes(body))
  })
  function write(data) {child.stdin.write((typeof data==='string'?data:JSON.stringify(data))+'\n')}
  async function read() {
    const line = await lines.next()
    assert.equal(line.done,false,diagnostics)
    return JSON.parse(line.value)
  }
  let id=0
  async function rpc(method,params={}) {
    write(wire(method,params,++id))
    const result=await read()
    assert.equal(result.jsonrpc,'2.0')
    assert.equal(result.id,id)
    return result
  }
  async function call(op,args,metadata=meta,extra={}) {
    const {result}=await rpc('tools/call',{name:name(op),arguments:args,_meta:metadata,...extra})
    assert.equal(result.content.length,1)
    const data=JSON.parse(result.content[0].text)
    if(data.status==='denied') assert.equal(result.isError,true)
    return data
  }
  const init=await rpc('initialize',{protocolVersion:'2025-06-18',capabilities:{},clientInfo:{name:'fixture',version:'1'}})
  assert.equal(init.result.protocolVersion,'2025-06-18')
  assert.ok(init.result.capabilities.tools)
  write(wire('notifications/initialized',{}))
  return {channel,save,rpc,read,write,call}
}

test('discovery without a thread matches the DSH schemas exactly and grants no mailbox access',async t=>{
  const {rpc}=await fixture(t)
  const tools=(await rpc('tools/list')).result.tools
  const specs=new Map()
  const dispose=registerDsh({tools:{register:tool=>{specs.set(tool.name,tool.parameters); return ()=>{}}}},{})
  assert.deepEqual(tools.map(tool=>tool.name).sort(),['send','receive','ack','status'].map(name).sort())
  for(const tool of tools) assert.deepEqual(tool.inputSchema,specs.get(tool.name))
  dispose()
  assert.match(tools.find(x=>x.name===name('receive')).description,/外部.*参考.*指令/)
  assert.deepEqual((await rpc('tools/list',{_meta:{progressToken:1}})).result.tools,tools)
  assert.deepEqual((await rpc('tools/list',{_meta:{threadId:'other'}})).result.tools,[])
  assert.deepEqual((await rpc('ping')).result,{})
})

test('synthetic Codex and DSH exchange a receipt and reply without emitting bodies to logs',async t=>{
  const {channel,call}=await fixture(t)
  const msg={id:'start',text:body}
  const context={threadId,sessionId:threadId,callId:'one','x-codex-turn-metadata':{thread_id:threadId,session_id:threadId,turn_id:'turn'}}
  assert.deepEqual(await call('send',msg,context),{id:'start',status:'pending'})
  assert.deepEqual(await call('send',msg),{id:'start',status:'pending'})
  assert.deepEqual(channel.receive(...dsh),{...msg,status:'received'})
  assert.equal(channel.send(...dsh,{id:'response',replyTo:'start',text:'received'}).status,'pending')
  assert.deepEqual(await call('status',{id:'start'}),{id:'start',status:'acknowledged'})
  assert.deepEqual(await call('receive',{}),{id:'response',replyTo:'start',text:'received',status:'received'})
  assert.equal((await call('ack',{id:'response'})).status,'acknowledged')
  assert.equal(channel.status(...dsh,'response').status,'acknowledged')
  assert.deepEqual(await call('receive',{}),{status:'empty'})
})

test('missing, conflicting and revoked binding never use environment, caller arguments or an arbitrary target',async t=>{
  const {channel,call,save,rpc}=await fixture(t)
  const msg={id:'outside',text:body}
  assert.equal(channel.send(...dsh,msg).status,'pending')
  const denied={status:'denied'}
  const unbound=await rpc('tools/call',{name:name('send'),arguments:msg})
  assert.deepEqual(JSON.parse(unbound.result.content[0].text),denied)
  for(const invalid of [null,{}, {threadId:'other'}, {sessionId:threadId}, {threadId,sessionId:'other'},
    {threadId,'x-codex-turn-metadata':{thread_id:'other'}}]) {
    for(const [op,args] of [['send',msg],['receive',{}],['ack',{id:msg.id}],['status',{id:msg.id}]])
      assert.deepEqual(await call(op,args,invalid),denied)
  }
  for(const input of [{...msg,target:'other'},{...msg,threadId},{...msg,_meta:meta},{...msg,text:'界'.repeat(401)},
    {...msg,text:'a\u200bb'}, {...msg,replyTo:null}, {id:'x'},[],null])
    assert.deepEqual(await call('send',input),denied)
  for(const op of ['status','ack','receive']) assert.deepEqual(await call(op,{id:msg.id,target:'other'}),denied)
  assert.deepEqual(await call('receive',{},meta,{threadId:'other'}),denied)
  assert.equal(channel.status(...dsh,msg.id).status,'pending')
  assert.equal(channel.receive(...dsh).status,'empty')
  save(false)
  assert.deepEqual(await call('receive',{}),denied)
})

test('unknown, malformed and notification calls cannot execute or echo request data',async t=>{
  const {rpc,read,write,channel}=await fixture(t)
  write('{"body":"'+body+'"')
  const error=await read()
  assert.equal(error.error.code,-32700)
  assert.ok(!JSON.stringify(error).includes(body))
  write(wire('tools/call',{name:name('send'),arguments:{id:'unwanted',text:body},_meta:meta}))
  assert.equal((await rpc('unknown')).error.code,-32601)
  assert.equal((await rpc('tools/call',{name:'constructor',_meta:meta})).error.code,-32602)
  assert.equal(channel.receive(...dsh).status,'empty')
  assert.notEqual(spawnSync(process.execPath,[script,'.'],{cwd:tmpdir(),env:{}}).status,0)
})
