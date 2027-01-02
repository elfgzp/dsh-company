import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const root = new URL('..', import.meta.url).pathname
const dir = join(root, 'skills', 'model-backoff-cost')
const read = p => readFileSync(join(dir, p), 'utf8')

const skill = read('SKILL.md')
const allowlist = JSON.parse(read('references/allowlist.json'))
const poolDoc = read('references/candidate-pool.md')
const sourcesDoc = read('references/data-sources.md')
const troubleDoc = read('references/troubleshooting.md')
const script = read('scripts/audit-backoff-config.mjs')

const auditModule = await import(join(dir, 'scripts', 'audit-backoff-config.mjs'))

/** 造一个退避配置齐全的临时 profile。 */
function makeFixture(overrides = {}) {
  const base = mkdtempSync(join(tmpdir(), 'backoff-fixture-'))
  const profile = join(base, 'profile')
  mkdirSync(join(profile, 'node_modules', 'dsh-model-round-robin', 'lib'), { recursive: true })
  const patch = overrides.patch ?? [
    '- id: dsh-model-round-robin',
    '  name: dsh-model-round-robin',
    '  config:',
    '    enabled: true',
    '    routes:',
    '      - provider: tencent-intranet',
    '        model: "hy4.1-flash"',
    '      - provider: tencent-intranet',
    '        model: "hy4std"',
    '    defaultCooldownMs: 18000000',
    '    includeSubagents: true',
  ].join('\n')
  writeFileSync(join(profile, 'cordis.patch.yml'), patch, 'utf8')
  const spec = overrides.spec ?? 'github:elfgzp/dsh-model-round-robin#c0e5a2d920e74f6c99ba774c6787d40cf4a839b2'
  writeFileSync(join(profile, 'package.json'), JSON.stringify({ dependencies: { 'dsh-model-round-robin': spec } }), 'utf8')
  writeFileSync(
    join(profile, 'node_modules', 'dsh-model-round-robin', 'lib', 'reset-time.js'),
    overrides.tzFix ?? 'const ZONE_AFTER_STAMP = /UTC\\+8/;\n',
    'utf8',
  )
  const statePath = join(base, 'state.json')
  writeFileSync(statePath, overrides.state ?? JSON.stringify({
    version: 1,
    models: { 'tencent-intranet/hy4.1-flash': { cooldownUntil: 1798888825000, failures: 1, code: 'RATE_LIMIT' } },
  }), 'utf8')
  return { base, profile, statePath, allowlistPath: join(dir, 'references', 'allowlist.json') }
}

const findResult = (report, item) => report.results.find(r => r.item === item)
const cleanup = fixture => rmSync(fixture.base, { recursive: true, force: true })

test('skill frontmatter carries the fields a DSH agent needs to match and version it', () => {
  assert.match(skill, /^---\n/)
  assert.match(skill, /\nname: model-backoff-cost\n/)
  assert.match(skill, /\ndescription: .+\n/)
  assert.match(skill, /\nmetadata:\n {2}version: "\d+\.\d+\.\d+"\n/)
  assert.match(skill, /\nallowed-tools: .+\n/)
  const description = skill.match(/description: (.+)\n/)[1]
  assert.ok(description.length <= 1024, 'description must stay inside the matcher budget')
  assert.match(description, /Use when /, 'description must state when to trigger')
  assert.match(description, /模型/, 'description must name the subject')
})

test('the skill states the one formula and the tiebreak, not a paraphrase of it', () => {
  assert.match(skill, /K = V × R/, 'the sort key must be written down')
  assert.match(skill, /V = s \/ C\^α/, 'the value must carry the tunable exponent')
  assert.match(skill, /C = max\(M, EPS\)/, 'the cost floor must be stated')
  assert.match(skill, /EPS = 0\.05/, 'the cost floor constant must match the spec')
  assert.match(skill, /S = 0\.30·intelligence \+ 0\.35·engineering \+ 0\.35·codingAgent/, 'the task weights must match the spec')
  assert.match(skill, /K 降序；并列时 ① 倍率低优先 ② S 高优先 ③ 冷却恢复早优先/, 'the tiebreak order must be explicit')
  assert.match(skill, /默认 1（纯性价比/, 'the default exponent must be stated')
})

test('the skill keeps the hard exclusions that the pool snapshot encodes', () => {
  assert.match(skill, /\*\*`echo`\*\*/, 'echo must be called out as banned')
  assert.match(skill, /顾问专用，禁止自动切换/, 'astra must be advisor-only')
  assert.match(skill, /图像 \/ 音频模型/, 'image and audio models must be excluded')
  assert.match(skill, /`auto` \/ `codewise-\*`/, 'routing and tool models must be excluded')
  assert.match(skill, /`disabled` 模型/, 'disabled models must be excluded')
})

