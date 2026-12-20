// Görev 27 (B2): `mcmate colab run|save|restore|status`. The state module is injected (a fake with the
// colab-state.mjs signatures), so these tests run without it; one smoke test uses the real module when it is in this
// build. No network, no real supervisor, no real npm: spawn, signals, stdin and timers are fakes. Temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { fileURLToPath } from 'node:url'
import { main } from '../cli.mjs'
import { BUILD_STEPS, COLAB_ENV, colabOptions } from '../mcmate/colab.mjs'
import { DEFAULT_LOGIN_PASSWORD_ENV } from '../mcmate/setup.mjs'
import { msCacheHash } from '../mcmate/ms-login.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const HERE = path.dirname(fileURLToPath(import.meta.url))
const TOOLS = path.resolve(HERE, '..')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-colab-'))
const flush = () => new Promise((r) => setImmediate(r))

/** Synthetic secret-shaped values: none of them may reach a helper process. */
const SYNTHETIC = {
  ANTHROPIC_API_KEY: 'synthetic-provider-value-2701',
  DISCORD_TOKEN: 'synthetic-chat-value-2702',
  MCMATE_TELEGRAM_TOKEN: 'synthetic-chat-value-2703',
  [DEFAULT_LOGIN_PASSWORD_ENV]: 'synthetic-login-value-2704',
  GH_PAT: 'synthetic-forge-value-2705',
}

/** Open-source layout in a temp folder. `built`: supervisor entry present; `config`: config.json content or null. */
function installRoot({ built = true, config = { version: 1, server: { auth: 'offline' } } } = {}) {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
  if (built) {
    fs.mkdirSync(path.join(root, 'packages', 'supervisor', 'dist'), { recursive: true })
    fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'dist', 'index.js'), '// fake supervisor\n')
  }
  if (config) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config))
  return root
}

/** Fake of tools/mcmate/colab-state.mjs. `events` is shared with the fake start step to check the order. */
function fakeState({ events = [], probe = { ok: true }, saves = [], restore = { restored: false, reason: 'empty', skippedCorrupt: [], warnings: [] }, status } = {}) {
  let seq = 0
  const calls = []
  const mod = {
    DEFAULT_KEEP: 3,
    probeStateDir(dir) { calls.push({ fn: 'probe', dir }); events.push('probe'); return probe },
    async saveSnapshot(o) {
      calls.push({ fn: 'save', ...o }); events.push(`save:${o.reason}`)
      const next = saves.shift()
      if (typeof next === 'function') return next(o)
      if (next) return next
      return { ok: true, seq: ++seq, file: `snap-${seq}.tar.gz`, bytes: 100, files: 4, sha256: 'x', warnings: [] }
    },
    async restoreSnapshot(o) { calls.push({ fn: 'restore', ...o }); events.push('restore'); return typeof restore === 'function' ? restore(o) : restore },
    stateStatus(o) {
      calls.push({ fn: 'status', ...o })
      return status ?? { stateDir: o.stateDir, writable: true, manifest: { version: 1, latest: 2, savedAt: '2026-12-18T10:00:00.000Z', timezone: 'Europe/Istanbul', snapshots: [{ seq: 2, file: 'snapshots/snap-000002.tar.gz', bytes: 10, savedAt: '2026-12-18T10:00:00.000Z', reason: 'periodic' }] }, local: { marker: { lastSeq: 2, lastSavedAt: '2026-12-18T10:00:00.000Z' } }, snapshots: [] }
    },
  }
  return { mod, calls, events }
}

/** setTimeout/clearTimeout replacement: nothing fires until fire() is called. */
function fakeTimers() {
  const pending = new Map()
  let id = 0
  const delays = []
  return {
    delays,
    setTimeout(fn, ms) { const k = ++id; pending.set(k, fn); delays.push(ms); return k },
    clearTimeout(k) { pending.delete(k) },
    get pending() { return pending.size },
    async fire() {
      const first = pending.entries().next().value
      assert.ok(first, 'no timer pending')
      pending.delete(first[0])
      first[1]()
      for (let i = 0; i < 5; i++) await flush()
    },
  }
}

/** Fake start step: records its arguments, runs `during(ctx)` (fires timers, emits signals), returns `code`. */
function fakeStart({ events = [], code = 0, during = async () => {} } = {}) {
  const calls = []
  const fn = async (ctx, args) => { calls.push({ ctx, args }); events.push('start'); await during(ctx); return code }
  return { fn, calls }
}

