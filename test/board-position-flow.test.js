import test from 'node:test'
import assert from 'node:assert/strict'
import {apply} from '../index.js'

const ref = 'a'.repeat(32)
const card = Object.freeze({id:'one',version:4,project:'Demo',status:'blocked',title:'Inspect',
  role:'Builder',reviewRole:'Coordinator',sessionLink:{ref,label:'Desk'}})
const item = Object.freeze({id:'one',version:4,project:'Demo',status:'blocked',reviewRole:'Coordinator',
  step:'assist',nextRole:'Advisor',deviceReady:true,seatVerified:true})

function host(view = {mode:'native',cards:[card]}) {
  let policies, route, bind, detach
  apply({
    effect(fn) { fn() },
    inject(names,fn) { if (names.includes('companyPositionFlow')) bind = fn },
    reflect:{provide(name,value) { policies = value }},
    webServer:{register(value) { route = value }}
  })
  policies.registerView(() => view)
  return async service => {
    const previous = detach
    detach = service && bind({companyPositionFlow:service})
    previous?.()
    const response = {setHeader(){},end(html){this.html=html}}
    await route.handler({method:'GET'},response,{principal:{kind:'owner'}})
    assert.equal(response.statusCode,200)
    return response.html
  }
}
const source = (...items) => ({snapshot:()=>({schema:1,items})})

test('the owner sees the next position separately from the current duty and original session',async () => {
  const read = host()
  const html = await read(source({...item,sessionId:'private-session',deviceId:'private-host',
    evidenceRef:'private-evidence',next:'private-note',reviewLink:{ref:'b'.repeat(32)}}))
  const row = html.match(/<button type="button" class="row"[^>]*>[\s\S]*?<\/button>/)[0]
  const detail = html.match(/<article [^>]*>[\s\S]*?<\/article>/)[0]
  assert.match(row,/流转 · Advisor/)
  assert.match(detail,/跟进岗 · Coordinator/)
  assert.match(detail,/下一岗 · Advisor/)
  assert.match(detail,/可领票/)
  assert.match(detail,/查看原会话/)
  assert.ok(detail.includes('data-session-ref="'+ref+'"'))
  assert.equal(detail.match(/class="open-session"/g).length,1)
  assert.match(html,/执行中<\/span><strong>0<\/strong>/)
  assert.doesNotMatch(html,/已签收|已开工|private-|b{32}/)
})

test('read once per native page and fall back on stale, ambiguous or malformed observations',async () => {
  const read = host()
  const base = await read()
  let calls = 0
  const ready = {snapshot(){calls++; return {schema:1,items:[item]}}}
  assert.ok((await read(ready)).includes('岗位流转'))
  assert.equal(calls,1)
  for(const [label,value] of Object.entries({
    disabled:{snapshot:()=>({schema:1,available:false,items:[item]})}, detached:undefined, thrown:{snapshot(){throw Error('private')}},
    malformed:{snapshot:()=>({schema:1,items:[null]})}, schema:{snapshot:()=>({schema:2,items:[item]})},
    duplicate:source(item,item), revision:source({...item,version:5}), project:source({...item,project:'Another'}),
    stage:source({...item,status:'review'}), id:source({...item,id:'different'}),
    renamed:source({...item,reviewRole:'Other'}), invalid:source({...item,seatVerified:1}),
    step:source({...item,step:'private-note'}), empty:source({...item,reviewRole:''}),
    idless:source({...item,id:undefined}), invalidRole:source({...item,nextRole:'<b>private</b>'})
  })) assert.ok(await read(value)===base,label)
  for(const patch of [{paused:true},{busy:true},{active:true},{needsOwner:true},{handoffPending:true},{version:undefined}]) {
    const check = host({mode:'native',cards:[{...card,...patch}]})
    assert.ok(await check(source(item))===await check(),JSON.stringify(patch))
  }
  const repeated = host({mode:'native',cards:[card,card]})
  assert.ok(await repeated(source(item))===await repeated())
  const shadow = host({mode:'shadow',cards:[card]})
  assert.ok(await shadow(ready)===await shadow())
  assert.equal(calls,1)
})

test('distinguish a proposed next role from a verified ticket and from formal acceptance',async () => {
  const read = host({mode:'native',cards:[{...card,status:'todo',role:null,sessionLink:null,
    reviewLink:{ref,label:'Existing'},reviewSessionState:'idle'}]})
  const proposal = {...item,status:'todo',step:'assign',nextRole:'Manager',seatVerified:false}
  const unverified = await read(source(proposal))
  assert.match(unverified,/待提名执行岗/)
  assert.match(unverified,/下一岗 · Manager/)
  assert.match(unverified,/查看岗位会话/)
  assert.doesNotMatch(unverified,/可领票|已签收|已开工/)
  const noDevice = await read(source({...proposal,deviceReady:false,seatVerified:true}))
  assert.match(noDevice,/设备待核实/)
  assert.doesNotMatch(noDevice,/可领票/)
  const review = host({mode:'native',cards:[{...card,status:'review'}]})
  const waiting = await review(source({...item,status:'review',step:'await-acceptance',nextRole:null,seatVerified:false}))
  assert.match(waiting,/等待原单正式验收/)
  assert.doesNotMatch(waiting,/下一岗 ·|可领票|已验收/)
  assert.doesNotMatch(await review(source({...item,status:'review',step:'await-acceptance'})),/岗位流转/)
  assert.doesNotMatch(await read({snapshot:async()=>{throw Error('offline')}}),/岗位流转/)
})

