// Görev 31: upgrade from 0.1.0. A 0.1.0 user's install (the settings file the 0.1.0 wizard wrote, and every switch the
// registry removed or deprecated, and every renamed name under its old name, still set) must not break the start: the
// settings load and validate, the CLI entry runs, and prints exactly one warning line per name. The supervisor copy of
// the registry produces the same lines, and `mcmate start` (with a fake spawn) warns each name once per terminal.
// Nothing here starts a process or opens a connection.
import { test } from 'node:test'
import { EventEmitter } from 'node:events'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { main } from '../cli.mjs'
import { REMOVED_ENV, DEPRECATED_ENV, RENAMED_ENV } from '../env-compat.mjs'
import { childEnv } from '../child-env.mjs'
import { importSup } from './layout.mjs'
import { loadSchema } from '../mcmate/config-store.mjs'

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/(\w:)/, '$1')), '..', '..')
/** Removed and deprecated switches: ignored or still working, one warning each. */
const SWITCHES = [...Object.keys(REMOVED_ENV), ...Object.keys(DEPRECATED_ENV)]
/** Görev 31: renamed names set under their 0.1.0 name: still read, one warning each. */
const RENAMED = Object.keys(RENAMED_ENV)
const NAMES = [...SWITCHES, ...RENAMED]

/**
 * The settings file of a 0.1.0 install: written by the 0.1.0 wizard's own buildConfig (open tree 735f39c,
 * tools/mcmate/setup.mjs) from answers with made-up values (no key, token or password: the wizard writes only the
 * names of the environment variables that hold them).
 */
const FIXTURE_010 = path.join(ROOT, 'tools', 'test', 'fixtures', 'config-0.1.0.json')

/** A temporary install root with the 0.1.0 settings file, and no private alias table. */
function installRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g31-upg-'))
  fs.copyFileSync(FIXTURE_010, path.join(root, 'config.json'))
  return root
}

