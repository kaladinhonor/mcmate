// Görev 39: the new setup wizard (six steps, lists, masked keys, summary). Red-green list of the task:
//   key pasted directly -> .env under the standard name, value never in the output
//   a key pasted into the name field -> the "save it as the key?" question
//   a console key NAME typed -> a clear message
//   Ctrl+C -> no file written, one line
//   summary shows the key masked
//   Enter picks the defaults
//   --answers gives the same settings
// plus the masked field itself (one mask character per typed or pasted character, the value never on screen), the key
// check, model lists, monthly limit, owner permission, downloads with progress and the voice set-up plan.
// No network (fetch is faked), temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PassThrough, Writable } from 'node:stream'
import { main } from '../cli.mjs'
import { askAnswers, buildConfig } from '../mcmate/setup.mjs'
import { createI18n } from '../i18n.mjs'
import { checkKey, looksLikeKey, looksLikeKeyName, maskSecret, modelChoices } from '../mcmate/key-check.mjs'
import { parseAddress } from '../mcmate/wizard.mjs'
import { createUi, formatProgress, hyperlink, loadClack } from '../mcmate/ui.mjs'
import { downloadFile } from '../mcmate/download.mjs'
import { SPEECH_MODEL, installSpeechModel, voicePlan } from '../mcmate/voice-install.mjs'
import { permissionImpliesReal, progressLines } from '../cli-commands.mjs'
import { findPreset } from '../mcmate/providers.mjs'
import { CTRL_C, ENTER, fakeProviderFetch, scriptedUi } from './wizard-ui.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }
const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g39-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

const KEY = 'sk-ant-api03-EXAMPLEexampleEXAMPLE0123456789abcdefWXYZ'
const makeT = (l) => createI18n(l)

/** Replies for the shortest path: Enter everywhere, one pasted key, the owner's name. */
const DEFAULT_PATH = (key = KEY) => [
  ENTER, // 1 language (English)
  ENTER, key, // 2 provider (Anthropic), key
  ENTER, ENTER, ENTER, // 3 player model, advisor model, monthly limit (none)
  ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, // 4 where (this computer), port, version (detect), account (offline), bot name, password plugin (no)
  'OwnerMc', ENTER, ENTER, // 5 owner, friends (no), idle play (on)
  ENTER, ENTER, // 6 Discord (no), advanced (no)
  ENTER, // save
]

async function setup(replies, { root = tmp(), fetch = fakeProviderFetch({ keys: [KEY] }), env = {}, argv = [] } = {}) {
  const ui = scriptedUi(replies)
  const out = [], err = []
  const code = await main(['--root', root, 'setup', ...argv], {
    out: (s) => out.push(s), err: (s) => err.push(s), env: { MCMATE_ROOT: root, ...env }, delegates: null, interactive: true, ui, fetch,
    knowledgeRun: async () => ({ code: 0 }), invocation: 'npx mcmate', portCheck: async () => true, now: () => new Date('2026-12-20T10:00:00.000Z'),
  })
  const all = [out.join('\n'), err.join('\n'), ui.shown()].join('\n')
  return { code, out: out.join('\n'), err: err.join('\n'), all, ui, root, replies }
}
const read = (root, f) => { try { return fs.readFileSync(path.join(root, f), 'utf8') } catch { return null } }

// ---------------------------------------------------------------- the task's red-green list

test('key pasted directly: .env gets the standard name ANTHROPIC_API_KEY; the value is never shown or written to the settings', async () => {
  const r = await setup(DEFAULT_PATH())
  assert.equal(r.code, 0, r.all)
  assert.equal(r.replies.length, 0, 'every reply used')
  assert.match(read(r.root, '.env'), new RegExp(`^ANTHROPIC_API_KEY=${KEY}$`, 'm'))
  const cfg = JSON.parse(read(r.root, 'config.json'))
  assert.equal(cfg.providers.anthropic.apiKeyEnv, 'ANTHROPIC_API_KEY')
  assert.ok(!read(r.root, 'config.json').includes(KEY), 'the key is not in config.json')
  assert.ok(!r.all.includes(KEY), 'the key never appears in what the user sees')
  assert.ok(!r.all.includes(KEY.slice(14, 40)), 'not even a middle part of it')
  // The question is about the key itself; "environment variable" does not appear on the basic path.
  const asked = r.ui.log.filter((l) => ['select', 'confirm', 'text', 'password'].includes(l.kind)).map((l) => l.message).join('\n')
  assert.match(asked, /Paste your Anthropic API key \(hidden; Enter = I will add it to \.env later\)/)
  assert.doesNotMatch(asked, /environment variable/i)
  assert.match(r.ui.shown(), /The key works \(sk-ant-…WXYZ, 3 models available\)/)
})

