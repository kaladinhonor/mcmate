// Görev 42: Codex 11 findings E01-E07 (E08 is in ses/test/g37-discordsuz-say.test.mjs). Each test first reproduced
// Codex's steps on the old code (red), then the fix (green). A fake Colab CLI; no real machine is opened.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RESULT_PREFIX } from '../mcmate/colab-remote-agent.mjs'
import { JOIN_MARK, makeColabRunner, cmdColabRemote, newestValid } from '../mcmate/colab-remote.mjs'
import { resolveWindowsCommand } from '../mcmate/win-command.mjs'
import { writeSnapshot } from '../mcmate/colab-state-save.mjs'
import { loadState } from '../mcmate/colab-state-storage.mjs'
import { buildConfig } from '../mcmate/setup.mjs'

const roots = []
const tmp = (tag = 'x') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `g42-${tag}-`)); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const put = (root, rel, content) => { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f }
const tt = (k, v) => `${k} ${JSON.stringify(v ?? {})}`
const SESSION = 'g42-ours'
const KEY = 'synthetic-provider-value-4201'
const ok = (o) => ({ code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify(o)}\n`, stderr: '' })
const agentArgsOf = (code) => { const m = /json\.loads\(("(?:[^"\\]|\\.)*")\)/.exec(code ?? ''); try { return m ? JSON.parse(JSON.parse(m[1])) : null } catch { return null } }

/**
 * A fake Colab CLI + VM. hooks: { new(args), bootstrap(), stop(), sessions(), login(n), init(args), startBot() } may
 * return a CLI result (or a promise of one) to replace the default answer.
 */
function fakeVm(hooks = {}) {
  const disk = new Map()
  const calls = []
  let open = false
  let logins = 0
  const runner = async (args) => {
    const rec = { args: [...args] }
    calls.push(rec)
    switch (args[0]) {
      case 'sessions': return (await hooks.sessions?.(open)) ?? { code: 0, stdout: open ? `[${SESSION}] m-1 | Hardware: CPU\n` : '[colab] No active sessions found on server.\n', stderr: '' }
      case 'new': { const r = await hooks.new?.(args); if (r) return r; open = true; return { code: 0, stdout: 'created\n', stderr: '' } }
      case 'stop': { const r = await hooks.stop?.(args); if (r) return r; open = false; return { code: 0, stdout: '', stderr: '' } }
      case 'upload': {
        const [, , , local, remote] = args
        rec.remote = remote
        disk.set(remote, fs.readFileSync(local))
        return { code: 0, stdout: '', stderr: '' }
      }
      case 'exec': {
        const code = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')
        rec.code = code
        const m = code.split('\n').find((l) => l.startsWith(JOIN_MARK))
        if (m) { const s = JSON.parse(m.slice(JOIN_MARK.length)); disk.set(s.target, Buffer.concat(s.parts.map((p) => disk.get(p)))); return ok({ ok: true }) }
        if (code.includes('NODE_V')) return (await hooks.bootstrap?.()) ?? ok({ ok: true, timings: {} })
        const a = agentArgsOf(code)
        if (a && code.includes('colab-remote-agent')) {
          rec.agent = a
          if (a[0] === 'init') {
            const r = await hooks.init?.(a); if (r) return r
            if (a.includes('--expect-seq')) return ok({ ok: true, ackedSeq: Number(a[a.indexOf('--expect-seq') + 1]), ackedId: a[a.indexOf('--expect-id') + 1] })
            return ok({ ok: true, firstUse: true })
          }
          if (a[0] === 'start-bot') return (await hooks.startBot?.(a)) ?? ok({ ok: true, pid: 77, secretNames: [] })
          if (a[0] === 'login') return ok({ ok: true, ...((await hooks.login?.(logins++)) ?? { state: 'none' }) })
          return ok({ ok: true })
        }
        return { code: 0, stdout: 'ok\n', stderr: '' }
      }
      default: return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { disk, calls, runner, of: (c) => calls.filter((x) => x.args[0] === c), agentCalls: (op) => calls.filter((c) => c.agent?.[0] === op) }
}

/** A device install with state on it (Microsoft cache, notes, ledger) and a config. */
function device(vm, { auth = 'offline', providers = ['anthropic'], env = { ANTHROPIC_API_KEY: KEY } } = {}) {
  const root = tmp('device')
  for (const f of ['package.json', 'package-lock.json', 'packages/supervisor/package.json', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs']) put(root, f, '{}')
  put(root, 'config.json', JSON.stringify(buildConfig({ language: 'en', providers, server: { host: 'play.example.net', port: 25565, auth } }).config))
  put(root, 'data/ms-cache/abc_live-cache.json', JSON.stringify({ accessToken: 'synthetic-ms-4202' }))
  put(root, 'data/notes/plan.md', '# plan v1\n')
  put(root, 'data/spend-ledger.json', JSON.stringify({ version: 1, days: {}, months: {} }))
  const out = []
  const err = []
  let clockMs = Date.parse('2026-12-20T12:00:00.000Z')
  const ctx = {
    root, cwd: root, env, out: (l) => out.push(String(l)), err: (l) => err.push(String(l)), t: tt,
    spawn: () => ({ pid: 4242, unref() {} }), now: () => new Date(clockMs += 10_000), configFile: path.join(root, 'config.json'), platform: process.platform,
    colabRunner: vm.runner, sleep: async () => {}, tmpDir: tmp('devtmp'), codeRoot: root, installKind: 'source',
    ui: { progress: () => ({ update() {}, stop() {}, fail() {} }) }, ledgerChecks: { spend: () => null, voice: () => null },
  }
  const stateDir = path.join(root, 'data', 'colab-remote')
  return { ctx, out, err, root, stateDir, snaps: () => { try { return fs.readdirSync(path.join(stateDir, 'snapshots')).filter((n) => n.endsWith('.tar.gz')).sort() } catch { return [] } } }
}
const start = (d, flags = {}) => cmdColabRemote(d.ctx, { positionals: ['start'], flags: { '--session': SESSION, ...flags } })

/** Another writer (e.g. a local `colab run` save) puts a valid record with a changed note into the state folder. */
function otherWriterSnapshot(stateDir, seq, note) {
  fs.mkdirSync(path.join(stateDir, 'snapshots'), { recursive: true })
  const r = writeSnapshot({ stateDir, state: loadState(stateDir), entries: [{ path: 'data/notes/plan.md', data: Buffer.from(note), mode: 0o644, mtimeMs: Date.now() }], budgeted: [], seq, savedAt: new Date().toISOString(), sessionId: 'other-writer', reason: 'periodic', installRoot: '/x' })
  assert.ok(r.ok, JSON.stringify(r))
}

// ------------------------------------------------------------------------------------------------ E01

test('E01: a record written by someone else while the machine opens survives a failed first start', async () => {
  let d
  const vm = fakeVm({
    new: () => { otherWriterSnapshot(d.stateDir, 2, '# plan v2 from elsewhere\n'); return null },
    bootstrap: () => ({ code: 0, stdout: 'Connection was lost\n', stderr: '' }),
  })
  d = device(vm)
  const nv = () => newestValid(d.stateDir)
  assert.equal(await start(d), 1)
  assert.ok(nv(), 'a valid record is left')
  assert.equal(nv().cand.seq, 2, 'the other writer\'s record is still the newest valid one')
  assert.equal(nv().entries.find((e) => e.path === 'data/notes/plan.md').data.toString(), '# plan v2 from elsewhere\n')
})

test('E01: two first starts at once on one state folder: the second is refused, the first keeps its seed', async () => {
  let release
  const gate = new Promise((r) => { release = r })
  const vm = fakeVm({ new: async () => { await gate; return null } })
  const d = device(vm)
  const first = start(d)
  // let the first start reach `colab new`
  for (let i = 0; i < 50 && !vm.of('new').length; i++) await new Promise((r) => setImmediate(r))
  assert.equal(vm.of('new').length, 1)
  const d2 = { ...d, ctx: { ...d.ctx, out: () => {}, err: (l) => d.err.push(String(l)) } }
  // the old code let the second start through to `colab new` (it would wait on the gate): give up after a moment
  const second = await Promise.race([start(d2), new Promise((r) => setTimeout(() => r('blocked in colab new'), 1500))])
  release()
  assert.equal(await first, 0, d.err.join('\n'))
  assert.equal(second, 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.startLocked')), d.err.join('\n'))
  assert.equal(vm.of('new').length, 1, 'the second start opened no machine')
  assert.deepEqual(d.snaps(), ['snap-000001.tar.gz'])
  assert.equal(newestValid(d.stateDir)?.cand.seq, 1, 'the first start\'s seed is there and valid')
})

test('E01: the seed is prepared in a folder of this start only; nothing is in the state folder until the start succeeded', async () => {
  let seenDuringNew = null
  let d
  const vm = fakeVm({ new: () => { seenDuringNew = d.snaps(); return null } })
  d = device(vm)
  assert.equal(await start(d), 0, d.err.join('\n'))
  assert.deepEqual(seenDuringNew, [], 'no record in the state folder while the machine opens')
  assert.deepEqual(d.snaps(), ['snap-000001.tar.gz'])
  const remote = path.join(d.stateDir, 'remote')
  assert.deepEqual(fs.readdirSync(remote).filter((n) => /^seed-/.test(n)), [], 'the private folder is gone')
  assert.equal(fs.existsSync(path.join(remote, 'start.lock')), false, 'the start lock is released')
})

// ------------------------------------------------------------------------------------------------ E02

test('E02: `colab new` fails: no seed is left; the retry seeds from the current device state', async () => {
  let fail = true
  const vm = fakeVm({ new: () => (fail ? { code: 1, stdout: '', stderr: 'boom' } : null) })
  const d = device(vm)
  assert.equal(await start(d), 1)
  assert.deepEqual(d.snaps(), [], 'nothing left by the failed start')
  fs.writeFileSync(path.join(d.root, 'data/notes/plan.md'), '# plan v2 on the device\n')
  fail = false
  assert.equal(await start(d), 0, d.err.join('\n'))
  const nv = newestValid(d.stateDir)
  assert.equal(nv.entries.find((e) => e.path === 'data/notes/plan.md').data.toString(), '# plan v2 on the device\n')
  const up = vm.of('upload').find((c) => c.remote?.includes('/snapshots/'))
  assert.ok(up, 'the new seed was uploaded')
})

test('E02: a missing key (exit 2 before any machine) leaves no seed either', async () => {
  const vm = fakeVm()
  const d = device(vm, { env: {} })
  assert.equal(await start(d), 2)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.secretMissing')), d.err.join('\n'))
  assert.deepEqual(d.snaps(), [])
  assert.equal(vm.of('new').length, 0)
})

// ------------------------------------------------------------------------------------------------ E03

test('E03: a failed start whose `colab stop` fails is recorded as stop-unconfirmed and names the session', async () => {
  const vm = fakeVm({ bootstrap: () => ({ code: 0, stdout: 'Connection was lost\n', stderr: '' }), stop: () => ({ code: 1, stdout: '', stderr: 'stop failed' }) })
  const d = device(vm)
  assert.equal(await start(d), 1)
  const info = JSON.parse(fs.readFileSync(path.join(d.stateDir, 'remote', 'remote.json'), 'utf8'))
  assert.equal(info.status, 'stop-unconfirmed')
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.stopUnconfirmed') && l.includes(SESSION)), d.err.join('\n'))
})

test('E03: a failed start whose machine is really gone (session list) is recorded as stopped', async () => {
  const vm = fakeVm({ bootstrap: () => ({ code: 0, stdout: 'Connection was lost\n', stderr: '' }) })
  const d = device(vm)
  assert.equal(await start(d), 1)
  const info = JSON.parse(fs.readFileSync(path.join(d.stateDir, 'remote', 'remote.json'), 'utf8'))
  assert.equal(info.status, 'stopped')
  assert.ok(vm.of('sessions').length >= 2, 'the stop was checked in the session list')
})

// ------------------------------------------------------------------------------------------------ E04

test('E04: first start with an answers file for Ollama only: no Anthropic key is asked for or sent', async () => {
  const vm = fakeVm()
  const d = device(vm, { env: {} })
  put(d.root, 'answers.json', JSON.stringify({ language: 'en', providers: ['ollama'], server: { host: 'play.example.net', port: 25565, auth: 'offline' } }))
  assert.equal(await start(d, { '--answers': path.join(d.root, 'answers.json') }), 0, d.err.join('\n'))
  assert.ok(!vm.disk.has('/dev/shm/mcmate-secrets.env'), 'no secrets file')
  // with a value present it is still not sent
  const vm2 = fakeVm()
  const d2 = device(vm2)
  put(d2.root, 'answers.json', JSON.stringify({ language: 'en', providers: ['ollama'], server: { host: 'play.example.net', port: 25565, auth: 'offline' } }))
  assert.equal(await start(d2, { '--answers': path.join(d2.root, 'answers.json') }), 0, d2.err.join('\n'))
  const sec = vm2.disk.get('/dev/shm/mcmate-secrets.env')
  assert.ok(!sec || !sec.toString().includes(KEY), 'the unused key value is not on the VM')
})

// ------------------------------------------------------------------------------------------------ E05

test('E05: the agent reports the bot process stopped while a Microsoft sign-in is awaited: the start fails', async () => {
  const vm = fakeVm({ login: () => ({ state: 'none', bot: { pid: 77, running: false } }) })
  const d = device(vm, { auth: 'microsoft' })
  assert.equal(await start(d), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.botExited')), d.err.join('\n'))
  assert.ok(!d.out.some((l) => l.startsWith('colabRemote.started')), d.out.join('\n'))
  // Görev 45 (Codex 13 #2): the bot had started, so the machine is closed only with a verified last record; this fake VM
  // cannot give one, so the machine stays OPEN and the user is told the session name and the recovery step.
  assert.equal(vm.of('stop').length, 0, 'not closed without a verified last record')
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.failureKeptOpen') && l.includes(SESSION)), d.err.join('\n'))
})

// ------------------------------------------------------------------------------------------------ E06

test('E06: a Microsoft link in an ordinary bot.log line is not a sign-in prompt; the structured event of this start is', async () => {
  const { loginState, runAgent } = await import('../mcmate/colab-remote-agent.mjs')
  const work = tmp('work')
  fs.writeFileSync(path.join(work, 'bot.log'), '[diag] example: https://www.microsoft.com/link?otc=FAKE1234 (not a prompt)\n<Player> go to https://www.microsoft.com/link?otc=EVIL0001\n')
  fs.writeFileSync(path.join(work, 'agent.json'), JSON.stringify({ bot: { pid: 999999, startedAt: 'x', runId: 'run-a' } }))
  assert.equal(loginState(work, 'run-a').state, 'none', 'free log text is never read as a prompt')
  // the event file ms-login writes for this start
  const { writeLoginEvent } = await import('../mcmate/ms-login.mjs')
  const env = { MCMATE_LOGIN_EVENTS: path.join(work, 'login.json'), MCMATE_LOGIN_RUN: 'run-a' }
  writeLoginEvent(env, { state: 'pending', link: 'https://www.microsoft.com/link?otc=ABCD1234', code: 'ABCD1234', url: 'https://www.microsoft.com/link', expires: '12:30' })
  const p = loginState(work, 'run-a')
  assert.equal(p.state, 'pending')
  assert.equal(p.code, 'ABCD1234')
  assert.equal(loginState(work, 'run-b').state, 'none', 'an event of another start is not this start\'s')
  writeLoginEvent(env, { state: 'done' })
  assert.equal(loginState(work, 'run-a').state, 'done')
  const r = await runAgent(['login', '--work', work], { root: tmp('agentroot') })
  assert.equal(r.state, 'done', JSON.stringify(r))
})

test('E06: runMicrosoftLogin writes the structured events (pending with link and code, then done / failed)', async () => {
  const { runMicrosoftLogin } = await import('../mcmate/ms-login.mjs')
  const work = tmp('work2')
  const env = { MCMATE_LOGIN_EVENTS: path.join(work, 'login.json'), MCMATE_LOGIN_RUN: 'run-z' }
  const seen = []
  const auth = {
    Authflow: class {
      constructor(user, cache, opts, onCode) { this.onCode = onCode }
      async getMinecraftJavaToken() {
        this.onCode({ verification_uri: 'https://www.microsoft.com/link', user_code: 'ZZZZ9999', expires_in: 900 })
        seen.push(JSON.parse(fs.readFileSync(env.MCMATE_LOGIN_EVENTS, 'utf8')))
        return { token: 't', profile: { name: 'Mate' } }
      }
    },
    Titles: { MinecraftJava: 'java' },
  }
  const code = await runMicrosoftLogin({ t: tt, out: () => {}, err: () => {}, root: tmp('msroot'), config: null, env, auth, loginOptions: { maxAttempts: 1 } })
  assert.equal(code, 0)
  assert.equal(seen[0]?.state, 'pending', JSON.stringify(seen))
  assert.equal(seen[0].run, 'run-z')
  assert.equal(seen[0].code, 'ZZZZ9999')
  const last = JSON.parse(fs.readFileSync(env.MCMATE_LOGIN_EVENTS, 'utf8'))
  assert.equal(last.state, 'done')
})

// ------------------------------------------------------------------------------------------------ E07

test('E07: Windows lookup: relative and `.` PATH entries are skipped; only absolute folders are searched', () => {
  const have = new Set(['colab.exe', path.win32.join('.', 'colab.exe'), path.win32.join('bin', 'colab.exe'), path.win32.join('C:\\other', 'colab.exe')])
  const exists = (f) => have.has(f)
  const r = resolveWindowsCommand('colab', { PATH: '.;bin;C:\\other' }, { exists })
  assert.equal(r?.file, path.win32.join('C:\\other', 'colab.exe'))
  assert.equal(resolveWindowsCommand('colab', { PATH: '.;bin;\\rootless' }, { exists: () => true }), null, 'nothing absolute: nothing found')
})

test('E07: Windows, nothing found: the bare name is not handed to Node (cli-missing, no spawn)', async () => {
  let spawned = 0
  const ctx = { env: { PATH: '' }, platform: 'win32', spawn: () => { spawned++; throw Object.assign(new Error('x'), { code: 'ENOENT' }) } }
  const r = await makeColabRunner(ctx)(['sessions'])
  assert.equal(spawned, 0, 'no spawn of a bare name')
  assert.equal(r.error, 'ENOENT')
})

test('E07: an explicit full path in MCMATE_COLAB_CLI is used as given', async () => {
  const dir = tmp('cli')
  const exe = put(dir, 'colab.exe', 'x')
  const seen = []
  const ctx = { env: { MCMATE_COLAB_CLI: exe, PATH: '' }, platform: 'win32', spawn: (cmd) => { seen.push(cmd); return fakeChild() } }
  await makeColabRunner(ctx)(['sessions'])
  assert.equal(seen[0], exe)
})

function fakeChild() {
  const h = {}
  const child = { pid: 1, stdout: { on() {} }, stderr: { on() {} }, on(ev, fn) { h[ev] = fn; if (ev === 'close') setImmediate(() => fn(0)); return child }, kill() {} }
  return child
}

// ------------------------------------------------------------------------------------------------ other checks

test('other: the CLI error text shown to the user has known secret values masked', async () => {
  const vm = fakeVm({ bootstrap: () => ({ code: 0, stdout: 'Connection was lost\n', stderr: '' }), stop: () => ({ code: 1, stdout: '', stderr: `stop failed: token ${KEY} rejected` }) })
  const d = device(vm)
  d.ctx.colabRunner = async (args) => (args[0] === 'new' ? { code: 1, stdout: '', stderr: `quota; debug key=${KEY}` } : vm.runner(args))
  assert.equal(await start(d), 1)
  const all = d.err.join('\n') + d.out.join('\n')
  assert.ok(!all.includes(KEY), all)
  assert.ok(d.err.some((l) => l.includes('***')), all)
})

test('other: the private work folder on the VM is created 0700 before any upload; the seed size is shown', async () => {
  const vm = fakeVm()
  const d = device(vm)
  assert.equal(await start(d), 0, d.err.join('\n'))
  const mk = vm.of('exec').find((c) => c.code?.includes('makedirs'))
  assert.ok(mk && /0o700/.test(mk.code), mk?.code)
  const firstUpload = vm.calls.findIndex((c) => c.args[0] === 'upload')
  assert.ok(vm.calls.indexOf(mk) < firstUpload)
  const seeded = d.out.find((l) => l.startsWith('colabRemote.seeded'))
  assert.ok(seeded && /"bytes":\d+/.test(seeded), seeded)
})

test('E01: a successful first start while someone else wrote a record: that record stays the newest, the seed is not kept', async () => {
  let d
  const vm = fakeVm({ new: () => { otherWriterSnapshot(d.stateDir, 1, '# written elsewhere\n'); return null } })
  d = device(vm)
  assert.equal(await start(d), 0, d.err.join('\n'))
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.seedNotKept')), d.err.join('\n'))
  const nv = newestValid(d.stateDir)
  assert.equal(nv.entries.find((e) => e.path === 'data/notes/plan.md').data.toString(), '# written elsewhere\n')
  assert.deepEqual(d.snaps(), ['snap-000001.tar.gz'])
})
