// Release fix 26 (Y02 + C35): a clean open-source clone must not skip or fail tests because of where it lives.
//
// What used to go wrong (all three only showed up outside the developer's own checkout):
//  - the test fixture reported the PACKAGE root (`<clone>/packages`) as the install root, production reports the
//    clone itself: tests looked for `packages/tools/...` and skipped;
//  - a candidate path was built as `<package root>/packages/mcp`, i.e. `packages/packages/mcp`: skipped;
//  - a missing build input was a skip even in CI.
// The clean clone is simulated with a temp folder shaped like the open-source layout, an empty home directory and
// MCMATE_ROOT pointing at it; the compiled modules run in a child process so the roots are resolved from scratch.
// No network, no real settings, no fixed developer path.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { kokBul, kurulumKokuBul, oyunAdiDosyasi, oyunAdiDosyasiEtiketi, readBotName } from '../config.js'
import { findCheckoutRoot, packageRoot } from '../settings/paths.js'
import { REQUIRE_BUILD_ENV, buildInput, mcpFile, privateInput, toolsFile, voiceFile } from './fixtures/build-input.js'

const tmp = (p = 'mcmate-g26root-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const mk = (root: string, rel: string, body = '{}') => {
  const f = path.join(root, rel)
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, body)
  return f
}
/** This compiled test folder (dist/test): the child imports the real compiled modules from here. */
const HERE = path.dirname(fileURLToPath(import.meta.url))
const DIST = path.resolve(HERE, '..')

/** A temp folder shaped like an open-source clone: `packages/supervisor/package.json` marks the layout. */
function ossClone(): string {
  const root = tmp()
  mk(root, path.join('packages', 'supervisor', 'package.json'))
  return root
}

/** Environment of a machine that has never run the project: empty home, no project variables. */
function cleanEnv(root: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const home = path.join(root, '.empty-home')
  fs.mkdirSync(home, { recursive: true })
  const env: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(MCMATE_|MCAI_|NODE_TEST_CONTEXT$|NODE_OPTIONS$)/i.test(k)) continue
    env[k] = v
  }
  return { ...env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'AppData', 'Roaming'), LOCALAPPDATA: path.join(home, 'AppData', 'Local'), MCMATE_ROOT: root, ...extra }
}

// ------------------------------------------------------------------------------------------------ pure root rules

test('Y02: in the open-source layout the package root is <clone>/packages and sibling packages resolve without a second "packages"', () => {
  const clone = path.join(path.parse(os.tmpdir()).root, 'srv', 'clone')
  const marker = path.join(clone, 'packages', 'supervisor', 'package.json')
  const exists = (p: string) => p === marker
  const here = path.join(clone, 'packages', 'supervisor', 'dist', 'settings', 'paths.js')
  assert.equal(findCheckoutRoot(here, exists), clone)
  const pkg = packageRoot(clone, exists)
  assert.equal(pkg, path.join(clone, 'packages'))
  // The fixed candidates: <package root>/mcp/... (the old list had <package root>/packages/mcp/...).
  assert.deepEqual(mcpFile(path.join('dist', 'game-events.js'), pkg), [
    path.join(clone, 'packages', 'minecraft-agent-mcp', 'dist', 'game-events.js'),
    path.join(clone, 'packages', 'mcp', 'dist', 'game-events.js'),
  ])
  for (const f of [...mcpFile('x', pkg), ...voiceFile('x', pkg)]) assert.ok(!f.includes(path.join('packages', 'packages')), f)
  assert.deepEqual(voiceFile(path.join('test', 'stop-corpus.json'), pkg)[1], path.join(clone, 'packages', 'voice', 'test', 'stop-corpus.json'))
  // tools/ is at the clone root, never under packages/.
  assert.deepEqual(toolsFile('session-summary.cjs', clone), [path.join(clone, 'tools', 'session-summary.cjs')])
})

