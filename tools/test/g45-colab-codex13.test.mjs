// Görev 45: Codex 13 findings #1 (long Microsoft sign-in used up the queue watch), #2 (no last record when the bot's
// queue wait ended), #3 (session list: warnings read as sessions; an unreadable list at the start), #4 (CLI: "connected"
// needs the connection state too) and #6 (age of the queue line). A fake Colab CLI + VM like g44-colab-codex12 (the clock
// is fake, nothing real is opened); the VM's delta / download are REAL (buildDelta / mergeDelta on temp folders), so
// "the last record was taken and verified" is checked on the device's snapshot, not on a call name.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { unpackTar } from '../mcmate/tar-lite.mjs'
import { SNAPSHOT_DIR, snapshotName } from '../mcmate/colab-state.mjs'
import { buildDelta, mergeDelta, EMPTY_ACK } from '../mcmate/colab-delta.mjs'
import { RESULT_PREFIX, queueFields } from '../mcmate/colab-remote-agent.mjs'
// namespace import: a function that does not exist yet fails only its own test (red before the fix)
import * as CR from '../mcmate/colab-remote.mjs'
import { buildConfig } from '../mcmate/setup.mjs'

const { JOIN_MARK, cmdColabRemote, closeMachine, inspectSessions, parseSessions, newestValid, GAME_WATCH } = CR
const readSessions = (...a) => CR.readSessions(...a)

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = (tag = 'x') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `g45-${tag}-`)); roots.push(d); return d }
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
const queued = (extra = {}) => health({ connected: false, connectionState: 'queued', queue: { position: 400, total: 700, etaSec: 600, ageSec: 3, ...extra } })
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
const snapshotMap = (stateDir, seq) => new Map(unpackTar(zlib.gunzipSync(fs.readFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(seq))))).map((e) => [e.path, e.data.toString('utf8')]))
const first = (vm, pred) => vm.calls.findIndex(pred)

/** The VM's delta hook for a device whose local snapshot already matches the VM: "no change", verified by the list id. */
const noChange = (d) => () => ({ ok: true, skipped: true, id: d.listIdNow })

// ------------------------------------------------------------------------------------------------ #1

test('#1 acceptance (Codex 13): 1 min limit, Microsoft sign-in pending 215 s, then queued; the bot stops itself at 280 s -> the CLI sees it, exit 1, the safe close starts', async () => {
  let d
  let begin = null
  const vm = fakeVm({
    startBot: () => { begin = d.clock.ms; return ok({ ok: true, pid: 77, secretNames: [] }) },
    login: () => (d.clock.ms - begin < 215_000 ? { state: 'pending', link: 'https://www.microsoft.com/link?otc=AB12CD34', code: 'AB12CD34', url: 'https://www.microsoft.com/link' } : { state: 'done' }),
    status: () => (d.clock.ms - begin >= 280_000 ? stoppedQueue() : queued()),
    delta: (a) => noChange(d)(a)
  })
  d = await device(vm, { auth: 'microsoft', env: { ANTHROPIC_API_KEY: KEY, MCMATE_QUEUE_WAIT_MIN: '1' } })
  assert.equal(await start(d), 1, d.err.join('\n'))
  assert.ok(d.out.some((l) => l.startsWith('colabRemote.msLoginDone')), 'the sign-in took its time and finished')
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.gameStopped') && l.includes('stopped_queue_timeout')), d.err.join('\n'))
  assert.ok(!d.err.some((l) => l.startsWith('colabRemote.gameUnverified')), 'the CLI did not give up before the bot stopped')
  assert.equal(vm.agentCalls('stop-bot').length, 1, 'the safe close started: the bot is stopped')
  assert.ok(vm.of('stop').length >= 1, 'a verified last record: the machine is closed')
  assert.equal(remoteJson(d).status, 'stopped')
  assert.equal(remoteJson(d).failed, true)
})

