// mcmate CLI tests: routing, suggestions, setup (answers file + scripted interactive run), subscription-login gate,
// config/models/create plugin, service file generation per OS with a fake platform, locale completeness.
// No network (fetch is replaced by a throwing stub), no real service manager, temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { COMMANDS, GLOBAL_FLAGS, main, suggest } from '../cli.mjs'
import { buildConfig, askAnswers, SetupError } from '../mcmate/setup.mjs'
import { servicePlan } from '../mcmate/service.mjs'
import { pluginFiles } from '../mcmate/plugin.mjs'
import { PROVIDER_PRESETS, RISK_PHRASE } from '../mcmate/providers.mjs'
import { createI18n } from '../i18n.mjs'
import { SUP_DIST, supBuilt } from './layout.mjs'
import { ENTER, scriptedUi } from './wizard-ui.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const FIX = path.join(HERE, 'fixtures', 'mcmate')
const LOCALES = path.join(ROOT, 'locales')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-cli-'))

/** Runs main() with captured output and safe defaults (English, non-interactive, no real spawning). */
async function run(argv, io = {}) {
  const out = [], err = [], spawned = []
  const code = await main(argv, {
    env: { MCMATE_LANG: 'en', ...(io.env ?? {}) },
    out: (s) => out.push(s),
    err: (s) => err.push(s),
    interactive: false,
    spawnSync: (file, args, opts) => { spawned.push({ file, args, opts }); return { status: 0 } },
    runCommand: () => { throw new Error('service manager must not run in tests') },
    now: () => new Date('2026-12-16T10:00:00.000Z'),
    ...io,
  })
  return { code, out: out.join('\n'), err: err.join('\n'), spawned }
}

// ---------------------------------------------------------------- routing and suggestions

// The bridge to the existing implementations is present only in the private checkout; without it the delegated
// commands report "not available" instead of spawning anything.
const delegates = await import('../mcmate/private-delegates.mjs').catch(() => null)
const DELEGATED = Object.keys(COMMANDS).filter((c) => COMMANDS[c].delegate)

test('routing: delegated commands run the implementation with translated flags (or report not available)', async () => {
  const cases = [
    ['start', '--real', '--duration-min', '5', '--no-voice', '--dry-run'],
    ['stop', '--server'],
    ['logs', '--delete', '--days=7'],
    ['status', '--json'],
    ['watch', '15', '--live'],
  ]
  for (const [cmd, ...args] of cases) {
    // Open-source layout: start/stop/status/logs are native (tools/test/mcmate-ops.test.mjs); watch is not available.
    if (!delegates) {
      if (cmd !== 'watch') continue
      const r = await run([cmd, ...args])
      assert.equal(r.code, 1, cmd)
      assert.match(r.err, /is not available in this build/)
      assert.equal(r.spawned.length, 0)
      continue
    }
    const r = await run([cmd, ...args])
    assert.equal(r.code, 0, `${cmd}: ${r.err}`)
    assert.equal(r.spawned.length, 1)
    const raw = args.flatMap((a) => (a.includes('=') ? a.split('=') : [a]))
    const exp = delegates.translate(cmd, raw)
    assert.deepEqual(r.spawned[0].args, [exp.script, ...exp.argv], cmd)
    for (const a of raw) {
      const to = delegates.DELEGATES[cmd].flags[a]
      if (a.startsWith('--') && to !== a) assert.ok(to && exp.argv.includes(to) && !exp.argv.includes(a), `${cmd} ${a} not translated`)
    }
  }
})

test('routing: every English flag of a delegated command is mapped by the bridge', (t) => {
  if (!delegates) return t.skip('no private bridge in this build')
  for (const c of DELEGATED) {
    const mapped = delegates.DELEGATES[c]?.flags ?? {}
    for (const f of Object.keys(COMMANDS[c].flags)) assert.ok(f in mapped, `${c} ${f}`)
  }
  // The private launcher always runs in the background: --detach is dropped, not passed on.
  assert.deepEqual(delegates.translate('start', ['--detach', '--no-voice']).argv, ['baslat', '--ses-yok'])
  assert.deepEqual(delegates.translate('stop', ['--dry-run']).argv, ['durdur', '--kuru'])
})

