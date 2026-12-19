// Task 28: Minecraft knowledge library, mcmate CLI side (knowledge.mjs, doctor lines, setup/knowledge commands,
// colab state, locales). Temp folders and hand-written fakes only; no network, nothing real is spawned.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { COMMANDS, main } from '../cli.mjs'
import { parseCommandArgs } from '../cli-args.mjs'
import {
  DEFAULT_KNOWLEDGE_VERSION, KNOWLEDGE_STALE_DAYS, knowledgeDirFor, knowledgeCliFor, knowledgeVersion, knowledgeStatus, runKnowledgeCli,
} from '../mcmate/knowledge.mjs'
import { knowledgeChecks, runDoctor } from '../mcmate/doctor.mjs'
import { statePlan } from '../mcmate/colab-state.mjs'
import { ROOT } from './layout.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const FIX = path.join(ROOT, 'tools', 'test', 'fixtures', 'mcmate')
const LOCALES = path.join(ROOT, 'locales')
const DAY = 86_400_000
const NOW = Date.parse('2026-12-18T12:00:00.000Z')
const isoAgo = (days) => new Date(NOW - days * DAY).toISOString()

function tmp(t, tag = 'g28') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `mcmate-${tag}-`))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}
function put(root, rel, content) {
  const f = path.join(root, ...rel.split('/'))
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
  return f
}
/** Hand-written fake library (invented content). */
function fakeLibrary(root, { version = '26.3', gameAge = 5, wikiAge = 5, pages = 2 } = {}) {
  const dir = path.join(root, 'data', 'knowledge')
  put(dir, `game/${version}/manifest.json`, JSON.stringify({ source: 'fake-source', generatedAt: isoAgo(gameAge), files: 7 }))
  put(dir, 'wiki-pack.json', JSON.stringify({ updatedAt: isoAgo(wikiAge) }))
  for (let i = 0; i < pages; i++) put(dir, `wiki/page${i}.md`, `# Page ${i}\nInvented text.\n`)
  return dir
}
async function run(argv, io = {}) {
  const out = [], err = []
  const code = await main(argv, {
    env: { MCMATE_LANG: 'en', ...(io.env ?? {}) },
    out: (s) => out.push(s), err: (s) => err.push(s),
    interactive: false,
    spawnSync: () => ({ status: 0 }),
    runCommand: () => { throw new Error('service manager must not run in tests') },
    now: () => new Date(NOW),
    ...io,
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

// ---------------------------------------------------------------- knowledge.mjs

test('constants', () => {
  assert.equal(DEFAULT_KNOWLEDGE_VERSION, '26.3')
  assert.equal(KNOWLEDGE_STALE_DAYS, 90)
})

test('knowledgeDirFor: default, relative and absolute MCMATE_KNOWLEDGE_DIR', (t) => {
  const root = tmp(t)
  assert.equal(knowledgeDirFor(root, {}), path.join(root, 'data', 'knowledge'))
  assert.equal(knowledgeDirFor(root, { MCMATE_KNOWLEDGE_DIR: '   ' }), path.join(root, 'data', 'knowledge'))
  assert.equal(knowledgeDirFor(root, { MCMATE_KNOWLEDGE_DIR: 'lib/kb' }), path.resolve(root, 'lib', 'kb'))
  const abs = path.join(tmp(t), 'abs-kb')
  assert.equal(knowledgeDirFor(root, { MCMATE_KNOWLEDGE_DIR: abs }), abs)
})

test('knowledgeCliFor: private layout vs open-source layout', (t) => {
  const priv = tmp(t)
  fs.mkdirSync(path.join(priv, 'minecraft-agent-mcp'))
  assert.equal(knowledgeCliFor(priv), path.join(priv, 'minecraft-agent-mcp', 'dist', 'knowledge', 'cli.js'))
  const oss = tmp(t)
  fs.mkdirSync(path.join(oss, 'packages', 'mcp'), { recursive: true })
  assert.equal(knowledgeCliFor(oss), path.join(oss, 'packages', 'mcp', 'dist', 'knowledge', 'cli.js'))
})

test('knowledgeVersion: flag > config.server.version > default', () => {
  assert.deepEqual(knowledgeVersion({ server: { version: '1.21.4' } }, ' 26.2 '), { version: '26.2', from: 'flag' })
  assert.deepEqual(knowledgeVersion({ server: { version: '1.21.4' } }), { version: '1.21.4', from: 'config' })
  assert.deepEqual(knowledgeVersion({ server: { version: 'auto' } }), { version: '26.3', from: 'default' })
  assert.deepEqual(knowledgeVersion({ server: {} }, ''), { version: '26.3', from: 'default' })
  assert.deepEqual(knowledgeVersion(null, undefined), { version: '26.3', from: 'default' })
})

test('knowledgeStatus: empty dir and missing dir never throw', (t) => {
  const root = tmp(t)
  const missing = knowledgeStatus(root, {}, NOW)
  assert.deepEqual(missing, { dir: path.join(root, 'data', 'knowledge'), game: [], wiki: null, notes: 0 })
  fs.mkdirSync(path.join(root, 'data', 'knowledge'), { recursive: true })
  const empty = knowledgeStatus(root, {}, NOW)
  assert.deepEqual(empty.game, [])
  assert.equal(empty.wiki, null)
})

test('knowledgeStatus: reads a handwritten tree with ages; skips unreadable manifests and dot folders', (t) => {
  const root = tmp(t)
  const dir = fakeLibrary(root, { gameAge: 10, wikiAge: 3, pages: 2 })
  put(dir, 'wiki/readme.txt', 'not a page')
  put(dir, 'notes/n1.md', 'web note')
  put(dir, 'game/26.2/manifest.json', '{ broken json')
  put(dir, 'game/.tmp/manifest.json', JSON.stringify({ source: 'x', generatedAt: isoAgo(1), files: 1 }))
  const st = knowledgeStatus(root, {}, NOW)
  assert.equal(st.dir, dir)
  assert.deepEqual(st.game, [{ version: '26.3', source: 'fake-source', generatedAt: isoAgo(10), ageDays: 10, files: 7 }])
  assert.deepEqual(st.wiki, { pages: 2, updatedAt: isoAgo(3), ageDays: 3 })
  assert.equal(st.notes, 1)
})

test('knowledgeStatus: MCMATE_KNOWLEDGE_DIR is honoured; bad dates give null age', (t) => {
  const root = tmp(t)
  put(root, 'kb/game/26.3/manifest.json', JSON.stringify({ source: 's', generatedAt: 'not a date', files: 1 }))
  const st = knowledgeStatus(root, { MCMATE_KNOWLEDGE_DIR: 'kb' }, NOW)
  assert.equal(st.dir, path.join(root, 'kb'))
  assert.equal(st.game[0].ageDays, null)
  assert.equal(st.wiki, null)
})

// ---------------------------------------------------------------- doctor

test('knowledgeChecks: warn when nothing is installed', (t) => {
  const root = tmp(t)
  const c = knowledgeChecks({ root, env: {}, cfg: null, now: NOW })
  assert.deepEqual(c.map((x) => [x.id, x.level, x.key]), [
    ['knowledge.game', 'warn', 'doctor.knowledge.gameMissing'],
    ['knowledge.wiki', 'warn', 'doctor.knowledge.wikiMissing'],
  ])
  assert.equal(c[0].vars.version, '26.3')
})

test('knowledgeChecks: the configured server version is the one looked for', (t) => {
  const root = tmp(t)
  fakeLibrary(root, { version: '26.3' })
  const c = knowledgeChecks({ root, env: {}, cfg: { server: { version: '1.21.4' } }, now: NOW })
  assert.equal(c[0].level, 'warn')
  assert.equal(c[0].key, 'doctor.knowledge.gameMissing')
  assert.equal(c[0].vars.version, '1.21.4')
  assert.equal(c[0].vars.installed, '26.3')
})

test('knowledgeChecks: fresh is ok, older than 90 days warns (90 is still ok)', (t) => {
  const fresh = tmp(t)
  fakeLibrary(fresh, { gameAge: 5, wikiAge: 5 })
  const ok = knowledgeChecks({ root: fresh, env: {}, cfg: null, now: NOW })
  assert.deepEqual(ok.map((x) => [x.level, x.key]), [['ok', 'doctor.knowledge.game'], ['ok', 'doctor.knowledge.wiki']])
  assert.equal(ok[1].vars.pages, 2)

  const edge = tmp(t)
  fakeLibrary(edge, { gameAge: 90, wikiAge: 90 })
  assert.deepEqual(knowledgeChecks({ root: edge, env: {}, cfg: null, now: NOW }).map((x) => x.level), ['ok', 'ok'])

  const old = tmp(t)
  fakeLibrary(old, { gameAge: 91, wikiAge: 120 })
  assert.deepEqual(knowledgeChecks({ root: old, env: {}, cfg: null, now: NOW }).map((x) => [x.level, x.key]), [['warn', 'doctor.knowledge.gameOld'], ['warn', 'doctor.knowledge.wikiOld']])

  const mixed = tmp(t)
  fakeLibrary(mixed, { gameAge: 1, wikiAge: 200 })
  assert.deepEqual(knowledgeChecks({ root: mixed, env: {}, cfg: null, now: NOW }).map((x) => x.level), ['ok', 'warn'])
})

test('knowledgeChecks: a wiki pack without pages counts as missing', (t) => {
  const root = tmp(t)
  put(root, 'data/knowledge/wiki-pack.json', JSON.stringify({ updatedAt: isoAgo(1) }))
  const c = knowledgeChecks({ root, env: {}, cfg: null, now: NOW })
  assert.equal(c[1].key, 'doctor.knowledge.wikiMissing')
})

async function doctorIds(root, env) {
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1 }))
  const report = await runDoctor({ root, configFile, env, quick: true, portCheck: async () => true, nodeVersion: '24.17.0', voiceCheck: () => null, harnessCheck: () => ({ found: true, version: '1.0.0' }) })
  return report.checks
}