test('#1: a queue that never ends is watched for the limit + grace counted from the FIRST queued sighting, not from before the sign-in', async () => {
  let d
  let begin = null
  let firstQueuedAt = null
  const vm = fakeVm({
    startBot: () => { begin = d.clock.ms; return ok({ ok: true, pid: 77, secretNames: [] }) },
    login: () => (d.clock.ms - begin < 215_000 ? { state: 'pending', link: 'https://www.microsoft.com/link?otc=AB12CD34', code: 'AB12CD34', url: 'https://www.microsoft.com/link' } : { state: 'done' }),
    status: () => { firstQueuedAt ??= d.clock.ms; return queued() }
  })
  d = await device(vm, { auth: 'microsoft', env: { ANTHROPIC_API_KEY: KEY, MCMATE_QUEUE_WAIT_MIN: '1' } })
  assert.equal(await start(d), 0, d.err.join('\n'))
  const un = d.err.find((l) => l.startsWith('colabRemote.gameUnverified'))
  assert.ok(un && un.includes('"state":"queued"'), d.err.join('\n'))
  const watchedSec = (d.clock.ms - firstQueuedAt) / 1000
  assert.ok(watchedSec >= 60 + GAME_WATCH.queueGraceMs / 1000 && watchedSec < 60 + GAME_WATCH.queueGraceMs / 1000 + 15, `queue watched ${watchedSec} s`)
  assert.equal(vm.of('stop').length, 0, 'the machine stays open (the bot keeps its place)')
  assert.equal(remoteJson(d).status, 'running')
})

// ------------------------------------------------------------------------------------------------ #2

test('#2 acceptance: a note changes on the VM during the queue, the bot ends with stopped_queue_timeout -> the start fails, the last record is taken and verified, then the machine closes', async () => {
  let d
  let begin = null
  let polls = 0
  let deltaBuilt = null
  const vm = fakeVm({
    startBot: () => { begin = d.clock.ms; return ok({ ok: true, pid: 77, secretNames: [] }) },
    status: () => {
      polls++
      if (polls === 3) put(d.vmRoot, 'data/notes/a.md', '# a\nwritten on the VM while the bot queued\n')
      return polls >= 6 ? stoppedQueue() : queued()
    },
    delta: async () => {
      const nv = newestValid(d.stateDir)
      const dd = await buildDelta({ root: d.vmRoot, env: {}, acked: { id: d.listIdNow, files: nv.meta.files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256 })) }, scope: 'all', ledgerChecks: OK_CHECKS })
      deltaBuilt = dd
      return { ok: true, skipped: false, id: dd.meta.id, file: '/content/mcmate-remote/outbox/d.tar.gz', bytes: dd.buf.length, changed: 1, files: dd.meta.files?.length ?? 4, full: false }
    },
    download: (args) => { fs.writeFileSync(args[4], deltaBuilt.buf); return { code: 0, stdout: '', stderr: '' } }
  })
  d = await device(vm)
  assert.equal(newestValid(d.stateDir).cand.seq, 1, 'an existing local record')
  assert.equal(await start(d), 1, d.err.join('\n'))
  assert.equal(newestValid(d.stateDir).cand.seq, 2, 'the last record was taken (the old one is kept as seq 1)')
  assert.ok(snapshotMap(d.stateDir, 2).get('data/notes/a.md').includes('written on the VM while the bot queued'), 'the note of the VM is on the device')
  assert.ok(snapshotMap(d.stateDir, 1).get('data/notes/a.md').includes('hello'), 'the earlier local record is kept')
  const iBot = first(vm, (c) => c.agent?.[0] === 'stop-bot')
  const iDelta = first(vm, (c) => c.agent?.[0] === 'delta')
  const iStop = first(vm, (c) => c.args[0] === 'stop')
  assert.ok(iBot >= 0 && iBot < iDelta && iDelta < iStop, `bot, then record, then close: ${iBot} ${iDelta} ${iStop}`)
  assert.equal(remoteJson(d).status, 'stopped')
  assert.ok(d.out.some((l) => l.startsWith('colabRemote.failureSaved')), d.out.join('\n'))
})

test('#2: the last record cannot be verified -> the machine stays OPEN with the session name and the recovery step; `remote stop` then finishes it', async () => {
  let d
  let broken = true
  const vm = fakeVm({
    status: () => stoppedQueue(),
    delta: (a) => (broken ? { ok: false, code: 'transport', error: 'Connection was lost' } : noChange(d)(a))
  })
  d = await device(vm)
  assert.equal(await start(d), 1)
  assert.equal(vm.of('stop').length, 0, 'not closed without a verified last record')
  assert.ok(!vm.calls.some((c) => c.code?.includes('wiped')), 'nothing was wiped')
  const kept = d.err.find((l) => l.startsWith('colabRemote.failureKeptOpen'))
  assert.ok(kept && kept.includes(SESSION) && kept.includes('Connection was lost'), d.err.join('\n'))
  const info = remoteJson(d)
  assert.equal(info.status, 'stop-unconfirmed')
  assert.equal(info.keptOpen, true)
  assert.equal(info.unconfirmedSession, SESSION)
  // the recovery step shown to the user works: the connection is back, `remote stop` takes the record and closes
  broken = false
  assert.equal(await stop(d), 0, d.err.join('\n'))
  assert.equal(vm.of('stop').length >= 1, true)
  assert.equal(remoteJson(d).status, 'stopped')
})