test('0.1.0 upgrade: the settings file the 0.1.0 wizard wrote loads and validates without an issue', async (t) => {
  const raw = JSON.parse(fs.readFileSync(FIXTURE_010, 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.providers.anthropic.apiKeyEnv, 'ANTHROPIC_API_KEY', 'a 0.1.0 file names the key variable, never a key')
  const schema = await loadSchema(ROOT)
  const load = await importSup('settings/load.js')
  if (!schema || !load) return t.skip('supervisor not built')
  assert.deepEqual(schema.validate(raw), [], 'mcmate config / doctor validation')
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const r = load.loadInstallSettings({ env: { MCMATE_ROOT: root } })
  assert.equal(r.source, 'file')
  assert.equal(path.resolve(r.file), path.join(root, 'config.json'))
  assert.equal(r.settings.botName, 'Steve')
  assert.deepEqual(r.settings.voice.wakeWords, ['Steve'])
})

const envWith = (root, extra) => ({ MCMATE_ROOT: root, MCMATE_NO_UPDATE_CHECK: '1', HOME: root, USERPROFILE: root, ...extra })

async function run(argv, env) {
  const out = []
  const err = []
  const code = await main(argv, { env, out: (s) => out.push(s), err: (s) => err.push(s), cwd: env.MCMATE_ROOT, interactive: false })
  return { code, out, err }
}

test('0.1.0 upgrade: default settings and no old switch: no warning at all', async (t) => {
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const r = await run(['--help'], envWith(root, {}))
  assert.equal(r.code, 0)
  assert.deepEqual(r.err, [])
})

test('0.1.0 upgrade: every removed, deprecated or renamed name set: the CLI starts and warns once per name', async (t) => {
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const original = envWith(root, Object.fromEntries(NAMES.map((n) => [n, '1'])))
  const env = { ...original }
  const r = await run(['--help'], env)
  assert.equal(r.code, 0, r.err.join('\n'))
  assert.ok(r.out.length > 0, 'the help text is printed')
  for (const n of NAMES) assert.equal(r.err.filter((l) => l.includes(` ${n} `)).length, 1, `${n}: exactly one warning line`)
  assert.equal(r.err.length, NAMES.length, 'no other line')
  for (const n of Object.keys(REMOVED_ENV)) assert.ok(r.err.some((l) => l === `WARNING: ${n} was removed and is ignored: ${REMOVED_ENV[n]}`), n)
  for (const n of Object.keys(DEPRECATED_ENV)) assert.ok(r.err.some((l) => l === `WARNING: ${n} is deprecated and will be removed in the next release: ${DEPRECATED_ENV[n]}`), n)
  for (const n of RENAMED) assert.ok(r.err.some((l) => l === `WARNING: ${n} was renamed to ${RENAMED_ENV[n]}; the old name works until the next release`), n)
  // The renamed values were copied to their new names (the child processes read those and stay silent).
  for (const n of RENAMED) assert.equal(env[RENAMED_ENV[n]], '1', `${n} -> ${RENAMED_ENV[n]}`)
  // A second command in the same process with the same starting environment warns the same way (no hidden
  // "already said" state) ...
  const again = await run(['--help'], { ...original })
  assert.equal(again.err.length, NAMES.length)
  // ... and with the environment the first command left behind, the renamed names are silent (both names are set).
  const after = await run(['--help'], env)
  assert.equal(after.err.length, SWITCHES.length)
})

test('0.1.0 upgrade: a renamed name set under its new name too is silent (mcmate wrote both names itself)', async (t) => {
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const both = Object.fromEntries(RENAMED.flatMap((n) => [[n, '1'], [RENAMED_ENV[n], '1']]))
  const r = await run(['--help'], envWith(root, both))
  assert.equal(r.code, 0)
  assert.deepEqual(r.err, [])
  const onlyNew = Object.fromEntries(RENAMED.map((n) => [RENAMED_ENV[n], '1']))
  assert.deepEqual((await run(['--help'], envWith(root, onlyNew))).err, [])
})

test('0.1.0 upgrade: values other than "1" count too; MCMATE_CHILD_ENV_LEGACY=1 adds its own single line', async (t) => {
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const r = await run(['--help'], envWith(root, { ...Object.fromEntries(NAMES.map((n) => [n, '0'])), MCMATE_CHILD_ENV_LEGACY: '1' }))
  assert.equal(r.code, 0)
  assert.equal(r.err.length, NAMES.length + 1)
  assert.equal(r.err.filter((l) => l.includes('MCMATE_CHILD_ENV_LEGACY=1 is set')).length, 1)
})

test('0.1.0 upgrade: the supervisor copy produces the same lines', async (t) => {
  const sup = await importSup('env-compat.js')
  if (!sup) return t.skip('supervisor not built')
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const env = envWith(root, Object.fromEntries(NAMES.map((n) => [n, '1'])))
  // A copy: the CLI copies the renamed values into the env object it gets (see above).
  const cli = await run(['--help'], { ...env })
  const lines = []
  sup.migrateLegacyEnv(root, { ...env }, (m) => lines.push(m))
  assert.deepEqual(lines, cli.err)
  assert.equal(lines.length, NAMES.length)
})

test('0.1.0 upgrade: with every removed or deprecated switch set, child processes still get the filtered environment (no provider key, no chat token)', () => {
  const probe = ['syn', 'upgrade', Date.now()].join('-') // built at run time: no value-shaped literal in the source
  const env = { PATH: '/p', DISCORD_TOKEN: probe, OPENAI_API_KEY: probe, CLAUDECODE: '1', ...Object.fromEntries(SWITCHES.map((n) => [n, '1'])) }
  for (const role of ['supervisor', 'voice-bridge', 'event-hub', 'mcp', 'worker', 'sdk-child', 'tts-python']) {
    const out = childEnv(role, env, { platform: 'linux' })
    assert.equal(out.OPENAI_API_KEY, undefined, `${role}: a provider key stays out`)
    if (role !== 'voice-bridge') assert.equal(out.DISCORD_TOKEN, undefined, `${role}: a chat token stays out`)
    assert.ok(!Object.values(out).includes(probe) || role === 'voice-bridge', role)
  }
})

/** true when the line names `n` as a whole name (MCMATE_STOP_QUEUE is not MCMATE_STOP_QUEUE_CHAT). */
const mentions = (line, n) => new RegExp(`(?:^|[^A-Z0-9_])${n}(?:[^A-Z0-9_]|$)`).test(line)

/** A private alias table (old private name -> new name) in an install root. */
function aliasTable(root, table) {
  const f = path.join(root, 'private', 'legacy', 'env-aliases.json')
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, JSON.stringify(table))
}

