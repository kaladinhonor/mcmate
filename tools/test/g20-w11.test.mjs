// Görev 20 W11: shared code (one source or a contract test between package copies) and A40(3)(4)(5).
// Temp folders and fake platform functions only; nothing is started, no real process is listed or spawned.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { ROOT, importSup } from './layout.mjs'
import { createPlatform } from '../platform.mjs'
import { readConfig } from '../mcmate/config-store.mjs'
import { readBridgeState } from '../mcmate/plugin-companion.mjs'
import { runDoctor } from '../mcmate/doctor.mjs'

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), `mcmate-w11-${p}-`))
const BOM = '﻿'

/** Compiled MCP module (open-source layout first), or null when it is not built. */
async function importMcp(rel) {
  for (const d of [path.join(ROOT, 'packages', 'mcp', 'dist'), path.join(ROOT, 'minecraft-agent-mcp', 'dist')]) {
    const f = path.join(d, rel)
    if (fs.existsSync(f)) return import(pathToFileURL(f).href)
  }
  if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`compiled MCP file missing: ${rel} (run npm run build)`)
  return null
}
/** Source file of a package (open-source layout first). */
function pkgFile(oss, priv, rel) {
  return [path.join(ROOT, 'packages', oss, rel), path.join(ROOT, priv, rel)].find((f) => fs.existsSync(f))
}

// ---------------------------------------------------------------- A40(3) UTF-8 BOM

test('A40(3): config.json / bridge state saved with a UTF-8 BOM are read like plain JSON', async () => {
  const dir = tmp('bom')
  const cfg = path.join(dir, 'config.json')
  fs.writeFileSync(cfg, BOM + JSON.stringify({ version: 1, botName: 'BomBot' }))
  assert.equal(readConfig(cfg).botName, 'BomBot')

  const state = path.join(dir, 'plugin-bridge.json')
  fs.writeFileSync(state, BOM + JSON.stringify({ state: 'started' }))
  assert.deepEqual(readBridgeState(state), { state: 'started' })

  fs.mkdirSync(path.join(dir, 'packages', 'mcp'), { recursive: true })
  const r = await runDoctor({ root: dir, configFile: cfg, env: {}, quick: true, portCheck: async () => true, home: dir })
  assert.equal(r.checks.some((c) => c.key === 'doctor.config.parse'), false, 'doctor parses a BOM config')
})

// ---------------------------------------------------------------- A40(4)(5) platform

function linux(o = {}) {
  const spawned = []
  const P = createPlatform({
    platform: 'linux', env: {}, selfPid: 4242,
    exec: async () => { throw new Error('unexpected exec') },
    execSync: () => { throw new Error('unexpected execSync') },
    spawn: (f, a) => { const c = { pid: 9000, on: () => c, unref() {}, kill() {} }; spawned.push([f, a]); return c },
    kill: () => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }) },
    which: (c) => (c === 'systemd-inhibit' ? '/usr/bin/systemd-inhibit' : null),
    fs: { existsSync: () => false, readdirSync: () => { throw new Error('unexpected fs') }, readFileSync: () => { throw new Error('unexpected fs') } },
    now: () => 0, sleep: async () => {}, warn: () => {},
    ...o,
  })
  return { P, spawned }
}

test('A40(4): Linux keepAwake without a duration ends with its parent (no orphan `sleep infinity`)', () => {
  const { P, spawned } = linux()
  P.keepAwake()
  const args = spawned[0][1]
  assert.equal(spawned[0][0], 'systemd-inhibit')
  assert.equal(args.includes('infinity'), false)
  assert.match(args.join(' '), /kill -0 4242/)
  P.keepAwake({ durationSec: 60 })
  assert.equal(spawned[1][1].at(-1), '60', 'a duration still uses sleep N')
})

test('A40(5): sameImage on POSIX accepts a version suffix only (nodemon / node-red are not node)', () => {
  const { P } = linux()
  assert.equal(P.sameImage('nodemon', 'node'), false)
  assert.equal(P.sameImage('node-red', 'node'), false)
  assert.equal(P.sameImage('node', 'node'), true)
  assert.equal(P.sameImage('node', 'node.exe'), true)
  assert.equal(P.sameImage('python3.12', 'python'), true)
  assert.equal(P.sameImage('python3', 'python'), true)
  assert.equal(P.sameImage('java17', 'java'), true)
  assert.equal(P.sameImage('pythonista', 'python'), false)
})