test('#2: a start that fails BEFORE the bot exists is unchanged: no bot stop, no record transfer, the machine is closed at once', async () => {
  for (const local of [true, false]) {
    const vm = fakeVm({ bootstrap: () => ({ code: 0, stdout: 'Connection was lost\n', stderr: '' }) })
    const d = await device(vm, { local })
    assert.equal(await start(d), 1)
    assert.equal(vm.agentCalls('stop-bot').length, 0, `local=${local}`)
    assert.equal(vm.agentCalls('delta').length, 0, `local=${local}`)
    assert.equal(vm.of('stop').length, 1, `local=${local}`)
    assert.ok(d.err.some((l) => l.startsWith('colabRemote.closingAfterFailure')), d.err.join('\n'))
    assert.equal(remoteJson(d).status, 'stopped')
  }
})

test('#2: first start (seed) that fails after the bot started and cannot save: the machine stays open, no seed is committed, the device files are untouched', async () => {
  const vm = fakeVm({ status: () => stoppedQueue(), delta: () => ({ ok: false, code: 'transport', error: 'lost' }) })
  const d = await device(vm, { local: false })
  assert.equal(await start(d), 1)
  assert.equal(newestValid(d.stateDir), null, 'the seed did not become a local record (E01: only a successful start commits it)')
  assert.deepEqual(fs.readdirSync(path.join(d.stateDir, 'remote')).filter((n) => n.startsWith('seed-')), [], 'no seed folder is left')
  assert.equal(fs.readFileSync(path.join(d.root, 'data/notes/plan.md'), 'utf8'), '# plan v1\n')
  assert.equal(remoteJson(d).session, SESSION)
  assert.equal(vm.of('stop').length, 0)
})

// ------------------------------------------------------------------------------------------------ #3

test('#3: the session line is the real one of the Colab CLI; warnings and other brackets are not sessions', () => {
  assert.deepEqual(inspectSessions(line('mcmate')), { state: 'list', list: [{ name: 'mcmate', endpoint: 'm-s-1abc' }] })
  assert.equal(inspectSessions('[a] m-1 | Hardware: CPU\r\n').state, 'list', 'older builds print the Hardware part only')
  assert.deepEqual(inspectSessions('[?] m-hm-9 | Hardware: GPU (T4) | Shape: High-RAM | Variant: GPU\n').list, [{ name: '?', endpoint: 'm-hm-9' }], 'an orphan assignment')
  assert.deepEqual(inspectSessions(NO_ACTIVE), { state: 'empty', list: [] })
  assert.equal(inspectSessions('[colab] Pruned 1 stale local session(s).\n' + line('a')).state, 'list')
  // not sessions
  for (const bad of ['[WARNING] Service unavailable\n', '[WARNING] Service unavailable | Quota exhausted\n', '[a] m-1\n', '[a] endpoint extra words\n', '[colab] Error: boom\n', '[ERROR] Service unavailable\n']) {
    assert.equal(inspectSessions(bad).state, 'unreadable', bad)
    assert.deepEqual(inspectSessions(bad).list, [], bad)
    assert.deepEqual(parseSessions(bad), [], bad)
  }
  assert.equal(inspectSessions(line('a') + '[WARNING] Service unavailable\n').state, 'unreadable', 'a warning next to a list: the session may be hidden')
  assert.equal(inspectSessions(NO_ACTIVE + line('a')).state, 'unreadable', 'a contradiction is not an answer')
  assert.deepEqual(parseSessions(line('a') + line('b')).map((x) => x.name), ['a', 'b'])
})