test('commands: the English command set is fixed (no aliases)', () => {
  assert.deepEqual(Object.keys(COMMANDS).sort(), ['colab', 'config', 'create', 'doctor', 'help', 'knowledge', 'login', 'logs', 'mcp', 'models', 'plugin', 'service', 'setup', 'start', 'status', 'stop', 'test', 'update', 'voice', 'watch'])
  for (const [c, spec] of Object.entries(COMMANDS)) {
    assert.match(c, /^[a-z]+$/)
    for (const f of Object.keys(spec.flags)) assert.match(f, /^--[a-z]+(-[a-z]+)*$/, `${c} ${f}`)
  }
})

test('suggestion: closest English command, no Turkish aliases', async () => {
  assert.equal(suggest('strat', Object.keys(COMMANDS)), 'start')
  assert.equal(suggest('confg', Object.keys(COMMANDS)), 'config')
  assert.equal(suggest('servce', Object.keys(COMMANDS)), 'service')
  assert.equal(suggest('zzzzzz', Object.keys(COMMANDS)), null)

  const r = await run(['strat'])
  assert.equal(r.code, 2)
  assert.match(r.err, /Unknown command: 'strat'\. Did you mean 'mcmate start'\?/)
  assert.equal(r.spawned.length, 0)

  const tr = await run(['--lang', 'tr', 'stpo'])
  assert.match(tr.err, /Bilinmeyen komut: 'stpo'\. Bunu mu demek istedin: 'mcmate stop'\?/)

  const f = await run(['start', '--rael'])
  assert.equal(f.code, 2)
  assert.match(f.err, /Unknown option '--rael' for 'start'\. Did you mean '--real'\?/)

  const sub = await run(['config', 'lsit'])
  assert.equal(sub.code, 2)
  assert.match(sub.err, /Did you mean 'list'\?/)
})

test('help: every command and the global flags are described; help exits 0', async () => {
  const r = await run(['help'])
  assert.equal(r.code, 0)
  for (const c of Object.keys(COMMANDS)) assert.match(r.out, new RegExp(`\\n  ${c} `))
  const c = await run(['service', '--help'])
  assert.equal(c.code, 0)
  assert.match(c.out, /mcmate service <install\|uninstall\|status>/)
  const none = await run([])
  assert.equal(none.code, 2)
})

// ---------------------------------------------------------------- setup

test('setup --answers: writes config.json (English keys, version 1, env names only) and .env with the secrets', async () => {
  const root = tmp()
  const r = await run(['--root', root, 'setup', '--answers', path.join(FIX, 'answers.json')])
  assert.equal(r.code, 0, r.err)
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
  assert.equal(cfg.version, 1)
  assert.equal(cfg.language, 'en')
  assert.deepEqual(Object.keys(cfg.providers), ['anthropic', 'openrouter', 'commandcode', 'ollama'])
  assert.deepEqual(cfg.providers.anthropic, { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' })
  assert.equal(cfg.providers.openrouter.apiKeyEnv, 'MY_OPENROUTER_KEY')
  assert.equal(cfg.providers['commandcode'].baseUrl, 'https://api.commandcode.ai/provider/v1')
  assert.equal(cfg.providers.ollama.apiKeyEnv, undefined)
  assert.deepEqual(cfg.roles.advisor, { provider: 'openrouter', model: 'example/advisor-model' })
  assert.deepEqual(cfg.server, { host: '127.0.0.1', port: 25565, version: '26.3', auth: 'offline', username: 'MateBot' })
  assert.equal(cfg.botName, 'Mate')
  // C11: the owner (name only) is a people[] row with role owner, then the friends.
  assert.deepEqual(cfg.people.map((p) => p.minecraftName), ['Owner', 'Alice', 'Bob'])
  assert.deepEqual(cfg.people[0], { minecraftName: 'Owner', role: 'owner', displayName: 'Owner' })
  assert.equal(cfg.channels.discord.tokenEnv, 'DISCORD_TOKEN')
  assert.deepEqual(cfg.voice.wakeWords, ['Mate'])

  const text = fs.readFileSync(path.join(root, 'config.json'), 'utf8')
  assert.doesNotMatch(text, /example-anthropic-value|example-discord-value/)
  assert.doesNotMatch(r.out + r.err, /example-anthropic-value|example-discord-value/)
  const env = fs.readFileSync(path.join(root, '.env'), 'utf8')
  assert.match(env, /^ANTHROPIC_API_KEY=example-anthropic-value-0001$/m)
  assert.match(env, /^DISCORD_TOKEN=example-discord-value-0002$/m)
  assert.match(env, /^MY_OPENROUTER_KEY=$/m)
  assert.match(env, /^COMMANDCODE_API_KEY=$/m)
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(root, '.env')).mode & 0o777, 0o600)

  // Existing config is kept without --force; .env values survive a re-run.
  const again = await run(['--root', root, 'setup', '--answers', path.join(FIX, 'answers.json')])
  assert.equal(again.code, 1)
  assert.match(again.err, /already exists/)
  fs.writeFileSync(path.join(root, '.env'), 'MY_OPENROUTER_KEY=kept\n')
  const forced = await run(['--root', root, 'setup', '--answers', path.join(FIX, 'answers.json'), '--force'])
  assert.equal(forced.code, 0, forced.err)
  assert.match(fs.readFileSync(path.join(root, '.env'), 'utf8'), /^MY_OPENROUTER_KEY=kept$/m)
})

