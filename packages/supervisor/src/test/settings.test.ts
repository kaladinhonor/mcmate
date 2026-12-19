// Task 12 B3a: versioned English settings (schema defaults, migrations, .bak, paths, install loader).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SETTINGS_VERSION, SettingsError, defaultSettings, parseSettings } from '../settings/schema.js'
import { MIGRATIONS, loadSettings, migrate0to1, runMigrations, versionOf, type Migration } from '../settings/migrations.js'
import { CONFIG_FILE_NAME, LOCAL_CONFIG_FILE_NAME, findCheckoutRoot, installPaths, resolveConfigPath, rootDir } from '../settings/paths.js'
import { findConfigFile, loadInstallSettings } from '../settings/load.js'

const tmp = (p = 'mcmate-settings-') => fs.mkdtempSync(path.join(os.tmpdir(), p))

/** Every string value in an object tree. */
function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out))
  else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => (out.push(k), strings(x, out)))
  return out
}

test('settings: defaults are valid, English and contain no personal data', () => {
  const d = defaultSettings()
  assert.equal(d.version, SETTINGS_VERSION)
  assert.equal(d.language, 'en')
  assert.deepEqual(d.people, [])
  assert.deepEqual(d.owner.forbiddenAccounts, [])
  assert.equal(d.owner.minecraftName, undefined)
  assert.equal(d.botName, undefined)
  assert.deepEqual(d.voice.wakeWords, [])
  assert.deepEqual(d.providers, {})
  assert.deepEqual(d.roles, {})
  assert.equal(d.memory.notesDir, undefined)
  assert.equal(d.hooks.onSessionEnd, undefined)
  assert.equal(d.permissions.guests, 'chat')
  assert.equal(d.budgets.player.maxCallsPerHour, 400)
  // No drive letters, user folders, Discord IDs or non-loopback hosts in the defaults.
  for (const s of strings(d)) {
    assert.doesNotMatch(s, /^[A-Za-z]:[\\/]|[\\/]Users[\\/]|[\\/]home[\\/]/, `path in defaults: ${s}`)
    assert.doesNotMatch(s, /\d{15,}/, `id in defaults: ${s}`)
    for (const ip of s.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g) ?? []) assert.ok(ip.startsWith('127.'), `address in defaults: ${ip}`)
  }
  // Keys are English only: ASCII camelCase (plus $schema).
  for (const k of strings(Object.keys(d))) assert.match(k, /^\$?[a-z][A-Za-z0-9]*$/)
})