/** Runs `mcmate start --force` in the foreground with a fake spawn; returns the CLI output and the supervisor's env. */
async function startWithFakeSpawn(root, env) {
  fs.mkdirSync(path.join(root, 'packages', 'supervisor', 'dist'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'dist', 'index.js'), '')
  const spawned = []
  const spawn = (cmd, argv, opts) => {
    const child = new EventEmitter()
    child.pid = 4242 + spawned.length
    spawned.push({ cmd, argv, opts })
    setTimeout(() => child.emit('exit', 0), 5)
    return child
  }
  const out = []
  const err = []
  const code = await main(['start', '--force'], {
    env, out: (l) => out.push(l), err: (l) => err.push(l), cwd: root, interactive: false, delegates: null, spawn,
    signals: new EventEmitter(), platform: process.platform, procs: { isAlive: () => false }, fetch: async () => { throw new Error('offline') }
  })
  return { code, out, err, spawned }
}

test('0.1.0 upgrade: mcmate start warns each name once per terminal; a name set only in .env is warned by the supervisor', async (t) => {
  const sup = await importSup('env-compat.js')
  if (!sup) return t.skip('supervisor not built')
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  aliasTable(root, { OLD_PRIVATE_SHELL: 'MCMATE_TEST_HARMLESS_A', OLD_PRIVATE_FILE: 'MCMATE_TEST_HARMLESS_B' })
  // Set only in .env (the CLI reads .env when it builds the supervisor's environment, after its own warnings).
  const fileOnly = ['MCMATE_STOP_QUEUE', 'MCMATE_WINDOW_EXTEND', 'MCAI_LOG_DIR', 'OLD_PRIVATE_FILE']
  fs.writeFileSync(path.join(root, '.env'), fileOnly.map((n) => `${n}=1`).join('\n') + '\n')
  const shell = [...NAMES.filter((n) => !fileOnly.includes(n)), 'OLD_PRIVATE_SHELL']
  const r = await startWithFakeSpawn(root, envWith(root, { MCMATE_PLUGIN_BRIDGE: '0', ...Object.fromEntries(shell.map((n) => [n, '1'])) }))
  assert.equal(r.code, 0, r.err.join('\n'))
  assert.equal(r.spawned.length, 1, 'the supervisor only (no bridge)')
  const { opts } = r.spawned[0]
  assert.equal(opts.stdio, 'inherit', 'foreground: the supervisor writes to the same terminal')
  const warned = r.err.filter((l) => l.startsWith('WARNING: '))
  for (const n of shell) assert.equal(warned.filter((l) => mentions(l, n)).length, 1, `CLI: ${n} once`)
  for (const n of fileOnly) assert.equal(warned.filter((l) => mentions(l, n)).length, 0, `CLI: ${n} is only in .env (not read yet)`)
  // The supervisor runs the same migration on the environment it was given.
  const lines = []
  sup.migrateLegacyEnv(root, { ...opts.env }, (m) => lines.push(m))
  for (const n of shell) assert.deepEqual(lines.filter((l) => mentions(l, n)), [], `supervisor: ${n} was already warned in this terminal`)
  for (const n of fileOnly) assert.equal(lines.filter((l) => mentions(l, n)).length, 1, `supervisor: ${n} (only in .env) once`)
  assert.equal(lines.length, fileOnly.length, lines.join('\n'))
})

test('0.1.0 upgrade: a supervisor started without the CLI (service, private launcher, node index.js) still warns every name', async (t) => {
  const sup = await importSup('env-compat.js')
  if (!sup) return t.skip('supervisor not built')
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const lines = []
  sup.migrateLegacyEnv(root, envWith(root, Object.fromEntries(NAMES.map((n) => [n, '1']))), (m) => lines.push(m))
  assert.equal(lines.length, NAMES.length)
})