test('setup: the compiled settings schema (when built) accepts the generated config', async (t) => {
  const schemaFile = path.join(SUP_DIST, 'settings', 'schema.js')
  if (!supBuilt('settings/schema.js')) return t.skip('supervisor not built')
  const { SettingsSchema } = await import(new URL(`file:///${schemaFile.replace(/\\/g, '/')}`).href)
  for (const f of ['answers.json', 'answers-subscription.json']) {
    const { config } = buildConfig(JSON.parse(fs.readFileSync(path.join(FIX, f), 'utf8')))
    const r = SettingsSchema.safeParse(config)
    assert.ok(r.success, `${f}: ${JSON.stringify(r.error?.issues)}`)
  }
})

test('setup: validation errors are reported with i18n messages and nothing is written', async () => {
  const root = tmp()
  const bad = path.join(root, 'bad.json')
  fs.writeFileSync(bad, JSON.stringify({ providers: [{ preset: 'anthropic', apiKeyEnv: 'sk bad' }] }))
  const r = await run(['--root', root, 'setup', '--answers', bad])
  assert.equal(r.code, 2)
  assert.match(r.err, /Invalid environment variable name/)
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false)
  assert.throws(() => buildConfig({ providers: ['anthropic'], server: { username: 'Owner' }, owner: { minecraftName: 'owner' } }), (e) => e instanceof SetupError && e.code === 'botIsOwner')
  assert.throws(() => buildConfig({ providers: ['antigravity'] }), (e) => e.code === 'unknownProvider')
  assert.throws(() => buildConfig({ providers: [] }), (e) => e.code === 'noProviders')
})

// ---------------------------------------------------------------- subscription-login gate

test('gate: subscription login presets need the exact risk phrase (answers file)', async () => {
  const root = tmp()
  const noRisk = path.join(root, 'a.json')
  fs.writeFileSync(noRisk, JSON.stringify({ providers: [{ preset: 'chatgpt-subscription' }] }))
  const r = await run(['--root', root, 'setup', '--answers', noRisk])
  assert.equal(r.code, 2)
  assert.match(r.err, /subscription login/)
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false)
  fs.writeFileSync(noRisk, JSON.stringify({ providers: [{ preset: 'chatgpt-subscription', acceptRisk: 'yes' }] }))
  assert.equal((await run(['--root', root, 'setup', '--answers', noRisk])).code, 2)

  const ok = await run(['--root', root, 'setup', '--answers', path.join(FIX, 'answers-subscription.json')])
  assert.equal(ok.code, 0, ok.err)
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
  assert.deepEqual(cfg.providers['claude-subscription'], {
    kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login',
    subscriptionLogin: { acceptedRisk: true, acceptedAt: '2026-12-16T10:00:00.000Z' },
  })
  assert.equal(cfg.providers['chatgpt-subscription'].subscriptionLogin.acceptedRisk, true)
  assert.equal(fs.existsSync(path.join(root, '.env')), false)
  // Output follows the answers' language (tr).
  assert.match(ok.out, /mcmate login --provider chatgpt-subscription/)
  assert.match(ok.out, /kaydedildi/)
})

