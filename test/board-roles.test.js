import test from 'node:test'
import assert from 'node:assert/strict'
import {renderBoard} from '../packages/board/index.js'

const reviewLink={ref:'b'.repeat(32),label:'Review host'}
const sessionLink={ref:'c'.repeat(32),label:'Work host'}
const card={status:'todo',title:'Inspect',project:'Demo',reviewRole:'Coordinator',reviewSessionState:'idle',reviewLink}
function render(change={}){
 const html=renderBoard({cards:[Object.freeze({...card,...change})]})
 const row=html.match(/<button type="button" class="row"[^>]*>[\s\S]*?<\/button>/)[0]
 const detail=html.match(/<article [^>]*>[\s\S]*?<\/article>/)[0]
 return {html,row,detail}
}

test('an eligible role session offers navigation only and never counts as active work',()=>{
 for(const status of ['todo','pending','blocked','review'])for(const reviewSessionState of ['idle','waiting']){
  const {row,detail,html}=render({status,reviewSessionState})
  assert.match(row,/跟进 · Coordinator/)
  assert.doesNotMatch(row,/岗位未知|Review host/)
  assert.match(detail,/执行岗<\/dt><dd>待核实/)
  assert.match(detail,/跟进岗<\/dt><dd>Coordinator/)
  assert.match(detail,/岗位固定会话/)
  assert.match(detail,reviewSessionState==='idle'?/空闲/:/轮候/)
  assert.match(detail,/查看岗位会话/)
  assert.match(detail,/data-jump-status/)
  assert(detail.includes('class="open-session" data-session-ref="'+reviewLink.ref+'"'))
  assert.equal(detail.match(/class="open-session"/g).length,1)
  assert.doesNotMatch(html,/data-state="running"/)
  assert.match(html,/执行中<\/span><strong>0<\/strong>/)
 }
})

test('the original session always wins and an execution role remains distinct from review',()=>{
 const assigned=render({role:'Builder'})
 assert.match(assigned.row,/Builder/)
 assert.doesNotMatch(assigned.row,/跟进 ·/)
 assert.match(assigned.detail,/执行岗<\/dt><dd>Builder/)
 assert.match(assigned.detail,/跟进岗<\/dt><dd>Coordinator/)
 for(const running of [true,false]){
  const {detail,html}=render({sessionLink,sessionId:'original',active:running,status:running?'in_progress':'blocked'})
  assert(detail.includes('data-session-ref="'+sessionLink.ref+'"'))
  assert.match(detail,running?/打开当前会话/:/查看原会话/)
  assert.equal(detail.match(/class="open-session"/g).length,1)
  assert(!html.includes(reviewLink.ref))
  assert.doesNotMatch(html,/Review host|查看岗位会话/)
 }
})

test('busy, missing and ambiguous sessions are explained without disclosing a review destination',()=>{
 for(const [reviewSessionState,label] of Object.entries({
  busy:'忙碌',offline:'离线',conflict:'冲突',unbound:'未登记',uncertain:'待核实'
 })){
  const {detail}=render({reviewSessionState})
  assert(detail.split('岗位固定会话</dt><dd>')[1].split('</dd>')[0].includes(label),reviewSessionState)
  assert.doesNotMatch(detail,/open-session|Review host/)
 }
 for(const change of [
  {active:true},{busy:true},{paused:true},{status:'in_progress'},{status:'done'},{status:'canceled'},{status:'other'},
  {sessionId:'unresolved'},{sessionLink:{ref:'unknown',label:'old'}},
  {reviewSessionState:'toString'},{reviewSessionState:null},{reviewSessionState:undefined},
  {reviewRole:'  '},{reviewRole:1},{reviewRole:null},{reviewLink:null},
  {reviewLink:{ref:'invalid',label:'invalid'}},{reviewLink:{ref:reviewLink.ref,label:' '}},
  {reviewLink:{ref:'A'.repeat(32),label:'wrong case'}}
 ]){
  const {detail}=render(change)
  assert.doesNotMatch(detail,/open-session|查看岗位会话|Review host/)
 }
})

test('follow-up display escapes labels and never emits routing metadata or unsupported state text',()=>{
 const {html}=render({reviewRole:'<img src=x>',reviewLink:{...reviewLink,label:'<img src=y>',sessionId:'private-id',extra:'private-field'}})
 assert.match(html,/&lt;img src=x&gt;/)
 assert.match(html,/&lt;img src=y&gt;/)
 assert.doesNotMatch(html,/<img\b|private-id|private-field/)
 assert.doesNotMatch(render({reviewSessionState:'unknown-secret'}).html,/unknown-secret/)
 assert.match(render({reviewRole:null}).row,/岗位未知/)
})