test('G27: processInfo on Linux reads /proc/<pid>/exe when comm is a renamed main thread (Node 26: node-MainThread)', () => {
  const warns = []
  const mk = (comm, link) => linux({
    execSync: (cmd, args) => { assert.equal(cmd, 'ps'); return comm + '\n' },
    fs: { existsSync: () => false, readlinkSync: (p) => { assert.equal(p, '/proc/77/exe'); if (link instanceof Error) throw link; return link } },
    warn: (m) => warns.push(m),
  }).P
  assert.deepEqual(mk('node-MainThread', '/content/node/bin/node').processInfo(77), { pid: 77, name: 'node' })
  assert.deepEqual(mk('MainThread', '/usr/bin/node').processInfo(77), { pid: 77, name: 'node' })
  assert.equal(mk('node-MainThread', '/content/node/bin/node').sameImage(mk('node-MainThread', '/content/node/bin/node').processInfo(77).name, 'node'), true)
  assert.deepEqual(mk('java', '/x/java').processInfo(77), { pid: 77, name: 'java' }, 'a normal comm is kept, no readlink')
  const denied = mk('node-MainThread', Object.assign(new Error('EACCES'), { code: 'EACCES' })).processInfo(77)
  assert.deepEqual(denied, { pid: 77, name: 'node-mainthread' }, 'unreadable link: the comm name stays (not owned), with a warning')
  assert.match(warns.at(-1), /EACCES/)
})

// ---------------------------------------------------------------- contract tests: copies that cross a package boundary

test('loopback host rule: setup, doctor and mcp-launch use one rule, equal to supervisor and MCP isLoopbackHost', async () => {
  const { isLoopbackHostName } = await import('../mcmate/mcp-launch.mjs')
  const { isLoopback } = await import('../mcmate/setup.mjs')
  const sup = await importSup('settings/connection.js')
  const mcp = await importMcp('real-server-lock.js')
  const hosts = ['127.0.0.1', '127.5.6.7', 'localhost', 'LOCALHOST', ' localhost ', '::1', '[::1]', '10.0.0.1', '192.168.1.2',
    'example.com', '127.0.0.1.nip.io', 'localhost.example.com', '', '0.0.0.0', '127.1', '::ffff:127.0.0.1', '127.0.0.1:25565']
  for (const h of hosts) {
    const want = isLoopbackHostName(h)
    assert.equal(isLoopback(h), want, `setup ${JSON.stringify(h)}`)
    if (sup) assert.equal(sup.isLoopbackHost(h), want, `supervisor ${JSON.stringify(h)}`)
    if (mcp) assert.equal(mcp.isLoopbackHost(h), want, `MCP ${JSON.stringify(h)}`)
  }
  // Unset host: the launcher/supervisor/MCP default to 127.0.0.1; the setup wizard asks (not loopback).
  assert.equal(isLoopbackHostName(undefined), true)
  assert.equal(isLoopback(undefined), false)
})

test('player adapter classes: providers.mjs lists equal supervisor provider/roles.ts', async (t) => {
  const P = await import('../mcmate/providers.mjs')
  const S = await import('../mcmate/setup.mjs')
  assert.equal(S.GATEWAY_PLAYER_ADAPTERS, P.GATEWAY_PLAYER_ADAPTERS, 'setup re-exports the one list')
  const roles = await importSup('provider/roles.js')
  if (!roles) return t.skip('supervisor not built')
  assert.deepEqual([...roles.GATEWAY_PLAYER_ADAPTERS].sort(), [...P.GATEWAY_PLAYER_ADAPTERS].sort())
  assert.deepEqual([...roles.HARNESS_PLAYER_ADAPTERS].sort(), [...P.HARNESS_PLAYER_ADAPTERS].sort())
})

test('provider presets: wizard default base URLs equal the supervisor DEFAULT_BASE_URLS', async (t) => {
  const { PROVIDER_PRESETS } = await import('../mcmate/providers.mjs')
  const oc = await importSup('provider/openai-compatible/index.js')
  if (!oc) return t.skip('supervisor not built')
  let compared = 0
  for (const p of PROVIDER_PRESETS) {
    if (p.adapter !== 'openai-compatible' || p.subscription || p.needsBaseUrl) continue
    const def = oc.DEFAULT_BASE_URLS[p.kind]
    if (p.baseUrl) { assert.equal(p.baseUrl, def, `${p.id}`); compared++ } else assert.ok(def, `${p.id}: no wizard URL and no supervisor default`)
  }
  assert.ok(compared >= 2)
})

