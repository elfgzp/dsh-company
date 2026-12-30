import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openCompany } from '../packages/company/index.js'

const company={id:'pilot',projects:['studio','lab'],version:1}
const event=(version,status='todo',rest={})=>({source:'local',eventId:'v'+version,version,
  card:{id:'item',project:'studio',status,needsOwner:false,active:false,retryAt:null,...rest}})

function file(t) {
  const d=mkdtempSync(join(tmpdir(),'registry-'))
  t.after(()=>rmSync(d,{recursive:true,force:true}))
  return join(d,'test.db')
}

test('one durable stage per card survives reboot without replaying creation',async t=>{
  const path=file(t)
  let core=openCompany(path,company)
  assert.deepEqual(core.registry().projects,['lab','studio'])
  core.receive(event(1))
  core.receive(event(2,'todo',{priority:3}))
  assert.equal(core.registry().subscriptions[0].epoch,1)
  core.receive(event(3,'blocked'))
  assert.equal(core.registry().subscriptions[0].epoch,2)
  const prior=core.registry()
  await core.close()
  const notifications=[]
  core=openCompany(path,company,{onChange:x=>notifications.push(x)})
  t.after(()=>core.close())
  assert.deepEqual(core.registry(),prior)
  assert.equal(notifications[0].changes.subscribe.length,0)
  assert.equal(core.receive(event(3,'blocked')),'duplicate')
  assert.equal(core.registry().subscriptions.length,1)
  core.receive(event(4,'blocked',{paused:true}))
  assert.equal(core.registry().subscriptions.length,0)
  core.receive(event(5,'blocked',{paused:false}))
  assert.equal(core.registry().subscriptions[0].epoch,3)
  core.receive(event(6,'done'))
  assert.equal(core.registry().subscriptions.length,0)
  assert.throws(()=>core.receive(event(7)),/terminal/)
  assert.equal(core.registry().subscriptions.length,0)
})

test('company template advances without reviving a pause and fencing out old instances', async t=>{
  const path=file(t)
  const first=openCompany(path,company)
  first.receive(event(1))
  const second=openCompany(path,{...company,version:2,projects:[...company.projects,'sandbox']})
  t.after(async()=>{await first.close();await second.close()})
  const [row]=second.registry().subscriptions
  assert.equal(row.templateVersion,2)
  assert.equal(row.epoch,1)
  assert.throws(()=>first.receive(event(2,'blocked')),/stale company/)
  assert.throws(()=>openCompany(path,company),/stale company/)
  assert.throws(()=>openCompany(path,{...company,version:2}),/definition/)
  assert.equal(second.snapshot()[0].status,'todo')
})

test('failed subscription update rolls back input, receipts and stage together', async t=>{
  const path=file(t)
  const core=openCompany(path,company)
  const db=new DatabaseSync(path)
  t.after(async()=>{db.close();await core.close()})
  db.exec("CREATE TRIGGER reject_insert BEFORE INSERT ON company_stages BEGIN SELECT RAISE(ABORT,'bad stage'); END")
  assert.throws(()=>core.receive(event(1)),/bad stage/)
  assert.equal(core.snapshot().length,0)
  assert.equal(db.prepare('select count(*) n from inbox_receipts').get().n,0)
  db.exec('DROP TRIGGER reject_insert')
  assert.equal(core.receive(event(1)),'accepted')
  assert.equal(core.registry().subscriptions.length,1)
})
