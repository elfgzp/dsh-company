#!/usr/bin/env node
/**
 * 只读体检：核对一台机器的模型退避基础设施是否真的生效。
 *
 * 铁律：
 *   - 只读。本脚本不写任何文件、不改任何配置、不调用模型接口、不重启任何东西。
 *   - 每条结论都带原始证据片段。没证据的不写。
 *   - 修复动作只作为建议输出，由有授权的人执行。
 *
 * 用法：
 *   node audit-backoff-config.mjs --profile ~/.dsh/profiles/desktop
 *   node audit-backoff-config.mjs --profile <dir> --json
 *
 * 退出码：0 全部通过 / 1 存在 BLOCKED / 2 用法错误
 */

import { readFileSync, existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, dirname, basename } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const ALLOWLIST_PATH = join(HERE, '..', 'references', 'allowlist.json')

const PLUGIN_ID = 'dsh-model-round-robin'
const PLUGIN_PACKAGE = 'dsh-model-round-robin'
const TZ_FIX_FILE = join('lib', 'reset-time.js')
const TZ_FIX_MARKER = 'ZONE_AFTER_STAMP'
const SHA40 = /^[0-9a-f]{40}$/

/** 退出码：0 通过，1 有 BLOCKED，2 用法错误。 */
const EXIT = { ok: 0, blocked: 1, usage: 2 }

/**
 * 解析命令行参数。
 * @param {string[]} argv - 原始参数。
 * @returns {{profile?: string, json: boolean, allowlist: string, state?: string, usageError?: string}}
 */
export function parseArgs(argv) {
  const out = { json: false, allowlist: ALLOWLIST_PATH }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--json') out.json = true
    else if (arg === '--profile') out.profile = argv[++i]
    else if (arg === '--state') out.state = argv[++i]
    else if (arg === '--allowlist') out.allowlist = argv[++i]
    else if (arg === '--help' || arg === '-h') out.usageError = null
    else if (arg.startsWith('--profile=')) out.profile = arg.slice('--profile='.length)
    else if (arg.startsWith('--state=')) out.state = arg.slice('--state='.length)
    else if (arg.startsWith('--allowlist=')) out.allowlist = arg.slice('--allowlist='.length)
    else return { ...out, usageError: `未知参数: ${arg}` }
  }
  if (out.usageError === null) out.usageError = undefined
  else if (!out.usageError && !out.profile) out.usageError = '必须用 --profile 指定 DSH profile 目录'
  return out
}

/**
 * 从 cordis.patch.yml 的文本里抽出某个插件覆盖行的 config 字段。
 * 只做文本级定位：YAML 的嵌套缩进靠行首空格判断，不引入 YAML 依赖。
 *
 * @param {string} text - cordis.patch.yml 原文。
 * @param {string} id - 覆盖行 id。
 * @returns {{idCount: number, block: string[]}} 命中次数与该行所属的文本块。
 */
export function extractPatchBlock(text, id) {
  const lines = text.split(/\r?\n/)
  const idCount = lines.filter(l => new RegExp(`^\\s*-\\s*id:\\s*${id}\\s*$`).test(l)).length
  const start = lines.findIndex(l => new RegExp(`^\\s*-\\s*id:\\s*${id}\\s*$`).test(l))
  if (start < 0) return { idCount, block: [] }
  const baseIndent = lines[start].match(/^\s*/)[0].length
  const block = []
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i]
    const indent = line.match(/^\s*/)[0].length
    // 下一个同级条目（`- id:` / `- insert:` / 顶层键）即本块结束。
    if (line.trim() && indent <= baseIndent) break
    block.push(line)
  }
  return { idCount, block }
}

/**
 * 从覆盖行文本块里读出 routes 列表。
 *
 * @param {string[]} block - 覆盖行文本块。
 * @returns {{routes: Array<{provider: string, model: string}>, raw: string, hasEnabled: boolean, cooldownMs: number|null}}
 */