test('#3 (Codex table): stop fails, `colab sessions` prints "[WARNING] Service unavailable" with exit 0 -> NOT stopped: stop-unconfirmed, the session name is kept', async () => {
  const vm = fakeVm({
    bootstrap: () => ({ code: 0, stdout: 'Connection was lost\n', stderr: '' }),
    stop: () => ({ code: 1, stdout: '', stderr: 'stop failed' }),
    sessions: (open) => (open ? { code: 0, stdout: '[WARNING] Service unavailable\n', stderr: '' } : null)
  })
  const d = await device(vm, { local: false })
  assert.equal(await start(d), 1)
  const info = remoteJson(d)
  assert.equal(info.status, 'stop-unconfirmed')
  assert.equal(info.unconfirmedSession, SESSION)
  assert.equal(info.sessionsState, 'unreadable')
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.stopUnconfirmed') && l.includes(SESSION)), d.err.join('\n'))
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.sessionsUnreadable')), 'the user is told the list itself was unreadable')
})

test('#3: a valid list without our session confirms the close -> stopped', async () => {
  const vm = fakeVm({
    bootstrap: () => ({ code: 0, stdout: 'Connection was lost\n', stderr: '' }),
    sessions: () => ({ code: 0, stdout: line('someone-elses'), stderr: '' })
  })
  const d = await device(vm, { local: false })
  assert.equal(await start(d), 1)
  assert.equal(remoteJson(d).status, 'stopped')
  assert.ok(!d.err.some((l) => l.startsWith('colabRemote.stopUnconfirmed')), d.err.join('\n'))
})

test('#3: a contradictory or broken answer is asked again; readable the second time confirms, still broken never does', async () => {
  const mk = (answers) => { let n = 0; const calls = []; return { calls, session: SESSION, cli: async () => ({ code: 0, stdout: '', stderr: '' }), sessions: async () => { calls.push(n); const text = answers[Math.min(n++, answers.length - 1)]; return { ok: true, ...inspectSessions(text), r: {} } } } }
  const a = mk([NO_ACTIVE + line(SESSION), NO_ACTIVE])
  const c = await closeMachine({ sleep: async () => {} }, a)
  assert.equal(c.gone, true)
  assert.equal(a.calls.length, 2)
  const b = mk(['[WARNING] Service unavailable\n'])
  const c2 = await closeMachine({ sleep: async () => {} }, b)
  assert.equal(c2.gone, false)
  assert.equal(c2.sessionsState, 'unreadable')
  assert.equal(c2.unconfirmedSession, SESSION)
  assert.ok(b.calls.length >= 6, `asked again every look: ${b.calls.length}`)
  assert.equal((await readSessions({ sleep: async () => {} }, mk([''])) ).state, 'unreadable')
})

const OLD = { status: 'stop-unconfirmed', session: 'old-one', unconfirmedSession: 'old-one', sessionsState: 'unreadable', failed: true, startedAt: '2026-12-19T08:00:00.000Z' }
const oldRecord = (d) => { put(d.stateDir, 'remote/remote.json', JSON.stringify(OLD)); return fs.readFileSync(remoteFile(d), 'utf8') }

test('#3: unreadable session list at the start + an earlier stop-unconfirmed record -> NO new machine, the old record is not overwritten', async () => {
  const vm = fakeVm({ sessions: () => ({ code: 0, stdout: '[WARNING] Service unavailable\n', stderr: '' }) })
  const d = await device(vm)
  const before = oldRecord(d)
  assert.equal(await start(d), 1)
  assert.equal(vm.of('new').length, 0, 'no machine opened')
  assert.equal(vm.of('upload').length, 0)
  assert.equal(fs.readFileSync(remoteFile(d), 'utf8'), before, 'the old session info is untouched')
  const msg = d.err.find((l) => l.startsWith('colabRemote.prevUnresolved'))
  assert.ok(msg && msg.includes('old-one'), d.err.join('\n'))
})

test('#3: the earlier session is still listed (readable list) -> no new machine either; listed as gone -> the start goes on', async () => {
  const stillOpen = fakeVm({ sessions: () => ({ code: 0, stdout: line('old-one'), stderr: '' }) })
  const d1 = await device(stillOpen)
  const before = oldRecord(d1)
  assert.equal(await start(d1), 1)
  assert.equal(stillOpen.of('new').length, 0)
  assert.equal(fs.readFileSync(remoteFile(d1), 'utf8'), before)
  const gone = fakeVm()
  const d2 = await device(gone)
  oldRecord(d2)
  assert.equal(await start(d2), 0, d2.err.join('\n'))
  assert.equal(gone.of('new').length, 1)
})