async function run(argv, io = {}) {
  const out = [], err = []
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: 'linux',
    portCheck: async () => true, now: () => new Date('2026-12-18T10:00:00.000Z'), signals: new EventEmitter(), ...io,
    // An undefined value removes the default (the variable is not set at all).
    env: Object.fromEntries(Object.entries({ MCMATE_LANG: 'en', MCMATE_TIMEZONE: 'Europe/Istanbul', ...(io.env ?? {}) }).filter(([, v]) => v !== undefined)),
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

// ---------------------------------------------------------------- arguments and environment

test('options: defaults, flag over environment, ranges, 0 hours = no limit, relative folder against cwd', () => {
  const o = colabOptions('run', {}, { [COLAB_ENV.stateDir]: 'state' }, path.resolve('/w'))
  assert.equal(o.stateDir, path.resolve('/w', 'state'))
  assert.equal(o.saveMin, 5)
  assert.equal(o.keep, 3)
  assert.equal(o.maxHours, 11.5)
  assert.equal(o.durationMin, 690)
  assert.equal(colabOptions('run', { '--state-dir': '/s', '--max-hours': '0' }, {}, '/').durationMin, null)
  assert.equal(colabOptions('run', { '--state-dir': '/s', '--max-hours': '24' }, {}, '/').durationMin, 1440)
  assert.equal(colabOptions('run', { '--state-dir': '/s' }, { [COLAB_ENV.maxHours]: '0.01' }, '/').durationMin, 1)
  // A valid flag wins over a broken environment value; the environment is used without a flag.
  assert.equal(colabOptions('run', { '--state-dir': '/s', '--save-min': '2' }, { [COLAB_ENV.saveMin]: 'x' }, '/').saveMin, 2)
  assert.equal(colabOptions('run', { '--state-dir': '/s' }, { [COLAB_ENV.saveMin]: '60', [COLAB_ENV.keep]: '10' }, '/').keep, 10)
  assert.equal(colabOptions('save', { '--state-dir': '/s' }, {}, '/', { defaultKeep: 4 }).keep, 4)
  // Values that only another subcommand reads are not checked.
  assert.equal(colabOptions('status', { '--state-dir': '/s' }, { [COLAB_ENV.saveMin]: 'x' }, '/').json, false)
})

test('arguments: missing folder, invalid numbers, foreign flags and conflicts are usage errors (exit 2), nothing runs', async () => {
  const root = installRoot()
  const cases = [
    // Görev 41 B3: on the Colab VM the state-folder hint; on another computer the pointer to `colab remote start`
    [['colab', 'run'], { COLAB_RELEASE_TAG: 'release-colab_test' }, /No state folder\. Give --state-dir DIR or set MCMATE_COLAB_STATE_DIR/],
    [['colab', 'run'], {}, /runs inside the Colab machine\. .*mcmate colab remote start/],
    [['colab', 'run', '--state-dir', 's'], { [COLAB_ENV.saveMin]: '0' }, /Invalid value for MCMATE_COLAB_SAVE_MIN: '0' \(a whole number from 1 to 60\)/],
    [['colab', 'run', '--state-dir', 's'], { [COLAB_ENV.saveMin]: '2.5' }, /MCMATE_COLAB_SAVE_MIN/],
    [['colab', 'run', '--state-dir', 's', '--save-min', '61'], {}, /Invalid value for --save-min: '61'/],
    [['colab', 'run', '--state-dir', 's'], { [COLAB_ENV.maxHours]: '25' }, /MCMATE_COLAB_MAX_HOURS: '25' \(a number from 0 to 24\)/],
    [['colab', 'run', '--state-dir', 's'], { [COLAB_ENV.maxHours]: '-1' }, /MCMATE_COLAB_MAX_HOURS/],
    [['colab', 'run', '--state-dir', 's'], { [COLAB_ENV.keep]: '1' }, /MCMATE_COLAB_KEEP: '1' \(a whole number from 2 to 10\)/],
    [['colab', 'save', '--state-dir', 's', '--keep', '11'], {}, /--keep: '11'/],
    [['colab', 'run', '--state-dir', 's', '--no-restore', '--force-restore'], {}, /cannot be used together/],
    [['colab', 'save', '--state-dir', 's', '--save-min', '5'], {}, /Option --save-min is not used by 'mcmate colab save'/],
    [['colab', 'status', '--state-dir', 's', '--real'], {}, /--real is not used by 'mcmate colab status'/],
    [['colab', 'stat'], {}, /Did you mean 'status'\?/],
    [['colab', 'status', 'extra', '--state-dir', 's'], {}, /does not take the argument 'extra'/],
  ]
  for (const [argv, env, re] of cases) {
    const st = fakeState()
    const start = fakeStart()
    const r = await run(['--root', root, ...argv], { env, colabState: st.mod, colabStart: start.fn })
    assert.equal(r.code, 2, `${argv.join(' ')}: ${r.err}`)
    assert.match(r.err, re, argv.join(' '))
    assert.equal(st.calls.length, 0, argv.join(' '))
    assert.equal(start.calls.length, 0)
  }
})

test('private checkout: the command refuses (open-source layout only) and touches nothing', async () => {
  const root = installRoot()
  const st = fakeState()
  const start = fakeStart()
  const delegates = { ROOT: root, translate: () => null }
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { delegates, colabState: st.mod, colabStart: start.fn })
  assert.equal(r.code, 1)
  assert.match(r.err, /works only in the open-source layout/)
  assert.equal(st.calls.length, 0)
  assert.equal(start.calls.length, 0)
  // Another root than the bridge's checkout: the bridge is not used and the command runs on that root.
  const other = installRoot()
  const ok = await run(['--root', other, 'colab', 'status', '--state-dir', path.join(other, 's')], { delegates, colabState: fakeState().mod })
  assert.equal(ok.code, 0, ok.err)
})

test('a folder without packages/supervisor is not an open-source install: exit 1 before anything else', async () => {
  const root = tmp()
  const st = fakeState()
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: fakeStart().fn })
  assert.equal(r.code, 1)
  assert.match(r.err, /not an open-source install/)
  assert.equal(st.calls.length, 0)
})

// ---------------------------------------------------------------- run: order of the steps

