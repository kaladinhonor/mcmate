// Task 26 doctor fixes: B7 (Node 24.17 only for Discord voice), Y15 (one line per selected voice part), Y07 (a
// damaged spend ledger is an error, never "budget left"), V2 (the harness probe gets a reduced environment),
// V1 (isolated Claude config folder size). Temp folders only; no network, no real keys, nothing is started.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CLAUDE_CONFIG_SUBDIR, dirSize, harnessVersion, ledgerFault, loadVoiceReadiness, runDoctor, voiceChecks, voiceWanted } from '../mcmate/doctor.mjs'
import { voiceSetupNotes } from '../mcmate/setup.mjs'
import { createI18n } from '../i18n.mjs'
import { ROOT } from './layout.mjs'

const DISCORD = { guildId: '111111111111111111', voiceChannelId: '222222222222222222', textChannelId: '333333333333333333' }
const mkRoot = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-doctor-'))
const NO_VOICE = () => null

async function doctorWith(cfg, { nodeVersion = '24.17.0', env = {}, root = mkRoot(), quick = true, voiceCheck = NO_VOICE } = {}) {
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, ...cfg }))
  const report = await runDoctor({ root, configFile, env, quick, portCheck: async () => true, nodeVersion, voiceCheck, harnessCheck: () => ({ found: true, version: '1.0.0' }) })
  return { root, report, find: (id) => report.checks.find((c) => c.id === id) }
}

// A voiceReadiness result (shape of packages/voice/src/model-files.js) for a fake install.
function readiness(root, over = {}) {
  const dir = path.join(root, 'packages', 'voice')
  const model = (name, ok) => ({ needed: true, ok, model: name, path: path.join(dir, 'modeller', name), missing: ok ? [] : [path.join(dir, 'modeller', name, 'encoder.onnx'), path.join(dir, 'modeller', name, 'tokens.txt')], hint: '' })
  return {
    voiceDir: dir, provider: 'local', wakeMode: 'kws', voiceInput: 'off',
    stt: model('seda-v0.2', false),
    kws: { ...model('seda-v0.2', false), cloudSttWithoutKws: false },
    tts: { needed: true, ok: false, python: path.join(dir, 'tts', '.venv', 'bin', 'python'), script: path.join(dir, 'tts', 'server.py'), pythonOk: false, scriptOk: true, hint: '' },
    cloud: { needed: false, ok: true, stt: false, tts: false, missingKeys: [], error: null, hint: '' },
    ...over,
  }
}

test('B7: a voice section alone does not demand Node 24.17; Discord voice does', async () => {
  // Before the fix this configuration failed doctor (and stopped `mcmate start`) on Node 24.0-24.16.
  assert.equal((await doctorWith({ voice: { language: 'en' } }, { nodeVersion: '24.15.0' })).find('node.voice'), undefined)
  assert.equal((await doctorWith({ voice: { language: 'en' }, channels: { discord: { tokenEnv: 'DISCORD_TOKEN', textChannelId: DISCORD.textChannelId } } }, { nodeVersion: '24.15.0' })).find('node.voice'), undefined, 'text-only Discord')
  const on = await doctorWith({ channels: { discord: { tokenEnv: 'DISCORD_TOKEN', ...DISCORD } } }, { nodeVersion: '24.15.0' })
  assert.equal(on.find('node.voice')?.level, 'fail')
  assert.equal(on.report.ok, false)
  assert.equal((await doctorWith({ channels: { discord: { tokenEnv: 'DISCORD_TOKEN', ...DISCORD, enabled: false } } }, { nodeVersion: '24.15.0' })).find('node.voice'), undefined, 'Discord switched off')
  assert.equal((await doctorWith({ channels: { discord: { tokenEnv: 'DISCORD_TOKEN', ...DISCORD } } }, { nodeVersion: '24.17.0' })).find('node.voice'), undefined)
  // Return path: the older rule.
  assert.equal((await doctorWith({ voice: { language: 'en' } }, { nodeVersion: '24.15.0', env: { MCMATE_DOCTOR_VOICE_NODE_LEGACY: '1' } })).find('node.voice')?.level, 'fail')
  assert.equal(voiceWanted({ channels: { discord: { voiceChannelId: 'abc' } } }), false)
  assert.equal(voiceWanted({ channels: { discord: DISCORD } }), true)
  // The message names a switch that exists (there is no voice.enabled setting).
  for (const lang of ['en', 'tr']) {
    const text = createI18n(lang, path.join(ROOT, 'locales'))('doctor.node.voiceOld', { version: '24.15.0', min: '24.17.0' })
    assert.match(text, /channels\.discord\.voiceChannelId/)
    assert.match(text, /channels\.discord\.enabled/)
  }
})