test('runDoctor: knowledge lines present, never fail the report; MCMATE_DOCTOR_KNOWLEDGE=0 omits them', async (t) => {
  const root = tmp(t)
  const on = await doctorIds(root, {})
  const lines = on.filter((c) => c.id.startsWith('knowledge.'))
  assert.deepEqual(lines.map((c) => c.id).sort(), ['knowledge.game', 'knowledge.wiki'])
  assert.ok(lines.every((c) => c.level === 'warn'))
  const off = await doctorIds(root, { MCMATE_DOCTOR_KNOWLEDGE: '0' })
  assert.equal(off.filter((c) => c.id.startsWith('knowledge.')).length, 0)
})

// ---------------------------------------------------------------- runKnowledgeCli

function fakeSpawn(record, { code = 0, stdout = '', stderr = '' } = {}) {
  return (file, args, opts) => {
    record.push({ file, args, opts })
    const child = new EventEmitter()
    child.stdout = new EventEmitter()
    child.stderr = new EventEmitter()
    setImmediate(() => {
      if (stdout) child.stdout.emit('data', Buffer.from(stdout))
      child.stdout.emit('end')
      if (stderr) child.stderr.emit('data', Buffer.from(stderr))
      child.stderr.emit('end')
      child.emit('close', code)
    })
    return child
  }
}
function builtRoot(t) {
  const root = tmp(t)
  put(root, 'minecraft-agent-mcp/dist/knowledge/cli.js', '// fake')
  return root
}

