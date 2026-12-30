import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { openChannel } from '../channel.js'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

test('a paired main thread sees one short hint on its next prompt, never a wake-up or a body',t=>{
  const root=mkdtempSync(join(tmpdir(),'local-hook-'))
  writeFileSync(join(root,'pair.json'),JSON.stringify({enabled:true,codex:'parent',dsh:'existing'}),{mode:0o600})
  const box=openChannel(root)
  t.after(()=>{box.close();rmSync(root,{recursive:true,force:true})})
  box.send('dsh','existing',{id:'query-2',text:'sensitive sample'})
  function run(change={}){
    const input=JSON.stringify({hook_event_name:'UserPromptSubmit',session_id:'parent',prompt:'private request',...change})
    const result=spawnSync(process.execPath,[fileURLToPath(new URL('../hook.js',import.meta.url)),root],{input,encoding:'utf8'})
    assert.equal(result.status,0)
    assert.doesNotMatch(result.stdout+result.stderr,/sensitive sample|private request/)
    return JSON.parse(result.stdout)
  }
  for(const patch of [{session_id:'other'},{hook_event_name:'Stop'},{agent_id:'sub'},{thread_id:'other'}])
    assert.deepEqual(run(patch),{})
  const hint=run().hookSpecificOutput
  assert.equal(hint.hookEventName,'UserPromptSubmit')
  assert.match(hint.additionalContext,/query-2/)
  assert.deepEqual(run(),{})
  assert.equal(box.status('dsh','existing','query-2').status,'pending')
})