test('settings: schema rejects unknown keys, secrets-by-value and undefined providers', () => {
  assert.throws(() => parseSettings({ version: 1, dil: 'tr' }), SettingsError)
  assert.throws(() => parseSettings({ version: 1, providers: { x: { kind: 'openai', adapter: 'openai-compatible', apiKeyEnv: 'sk-not a name' } } }), /environment variable NAME/)
  assert.throws(() => parseSettings({ version: 1, roles: { player: { provider: 'nope', model: 'm' } } }), /not defined in providers/)
  assert.throws(
    () => parseSettings({ version: 1, people: [{ minecraftName: 'Alice' }, { minecraftName: 'alice' }] }),
    /duplicate person/,
  )
  const ok = parseSettings({
    version: 1,
    owner: { minecraftName: 'OwnerMc', forbiddenAccounts: ['OwnerMc'] },
    people: [{ minecraftName: 'Alice', discordId: '111111111111111111', sttAliases: ['alis'] }],
    providers: { anthropic: { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true, acceptedAt: '2026-12-16' } } },
    roles: { player: { provider: 'anthropic', model: 'model-a' } },
  })
  assert.equal(ok.people[0]!.role, 'friend')
  // No implicit claude-login provider: 'anthropic' must be defined (the old default lives only in the private converter).
  assert.throws(() => parseSettings({ version: 1, roles: { player: { provider: 'anthropic', model: 'm' } } }), /'anthropic' is not defined in providers/)
  assert.doesNotThrow(() => parseSettings({ version: 1, roles: { player: { provider: 'fake:openai', model: 'm' } } }))
  // Newer adapters and provider fields (provider/types.ts ProviderConfig).
  const p = parseSettings({
    version: 1,
    providers: {
      codex: { kind: 'openai', adapter: 'cli-subprocess', preset: 'codex', cli: { command: 'codex', args: ['exec'], timeoutSec: 120 }, costMode: 'unknown' },
      gpt: { kind: 'openai', adapter: 'chatgpt-login', subscriptionLogin: { acceptedRisk: true } },
      copilot: { kind: 'custom', adapter: 'copilot-login', subscriptionLogin: { acceptedRisk: false } },
      gem: { kind: 'gemini', adapter: 'openai-compatible', baseUrl: 'https://example.com/v1', modelsUrl: 'https://example.com/models', schemaDialect: 'gemini', apiKeyEnv: 'GEMINI_API_KEY' },
    },
  })
  assert.deepEqual(Object.keys(p.providers), ['codex', 'gpt', 'copilot', 'gem'])
  assert.throws(() => parseSettings({ version: 1, providers: { x: { kind: 'openai', adapter: 'nope' } } }), SettingsError)
  assert.throws(() => parseSettings({ version: 1, providers: { x: { kind: 'openai', adapter: 'cli-subprocess', cli: { shell: true } } } }), SettingsError)
  assert.deepEqual(ok.people[0]!.permissions, [])
})

test('settings: SettingsError lists every issue', () => {
  try {
    parseSettings({ version: 1, language: 'English', people: [{ minecraftName: 'x' }] }, 'cfg')
    assert.fail('should throw')
  } catch (e) {
    assert.ok(e instanceof SettingsError)
    assert.ok(e.issues.length >= 2, e.message)
    assert.match(e.message, /^cfg: invalid settings/)
  }
})

test('migrations: version detection and the 0 → 1 step', () => {
  assert.equal(versionOf({}), 0)
  assert.equal(versionOf({ version: 1 }), 1)
  assert.throws(() => versionOf({ version: 'one' }), SettingsError)
  const input = { bot: { name: 'Botley', wakeWords: ['botley'] }, discord: { guildId: '111111111111111111' }, budget: { dailyUsd: 2 }, memory: { vaultDir: 'x', maxNoteBytes: 100 } }
  const log: string[] = []
  const out = migrate0to1.migrate(input, log)
  assert.equal(out.botName, 'Botley')
  assert.deepEqual((out.voice as any).wakeWords, ['botley'])
  assert.deepEqual((out.channels as any).discord, { guildId: '111111111111111111' })
  assert.deepEqual(out.budgets, { dailyUsd: 2 })
  assert.deepEqual(out.memory, { maxNoteBytes: 100 })
  assert.equal(out.version, 1)
  assert.ok(log.length >= 4)
  // Pure: input untouched.
  assert.deepEqual(input.bot, { name: 'Botley', wakeWords: ['botley'] })
  assert.ok('budget' in input)
  parseSettings(out)
})

test('migrations: runner walks the ordered steps, refuses gaps and future versions', () => {
  const steps: Migration[] = [
    { from: 0, to: 1, migrate: (i, log) => (log.push('a'), { ...i, a: 1 }) },
    { from: 1, to: 2, migrate: (i, log) => (log.push('b'), { ...i, b: 2 }) },
  ]
  const r = runMigrations({}, steps, 2)
  assert.deepEqual(r, { output: { a: 1, b: 2, version: 2 }, from: 0, to: 2, changes: ['a', 'b'] })
  const cur = runMigrations({ version: 2, x: 1 }, steps, 2)
  assert.deepEqual(cur.changes, [])
  assert.throws(() => runMigrations({ version: 3 }, steps, 2), /newer than this build supports/)
  assert.throws(() => runMigrations({ version: 1 }, [steps[0]!], 2), /no migration from version 1/)
  assert.throws(() => runMigrations({}, [{ from: 0, to: 0, migrate: (i) => i }], 1), /does not move forward/)
  assert.equal(MIGRATIONS[MIGRATIONS.length - 1]!.to, SETTINGS_VERSION)
})