test('private alias table: an old name whose new name was removed is not copied and gets one line (both copies)', async (t) => {
  const sup = await importSup('env-compat.js')
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  aliasTable(root, { OLD_STOP_QUEUE: 'MCMATE_STOP_QUEUE', OLD_HARMLESS: 'MCMATE_TEST_HARMLESS_A' })
  const { migrateLegacyEnv } = await import('../env-compat.mjs')
  for (const migrate of [migrateLegacyEnv, sup?.migrateLegacyEnv].filter(Boolean)) {
    const env = { OLD_STOP_QUEUE: '1', OLD_HARMLESS: '1' }
    const lines = []
    migrate(root, env, (m) => lines.push(m))
    assert.deepEqual(lines, [
      'WARNING: legacy environment variable names are deprecated; rename: OLD_HARMLESS -> MCMATE_TEST_HARMLESS_A',
      `WARNING: OLD_STOP_QUEUE (old name of MCMATE_STOP_QUEUE) was removed and is ignored: ${REMOVED_ENV.MCMATE_STOP_QUEUE}`
    ])
    assert.equal(env.MCMATE_STOP_QUEUE, undefined, 'the removed name is not set')
    assert.equal(env.MCMATE_TEST_HARMLESS_A, '1')
  }
})

test('private alias table: the install table (when present) never leads to a rename line and a removed line for one name', async (t) => {
  const table = path.join(ROOT, 'private', 'legacy', 'env-aliases.json')
  if (!fs.existsSync(table)) return t.skip('open-source tree: no private alias table')
  const { migrateLegacyEnv } = await import('../env-compat.mjs')
  const olds = Object.keys(JSON.parse(fs.readFileSync(table, 'utf8'))).filter((n) => !n.startsWith('$'))
  const lines = []
  const env = Object.fromEntries(olds.map((n) => [n, '1']))
  migrateLegacyEnv(ROOT, env, (m) => lines.push(m))
  const rename = lines.find((l) => l.includes('rename:')) ?? ''
  for (const n of olds) {
    const removed = lines.filter((l) => l.startsWith(`WARNING: ${n} (old name of `))
    if (removed.length) {
      assert.equal(removed.length, 1, n)
      assert.ok(!rename.includes(` ${n} -> `), `${n}: no rename line for a removed name`)
    } else assert.ok(rename.includes(` ${n} -> `), `${n}: renamed`)
  }
  for (const n of Object.keys(REMOVED_ENV)) assert.equal(env[n], undefined, `${n} is never set from an old name`)
})

test('private install: mcmate start hands the warned names to the launcher, which then stays silent for them', async (t) => {
  const root = installRoot()
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const script = path.join(root, 'launcher.mjs')
  fs.writeFileSync(script, '')
  const calls = []
  const delegates = { ROOT: root, translate: (command) => ({ script, argv: [command] }) }
  const spawnSync = (cmd, argv, opts) => { calls.push({ argv, opts }); return { status: 0 } }
  const shell = Object.fromEntries(NAMES.map((n) => [n, '1']))
  const err = []
  const code = await main(['start'], { env: envWith(root, shell), out: () => {}, err: (l) => err.push(l), cwd: root, interactive: false, delegates, spawnSync })
  assert.equal(code, 0)
  assert.equal(err.length, NAMES.length, 'the CLI warns once per name')
  assert.equal(calls.length, 1)
  const { migrateLegacyEnv } = await import('../env-compat.mjs')
  const lines = []
  migrateLegacyEnv(root, { ...calls[0].opts.env }, (m) => lines.push(m))
  assert.deepEqual(lines, [], 'the launcher (same terminal) does not repeat them')
  // `test` gets the environment as it is (no marker).
  calls.length = 0
  await main(['test'], { env: envWith(root, {}), out: () => {}, err: () => {}, cwd: root, interactive: false, delegates, spawnSync })
  assert.equal(calls[0]?.opts.env.MCMATE_ENV_WARNED, undefined)
})