export function parseRoutes(block) {
  const raw = block.join('\n')
  const routes = []
  const routeIdx = block.findIndex(l => /^\s*routes:\s*(.*)$/.test(l))
  if (routeIdx >= 0) {
    const inline = block[routeIdx].match(/^\s*routes:\s*(.*)$/)[1].trim()
    if (inline && inline !== '[]') {
      // 行内写法：[ { provider: x, model: y } ] —— 逐个抠出 model。
      const provider = inline.match(/provider:\s*['"]?([^'",}\s]+)['"]?/)?.[1]
      const model = inline.match(/model:\s*['"]?([^'",}\s]+)['"]?/)?.[1]
      if (provider && model) routes.push({ provider, model })
    }
    const routeIndent = block[routeIdx].match(/^\s*/)[0].length
    for (let i = routeIdx + 1; i < block.length; i++) {
      const line = block[i]
      const indent = line.match(/^\s*/)[0].length
      if (line.trim() && indent <= routeIndent && !/^\s*-\s/.test(line)) break
      if (/^\s*-\s*provider:/.test(line)) {
        const provider = line.match(/provider:\s*['"]?([^'"\s]+)['"]?/)?.[1]
        let model = null
        for (let j = i + 1; j < block.length; j++) {
          const m = block[j].match(/^\s*model:\s*['"]?([^'"\s]+)['"]?/)
          if (m) { model = m[1]; break }
        }
        if (provider && model) routes.push({ provider, model })
      }
    }
  }
  const text = block.join('\n')
  const enabled = /^\s*enabled:\s*true\s*$/m.test(text)
  const cooldownRaw = text.match(/defaultCooldownMs:\s*(\d+)/)?.[1]
  const hasSubagents = /^\s*includeSubagents:\s*(true|false)\s*$/m.test(text)
  return { routes, raw, hasEnabled: enabled, cooldownMs: cooldownRaw ? Number(cooldownRaw) : null, hasSubagents }
}

/**
 * 从 profile 的 package.json 里读插件依赖的 specifier。
 *
 * @param {string} profileDir - profile 目录。
 * @returns {{specifier: string|null, source: string}} 依赖值与出处说明。
 */
export function readDependency(profileDir) {
  const pkgPath = join(profileDir, 'package.json')
  if (!existsSync(pkgPath)) return { specifier: null, source: `缺失: ${pkgPath}` }
  let pkg
  try {
    pkg = JSON.parse(readFileSync(pkgPath, 'utf8'))
  } catch (err) {
    return { specifier: null, source: `解析失败: ${err.message}` }
  }
  const deps = pkg.dependencies ?? {}
  const specifier = deps[PLUGIN_PACKAGE] ?? null
  return { specifier, source: `${pkgPath} dependencies.${PLUGIN_PACKAGE}` }
}

/**
 * 判断依赖是否钉到具体 sha。
 *
 * @param {string|null} specifier - 依赖值。
 * @returns {{pinned: boolean, sha: string|null, reason: string}} 判定与证据。
 */
