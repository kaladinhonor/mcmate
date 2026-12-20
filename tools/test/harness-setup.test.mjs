// Görev 15 EK 1: setup wizard "how should the player run" (API key / local model / installed harness) and the
// doctor's harness checks. No harness is started; the doctor's version probe is injected.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { askAnswers, buildConfig, SetupError } from '../mcmate/setup.mjs'
import { harnessVersion, runDoctor } from '../mcmate/doctor.mjs'
import { loadSchema } from '../mcmate/config-store.mjs'
import { createI18n } from '../i18n.mjs'
import { ENTER, scriptedUi } from './wizard-ui.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g15h-'))

// Görev 39: the wizard asks with lists (scripted UI: tools/test/wizard-ui.mjs).
const TAIL = [
  ENTER, ENTER, ENTER, ENTER, 'MateBot', ENTER, // this computer, port, version, offline, bot name, no password plugin
  'Owner', ENTER, ENTER, // owner, no friends, idle play on
  ENTER, ENTER, // Discord, advanced
  ENTER, // save
]
const offline = () => { throw new TypeError('offline') }

test('setup (interactive): player mode "installed harness" → OpenCode, concrete model, effort medium/high', async () => {
  const root = tmp()
  const replies = ['tr', 'tool', 'opencode', ENTER, ENTER, ...TAIL]
  const ui = scriptedUi(replies)
  const answers = await askAnswers({ ui, makeT: (l) => createI18n(l), initialLanguage: 'en', root, fetchImpl: offline })
  assert.equal(replies.length, 0)
  assert.equal(answers.playerMode, 'harness')
  assert.ok(/Bot hangi yapay zekâyı kullansın/.test(ui.shown()), 'Turkish question shown')
  assert.ok(/OpenCode/.test(ui.shown()))
  assert.deepEqual(answers.providers, [{ preset: 'opencode' }])
  assert.deepEqual(answers.roles.player, { provider: 'opencode', model: 'opencode/big-pickle', effort: 'medium' })
  assert.deepEqual(answers.roles.advisor, { provider: 'opencode', model: 'opencode/big-pickle', effort: 'high' })
  const { config, secrets, logins } = buildConfig(answers)
  assert.deepEqual(config.providers.opencode, { kind: 'custom', adapter: 'opencode-serve' })
  assert.deepEqual(config.roles.player, { provider: 'opencode', model: 'opencode/big-pickle', effort: 'medium' })
  assert.deepEqual(secrets, {})
  assert.deepEqual(logins, [])
  const schema = await loadSchema()
  if (schema) assert.deepEqual(schema.validate(config), [], 'config passes the supervisor settings schema')
})

test('setup (interactive): harness Codex with a custom binary path (advanced); model must not stay auto', async () => {
  const root = tmp()
  // Codex has no list: the model is typed; 'auto' is refused for a harness, then gpt-5.
  const replies = [ENTER, 'tool', 'codex', 'auto', 'gpt-5', 'gpt-5',
    ENTER, ENTER, ENTER, ENTER, 'MateBot', ENTER, 'Owner', ENTER, ENTER, ENTER,
    true, 'C:/tools/codex.cmd', ENTER, ENTER, ENTER, ENTER, // advanced: harness command, hourly limits, no other provider
    ENTER] // save
  const ui = scriptedUi(replies)
  const answers = await askAnswers({ ui, makeT: (l) => createI18n(l), initialLanguage: 'en', root, fetchImpl: offline })
  assert.equal(replies.length, 0)
  assert.ok(ui.errors.some((l) => /needs a concrete model id/.test(l)))
  const { config } = buildConfig(answers)
  assert.deepEqual(config.providers.codex, { kind: 'openai', adapter: 'codex-app-server', harness: { command: 'C:/tools/codex.cmd' } })
  assert.equal(config.roles.advisor.effort, 'high')
})

test('setup (interactive): harness Claude Code keeps the opt-in risk gate; local mode picks Ollama', async () => {
  const replies = [ENTER, 'tool', 'claude-code', 'I understand', ENTER, ENTER, ...TAIL]
  const ui = scriptedUi(replies)
  const answers = await askAnswers({ ui, makeT: (l) => createI18n(l), initialLanguage: 'en', root: tmp(), fetchImpl: offline })
  assert.equal(replies.length, 0)
  assert.deepEqual(answers.providers, [{ preset: 'claude-subscription', acceptRisk: 'I understand' }])
  assert.equal(buildConfig(answers).config.providers['claude-subscription'].auth, 'claude-login')

  // Ollama not running: no list, the gateway player needs a typed model
  const r2 = [ENTER, 'ollama', ENTER, 'qwen3', ENTER, ...TAIL]
  const a2 = await askAnswers({ ui: scriptedUi(r2), makeT: (l) => createI18n(l), initialLanguage: 'en', root: tmp(), fetchImpl: offline })
  assert.equal(r2.length, 0)
  assert.equal(a2.playerMode, 'local')
  assert.equal(a2.roles.player.model, 'qwen3')
  assert.equal(buildConfig(a2).config.providers.ollama.baseUrl, 'http://127.0.0.1:11434/v1')
})