test('summary screen: every choice, the key masked as sk-ant-…WXYZ, then "Save these settings?"; the next step names the install\'s command', async () => {
  const r = await setup(DEFAULT_PATH())
  const note = r.ui.log.find((l) => l.kind === 'note')
  assert.ok(note, 'a summary is shown')
  assert.match(note.message, /^Summary/)
  assert.match(note.message, /AI\s+Anthropic · sk-ant-…WXYZ \(works\)/)
  assert.match(note.message, /Player model\s+claude-haiku-5-5/)
  assert.match(note.message, /Advisor model\s+claude-sonnet-5-5/)
  assert.match(note.message, /Monthly limit\s+No limit/)
  assert.match(note.message, /Server\s+127\.0\.0\.1:25565 · version detected · offline/)
  assert.match(note.message, /Idle\s+It plays on its own/)
  assert.ok(!note.message.includes(KEY))
  const lastQ = r.ui.log.filter((l) => l.kind === 'confirm').at(-1)
  assert.equal(lastQ.message, 'Save these settings?')
  const outro = r.ui.log.find((l) => l.kind === 'outro')
  assert.equal(outro.message, 'Done. Next: npx mcmate start (check first with npx mcmate doctor).')
})

test('Enter picks the defaults: English, Anthropic, Haiku player + Sonnet advisor (marked), this computer :25565, detect, offline "Mate", idle play on', async () => {
  const r = await setup(DEFAULT_PATH())
  const cfg = JSON.parse(read(r.root, 'config.json'))
  assert.equal(cfg.language, 'en')
  assert.deepEqual(cfg.roles.player, { provider: 'anthropic', model: 'claude-haiku-5-5' })
  assert.deepEqual(cfg.roles.advisor, { provider: 'anthropic', model: 'claude-sonnet-5-5' })
  assert.deepEqual(cfg.server, { host: '127.0.0.1', port: 25565, auth: 'offline', username: 'Mate' })
  assert.equal(cfg.botName, 'Mate')
  assert.deepEqual(cfg.autonomy, { enabled: true })
  assert.equal(cfg.budgets, undefined, 'no hourly or monthly limit by default')
  assert.equal(cfg.channels, undefined)
  // Recommended models are marked in the list
  const lists = r.ui.log.filter((l) => l.kind === 'options').map((l) => l.message)
  assert.ok(lists.some((l) => l.startsWith('claude-haiku-5-5 (recommended for the player: fast and cheap)')), lists.join('\n'))
  assert.ok(lists.some((l) => l.startsWith('claude-sonnet-5-5 (recommended for the advisor: smarter)')))
  // Step indicator with a title and one sentence
  const steps = r.ui.log.filter((l) => l.kind === 'step').map((l) => l.message.split('\n')[0])
  assert.deepEqual(steps, ['Step 1/6: Language', 'Step 2/6: AI model provider', 'Step 3/6: Models', 'Step 4/6: Minecraft server', 'Step 5/6: You and the bot', 'Step 6/6: Extras'])
  assert.ok(r.ui.log.filter((l) => l.kind === 'step').every((l) => l.message.split('\n')[1]?.length > 10), 'every step has a sentence')
})

test('a key pasted into the variable-name field (advanced): "This looks like a key, not a name. Save it as the key?" — yes saves it as the key', async () => {
  const replies = [
    ENTER, ENTER, ENTER, // language, Anthropic, no key now (Enter = later)
    ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, // models, monthly, server
    ENTER, ENTER, ENTER, // owner (skip), friends, idle
    ENTER, true, // Discord no, advanced YES
    KEY, true, // the key pasted where the NAME is asked -> save it as the key? yes
    ENTER, ENTER, ENTER, // hourly calls, USD per hour, USD per day (defaults)
    ENTER, // another provider for the advisor? no
    ENTER, // save
  ]
  const r = await setup(replies)
  assert.equal(r.code, 0, r.all)
  assert.equal(r.replies.length, 0)
  const q = r.ui.log.find((l) => l.kind === 'confirm' && /looks like a key/.test(l.message))
  assert.ok(q, 'the recovery question is asked')
  assert.equal(r.ui.errors.length, 0, 'no error was shown for it')
  assert.match(read(r.root, '.env'), new RegExp(`^ANTHROPIC_API_KEY=${KEY}$`, 'm'))
  assert.equal(JSON.parse(read(r.root, 'config.json')).providers.anthropic.apiKeyEnv, 'ANTHROPIC_API_KEY')
  assert.match(r.ui.shown(), /Saved as the key \(sk-ant-…WXYZ\); the name stays ANTHROPIC_API_KEY/)
  assert.ok(!r.all.includes(KEY))
})