test('Y02: MCMATE_ROOT decides both roots; the private layout keeps one root', () => {
  const oss = ossClone()
  const elsewhere = path.join(tmp(), 'a', 'b', 'config.js')
  assert.equal(kurulumKokuBul({ MCMATE_ROOT: oss }, elsewhere), oss)
  assert.equal(kokBul({ MCMATE_ROOT: oss }, elsewhere), path.join(oss, 'packages'))
  const priv = tmp()
  mk(priv, path.join('supervisor', 'package.json'))
  assert.equal(kurulumKokuBul({ MCMATE_ROOT: priv }, elsewhere), priv)
  assert.equal(kokBul({ MCMATE_ROOT: priv }, elsewhere), priv)
})

// ------------------------------------------------------------------------------------------------ skip rule (C35)

test('C35: a missing build input is a skip with the tried paths, and a FAILURE when MCMATE_TEST_REQUIRE_BUILD=1', () => {
  const dir = tmp()
  const present = mk(dir, 'present.js', '')
  const missing = [path.join(dir, 'a', 'missing.js'), path.join(dir, 'b', 'missing.js')]

  const found = buildInput('thing', [missing[0]!, present], { env: {} })
  assert.equal(found.skip, false)
  assert.equal(found.path(), present)

  const soft = buildInput('compiled thing', missing, { env: {} })
  assert.equal(typeof soft.skip, 'string')
  for (const m of missing) assert.ok(String(soft.skip).includes(m), 'the skip reason names every path that was tried')
  assert.match(String(soft.skip), new RegExp(REQUIRE_BUILD_ENV))

  const hard = buildInput('compiled thing', missing, { env: { [REQUIRE_BUILD_ENV]: '1' } })
  assert.equal(hard.skip, false, 'required: the test runs')
  assert.throws(() => hard.path(), /compiled thing not found .*MCMATE_TEST_REQUIRE_BUILD=1 requires it/, 'and fails on the missing input')
  // Only the exact value '1' requires the build (same reading as tools/test/layout.mjs).
  assert.equal(typeof buildInput('x', missing, { env: { [REQUIRE_BUILD_ENV]: 'true' } }).skip, 'string')

  // Private-layout files are not build inputs: skipped in the open-source layout whatever the environment says.
  const priv = privateInput('private launcher', missing[0]!)
  assert.match(String(priv.skip), /private-layout only/)
  assert.equal(privateInput('x', present).skip, false)
})

// ------------------------------------------------------------------------------------------------ clean clone

const PROBE = `
import path from 'node:path'
import { pathToFileURL } from 'node:url'
const dist = process.argv[2]
const load = (rel) => import(pathToFileURL(path.join(dist, rel)).href)
const fixture = await load('test/fixtures/settings-fixture.js')
const cfg = await load('config.js')
const bi = await load('test/fixtures/build-input.js')
const mcp = bi.buildInput('mcp', bi.mcpFile(path.join('dist', 'game-events.js')))
const tools = bi.buildInput('tools', bi.toolsFile('session-summary.cjs'))
let mcpPathError = null
try { mcp.path() } catch (e) { mcpPathError = String(e.message) }
process.stdout.write(JSON.stringify({
  installRoot: cfg.INSTALL_ROOT,
  packageRoot: cfg.MC_AI_ROOT,
  fixtureRoot: cfg.installSettings().root,
  fixturePeople: fixture.TEST_SETTINGS.people.length,
  notesDir: cfg.loadAyarlar().hafizaKlasoru,
  nameFile: cfg.oyunAdiDosyasi(),
  nameLabel: cfg.oyunAdiDosyasiEtiketi(),
  botName: cfg.readBotName(),
  mcp: { file: mcp.file ?? null, skip: mcp.skip, candidates: mcp.candidates, pathError: mcpPathError },
  tools: { file: tools.file ?? null, skip: tools.skip },
}))
`