export function checkPin(specifier) {
  if (!specifier) return { pinned: false, sha: null, reason: '依赖里没有这个插件' }
  const m = specifier.match(/#([0-9a-fA-F]+)$/)
  if (!m) return { pinned: false, sha: null, reason: `依赖没有 #commit 段（${specifier}）` }
  const sha = m[1]
  if (!SHA40.test(sha)) {
    return { pinned: false, sha, reason: `commit 段不是 40 位 sha（${sha}）——可能被 install 覆盖回旧版` }
  }
  return { pinned: true, sha, reason: `钉到 ${sha}` }
}

/**
 * 检查插件包内的时区修复文件。
 *
 * @param {string} profileDir - profile 目录。
 * @returns {{present: boolean, hits: number, path: string, reason: string}} 判定与证据。
 */
export function checkTimezoneFix(profileDir) {
  const pluginDir = join(profileDir, 'node_modules', PLUGIN_PACKAGE)
  const fixPath = join(pluginDir, TZ_FIX_FILE)
  if (!existsSync(pluginDir)) {
    return { present: false, hits: 0, path: fixPath, reason: `插件未安装于 ${pluginDir}` }
  }
  if (!existsSync(fixPath)) {
    return { present: false, hits: 0, path: fixPath, reason: `时区修复文件不存在: ${fixPath}` }
  }
  let text
  try {
    text = readFileSync(fixPath, 'utf8')
  } catch (err) {
    return { present: false, hits: 0, path: fixPath, reason: `读取失败: ${err.message}` }
  }
  const hits = text.split(TZ_FIX_MARKER).length - 1
  return {
    present: hits > 0,
    hits,
    path: fixPath,
    reason: hits > 0
      ? `${TZ_FIX_MARKER} 命中 ${hits} 次`
      : `${TZ_FIX_MARKER} 命中 0 次——429 冷却时长会随机器时区漂移`,
  }
}

/**
 * 解析冷却状态文件。
 *
 * @param {string} statePath - 状态文件路径。
 * @returns {{ok: boolean, reason: string, entries: Array<object>}} 判定与逐条记录。
 */
export function checkCooldownState(statePath) {
  if (!existsSync(statePath)) {
    return { ok: false, reason: `冷却状态文件不存在: ${statePath}（从没有记录过冷却 → 退避很可能没生效）`, entries: [] }
  }
  let raw
  try {
    raw = JSON.parse(readFileSync(statePath, 'utf8'))
  } catch (err) {
    return { ok: false, reason: `解析失败: ${err.message}`, entries: [] }
  }
  const models = raw?.models
  if (!models || typeof models !== 'object') {
    return { ok: false, reason: `缺少 models 字段: ${statePath}`, entries: [] }
  }
  const entries = []
  const problems = []
  for (const [key, value] of Object.entries(models)) {
    if (!value || typeof value !== 'object') {
      problems.push(`${key}: 记录不是对象`)
      continue
    }
    if (typeof value.cooldownUntil !== 'number' || !Number.isFinite(value.cooldownUntil)) {
      problems.push(`${key}: cooldownUntil 不是有限数字`)
    }
    if (typeof value.code !== 'string' || value.code.length === 0) {
      problems.push(`${key}: 缺 code 字段`)
    }
    const slash = key.indexOf('/')
    if (slash < 0) problems.push(`${key}: key 形如 provider/model 才对`)
    entries.push({
      key,
      provider: slash >= 0 ? key.slice(0, slash) : null,
      model: slash >= 0 ? key.slice(slash + 1) : null,
      cooldownUntil: value.cooldownUntil ?? null,
      code: value.code ?? null,
      failures: value.failures ?? null,
    })
  }
  return {
    ok: problems.length === 0,
    reason: problems.length === 0
      ? `${entries.length} 条冷却记录，字段齐全`
      : problems.join('; '),
    entries,
  }
}

/**
 * 主体检流程。
 *
 * @param {{profile: string, state?: string, allowlist: string}} options - 输入。
 * @returns {{results: Array<object>, verdict: string}} 分项结果与总判定。
 */
export function audit(options) {
  const results = []
  const add = (status, item, evidence, fix = '') => results.push({ status, item, evidence, fix })

  // 0. 白名单。
  let allowlist = null
  try {
    allowlist = JSON.parse(readFileSync(options.allowlist, 'utf8'))
  } catch (err) {
    add('BLOCKED', '白名单', `读取失败: ${err.message}`, '把 references/allowlist.json 一起带过去')
    return { results, verdict: 'BLOCKED' }
  }
  const allowedIds = new Set((allowlist.auto ?? []).map(m => m.id))
  const advisorIds = new Set((allowlist.advisor ?? []).map(m => m.id))
  const allowedProviders = new Set(allowlist.provider ? [allowlist.provider] : [])

  const profileDir = options.profile
  const patchPath = join(profileDir, 'cordis.patch.yml')
  const statePath = options.state ?? join(homedir(), '.dsh', 'model-round-robin-state.json')

  // 1. 覆盖行 + routes。
  let routes = []
  let routeRaw = ''
  let idCount = 0
  let hasEnabled = false
  let hasSubagents = false
  let cooldownMs = null
  if (!existsSync(patchPath)) {
    add('BLOCKED', 'routes 配置', `缺失: ${patchPath}`, '这个 profile 没有 cordis.patch.yml，退避无处可配')
  } else {
    let text = ''
    try {
      text = readFileSync(patchPath, 'utf8')
    } catch (err) {
      add('BLOCKED', 'routes 配置', `读取失败: ${err.message}`, '')
    }
    const parsed = extractPatchBlock(text, PLUGIN_ID)
    idCount = parsed.idCount
    if (idCount === 0) {
      add('BLOCKED', 'routes 配置', `${PLUGIN_ID} 覆盖行缺失（${patchPath}）`,
        '写一条 `- id: dsh-model-round-robin` 覆盖行，四个字段写全')
    } else if (idCount > 1) {
      add('BLOCKED', 'routes 配置', `${PLUGIN_ID} 覆盖行出现 ${idCount} 次`,
        '重复 id 会让整条覆盖记录被丢弃，且 --dump-config 仍 exit 0；必须去重')
    } else {
      const r = parseRoutes(parsed.block)
      routes = r.routes
      routeRaw = r.raw
      hasEnabled = r.hasEnabled
      hasSubagents = r.hasSubagents
      cooldownMs = r.cooldownMs
    }
  }

  // 2. routes 非空。
  if (routes.length === 0) {
    add('BLOCKED', 'routes 非空', `routes=[] （${patchPath}）`,
      'routes 为空 → 插件对每个请求直接放行，等于没装退避；按性价比候选池下发有序 routes（见 skills/model-backoff-cost/references/candidate-pool.md）')
  } else {
    add('OK', 'routes 非空', `routes=${routes.map(r => `${r.provider}/${r.model}`).join(' -> ')}`, '')
  }

  // 3. 覆盖行字段完整。
  if (idCount === 1) {
    const missing = []
    if (!hasEnabled) missing.push('enabled')
    if (routes.length === 0) missing.push('routes')
    if (cooldownMs === null) missing.push('defaultCooldownMs')
    if (!hasSubagents) missing.push('includeSubagents')
    if (missing.length > 0) {
      add('BLOCKED', '覆盖行字段完整', `缺 ${missing.join(' / ')}`,
        'applyPatches 对 config 是整体替换、不深合并 → 四个字段必须写全')
    } else {
      add('OK', '覆盖行字段完整', `enabled=true routes=${routes.length} defaultCooldownMs=${cooldownMs} includeSubagents 已写`, '')
    }
  }

  // 4. route id 合法性 + 排除清单。
  const illegal = []
  const echoHit = []
  const advisorHit = []
  const toolish = []
  for (const route of routes) {
    const id = route.model
    if (id === 'echo') { echoHit.push(id); continue }
    if (allowedProviders.size && !allowedProviders.has(route.provider)) {
      illegal.push(`${route.provider}/${id}（provider 不在白名单）`)
      continue
    }
    if (advisorIds.has(id)) { advisorHit.push(id); continue }
    if (allowedIds.has(id)) continue
    if (id === 'auto' || id.startsWith('codewise-') || /image|audio/i.test(id)) {
      toolish.push(id)
      continue
    }
    illegal.push(`${route.provider}/${id}（不在白名单）`)
  }
  if (illegal.length > 0) {
    add('BLOCKED', 'route id 合法', `非法 id: ${illegal.join('; ')}`,
      '执行器不校验 id，写错会被照单全收然后静默路由到空处 → 退避等于没装')
  } else if (routes.length > 0) {
    add('OK', 'route id 合法', `${routes.length} 条 route 全部在白名单内`, '')
  }
  if (echoHit.length > 0) {
    add('BLOCKED', 'echo 未误入', `routes 里出现: ${echoHit.join(', ')}`,
      'echo 是用户明令禁用的模型，即使 x0.00 内部免费也不进任何池')
  } else {
    add('OK', 'echo 未误入', 'routes 里没有 echo', '')
  }
  if (advisorHit.length > 0) {
    add('BLOCKED', '顾问模型未入池', `routes 里出现: ${advisorHit.join(', ')}`,
      'astra 是顾问专用，禁止自动切换')
  } else {
    add('OK', '顾问模型未入池', 'routes 里没有顾问池模型', '')
  }
  if (toolish.length > 0) {
    add('BLOCKED', '工具/图像模型未入池', `routes 里出现: ${toolish.join(', ')}`,
      'auto / codewise-* / 图像音频模型不是固定候选')
  } else {
    add('OK', '工具/图像模型未入池', 'routes 里没有 auto / codewise-* / 图像音频模型', '')
  }

  // 5. 依赖钉到具体 sha。
  const dep = readDependency(profileDir)
  const pin = checkPin(dep.specifier)
  if (!pin.pinned) {
    add('BLOCKED', '依赖钉到具体 sha', `${dep.source} → ${pin.reason}`,
      '钉到 40 位 sha，否则下次 pnpm install 会把修复覆盖回旧版')
  } else {
    add('OK', '依赖钉到具体 sha', `${dep.source} → ${pin.reason}`, '')
  }

  // 6. 时区修复文件。
  const tz = checkTimezoneFix(profileDir)
  if (!tz.present) {
    add('BLOCKED', '时区修复文件', tz.reason,
      '插件要含 lib/reset-time.js 且带 ZONE_AFTER_STAMP；否则 429 冷却按本机时区算，偏差可达 16h')
  } else {
    add('OK', '时区修复文件', tz.reason, '')
  }

  // 7. 冷却字段可解析。
  const state = checkCooldownState(statePath)
  if (!state.ok) {
    add('BLOCKED', '冷却字段可解析', state.reason,
      '冷却记账不可解析 → 运行时选不出下一个；先确认插件版本与状态文件版本')
  } else {
    add('OK', '冷却字段可解析', `${state.reason}（${statePath}）`, '')
  }

  const blocked = results.filter(r => r.status === 'BLOCKED').length
  const verdict = blocked === 0 ? 'READY' : 'BLOCKED'
  return { results, verdict }
}

/**
 * 打印报告。
 *
 * @param {{results: Array<object>, verdict: string}} report - 体检报告。
 * @param {boolean} asJson - 是否追加 JSON。
 * @param {string} profileDir - profile 目录。
 */
export function render(report, asJson, profileDir) {
  const label = status => (status === 'OK' ? 'OK      可用' : 'BLOCKED  坏了')
  const lines = []
  lines.push('=== 模型退避 · 只读体检 ===')
  lines.push(`profile: ${profileDir}`)
  lines.push('')
  for (const r of report.results) {
    let line = `[${label(r.status)}] ${r.item}`
    if (r.evidence) line += ` | 证据: ${r.evidence}`
    if (r.fix) line += ` | 修法: ${r.fix}`
    lines.push(line)
  }
  lines.push('')
  lines.push(`结论: ${report.verdict}`)
  lines.push('注意: 本脚本只读。上面所有「修法」都需要授权后手工执行，脚本不会自动改机器。')
  if (asJson) {
    lines.push('')
    lines.push('##JSON##')
    lines.push(JSON.stringify({ profile: profileDir, verdict: report.verdict, results: report.results }, null, 2))
  }
  return lines.join('\n')
}

/** 脚本入口。 */
function main() {
  const args = parseArgs(process.argv.slice(2))
  if (args.usageError) {
    process.stderr.write(`用法错误: ${args.usageError}\n`)
    process.stderr.write('用法: node audit-backoff-config.mjs --profile <dir> [--json] [--state <file>] [--allowlist <file>]\n')
    process.exit(EXIT.usage)
  }
  const report = audit({ profile: args.profile, state: args.state, allowlist: args.allowlist })
  process.stdout.write(render(report, args.json, args.profile) + '\n')
  process.exit(report.verdict === 'BLOCKED' ? EXIT.blocked : EXIT.ok)
}

if (process.argv[1] && (process.argv[1].endsWith('audit-backoff-config.mjs'))) {
  main()
}