test('run: probe failure -> exit 1; no restore, no start, no save', async () => {
  const root = installRoot()
  const st = fakeState({ probe: { ok: false, error: 'EROFS: read-only file system' } })
  const start = fakeStart()
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: start.fn })
  assert.equal(r.code, 1)
  assert.match(r.err, /cannot be written \(EROFS: read-only file system\)\. Not started/)
  assert.deepEqual(st.events, ['probe'])
  assert.equal(start.calls.length, 0)
})

test('run: probe -> restore -> start -> shutdown save; restore gets force and the state folder; start gets the duration', async () => {
  const root = installRoot()
  const events = []
  const st = fakeState({ events, restore: { restored: true, reason: 'ok', seq: 7, files: 12, skippedCorrupt: [], warnings: [], timezone: 'Europe/Istanbul' } })
  const start = fakeStart({ events })
  const dir = path.join(root, 'state')
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', dir, '--force-restore', '--max-hours', '2', '--real'], { colabState: st.mod, colabStart: start.fn, timers: fakeTimers() })
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(events, ['probe', 'restore', 'start', 'save:shutdown'])
  const restore = st.calls.find((c) => c.fn === 'restore')
  assert.equal(restore.force, true)
  assert.equal(restore.stateDir, dir)
  assert.equal(restore.root, root)
  assert.match(r.out, /Restored snapshot 7 from .* \(12 files\)/)
  assert.deepEqual(start.calls[0].args.raw, ['--real', '--duration-min', '120'])
  assert.equal(start.calls[0].args.flags['--duration-min'], '120')
  // The start step gets the relay, not the process: it forwards SIGINT/SIGTERM through it.
  assert.ok(start.calls[0].ctx.signals instanceof EventEmitter)
  const save = st.calls.find((c) => c.fn === 'save')
  assert.equal(save.reason, 'shutdown')
  assert.equal(save.keep, 3)
  assert.equal(save.timezone, 'Europe/Istanbul')
  assert.match(save.sessionId, /^[0-9a-f-]{36}$/)
  assert.match(r.out, /Colab run ended: exit code 0, 1 saves, 0 failed, last snapshot 1/)

  // --no-restore: no restore call; 0 hours: no --duration-min.
  const ev2 = []
  const st2 = fakeState({ events: ev2 })
  const s2 = fakeStart({ events: ev2 })
  const r2 = await run(['--root', root, 'colab', 'run', '--state-dir', dir, '--no-restore'], { env: { [COLAB_ENV.maxHours]: '0' }, colabState: st2.mod, colabStart: s2.fn, timers: fakeTimers() })
  assert.equal(r2.code, 0, r2.err)
  assert.deepEqual(ev2, ['probe', 'start', 'save:shutdown'])
  assert.deepEqual(s2.calls[0].args.raw, [])
})

test('run: restore messages (damaged snapshot skipped, state folder ahead, time zone changed, nothing valid = clean start)', async () => {
  const root = installRoot()
  // Görev 29 Z05: a clean start after all snapshots failed is only allowed when no spend limit existed before
  // (budgeted: false here); with a limit, or when unknown, the run stops (tools/test/g29-colab-run.test.mjs).
  const st = fakeState({ restore: { restored: false, reason: 'no-valid-snapshot', budgeted: false, skippedCorrupt: [{ file: 'snapshots/snap-000003.tar.gz', reason: 'sha256 mismatch' }], warnings: ['stateDirAhead'], timezone: 'UTC' } })
  const start = fakeStart()
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: start.fn, timers: fakeTimers() })
  assert.equal(r.code, 0, r.err)
  assert.match(r.err, /Skipped a damaged snapshot: snapshots\/snap-000003\.tar\.gz \(sha256 mismatch\)/)
  assert.match(r.err, /use --force-restore to replace them/)
  assert.match(r.err, /No valid snapshot in .*Nothing was deleted/)
  assert.match(r.err, /Starting without restored state/)
  assert.match(r.err, /saved with MCMATE_TIMEZONE 'UTC', now it is 'Europe\/Istanbul'/)
  assert.equal(start.calls.length, 1)
  // A thrown restore stops the run (fail closed): not started, nothing saved over the state folder.
  const bad = fakeState({ restore: () => { throw new Error('EIO: i/o error') } })
  const s2 = fakeStart()
  const r2 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: bad.mod, colabStart: s2.fn })
  assert.equal(r2.code, 1)
  assert.match(r2.err, /Restore from .* failed: EIO: i\/o error\. Not started/)
  assert.equal(s2.calls.length, 0)
  assert.equal(bad.calls.filter((c) => c.fn === 'save').length, 0)
  // A restore that stopped part way ('failed'): the same, and the folder with the replaced local files is named.
  const part = fakeState({ restore: { restored: false, reason: 'failed', error: 'restore of snapshot 2 stopped after 3 files: ENOSPC', preRestoreDir: path.join(root, '.runtime', 'colab-pre-restore-x'), skippedCorrupt: [], warnings: [] } })
  const s3 = fakeStart()
  const r3 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), '--force-restore'], { colabState: part.mod, colabStart: s3.fn })
  assert.equal(r3.code, 1)
  assert.match(r3.err, /stopped after 3 files: ENOSPC\. Not started/)
  assert.match(r3.out, /Local files that were replaced are kept in .*colab-pre-restore-x/)
  assert.equal(s3.calls.length, 0)
})