test('runKnowledgeCli: not built returns skipped without spawning', async (t) => {
  const root = tmp(t)
  fs.mkdirSync(path.join(root, 'minecraft-agent-mcp'))
  const calls = []
  const r = await runKnowledgeCli(root, ['update'], { spawnImpl: fakeSpawn(calls) })
  assert.equal(r.skipped, 'notBuilt')
  assert.equal(r.code, 1)
  assert.equal(r.cli, knowledgeCliFor(root))
  assert.equal(calls.length, 0)
})

test('runKnowledgeCli: args pass through, output lines are split, secrets are not inherited', async (t) => {
  const root = builtRoot(t)
  const calls = []
  const lines = []
  const env = {
    PATH: process.env.PATH ?? '', SystemRoot: process.env.SystemRoot ?? '', HOME: os.homedir(),
    ANTHROPIC_API_KEY: 'sk-fake-1', OPENAI_API_KEY: 'sk-fake-2', DISCORD_TOKEN: 'fake-3', GITHUB_TOKEN: 'fake-4', MCMATE_LOGIN_PASSWORD: 'fake-5',
  }
  const r = await runKnowledgeCli(root, ['update', '--version', '26.3', '--skip-wiki'], {
    env, platform: process.platform, execPath: 'node-fake',
    spawnImpl: fakeSpawn(calls, { stdout: 'one\r\ntwo\npart', stderr: 'bad\n' }),
    onLine: (s, l) => lines.push([s, l]),
  })
  assert.equal(r.code, 0)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].file, 'node-fake')
  assert.deepEqual(calls[0].args, [knowledgeCliFor(root), 'update', '--version', '26.3', '--skip-wiki'])
  assert.equal(calls[0].opts.cwd, root)
  for (const k of ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'DISCORD_TOKEN', 'GITHUB_TOKEN', 'MCMATE_LOGIN_PASSWORD']) assert.equal(calls[0].opts.env[k], undefined, k)
  assert.ok(!JSON.stringify(calls[0].opts.env).includes('fake-'), 'no secret value anywhere in the child env')
  assert.deepEqual(lines.filter(([s]) => s === 'out').map(([, l]) => l), ['one', 'two', 'part'])
  assert.deepEqual(lines.filter(([s]) => s === 'err').map(([, l]) => l), ['bad'])
})

