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

test('the audit script checks the backoff configuration, not just whether routes exist', () => {
  // 退避「没生效」的历史根因不止 routes 空：还有非法 id、echo 误入、时区修复缺失、依赖未钉 sha、冷却字段坏。
  for (const item of [
    'routes 非空',
    'route id 在白名单',
    'echo 未误入',
    '顾问/工具/图像模型未入池',
    '时区修复文件',
    '依赖钉到具体 sha',
    '冷却字段可解析',
  ]) {
    assert.ok(script.includes(item), `the audit script must report ${item}`)
  }
  assert.match(script, /ZONE_AFTER_STAMP/, 'the timezone fix must be probed by its marker')
  assert.match(script, /model-round-robin-state\.json/, 'the cooldown state file must be inspected')
  assert.match(script, /#\(\[0-9a-fA-F\]\{40\}\)\$/, 'the dependency must be checked for a 40 hex sha')
  assert.match(skill, /### E 退避配置体检/, 'the skill must document the backoff health section')
  assert.match(skill, /E-1/, 'the skill must order the backoff checks')
})

test('the backoff section stays read-only and never reaches a model interface', () => {
  const code = script
    .replace(/<#[\s\S]*?#>/g, '')
    .replace(/#[^\n]*/g, '')
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, '""')
  for (const pattern of [
    /Set-Content/i, /Out-File/i, /Add-Content/i, /New-Item/i, /Remove-Item/i,
    /Invoke-WebRequest/i, /Start-Process/i, /winget/i, /npm\s+install/i, /pnpm\s+(install|add)/i,
  ]) {
    assert.doesNotMatch(code, pattern, `the backoff check must not perform ${pattern}`)
  }
  assert.match(script, /Get-BackoffRouteModels/, 'the backoff check must parse the routes')
  assert.match(script, /Get-BackoffDependencySpec/, 'the backoff check must read the dependency')
  // 只读自动变量：$Matches 是自动变量，不能赋值（PowerShell 会直接报错）。
  assert.doesNotMatch(script, /\$Matches\s*=[^=]/, 'must not assign to $Matches')
})

test('the backoff model allowlist matches the cost-scored pool the strategy layer maintains', () => {
  const allowlist = JSON.parse(readFileSync(join(root, 'skills', 'model-backoff-cost', 'references', 'allowlist.json'), 'utf8'))
  const allowed = allowlist.auto.map(m => m.id)
  assert.equal(allowed.length, 42, 'the scored pool must hold 42 models')
  // 脚本里的白名单必须与策略层那份快照一致，不能各写一份。
  for (const id of allowed) {
    assert.ok(script.includes(`'${id}'`), `the Windows audit must know the scored model ${id}`)
  }
  assert.ok(script.includes("'echo'"), 'echo must be on the banned list')
  for (const id of allowlist.advisor.map(m => m.id)) {
    assert.ok(script.includes(`'${id}'`), `the Windows audit must know the advisor-only model ${id}`)
  }
  assert.doesNotMatch(script, /Add-Result[^\n]*'hy4'[^\n]*(?!hy4std)/, 'the fake id hy4 must not be treated as allowed')
})

test('the playbook gives a repair recipe for every backoff finding', () => {
  for (const id of ['E-1', 'E-2', 'E-3', 'E-4', 'E-5', 'E-6', 'E-7']) {
    assert.ok(playbook.includes(id), `PLAYBOOK.md must document ${id}`)
  }
  assert.match(playbook, /### D-5 退避配置体检/, 'the backoff health section needs its own recipe')
  assert.match(playbook, /963368884c06a15c390f266cc7299db613f9d3f5/, 'the current 0.2.2 pin must be recorded')
  assert.match(playbook, /c0e5a2d920e74f6c99ba774c6787d40cf4a839b2/, 'the historical fix pin must be recorded')
  assert.match(playbook, /9e9da7b755b269c7ee3504acf1b0715646f9e5ae02b19402424b4f70b1a7abc0/, 'the known good file hash must be recorded')
})

test('skill files are complete and self-contained', () => {
  assert.deepEqual(readdirSync(dir).sort(), ['PLAYBOOK.md', 'SKILL.md', 'scripts'])
  assert.deepEqual(readdirSync(join(dir, 'scripts')), ['Invoke-WindowsEnvAudit.ps1'])
  assert.match(skill, /PLAYBOOK\.md/, 'skill must link the repair recipes')
  assert.match(playbook, /投喂决策树/, 'playbook must answer how to deliver a package offline')
})