test('run: MCMATE_TIMEZONE empty -> one warning line (shell or the install .env counts)', async () => {
  const root = installRoot()
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { env: { MCMATE_TIMEZONE: '' }, colabState: fakeState().mod, colabStart: fakeStart().fn, timers: fakeTimers() })
  assert.equal(r.code, 0, r.err)
  assert.match(r.err, /MCMATE_TIMEZONE is not set/)
  fs.writeFileSync(path.join(root, '.env'), 'MCMATE_TIMEZONE=Europe/Istanbul\n')
  const st = fakeState()
  const r2 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { env: { MCMATE_TIMEZONE: undefined }, colabState: st.mod, colabStart: fakeStart().fn, timers: fakeTimers() })
  assert.doesNotMatch(r2.err, /MCMATE_TIMEZONE is not set/)
  assert.equal(st.calls.find((c) => c.fn === 'save').timezone, 'Europe/Istanbul')
  // An empty value in the shell wins over the .env (same rule as start): the warning stays.
  const r3 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { env: { MCMATE_TIMEZONE: '' }, colabState: fakeState().mod, colabStart: fakeStart().fn, timers: fakeTimers() })
  assert.match(r3.err, /MCMATE_TIMEZONE is not set/)
})

test('run: no config and no --answers -> exit 2 with what to do; with --answers the setup writes it, an existing one is kept', async () => {
  const root = installRoot({ config: null })
  const st = fakeState()
  const start = fakeStart()
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: start.fn })
  assert.equal(r.code, 2)
  assert.match(r.err, /No config file .* and no --answers file\. Give --answers answers\.json/)
  assert.equal(start.calls.length, 0)
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false)

  const answers = path.join(root, 'answers.json')
  fs.writeFileSync(answers, JSON.stringify({ language: 'en', providers: [{ preset: 'ollama' }], roles: { player: { provider: 'ollama', model: 'qwen3:8b' } }, server: { host: '127.0.0.1', auth: 'offline', username: 'MateBot' }, owner: { minecraftName: 'OwnerMc' } }))
  const s2 = fakeStart()
  const r2 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), '--answers', answers], { colabState: fakeState().mod, colabStart: s2.fn, timers: fakeTimers() })
  assert.equal(r2.code, 0, r2.err)
  assert.match(r2.out, /Saved settings|config\.json/)
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
  assert.equal(cfg.server.username, 'MateBot')
  assert.equal(s2.calls.length, 1)
  // Second run: the config exists, the answers file is not used again (no "exists" error, the file is unchanged).
  const before = fs.readFileSync(path.join(root, 'config.json'), 'utf8')
  fs.writeFileSync(answers, '{ broken')
  const r3 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), '--answers', answers], { colabState: fakeState().mod, colabStart: fakeStart().fn, timers: fakeTimers() })
  assert.equal(r3.code, 0, r3.err)
  assert.equal(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), before)
})

// ---------------------------------------------------------------- run: periodic saves

test('run: one periodic save per --save-min interval while the supervisor runs, then the shutdown save', async () => {
  const root = installRoot()
  const events = []
  const st = fakeState({ events })
  const timers = fakeTimers()
  const start = fakeStart({ events, during: async () => { for (let i = 0; i < 3; i++) await timers.fire() } })
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), '--save-min', '2'], { colabState: st.mod, colabStart: start.fn, timers })
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(events, ['probe', 'restore', 'start', 'save:periodic', 'save:periodic', 'save:periodic', 'save:shutdown'])
  assert.ok(timers.delays.length >= 3 && timers.delays.every((ms) => ms === 120_000), String(timers.delays))
  // The timer is cleared when the supervisor has ended: nothing fires after the shutdown save.
  assert.equal(timers.pending, 0)
  assert.match(r.out, /Saved snapshot 3 \(periodic, 4 files, 100 bytes\)/)
  assert.match(r.out, /exit code 0, 4 saves, 0 failed, last snapshot 4/)
  // One session id for every save of a run; the save period sizes the state module's foreign-session window.
  const saves = st.calls.filter((c) => c.fn === 'save')
  assert.equal(new Set(saves.map((c) => c.sessionId)).size, 1)
  assert.ok(saves.every((c) => c.periodMs === 120_000))
})

test('run: failed saves are counted and printed, the bot keeps running; 3 in a row -> loud warning; a good save resets', async () => {
  const root = installRoot()
  const fail = { ok: false, error: 'ENOSPC: no space left on device', code: 'write', warnings: [] }
  const st = fakeState({ saves: [fail, fail, () => { throw new Error('EIO: drive gone') }, undefined, fail] })
  const timers = fakeTimers()
  const seen = []
  const err = []
  const start = fakeStart({
    during: async () => {
      for (let i = 0; i < 5; i++) { await timers.fire(); seen.push(err.join('\n').split('WARNING:').length - 1) }
    },
  })
  const out = []
  const code = await main(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: 'linux', signals: new EventEmitter(),
    env: { MCMATE_LANG: 'en', MCMATE_TIMEZONE: 'UTC' }, colabState: st.mod, colabStart: start.fn, timers, now: () => new Date('2026-12-18T10:00:00.000Z'),
  })
  assert.equal(code, 0, err.join('\n'))
  // Warning count after each periodic save: none, none, first at the 3rd failure, none added by the good save, none at a single new failure.
  assert.deepEqual(seen, [0, 0, 1, 1, 1])
  const e = err.join('\n')
  assert.match(e, /Save failed \(periodic, write\): ENOSPC: no space left on device\. The bot keeps running/)
  assert.match(e, /Save failed \(periodic, exception\): EIO: drive gone/)
  assert.match(e, /WARNING: 3 saves in a row failed/)
  // 6 saves in total (5 periodic + shutdown), 4 failed.
  assert.match(out.join('\n'), /exit code 0, 2 saves, 4 failed/)
})