test('runKnowledgeCli: MCMATE_KNOWLEDGE_DIR reaches the child as an absolute path; non-zero exit and spawn error reported', async (t) => {
  const root = builtRoot(t)
  const calls = []
  const r = await runKnowledgeCli(root, ['status'], { env: { MCMATE_KNOWLEDGE_DIR: 'kb', PATH: process.env.PATH ?? '' }, spawnImpl: fakeSpawn(calls, { code: 3 }) })
  assert.equal(r.code, 3)
  assert.equal(calls[0].opts.env.MCMATE_KNOWLEDGE_DIR, path.resolve(root, 'kb'))
  const failing = () => {
    const c = new EventEmitter(); c.stdout = new EventEmitter(); c.stderr = new EventEmitter()
    setImmediate(() => c.emit('error', new Error('spawn boom')))
    return c
  }
  const e = await runKnowledgeCli(root, ['x'], { env: {}, spawnImpl: failing })
  assert.equal(e.code, 1)
  assert.equal(e.error, 'spawn boom')
})

// ---------------------------------------------------------------- CLI args

test('parse: knowledge update flags, status, json; unknown flag and sub rejected', async () => {
  const p = parseCommandArgs('knowledge', ['update', '--version', '26.3', '--game', 'mcmeta', '--skip-wiki'])
  assert.deepEqual(p.positionals, ['update'])
  assert.deepEqual(p.flags, { '--version': '26.3', '--game': 'mcmeta', '--skip-wiki': true })
  assert.deepEqual(parseCommandArgs('knowledge', ['status', '--json']).flags, { '--json': true })
  assert.deepEqual(parseCommandArgs('knowledge', ['update', '--java=/x/java', '--force']).flags, { '--java': '/x/java', '--force': true })
  assert.throws(() => parseCommandArgs('knowledge', ['--bogus']), /./)
  assert.deepEqual(COMMANDS.knowledge.subs, ['update', 'status'])
  assert.equal(COMMANDS.setup.flags['--skip-knowledge'], null)
  assert.deepEqual(parseCommandArgs('setup', ['--skip-knowledge']).flags, { '--skip-knowledge': true })

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g28-sub-'))
  try {
    const r = await run(['--root', root, 'knowledge', 'frobnicate'], { knowledgeRun: () => { throw new Error('must not run') } })
    assert.equal(r.code, 2)
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

// ---------------------------------------------------------------- commands

test('knowledge status: text and --json output', async (t) => {
  const root = tmp(t)
  const empty = await run(['--root', root, 'knowledge', 'status'])
  assert.equal(empty.code, 0, empty.err)
  assert.match(empty.out, /Game data: none/)
  assert.match(empty.out, /Wiki: no pages/)
  fakeLibrary(root, { gameAge: 4, wikiAge: 2, pages: 3 })
  const r = await run(['--root', root, 'knowledge', 'status'])
  assert.match(r.out, /Game data 26\.3: fake-source, 7 files, 4 days old/)
  assert.match(r.out, /Wiki: 3 pages, 0 web notes, updated 2 days ago/)
  const j = await run(['--root', root, 'knowledge', 'status', '--json'])
  const st = JSON.parse(j.out)
  assert.equal(st.wiki.pages, 3)
  assert.equal(st.game[0].ageDays, 4)
  // `mcmate knowledge` alone means status
  assert.match((await run(['--root', root, 'knowledge'])).out, /Library:/)
})

test('knowledge update: version precedence and flags reach the runner; failure exit codes', async (t) => {
  const root = tmp(t)
  const calls = []
  const knowledgeRun = async (args, o) => { calls.push({ args, o }); return { code: 0 } }
  const a = await run(['--root', root, 'knowledge', 'update', '--version', '26.3', '--game', 'mcmeta', '--skip-wiki', '--force', '--json'], { knowledgeRun })
  assert.equal(a.code, 0, a.err)
  assert.deepEqual(calls[0].args, ['update', '--version', '26.3', '--game', 'mcmeta', '--skip-wiki', '--force', '--json'])
  assert.doesNotMatch(a.out, /No server version/)
  // no config, no flag: default version, said
  const b = await run(['--root', root, 'knowledge', 'update'], { knowledgeRun })
  assert.deepEqual(calls[1].args, ['update', '--version', '26.3'])
  assert.match(b.out, /using Minecraft 26\.3/)
  // config version wins over the default
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ version: 1, server: { host: '127.0.0.1', port: 25565, version: '1.21.4' } }))
  const c = await run(['--root', root, 'knowledge', 'update'], { knowledgeRun })
  assert.deepEqual(calls[2].args, ['update', '--version', '1.21.4'])
  assert.equal(c.code, 0)
  // --java resolves to an absolute path
  await run(['--root', root, 'knowledge', 'update', '--java', 'jdk/bin/java'], { knowledgeRun })
  assert.ok(path.isAbsolute(calls[3].args[calls[3].args.indexOf('--java') + 1]))
  // failures
  assert.equal((await run(['--root', root, 'knowledge', 'update'], { knowledgeRun: async () => ({ code: 4 }) })).code, 1)
  const nb = await run(['--root', root, 'knowledge', 'update'], { knowledgeRun: async () => ({ code: 1, skipped: 'notBuilt', cli: '/fake/cli.js' }) })
  assert.equal(nb.code, 1)
  assert.match(nb.err, /not built|not downloaded/i)
  assert.match(nb.err, /\/fake\/cli\.js/)
})