test('the skill tells the role what to do when the quota cannot be computed', () => {
  assert.match(skill, /降级模式/, 'the degraded mode must exist')
  assert.match(skill, /池收缩 = 仅 x0\.00 内部模型/, 'the degraded pool must be defined')
  assert.match(skill, /降级不付费空转/, 'the no-spin rule must be stated')
  assert.match(skill, /不盲转付费/, 'blind paid fallback must be ruled out')
  assert.match(skill, /不反复刷请求/, 'the degraded mode must not spin')
  assert.match(skill, /无可用模型/, 'the exhausted-pool outcome must be named')
})

test('the skill tells the role how the two rating scales are reconciled', () => {
  assert.match(skill, /get_model_ratings/, 'the host rating tool must be named')
  assert.match(skill, /Never invent scores for unrated routes/, 'the no-invented-scores rule must be quoted')
  assert.match(skill, /log10\(10 \+ blended×1000\)/, 'the native-collab cheap formula must be stated')
  assert.match(skill, /内网倍率 M/, 'the real billing axis must be stated')
  assert.match(skill, /差异过大 → 判数据可疑/, 'the cross-check rule must be stated')
  assert.match(skill, /R×0\.90/, 'the stale snapshot factor must be stated')
  assert.match(skill, /12h/, 'the snapshot age limit must be stated')
})

test('the skill states when to move the cost exponent', () => {
  assert.match(skill, /α < 1[^\n]*更偏\*\*能力\*\*/, 'a lower exponent must favor capability')
  assert.match(skill, /α > 1[^\n]*更偏\*\*省钱\*\*/, 'a higher exponent must favor saving')
  assert.match(skill, /是\*\*策略参数\*\*/, 'the exponent must be a policy parameter, not a constant')
})

test('the self-heal contract matches the spec: same cadence, change only, idempotent, rollback, audit', () => {
  assert.match(skill, /5h 同频/, 'the cadence must be five hours')
  assert.match(skill, /仅当有序候选链发生变化\*\*才下发/, 'an unchanged chain must not be written')
  assert.match(skill, /幂等键：`hash\(sorted chain \+ policy version\)`/, 'the idempotency key must match')
  assert.match(skill, /不符则自动回滚/, 'a failed verify must roll back')
  assert.match(skill, /JSONL 追加/, 'the audit must be an append-only trail')
  assert.match(skill, /单写者锁/, 'the single writer lock must be stated')
})

test('the allowlist snapshot keeps the pool the spec scored', () => {
  assert.equal(allowlist.auto.length, 42, 'the automatic pool must hold the 42 scored models')
  assert.equal(allowlist.advisor.length, 3, 'the advisor pool must hold the three astra models')
  assert.equal(allowlist.excluded.length, 7, 'the excluded set must hold the seven non-candidates')
  assert.equal(allowlist.auto.length + allowlist.advisor.length + allowlist.excluded.length, 52, 'the whole catalog must add up')
  assert.equal(allowlist.tiers.reduce((n, t) => n + t.count, 0), 42, 'the tiers must cover the automatic pool')
  assert.deepEqual(allowlist.tiers.map(t => t.count), [2, 8, 3, 8, 21], 'the tier sizes must match the spec')
  assert.ok(!allowlist.auto.some(m => m.id === 'echo'), 'echo must not be in the automatic pool')
  assert.ok(!allowlist.auto.some(m => m.id.endsWith('-astra')), 'astra must not be in the automatic pool')
  assert.ok(allowlist.advisor.every(m => m.id.endsWith('-astra')), 'only astra belongs to the advisor pool')
  assert.ok(allowlist.excluded.some(m => m.id === 'echo'), 'echo must stay on the exclusion list')
  assert.ok(allowlist.excluded.some(m => m.id === 'auto'), 'auto must stay on the exclusion list')
  assert.ok(allowlist.excluded.some(m => m.id.startsWith('codewise-')), 'codewise models must stay on the exclusion list')
})

test('every K value in the snapshot recomputes from M, S and R', () => {
  // K = V × R, V = s / C, C = max(M, EPS), s = S/100, EPS = 0.05
  for (const row of allowlist.auto) {
    const s = row.S / 100
    const C = Math.max(row.mult, 0.05)
    const K = (s / C) * row.R
    assert.ok(Math.abs(K - row.K) < 0.01, `${row.id}: expected K≈${row.K}, recomputed ${K}`)
  }
  const head = allowlist.auto.slice(0, 3).map(m => `${m.id} ${m.mult} ${m.S} ${m.K}`)
  assert.deepEqual(head, ['hy4std 0 35.2 6.34', 'hy4.1-flash 0 33.6 5.14', 'kimi-k3.2-flash 0.1 45.6 4.56'],
    'the pool head must match the spec table')
})