test('env-compat: tools/env-compat.mjs behaves like supervisor env-compat.ts', async (t) => {
  const tools = await import('../env-compat.mjs')
  const sup = await importSup('env-compat.js')
  if (!sup) return t.skip('supervisor not built')
  assert.equal(tools.ENV_ALIAS_FILE, sup.ENV_ALIAS_FILE)
  const table = { OLD_A: 'NEW_A', OLD_B: { to: 'NEW_B', values: { evet: '1', hayir: '0' } }, OLD_C: { to: 'NEW_C' }, $comment: 'x', OLD_D: null, OLD_E: { to: '' } }
  const envs = [{}, { OLD_A: 'a' }, { OLD_A: 'a', NEW_A: 'keep' }, { OLD_B: 'evet' }, { OLD_B: 'other' }, { OLD_C: 'c', OLD_D: 'd', OLD_E: 'e', $comment: 'y' }]
  for (const e of envs) {
    const a = { ...e }, b = { ...e }
    assert.deepEqual(tools.applyEnvAliases(a, table), sup.applyEnvAliases(b, table))
    assert.deepEqual(a, b)
  }
  for (const text of ['{"X":"Y"}', '[1]', 'not json', 'null']) {
    const read = () => text
    assert.deepEqual(tools.loadEnvAliasTable('/r', read), sup.loadEnvAliasTable('/r', read), text)
  }
  const wa = [], wb = []
  tools.migrateLegacyEnv('/nonexistent-root', { OLD: '1' }, (m) => wa.push(m))
  sup.migrateLegacyEnv('/nonexistent-root', { OLD: '1' }, (m) => wb.push(m))
  assert.deepEqual(wa, wb)
})

test('notes: supervisor notes.ts and MCP plugin-notes.ts apply the same path rules, read, edit and search', async (t) => {
  const sup = await importSup('notes.js')
  const mcp = await importMcp('plugin-notes.js')
  if (!sup || !mcp) return t.skip('supervisor or MCP not built')
  const seed = (root) => {
    fs.mkdirSync(path.join(root, 'a', 'b'), { recursive: true })
    fs.writeFileSync(path.join(root, 'plan.md'), '# Plan\n\nBuild a wheat farm near the river.\n\n## Iron\nMine iron at the cave.\n')
    fs.writeFileSync(path.join(root, 'a', 'b', 'deep.md'), 'Ömer şöyle dedi: demir lazım.\n')
    fs.writeFileSync(path.join(root, '.hidden.md'), 'secret wheat')
  }
  const rs = tmp('notes-s'), rm = tmp('notes-m')
  seed(rs); seed(rm)
  const o = (root) => ({ root, maxBytes: 4096 })
  const outcome = (fn) => { try { return { ok: true, v: fn() } } catch { return { ok: false } } }
  // Known difference: the supervisor also accepts a vault-relative prefix of the private install; not compared here.
  const rels = ['plan.md', 'a/b/deep.md', 'new.md', 'x/y/z/w.md', 'A.MD', '../x.md', 'a/../plan.md', './plan.md', '.hidden.md', 'a/.git/x.md',
    'con.md', 'nul.txt.md', 'a./x.md', 'x .md', 'x.txt', 'C:/x.md', 'c:x.md', '/abs.md', '~/x.md', 'a:b.md', 'a|b.md', 'a\\b.md', '', '   ',
    'x'.repeat(170) + '.md', 'a//b.md', 'a\u0001.md', 42, null]
  for (const rel of rels) {
    const a = outcome(() => path.relative(rs, sup.resolveNotePath(rs, rel)))
    const b = outcome(() => path.relative(rm, mcp.resolveNotePath(rm, rel)))
    assert.deepEqual({ ok: a.ok, v: a.v }, { ok: b.ok, v: b.v }, `path ${JSON.stringify(rel)}`)
  }
  assert.deepEqual(sup.notesRead(o(rs), 'plan.md'), mcp.noteRead(o(rm), 'plan.md'))
  for (const [oldT, newT] of [['wheat farm', 'melon farm'], ['melon farm', 'melon farm'], ['nope', 'x'], ['i', 'x']]) {
    const a = outcome(() => sup.notesEdit(o(rs), 'plan.md', oldT, newT))
    const b = outcome(() => mcp.noteEdit(o(rm), 'plan.md', oldT, newT))
    assert.deepEqual({ ok: a.ok, v: a.v }, { ok: b.ok, v: b.v }, `edit ${oldT}`)
  }
  for (const q of ['melon', 'iron cave', 'omer demir', 'plan', 'wheat', 'zzz']) {
    const a = sup.notesContext(o(rs), q), b = mcp.noteSearch(o(rm), q)
    assert.deepEqual({ ...a, files: [...a.files].sort() }, { ...b, files: [...b.files].sort() }, `search ${q}`)
  }
  const missing = path.join(rs, 'not-created-yet')
  assert.deepEqual(sup.notesContext(o(missing), 'x').results, mcp.noteSearch(o(missing), 'x').results)
})