test('run: the last save runs after the supervisor ended; a failed last save turns exit 0 into 1, other codes stay', async () => {
  const root = installRoot()
  const events = []
  const st = fakeState({ events })
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: fakeStart({ events, code: 0 }).fn, timers: fakeTimers() })
  assert.equal(r.code, 0)
  assert.equal(events.at(-1), 'save:shutdown')

  const failing = () => fakeState({ saves: [{ ok: false, error: 'EIO', code: 'copy', warnings: [] }] }).mod
  const r1 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: failing(), colabStart: fakeStart({ code: 0 }).fn, timers: fakeTimers() })
  assert.equal(r1.code, 1)
  assert.match(r1.err, /The last save to .* failed: the newest progress is only on this machine/)
  const r3 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: failing(), colabStart: fakeStart({ code: 3 }).fn, timers: fakeTimers() })
  assert.equal(r3.code, 3)

  // A start step that throws still ends with the shutdown save.
  const ev = []
  const thr = fakeState({ events: ev })
  const r4 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: thr.mod, colabStart: async () => { throw new Error('boom') }, timers: fakeTimers() })
  assert.equal(r4.code, 1)
  assert.match(r4.err, /Error: boom/)
  assert.equal(ev.at(-1), 'save:shutdown')
})

test('run: a periodic save still in progress when the supervisor ends is awaited before the shutdown save', async () => {
  const root = installRoot()
  const events = []
  let release
  const slow = (o) => new Promise((r) => { release = () => { events.push('periodic-done'); r({ ok: true, seq: 1, files: 1, bytes: 1, warnings: [] }) } })
  const st = fakeState({ events, saves: [slow] })
  const timers = fakeTimers()
  const start = fakeStart({ events, during: async () => { await timers.fire(); setTimeout(() => release(), 20) } })
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: start.fn, timers })
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(events.slice(-3), ['save:periodic', 'periodic-done', 'save:shutdown'])
  assert.equal(timers.pending, 0)
})

// ---------------------------------------------------------------- run: signals and stdin

/** Fake supervisor child for the real ossStart: exits 0 on SIGTERM/SIGINT and records the signals. */
function supervisorSpawn() {
  const calls = []
  const kills = []
  const spawn = (file, args, opts) => {
    calls.push({ file, args, opts })
    const child = new EventEmitter()
    child.pid = 424242
    child.kill = (sig) => { kills.push(sig); setImmediate(() => child.emit('exit', 0)); return true }
    return child
  }
  return { spawn, calls, kills }
}