test('a console key NAME: in the key field it is explained and asked again; in the name field it is explained and the default kept', async () => {
  // Key field: "mcmate-agent" is the key's name on console.anthropic.com
  const replies = [ENTER, ENTER, 'mcmate-agent', KEY, ...DEFAULT_PATH().slice(3)]
  const r = await setup(replies)
  assert.equal(r.code, 0, r.all)
  assert.deepEqual(r.ui.errors, ["That looks like the key's name from the website. Paste the key itself: a long text that starts with sk-ant-."])
  assert.match(read(r.root, '.env'), /^ANTHROPIC_API_KEY=sk-ant-/m)

  // Name field (advanced): the old message "Invalid environment variable name" is gone; it says what is wanted.
  const r2 = await setup([
    ENTER, ENTER, KEY, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, true,
    'mcmate-agent', ENTER, // name field: console name -> explained; Enter keeps ANTHROPIC_API_KEY
    ENTER, ENTER, ENTER, ENTER, ENTER,
  ])
  assert.equal(r2.code, 0, r2.all)
  // Görev 40 (E01): the typed value is not repeated in the message.
  assert.match(r2.ui.shown(), /That looks like the key's name on the provider's website\. This field wants the name of the variable in the \.env file, like ANTHROPIC_API_KEY\. Press Enter to keep ANTHROPIC_API_KEY\./)
  assert.equal(JSON.parse(read(r2.root, 'config.json')).providers.anthropic.apiKeyEnv, 'ANTHROPIC_API_KEY')
})

test('Ctrl+C at any question: nothing is written, one line, exit 130', async () => {
  for (const at of [0, 2, 7, 14, 17]) {
    const replies = DEFAULT_PATH().slice(0, at)
    replies.push(CTRL_C)
    const r = await setup(replies)
    assert.equal(r.code, 130, `at ${at}`)
    assert.deepEqual(fs.readdirSync(r.root), [], `no file at ${at}`)
    assert.equal(r.out, 'Setup cancelled. Nothing was saved.')
  }
  // "No" on the summary screen: nothing written either
  const no = DEFAULT_PATH()
  no[no.length - 1] = false
  const r = await setup(no)
  assert.equal(r.code, 1)
  assert.deepEqual(fs.readdirSync(r.root), [])
})

test('--answers gives the same settings as the wizard (answers file format unchanged)', async () => {
  const ui = scriptedUi(DEFAULT_PATH())
  const answers = await askAnswers({ ui, makeT, root: tmp(), fetchImpl: fakeProviderFetch({ keys: [KEY] }) })
  const r = await setup(DEFAULT_PATH())
  const file = path.join(tmp(), 'answers.json')
  fs.writeFileSync(file, JSON.stringify(answers))
  const root2 = tmp()
  const out = []
  const code = await main(['--root', root2, 'setup', '--answers', file, '--skip-knowledge'], { out: (s) => out.push(s), err: (s) => out.push(s), env: { MCMATE_ROOT: root2 }, delegates: null, interactive: false, invocation: 'mcmate' })
  assert.equal(code, 0, out.join('\n'))
  assert.deepEqual(JSON.parse(read(root2, 'config.json')), JSON.parse(read(r.root, 'config.json')))
  assert.equal(read(root2, '.env'), read(r.root, '.env'))
  assert.ok(out.join('\n').includes('Done. Next: mcmate start (check first with mcmate doctor).'))
  // An older answers file (Görev 20 shape, hourly budget, env names) still builds
  const old = buildConfig({ language: 'en', providers: [{ preset: 'anthropic', apiKeyEnv: 'MY_KEY' }], budget: { maxCallsPerHour: 400 }, server: { host: '127.0.0.1', port: 25565, auth: 'offline', username: 'MateBot' } })
  assert.deepEqual(old.config.budgets, { player: { maxCallsPerHour: 400 } })
  assert.equal(old.config.providers.anthropic.apiKeyEnv, 'MY_KEY')
})

// ---------------------------------------------------------------- more of the flow

test('a refused key: the reason is said and the user can paste it again', async () => {
  const replies = [ENTER, ENTER, 'sk-ant-api03-WRONGwrongWRONG0123456789abcdefWXYZ', 'retry', KEY, ...DEFAULT_PATH().slice(3)]
  const r = await setup(replies)
  assert.equal(r.code, 0, r.all)
  assert.match(r.ui.shown(), /Anthropic refused this key \(HTTP 401\)\. It may be copied incompletely, deleted, or out of credit\./)
  assert.match(read(r.root, '.env'), new RegExp(`^ANTHROPIC_API_KEY=${KEY}$`, 'm'))
  assert.ok(!r.all.includes('WRONGwrongWRONG'))
})