test('gate: `mcmate login --provider` asks for the phrase and saves consent only when it matches', async () => {
  const root = tmp()
  const refused = await run(['--root', root, 'login', '--provider', 'chatgpt-subscription'])
  assert.equal(refused.code, 2)
  assert.match(refused.out, /may violate the provider's terms of service/)
  assert.equal(fs.existsSync(path.join(root, 'config.json')), false)

  const said = []
  const prompter = { ask: async (q) => { said.push(q); return 'sure' }, say() {}, close() {} }
  const wrong = await run(['--root', root, 'login', '--provider', 'copilot-subscription'], { interactive: true, prompter })
  assert.equal(wrong.code, 2)
  assert.match(said[0], /Type "I understand"/)

  const ok = await run(['--root', root, 'login', '--provider', 'chatgpt-subscription', '--accept-risk', RISK_PHRASE])
  assert.equal(ok.code, 0, ok.err)
  const cfg = JSON.parse(fs.readFileSync(path.join(root, 'config.json'), 'utf8'))
  assert.equal(cfg.providers['chatgpt-subscription'].subscriptionLogin.acceptedRisk, true)
  // Already accepted: no second warning.
  const again = await run(['--root', root, 'login', '--provider', 'chatgpt-subscription'])
  assert.equal(again.code, 0)
  assert.doesNotMatch(again.out, /may violate/)
  // No Antigravity login path; API-key providers need no login.
  assert.equal((await run(['--root', root, 'login', '--provider', 'antigravity'])).code, 2)
  // Without --provider: the Minecraft account login. The private bridge serves its own checkout only (release
  // fix 26): with another --root the CLI's own login runs, as in the open-source layout (no network here: it fails).
  const mc = await run(['--root', root, 'login'])
  assert.equal(mc.spawned.length, 0)
  assert.equal(mc.code, 1)
  if (delegates) assert.equal((await run(['login'])).spawned[0].args[0], delegates.DELEGATES.login.script)
})

test('setup (interactive, scripted): subscription warning gate, hidden key, defaults', async () => {
  // Görev 39: lists instead of typed values; the key is asked directly (masked) under the standard name.
  const root = tmp()
  const replies = [
    ENTER, // language
    'subscription', 'claude-subscription', 'no thanks', // gate refused -> back to the provider list
    ENTER, 'sk-ant-example-hidden-value-0003', // Anthropic, key (the check cannot reach the network here: kept)
    ENTER, ENTER, ENTER, // player model, advisor model, monthly limit
    ENTER, ENTER, ENTER, ENTER, 'MateBot', ENTER, // this computer, port, version, offline, bot name, no password plugin
    'Owner', true, 'Alice', ENTER, ENTER, // owner, friends: Alice (friend), done
    ENTER, // idle play: Enter = on
    ENTER, ENTER, // Discord, advanced
    ENTER, // save
  ]
  const ui = scriptedUi(replies)
  const answers = await askAnswers({ ui, makeT: (l) => createI18n(l), initialLanguage: 'en', root, fetchImpl: () => { throw new TypeError('offline') } })
  assert.equal(replies.length, 0)
  const shown = ui.shown()
  assert.match(shown, /may violate the provider's terms of service/)
  assert.match(shown, /Skipped claude-subscription/)
  assert.equal(ui.log.filter((l) => l.kind === 'password').length, 1)
  assert.deepEqual(answers.providers, [{ preset: 'anthropic', apiKey: 'sk-ant-example-hidden-value-0003' }])
  assert.equal(answers.botName, 'MateBot')
  assert.equal(answers.budget, undefined, 'no hourly budget question any more')
  assert.doesNotMatch(shown, /Hourly budget|calls per hour|USD per hour/i)
  const { config, secrets: s } = buildConfig(answers)
  assert.equal(config.budgets, undefined)
  assert.equal(config.roles.player.provider, 'anthropic')
  assert.equal(config.roles.player.model, 'claude-haiku-5-5')
  assert.deepEqual(Object.keys(s), ['ANTHROPIC_API_KEY'])
  assert.deepEqual(config.people.map((p) => [p.minecraftName, p.role]), [['Owner', 'owner'], ['Alice', 'friend']])
  assert.match(shown, /When nobody gives the bot a task:/)
  assert.deepEqual(config.autonomy, { enabled: true }, 'Enter = yes')
})

test('setup: idle play (autonomy.enabled), Görev 34: wizard default yes, answers file without the key = on; false kept; bad value refused', () => {
  const base = { providers: ['anthropic'], server: { username: 'MateBot' }, owner: { minecraftName: 'Owner' } }
  assert.deepEqual(buildConfig(base).config.autonomy, { enabled: true })
  assert.deepEqual(buildConfig({ ...base, autonomy: false }).config.autonomy, { enabled: false })
  assert.deepEqual(buildConfig({ ...base, autonomy: { enabled: false } }).config.autonomy, { enabled: false })
  assert.deepEqual(buildConfig({ ...base, autonomy: { enabled: true } }).config.autonomy, { enabled: true })
  assert.throws(() => buildConfig({ ...base, autonomy: 'yes' }), (e) => e instanceof SetupError && e.code === 'autonomy')
  assert.throws(() => buildConfig({ ...base, autonomy: { enabled: 'no' } }), (e) => e instanceof SetupError && e.code === 'autonomy')
  // Codex 6 B02: a value that is written must be valid; only a missing key means on
  for (const bad of [null, {}, { enable: false }, { enabled: false, idleSec: 5 }]) assert.throws(() => buildConfig({ ...base, autonomy: bad }), (e) => e instanceof SetupError && e.code === 'autonomy', JSON.stringify(bad))
})

// ---------------------------------------------------------------- config, models, create plugin

test('config list/get/set: dotted keys, JSON values, secrets refused', async () => {
  const root = tmp()
  assert.equal((await run(['--root', root, 'config', 'get', 'server.port'])).code, 1)
  await run(['--root', root, 'setup', '--answers', path.join(FIX, 'answers.json')])
  const g = await run(['--root', root, 'config', 'get', 'server.port'])
  assert.equal(g.out, '25565')
  assert.equal((await run(['--root', root, 'config', 'set', 'server.port', '25566'])).code, 0)
  assert.equal((await run(['--root', root, 'config', 'get', 'server.port'])).out, '25566')
  const l = await run(['--root', root, 'config'])
  assert.match(l.out, /^server\.host = "127\.0\.0\.1"$/m)
  const secret = await run(['--root', root, 'config', 'set', 'providers.openai.apiKey', 'example-value'])
  assert.equal(secret.code, 2)
  assert.match(secret.err, /looks like a secret/)
  assert.doesNotMatch(fs.readFileSync(path.join(root, 'config.json'), 'utf8'), /example-value"/)
  if (supBuilt('settings/schema.js')) {
    const invalid = await run(['--root', root, 'config', 'set', 'server.port', '"abc"'])
    assert.equal(invalid.code, 1)
    assert.match(invalid.err, /server\.port/)
  }
})

test('models list: reads the cached catalog without network', async () => {
  const root = tmp()
  assert.equal((await run(['--root', root, 'models'])).code, 1)
  fs.mkdirSync(path.join(root, '.runtime'))
  fs.copyFileSync(path.join(FIX, 'models-cache.json'), path.join(root, '.runtime', 'models-cache.json'))
  const r = await run(['--root', root, 'models', 'list'])
  assert.equal(r.code, 0)
  assert.match(r.out, /anthropic: 2 models/)
  assert.match(r.out, /example-model-small/)
  const j = await run(['--root', root, 'models', 'list', '--json', '--provider', 'anthropic'])
  assert.deepEqual(JSON.parse(j.out), { anthropic: ['example-model-large', 'example-model-small'] })
  assert.equal((await run(['--root', root, 'models', 'refresh'])).code, 1) // no providers configured
})

test('create plugin: every kind generates a skeleton whose contract test passes', async () => {
  const dir = tmp()
  for (const kind of ['provider', 'channel', 'stt', 'tts', 'skills']) {
    const r = await run(['create', 'plugin', '--kind', kind, '--name', `demo-${kind}`, '--dir', path.join(dir, kind)])
    assert.equal(r.code, 0, r.err)
    const t = spawnSync(process.execPath, ['--test', 'test/'], { cwd: path.join(dir, kind), encoding: 'utf8' })
    assert.equal(t.status, 0, `${kind}: ${t.stdout}${t.stderr}`)
  }
  const again = await run(['create', 'plugin', '--kind', 'tts', '--name', 'demo-tts', '--dir', path.join(dir, 'tts')])
  assert.equal(again.code, 1)
  const badKind = await run(['create', 'plugin', '--kind', 'provder', '--name', 'x1'])
  assert.equal(badKind.code, 2)
  assert.match(badKind.err, /closest: provider/)
  assert.throws(() => pluginFiles({ kind: 'provider', name: 'Bad Name' }))
})

// ---------------------------------------------------------------- service files per OS

test('service: files and commands per OS (fake platform, nothing installed)', () => {
  const win = servicePlan({ action: 'install', platform: 'win32', root: 'D:\\mcmate', node: 'D:\\node\\node.exe', home: 'D:\\home' })
  assert.equal(win.files[0].path, 'D:\\mcmate\\.runtime\\service\\mcmate-service.cmd')
  assert.match(win.files[0].content, /"D:\\node\\node\.exe" "D:\\mcmate\\tools\\cli\.mjs" start/)
  assert.deepEqual(win.commands[0].slice(0, 7), ['schtasks', '/Create', '/TN', 'mcmate', '/SC', 'ONLOGON', '/RL'])
  assert.deepEqual(servicePlan({ action: 'uninstall', platform: 'win32', root: 'D:\\mcmate', node: 'n', home: 'h' }).commands, [['schtasks', '/Delete', '/TN', 'mcmate', '/F']])

  const lin = servicePlan({ action: 'install', platform: 'linux', root: '/opt/mcmate', node: '/usr/bin/node', home: '/home/user', user: 'alice' })
  assert.equal(lin.files[0].path, '/home/user/.config/systemd/user/mcmate.service')
  assert.match(lin.files[0].content, /^ExecStart=\/usr\/bin\/node \/opt\/mcmate\/tools\/cli\.mjs start --detach$/m)
  assert.match(lin.files[0].content, /^ExecStop=\/usr\/bin\/node \/opt\/mcmate\/tools\/cli\.mjs stop$/m)
  assert.match(lin.files[0].content, /^WantedBy=default\.target$/m)
  assert.deepEqual(lin.commands, [['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable', '--now', 'mcmate.service'], ['loginctl', 'enable-linger', 'alice']])

  const mac = servicePlan({ action: 'install', platform: 'darwin', root: '/Applications/mc mate', node: '/usr/local/bin/node', home: '/Users/Shared/mate', uid: 502 })
  assert.equal(mac.files[0].path, '/Users/Shared/mate/Library/LaunchAgents/io.github.mcmate.plist')
  assert.match(mac.files[0].content, /<string>\/Applications\/mc mate\/tools\/cli\.mjs<\/string>/)
  assert.match(mac.files[0].content, /<key>RunAtLoad<\/key><true\/>/)
  assert.deepEqual(mac.commands, [['launchctl', 'bootstrap', 'gui/502', '/Users/Shared/mate/Library/LaunchAgents/io.github.mcmate.plist']])
  assert.deepEqual(servicePlan({ action: 'status', platform: 'darwin', root: '/r', node: 'n', home: '/h', uid: 502 }).commands, [['launchctl', 'print', 'gui/502/io.github.mcmate']])
  assert.throws(() => servicePlan({ action: 'install', platform: 'aix', root: '/r', node: 'n', home: '/h' }))
})

test('service via CLI: --dry-run prints; install with a stub runner writes the unit and runs the commands', async () => {
  const home = tmp()
  const dry = await run(['service', 'install', '--dry-run'], { platform: 'linux', home, execPath: '/usr/bin/node' })
  assert.equal(dry.code, 0)
  assert.match(dry.out, /\[Service\]/)
  assert.match(dry.out, /Command: systemctl --user enable --now mcmate\.service/)
  assert.equal(fs.existsSync(path.join(home, '.config')), false)

  const ran = []
  const inst = await run(['service', 'install'], { platform: 'linux', home, user: 'alice', execPath: '/usr/bin/node', runCommand: (c, a) => ran.push([c, ...a]) })
  assert.equal(inst.code, 0, inst.err)
  assert.ok(fs.existsSync(path.join(home, '.config', 'systemd', 'user', 'mcmate.service')))
  assert.equal(ran.length, 3)
  const un = await run(['service', 'uninstall'], { platform: 'linux', home, runCommand: (c, a) => ran.push([c, ...a]) })
  assert.equal(un.code, 0)
  assert.equal(fs.existsSync(path.join(home, '.config', 'systemd', 'user', 'mcmate.service')), false)
  const failing = await run(['service', 'install'], { platform: 'darwin', home, runCommand: () => { throw new Error('boom') } })
  assert.equal(failing.code, 1)
  assert.match(failing.err, /service install failed: boom/)
})

// ---------------------------------------------------------------- locales

test('locales: en and tr have the same keys and the same placeholders', () => {
  const en = JSON.parse(fs.readFileSync(path.join(LOCALES, 'en.json'), 'utf8'))
  const tr = JSON.parse(fs.readFileSync(path.join(LOCALES, 'tr.json'), 'utf8'))
  assert.deepEqual(Object.keys(en).filter((k) => !(k in tr)), [], 'missing in tr')
  assert.deepEqual(Object.keys(tr).filter((k) => !(k in en)), [], 'missing in en')
  const vars = (s) => [...String(s).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort()
  for (const k of Object.keys(en)) assert.deepEqual(vars(tr[k]), vars(en[k]), `placeholders differ: ${k}`)
  for (const [k, v] of Object.entries({ ...en, ...tr })) assert.ok(typeof v === 'string' && v.trim(), `empty: ${k}`)
})

test('locales: every key the CLI uses exists in en', () => {
  const en = JSON.parse(fs.readFileSync(path.join(LOCALES, 'en.json'), 'utf8'))
  const need = new Set()
  for (const [c, spec] of Object.entries(COMMANDS)) {
    need.add(`help.${c}`)
    for (const s of spec.subs ?? []) need.add(`help.${c}.${s}`)
    for (const f of Object.keys(spec.flags)) need.add(`flag.${c}.${f.slice(2)}`)
  }
  for (const f of Object.keys(GLOBAL_FLAGS)) need.add(`flag.global.${f.slice(2)}`)
  for (const p of PROVIDER_PRESETS) {
    need.add(`provider.${p.id}`)
    if (p.loginHint) need.add(`setup.login.${p.loginHint}`)
  }
  for (const f of ['cli.mjs', 'cli-args.mjs', 'cli-commands.mjs', 'mcmate/setup.mjs', 'mcmate/wizard.mjs', 'mcmate/first-run.mjs', 'mcmate/voice-install.mjs', 'mcmate/ui.mjs', 'mcmate/doctor.mjs', 'mcmate/status.mjs', 'mcmate/ms-login.mjs', 'mcmate/colab.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, 'tools', f), 'utf8')
    for (const m of src.matchAll(/\bt\('([\w.-]+)'/g)) need.add(m[1])
    for (const m of src.matchAll(/new (?:UsageError|SetupError)\('([\w.-]+)'/g)) need.add(m[1].includes('.') ? m[1] : `setup.error.${m[1]}`)
    for (const m of src.matchAll(/\? '([a-z]+\.[\w.-]+)' : '([a-z]+\.[\w.-]+)'/g)) { need.add(m[1]); need.add(m[2]) }
  }
  for (const a of ['install', 'uninstall']) need.add(`service.done.${a}`)
  for (const r of ['stopped', 'killed', 'gone', 'notOurs', 'failed', 'dryRun']) need.add(`stop.result.${r}`)
  for (const c of ['noProfile', 'attempts', 'unavailable']) need.add(`msLogin.error.${c}`)
  for (const f of ['mcmate/doctor.mjs']) {
    const src = fs.readFileSync(path.join(ROOT, 'tools', f), 'utf8')
    for (const m of src.matchAll(/'(doctor\.[\w.]+)'/g)) need.add(m[1])
  }
  const missing = [...need].filter((k) => !(k in en))
  assert.deepEqual(missing, [])
})