function offlineRoot() {
  return installRoot({ config: { version: 1, language: 'en', providers: { ollama: { kind: 'ollama', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1' } }, roles: { player: { provider: 'ollama', model: 'qwen3:8b' } }, server: { host: '127.0.0.1', auth: 'offline', username: 'MateBot' } } })
}

const deadProcs = { isAlive: () => false, processInfo: () => null, sameImage: () => false, listProcesses: async () => [] }

test('run: SIGHUP -> SIGTERM to the supervisor through the existing start path; then the shutdown save', async () => {
  const root = offlineRoot()
  const signals = new EventEmitter()
  const sup = supervisorSpawn()
  const events = []
  const st = fakeState({ events })
  const done = run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), '--max-hours', '1'], {
    env: { ...SYNTHETIC }, colabState: st.mod, spawn: sup.spawn, signals, timers: fakeTimers(), procs: deadProcs,
  })
  for (let i = 0; i < 200 && !sup.calls.length; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(sup.calls.length, 1, 'supervisor was not spawned')
  await flush()
  signals.emit('SIGHUP')
  const r = await done
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(sup.kills, ['SIGTERM'])
  assert.match(r.out, /Hang-up signal: stopping the bot cleanly/)
  assert.deepEqual(sup.calls[0].args.slice(1), ['--sure-dk', '60'])
  assert.equal(events.at(-1), 'save:shutdown')
  // Every listener this run added is gone again.
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) assert.equal(signals.listenerCount(s), 0, s)
  // The supervisor gets its own role's environment: no chat token, no forge token, no login value.
  const env = sup.calls[0].opts.env
  for (const n of ['DISCORD_TOKEN', 'MCMATE_TELEGRAM_TOKEN', DEFAULT_LOGIN_PASSWORD_ENV, 'GH_PAT']) assert.equal(env[n], undefined, n)
})

test('run: SIGTERM is passed on unchanged; --stdin-guard: end of stdin stops the supervisor the same way', async () => {
  for (const mode of ['term', 'stdin']) {
    const root = offlineRoot()
    const signals = new EventEmitter()
    const sup = supervisorSpawn()
    const stdin = new PassThrough()
    const argv = ['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), ...(mode === 'stdin' ? ['--stdin-guard'] : [])]
    const done = run(argv, { colabState: fakeState().mod, spawn: sup.spawn, signals, stdin, timers: fakeTimers(), procs: deadProcs })
    for (let i = 0; i < 200 && !sup.calls.length; i++) await new Promise((r) => setTimeout(r, 5))
    await flush()
    if (mode === 'term') signals.emit('SIGTERM')
    else stdin.end()
    const r = await done
    assert.equal(r.code, 0, `${mode}: ${r.err}`)
    assert.deepEqual(sup.kills, ['SIGTERM'], mode)
    if (mode === 'stdin') {
      assert.match(r.out, /Input closed \(--stdin-guard\)/)
      assert.equal(stdin.listenerCount('end'), 0)
    }
  }
})

test('run: a stop asked before the supervisor listens is delivered as soon as it does', async () => {
  const root = installRoot()
  const signals = new EventEmitter()
  const got = []
  const start = async (ctx) => {
    signals.emit('SIGHUP')
    await flush()
    ctx.signals.on('SIGTERM', () => got.push('SIGTERM'))
    for (let i = 0; i < 3; i++) await flush()
    return 0
  }
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: fakeState().mod, colabStart: start, signals, timers: fakeTimers() })
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(got, ['SIGTERM'])
})

// ---------------------------------------------------------------- run: build and child environments

test('run: build steps when not built; helper environment carries no secret-shaped value; failure stops the run', async () => {
  const root = installRoot({ built: false })
  const calls = []
  const spawn = (file, args, opts) => {
    calls.push({ file, args, opts })
    const child = new EventEmitter()
    if (args.join(' ') === 'run build') {
      fs.mkdirSync(path.join(root, 'packages', 'supervisor', 'dist'), { recursive: true })
      fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'dist', 'index.js'), '// built\n')
    }
    setImmediate(() => child.emit('exit', 0))
    return child
  }
  const start = fakeStart()
  const env = { ...SYNTHETIC, PATH: '/usr/bin', MCMATE_FLOW_MARK: 'kept' }
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { env, spawn, colabState: fakeState().mod, colabStart: start.fn, timers: fakeTimers() })
  assert.equal(r.code, 0, r.err)
  assert.deepEqual(calls.map((c) => [c.file, ...c.args]), BUILD_STEPS.map((s) => ['npm', ...s]))
  for (const c of calls) {
    assert.equal(c.opts.cwd, root)
    const text = JSON.stringify(c.opts.env)
    for (const v of Object.values(SYNTHETIC)) assert.ok(!text.includes(v), `${c.args.join(' ')} got a secret-shaped value`)
    assert.equal(c.opts.env.PATH, '/usr/bin')
    assert.equal(c.opts.env.MCMATE_FLOW_MARK, 'kept')
  }
  assert.equal(start.calls.length, 1)

  // A failing step: exit 1, no further step, not started.
  const root2 = installRoot({ built: false })
  const calls2 = []
  const failing = (file, args, opts) => { calls2.push(args.join(' ')); const c = new EventEmitter(); setImmediate(() => c.emit('exit', args[0] === 'ci' ? 1 : 0)); return c }
  const s2 = fakeStart()
  const r2 = await run(['--root', root2, 'colab', 'run', '--state-dir', path.join(root2, 's')], { spawn: failing, colabState: fakeState().mod, colabStart: s2.fn })
  assert.equal(r2.code, 1)
  assert.deepEqual(calls2, ['run vendor:stack', 'ci --include=dev'])
  assert.match(r2.err, /Build step failed: npm ci --include=dev \(exit code 1/)
  assert.equal(s2.calls.length, 0)

  // --no-build without a build: exit 1, nothing spawned.
  const root3 = installRoot({ built: false })
  const r3 = await run(['--root', root3, 'colab', 'run', '--state-dir', path.join(root3, 's'), '--no-build'], { spawn: () => { throw new Error('must not spawn') }, colabState: fakeState().mod, colabStart: fakeStart().fn })
  assert.equal(r3.code, 1)
  assert.match(r3.err, /not built/)
})

test('source: every spawn in colab.mjs passes an environment; no secret-shaped variable names hold an expression', () => {
  const src = fs.readFileSync(path.join(TOOLS, 'mcmate', 'colab.mjs'), 'utf8').replace(/\r\n/g, '\n')
  const spawns = src.split('\n').filter((l) => /\bspawn(Sync)?\(/.test(l) && !/^\s*(\/\/|\*)/.test(l))
  assert.ok(spawns.length >= 2)
  for (const l of spawns) assert.match(l, /\benv\b/, l)
  assert.doesNotMatch(src, /\b(?:const|let|var)\s+(?:token|secret|password|apiKey)\s*=/)
  assert.doesNotMatch(src, /catch\s*(\(\w*\))?\s*\{\s*\}/)
})

// ---------------------------------------------------------------- run: Microsoft login

test('run: Microsoft account without a token cache -> device code login, then a save with reason login before the start', async () => {
  const root = installRoot({ config: { version: 1, server: { auth: 'microsoft' } } })
  const events = []
  const st = fakeState({ events })
  const start = fakeStart({ events })
  class Authflow {
    constructor(user, cache, options, cb) { this.user = user; this.cache = cache; this.cb = cb }
    async getMinecraftJavaToken() {
      this.cb({ verification_uri: 'https://microsoft.example/link', user_code: 'CODE1', expires_in: 900 })
      fs.writeFileSync(path.join(this.cache, `${msCacheHash(this.user)}_live-cache.json`), '{}')
      return { profile: { name: 'BotName' } }
    }
  }
  const msAuth = { Authflow, Titles: { MinecraftJava: 'java', MinecraftNintendoSwitch: 'switch' } }
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: start.fn, msAuth, timers: fakeTimers() })
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /enter the code CODE1/)
  assert.deepEqual(events, ['probe', 'restore', 'save:login', 'start', 'save:shutdown'])
  // Second run: the cache is there, no login and no login save.
  const ev2 = []
  const r2 = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: fakeState({ events: ev2 }).mod, colabStart: fakeStart({ events: ev2 }).fn, msAuth: { Authflow: class { constructor() { throw new Error('must not log in') } }, Titles: {} }, timers: fakeTimers() })
  assert.equal(r2.code, 0, r2.err)
  assert.deepEqual(ev2, ['probe', 'restore', 'start', 'save:shutdown'])

  // Login that does not finish: exit 1, not started.
  const root3 = installRoot({ config: { version: 1, server: { auth: 'microsoft' } } })
  const s3 = fakeStart()
  const r3 = await run(['--root', root3, 'colab', 'run', '--state-dir', path.join(root3, 's')], { colabState: fakeState().mod, colabStart: s3.fn, msAuth: { Authflow: class { async getMinecraftJavaToken() { return { profile: null } } }, Titles: {} } })
  assert.equal(r3.code, 1)
  assert.match(r3.err, /The Microsoft login did not finish\. Not started/)
  assert.equal(s3.calls.length, 0)
})