function probe(root: string, extra: Record<string, string> = {}): any {
  const script = mk(root, path.join('.probe', 'probe.mjs'), PROBE)
  const r = spawnSync(process.execPath, [script, DIST], { env: cleanEnv(root, extra), cwd: root, encoding: 'utf8', timeout: 60_000, windowsHide: true })
  assert.equal(r.status, 0, `probe failed: ${r.stderr}`)
  return JSON.parse(r.stdout)
}

test('Y02 clean clone: the test fixture reports the same install root as production, and the build inputs are found', () => {
  const root = ossClone()
  const real = (p: string) => fs.realpathSync(p)
  mk(root, path.join('packages', 'mcp', 'dist', 'game-events.js'), 'export {}\n')
  mk(root, path.join('tools', 'session-summary.cjs'), '')
  const r = probe(root)
  assert.equal(real(r.installRoot), real(root))
  assert.equal(real(r.packageRoot), real(path.join(root, 'packages')))
  // The bug: this was <clone>/packages, so everything resolved from installSettings().root missed.
  assert.equal(real(r.fixtureRoot), real(root), 'fixture install root = clone root (production value)')
  assert.equal(r.fixturePeople, 3)
  // Relative settings paths follow the same root.
  assert.equal(path.resolve(r.notesDir), path.resolve(root, 'data', 'test-notes'))
  // Both inputs are found: no skip in a built clean clone.
  assert.equal(r.mcp.skip, false)
  assert.equal(real(r.mcp.file), real(path.join(root, 'packages', 'mcp', 'dist', 'game-events.js')))
  assert.equal(r.tools.skip, false)
  assert.equal(real(r.tools.file), real(path.join(root, 'tools', 'session-summary.cjs')))
  // The paths the old code tried do not exist in this (correct) clone: that is why it skipped.
  for (const old of [path.join(root, 'packages', 'packages', 'mcp'), path.join(root, 'packages', 'tools')]) assert.equal(fs.existsSync(old), false, old)
})

test('C35 clean clone: without a build the input is skipped; with MCMATE_TEST_REQUIRE_BUILD=1 it fails', () => {
  const root = ossClone()
  const soft = probe(root)
  assert.equal(typeof soft.mcp.skip, 'string')
  assert.equal(typeof soft.tools.skip, 'string')
  const hard = probe(root, { [REQUIRE_BUILD_ENV]: '1' })
  assert.equal(hard.mcp.skip, false)
  assert.equal(hard.tools.skip, false)
  assert.match(hard.mcp.pathError, /requires it/)
})

// The real compiled test file, run in the simulated clean clone: skip turns into a failure when the build is required.
const W5 = path.join(HERE, 'g20-w5-security.test.js')
function runW5(root: string, extra: Record<string, string>) {
  return spawnSync(process.execPath, ['--test', '--test-reporter=tap', '--test-name-pattern=W5 C02', W5], {
    env: cleanEnv(root, extra),
    cwd: root,
    encoding: 'utf8',
    timeout: 120_000,
    windowsHide: true,
  })
}