test('no network: the key is kept and the bundled recommended models are offered', async () => {
  const r = await setup(DEFAULT_PATH(), { fetch: async () => { throw new TypeError('fetch failed') } })
  assert.equal(r.code, 0, r.all)
  assert.match(r.ui.shown(), /Could not reach Anthropic to check the key \(sk-ant-…WXYZ\); it is saved anyway/)
  const cfg = JSON.parse(read(r.root, 'config.json'))
  assert.equal(cfg.roles.player.model, 'claude-haiku-5-5')
  assert.doesNotMatch(r.ui.shown(), /models refresh/, 'the user is not sent to `mcmate models refresh`')
})

test('monthly limit, remote server with permission, Microsoft account, friends and Discord with a masked token', async () => {
  const TOKEN = 'MTA4ODQ0NzE5MDY5NzY4NzQ4OA.GmXyZa.ExampleExampleExampleExample1234'
  const replies = [
    'tr', // Türkçe
    ENTER, KEY, ENTER, ENTER, 25, // monthly $25
    'remote', 'play.example.net:25570', ENTER, ENTER, // address, detect, Microsoft (default for remote)
    ENTER, // sign in after saving? yes
    true, // allowed to play? yes
    'OwnerMc', 'Mate', true, 'Alice', 'trusted', ENTER, ENTER, // owner, bot name, friends: Alice (trusted), done; idle on
    true, 'Mate Bot', TOKEN, '111111111111111111', ENTER, '222222222222222222', ENTER, // Discord: name->error, token, server ID, no text channel, owner ID, Alice's ID none
    false, // voice no
    ENTER, // advanced no
    ENTER, // save
    false, // open the browser? no (Microsoft sign-in after saving)
  ]
  const ms = []
  const root = tmp()
  const ui = scriptedUi(replies)
  const out = []
  const code = await main(['--root', root, 'setup'], {
    out: (s) => out.push(s), err: (s) => out.push(s), env: { MCMATE_ROOT: root }, delegates: null, interactive: true, ui, fetch: fakeProviderFetch({ keys: [KEY] }),
    knowledgeRun: async () => ({ code: 0 }), invocation: 'mcmate', msAuth: null, msLoginOptions: {},
  })
  void ms
  assert.equal(replies.length, 0)
  assert.ok([0].includes(code), out.join('\n') + ui.shown())
  const cfg = JSON.parse(read(root, 'config.json'))
  assert.equal(cfg.language, 'tr')
  assert.deepEqual(cfg.budgets, { monthlyUsd: 25 })
  assert.equal(cfg.server.host, 'play.example.net')
  assert.equal(cfg.server.port, 25570)
  assert.equal(cfg.server.auth, 'microsoft')
  assert.equal(cfg.server.ownerPermission.confirmed, true)
  assert.equal(permissionImpliesReal(cfg), true, 'mcmate start needs no --real for this server')
  assert.equal(cfg.channels.discord.tokenEnv, 'DISCORD_TOKEN')
  assert.equal(cfg.channels.discord.guildId, '111111111111111111')
  assert.equal(cfg.people.find((p) => p.minecraftName === 'Alice').role, 'trusted')
  assert.equal(cfg.people.find((p) => p.role === 'owner').discordId, '222222222222222222')
  assert.match(read(root, '.env'), new RegExp(`^DISCORD_TOKEN=${TOKEN.replace(/\./g, '\\.')}$`, 'm'))
  const shown = [out.join('\n'), ui.shown()].join('\n')
  assert.ok(!shown.includes(TOKEN) && !shown.includes(KEY))
  assert.ok(ui.errors.some((e) => /botun adı gibi görünüyor/.test(e)), 'a name in the token field is explained (Turkish)')
  assert.match(shown, /Botun play\.example\.net sunucusunda oynamasına izin var mı\?/)
  assert.match(shown, /Discord sunucu ID'si \(Enter = geç\)/)
  assert.match(shown, /Geliştirici Modu/)
  assert.match(shown, /Adım 3\/6: Modeller/)
})

test('permission "no or not sure": not recorded, said plainly; start would still refuse (no implied --real)', async () => {
  const ui = scriptedUi([ENTER, ENTER, KEY, ENTER, ENTER, ENTER, 'remote', 'mc.example.org', ENTER, 'offline', 'BotMc', ENTER, false, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER])
  const a = await askAnswers({ ui, makeT, root: tmp(), fetchImpl: fakeProviderFetch({ keys: [KEY] }) })
  assert.equal(a.server.ownerPermission, undefined)
  assert.match(ui.shown(), /Not recorded: the bot will not join mc\.example\.org until you confirm it/)
  assert.equal(permissionImpliesReal(buildConfig(a).config), false)
  assert.equal(permissionImpliesReal({ server: { host: '127.0.0.1', ownerPermission: { confirmed: true } } }), false, 'a local server never implies --real')
  assert.equal(permissionImpliesReal({ server: { host: 'a.example', ownerPermission: { confirmed: true, host: 'b.example' } } }), false, 'permission for another host')
})

test('other providers: OpenRouter live list, Ollama local models, a coding plan (no monthly question), harness tool', async () => {
  // OpenRouter: key endpoint + model list; the player (gateway) needs a concrete model from the list
  const calls = []
  const orFetch = async (url, init = {}) => {
    calls.push(String(url))
    const auth = init.headers?.Authorization
    if (String(url).endsWith('/key')) return { status: auth === 'Bearer sk-or-v1-0123456789abcdef0123456789abcdef' ? 200 : 401, json: async () => ({}) }
    return { status: 200, json: async () => ({ data: [{ id: 'openai/gpt-6-luna' }, { id: 'qwen/qwen3-coder' }] }) }
  }
  const ui = scriptedUi([ENTER, 'openrouter', 'sk-or-v1-0123456789abcdef0123456789abcdef', ENTER, 'qwen/qwen3-coder', ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER])
  const a = await askAnswers({ ui, makeT, root: tmp(), fetchImpl: orFetch })
  assert.equal(a.roles.player.model, 'openai/gpt-6-luna')
  assert.equal(a.roles.advisor.model, 'qwen/qwen3-coder')
  assert.ok(calls.some((u) => u.endsWith('/api/v1/key')))
  // Ollama: no key question; installed models offered
  const oll = async () => ({ status: 200, json: async () => ({ data: [{ id: 'qwen3:8b' }] }) })
  const u2 = scriptedUi([ENTER, 'ollama', ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER])
  const a2 = await askAnswers({ ui: u2, makeT, root: tmp(), fetchImpl: oll })
  assert.equal(a2.playerMode, 'local')
  assert.equal(a2.roles.player.model, 'qwen3:8b')
  assert.ok(!u2.log.some((l) => l.kind === 'password'), 'no key is asked for Ollama')
  assert.match(u2.shown(), /Ollama is running \(1 models installed\)/)
  // A coding plan: no monthly question (flat rate)
  const u3 = scriptedUi([ENTER, 'plan', 'zai', ENTER, 'glm-5', ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER])
  const a3 = await askAnswers({ ui: u3, makeT, root: tmp(), fetchImpl: async () => ({ status: 404, json: async () => ({}) }) })
  assert.equal(a3.providers[0].preset, 'zai')
  assert.equal(a3.budget, undefined)
  assert.ok(!u3.log.some((l) => /Monthly spending limit/.test(l.message)))
  // Harness tool (OpenCode): concrete default model, effort medium/high, no key
  const u4 = scriptedUi([ENTER, 'tool', 'opencode', ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER])
  const a4 = await askAnswers({ ui: u4, makeT, root: tmp() })
  assert.deepEqual(a4.roles.player, { provider: 'opencode', model: 'opencode/big-pickle', effort: 'medium' })
  assert.deepEqual(a4.roles.advisor, { provider: 'opencode', model: 'opencode/big-pickle', effort: 'high' })
  assert.equal(a4.playerMode, 'harness')
})

test('subscription login keeps the typed risk phrase; refusing it returns to the provider list', async () => {
  const ui = scriptedUi([ENTER, 'subscription', 'chatgpt-subscription', 'no', ENTER, KEY, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER])
  const a = await askAnswers({ ui, makeT, root: tmp(), fetchImpl: fakeProviderFetch({ keys: [KEY] }) })
  assert.match(ui.shown(), /may violate the provider's terms of service/)
  assert.match(ui.shown(), /Skipped chatgpt-subscription/)
  assert.deepEqual(a.providers.map((p) => p.preset), ['anthropic'])
})

test('voice: language as a list; missing local parts are offered for download after saving (no venv / pip commands shown)', async () => {
  const readiness = () => ({
    stt: { needed: true, ok: false, model: 'seda-v0.2', path: '/v/modeller/seda-v0.2', missing: ['/v/modeller/seda-v0.2/encoder.int8.onnx', '/v/modeller/seda-v0.2/tokens.txt'] },
    kws: { needed: true, ok: false, model: 'seda-v0.2', path: '/v/modeller/seda-v0.2', missing: ['/v/modeller/seda-v0.2/encoder.int8.onnx'] },
    tts: { needed: true, ok: false, scriptOk: true, python: '/v/tts/.venv/bin/python', script: '/v/tts/server.py' },
  })
  const replies = [ENTER, ENTER, KEY, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER, ENTER,
    true, ENTER, ENTER, ENTER, // Discord yes, token later, no server ID, no text channel (no owner -> no owner ID)
    true, '333333333333333333', 'tr', ENTER, // voice yes, voice channel, Turkish, install after saving: yes
    ENTER, ENTER]
  const ui = scriptedUi([...replies])
  const a = await askAnswers({ ui, makeT, root: tmp(), fetchImpl: fakeProviderFetch({ keys: [KEY] }), readiness, nodeVersion: '24.17.0' })
  assert.deepEqual(a.voice, { enabled: true, language: 'tr' })
  assert.equal(a.voiceInstall, true)
  assert.match(ui.shown(), /the speech model \(about 67 MB, licence CC BY-SA 4\.0\)/)
  assert.doesNotMatch(ui.shown(), /venv|pip install|Speech-to-text model/i)
  assert.doesNotMatch(ui.shown(), /too old for Discord voice/)
  // Görev 38: an older Node is said in the wizard, not first at `mcmate start`.
  const old = scriptedUi([...replies])
  await askAnswers({ ui: old, makeT, root: tmp(), fetchImpl: fakeProviderFetch({ keys: [KEY] }), readiness, nodeVersion: '24.15.0' })
  assert.match(old.shown(), /Node\.js 24\.15\.0 is too old for Discord voice \(it needs 24\.17\.0/)
  const plan = await voicePlan({ config: {}, root: '/r', readiness })
  assert.deepEqual(plan.model.missing, ['encoder.int8.onnx', 'tokens.txt'])
  assert.equal(plan.tts.requirements.replace(/\\/g, '/'), '/v/tts/requirements.lock.txt')
})

// ---------------------------------------------------------------- masked field on a real terminal stream

function fakeTerminal() {
  const input = new PassThrough()
  input.isTTY = true
  input.setRawMode = () => input
  let screen = ''
  const output = new Writable({ write(c, e, cb) { screen += c.toString(); cb() } })
  output.isTTY = true
  output.columns = 100
  output.rows = 30
  return { input, output, screen: () => screen }
}

test('masked key field (clack): one mask character per typed or pasted character, masked after Enter, the value never on screen', async (t) => {
  if (!(await loadClack())) { t.skip('@clack/prompts is not installed in this tree'); return }
  const term = fakeTerminal()
  const ui = await createUi({ input: term.input, output: term.output, env: { NO_COLOR: '1' } })
  const p = ui.password({ message: 'Paste your Anthropic API key' })
  await new Promise((r) => setTimeout(r, 20))
  term.input.write('sk-a') // typed
  await new Promise((r) => setTimeout(r, 20))
  term.input.write(KEY.slice(4)) // pasted rest
  await new Promise((r) => setTimeout(r, 20))
  term.input.write('\r')
  const v = await p
  assert.equal(v, KEY)
  const screen = term.screen()
  assert.ok(!screen.includes(KEY) && !screen.includes('EXAMPLEexample') && !screen.includes('sk-ant'), 'no part of the key is drawn')
  const masks = screen.match(/[▪•*]+/g) ?? []
  assert.ok(masks.some((m) => m.length === KEY.length), `a mask as long as the key is shown (got ${masks.map((m) => m.length)})`)
  assert.ok(masks.some((m) => m.length === 4), 'the typed part is masked while typing')
  for (let n = 1; n <= KEY.length; n++) assert.ok(masks.some((m) => m.length === n), `mask of ${n} characters drawn`)
})

test('masked key field (no-dependency line UI): stars while typing and pasting, nothing else echoed', async () => {
  const term = fakeTerminal()
  const ui = await createUi({ input: term.input, output: term.output, env: {}, kind: 'line' })
  const p = ui.password({ message: 'Key' })
  term.input.write('sk-a')
  term.input.write(`${KEY.slice(4)}\r`)
  assert.equal(await p, KEY)
  ui.close()
  assert.ok(!term.screen().includes('EXAMPLEexample'))
  assert.ok(term.screen().includes('*'.repeat(KEY.length - 4)) || term.screen().includes('*'.repeat(KEY.length)))
})

test('Ctrl+C in a list (clack): UiCancelled', async (t) => {
  if (!(await loadClack())) { t.skip('no clack'); return }
  const term = fakeTerminal()
  const ui = await createUi({ input: term.input, output: term.output, env: { NO_COLOR: '1' } })
  const p = ui.select({ message: 'Language', options: [{ value: 'en', label: 'English' }, { value: 'tr', label: 'Türkçe' }] })
  await new Promise((r) => setTimeout(r, 20))
  term.input.write('\u0003')
  await assert.rejects(p, (e) => e.name === 'UiCancelled')
})

test('yes/no with one key: y/n always, e/h in Turkish; Enter = default (clack)', async (t) => {
  if (!(await loadClack())) { t.skip('no clack'); return }
  for (const [key, keys, want, initialValue] of [['y', {}, true, false], ['n', {}, false, true], ['e', { yes: ['e'], no: ['h'] }, true, false], ['h', { yes: ['e'], no: ['h'] }, false, true], ['\r', {}, true, true], ['\r', {}, false, false]]) {
    const term = fakeTerminal()
    const ui = await createUi({ input: term.input, output: term.output, env: { NO_COLOR: '1' } })
    ui.setKeys(keys)
    const p = ui.confirm({ message: 'OK?', initialValue })
    await new Promise((r) => setTimeout(r, 15))
    term.input.write(key)
    assert.equal(await p, want, `${JSON.stringify(key)} ${JSON.stringify(keys)}`)
  }
})

// ---------------------------------------------------------------- helpers

test('maskSecret / looksLikeKey / looksLikeKeyName', () => {
  assert.equal(maskSecret(KEY), 'sk-ant-…WXYZ')
  assert.equal(maskSecret('sk-or-v1-0123456789abcdef0123'), 'sk-or-v1-…0123')
  assert.equal(maskSecret('short'), '••••••••')
  assert.equal(maskSecret('abcdefghijklmnop'), '••••…mnop')
  for (const k of [KEY, 'sk-proj-abcdefghijklmnopqrstuvwxyz', 'AIzaSyD-abcdefghijklmnopqrstuvwxyz0123', 'MTA4ODQ0NzE5MDY5NzY4NzQ4OA.GmXyZa.ExampleExampleExample1234']) assert.equal(looksLikeKey(k), true, k)
  for (const k of ['ANTHROPIC_API_KEY', 'mcmate-agent', 'DISCIRD_TOKEN', '']) assert.equal(looksLikeKey(k), false, k)
  for (const n of ['mcmate-agent', 'mcmate-ajan', 'my key', 'bot.key']) assert.equal(looksLikeKeyName(n), true, n)
  for (const n of [KEY, '111111111111111111', '']) assert.equal(looksLikeKeyName(n), false, n)
})

test('checkKey: free model list, refused, unknown; the key is never in a result', async () => {
  const pr = findPreset('anthropic')
  const calls = []
  const ok = await checkKey({ preset: pr, key: KEY, fetchImpl: fakeProviderFetch({ keys: [KEY], calls }) })
  assert.deepEqual(ok, { ok: true, models: ['claude-haiku-5-5', 'claude-sonnet-5-5', 'claude-opus-5-5'] })
  assert.equal(calls[0].url, 'https://api.anthropic.com/v1/models?limit=1000')
  assert.deepEqual(await checkKey({ preset: pr, key: 'sk-ant-bad', fetchImpl: fakeProviderFetch({ keys: [KEY] }) }), { ok: false, reason: 'refused', status: 401 })
  assert.deepEqual(await checkKey({ preset: pr, key: KEY, fetchImpl: async () => { throw new TypeError('x') } }), { ok: null, reason: 'network' })
  assert.deepEqual(await checkKey({ preset: findPreset('zai'), key: KEY, fetchImpl: async () => ({ status: 404 }) }), { ok: null, reason: 'noCheck', status: 404 })
  assert.equal((await checkKey({ preset: findPreset('gemini'), key: 'AIza' + 'x'.repeat(35), fetchImpl: async (u) => { calls.push({ url: u }); return { status: 200, json: async () => ({ data: [{ id: 'models/gemini-3-flash' }] }) } } })).models[0], 'gemini-3-flash')
  assert.match(calls.at(-1).url, /generativelanguage\.googleapis\.com\/v1beta\/openai\/models$/)
})

test('modelChoices: recommended first and default; live list wins', () => {
  assert.deepEqual(modelChoices({ presetId: 'anthropic', role: 'advisor' }).initial, 'claude-sonnet-5-5')
  assert.deepEqual(modelChoices({ presetId: 'anthropic', role: 'player', live: ['claude-opus-5-5', 'claude-haiku-5-5'] }).options.map((o) => o.value), ['claude-haiku-5-5', 'claude-opus-5-5'])
  assert.deepEqual(modelChoices({ presetId: 'openai', role: 'player', live: [] }).options, [])
})

test('parseAddress', () => {
  assert.deepEqual(parseAddress('play.example.net'), { host: 'play.example.net' })
  assert.deepEqual(parseAddress('play.example.net:25570'), { host: 'play.example.net', port: 25570 })
  assert.deepEqual(parseAddress('[::1]:25565'), { host: '::1', port: 25565 })
  for (const bad of ['', 'a b', 'x:99999', 'http://x', 'user@host']) assert.equal(parseAddress(bad), null, bad)
})

test('downloads: progress (percent, MB, speed, time left), size + sha256 checked, no half file on failure', async () => {
  const dir = tmp()
  const data = Buffer.alloc(300_000, 7)
  const sha = (await import('node:crypto')).createHash('sha256').update(data).digest('hex')
  const fetchStream = (buf) => async () => ({
    ok: true, status: 200, headers: { get: (n) => (n === 'content-length' ? String(buf.length) : null) },
    body: new ReadableStream({ start(c) { for (let i = 0; i < buf.length; i += 65536) c.enqueue(new Uint8Array(buf.subarray(i, i + 65536))); c.close() } }),
  })
  const seen = []
  const r = await downloadFile({ url: 'https://x/f', dest: path.join(dir, 'f.bin'), size: data.length, sha256: sha, fetchImpl: fetchStream(data), onProgress: (p) => seen.push(p), everyMs: 0 })
  assert.equal(r.bytes, data.length)
  assert.equal(seen.at(-1).done, data.length)
  assert.equal(seen.at(-1).total, data.length)
  await assert.rejects(downloadFile({ url: 'https://x/g', dest: path.join(dir, 'g.bin'), sha256: '0'.repeat(64), fetchImpl: fetchStream(data) }), /checksum/)
  assert.ok(!fs.existsSync(path.join(dir, 'g.bin')) && !fs.existsSync(path.join(dir, 'g.bin.part')))
  assert.equal(formatProgress({ done: 31 * 1048576, total: 73.4 * 1048576, rate: 4.2 * 1048576 }), '42% · 31.0 / 73.4 MB · 4.2 MB/s · 10 s left')
  assert.equal(formatProgress({ done: 12, total: 40, unit: 'count', label: 'torch' }), '30% · 12/40 · torch')
  // speech model: the pinned files, one progress over all
  const files = new Map(SPEECH_MODEL.files.map((f) => [f.name, f]))
  assert.equal(SPEECH_MODEL.revision.length, 40)
  const calls = []
  await assert.rejects(installSpeechModel({ dir, missing: ['tokens.txt'], fetchImpl: async (u) => { calls.push(u); return fetchStream(Buffer.from('x'))() } }), /size/)
  assert.equal(calls[0], `https://huggingface.co/atasoglu/seda-v0.2/resolve/${SPEECH_MODEL.revision}/tokens.txt`)
  assert.ok(files.get('encoder.int8.onnx').size > 70e6)
})

test('knowledge download: "@progress" lines become a progress bar and are not printed', () => {
  const ui = scriptedUi([])
  const bars = progressLines(ui, (k, v) => `${v.time} left`)
  assert.equal(bars.take('@progress {"label":"server.jar","done":10,"total":100,"rate":5}'), true)
  assert.equal(bars.take('[game] 26.3: jar, 120 files'), false)
  assert.equal(bars.take('[wiki] 25/212 pages'), true, 'the page counter repeats the bar')
  assert.equal(progressLines(null, () => '').take('[wiki] 25/212 pages'), false, 'printed as before without a progress bar')
  assert.equal(bars.take('@progress {"label":"server.jar","done":100,"total":100,"final":true}'), true)
  bars.end()
  assert.equal(ui.log.filter((l) => l.kind === 'progress').length, 3)
})

test('links: OSC 8 only where the terminal supports it', () => {
  const tty = { isTTY: true }
  assert.equal(hyperlink('https://x.example/a', 'https://x.example/a', { env: {}, stream: tty }), 'https://x.example/a')
  assert.equal(hyperlink('https://x.example/a', 'https://x.example/a', { env: { WT_SESSION: '1' }, stream: tty }), '\u001b]8;;https://x.example/a\u0007https://x.example/a\u001b]8;;\u0007')
  assert.equal(hyperlink('https://x.example/a', 'x', { env: { WT_SESSION: '1' }, stream: { isTTY: false } }), 'x (https://x.example/a)')
})