// ---------------------------------------------------------------- save / restore / status

test('save: probe, then one manual save with keep from the environment; failure = exit 1; --json prints the result', async () => {
  const root = installRoot()
  const dir = path.join(root, 's')
  const st = fakeState()
  const r = await run(['--root', root, 'colab', 'save'], { env: { [COLAB_ENV.stateDir]: dir, [COLAB_ENV.keep]: '5', MCMATE_TIMEZONE: undefined }, colabState: st.mod })
  assert.equal(r.code, 0, r.err)
  // No MCMATE_TIMEZONE in a terminal: the zone of the newest snapshot is kept, not replaced by none.
  assert.deepEqual(st.calls.map((c) => c.fn), ['probe', 'status', 'save'])
  const save = st.calls[2]
  assert.equal(save.reason, 'manual')
  assert.equal(save.keep, 5)
  assert.equal(save.stateDir, dir)
  assert.equal(save.timezone, 'Europe/Istanbul')
  // A set MCMATE_TIMEZONE wins and the manifest is not read.
  const st2 = fakeState()
  assert.equal((await run(['--root', root, 'colab', 'save', '--state-dir', dir], { env: { MCMATE_TIMEZONE: 'UTC' }, colabState: st2.mod })).code, 0)
  assert.deepEqual(st2.calls.map((c) => c.fn), ['probe', 'save'])
  assert.equal(st2.calls[1].timezone, 'UTC')
  // An unreadable manifest is reported and the save still runs.
  const st3 = fakeState()
  st3.mod.stateStatus = () => { throw new Error('bad manifest') }
  const r3 = await run(['--root', root, 'colab', 'save', '--state-dir', dir], { env: { MCMATE_TIMEZONE: undefined }, colabState: st3.mod })
  assert.equal(r3.code, 0)
  assert.match(r3.err, /colab warning: bad manifest/)
  assert.equal(st3.calls.find((c) => c.fn === 'save').timezone, '')
  assert.match(r.out, /Saved snapshot 1 \(manual, 4 files, 100 bytes\)/)

  const j = await run(['--root', root, 'colab', 'save', '--state-dir', dir, '--json'], { colabState: fakeState().mod })
  assert.equal(j.code, 0)
  assert.equal(JSON.parse(j.out).seq, 1)

  const f = await run(['--root', root, 'colab', 'save', '--state-dir', dir], { colabState: fakeState({ saves: [{ ok: false, error: 'EACCES', code: 'write', warnings: ['foreignSession'] }] }).mod })
  assert.equal(f.code, 1)
  assert.match(f.err, /Save failed \(manual, write\): EACCES/)
  assert.match(f.err, /colab warning: foreignSession/)
  const p = await run(['--root', root, 'colab', 'save', '--state-dir', dir], { colabState: fakeState({ probe: { ok: false, error: 'ENOENT' } }).mod })
  assert.equal(p.code, 1)
  assert.match(p.err, /cannot be written \(ENOENT\)/)
})

test('restore: force flag passed; nothing valid = exit 1; refused while our supervisor runs; --json', async () => {
  const root = installRoot()
  const dir = path.join(root, 's')
  const st = fakeState({ restore: { restored: true, reason: 'ok', seq: 4, files: ['a', 'b'], skippedCorrupt: [], warnings: [] } })
  const r = await run(['--root', root, 'colab', 'restore', '--state-dir', dir, '--force-restore'], { colabState: st.mod })
  assert.equal(r.code, 0, r.err)
  assert.equal(st.calls[0].force, true)
  assert.match(r.out, /Restored snapshot 4 from .* \(2 files\)/)
  const empty = await run(['--root', root, 'colab', 'restore', '--state-dir', dir], { colabState: fakeState().mod })
  assert.equal(empty.code, 0)
  assert.match(empty.out, /No snapshot in .* yet: starting fresh/)
  const newer = await run(['--root', root, 'colab', 'restore', '--state-dir', dir], { colabState: fakeState({ restore: { restored: false, reason: 'local-newer', skippedCorrupt: [], warnings: [] } }).mod })
  assert.equal(newer.code, 0)
  assert.match(newer.out, /nothing restored/)
  const none = await run(['--root', root, 'colab', 'restore', '--state-dir', dir], { colabState: fakeState({ restore: { restored: false, reason: 'no-valid-snapshot', skippedCorrupt: [], warnings: [] } }).mod })
  assert.equal(none.code, 1)
  const j = await run(['--root', root, 'colab', 'restore', '--state-dir', dir, '--json'], { colabState: fakeState({ restore: { restored: false, reason: 'empty', skippedCorrupt: [], warnings: [] } }).mod })
  assert.equal(j.code, 0)
  assert.equal(JSON.parse(j.out).reason, 'empty')

  // A live supervisor of this install (its /health answers with the recorded pid): restore is refused.
  fs.mkdirSync(path.join(root, '.runtime'), { recursive: true })
  fs.writeFileSync(path.join(root, '.runtime', 'mcmate-processes.json'), JSON.stringify({ supervisor: { pid: 4321, image: 'node', script: 'x', port: 47811 } }))
  const live = { isAlive: (pid) => pid === 4321, processInfo: () => ({ name: 'node' }), sameImage: () => true, listProcesses: async () => [] }
  const fetchHealth = async () => ({ ok: true, json: async () => ({ pid: 4321 }) })
  const st2 = fakeState()
  const busy = await run(['--root', root, 'colab', 'restore', '--state-dir', dir], { colabState: st2.mod, procs: live, fetch: fetchHealth })
  assert.equal(busy.code, 1)
  assert.match(busy.err, /The supervisor is running \(pid 4321\)/)
  assert.equal(st2.calls.length, 0)
})