test('C35 end to end: the MCP producer test skips in an unbuilt clean clone and FAILS there when the build is required', { skip: !fs.existsSync(W5) && 'compiled g20-w5-security test not present' }, () => {
  const root = ossClone()
  const soft = runW5(root, {})
  assert.equal(soft.status, 0, soft.stdout + soft.stderr)
  assert.match(soft.stdout, /# SKIP .*game-events\.js not found/i)
  const hard = runW5(root, { [REQUIRE_BUILD_ENV]: '1' })
  assert.notEqual(hard.status, 0, 'a required but missing build input must fail the run')
  assert.match(hard.stdout, /not ok .*W5 C02/)
  assert.match(hard.stdout, /game-events\.js not found/)
  assert.doesNotMatch(hard.stdout, /# SKIP .*game-events/i)
})

// ------------------------------------------------------------------------------------------------ name file

test('name file: the file `mcmate login` writes is read first, then the older places; MCMATE_NAME_FILE_LEGACY=1 restores the old order', () => {
  const root = ossClone()
  const pkg = path.join(root, 'packages')
  const login = path.join(root, 'data', 'minecraft-name.txt')
  const older = path.join(root, 'gizli', 'oyun-adi.txt')
  const oldest = path.join(pkg, 'gizli', 'oyun-adi.txt')
  const pick = (env: NodeJS.ProcessEnv = {}) => oyunAdiDosyasi(root, pkg, fs.existsSync, env)

  // Nothing yet: the path a login will create (open-source layout), shown relative to the install root.
  assert.equal(pick(), login)
  assert.equal(oyunAdiDosyasiEtiketi(pick(), root), 'data/minecraft-name.txt')
  assert.equal(readBotName(pick()), 'bilinmiyor')

  // `mcmate login` writes the name without a trailing newline. Before the fix the supervisor never read this file.
  mk(root, path.join('data', 'minecraft-name.txt'), 'LoginBot')
  assert.equal(pick(), login)
  assert.equal(readBotName(pick()), 'LoginBot')
  assert.equal(pick({ MCMATE_NAME_FILE_LEGACY: '1' }), older, 'old order ignores the login file')
  assert.equal(readBotName(pick({ MCMATE_NAME_FILE_LEGACY: '1' })), 'bilinmiyor', 'old behaviour: name unknown')

  // Older files are still read when the login file is absent (order: install root, then package root).
  fs.rmSync(login)
  mk(pkg, path.join('gizli', 'oyun-adi.txt'), 'OldestBot\n')
  assert.equal(pick(), oldest)
  mk(root, path.join('gizli', 'oyun-adi.txt'), 'OlderBot\r\n')
  assert.equal(pick(), older)
  assert.equal(readBotName(pick()), 'OlderBot')
  mk(root, path.join('data', 'minecraft-name.txt'), 'LoginBot')
  assert.equal(readBotName(pick()), 'LoginBot', 'the login file wins over older files')

  // Private layout with no file: the legacy path stays the default (nothing changes there).
  const priv = tmp()
  mk(priv, path.join('supervisor', 'package.json'))
  assert.equal(oyunAdiDosyasi(priv, priv, fs.existsSync, {}), path.join(priv, 'gizli', 'oyun-adi.txt'))
  assert.equal(oyunAdiDosyasiEtiketi(path.join(priv, 'gizli', 'oyun-adi.txt'), priv), 'gizli/oyun-adi.txt')
  // A file outside the install root is shown as it is.
  const outside = path.join(tmp(), 'name.txt')
  assert.equal(oyunAdiDosyasiEtiketi(outside, priv), outside.split(path.sep).join('/'))
})

test('name file: a file that exists but cannot be read is reported once, and the name stays unknown', () => {
  const root = ossClone()
  // A folder where the file should be: reading fails with something other than "not found".
  const file = path.join(root, 'data', 'minecraft-name.txt')
  fs.mkdirSync(file, { recursive: true })
  const warnings: string[] = []
  assert.equal(readBotName(file, (m) => void warnings.push(m)), 'bilinmiyor')
  assert.equal(readBotName(file, (m) => void warnings.push(m)), 'bilinmiyor')
  assert.equal(warnings.length, 1, 'once per file')
  assert.match(warnings[0]!, /name file cannot be read \(E[A-Z]+\)/)
  // A missing file is the normal "not logged in yet" case: no warning.
  const quiet: string[] = []
  assert.equal(readBotName(path.join(root, 'data', 'absent.txt'), (m) => void quiet.push(m)), 'bilinmiyor')
  assert.deepEqual(quiet, [])
})

test('name file, clean clone: the supervisor process itself learns the name the login wrote', () => {
  const root = ossClone()
  mk(root, path.join('data', 'minecraft-name.txt'), 'CloneBot')
  const r = probe(root)
  assert.equal(r.botName, 'CloneBot')
  assert.equal(r.nameLabel, 'data/minecraft-name.txt')
  assert.equal(probe(root, { MCMATE_NAME_FILE_LEGACY: '1' }).botName, 'bilinmiyor')
})
