import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtempSync,realpathSync,writeFileSync,rmSync,chmodSync,renameSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {readRoster} from '../index.js'

test('enrollment requires a private roster tied to this device and release',t=>{
 const dir=realpathSync(mkdtempSync(join(tmpdir(),'roles-')))
 t.after(()=>rmSync(dir,{recursive:true,force:true}))
 const file=join(dir,'roster.json')
 const binding={project:'demo',role:'manager',workspaceId:'ws',allowCreate:true}
 const grant={release:'a'.repeat(64),deviceId:'local',canCreate:true}
 const roster={schema:1,release:grant.release,deviceId:'local',bindings:[binding]}
 assert.throws(()=>readRoster(dir,grant))
 writeFileSync(file,JSON.stringify(roster),{mode:0o600})
 assert.deepEqual(readRoster(dir,grant),[binding])
 assert.deepEqual(readRoster(dir,{...grant,canCreate:false}),[{...binding,allowCreate:false}])
 assert.throws(()=>readRoster(dir,{...grant,release:'b'.repeat(64)}))
 assert.throws(()=>readRoster(dir,{...grant,deviceId:'other'}))
 chmodSync(file,0o644)
 assert.throws(()=>readRoster(dir,grant))
 renameSync(file,file+'.old')
 assert.throws(()=>readRoster(dir,grant))
})
