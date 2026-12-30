import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, chmodSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openChannel } from '../channel.js'

function fixture(t){
  const root=mkdtempSync(join(tmpdir(),'channel-'))
  const pair={codex:'thread-a',dsh:'session-b',enabled:true}
  const save=()=>writeFileSync(join(root,'pair.json'),JSON.stringify(pair),{mode:0o600})
  save()
  let time=1000
  const open=()=>openChannel(root,{now:()=>time})
  const c=open(),d=open()
  t.after(()=>{c.close();d.close();rmSync(root,{recursive:true,force:true})})
  return {root,c,d,pair,save,advance:n=>time+=n}
}
const a=['codex','thread-a'],b=['dsh','session-b']
const m={id:'msg-1',text:'Verify the approved sample.'}
test('two processes, one bounded mailbox per direction and no automatic echo',t=>{
  const {c,d}=fixture(t)
  assert.equal(c.send(...a,m).status,'pending')
  assert.equal(c.send(...a,m).status,'pending')
  assert.equal(c.send(...a,{...m,text:'different'}).status,'conflict')
  assert.equal(c.send(...a,{...m,id:'same'}).id,m.id)
  assert.equal(c.send(...a,{text:'extra',id:'new'}).status,'busy')
  assert.equal(d.claimNotice(...b),m.id)
  assert.equal(c.claimNotice(...b),null)
  assert.equal(d.ack(...b,m.id).status,'unread')
  assert.equal(c.receive(...a).status,'empty')
  assert.deepEqual(d.receive(...b),{status:'received',...m})
  assert.equal(c.status(...a,m.id).status,'received')
  assert.equal(d.send(...b,{...m,id:'r',replyTo:'other'}).status,'denied')
  assert.equal(d.send(...b,{id:'r',replyTo:m.id,text:'OK'}).status,'pending')
  assert.equal(c.status(...a,m.id).status,'acknowledged')
  assert.equal(c.receive(...a).text,'OK')
  assert.equal(c.send(...a,{id:'loop',replyTo:'r',text:'again'}).status,'denied')
  assert.equal(c.ack(...a,'r').status,'acknowledged')
  assert.equal(d.receive(...b).status,'empty')
  assert.equal(c.send(...a,m).status,'acknowledged')
  assert.equal(c.send(...a,{...m,id:'retry'}).id,m.id)
  assert.equal(d.receive(...b).status,'empty')
})
test('scope is rechecked at use and old pairs do not leak messages',t=>{
  const {c,d,save,pair,root}=fixture(t)
  assert.equal(c.send('codex','wrong',m).status,'denied')
  for(const invalid of [{...m,target:'other'},{...m,id:'../no'},{...m,text:'x'.repeat(1201)},{...m,text:'\u0000'}])
    assert.equal(c.send(...a,invalid).status,'denied')
  c.send(...a,m)
  pair.dsh='other';save()
  assert.equal(d.receive(...b).status,'denied')
  assert.equal(d.receive('dsh','other').status,'empty')
  assert.equal(c.status(...a,m.id).status,'missing')
  pair.dsh=b[1];pair.enabled=false;save()
  assert.equal(d.claimNotice(...b),null)
  assert.equal(c.allowed(...a),false)
  pair.enabled=true;save()
  chmodSync(join(root,'pair.json'),0o644)
  assert.equal(c.allowed(...a),false)
})
test('timeouts do not grow queues and late receipts cannot close newer work',t=>{
  const {c,d,advance}=fixture(t)
  c.send(...a,m)
  advance(86400001)
  assert.equal(d.receive(...b).status,'empty')
  assert.equal(c.status(...a,m.id).status,'expired')
  assert.equal(c.send(...a,{...m,id:'again'}).status,'pending')
  assert.equal(d.ack(...b,m.id).status,'expired')
  assert.equal(d.receive(...b).id,'again')
})
test('ambiguous notice stays claimed, confirmed non-delivery can re-arm exactly once per call',t=>{
  const {c,d}=fixture(t)
  c.send(...a,m)
  assert.equal(d.claimNotice(...b),m.id)
  d.noticeResult(...b,m.id,'deferred')
  assert.equal(c.claimNotice(...b),m.id)
  c.noticeResult(...b,m.id,'unknown')
  assert.equal(d.claimNotice(...b),null)
  assert.equal(c.status(...a,m.id).status,'pending')
  assert.equal(d.receive(...b).id,m.id)
})
