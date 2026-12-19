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

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g15h-'))

function prompter(replies, shown) {
  return {
    async ask(q, def) { shown.push(q); const a = replies.shift(); assert.notEqual(a, undefined, `unexpected question: ${q}`); return a === '' && def !== undefined ? String(def) : a },
    async secret(q) { throw new Error(`no secret expected: ${q}`) },
    say(l) { shown.push(l) },
    close() {},
  }
}

const TAIL = [
  '', '', // hourly budget
  '', '', '', '', 'MateBot', // host, port, version, auth, username
  'n', // login plugin
  '', // bot name
  'Owner', '', '', // owner (no Discord id), no friend
  'n', 'n', // discord, voice
  '', // idle play: Enter = yes
]

test('setup (interactive): player mode "installed harness" → OpenCode, concrete model, effort medium/high', async () => {
  const root = tmp()
  const replies = ['tr', '3', '1', '', 'n', '', '', '', '', ...TAIL]
  const shown = []
  const answers = await askAnswers({ prompter: prompter(replies, shown), makeT: (l) => createI18n(l), initialLanguage: 'en', root })
  assert.equal(replies.length, 0)
  assert.equal(answers.playerMode, 'harness')
  assert.ok(shown.some((l) => /Oyuncu nasıl çalışsın/.test(l)), 'Turkish question shown')
  assert.ok(shown.some((l) => /OpenCode/.test(l)))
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

test('setup (interactive): harness Codex with a custom binary path; model must not stay auto', async () => {
  const root = tmp()
  // en, harness, codex, command path, no more providers, player provider default, model auto → rejected → gpt-5, advisor
  const replies = ['en', '3', 'codex', 'C:/tools/codex.cmd', 'n', '', 'auto', 'gpt-5', '', 'gpt-5', ...TAIL]
  const shown = []
  const answers = await askAnswers({ prompter: prompter(replies, shown), makeT: (l) => createI18n(l), initialLanguage: 'en', root })
  assert.equal(replies.length, 0)
  assert.ok(shown.some((l) => /needs a concrete model id/.test(l)))
  const { config } = buildConfig(answers)
  assert.deepEqual(config.providers.codex, { kind: 'openai', adapter: 'codex-app-server', harness: { command: 'C:/tools/codex.cmd' } })
  assert.equal(config.roles.advisor.effort, 'high')
})

test('setup (interactive): harness Claude Code keeps the opt-in risk gate; local mode picks Ollama', async () => {
  const replies = ['en', '3', 'claude-code', 'I understand', 'n', '', 'auto', '', 'auto', ...TAIL]
  const shown = []
  const answers = await askAnswers({ prompter: prompter(replies, shown), makeT: (l) => createI18n(l), initialLanguage: 'en', root: tmp() })
  assert.equal(replies.length, 0)
  assert.deepEqual(answers.providers, [{ preset: 'claude-subscription', acceptRisk: 'I understand' }])
  assert.equal(buildConfig(answers).config.providers['claude-subscription'].auth, 'claude-login')

  const r2 = ['en', '2', '', 'n', '', 'qwen3', '', 'qwen3', ...TAIL]
  const a2 = await askAnswers({ prompter: prompter(r2, []), makeT: (l) => createI18n(l), initialLanguage: 'en', root: tmp() })
  assert.equal(r2.length, 0)
  assert.equal(a2.playerMode, 'local')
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
  assert.match(t(cx.key, cx.vars), /'codex' not found/)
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
  assert.match(createI18n('tr')(free[0].key, free[0].vars), /plugin/)
})
