// Run against disposable local hosts. No account, saved home, real peer,
// network model or existing threads are used by this rehearsal.
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, realpathSync, cpSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, isAbsolute } from 'node:path'
import { spawn,spawnSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import { once } from 'node:events'
import { validId } from '../channel.js'
import { fileURLToPath } from 'node:url'

const {CODEX_BIN,DSH_BIN}=process.env
assert(['darwin','linux'].includes(process.platform) && isAbsolute(CODEX_BIN) && isAbsolute(DSH_BIN))
const scratch=realpathSync(mkdtempSync(join(tmpdir(),'channel-check-')))
const folder=name=>{const p=join(scratch,name);mkdirSync(p,{mode:0o700});return p}
const home=folder('home'),local=folder('codex'),tmp=folder('tmp'),cwd=folder('workspace'),pair=folder('pair')
const q=JSON.stringify
const env={PATH:'/usr/bin:/bin',HOME:home,CODEX_HOME:local,TMPDIR:tmp}
const pending=new Map()
let host,peer,serial=0,step='start'
const policy=`(version 1)(allow default)(deny network*)
(deny file-read* (subpath "/Users") (subpath "/private/etc/codex") (subpath "/etc/codex"))
(allow file-read* (subpath ${q(scratch)}))
(deny file-write*)(allow file-write* (subpath ${q(scratch)}) (literal "/dev/null"))`
const rpc=(method,params)=>new Promise((resolve,reject)=>{
  const id=++serial
  const timer=setTimeout(()=>{pending.delete(id);reject(Error('timeout'))},12000)
  pending.set(id,message=>{clearTimeout(timer);if(message.error)reject(Error('rpc'));else resolve(message.result)})
  host.stdin.write(q({id,method,params})+'\n')
})
async function run(){
  for(const name of ['package.json','channel.js','mcp.js'])cpSync(new URL('../'+name,import.meta.url),join(scratch,name))
  writeFileSync(join(local,'config.toml'),`model="fixture"
model_provider="offline"
approval_policy="never"
sandbox_mode="read-only"
web_search="disabled"
check_for_update_on_startup=false
[analytics]
enabled=false
[feedback]
enabled=false
[model_providers.offline]
name="Offline"
wire_api="responses"
base_url="http://127.0.0.1:9/v1"
requires_openai_auth=false
[projects.${q(cwd)}]
trust_level="trusted"
[mcp_servers.exchange]
command=${q(process.execPath)}
args=[${q(join(scratch,'mcp.js'))},${q(pair)}]
startup_timeout_sec=8
`,{mode:0o600})
  const [launcher,...args]=process.platform==='darwin'
    ? ['/usr/bin/sandbox-exec','-p',policy]
    : ['/usr/bin/unshare','--user','--map-current-user','--net']
  host=spawn(launcher,[...args,CODEX_BIN,'app-server'],{env,cwd,stdio:['pipe','pipe','ignore']})
  createInterface({input:host.stdout}).on('line',line=>{
    const m=JSON.parse(line)
    if(m.method&&m.id!=null)host.stdin.write(q({id:m.id,error:{code:-32601,message:'unavailable'}})+'\n')
    else if(m.id!=null){pending.get(m.id)?.(m);pending.delete(m.id)}
  })
  step='initialize'
  await rpc('initialize',{clientInfo:{name:'offline_verification',version:'1.0.0'},capabilities:{experimentalApi:true}})
  host.stdin.write('{"method":"initialized","params":{}}\n')
  step='temporary thread'
  const {thread}=await rpc('thread/start',{ephemeral:true,cwd,model:'fixture',modelProvider:'offline',sandbox:'read-only',approvalPolicy:'never'})
  const threadId=thread.id
  assert(validId(threadId))
  step='MCP discovery'
  const registration=await rpc('mcpServerStatus/list',{threadId})
  assert(registration.data.some(p=>p.name==='exchange'&&p.tools?.company_channel_receive))
  async function tool(action,input={}){
    step='Codex '+action
    const reply=await rpc('mcpServer/tool/call',{threadId,server:'exchange',tool:'company_channel_'+action,arguments:input})
    return JSON.parse(reply.content[0].text)
  }
  assert.equal((await tool('receive')).status,'denied')
  step='DSH handshake'
  const launch=fileURLToPath(new URL('dsh-rehearsal.js',import.meta.url))
  peer=spawn(process.execPath,[launch,scratch],{env:{...env,DSH_BIN,PATH:process.env.PATH},cwd,stdio:['ignore','pipe','inherit']})
  let summary=''
  peer.stdout.on('data',data=>{summary+=data.toString()})
  const exited=once(peer,'close')
  for(let i=0;i<450&&!existsSync(join(scratch,'dsh-id'))&&peer.exitCode==null;i++)await wait(60)
  const dsh=readFileSync(join(scratch,'dsh-id'),'utf8').trim()
  assert(validId(dsh))
  writeFileSync(join(pair,'pair.json'),q({enabled:true,dsh,codex:threadId}),{mode:0o600})
  for(let i=0;i<2;i++)assert.equal((await tool('send',{id:'ping-1',text:'Check sample'})).status,'pending')
  assert.equal((await tool('send',{id:'next',text:'Another'})).status,'busy')
  writeFileSync(join(scratch,'ready'),'ready',{mode:0o600})
  step='DSH tool exchange'
  assert.equal((await exited)[0],0)
  assert.deepEqual(JSON.parse(summary),
    {stage:'done',sessions:1,turns:1,calls:2,results:2,notices:1})
  step='Codex hook protocol'
  const hook=fileURLToPath(new URL('../hook.js',import.meta.url))
  const prompt=JSON.stringify({session_id:threadId,hook_event_name:'UserPromptSubmit'})
  for(let i=0;i<2;i++){
    const result=spawnSync(process.execPath,[hook,pair],{env,cwd,input:prompt,encoding:'utf8'})
    assert.equal(result.status,0)
    const data=JSON.parse(result.stdout)
    if(i===0)assert.match(data.hookSpecificOutput.additionalContext,/pong-1/)
    else assert.deepEqual(data,{})
  }
  assert.equal((await tool('status',{id:'ping-1'})).status,'acknowledged')
  const reply=await tool('receive')
  assert.deepEqual(reply,{status:'received',id:'pong-1',text:'Sample ready',replyTo:'ping-1'})
  assert.equal((await tool('ack',{id:reply.id})).status,'acknowledged')
  assert.equal((await tool('receive')).status,'empty')
  console.log(q({result:'ok',codexThreads:1,dshSessions:1,dshTurns:1,dshToolResults:2,dshNotices:1,codexHookHints:1,requests:1,replies:1,duplicates:0,unread:0}))
}
try {await run()} catch {console.error(q({result:'failed',step}));process.exitCode=1}
finally {
  if(host?.exitCode===null){host.stdin.end();await Promise.race([once(host,'exit'),wait(1800,null,{ref:false})]);if(host.exitCode===null)host.kill()}
  if(peer?.exitCode===null){peer.kill();await once(peer,'exit')}
  rmSync(scratch,{recursive:true,force:true,maxRetries:3})
}
