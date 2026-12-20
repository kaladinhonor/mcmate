// Görev 44: Codex 12 findings D1 (queue wait on the CLI side, one whole-minute value), D2 (E03 close confirmation),
// D5 (queue output frequency). A fake Colab CLI + VM like g42-codex11; the clock is fake, nothing real is opened.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { RESULT_PREFIX } from '../mcmate/colab-remote-agent.mjs'
import { JOIN_MARK, cmdColabRemote, closeMachine, inspectSessions, sessionGone, parseSessions, queueWaitMin, queueWaitMs, GAME_WATCH } from '../mcmate/colab-remote.mjs'
import { buildConfig } from '../mcmate/setup.mjs'

const roots = []
const tmp = (tag = 'x') => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `g44-${tag}-`)); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const put = (root, rel, content) => { const f = path.join(root, ...rel.split('/')); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); return f }
const tt = (k, v) => `${k} ${JSON.stringify(v ?? {})}`
const SESSION = 'g44-ours'
const KEY = 'synthetic-provider-value-4401'
const ok = (o) => ({ code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify(o)}\n`, stderr: '' })
const agentArgsOf = (code) => { const m = /json\.loads\(("(?:[^"\\]|\\.)*")\)/.exec(code ?? ''); try { return m ? JSON.parse(JSON.parse(m[1])) : null } catch { return null } }
const NO_ACTIVE = '[colab] No active sessions found on server.\n'

/** hooks: { new, bootstrap, stop, sessions(open), status(a), startBot } may return a CLI result to replace the default. */
function fakeVm(hooks = {}) {
  const disk = new Map()
  const calls = []
  let open = false
  const runner = async (args) => {
    const rec = { args: [...args] }
    calls.push(rec)
    switch (args[0]) {
      case 'sessions': return (await hooks.sessions?.(open)) ?? { code: 0, stdout: open ? `[${SESSION}] m-1 | Hardware: CPU\n` : NO_ACTIVE, stderr: '' }
      case 'new': { const r = await hooks.new?.(args); if (r) return r; open = true; return { code: 0, stdout: 'created\n', stderr: '' } }
      case 'stop': { const r = await hooks.stop?.(args); if (r) return r; open = false; return { code: 0, stdout: '', stderr: '' } }
      case 'upload': { const [, , , local, remote] = args; rec.remote = remote; disk.set(remote, fs.readFileSync(local)); return { code: 0, stdout: '', stderr: '' } }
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
            if (a.includes('--expect-seq')) return ok({ ok: true, ackedSeq: Number(a[a.indexOf('--expect-seq') + 1]), ackedId: a[a.indexOf('--expect-id') + 1] })
            return ok({ ok: true, firstUse: true })
          }
          if (a[0] === 'start-bot') return (await hooks.startBot?.(a)) ?? ok({ ok: true, pid: 77, secretNames: [] })
          if (a[0] === 'login') return ok({ ok: true, state: 'none' })
          if (a[0] === 'status') { const r = await hooks.status?.(a); if (r) return r }
          return ok({ ok: true })
        }
        return { code: 0, stdout: 'ok\n', stderr: '' }
      }
      default: return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { disk, calls, runner, of: (c) => calls.filter((x) => x.args[0] === c) }
}

function device(vm, { env = { ANTHROPIC_API_KEY: KEY } } = {}) {
  const root = tmp('device')
  for (const f of ['package.json', 'package-lock.json', 'packages/supervisor/package.json', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs']) put(root, f, '{}')
  put(root, 'config.json', JSON.stringify(buildConfig({ language: 'en', providers: ['anthropic'], server: { host: 'play.example.net', port: 25565, auth: 'offline' } }).config))
  put(root, 'data/notes/plan.md', '# plan v1\n')
  put(root, 'data/spend-ledger.json', JSON.stringify({ version: 1, days: {}, months: {} }))
  const out = []
  const err = []
  const clock = { ms: Date.parse('2026-12-20T12:00:00.000Z') }
  const ctx = {
    root, cwd: root, env, out: (l) => out.push(String(l)), err: (l) => err.push(String(l)), t: tt,
    spawn: () => ({ pid: 4242, unref() {} }), now: () => new Date(clock.ms), configFile: path.join(root, 'config.json'), platform: process.platform,
    colabRunner: vm.runner, sleep: async (ms) => { clock.ms += ms }, tmpDir: tmp('devtmp'), codeRoot: root, installKind: 'source',
    ui: { progress: () => ({ update() {}, stop() {}, fail() {} }) }, ledgerChecks: { spend: () => null, voice: () => null }
  }
  return { ctx, out, err, root, clock, stateDir: path.join(root, 'data', 'colab-remote') }
}
const start = (d) => cmdColabRemote(d.ctx, { positionals: ['start'], flags: { '--session': SESSION } })
const remoteJson = (d) => JSON.parse(fs.readFileSync(path.join(d.stateDir, 'remote', 'remote.json'), 'utf8'))

// ------------------------------------------------------------------------------------------------ D1

test('D1: the queue wait is one whole number of minutes, default 120, at most 1440, same as the bot', () => {
  assert.equal(GAME_WATCH.queueWaitMs, 120 * 60_000)
  assert.equal(queueWaitMin({}), 120)
  assert.equal(queueWaitMs({}), 120 * 60_000)
  assert.equal(queueWaitMin({ MCMATE_QUEUE_WAIT_MIN: '5' }), 5)
  assert.equal(queueWaitMin({ MCMATE_QUEUE_WAIT_MIN: '60' }), 60)
  assert.equal(queueWaitMin({ MCMATE_QUEUE_WAIT_MIN: '1600' }), 1440)
  assert.equal(queueWaitMin({ MCMATE_QUEUE_WAIT_MIN: '0.4' }), 1, '0.4 is not 0 (which fell back to the default on the VM)')
  assert.equal(queueWaitMin({ MCMATE_QUEUE_WAIT_MIN: 'x' }), 120)
  assert.equal(queueWaitMin({ MCMATE_QUEUE_WAIT_MIN: '-1' }), 120)
})

test('D1: the VM gets the same whole minute the CLI watches (0.4 -> "1", default -> "120")', async () => {
  for (const [raw, want] of [['0.4', '1'], [undefined, '120'], ['90', '90']]) {
    const vm = fakeVm()
    const d = device(vm, { env: { ANTHROPIC_API_KEY: KEY, ...(raw ? { MCMATE_QUEUE_WAIT_MIN: raw } : {}) } })
    assert.equal(await start(d), 0, d.err.join('\n'))
    const code = vm.calls.find((c) => c.agent?.[0] === 'start-bot')?.code ?? ''
    assert.ok(code.includes(`os.environ["MCMATE_QUEUE_WAIT_MIN"] = "${want}"`), `${raw}: ${code.split('\n').filter((l) => /QUEUE_WAIT/.test(l)).join(' | ')}`)
  }
})

/** /health of the VM's supervisor as `watchGame` reads it. */
const health = (mcp, sorunlar = []) => ok({ ok: true, bot: { running: true }, health: { body: { mcp, sorunlar } } })

test('D1+D5 acceptance: 65 min in the queue, then connected: one start, the CLI keeps watching, queue lines first at once then once a minute', async () => {
  let d
  const t0 = () => d.clock.ms
  let begin = null
  const vm = fakeVm({
    startBot: () => { begin = t0(); return ok({ ok: true, pid: 77, secretNames: [] }) },
    status: () => {
      if (begin === null) return null
      const min = (t0() - begin) / 60_000
      if (min >= 65) return health({ connected: true, connectionState: 'connected' })
      return health({ connected: false, connectionState: 'queued', queue: { position: Math.max(1, 733 - Math.floor(min * 3.75)), total: 737, etaSec: 600, ageSec: 3 } })
    }
  })
  d = device(vm)
  assert.equal(await start(d), 0, d.err.join('\n'))
  const queued = d.out.filter((l) => l.startsWith('colabRemote.gameQueued'))
  assert.ok(queued.length >= 64 && queued.length <= 70, `a line a minute, not one per 5 s poll: ${queued.length}`)
  assert.ok(queued[0].includes('"queue":"733/737"'), queued[0])
  assert.ok(d.out.some((l) => l.startsWith('colabRemote.gameConnected')))
  assert.ok(!d.err.some((l) => l.startsWith('colabRemote.gameUnverified')), d.err.join('\n'))
  assert.equal(vm.of('new').length, 1)
  assert.equal(vm.of('stop').length, 0, 'the machine was never closed')
  assert.equal(remoteJson(d).game, 'connected')
})

test('D5: a change of state is shown at once (queued -> reconnecting -> queued), unchanged queue lines are not repeated every poll', async () => {
  let d
  let polls = 0
  const vm = fakeVm({
    startBot: () => ok({ ok: true, pid: 77, secretNames: [] }),
    status: () => {
      polls++
      if (polls <= 3) return health({ connected: false, connectionState: 'queued', queue: { position: 9, total: 9, etaSec: 60 } })
      if (polls === 4) return health({ connected: false, connectionState: 'reconnecting' })
      if (polls <= 6) return health({ connected: false, connectionState: 'queued', queue: { position: 8, total: 9, etaSec: 60 } })
      return health({ connected: true, connectionState: 'connected' })
    }
  })
  d = device(vm)
  assert.equal(await start(d), 0, d.err.join('\n'))
  const lines = d.out.filter((l) => /^colabRemote\.game(Queued|QueueLeft|Connected)/.test(l)).map((l) => l.split(' ')[0])
  assert.deepEqual(lines, ['colabRemote.gameQueued', 'colabRemote.gameQueueLeft', 'colabRemote.gameQueued', 'colabRemote.gameConnected'])
})

test('D1: the CLI watches up to the bot\'s limit, then says "not verified (queued)" and leaves the machine open', async () => {
  let d
  const vm = fakeVm({ status: () => health({ connected: false, connectionState: 'queued', queue: { position: 500, total: 700, etaSec: 600 } }) })
  d = device(vm, { env: { ANTHROPIC_API_KEY: KEY, MCMATE_QUEUE_WAIT_MIN: '10' } })
  assert.equal(await start(d), 0, d.err.join('\n'))
  const un = d.err.find((l) => l.startsWith('colabRemote.gameUnverified'))
  assert.ok(un, d.err.join('\n'))
  assert.ok(un.includes('"state":"queued"') && un.includes('"minutes":10'), un)
  assert.equal(vm.of('stop').length, 0, 'the machine stays open')
  assert.equal(remoteJson(d).status, 'running')
  assert.equal(remoteJson(d).game, 'unverified')
  const elapsedMin = (d.clock.ms - Date.parse('2026-12-20T12:00:00.000Z')) / 60_000
  assert.ok(elapsedMin >= 10 && elapsedMin < 14, `watched about the limit: ${elapsedMin}`)
})

test('D1: a bot that stopped itself with stopped_queue_timeout is a stopped game (the start fails, the machine is closed with the save)', async () => {
  const vm = fakeVm({ status: () => health({ connected: false, connectionState: 'stopped_queue_timeout' }) })
  const d = device(vm)
  assert.equal(await start(d), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.gameStopped') && l.includes('stopped_queue_timeout')), d.err.join('\n'))
})

// ------------------------------------------------------------------------------------------------ D2

test('D2: the session list parser tells empty, a list and unreadable apart', () => {
  assert.deepEqual(inspectSessions(NO_ACTIVE), { state: 'empty', list: [] })
  assert.deepEqual(inspectSessions('[a] m-1 | Hardware: CPU\n[b] m-2 | Hardware: GPU\r\n').state, 'list')
  assert.deepEqual(inspectSessions('[a] m-1 | Hardware: CPU\n').list, [{ name: 'a', endpoint: 'm-1' }])
  assert.equal(inspectSessions('').state, 'unreadable')
  assert.equal(inspectSessions(undefined).state, 'unreadable')
  assert.equal(inspectSessions('   \n\n').state, 'unreadable')
  assert.equal(inspectSessions('unrecognized output\n').state, 'unreadable')
  assert.equal(inspectSessions(`${NO_ACTIVE}unrecognized output\n`).state, 'unreadable')
  assert.equal(inspectSessions('[a] m-1 | Hardware: CPU\nsomething else\n').state, 'unreadable', 'an unknown line next to a list: the session may be in it')
  assert.equal(inspectSessions('[colab] Checking...\n[a] m-1 | Hardware: CPU\n').state, 'list', 'the CLI\'s own lines are fine')
  assert.equal(inspectSessions('\uFEFF[colab] No active sessions found on server.\n').state, 'empty')
  assert.deepEqual(parseSessions(NO_ACTIVE), [])
  assert.equal(sessionGone({ ok: true, state: 'empty', list: [] }, 's'), true)
  assert.equal(sessionGone({ ok: true, state: 'list', list: [{ name: 'o' }] }, 's'), true)
  assert.equal(sessionGone({ ok: true, state: 'list', list: [{ name: 's' }] }, 's'), false)
  assert.equal(sessionGone({ ok: true, state: 'unreadable', list: [] }, 's'), false)
  assert.equal(sessionGone({ ok: false, state: 'failed', list: [] }, 's'), false)
})

/** Codex's three cases: the start is cut short, `colab stop` fails (exit 1), the session query answers with exit 0. */
for (const [label, stdout, want] of [
  ['empty output', '', 'stop-unconfirmed'],
  ['unrecognized output', 'unrecognized output\n', 'stop-unconfirmed'],
  ['[colab] No active sessions found on server.', NO_ACTIVE, 'stopped']
]) {
  test(`D2 (Codex table): stop fails, session query says ${JSON.stringify(label)} -> recorded as ${want}`, async () => {
    const vm = fakeVm({ bootstrap: () => ({ code: 0, stdout: 'Connection was lost\n', stderr: '' }), stop: () => ({ code: 1, stdout: '', stderr: 'stop failed' }), sessions: () => ({ code: 0, stdout, stderr: '' }) })
    const d = device(vm)
    assert.equal(await start(d), 1)
    const info = remoteJson(d)
    assert.equal(info.status, want)
    if (want === 'stop-unconfirmed') {
      assert.equal(info.unconfirmedSession, SESSION, 'the session name is kept')
      assert.equal(info.sessionsState, 'unreadable')
      assert.ok(d.err.some((l) => l.startsWith('colabRemote.stopUnconfirmed') && l.includes(SESSION)), d.err.join('\n'))
      assert.ok(d.err.some((l) => l.startsWith('colabRemote.sessionsUnreadable') && l.includes(SESSION)), 'the user is told the list itself was unreadable')
      // asked again at once: after the stop at least two queries in a row per look
      assert.ok(vm.of('sessions').length >= 6, `queried again: ${vm.of('sessions').length}`)
    } else {
      assert.ok(!d.err.some((l) => l.startsWith('colabRemote.stopUnconfirmed')))
      assert.equal(info.unconfirmedSession, undefined)
    }
  })
}

test('D2: an unreadable answer that turns readable on the second query confirms the close', async () => {
  let n = 0
  const remote = { session: SESSION, cli: async () => ({ code: 0, stdout: '', stderr: '' }), sessions: async () => (++n === 1 ? { ok: true, list: [], state: 'unreadable', r: {} } : { ok: true, list: [], state: 'empty', r: {} }) }
  const c = await closeMachine({ sleep: async () => {} }, remote)
  assert.equal(c.gone, true)
  assert.equal(c.unconfirmedSession, undefined)
})

test('D2: a readable list that still names the session is not a confirmed close, and neither is a failed query', async () => {
  const still = { session: SESSION, cli: async () => ({ code: 0, stdout: '', stderr: '' }), sessions: async () => ({ ok: true, list: [{ name: SESSION }], state: 'list', r: {} }) }
  const a = await closeMachine({ sleep: async () => {} }, still)
  assert.deepEqual([a.gone, a.sessionsState, a.unconfirmedSession], [false, 'list', SESSION])
  const failing = { session: SESSION, cli: async () => ({ code: 0, stdout: '', stderr: '' }), sessions: async () => ({ ok: false, list: [], state: 'failed', r: {} }) }
  const b = await closeMachine({ sleep: async () => {} }, failing)
  assert.deepEqual([b.gone, b.sessionsState], [false, 'failed'])
})

test('G44 (real Colab) / G45 #1: the CLI watches past the bot queue limit, so it sees stopped_queue_timeout and starts the safe close', async () => {
  assert.ok(GAME_WATCH.queueGraceMs >= 60_000, 'grace covers the bot 20 s timer plus polling')
  // Behaviour, not source text (Codex 13): limit 1 min, the bot is queued from its start and stops itself 65 s after it.
  let d
  let begin = null
  const vm = fakeVm({
    startBot: () => { begin = d.clock.ms; return ok({ ok: true, pid: 77, secretNames: [] }) },
    status: () => {
      if (begin === null) return null
      return d.clock.ms - begin >= 65_000
        ? health({ connected: false, connectionState: 'stopped_queue_timeout' })
        : health({ connected: false, connectionState: 'queued', queue: { position: 400, total: 700, etaSec: 600, ageSec: 3 } })
    }
  })
  d = device(vm, { env: { ANTHROPIC_API_KEY: KEY, MCMATE_QUEUE_WAIT_MIN: '1' } })
  assert.equal(await start(d), 1, d.err.join('\n'))
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.gameStopped') && l.includes('stopped_queue_timeout')), d.err.join('\n'))
  assert.ok(vm.calls.some((c) => c.agent?.[0] === 'stop-bot'), 'the safe close started: the bot is stopped first')
})

test('G44 (real Colab): the stopped_queue_timeout game message says what to do, not "a human is needed"', () => {
  // private layout (minecraft-agent-mcp) or open-source layout (packages/mcp)
  const file = ['../../minecraft-agent-mcp/src/game-events.ts', '../../packages/mcp/src/game-events.ts'].map((r) => new URL(r, import.meta.url)).find((u) => fs.existsSync(u))
  const src = fs.readFileSync(file, 'utf8')
  assert.match(src, /'Sunucunun giriş sırası bekleme sınırını aştı[\s\S]{0,300}MCMATE_QUEUE_WAIT_MIN/)
  assert.match(src, /'The server join queue took longer[\s\S]{0,300}MCMATE_QUEUE_WAIT_MIN/)
})