test('Y15: each selected voice part gets its own line with the folder, the missing files and the command', async () => {
  const root = mkRoot()
  const cfg = { voice: { language: 'en' }, channels: { discord: DISCORD } }
  const lines = await voiceChecks({ cfg, root, platform: 'linux', check: () => readiness(root) })
  assert.deepEqual(lines.map((c) => [c.id, c.level, c.key]), [
    ['voice.stt', 'warn', 'doctor.voice.stt.missing'],
    ['voice.kws', 'warn', 'doctor.voice.kws.missing'],
    ['voice.tts', 'warn', 'doctor.voice.tts.noPython'],
  ])
  const stt = lines[0].vars
  assert.equal(stt.path, path.join(root, 'packages', 'voice', 'modeller', 'seda-v0.2'), 'the folder is resolved from the install root')
  assert.equal(stt.missing, 'encoder.onnx, tokens.txt')
  const tts = lines[2].vars
  assert.equal(tts.create, `python3 -m venv ${path.join(root, 'packages', 'voice', 'tts', '.venv')}`)
  assert.ok(tts.install.endsWith(`-m pip install --extra-index-url https://download.pytorch.org/whl/cpu -r ${path.join(root, 'packages', 'voice', 'tts', 'requirements.lock.txt')}`))
  assert.match((await voiceChecks({ cfg, root, platform: 'win32', check: () => readiness(root) }))[2].vars.create, /^py -3 -m venv /)
  // Everything installed: three OK lines.
  const ok = readiness(root)
  ok.stt.ok = ok.kws.ok = ok.tts.ok = ok.tts.pythonOk = true
  assert.deepEqual((await voiceChecks({ cfg, root, check: () => ok })).map((c) => c.level), ['ok', 'ok', 'ok'])
  // Cloud provider: missing keys are named (names only), consent is its own line.
  const cloud = readiness(root, { provider: 'cloud-paid', cloud: { needed: true, ok: false, stt: false, tts: false, missingKeys: ['ELEVENLABS_API_KEY'], error: null, hint: '' } })
  const cl = (await voiceChecks({ cfg, root, check: () => cloud })).find((c) => c.id === 'voice.cloud')
  assert.deepEqual([cl.level, cl.key, cl.vars.keys], ['warn', 'doctor.voice.cloud.missingKeys', 'ELEVENLABS_API_KEY'])
  const free = readiness(root, { provider: 'cloud-free', cloud: { needed: true, ok: false, stt: false, tts: false, missingKeys: [], error: null, hint: '' } })
  assert.equal((await voiceChecks({ cfg: { ...cfg, voice: { provider: 'cloud-free' } }, root, check: () => free })).find((c) => c.id === 'voice.cloud').key, 'doctor.voice.cloud.consent')
  // Cloud speech-to-text without the wake-word model: an error when Discord voice is on, a warning otherwise.
  const y06 = readiness(root, { provider: 'cloud-paid', voiceInput: 'off' })
  y06.stt.needed = false
  y06.kws.cloudSttWithoutKws = true
  const k = (await voiceChecks({ cfg, root, check: () => y06 })).find((c) => c.id === 'voice.kws')
  assert.deepEqual([k.level, k.key], ['fail', 'doctor.voice.kws.cloudSttOff'])
  assert.equal((await voiceChecks({ cfg: { voice: {} }, root, check: () => ({ ...y06, voiceInput: 'local-fallback' }) })).find((c) => c.id === 'voice.kws').level, 'warn')
  assert.equal((await voiceChecks({ cfg: { voice: {} }, root, check: () => ({ ...y06, voiceInput: 'local-fallback' }) })).find((c) => c.id === 'voice.kws').key, 'doctor.voice.kws.cloudSttLocal')
  // No voice section and no Discord voice channel: nothing to check.
  assert.deepEqual(await voiceChecks({ cfg: { server: {} }, root, check: () => readiness(root) }), [])
  // A check that throws is reported, not swallowed.
  assert.equal((await voiceChecks({ cfg, root, check: () => { throw new Error('boom') } }))[0].key, 'doctor.voice.unchecked')
})