test('status: text lines and --json (the state module result as it is)', async () => {
  const root = installRoot()
  const dir = path.join(root, 's')
  const st = fakeState()
  const r = await run(['--root', root, 'colab', 'status', '--state-dir', dir], { colabState: st.mod })
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /State folder: .* \(writable\)/)
  assert.match(r.out, /Newest snapshot: 2, saved 2026-12-18T10:00:00\.000Z, time zone Europe\/Istanbul, 1 kept/)
  assert.match(r.out, /This machine: last snapshot 2/)
  assert.equal(st.calls[0].stateDir, dir)
  const j = await run(['--root', root, 'colab', 'status', '--state-dir', dir, '--json'], { colabState: fakeState().mod })
  assert.equal(JSON.parse(j.out).manifest.latest, 2)
  const bare = await run(['--root', root, 'colab', 'status', '--state-dir', dir], { colabState: fakeState({ status: { stateDir: dir, writable: false, writeError: 'state folder does not exist', manifest: null, local: null, snapshots: [], warnings: ['manifestMissing: x'] } }).mod })
  assert.match(bare.out, /\(NOT writable\)/)
  assert.match(bare.out, /cannot write: state folder does not exist/)
  assert.match(bare.err, /colab warning: manifestMissing: x/)
  assert.match(bare.out, /No snapshot manifest/)
  assert.match(bare.out, /nothing restored or saved yet/)
  // Turkish output uses the same keys.
  const tr = await run(['--lang', 'tr', '--root', root, 'colab', 'status', '--state-dir', dir], { colabState: fakeState().mod })
  assert.match(tr.out, /Durum klasörü: .* \(yazılabilir\)/)
})

test('help: colab lists its subcommands and flags', async () => {
  const r = await run(['colab', '--help'])
  assert.equal(r.code, 0)
  assert.match(r.out, /mcmate colab <run\|save\|restore\|status\|remote>/)
  for (const f of ['--state-dir DIR', '--save-min N', '--max-hours H', '--stdin-guard']) assert.ok(r.out.includes(f), f)
})

// ---------------------------------------------------------------- smoke with the real state module

const REAL_STATE = path.join(TOOLS, 'mcmate', 'colab-state.mjs')

test('smoke: the real colab-state module saves and restores through the CLI', async (t) => {
  if (!fs.existsSync(REAL_STATE)) return t.skip('tools/mcmate/colab-state.mjs is not in this build yet (written by another part of Görev 27)')
  const src = installRoot({ config: { version: 1, server: { auth: 'offline' } } })
  fs.mkdirSync(path.join(src, 'data'), { recursive: true })
  const ledger = JSON.stringify({ version: 1, days: { '2026-12-18': { player: 0.5, advisor: 0 } }, months: { '2026-12': { player: 0.5, advisor: 0 } } })
  fs.writeFileSync(path.join(src, 'data', 'spend-ledger.json'), ledger)
  const dir = path.join(tmp(), 'state')
  const s = await run(['--root', src, 'colab', 'save', '--state-dir', dir])
  assert.equal(s.code, 0, s.err)
  const st = await run(['--root', src, 'colab', 'status', '--state-dir', dir, '--json'])
  assert.equal(st.code, 0, st.err)
  assert.ok(JSON.parse(st.out).manifest, st.out)

  const dst = installRoot({ config: null })
  const r = await run(['--root', dst, 'colab', 'restore', '--state-dir', dir])
  assert.equal(r.code, 0, r.err)
  assert.equal(fs.readFileSync(path.join(dst, 'data', 'spend-ledger.json'), 'utf8'), ledger)
  assert.ok(fs.existsSync(path.join(dst, 'config.json')))

  // run with a fake start on the restored install: the shutdown save lands in the same folder.
  const start = fakeStart()
  const run1 = await run(['--root', dst, 'colab', 'run', '--state-dir', dir], { colabStart: start.fn, timers: fakeTimers() })
  assert.equal(run1.code, 0, run1.err)
  assert.equal(start.calls.length, 1)
  assert.match(run1.out, /Colab run ended: exit code 0, 1 saves, 0 failed/)
})