test('the pool document agrees with the machine readable snapshot', () => {
  for (const row of allowlist.auto.slice(0, 14)) {
    assert.match(poolDoc, new RegExp(`\\|\\s*${row.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*\\|`),
      `the pool document must list ${row.id}`)
  }
  assert.match(poolDoc, /gpt-6\.3-astra/, 'the advisor pool must be documented')
  assert.match(poolDoc, /顾问池（3 条，禁止自动切换）/, 'the advisor pool must be labelled')
  assert.match(poolDoc, /排除清单（7 条，不进任何池）/, 'the exclusion list must be labelled')
})

test('the references cover the sources, the pool and the known failures', () => {
  assert.match(sourcesDoc, /getConfig/, 'the multiplier source must be documented')
  assert.match(sourcesDoc, /credits/, 'the credits field must be documented')
  assert.match(sourcesDoc, /model-ratings\.json/, 'the rating snapshot path must be documented')
  assert.match(sourcesDoc, /CACHE_MAX_AGE_MS = 12h/, 'the snapshot age limit must be documented')
  assert.match(sourcesDoc, /intranet-catalog-52\.jsonl/, 'the raw catalog sample must be cited')
  assert.match(troubleDoc, /routes.*为空.*插件静默放行|routes.*为空.*直接放行/, 'the empty routes root cause must be documented')
  assert.match(troubleDoc, /index\.js:705/, 'the silent pass code reference must be kept')
  assert.match(troubleDoc, /UTC\+8/, 'the timezone root cause must be documented')
  assert.match(troubleDoc, /限流域独立/, 'the quota pool versus rate limit distinction must be documented')
})