test('stop words: the plugin waker core copy equals the MCP isStopRequest word list', () => {
  // Görev 31: the old STOP_WORDS pattern was replaced by the voice bridge's rule (DUR_SOZ + filler lists) in every
  // copy; tools/test/g31-dur-stop-rule.test.mjs compares all four copies and the corpus.
  const plugin = path.join(ROOT, 'plugin', 'shared', 'waker-core.js')
  const mcp = pkgFile('mcp', 'minecraft-agent-mcp', path.join('src', 'plugin-mode-events.ts'))
  const re = /^const DUR_SOZ = (\/.+\/[a-z]*)\s*$/m
  const a = re.exec(fs.readFileSync(plugin, 'utf8'))?.[1]
  const b = mcp ? re.exec(fs.readFileSync(mcp, 'utf8'))?.[1] : a
  assert.ok(a, 'plugin DUR_SOZ found')
  assert.equal(a, b)
})

test('stop rule: voice bridge stop.js decides like supervisor status.ts durIstegiMi (a set MCMATE_STOP_WORDS_LEGACY changes nothing)', async (t) => {
  const voice = pkgFile('voice', 'ses', path.join('src', 'stop.js'))
  const corpusFile = pkgFile('voice', 'ses', path.join('test', 'stop-corpus.json'))
  const sup = await importSup('status.js')
  // Task 26 (Y02 class): the voice sources ship in both layouts (a missing file is a failure); only the compiled
  // supervisor may be absent, and importSup throws for that when MCMATE_TEST_REQUIRE_BUILD=1.
  assert.ok(voice && corpusFile, 'voice package sources (src/stop.js, test/stop-corpus.json) not found in this checkout')
  if (!sup) return t.skip('supervisor build missing')
  const ses = await import(pathToFileURL(voice).href)
  const corpus = JSON.parse(fs.readFileSync(corpusFile, 'utf8'))
  const names = ['Botley', 'bot ley', 'Madenci42']
  const extra = ['Botley dur', 'botleyim dur', 'madenci42 iptal et', 'hey bot dur artık', 'dur bakalım', 'durum ne', 'orada dur',
    'vazgeç', 'durdur', 'stop it', 'please stop', 'cancel', 'bırak şunu, gel', 'dur dur dur dur', '', '!!!']
  for (const s of [...corpus.dur, ...corpus.degil, ...extra]) {
    // Görev 31: the old word-list switch is removed; set or not, both copies decide the same.
    assert.equal(ses.durIstegiMi(s, names, { MCMATE_STOP_WORDS_LEGACY: '1' }), sup.durIstegiMi(s, names, { MCMATE_STOP_LEGACY: '1' }), `"${s}"`)
    assert.equal(ses.durIstegiMi(s, names), sup.durIstegiMi(s, names, {}), `"${s}"`)
  }
  assert.deepEqual(ses.durAdKaliplari(names), sup.durAdKaliplari(names))
})

test('doctor: the private doctor reuses mcmate doctor helpers (one port check)', async () => {
  const priv = path.join(ROOT, 'tools', 'doctor.mjs')
  if (!fs.existsSync(priv)) return
  const [a, b] = await Promise.all([import(pathToFileURL(priv).href), import('../mcmate/doctor.mjs')])
  assert.equal(a.portBos, b.portFree)
})