test('a mixed queue only shows the independently matched card, including after a service replacement',async () => {
  const second = {...card,id:'two',title:'Check',status:'review',reviewRole:'Owner'}
  const read = host({mode:'native',cards:[card,second],checkedAt:10})
  const first = source(item,{...item,id:'two',nextRole:'obsolete'})
  assert.doesNotMatch(await read(first),/obsolete/)
  const next = source({...item,version:2},{...item,id:'two',status:'review',reviewRole:'Owner',
    nextRole:'QA',step:'quality',seatVerified:false})
  const html = await read(next)
  assert.equal((html.match(/岗位流转/g)??[]).length,1)
  assert.match(html,/下一岗 · QA · 质量复核/)
  assert.doesNotMatch(html,/待提名，岗位会话/)
  assert.doesNotMatch(html,/Advisor|可领票/)
  const held = host({mode:'native',cards:[{...card,retryAt:11}],checkedAt:10})
  assert.doesNotMatch(await held(first),/岗位流转/)
})

const workflow = {name:'发布核对',phase:'ready',index:1,work:'检查 A & B 的差异',reason:'等待复核',
  roles:['开发','复核','发布'],events:[{label:'收到自测证据',at:1700000000000}]}
const member = {...item,step:'member',nextRole:'复核',seatVerified:false,workflow}
const article = html => html.match(/<article [^>]*>[\s\S]*?<\/article>/)[0]

test('member plan preserves the original card and jump, separating responsibility from execution',async () => {
  const read = host()
  const html = await read(source({...member,deviceId:'private-device',actionId:'private-operation',
    followup:{sessionId:'private-session',workspaceId:'private-space'},workflow:{...workflow,
      actionId:'private-step',address:'https://private-host',events:[{...workflow.events[0],proof:'private-proof'}]}}))
  const detail = article(html)
  for (const part of ['岗位流转','发布核对','跟进岗 · Coordinator','当前责任岗 · 复核','检查 A &amp; B 的差异',
    '收到自测证据','2023-11-14 22:13:20 UTC','业务执行仍需原单授权','查看原会话']) assert.ok(detail.includes(part),part)
  assert.match(detail,/开发[\s\S]*aria-current="step"[^>]*>复核[\s\S]*发布/)
  assert.match(html,/流转 · 复核/)
  assert.match(html,/执行中<\/span><strong>0<\/strong>/)
  assert.match(detail,/阻塞<\/span>/)
  assert.equal(detail.match(/class="open-session"/g).length,1)
  assert.ok(detail.includes('data-session-ref="'+ref+'"'))
  assert.doesNotMatch(html,/private-|已签收|已开工|可领票|actionId/)
  const unverified = await read(source({...member,deviceReady:false,seatVerified:true}))
  assert.match(article(unverified),/设备待核实/)
  assert.doesNotMatch(unverified,/可领票/)
})

test('exception owners and waiting phases never present the regular step as the recipient',async () => {
  const read = host()
  for (const [phase,nextRole,label] of [
    ['device','运维','设备异常'],['advisor','顾问','技术协调'],['manager','经理','裁决'],
    ['await-source',null,'等待原单更新'],['busy',null,'等待原会话空闲'],['await-proof',null,'等待核实原单']
  ]) {
    const detail = article(await read(source({...member,nextRole,deviceReady:phase!=='device',
      workflow:{...workflow,phase,reason:'待核对 A & B'}})))
    assert.ok(detail.includes(label),phase)
    assert.ok(detail.includes('待核对 A &amp; B'))
    assert.ok(detail.includes('检查 A &amp; B 的差异'))
    if(nextRole)assert.ok(detail.includes('当前责任岗 · '+nextRole))
    else assert.doesNotMatch(detail,/当前责任岗 ·|下一岗 ·/)
    assert.doesNotMatch(detail,/当前责任岗 · 复核|可领票|已签收|已验收/)
  }
})

test('member rendering fails closed on mismatched routing and escapes free-form requirements',async () => {
  const read = host()
  const base = await read()
  const changed = patch => ({...member,workflow:{...workflow,...patch}})
  const escaped = article(await read(source(changed({work:'核对 <script> 和 "x"'}))))
  assert.match(escaped,/核对 &lt;script&gt; 和 &quot;x&quot;/)
  for (const row of [
    {...member,workflow:null},{...member,version:5},{...member,nextRole:'开发'},changed({phase:'advisor'}),
    changed({phase:'busy'}),changed({phase:'unsupported'}),changed({index:-1}),changed({index:3}),
    changed({roles:['复核','复核']}),changed({roles:['开发','复核','<b>']}),changed({roles:['开发']}),
    changed({events:[{label:'故障',at:'yesterday'}]}),changed({events:[null]}),changed({work:' '}),
    changed({reason:'访问 https://private-host/task'}),changed({events:[{label:'f'.repeat(64),at:123}]}),
    changed({roles:['10.0.0.1','复核']})
  ]) assert.ok(await read(source(row))===base,JSON.stringify(row))
})