test('the audit script stays read-only and never reaches a model interface', () => {
  const code = script
    .replace(/<#[\s\S]*?#>/g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/'[^']*'/g, "''")
    .replace(/"[^"]*"/g, '""')
  for (const pattern of [/writeFile/i, /appendFile/i, /mkdir/i, /rmSync/i, /unlink/i, /rename/i, /copyFile/i, /createWriteStream/i]) {
    assert.doesNotMatch(code, pattern, `the audit script must not perform ${pattern}`)
  }
  for (const pattern of [/fetch\(/, /https?:\/\/.*api/, /openai/i, /completions/i, /chat\.completions/i]) {
    assert.doesNotMatch(code, pattern, `the audit script must not call ${pattern}`)
  }
  assert.match(script, /readFileSync/, 'the audit script must read the files it inspects')
  assert.match(script, /只读/, 'the audit script must state that it is read-only')
})

test('the audit script reports every check the skill promises', () => {
  for (const item of ['routes 非空', 'route id 合法', 'echo 未误入', '顾问模型未入池', '工具/图像模型未入池',
    '依赖钉到具体 sha', '时区修复文件', '冷却字段可解析']) {
    assert.ok(script.includes(item), `the audit script must report ${item}`)
  }
  assert.match(script, /READY/, 'the audit script must state a single readiness verdict')
  assert.match(script, /BLOCKED/, 'the audit script must state a single readiness verdict')
})

test('a healthy profile passes every check', () => {
  const fixture = makeFixture()
  try {
    const report = auditModule.audit({ profile: fixture.profile, state: fixture.statePath, allowlist: fixture.allowlistPath })
    assert.equal(report.verdict, 'READY', JSON.stringify(report.results, null, 2))
    for (const item of ['routes 非空', 'route id 合法', 'echo 未误入', '依赖钉到具体 sha', '时区修复文件', '冷却字段可解析']) {
      assert.equal(findResult(report, item).status, 'OK', `${item} should be OK`)
    }
  } finally {
    cleanup(fixture)
  }
})

test('empty routes are the top failure and are reported as such', () => {
  const fixture = makeFixture({ patch: [
    '- id: dsh-model-round-robin',
    '  name: dsh-model-round-robin',
    '  config:',
    '    enabled: true',
    '    routes: []',
    '    defaultCooldownMs: 18000000',
    '    includeSubagents: true',
  ].join('\n') })
  try {
    const report = auditModule.audit({ profile: fixture.profile, state: fixture.statePath, allowlist: fixture.allowlistPath })
    assert.equal(report.verdict, 'BLOCKED')
    const routes = findResult(report, 'routes 非空')
    assert.equal(routes.status, 'BLOCKED')
    assert.match(routes.evidence, /routes=\[\]/, 'the evidence must quote the empty list')
    assert.match(routes.fix, /放行/, 'the fix must point at the silent pass')
  } finally {
    cleanup(fixture)
  }
})

test('a model id outside the pool is rejected instead of being silently routed nowhere', () => {
  const fixture = makeFixture({ patch: [
    '- id: dsh-model-round-robin',
    '  config:',
    '    enabled: true',
    '    routes:',
    '      - provider: tencent-intranet',
    '        model: "hy4"',
    '    defaultCooldownMs: 18000000',
    '    includeSubagents: true',
  ].join('\n') })
  try {
    const report = auditModule.audit({ profile: fixture.profile, state: fixture.statePath, allowlist: fixture.allowlistPath })
    const ids = findResult(report, 'route id 合法')
    assert.equal(ids.status, 'BLOCKED')
    assert.match(ids.evidence, /hy4/, 'the evidence must name the offending id')
    assert.match(ids.fix, /静默路由到空处/, 'the fix must explain the silent failure')
  } finally {
    cleanup(fixture)
  }
})

test('echo and the advisor models are caught even when the pool would otherwise pass', () => {
  const fixture = makeFixture({ patch: [
    '- id: dsh-model-round-robin',
    '  config:',
    '    enabled: true',
    '    routes:',
    '      - provider: tencent-intranet',
    '        model: "echo"',
    '      - provider: tencent-intranet',
    '        model: "gpt-6.3-astra"',
    '      - provider: tencent-intranet',
    '        model: "auto"',
    '    defaultCooldownMs: 18000000',
    '    includeSubagents: true',
  ].join('\n') })
  try {
    const report = auditModule.audit({ profile: fixture.profile, state: fixture.statePath, allowlist: fixture.allowlistPath })
    assert.equal(findResult(report, 'echo 未误入').status, 'BLOCKED')
    assert.equal(findResult(report, '顾问模型未入池').status, 'BLOCKED')
    assert.equal(findResult(report, '工具/图像模型未入池').status, 'BLOCKED')
  } finally {
    cleanup(fixture)
  }
})

test('an unpinned dependency and a missing timezone fix are both caught', () => {
  const fixture = makeFixture({
    spec: 'github:elfgzp/dsh-model-round-robin',
    tzFix: 'const nothing = 1;\n',
  })
  try {
    const report = auditModule.audit({ profile: fixture.profile, state: fixture.statePath, allowlist: fixture.allowlistPath })
    const pin = findResult(report, '依赖钉到具体 sha')
    assert.equal(pin.status, 'BLOCKED')
    assert.match(pin.evidence, /没有 #commit 段/, 'the evidence must say why it is unpinned')
    const tz = findResult(report, '时区修复文件')
    assert.equal(tz.status, 'BLOCKED')
    assert.match(tz.evidence, /ZONE_AFTER_STAMP 命中 0 次/, 'the evidence must quote the missing marker')
  } finally {
    cleanup(fixture)
  }
})

test('an unreadable cooldown state is caught with the original error', () => {
  const fixture = makeFixture({ state: '{ this is not json' })
  try {
    const report = auditModule.audit({ profile: fixture.profile, state: fixture.statePath, allowlist: fixture.allowlistPath })
    const state = findResult(report, '冷却字段可解析')
    assert.equal(state.status, 'BLOCKED')
    assert.match(state.evidence, /解析失败/, 'the evidence must carry the parse error')
  } finally {
    cleanup(fixture)
  }
})

test('the audit script exposes the switches the device role needs', () => {
  assert.match(script, /--profile/, 'the script must accept an explicit profile directory')
  assert.match(script, /--json/, 'the script must allow machine readable output')
  assert.match(script, /--state/, 'the script must accept an explicit state file')
  assert.match(script, /--allowlist/, 'the script must accept an explicit allowlist')
  assert.match(script, /EXIT = \{ ok: 0, blocked: 1, usage: 2 \}/, 'the exit codes must be declared')
})

test('the skill ships the whole directory and nothing stray', () => {
  assert.deepEqual(readdirSync(dir).sort(), ['SKILL.md', 'references', 'scripts'])
  assert.deepEqual(readdirSync(join(dir, 'references')).sort(), ['allowlist.json', 'candidate-pool.md', 'data-sources.md', 'troubleshooting.md'])
  assert.deepEqual(readdirSync(join(dir, 'scripts')).sort(), ['audit-backoff-config.mjs'])
})
