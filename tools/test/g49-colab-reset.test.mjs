// Görev 49: `mcmate colab remote start --reset-connection` / `mcmate colab run --reset-connection`.
// A permanent connection stop (e.g. stopped_verification) is saved in <AGENT_DB>.baglanti.json, which the Colab snapshot
// carries; every later start restored it and the bot refused to connect. The flag clears it after the restore, before the bot starts.
// Fixture from tools/test/g47-codex15.test.mjs. No real Colab, no network. Server names: play.example.net only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { main } from '../cli.mjs'
import { ossStart } from '../cli-commands.mjs'
import { mcpLayout } from '../mcmate/mcp-launch.mjs'
import { buildDelta, mergeDelta, EMPTY_ACK } from '../mcmate/colab-delta.mjs'
import { RESULT_PREFIX, runAgent } from '../mcmate/colab-remote-agent.mjs'
import { cmdColabRemote, JOIN_MARK } from '../mcmate/colab-remote.mjs'
import { buildConfig } from '../mcmate/setup.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = (tag = 'x') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `g49-${tag}-`)); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const put = (root, rel, content) => { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f }
const tt = (k, v) => `${k} ${JSON.stringify(v ?? {})}`
const SESSION = 'g49-ours'
const KEY = 'synthetic-provider-value-4901'
const OK_CHECKS = Object.freeze({ spend: () => null, voice: () => null })
const ok = (o) => ({ code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify(o)}\n`, stderr: '' })
const agentArgsOf = (code) => { const m = /json\.loads\(("(?:[^"\\]|\\.)*")\)/.exec(code ?? ''); try { return m ? JSON.parse(JSON.parse(m[1])) : null } catch { return null } }
const NO_ACTIVE = '[colab] No active sessions found on server.\n'
const line = (name) => `[${name}] m-s-1abc | Hardware: CPU | Shape: Standard | Variant: DEFAULT\n`
const health = (mcp, sorunlar = []) => ok({ ok: true, bot: { running: true }, health: { body: { mcp, sorunlar } } })

function fakeVm(hooks = {}) {
  const calls = []
  let open = false
  const runner = async (args) => {
    const rec = { args: [...args] }
    calls.push(rec)
    switch (args[0]) {
      case 'sessions': return { code: 0, stdout: open ? line(SESSION) : NO_ACTIVE, stderr: '' }
      case 'new': open = true; return { code: 0, stdout: 'created\n', stderr: '' }
      case 'stop': open = false; return { code: 0, stdout: '', stderr: '' }
      case 'upload': return { code: 0, stdout: '', stderr: '' }
      case 'download': return { code: 1, stdout: '', stderr: 'nothing' }
      case 'exec': {
        const code = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')
        rec.code = code
        if (code.split('\n').some((l) => l.startsWith(JOIN_MARK))) return ok({ ok: true })
        if (code.includes('NODE_V')) return ok({ ok: true, timings: {} })
        const a = agentArgsOf(code)
        if (a && code.includes('colab-remote-agent')) {
          rec.agent = a
          if (a[0] === 'init') {
            if (a.includes('--expect-seq')) return ok({ ok: true, ackedSeq: Number(a[a.indexOf('--expect-seq') + 1]), ackedId: a[a.indexOf('--expect-id') + 1] })
            return ok({ ok: true, firstUse: true })
          }
          if (a[0] === 'start-bot') return ok({ ok: true, pid: 77, secretNames: [] })
          if (a[0] === 'login') return ok({ ok: true, state: 'none' })
          if (a[0] === 'status') { const r = hooks.status?.(a); if (r) return r }
          if (a[0] === 'stop-bot') return ok({ ok: true, wasRunning: true, stopped: true, gone: true, ms: 10 })
          if (a[0] === 'delta') return ok({ ok: true, skipped: true })
          return ok({ ok: true })
        }
        return { code: 0, stdout: 'wiped\n', stderr: '' }
      }
      default: return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { calls, runner, agentCalls: (n) => calls.filter((x) => x.agent?.[0] === n) }
}

async function device(vm, { env = { ANTHROPIC_API_KEY: KEY } } = {}) {
  const root = tmp('device')
  for (const f of ['package.json', 'package-lock.json', 'packages/supervisor/package.json', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs']) put(root, f, '{}')
  const config = buildConfig({ language: 'en', providers: ['anthropic'], server: { host: 'play.example.net', port: 25565, auth: 'offline' } }).config
  put(root, 'config.json', JSON.stringify(config))
  put(root, 'data/notes/plan.md', '# plan v1\n')
  put(root, 'data/spend-ledger.json', JSON.stringify({ version: 1, days: {}, months: {} }))
  const out = []
  const err = []
  const clock = { ms: Date.parse('2026-12-20T12:00:00.000Z') }
  const stateDir = path.join(root, 'data', 'colab-remote')
  const ctx = {
    root, cwd: root, env, out: (l) => out.push(String(l)), err: (l) => err.push(String(l)), t: tt,
    spawn: () => ({ pid: 4242, unref() {} }), now: () => new Date(clock.ms), configFile: path.join(root, 'config.json'), platform: process.platform,
    colabRunner: vm.runner, sleep: async (ms) => { clock.ms += ms }, tmpDir: tmp('devtmp'), codeRoot: root, installKind: 'source',
    ui: { progress: () => ({ update() {}, stop() {}, fail() {} }) }, ledgerChecks: OK_CHECKS,
  }
  // a valid local snapshot (seq 1), so the start uploads it
  const vmDir = tmp('vm')
  fs.mkdirSync(path.join(vmDir, 'packages', 'supervisor'), { recursive: true })
  put(vmDir, 'config.json', JSON.stringify(config))
  put(vmDir, 'data/notes/a.md', '# a\nhello\n')
  const dd = await buildDelta({ root: vmDir, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.equal(mergeDelta({ stateDir, buf: dd.buf }).ok, true)
  return { ctx, out, err, stateDir }
}
const start = (d, extra = {}) => cmdColabRemote(d.ctx, { positionals: ['start'], flags: { '--session': SESSION, ...extra } })
const startBotArgs = (vm) => vm.agentCalls('start-bot').map((c) => c.agent)

// ---------------------------------------------------------------- 1. device -> agent start-bot args

test('G49: colab remote start --reset-connection reaches the agent start-bot args', async () => {
  const vm = fakeVm({ status: () => health({ connected: true, connectionState: 'connected' }) })
  const d = await device(vm)
  assert.equal(await start(d, { '--reset-connection': true }), 0, d.err.join('\n'))
  const calls = startBotArgs(vm)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].includes('--reset-connection'), calls[0].join(' '))
})

test('G49: without the flag start-bot gets no --reset-connection', async () => {
  const vm = fakeVm({ status: () => health({ connected: true, connectionState: 'connected' }) })
  const d = await device(vm)
  assert.equal(await start(d), 0, d.err.join('\n'))
  assert.ok(!startBotArgs(vm)[0].includes('--reset-connection'))
})

// ---------------------------------------------------------------- 2. agent -> colab run

test('G49: the agent passes --reset-connection to `colab run` only when asked', async () => {
  const root = tmp('agentroot')
  const argvFile = path.join(root, 'argv.json')
  put(root, 'tools/cli.mjs', `import fs from 'node:fs'\nfs.writeFileSync(process.env.G49_ARGV, JSON.stringify(process.argv.slice(2)))\n`)
  const launch = async (extra, tag) => {
    const work = tmp(`work-${tag}`)
    fs.rmSync(argvFile, { force: true })
    const r = await runAgent(['start-bot', '--state-dir', path.join(work, 'state'), '--work', work, ...extra], { root, env: { ...process.env, G49_ARGV: argvFile } })
    assert.equal(r.ok, true, JSON.stringify(r))
    for (let i = 0; i < 200 && !fs.existsSync(argvFile); i++) await new Promise((res) => setTimeout(res, 25))
    assert.ok(fs.existsSync(argvFile), 'the fake cli.mjs ran')
    await new Promise((res) => setTimeout(res, 50))
    try { process.kill(r.pid) } catch { /* gone */ }
    return JSON.parse(fs.readFileSync(argvFile, 'utf8'))
  }
  const withFlag = await launch(['--reset-connection'], 'a')
  assert.deepEqual(withFlag.slice(0, 2), ['colab', 'run'])
  assert.ok(withFlag.includes('--reset-connection'), withFlag.join(' '))
  const without = await launch([], 'b')
  assert.ok(!without.includes('--reset-connection'), without.join(' '))
})

// ---------------------------------------------------------------- 3. colab run clears the restored connection stop

function installRoot() {
  const root = tmp('run')
  put(root, 'packages/supervisor/dist/index.js', '// fake supervisor\n')
  put(root, 'config.json', JSON.stringify({ version: 1, server: { auth: 'offline' } }))
  const { installRoot: base, profiles } = mcpLayout(root)
  put(base, path.relative(base, profiles).split(path.sep).join('/'), JSON.stringify({
    varsayilan: 'yerel',
    profiller: { yerel: { AGENT_DB: 'data/agent-local.sqlite' }, gercek: { AGENT_DB: 'data/agent-real.sqlite' } },
  }))
  return { root, local: path.join(base, 'data', 'agent-local.sqlite.baglanti.json'), real: path.join(base, 'data', 'agent-real.sqlite.baglanti.json') }
}

async function colabRun(args) {
  const { root, local, real } = installRoot()
  const stops = [local, real]
  const out = []
  const err = []
  const seen = []
  const colabState = {
    DEFAULT_KEEP: 3,
    probeStateDir() { return { ok: true } },
    async saveSnapshot() { return { ok: true, seq: 9, files: 1, bytes: 1, warnings: [] } },
    // the restore brings the saved connection stop back (what a Colab snapshot does)
    async restoreSnapshot() { for (const f of stops) put(path.dirname(f), path.basename(f), JSON.stringify({ state: 'stopped_verification' })); return { restored: true, seq: 3, warnings: [] } },
    stateStatus() { return {} },
  }
  const fakeSpawn = () => { const c = new EventEmitter(); setImmediate(() => c.emit('exit', 0)); return c }
  const colabStart = async (c, a) => { seen.push({ flags: a.flags, raw: a.raw }); return ossStart({ ...c, spawn: fakeSpawn }, { flags: { ...a.flags, '--force': true }, raw: a.raw }) }
  const code = await main(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), ...args], {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: 'linux',
    portCheck: async () => true, now: () => new Date('2026-12-18T10:00:00.000Z'), signals: new EventEmitter(),
    timers: { setTimeout: () => 1, clearTimeout: () => {} }, colabState, colabStart,
    env: { MCMATE_LANG: 'en', MCMATE_TIMEZONE: 'Europe/Istanbul' },
  })
  return { code, out: out.join('\n'), err: err.join('\n'), seen, local, real }
}

test('G49: colab run --reset-connection removes the restored baglanti file before the bot starts', async () => {
  const r = await colabRun(['--reset-connection'])
  assert.equal(r.code, 0, r.err)
  assert.equal(r.seen.length, 1)
  assert.equal(r.seen[0].flags['--reset-connection'], true)
  assert.ok(r.seen[0].raw.includes('--reset-connection'))
  assert.equal(fs.existsSync(r.local), false, 'the local profile stop is cleared')
  assert.equal(fs.existsSync(r.real), true, 'the other profile is not touched without --real')
})

test('G49: colab run --reset-connection --real clears the real profile file', async () => {
  const r = await colabRun(['--reset-connection', '--real'])
  assert.equal(r.code, 0, r.err)
  assert.equal(fs.existsSync(r.real), false)
  assert.equal(fs.existsSync(r.local), true)
})

test('G49: colab run without the flag leaves the restored connection stop', async () => {
  const r = await colabRun([])
  assert.equal(r.code, 0, r.err)
  assert.equal(r.seen[0].flags['--reset-connection'], undefined)
  assert.ok(!r.seen[0].raw.includes('--reset-connection'))
  assert.equal(fs.existsSync(r.local), true)
})

// ---------------------------------------------------------------- 4. the failure message

for (const state of ['stopped_verification', 'stopped_banned']) {
  test(`G49: a ${state} start failure names --reset-connection (message keys)`, async () => {
    const vm = fakeVm({ status: () => health({ connected: false, connectionState: state }) })
    const d = await device(vm)
    assert.equal(await start(d), 1, d.err.join('\n'))
    assert.ok(d.err.some((l) => l.startsWith('colabRemote.gameStopped ') && l.includes(state)), d.err.join('\n'))
    assert.ok(d.err.some((l) => l.startsWith('colabRemote.gameStoppedReset')), d.err.join('\n'))
  })
}

test('G49: the real locale strings (EN and TR) carry the exact command, keys match', () => {
  const dir = path.resolve(import.meta.dirname, '..', '..', 'locales')
  const en = JSON.parse(fs.readFileSync(path.join(dir, 'en.json'), 'utf8'))
  const tr = JSON.parse(fs.readFileSync(path.join(dir, 'tr.json'), 'utf8'))
  for (const k of ['colabRemote.gameStoppedReset', 'flag.colab.reset-connection']) {
    assert.ok(en[k] && tr[k], k)
  }
  assert.match(en['colabRemote.gameStoppedReset'], /mcmate colab remote start --reset-connection/)
  assert.match(tr['colabRemote.gameStoppedReset'], /mcmate colab remote start --reset-connection/)
})
