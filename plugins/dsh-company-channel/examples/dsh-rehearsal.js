// Run only in a new, private coordination directory. The caller owns pair/,
// dsh-id and ready. No browser, real provider, user profile or live workspace.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { accessSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const deadline = Date.now() + 55000
let home, child, aborted = false, phase = 'setup'
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { aborted = true })
const write = (path, value) => writeFileSync(path, value, { mode: 0o600, flag: 'wx' })

async function run() {
  const cli = process.env.DSH_BIN, dir = process.argv[2]
  assert(isAbsolute(cli) && isAbsolute(dir) && process.argv.length === 3)
  accessSync(cli, constants.X_OK)
  const pair = join(dir, 'pair')
  for (const path of [dir, pair]) {
    const stat = lstatSync(path)
    assert(stat.isDirectory() && stat.uid === process.getuid() && (stat.mode & 0o077) === 0)
  }
  for (const key of ['dsh-id', 'dsh-id.tmp', 'ready']) assert(!existsSync(join(dir, key)))
  home = mkdtempSync(join(tmpdir(), 'company-web-'))
  const base = join(home, '.dsh'), cwd = join(home, 'demo'), bin = join(home, 'bin')
  const profile = join(base, 'profiles/web'), modules = join(profile, 'node_modules')
  const name = 'company-channel-fixture', fixture = join(modules, name)
  const core = realpathSync(fileURLToPath(new URL('..', import.meta.url)))
  const pkg = '@elfgzp/dsh-company-channel'
  for (const path of [cwd, bin, join(home, 'tmp'), fixture, join(modules, '@elfgzp')]) {
    mkdirSync(path, { recursive: true, mode: 0o700 })
  }
  symlinkSync(process.execPath, join(bin, 'node'))
  symlinkSync(core, join(modules, pkg), 'dir')
  symlinkSync(join(core, 'examples/dsh-fixture.js'), join(fixture, 'index.js'))
  write(join(fixture, 'package.json'), JSON.stringify({
    name, version: '0.0.1', private: true, type: 'module', main: './index.js',
    exports: { '.': './index.js', './package.json': './package.json' },
    dsh: { bundle: { patch: './cordis.patch.yml' } }
  }))
  write(join(fixture, 'cordis.patch.yml'), [
    '- id: agent-default-model', '  config:', '    provider: channel-echo', '    model: echo',
    '- insert:', '    - id: ' + name, '      name: ' + name, ''
  ].join('\n'))
  write(join(profile, 'cordis.yml'), '[]\n')
  write(join(profile, 'package.json'), JSON.stringify({
    name: 'dsh-profile-web', private: true,
    dependencies: { [pkg]: 'file:' + core, [name]: 'file:' + fixture },
    dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app', pkg, name] } }
  }))
  const env = {
    HOME: home, USERPROFILE: home, DSH_HOME: base, DEMO_WORKSPACE: cwd, COMPANY_ECHO_ONLY: '1',
    CHANNEL_DEMO: dir, DSH_COMPANY_CHANNEL_DIR: pair, LANG: 'en_US.UTF-8', CI: 'true',
    TMPDIR: join(home, 'tmp'), PATH: bin + ':/usr/bin:/bin', npm_config_offline: 'true',
    XDG_CONFIG_HOME: home + '/config', XDG_CACHE_HOME: home + '/cache',
    XDG_DATA_HOME: home + '/data', XDG_STATE_HOME: home + '/state'
  }
  phase = 'web'
  const host = '127.0.0.1'
  const listener = createServer().listen(0, host)
  await once(listener, 'listening')
  const port = listener.address().port
  await new Promise(resolve => listener.close(resolve))
  child = spawn(cli, ['--profile', 'web', '--no-open', '--host', host, '--port', String(port)],
    { cwd, env, detached: true, stdio: 'ignore' })
  child.once('error', () => { aborted = true })
  const file = join(base, 'rehearsal.json')
  while (!aborted && child.exitCode === null && !child.signalCode && Date.now() < deadline) {
    if (existsSync(file)) {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      if (['workspace', 'session', 'ready', 'receive', 'reply', 'complete'].includes(data.phase)) phase = data.phase
      assert(data.stage === 'done' && data.turns === 1 && data.calls === 2 && data.results === 2 && data.notices === 1)
      return { stage: 'done', sessions: 1, turns: 1, calls: 2, results: 2, notices: 1 }
    }
    if (existsSync(join(dir, 'dsh-id'))) phase = existsSync(join(dir, 'ready')) ? 'exchange' : 'ready'
    await wait(70)
  }
  throw Error('stopped')
}

async function cleanup() {
  if (child?.pid && child.exitCode === null && !child.signalCode) {
    const exited = once(child, 'exit').catch(() => {})
    for (const signal of ['SIGTERM', 'SIGKILL']) {
      try { process.kill(-child.pid, signal) } catch { break }
      await Promise.race([exited, wait(1500, null, { ref: false })])
      if (child.exitCode !== null || child.signalCode) break
    }
  }
  if (home) rmSync(home, { recursive: true, force: true, maxRetries: 2 })
}

let summary
try { summary = await run() } catch { summary = { stage: 'failed', phase } }
try { await cleanup() } catch { summary = { stage: 'failed', phase: 'cleanup' } }
if (summary.stage !== 'done') process.exitCode = 1
process.stdout.write(JSON.stringify(summary) + '\n')
