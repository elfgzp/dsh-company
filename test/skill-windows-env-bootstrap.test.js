import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname
const dir = join(root, 'skills', 'windows-env-bootstrap')
const read = p => readFileSync(join(dir, p), 'utf8')

const skill = read('SKILL.md')
const playbook = read('PLAYBOOK.md')
const script = read('scripts/Invoke-WindowsEnvAudit.ps1')

test('skill frontmatter carries the fields a DSH agent needs to match and version it', () => {
  assert.match(skill, /^---\n/)
  assert.match(skill, /\nname: windows-env-bootstrap\n/)
  assert.match(skill, /\ndescription: .+\n/)
  assert.match(skill, /\nmetadata:\n {2}version: "\d+\.\d+\.\d+"\n/)
  assert.match(skill, /\nallowed-tools: .+\n/)
  const description = skill.match(/description: (.+)\n/)[1]
  assert.ok(description.length <= 1024, 'description must stay inside the matcher budget')
  assert.match(description, /Use when /, 'description must state when to trigger')
  assert.match(description, /Windows/, 'description must name the platform')
})

test('every playbook recipe the audit script points at actually exists', () => {
  const referenced = new Set([...script.matchAll(/PLAYBOOK ([A-D]-\d+)/g)].map(m => m[1]))
  assert.ok(referenced.size >= 8, 'the script must point at the recipes it needs')
  for (const id of referenced) {
    assert.match(playbook, new RegExp(`### ${id}\\b`), `PLAYBOOK.md is missing recipe ${id}`)
  }
  const documented = new Set([...playbook.matchAll(/### ([A-D]-\d+)/g)].map(m => m[1]))
  for (const id of documented) {
    assert.ok(referenced.has(id), `recipe ${id} is documented but the script never points at it`)
  }
})

test('the audit script stays read-only', () => {
  // 只看代码：去掉注释与字符串字面量，避免把「建议命令」当成「实际执行」。
  const code = script
    .replace(/<#[\s\S]*?#>/g, '')
    .replace(/#[^\n]*/g, '')
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, '""')
  const forbidden = [
    /Set-Content/i, /Out-File/i, /Add-Content/i, /New-Item/i, /Remove-Item/i,
    /Set-Item/i, /Rename-Item/i, /Copy-Item/i, /Move-Item/i,
    /winget\s+install/i, /corepack\s+enable/i, /npm\s+install/i, /pnpm\s+(install|add)/i,
    /git\s+config/i, /Invoke-WebRequest[^\n]*-OutFile/i, /Start-Process/i,
    /\bSet-ExecutionPolicy\b/i
  ]
  for (const pattern of forbidden) {
    assert.doesNotMatch(code, pattern, `audit script must not perform ${pattern}`)
  }
  assert.match(script, /PLAYBOOK/, 'repair commands belong in the playbook, not in the script')
  assert.match(script, /Add-Result 'OK'/, 'the script reports through the shared result helper')
  assert.match(script, /READY/, 'the script must state a single readiness verdict')
  assert.match(script, /DEGRADED/)
  assert.match(script, /BLOCKED/)
})

test('the audit script exposes the switches the device role needs', () => {
  assert.match(script, /\[string\]\$Profile\b/, 'must accept an explicit profile directory')
  assert.match(script, /\[switch\]\$Fast\b/, 'must allow skipping network probes')
  assert.match(script, /\[switch\]\$Json\b/, 'must allow machine readable output')
  assert.match(script, /DSH_HOME/, 'must discover DSH_HOME')
  assert.match(script, /DSH-Hopper/, 'must discover the independent Windows DSH_HOME layout')
})

test('the audit script stays clear of read-only automatic variables', () => {
  const code = script
    .replace(/<#[\s\S]*?#>/g, '')
    .replace(/#[^\n]*/g, '')
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, '""')
  // $Host / $PSEdition / $PID / $Matches 在 PowerShell 里是只读自动变量，赋值直接报错。
  for (const name of ['host', 'psEdition', 'pid', 'matches', 'error', 'args', 'input']) {
    assert.doesNotMatch(code, new RegExp(`\\$${name}\\s*=`), `must not assign to read-only $${name}`)
  }
  assert.doesNotMatch(script, /\[double\]\$psVersion/, 'version compare must survive a 7.5.4 style string')
})

test('the audit script ships as UTF-8 with BOM so PowerShell 5.1 can run it directly', () => {
  const bytes = readFileSync(join(dir, 'scripts/Invoke-WindowsEnvAudit.ps1'))
  assert.deepEqual([...bytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], 'missing UTF-8 BOM')
})

test('the playbook recipe for inline payload delivery actually parses', () => {
  // 实测踩过：New-Object IO.MemoryStream(,[Convert]::FromBase64String($b)) 会多一个 ')'，5.1 报 ParserError。
  assert.doesNotMatch(playbook, /MemoryStream\(\,\[Convert\]/, 'the known broken one-liner must not be documented as-is')
  assert.match(playbook, /MemoryStream\(,\$bytes\)/, 'use the two-step form that parses')
  assert.match(playbook, /UTF-8 with BOM/, 'must document the BOM requirement')
})

test('skill files are complete and self-contained', () => {
  assert.deepEqual(readdirSync(dir).sort(), ['PLAYBOOK.md', 'SKILL.md', 'scripts'])
  assert.deepEqual(readdirSync(join(dir, 'scripts')), ['Invoke-WindowsEnvAudit.ps1'])
  assert.match(skill, /PLAYBOOK\.md/, 'skill must link the repair recipes')
  assert.match(playbook, /投喂决策树/, 'playbook must answer how to deliver a package offline')
})