test('#3: --force starts anyway and keeps the old record in a file of its own', async () => {
  const vm = fakeVm({ sessions: (open) => (open ? null : { code: 0, stdout: '[WARNING] Service unavailable\n', stderr: '' }) })
  const d = await device(vm)
  const before = oldRecord(d)
  assert.equal(await start(d, { '--force': true }), 0, d.err.join('\n'))
  assert.equal(vm.of('new').length, 1)
  const kept = path.join(d.stateDir, 'remote', 'unresolved-old-one.json')
  assert.deepEqual(JSON.parse(fs.readFileSync(kept, 'utf8')), JSON.parse(before), 'the old record is saved as it was')
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.prevUnresolvedForced') && l.includes('old-one')), d.err.join('\n'))
  assert.equal(remoteJson(d).session, SESSION)
})

test('#3: an unreadable list at the start WITHOUT an earlier unconfirmed record behaves as before (the start goes on)', async () => {
  const vm = fakeVm({ sessions: (open) => (open ? null : { code: 0, stdout: '', stderr: '' }) })
  const d = await device(vm)
  assert.equal(await start(d), 0, d.err.join('\n'))
  assert.equal(vm.of('new').length, 1)
})

// ------------------------------------------------------------------------------------------------ #4 (CLI half)

test('#4 (CLI): "in the game" needs connected=true AND connectionState "connected"', async () => {
  let polls = 0
  const seq = [
    health({ connected: true, connectionState: 'reconnecting' }),
    health({ connected: true, connectionState: 'connecting' }),
    health({ connected: false, connectionState: 'connected' }),
    health({ connected: true, connectionState: 'connected' })
  ]
  const vm = fakeVm({ status: () => seq[Math.min(polls++, seq.length - 1)] })
  const d = await device(vm)
  assert.equal(await start(d), 0, d.err.join('\n'))
  assert.equal(polls, 4, 'only the last answer counts')
  assert.equal(d.out.filter((l) => l.startsWith('colabRemote.gameConnected')).length, 1)
  assert.equal(remoteJson(d).game, 'connected')
})

test('#4 (CLI): connected=true while the state is not connected never ends as "connected" (it ends unverified)', async () => {
  const vm = fakeVm({ status: () => health({ connected: true, connectionState: 'reconnecting' }) })
  const d = await device(vm)
  assert.equal(await start(d), 0, d.err.join('\n'))
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.gameUnverified')), d.err.join('\n'))
  assert.ok(!d.out.some((l) => l.startsWith('colabRemote.gameConnected')))
  assert.equal(remoteJson(d).game, 'unverified')
})

// ------------------------------------------------------------------------------------------------ #6

test('#6: the agent carries the age of the queue line (numbers only)', () => {
  assert.deepEqual(queueFields({ position: 3, total: 9, etaSec: 120, ageSec: 95, text: 'Sıran: 3/9' }), { position: 3, total: 9, etaSec: 120, ageSec: 95 })
  assert.deepEqual(queueFields({ position: 3 }), { position: 3 })
  assert.deepEqual(queueFields({ position: 3, ageSec: 'x' }), { position: 3 })
  assert.equal(queueFields({ total: 9 }), null)
})

test('#6: an old queue line says how old it is (more than 60 s), a fresh one does not', async () => {
  let d
  let t1 = null
  // the queue line is fresh (5 s) at first, then the server falls silent: the same numbers, 120 s old
  const vm = fakeVm({ status: () => { t1 ??= d.clock.ms; return queued({ ageSec: d.clock.ms - t1 >= 55_000 ? 120 : 5 }) } })
  d = await device(vm, { env: { ANTHROPIC_API_KEY: KEY, MCMATE_QUEUE_WAIT_MIN: '1' } })
  assert.equal(await start(d), 0, d.err.join('\n'))
  const lines = d.out.filter((l) => l.startsWith('colabRemote.gameQueued'))
  assert.ok(lines.length >= 3, lines.join('\n'))
  assert.ok(!lines[0].includes('queueAgeNote'), `a fresh line has no age note: ${lines[0]}`)
  for (const l of lines.slice(1)) assert.ok(l.includes('queueAgeNote') && l.includes('\\"age\\":120'), `an old line says how old it is: ${l}`)
})