test('migrations: loadSettings keeps a .bak of the original, rewrites once, then is idempotent', () => {
  const d = tmp()
  const f = path.join(d, CONFIG_FILE_NAME)
  const original = JSON.stringify({ bot: { name: 'Botley' }, budget: { dailyUsd: 1 } })
  fs.writeFileSync(f, '﻿' + original)
  const r = loadSettings(f)
  assert.equal(r.fromVersion, 0)
  assert.equal(r.settings.botName, 'Botley')
  assert.equal(r.settings.budgets.dailyUsd, 1)
  assert.ok(r.backupFile && fs.existsSync(r.backupFile))
  assert.match(r.backupFile!, /\.bak$/)
  assert.equal(fs.readFileSync(r.backupFile!, 'utf8'), '﻿' + original)
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).version, 1)
  const again = loadSettings(f)
  assert.deepEqual(again.changes, [])
  assert.equal(again.backupFile, undefined)
  assert.deepEqual(fs.readdirSync(d).sort(), [CONFIG_FILE_NAME, `${CONFIG_FILE_NAME}.v0.bak`])
})

test('migrations: write:false leaves the file alone; future, broken and invalid files fail clearly', () => {
  const d = tmp()
  const f = path.join(d, 'c.json')
  fs.writeFileSync(f, JSON.stringify({ bot: { name: 'Botley' } }))
  loadSettings(f, { write: false })
  assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).version, undefined)
  assert.equal(fs.readdirSync(d).length, 1)
  fs.writeFileSync(f, JSON.stringify({ version: SETTINGS_VERSION + 1 }))
  assert.throws(() => loadSettings(f), /newer than this build supports.*\.bak/)
  fs.writeFileSync(f, '{ broken')
  assert.throws(() => loadSettings(f), /broken JSON/)
  fs.writeFileSync(f, '[1]')
  assert.throws(() => loadSettings(f), /top level must be a JSON object/)
  fs.writeFileSync(f, JSON.stringify({ version: 1, people: 'Alice' }))
  assert.throws(() => loadSettings(f), (e: unknown) => e instanceof SettingsError && /people/.test(e.message))
  assert.throws(() => loadSettings(path.join(d, 'missing.json')), /not found/)
})

test('paths: MCMATE_ROOT and MCMATE_CONFIG; no hard-coded drive or user', () => {
  const root = tmp('mcmate-root-')
  const p = installPaths({ MCMATE_ROOT: root })
  assert.equal(p.root, path.resolve(root))
  assert.equal(p.explicitConfig, null)
  assert.deepEqual(p.configCandidates, [path.join(root, LOCAL_CONFIG_FILE_NAME), path.join(root, CONFIG_FILE_NAME)])
  assert.equal(p.dataDir, path.join(root, 'data'))
  assert.equal(p.runtimeDir, path.join(root, '.runtime'))
  const q = installPaths({ MCMATE_ROOT: root, MCMATE_CONFIG: 'alt/my.json' })
  assert.equal(q.explicitConfig, path.join(root, 'alt', 'my.json'))
  assert.deepEqual(q.configCandidates, [q.explicitConfig])
  const abs = path.join(os.tmpdir(), 'abs.json')
  assert.equal(installPaths({ MCMATE_ROOT: root, MCMATE_CONFIG: abs }).explicitConfig, abs)
  // Without MCMATE_ROOT the root is the checkout that contains this build.
  const r = rootDir({})
  assert.ok(fs.existsSync(path.join(r, 'supervisor', 'package.json')) || fs.existsSync(path.join(r, 'packages', 'supervisor', 'package.json')), r)
})

