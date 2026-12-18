// Görev 29 Z03: the CLI resolved the config path (and the language read from it) once, before `colab run` restored
// the snapshot. A restored config.local.json was then not seen on the first run: the supervisor got config.json (other
// budget, other server) or, on a fresh machine, the run stopped with "no config file". The path is resolved again
// after the restore; --config and MCMATE_CONFIG keep their priority.
// No network, no real supervisor, no real npm: the state module, spawn, signals and timers are fakes. Temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { main } from '../cli.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g29-cfg-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })
const flush = () => new Promise((r) => setImmediate(r))

/** Open-source layout, built, without any config file (a fresh clone on a new machine). */
function freshRoot() {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'packages', 'supervisor', 'dist'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'dist', 'index.js'), '// fake supervisor\n')
  return root
}

const cfg = (host, dailyUsd, extra = {}) => ({
  version: 1, language: 'en',
  providers: { ollama: { kind: 'ollama', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1' } },
  roles: { player: { provider: 'ollama', model: 'qwen3:8b' } },
  server: { host, auth: 'offline', username: 'MateBot' },
  budgets: { dailyUsd },
  ...extra,
})

/** Fake state module whose restore writes `files` (relative path -> JSON) into the root, like a real restore. */
function restoringState(files) {
  const calls = []
  const mod = {
    DEFAULT_KEEP: 3,
    probeStateDir() { calls.push({ fn: 'probe' }); return { ok: true } },
    async saveSnapshot(o) { calls.push({ fn: 'save', ...o }); return { ok: true, seq: 2, files: 1, bytes: 1, warnings: [] } },
    async restoreSnapshot(o) {
      calls.push({ fn: 'restore', ...o })
      for (const [rel, body] of Object.entries(files)) {
        const f = path.join(o.root, rel)
        fs.mkdirSync(path.dirname(f), { recursive: true })
        fs.writeFileSync(f, JSON.stringify(body))
      }
      return { restored: true, reason: 'ok', seq: 1, files: Object.keys(files).length, skippedCorrupt: [], warnings: [], timezone: 'Europe/Istanbul' }
    },
    stateStatus() { return {} },
  }
  return { mod, calls }
}

/** Fake start step: records the config file it was given and what that file says. */
function recordingStart() {
  const seen = []
  const fn = async (ctx) => {
    const c = JSON.parse(fs.readFileSync(ctx.configFile, 'utf8'))
    seen.push({ configFile: ctx.configFile, host: c.server?.host, dailyUsd: c.budgets?.dailyUsd, lang: ctx.t.lang })
    return 0
  }
  return { fn, seen }
}

function fakeTimers() {
  return { setTimeout: () => 1, clearTimeout: () => {} }
}

async function run(argv, io = {}) {
  const out = [], err = []
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: 'linux',
    portCheck: async () => true, now: () => new Date('2026-12-18T10:00:00.000Z'), signals: new EventEmitter(), timers: fakeTimers(), ...io,
    env: Object.fromEntries(Object.entries({ MCMATE_LANG: 'en', MCMATE_TIMEZONE: 'Europe/Istanbul', ...(io.env ?? {}) }).filter(([, v]) => v !== undefined)),
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

test('Z03: only config.local.json comes back -> the first run uses it (budget and server), no "no config file" stop', async () => {
  const root = freshRoot()
  const st = restoringState({ 'config.local.json': cfg('local.example', 2) })
  const start = recordingStart()
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: start.fn })
  assert.equal(r.code, 0, r.err)
  assert.equal(start.seen.length, 1)
  assert.equal(start.seen[0].configFile, path.join(root, 'config.local.json'))
  assert.equal(start.seen[0].host, 'local.example')
  assert.equal(start.seen[0].dailyUsd, 2)
})

test('Z03: only config.local.json comes back and --answers is given -> the answers are not used, no config.json is written', async () => {
  const root = freshRoot()
  const answers = path.join(root, 'answers.json')
  fs.writeFileSync(answers, JSON.stringify({ language: 'en', providers: [{ preset: 'ollama' }], roles: { player: { provider: 'ollama', model: 'qwen3:8b' } }, server: { host: '127.0.0.1', auth: 'offline', username: 'Other' }, owner: { minecraftName: 'OwnerMc' } }))
  const st = restoringState({ 'config.local.json': cfg('local.example', 2) })
  const start = recordingStart()
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), '--answers', answers], { colabState: st.mod, colabStart: start.fn })
  assert.equal(r.code, 0, r.err)
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false, 'setup must not write a config.json next to the restored local one')
  assert.equal(start.seen[0].host, 'local.example')
})

test('Z03: config.json and config.local.json come back together -> config.local.json wins on the first run', async () => {
  for (const preexisting of [false, true]) {
    const root = freshRoot()
    // A config.json already on disk before the restore (e.g. from a template) must not pin the old choice either.
    if (preexisting) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(cfg('template.example', 50)))
    const st = restoringState({ 'config.json': cfg('base.example', 9), 'config.local.json': cfg('local.example', 2) })
    const start = recordingStart()
    const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: start.fn })
    assert.equal(r.code, 0, r.err)
    assert.equal(start.seen[0].configFile, path.join(root, 'config.local.json'), `preexisting=${preexisting}`)
    assert.equal(start.seen[0].host, 'local.example')
    assert.equal(start.seen[0].dailyUsd, 2)
  }
})