function setupAnswers(t, version) {
  const base = JSON.parse(fs.readFileSync(path.join(FIX, 'answers.json'), 'utf8'))
  if (version) base.server = { ...(base.server ?? {}), version }
  const f = path.join(tmp(t, 'g28-ans'), 'answers.json')
  fs.writeFileSync(f, JSON.stringify(base))
  return f
}

test('setup --skip-knowledge: prints the skipped line and never calls the runner', async (t) => {
  const root = tmp(t)
  let called = 0
  const r = await run(['--root', root, 'setup', '--answers', path.join(FIX, 'answers.json'), '--skip-knowledge'], { knowledgeRun: async () => { called++; return { code: 0 } } })
  assert.equal(r.code, 0, r.err)
  assert.equal(called, 0)
  assert.match(r.out, /Minecraft knowledge pack/)
  assert.match(r.out, /knowledge pack skipped; later: (npx )?mcmate knowledge update/)
})

test('setup without the flag: runs the knowledge update once with the config version', async (t) => {
  const root = tmp(t)
  const calls = []
  const r = await run(['--root', root, 'setup', '--answers', setupAnswers(t, '1.21.4')], {
    knowledgeRun: async (args, o) => { calls.push(args); o.onLine('out', 'downloading'); return { code: 0 } },
  })
  assert.equal(r.code, 0, r.err)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ['update', '--version', JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8')).server.version])
  assert.match(r.out, /  downloading/)
  assert.doesNotMatch(r.out, /skipped/)
  assert.ok(fs.existsSync(path.join(root, 'config.json')))
})

test('setup: a failing or not-built knowledge download is reported but setup succeeds', async (t) => {
  const root = tmp(t)
  const failed = await run(['--root', root, 'setup', '--answers', path.join(FIX, 'answers.json')], { knowledgeRun: async () => ({ code: 5 }) })
  assert.equal(failed.code, 0, failed.err)
  assert.match(failed.out, /Knowledge pack incomplete/)
  assert.match(failed.out, /mcmate knowledge update/)
  const root2 = tmp(t)
  const nb = await run(['--root', root2, 'setup', '--answers', path.join(FIX, 'answers.json')], { knowledgeRun: async () => ({ code: 1, skipped: 'notBuilt', cli: '/fake/cli.js' }) })
  assert.equal(nb.code, 0, nb.err)
  assert.match(nb.out, /\/fake\/cli\.js/)
})

// ---------------------------------------------------------------- colab state

test('colab statePlan includes the knowledge library, respecting MCMATE_KNOWLEDGE_DIR', (t) => {
  const root = tmp(t)
  fs.mkdirSync(path.join(root, 'minecraft-agent-mcp'))
  put(root, 'data/knowledge/wiki/a.md', 'invented')
  put(root, 'data/knowledge/game/26.3/manifest.json', '{}')
  const files = (plan) => plan.items.map((i) => i.rel)
  const def = statePlan({ root, env: {} })
  assert.ok(files(def).includes('data/knowledge/wiki/a.md'), JSON.stringify(files(def)))
  assert.ok(files(def).includes('data/knowledge/game/26.3/manifest.json'))

  put(root, 'kb2/wiki/b.md', 'invented')
  const moved = statePlan({ root, env: { MCMATE_KNOWLEDGE_DIR: 'kb2' } })
  assert.ok(files(moved).includes('kb2/wiki/b.md'))
  assert.ok(!files(moved).includes('data/knowledge/wiki/a.md'))

  const outside = tmp(t)
  put(outside, 'wiki/c.md', 'invented')
  const out = statePlan({ root, env: { MCMATE_KNOWLEDGE_DIR: outside } })
  assert.ok(!files(out).some((r) => r.endsWith('c.md')))
  assert.ok(out.skipped.some((s) => s.reason === 'outside-root'))
})

// ---------------------------------------------------------------- locales

test('locales: every key the knowledge code uses exists in en and tr, with the same placeholders', (t) => {
  const en = JSON.parse(fs.readFileSync(path.join(LOCALES, 'en.json'), 'utf8'))
  const tr = JSON.parse(fs.readFileSync(path.join(LOCALES, 'tr.json'), 'utf8'))
  const need = new Set()
  for (const f of ['cli-commands.mjs', 'mcmate/doctor.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, 'tools', f), 'utf8')
    for (const m of src.matchAll(/['"`]((?:knowledge\.(?:versionDefault|notBuilt|failed|status[\w.]*)|setup\.downloads\.[\w.]+|doctor\.knowledge\.[\w.]+))['"`]/g)) need.add(m[1])
  }
  need.add('help.knowledge'); need.add('flag.setup.skip-knowledge')
  for (const s of COMMANDS.knowledge.subs) need.add(`help.knowledge.${s}`)
  for (const f of Object.keys(COMMANDS.knowledge.flags)) need.add(`flag.knowledge.${f.slice(2)}`)
  // keys produced by knowledgeChecks in every state
  const root = tmp(t)
  for (const c of knowledgeChecks({ root, env: {}, cfg: null, now: NOW })) need.add(c.key)
  fakeLibrary(root, { gameAge: 1, wikiAge: 1 })
  for (const c of knowledgeChecks({ root, env: {}, cfg: null, now: NOW })) need.add(c.key)
  const root2 = tmp(t)
  fakeLibrary(root2, { gameAge: 200, wikiAge: 200 })
  for (const c of knowledgeChecks({ root: root2, env: {}, cfg: null, now: NOW })) need.add(c.key)
  assert.ok(need.size >= 20, `found only ${need.size} keys`)
  const ph = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort().join(',')
  for (const k of need) {
    assert.equal(typeof en[k], 'string', `en missing ${k}`)
    assert.equal(typeof tr[k], 'string', `tr missing ${k}`)
    assert.ok(en[k].trim() && tr[k].trim(), `empty ${k}`)
    assert.equal(ph(tr[k]), ph(en[k]), `placeholders differ for ${k}`)
  }
})