const positions = (cards,extra={})=>renderBoard({cards,mode:'native',at:100,...extra})
 .match(/<details id="positions"[\s\S]*?<\/details>/)?.[0]??''

test('one approval shared by a role has one group shortcut, with navigation only on eligible details',()=>{
 const link={...reviewLink,sessionId:'private-id',reason:'private-reason',cursor:'private-cursor'}
 const held={...card,reviewSessionState:'approval',reviewLink:link,handoffPending:true}
 const other={...held,reviewLink:{...link,ref:'d'.repeat(32)}}
 const group=positions([held,other])
 assert.match(group,/2 张/)
 assert.match(group,/岗位会话待审批/)
 assert.match(group,/无需逐张审批/)
 assert.equal(group.match(/查看岗位审批/g)?.length,1)
 assert.equal(group.match(/data-session-ref=/g)?.length,1)
 assert.match(group,/<\/button>\s*<button[^>]+class="open-session"/)
 const {detail,html,row}=render(held)
 assert.match(detail,/查看岗位审批/)
 assert.match(detail,/原会话/)
 assert.match(detail,/无需逐张审批/)
 assert.match(detail,/data-session-ref="b{32}"/)
 assert.doesNotMatch(row,/待签收|待审批|data-inbox="yes"/)
 assert.doesNotMatch(html+group,/private-|data-state="running"|批准一次|打开当前会话/)
 assert.doesNotMatch(positions([held,{...card,reviewSessionState:'busy'}]),/查看岗位审批|data-session-ref/)
 assert.match(positions([{...held,reviewLink:null},other]),/data-session-ref="d{32}"/)
 for(const change of [{active:true},{paused:true},{needsOwner:true},{busy:true},{sessionId:'existing'},
   {status:'done'},{reviewLink:{ref:'invalid',label:'bad'}},{sessionLink}]){
   const item={...held,...change}
   assert.doesNotMatch(render(item).detail+positions([item]),/查看岗位审批|data-session-ref="b{32}"/)
 }
})

test('one position per project and duty, not per card, with a verified head preferred',()=>{
 const busy={...card,project:'Second',reviewSessionState:'busy'}
 const queued={...card,reviewSessionState:'waiting'}
 const list=positions([queued,busy,card,busy,{...card,paused:true},{...card,needsOwner:true}])
 assert.match(list,/岗位会话 · 2/)
 assert.equal(list.match(/data-position=/g).length,2)
 assert.match(list,/data-position="0" data-focus="2"/)
 assert.match(list,/data-position="1" data-focus="1"/)
 assert.equal(list.match(/2 张/g).length,2)
 assert.match(list,/业务派工未开启/)
 assert.match(list,/忙碌，不追加消息/)
 assert.match(list,/空闲，待核许可/)
 assert(!list.includes(reviewLink.ref))
 assert.doesNotMatch(list,/打开当前会话|data-session-ref/)
})

test('a current card, a waiting position and an unverified command remain distinct',()=>{
 const live={...card,role:'Coordinator',active:true,status:'in_progress',sessionId:'hidden',executionUntil:101,sessionLink}
 const list=positions([card,live],{executionConnected:true})
 assert.match(list,/data-position="0" data-focus="1"/)
 assert.match(list,/本岗执行中/)
 assert.doesNotMatch(list,/空闲|业务派工未开启|hidden|Review host/)
 assert.equal(positions([{...live,executionUntil:100}]),'')
 assert.equal(positions([{...live,sessionId:null}]),'')
 assert.equal(positions([card],{mode:'shadow'}),'')
 assert.equal(positions([{...card,status:'done'}]),'')
 assert.match(positions([card,{...card,reviewSessionState:'busy'}]),/状态待核实/)
 assert.match(positions([card,card]),/状态待核实/)
 assert.match(positions([{...card,reviewSessionState:'waiting'}]),/按优先级轮候/)
 assert.doesNotMatch(positions([{...card,reviewRole:'<img src=x>',project:'</button>',reviewSessionState:'secret'}]),/<img |secret/)
})

test('pending handoffs show the nominated role without counting a start or asking for a second permit',()=>{
 const {row,detail,html}=render({handoffPending:true,reviewRole:'Engineer'})
 assert.match(row,/待签收 · Engineer/)
 assert.match(detail,/候选执行岗<\/dt><dd>Engineer/)
 assert.match(detail,/空闲，待签收/)
 assert.doesNotMatch(detail,/待核许可|执行岗<\/dt><dd>待核实|打开当前会话/)
 assert.match(html,/执行中<\/span><strong>0<\/strong>/)
 for(const patch of [{paused:true},{active:true},{needsOwner:true},{status:'review'},{status:'pending'}]){
   const view=render({...patch,handoffPending:true})
   assert.doesNotMatch(view.row+view.detail,/待签收/)
 }
})