test('setup (scripted): harness validation', () => {
  const base = { language: 'en', server: { host: '127.0.0.1' } }
  assert.throws(() => buildConfig({ ...base, providers: [{ preset: 'opencode' }], roles: { player: { provider: 'opencode', model: 'auto' } } }), (e) => e instanceof SetupError && e.code === 'harnessModel')
  assert.throws(() => buildConfig({ ...base, providers: [{ preset: 'anthropic', command: 'x' }] }), (e) => e instanceof SetupError && e.code === 'harnessCommand')
  const ok = buildConfig({ ...base, providers: [{ preset: 'opencode', command: 'D:/oc/opencode.exe' }], roles: { player: { provider: 'opencode', model: 'opencode/x', effort: 'low' }, advisor: { provider: 'opencode', model: 'opencode/x' } } })
  assert.deepEqual(ok.config.providers.opencode.harness, { command: 'D:/oc/opencode.exe' })
  assert.equal(ok.config.roles.player.effort, 'low')
})

test('doctor: harness player is an experimental WARN; harness binary present/missing with version', async () => {
  const root = tmp()
  const configFile = path.join(root, 'config.json')
  const cfg = {
    version: 1,
    providers: { opencode: { kind: 'custom', adapter: 'opencode-serve', harness: { command: 'my-opencode' } }, codex: { kind: 'openai', adapter: 'codex-app-server' }, unused: { kind: 'openai', adapter: 'codex-app-server' } },
    roles: { player: { provider: 'opencode', model: 'opencode/big-pickle' }, advisor: { provider: 'codex', model: 'gpt-5' } },
  }
  fs.writeFileSync(configFile, JSON.stringify(cfg))
  const probed = []
  const r = await runDoctor({ root, configFile, env: {}, quick: true, portCheck: async () => true, home: root, harnessCheck: (c) => (probed.push(c), c === 'my-opencode' ? { found: true, version: '1.19.6' } : { found: false, version: null }) })
  assert.deepEqual(probed, ['my-opencode', 'codex'], 'only harnesses used by a role are probed')
  const player = r.checks.find((c) => c.id === 'role.player')
  assert.equal(player.level, 'warn')
  assert.equal(player.key, 'doctor.player.harness')
  const oc = r.checks.find((c) => c.id === 'harness.opencode')
  assert.equal(oc.level, 'ok')
  assert.equal(oc.vars.version, '1.19.6')
  const cx = r.checks.find((c) => c.id === 'harness.codex')
  assert.equal(cx.level, 'fail')
  assert.equal(cx.key, 'doctor.harness.missing')
  const t = createI18n('en')
  assert.match(t(cx.key, cx.vars), /The program 'codex' .* is not installed or does not start/)
  assert.match(createI18n('tr')(oc.key, oc.vars), /bulundu/)
  // real probe: the running node binary answers --version
  const v = harnessVersion(process.execPath)
  assert.equal(v.found, true)
  assert.match(v.version, /^\d+\.\d+\.\d+/)
  assert.equal(harnessVersion('definitely-not-a-harness-g15').found, false)
})

test('doctor (G17): OpenCode -free model in a harness role is a WARN naming the role; paid models are not flagged', async () => {
  const root = tmp()
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({
    version: 1,
    providers: { opencode: { kind: 'custom', adapter: 'opencode-serve', harness: { command: 'my-opencode' } } },
    roles: { player: { provider: 'opencode', model: 'opencode/deepseek-v4.1-flash-free' }, advisor: { provider: 'opencode', model: 'opencode/deepseek-v4.1-flash' } },
  }))
  const r = await runDoctor({ root, configFile, env: {}, quick: true, portCheck: async () => true, home: root, harnessCheck: () => ({ found: true, version: '1.19.6' }) })
  const free = r.checks.filter((c) => c.key === 'doctor.harness.freeModel')
  assert.equal(free.length, 1)
  assert.equal(free[0].level, 'warn')
  assert.equal(free[0].vars.role, 'player')
  assert.match(createI18n('en')(free[0].key, free[0].vars), /Free usage exceeded/)
  assert.match(createI18n('tr')(free[0].key, free[0].vars), /eklenti/)
})
