// Görev 46: Codex 14 findings A-D (start-bot reply lost, nameless "[?]" machine, unverifiable running record, stale keptOpen).
// Codex's extra test (INCELEME-14-ek.test.mjs), imports moved to tools/test/; the meaning of the four tests is unchanged.
// A fake Colab CLI + VM like g45-colab-codex13 (the clock is fake, nothing real is opened); the VM's delta / download are REAL
// (buildDelta / mergeDelta on temp folders).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildDelta, mergeDelta, EMPTY_ACK } from '../mcmate/colab-delta.mjs'
import { RESULT_PREFIX } from '../mcmate/colab-remote-agent.mjs'
// namespace import: a function that does not exist yet fails only its own test (red before the fix)
import * as CR from '../mcmate/colab-remote.mjs'
import { buildConfig } from '../mcmate/setup.mjs'

const { JOIN_MARK, cmdColabRemote, closeMachine, inspectSessions } = CR

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = (tag = 'x') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `g46-${tag}-`)); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const put = (root, rel, content) => { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f }
const tt = (k, v) => `${k} ${JSON.stringify(v ?? {})}`
const SESSION = 'g45-ours'
const KEY = 'synthetic-provider-value-4501'
const OK_CHECKS = Object.freeze({ spend: () => null, voice: () => null })
const ok = (o) => ({ code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify(o)}\n`, stderr: '' })
const agentArgsOf = (code) => { const m = /json\.loads\(("(?:[^"\\]|\\.)*")\)/.exec(code ?? ''); try { return m ? JSON.parse(JSON.parse(m[1])) : null } catch { return null } }
const NO_ACTIVE = '[colab] No active sessions found on server.\n'
// a session line exactly as google-colab-cli 0.8.1 prints it (commands/session.py _format_session_line)
const line = (name) => `[${name}] m-s-1abc | Hardware: CPU | Shape: Standard | Variant: DEFAULT\n`
const health = (mcp, sorunlar = []) => ok({ ok: true, bot: { running: true }, health: { body: { mcp, sorunlar } } })
const stoppedQueue = () => health({ connected: false, connectionState: 'stopped_queue_timeout' })

/**
 * hooks: new, bootstrap, stop, sessions(open), status(a), startBot, login(a) (plain fields), delta(a) (plain fields),
 * download(args). Everything that is not hooked answers like a healthy VM.
 */
function fakeVm(hooks = {}) {
  const calls = []
  let open = false
  const runner = async (args) => {
    const rec = { args: [...args] }
    calls.push(rec)
    switch (args[0]) {
      case 'sessions': return (await hooks.sessions?.(open)) ?? { code: 0, stdout: open ? line(SESSION) : NO_ACTIVE, stderr: '' }
      case 'new': { const r = await hooks.new?.(args); if (r) return r; open = true; return { code: 0, stdout: 'created\n', stderr: '' } }
      case 'stop': { const r = await hooks.stop?.(args); if (r) return r; open = false; return { code: 0, stdout: '', stderr: '' } }
      case 'upload': { rec.remote = args[4]; return { code: 0, stdout: '', stderr: '' } }
      case 'download': return (await hooks.download?.(args)) ?? { code: 1, stdout: '', stderr: 'nothing' }
      case 'exec': {
        const code = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')
        rec.code = code
        if (code.split('\n').some((l) => l.startsWith(JOIN_MARK))) return ok({ ok: true })
        if (code.includes('NODE_V')) return (await hooks.bootstrap?.()) ?? ok({ ok: true, timings: {} })
        const a = agentArgsOf(code)
        if (a && code.includes('colab-remote-agent')) {
          rec.agent = a
          if (a[0] === 'init') {
            if (a.includes('--expect-seq')) return ok({ ok: true, ackedSeq: Number(a[a.indexOf('--expect-seq') + 1]), ackedId: a[a.indexOf('--expect-id') + 1] })
            return ok({ ok: true, firstUse: true })
          }
          if (a[0] === 'start-bot') return (await hooks.startBot?.(a)) ?? ok({ ok: true, pid: 77, secretNames: [] })
          if (a[0] === 'login') { const r = await hooks.login?.(a); return ok({ ok: true, state: 'none', ...(r ?? {}) }) }
          if (a[0] === 'status') { const r = await hooks.status?.(a); if (r) return r }
          if (a[0] === 'stop-bot') return ok({ ok: true, wasRunning: true, stopped: true, gone: true, ms: 10 })
          if (a[0] === 'delta') { const r = await hooks.delta?.(a); return ok(r ?? { ok: true, skipped: true }) }
          return ok({ ok: true })
        }
        return { code: 0, stdout: 'wiped\n', stderr: '' }
      }
      default: return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { calls, runner, of: (c) => calls.filter((x) => x.args[0] === c), agentCalls: (n) => calls.filter((x) => x.agent?.[0] === n) }
}

/** A VM-like folder (what buildDelta reads) with a config and two notes. */
function vmRoot(config) {
  const root = tmp('vm')
  fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
  put(root, 'packages/bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/data/agent-local.sqlite' } } }))
  put(root, 'config.json', JSON.stringify(config))
  put(root, 'data/notes/a.md', '# a\nhello\n')
  put(root, 'data/notes/b.md', '# b\nhello\n')
  return root
}

/**
 * The device. `local`: a valid local snapshot (seq 1) already exists (made by a real delta of `vm.root`), so the start uploads
 * it; without it the first start seeds from the device's files.
 */
async function device(vm, { auth = 'offline', local = true, env = { ANTHROPIC_API_KEY: KEY } } = {}) {
  const root = tmp('device')
  for (const f of ['package.json', 'package-lock.json', 'packages/supervisor/package.json', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs']) put(root, f, '{}')
  const config = buildConfig({ language: 'en', providers: ['anthropic'], server: { host: 'play.example.net', port: 25565, auth } }).config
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
    ui: { progress: () => ({ update() {}, stop() {}, fail() {} }) }, ledgerChecks: OK_CHECKS
  }
  const d = { ctx, out, err, root, clock, stateDir, vmRoot: null, listIdNow: null }
  if (local) {
    d.vmRoot = vmRoot(config)
    const dd = await buildDelta({ root: d.vmRoot, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
    assert.equal(mergeDelta({ stateDir, buf: dd.buf }).ok, true)
    d.listIdNow = dd.meta.id
  }
  return d
}
const start = (d, extra = {}) => cmdColabRemote(d.ctx, { positionals: ['start'], flags: { '--session': SESSION, ...extra } })
const stop = (d) => cmdColabRemote(d.ctx, { positionals: ['stop'], flags: {} })
const remoteFile = (d) => path.join(d.stateDir, 'remote', 'remote.json')
const remoteJson = (d) => JSON.parse(fs.readFileSync(remoteFile(d), 'utf8'))

/** The VM's delta hook for a device whose local snapshot already matches the VM: "no change", verified by the list id. */
const noChange = (d) => () => ({ ok: true, skipped: true, id: d.listIdNow })

// ------------------------------------------------------------------------------------------------ Codex 14 A-D

test('A - start-bot yanıtları kaybolursa VM doğrulanmamış değişikliklerle kapatılmamalı', async () => {
  let d
  const vm = fakeVm({
    startBot: () => {
      put(d.vmRoot, 'data/notes/a.md', 'VM-only change')
      return { code: 1, stdout: '', stderr: 'Connection was lost' }
    },
    delta: () => ({ ok: false, code: 'transport' })
  })
  d = await device(vm)
  assert.equal(await start(d), 1)
  assert.equal(vm.of('stop').length, 0)
  assert.equal(remoteJson(d).status, 'stop-unconfirmed')
})
test('B - durdurma başarısızken aynı uç adsız görünüyorsa kapanış teyit edilemez', async () => {
  const r = await closeMachine({ sleep: async () => {} }, {
    session: SESSION, endpoint: 'm-s-1abc',
    cli: async () => ({ code: 1, stdout: '', stderr: 'Session not found' }),
    sessions: async () => ({ ok: true, ...inspectSessions(line('?')) })
  })
  assert.equal(r.gone, false)
})
test('C - running kaydı varken okunamayan liste yeni makine açtırmamalı', async () => {
  const vm = fakeVm({
    sessions: () => ({ code: 0, stdout: '[WARNING] Service unavailable', stderr: '' }),
    status: () => health({ connected: true, connectionState: 'connected' })
  })
  const d = await device(vm)
  put(d.stateDir, 'remote/remote.json', JSON.stringify({ session: 'other-old', status: 'running' }))
  await start(d)
  assert.equal(vm.of('new').length, 0)
  assert.equal(remoteJson(d).session, 'other-old')
})
test('D - başarılı kurtarmadan sonra açık kaldı bayrağı temizlenmeli', async () => {
  let d, broken = true
  const vm = fakeVm({ status: stoppedQueue, delta: () => broken ? { ok: false, code: 'transport' } : noChange(d)() })
  d = await device(vm)
  assert.equal(await start(d), 1)
  broken = false
  assert.equal(await stop(d), 0)
  const r = remoteJson(d)
  assert.equal(r.status, 'stopped')
  assert.ok(!r.keptOpen && !r.unconfirmedSession)
})

// ------------------------------------------------------------------------------------------------ own tests (Görev 46)

const healthy = () => health({ connected: true, connectionState: 'connected' })
const neverRan = () => ok({ ok: true, bot: { pid: null, running: false, startedAt: null }, health: { ok: false, ms: null, error: 'refused' } })

test('A2 - start-bot yanıtı kayıp ama ajan botun hiç başlamadığını söylüyorsa makine doğrudan kapanır', async () => {
  const vm = fakeVm({ startBot: () => ({ code: 1, stdout: '', stderr: 'Connection was lost' }), status: neverRan })
  const d = await device(vm)
  assert.equal(await start(d), 1)
  assert.equal(vm.of('stop').length, 1)
  assert.equal(vm.agentCalls('stop-bot').length, 0)
  assert.equal(remoteJson(d).status, 'stopped')
})

test('A3 - start-bot yanıtı kayıp ve bot pid kaydı varsa son kayıt alınmadan makine kapanmaz', async () => {
  let d
  const vm = fakeVm({
    startBot: () => ({ code: 1, stdout: '', stderr: 'Connection was lost' }),
    status: () => ok({ ok: true, bot: { pid: 77, running: true, startedAt: 'x' }, health: { ok: false, ms: null } }),
    delta: () => ({ ok: false, code: 'transport' })
  })
  d = await device(vm)
  assert.equal(await start(d), 1)
  assert.equal(vm.agentCalls('stop-bot').length, 1)
  assert.equal(vm.of('stop').length, 0)
  const r = remoteJson(d)
  assert.equal(r.status, 'stop-unconfirmed')
  assert.equal(r.unconfirmedSession, SESSION)
})

test('B2 - açılan makinenin uç kimliği remote.json a yazılır', async () => {
  const vm = fakeVm({ status: healthy })
  const d = await device(vm)
  assert.equal(await start(d), 0)
  assert.equal(remoteJson(d).endpoint, 'm-s-1abc')
})

test('B3 - uç kimliği bilinmiyorsa ve listede adsız atama varsa bot öncesi hatada kapanış kesin sayılmaz', async () => {
  const vm = fakeVm({ sessions: () => ({ code: 0, stdout: line('?'), stderr: '' }), bootstrap: () => ok({ ok: false, error: 'build failed' }) })
  const d = await device(vm)
  assert.equal(await start(d), 1)
  const r = remoteJson(d)
  assert.equal(r.endpoint, null)
  assert.equal(r.status, 'stop-unconfirmed')
  assert.equal(r.unconfirmedSession, SESSION)
})

test('B4 - uç kimliği biliniyorsa başka uçtaki adsız atama bizim makinemizi saklamaz', async () => {
  const other = '[?] m-s-9zzz | Hardware: CPU | Shape: Standard | Variant: DEFAULT\n'
  const r = await closeMachine({ sleep: async () => {} }, {
    session: SESSION, endpoint: 'm-s-1abc',
    cli: async () => ({ code: 0, stdout: '', stderr: '' }),
    sessions: async () => ({ ok: true, ...inspectSessions(other) })
  })
  assert.equal(r.gone, true)
  const r2 = await closeMachine({ sleep: async () => {} }, {
    session: SESSION, endpoint: null,
    cli: async () => ({ code: 0, stdout: '', stderr: '' }),
    sessions: async () => ({ ok: true, ...inspectSessions(other) })
  })
  assert.equal(r2.gone, false)
  assert.equal(r2.sessionsState, 'unnamed')
})

test('C2 - --force ile running kaydı ayrı dosyaya arşivlenir ve yeni makine açılır', async () => {
  let vm
  vm = fakeVm({
    sessions: (open) => (open ? null : { code: 0, stdout: '[WARNING] Service unavailable', stderr: '' }),
    status: healthy
  })
  const d = await device(vm)
  put(d.stateDir, 'remote/remote.json', JSON.stringify({ session: 'other-old', status: 'running' }))
  assert.equal(await start(d, { '--force': true }), 0)
  assert.equal(vm.of('new').length, 1)
  assert.equal(remoteJson(d).session, SESSION)
  assert.equal(JSON.parse(fs.readFileSync(path.join(d.stateDir, 'remote', 'unresolved-other-old.json'), 'utf8')).session, 'other-old')
})

test('D2 - başarılı kapanışta önceki deneme previousUnconfirmed olarak saklanır', async () => {
  let d, broken = true
  const vm = fakeVm({ status: stoppedQueue, delta: () => broken ? { ok: false, code: 'transport' } : noChange(d)() })
  d = await device(vm)
  assert.equal(await start(d), 1)
  broken = false
  assert.equal(await stop(d), 0)
  const r = remoteJson(d)
  assert.equal(r.previousUnconfirmed.session, SESSION)
  assert.ok(Date.parse(r.previousUnconfirmed.at) > 0)
})