test('paths: checkout root detection for private and open-source layouts', () => {
  const priv = path.join(path.sep, 'x', 'repo')
  const oss = path.join(path.sep, 'y', 'oss')
  const has = (set: string[]) => (p: string) => set.includes(p)
  assert.equal(findCheckoutRoot(path.join(priv, 'supervisor', 'dist', 'settings', 'paths.js'), has([path.join(priv, 'supervisor', 'package.json')])), priv)
  assert.equal(
    findCheckoutRoot(path.join(oss, 'packages', 'supervisor', 'dist', 'settings', 'paths.js'), has([path.join(oss, 'packages', 'supervisor', 'package.json')])),
    oss,
  )
  assert.equal(findCheckoutRoot(path.join(priv, 'a', 'b', 'c', 'paths.js'), () => false), path.resolve(priv))
})

test('paths: resolveConfigPath', () => {
  const root = path.join(path.sep, 'r')
  assert.equal(resolveConfigPath('', root), undefined)
  assert.equal(resolveConfigPath(undefined, root), undefined)
  assert.equal(resolveConfigPath('data/notes', root), path.resolve(root, 'data', 'notes'))
  assert.equal(resolveConfigPath('~/notes', root), path.join(os.homedir(), 'notes'))
  const abs = path.resolve(os.tmpdir(), 'n')
  assert.equal(resolveConfigPath(abs, root), abs)
})

test('load: config.local.json wins over config.json; explicit config must exist', () => {
  const root = tmp('mcmate-load-')
  fs.writeFileSync(path.join(root, CONFIG_FILE_NAME), JSON.stringify({ version: 1, botName: 'FromConfig' }))
  let r = loadInstallSettings({ env: { MCMATE_ROOT: root } })
  assert.equal(r.source, 'file')
  assert.equal(r.settings.botName, 'FromConfig')
  fs.writeFileSync(path.join(root, LOCAL_CONFIG_FILE_NAME), JSON.stringify({ version: 1, botName: 'FromLocal' }))
  r = loadInstallSettings({ env: { MCMATE_ROOT: root } })
  assert.equal(r.settings.botName, 'FromLocal')
  assert.equal(r.file, path.join(root, LOCAL_CONFIG_FILE_NAME))
  fs.writeFileSync(path.join(root, 'other.json'), JSON.stringify({ version: 1, botName: 'FromEnv' }))
  assert.equal(loadInstallSettings({ env: { MCMATE_ROOT: root, MCMATE_CONFIG: 'other.json' } }).settings.botName, 'FromEnv')
  assert.throws(() => loadInstallSettings({ env: { MCMATE_ROOT: root, MCMATE_CONFIG: 'nope.json' } }), /MCMATE_CONFIG points to a missing file/)
  assert.throws(() => findConfigFile(installPaths({ MCMATE_ROOT: root, MCMATE_CONFIG: 'nope.json' })), SettingsError)
})

test('load: fallback only when no file exists, then defaults', () => {
  const root = tmp('mcmate-fb-')
  let called = 0
  const fallback = () => (called++, { settings: { bot: { name: 'Legacy' } }, warnings: ['converted'] })
  const r = loadInstallSettings({ env: { MCMATE_ROOT: root }, fallback })
  assert.equal(r.source, 'fallback')
  assert.equal(r.settings.botName, 'Legacy')
  assert.ok(r.notes.includes('converted'))
  assert.deepEqual(fs.readdirSync(root), [], 'fallback never writes')
  assert.equal(loadInstallSettings({ env: { MCMATE_ROOT: root }, fallback: () => null }).source, 'defaults')
  fs.writeFileSync(path.join(root, LOCAL_CONFIG_FILE_NAME), JSON.stringify({ version: 1 }))
  called = 0
  assert.equal(loadInstallSettings({ env: { MCMATE_ROOT: root }, fallback }).source, 'file')
  assert.equal(called, 0)
  assert.throws(() => loadInstallSettings({ env: { MCMATE_ROOT: tmp() }, fallback: () => ({ settings: [] }) }), /expected an object/)
})