test('Y15: doctor prints the voice lines; every key exists in both languages; the wizard repeats what is missing', async () => {
  const root = mkRoot()
  const { report, find } = await doctorWith({ voice: { language: 'en' } }, { root, voiceCheck: () => readiness(root) })
  assert.equal(find('voice.stt')?.level, 'warn')
  assert.equal(find('voice.tts')?.key, 'doctor.voice.tts.noPython')
  assert.equal(report.ok, true, 'a missing local model does not stop mcmate start (text channels work)')
  assert.equal((await doctorWith({ voice: { language: 'en' } }, { env: { MCMATE_DOCTOR_VOICE_ASSETS: '0' }, voiceCheck: () => readiness(root) })).find('voice.stt'), undefined)
  const keys = ['stt.ok', 'stt.missing', 'kws.ok', 'kws.missing', 'kws.cloudSttLocal', 'kws.cloudSttOff', 'modelUnknown', 'tts.ok', 'tts.noPython', 'tts.noScript', 'cloud.ok', 'cloud.missingKeys', 'cloud.consent', 'cloud.error', 'unchecked'].map((k) => `doctor.voice.${k}`)
  for (const lang of ['en', 'tr']) {
    const L = JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', `${lang}.json`), 'utf8'))
    for (const key of [...keys, 'setup.voice.missing', 'doctor.budget.ledgerFault', 'doctor.budget.readFailed', 'doctor.sdkTranscripts.ok', 'doctor.sdkTranscripts.large']) assert.equal(typeof L[key], 'string', `${lang}: ${key}`)
    assert.match(L['doctor.voice.stt.missing'], /\{path\}/)
    assert.match(L['doctor.voice.tts.noPython'], /\{create\}.*\{install\}/)
  }
  const t = createI18n('en', path.join(ROOT, 'locales'))
  const notes = await voiceSetupNotes({ t, config: { voice: {} }, root, check: () => readiness(root), platform: 'linux' })
  assert.equal(notes.length, 4)
  assert.match(notes[0], /not installed on this computer yet/)
  assert.ok(notes[1].includes(path.join(root, 'packages', 'voice', 'modeller', 'seda-v0.2')))
  assert.match(notes[3], /python3 -m venv/)
  const ok = readiness(root)
  ok.stt.ok = ok.kws.ok = ok.tts.ok = true
  assert.deepEqual(await voiceSetupNotes({ t, config: { voice: {} }, root, check: () => ok }), [])
})

test('Y15: the voice package of this checkout answers the readiness question (either layout)', async () => {
  const loaded = await loadVoiceReadiness(ROOT)
  assert.equal(typeof loaded.fn, 'function', `voiceReadiness not loadable from ${loaded.dir}: ${loaded.reason}`)
  // An empty folder as the voice package: every needed local part is reported missing, nothing throws.
  const empty = mkRoot()
  const r = loaded.fn({ voice: {} }, empty, { env: {}, voiceDir: empty })
  const lines = await voiceChecks({ cfg: { voice: {} }, root: empty, check: () => r })
  assert.ok(lines.length >= 2)
  assert.ok(lines.every((c) => c.level === 'warn'), JSON.stringify(lines.map((c) => [c.id, c.level])))
  assert.ok(lines.find((c) => c.id === 'voice.stt').vars.path.startsWith(empty))
})