test('Z03: --config and MCMATE_CONFIG keep their priority over a restored config.local.json', async () => {
  // --config
  const root = freshRoot()
  const custom = path.join(root, 'custom.json')
  const st = restoringState({ 'config.local.json': cfg('local.example', 2), 'custom.json': cfg('custom.example', 4) })
  const start = recordingStart()
  const r = await run(['--root', root, '--config', custom, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, colabStart: start.fn })
  assert.equal(r.code, 0, r.err)
  assert.equal(start.seen[0].configFile, custom)
  assert.equal(start.seen[0].host, 'custom.example')
  assert.equal(start.seen[0].dailyUsd, 4)
  // The state module only knows MCMATE_CONFIG: --config is passed to it that way, so the same file is saved/restored.
  for (const c of st.calls.filter((x) => x.fn === 'restore' || x.fn === 'save')) assert.equal(c.env.MCMATE_CONFIG, custom, c.fn)

  // MCMATE_CONFIG (relative to the root, as resolveConfigPath reads it)
  const root2 = freshRoot()
  const st2 = restoringState({ 'config.local.json': cfg('local.example', 2), 'env.json': cfg('env.example', 6) })
  const start2 = recordingStart()
  const r2 = await run(['--root', root2, 'colab', 'run', '--state-dir', path.join(root2, 's')], { env: { MCMATE_CONFIG: 'env.json' }, colabState: st2.mod, colabStart: start2.fn })
  assert.equal(r2.code, 0, r2.err)
  assert.equal(start2.seen[0].configFile, path.join(root2, 'env.json'))
  assert.equal(start2.seen[0].host, 'env.example')

  // --config wins over MCMATE_CONFIG.
  const root3 = freshRoot()
  const custom3 = path.join(root3, 'flag.json')
  const st3 = restoringState({ 'env.json': cfg('env.example', 6), 'flag.json': cfg('flag.example', 7) })
  const start3 = recordingStart()
  const r3 = await run(['--root', root3, '--config', custom3, 'colab', 'run', '--state-dir', path.join(root3, 's')], { env: { MCMATE_CONFIG: 'env.json' }, colabState: st3.mod, colabStart: start3.fn })
  assert.equal(r3.code, 0, r3.err)
  assert.equal(start3.seen[0].host, 'flag.example')
  for (const c of st3.calls.filter((x) => x.fn === 'restore' || x.fn === 'save')) assert.equal(c.env.MCMATE_CONFIG, custom3, c.fn)
})

test('Z03 class: the language of a restored config is used after the restore (no --lang, no MCMATE_LANG)', async () => {
  // Pick the language the machine would NOT choose by itself, so the test proves the restored file was read.
  let sys = ''
  try { sys = Intl.DateTimeFormat().resolvedOptions().locale } catch {}
  const restoredLang = String(sys).toLowerCase().startsWith('tr') ? 'en' : 'tr'
  const root = freshRoot()
  const st = restoringState({ 'config.local.json': cfg('local.example', 2, { language: restoredLang }) })
  const start = recordingStart()
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { env: { MCMATE_LANG: undefined }, colabState: st.mod, colabStart: start.fn })
  assert.equal(r.code, 0, r.err)
  assert.equal(start.seen[0].lang, restoredLang)
  assert.match(r.out, restoredLang === 'tr' ? /Colab çalışması bitti|Colab/ : /Colab run ended/)
  // An explicit --lang still wins.
  const root2 = freshRoot()
  const other = restoredLang === 'tr' ? 'en' : 'tr'
  const start2 = recordingStart()
  const r2 = await run(['--lang', other, '--root', root2, 'colab', 'run', '--state-dir', path.join(root2, 's')], { env: { MCMATE_LANG: undefined }, colabState: restoringState({ 'config.local.json': cfg('local.example', 2, { language: restoredLang }) }).mod, colabStart: start2.fn })
  assert.equal(r2.code, 0, r2.err)
  assert.equal(start2.seen[0].lang, other)
})

test('Z03: the real start step hands the supervisor the restored config.local.json (MCMATE_CONFIG in its environment)', async () => {
  const root = freshRoot()
  const st = restoringState({ 'config.json': cfg('base.example', 9), 'config.local.json': cfg('127.0.0.1', 2) })
  const signals = new EventEmitter()
  const calls = []
  const spawn = (file, args, opts) => {
    calls.push({ file, args, opts })
    const child = new EventEmitter()
    child.pid = 424243
    child.kill = () => { setImmediate(() => child.emit('exit', 0)); return true }
    return child
  }
  const procs = { isAlive: () => false, processInfo: () => null, sameImage: () => false, listProcesses: async () => [] }
  const done = run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's')], { colabState: st.mod, spawn, signals, procs })
  for (let i = 0; i < 200 && !calls.length; i++) await new Promise((r) => setTimeout(r, 5))
  assert.equal(calls.length, 1, 'supervisor was not spawned')
  await flush()
  signals.emit('SIGTERM')
  const r = await done
  assert.equal(r.code, 0, r.err)
  assert.equal(calls[0].opts.env.MCMATE_CONFIG, path.join(root, 'config.local.json'))
})