test('Y07: a damaged spend ledger is an error line, never "budget left"', async () => {
  const ledger = (root, text) => { fs.mkdirSync(path.join(root, 'data'), { recursive: true }); fs.writeFileSync(path.join(root, 'data', 'spend-ledger.json'), text) }
  const cfg = { budgets: { monthlyUsd: 5 } }
  const bad = mkRoot()
  ledger(bad, '{')
  const r = await doctorWith(cfg, { root: bad })
  assert.equal(r.find('budget.ledger')?.level, 'fail')
  assert.equal(r.find('budget.ledger').key, 'doctor.budget.ledgerFault')
  assert.equal(r.find('budget.ledger').vars.file, path.join(bad, 'data', 'spend-ledger.json'))
  assert.equal(r.find('budget.month'), undefined, 'no month line that would show the whole budget as left')
  assert.equal(r.report.ok, false)
  assert.equal(r.report.checks.some((c) => c.key === 'doctor.budget.month'), false)
  // Return path: MCMATE_LEDGER_FAIL_OPEN=1 downgrades to a warning (still no "left").
  const open = await doctorWith(cfg, { root: bad, env: { MCMATE_LEDGER_FAIL_OPEN: '1' } })
  assert.equal(open.find('budget.ledger').level, 'warn')
  assert.equal(open.find('budget.month'), undefined)
  // Only a daily limit: the same file guards it.
  assert.equal((await doctorWith({ budgets: { dailyUsd: 1 } }, { root: bad })).find('budget.ledger')?.level, 'fail')
  // No limit set: the ledger is not consulted.
  assert.equal((await doctorWith({}, { root: bad })).find('budget.ledger'), undefined)
  // Valid JSON with wrong types (the loader would count them as nothing spent).
  for (const text of ['[]', '{"version":1}', '{"days":{},"months":"x"}', '{"days":{"2026-12-18":"9"},"months":{}}', '{"days":{},"months":{"2026-12":{"player":"9","advisor":0}}}', '{"days":{},"months":{"2026-12":{"player":-1000,"advisor":0}}}', '{"days":{},"months":{"2026-12":{"player":null}}}']) {
    const root = mkRoot()
    ledger(root, text)
    assert.equal(typeof ledgerFault(path.join(root, 'data', 'spend-ledger.json')), 'string', text)
    assert.equal((await doctorWith(cfg, { root })).find('budget.ledger')?.level, 'fail', text)
  }
  // A good ledger and a missing one are not faults.
  const good = mkRoot()
  ledger(good, JSON.stringify({ version: 1, days: { '2026-12-18': { player: 1, advisor: 0.5 } }, months: { '2026-12': { player: 1, advisor: 0.5 } } }))
  assert.equal(ledgerFault(path.join(good, 'data', 'spend-ledger.json')), null)
  assert.equal((await doctorWith(cfg, { root: good })).find('budget.ledger'), undefined)
  assert.equal(ledgerFault(path.join(mkRoot(), 'data', 'spend-ledger.json')), null)
  assert.equal((await doctorWith(cfg)).find('budget.ledger'), undefined)
  // Unreadable (a folder where the file should be).
  const dirRoot = mkRoot()
  fs.mkdirSync(path.join(dirRoot, 'data', 'spend-ledger.json'), { recursive: true })
  assert.match(ledgerFault(path.join(dirRoot, 'data', 'spend-ledger.json')), /cannot be read/)
})

test('V2: the harness version probe gets the reduced harness-cli environment and a quoted command', () => {
  const calls = []
  const run = (command, args, opts) => { calls.push({ command, args, opts }); return { status: 0, stdout: 'opencode 1.19.6\n' } }
  const env = { PATH: '/usr/bin', HOME: '/home/u', OPENAI_API_KEY: 'x', ANTHROPIC_API_KEY: 'y', MY_PROVIDER_TOKEN: 'z', MCMATE_SECRETS_FILE: '/s', DISCORD_TOKEN: 'd' }
  assert.deepEqual(harnessVersion('opencode', { run, env, platform: 'linux' }), { found: true, version: '1.19.6' })
  const passed = calls[0].opts.env
  assert.equal(passed.PATH, '/usr/bin')
  for (const name of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'MY_PROVIDER_TOKEN', 'MCMATE_SECRETS_FILE', 'DISCORD_TOKEN']) assert.equal(passed[name], undefined, name)
  // Return path of the shared selector.
  harnessVersion('opencode', { run, env: { ...env, MCMATE_CHILD_ENV_LEGACY: '1' }, platform: 'linux' })
  assert.equal(calls[1].opts.env.OPENAI_API_KEY, 'x')
  // Windows shim: one quoted command line; a command cmd.exe would expand never runs.
  harnessVersion('C:\\Program Files\\opencode\\opencode.cmd', { run, env, platform: 'win32' })
  assert.equal(calls[2].command, '"C:\\Program Files\\opencode\\opencode.cmd" --version')
  assert.equal(calls[2].opts.shell, true)
  const before = calls.length
  assert.deepEqual(harnessVersion('opencode" & echo x & "', { run, env, platform: 'win32' }), { found: false, version: null })
  assert.deepEqual(harnessVersion('%COMSPEC%', { run, env, platform: 'win32' }), { found: false, version: null })
  assert.equal(calls.length, before)
})

test('V1: the isolated Claude config folder is measured (size only)', async () => {
  const root = mkRoot()
  assert.equal(dirSize(path.join(root, CLAUDE_CONFIG_SUBDIR)), null)
  const none = await doctorWith({}, { root, quick: false })
  assert.equal(none.find('sdk.transcripts'), undefined)
  const dir = path.join(root, CLAUDE_CONFIG_SUBDIR, 'projects', 'p')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.jsonl'), 'x'.repeat(2048))
  fs.writeFileSync(path.join(dir, 'b.jsonl'), 'y'.repeat(1024))
  assert.deepEqual(dirSize(path.join(root, CLAUDE_CONFIG_SUBDIR)), { bytes: 3072, files: 2 })
  const r = await doctorWith({}, { root, quick: false })
  assert.equal(r.find('sdk.transcripts')?.level, 'ok')
  assert.equal(r.find('sdk.transcripts').vars.files, 2)
  assert.equal(r.find('sdk.transcripts').vars.dir, path.join(root, '.runtime', 'claude-config'))
  assert.equal((await doctorWith({}, { root, quick: true })).find('sdk.transcripts'), undefined, '--quick skips the walk')
})

test('class 5: a connection-plan problem outside the refusal set is a warning line, not silence', async () => {
  const problem = (code) => ({ connectionPlan: () => { throw Object.assign(new Error(`${code}: detail`), { code }) }, useSettingsServerDefault: () => true })
  const run = async (connection) => {
    const root = mkRoot()
    // The plan reads the MCP profile file of the install; a minimal one in the open-source layout.
    fs.mkdirSync(path.join(root, 'packages', 'bot'), { recursive: true })
    fs.mkdirSync(path.join(root, 'packages', 'mcp'), { recursive: true })
    fs.writeFileSync(path.join(root, 'packages', 'bot', 'mcp-profiles.json'), JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: {} } }))
    const configFile = path.join(root, 'config.json')
    fs.writeFileSync(configFile, JSON.stringify({ version: 1, server: { host: '127.0.0.1', port: 25565 } }))
    return runDoctor({ root, configFile, env: {}, quick: true, portCheck: async () => true, connection, voiceCheck: NO_VOICE })
  }
  for (const code of ['FORBIDDEN_ACCOUNT', 'OYUN_ADI_YOK', 'NO_PROFILE']) {
    const c = (await run(problem(code))).checks.find((x) => x.id === 'connection')
    assert.deepEqual([c?.level, c?.key, c?.vars.code], ['warn', 'doctor.connection.problem', code])
  }
  assert.equal((await run(problem('OWNER_PERMISSION'))).checks.find((x) => x.id === 'connection').level, 'fail')
  for (const lang of ['en', 'tr']) assert.equal(typeof JSON.parse(fs.readFileSync(path.join(ROOT, 'locales', `${lang}.json`), 'utf8'))['doctor.connection.problem'], 'string')
})
