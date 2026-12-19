// Offline install flow (Görev 20: C04, C05, C11, A45-1, start of A47-3): setup -> doctor -> start with a fake
// supervisor spawn. No network, no server, temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { main } from '../cli.mjs'
import { askAnswers, buildConfig } from '../mcmate/setup.mjs'
import { runDoctor } from '../mcmate/doctor.mjs'
import { loadInstallEnv } from '../mcmate/config-store.mjs'
import { createI18n } from '../i18n.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-flow-'))

function fakeSpawn() {
  const calls = []
  const spawn = (file, args, opts) => {
    calls.push({ file, args, opts })
    const child = new EventEmitter()
    process.nextTick(() => child.emit('exit', 0))
    return child
  }
  return { spawn, calls }
}

async function run(argv, io = {}) {
  const out = [], err = []
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null,
    portCheck: async () => true, now: () => new Date('2026-12-17T10:00:00.000Z'), ...io,
    env: { MCMATE_LANG: 'en', ...(io.env ?? {}) },
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

const ANSWERS = {
  language: 'en',
  providers: [{ preset: 'ollama' }, { preset: 'openrouter' }],
  roles: { player: { provider: 'ollama', model: 'qwen3:8b' }, advisor: { provider: 'openrouter', model: 'auto' } },
  server: { host: '127.0.0.1', auth: 'offline', username: 'MateBot' },
  owner: { minecraftName: 'OwnerMc' },
}

function installRoot(answers = ANSWERS) {
  const root = tmp()
  const sup = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
  fs.mkdirSync(path.dirname(sup), { recursive: true })
  fs.writeFileSync(sup, '// fake supervisor\n')
  fs.writeFileSync(path.join(root, 'answers.json'), JSON.stringify(answers))
  return root
}

test('C04: the .env file is loaded the same way by doctor and start; start passes it to the supervisor, shell wins', async () => {
  const root = installRoot()
  assert.equal((await run(['--root', root, 'setup', '--answers', path.join(root, 'answers.json')])).code, 0)
  fs.writeFileSync(path.join(root, '.env'), 'OPENROUTER_API_KEY=from-dotenv\nMCMATE_FLOW_MARK=1\n')
  const doc = await run(['--root', root, 'doctor', '--quick', '--json'])
  const json = JSON.parse(doc.out)
  assert.equal(json.checks.find((c) => c.id === 'provider.openrouter').level, 'ok')
  const s1 = fakeSpawn()
  const r1 = await run(['--root', root, 'start'], { spawn: s1.spawn })
  assert.equal(r1.code, 0, r1.err)
  assert.equal(s1.calls.length, 1)
  assert.equal(s1.calls[0].opts.env.OPENROUTER_API_KEY, 'from-dotenv')
  assert.equal(s1.calls[0].opts.env.MCMATE_FLOW_MARK, '1')
  assert.equal(s1.calls[0].opts.env.MCMATE_ROOT, root)
  const s2 = fakeSpawn()
  await run(['--root', root, 'start'], { spawn: s2.spawn, env: { OPENROUTER_API_KEY: 'from-shell' } })
  assert.equal(s2.calls[0].opts.env.OPENROUTER_API_KEY, 'from-shell')
  assert.deepEqual(loadInstallEnv(root, { A: '1' }), { OPENROUTER_API_KEY: 'from-dotenv', MCMATE_FLOW_MARK: '1', A: '1' })
})

test('C05: a translation-gateway player needs a concrete model (setup refuses auto, doctor fails it)', async () => {
  assert.throws(() => buildConfig({ providers: ['ollama'], roles: { player: { provider: 'ollama', model: 'auto' } } }), (e) => e.code === 'gatewayModel')
  assert.throws(() => buildConfig({ providers: ['ollama'] }), (e) => e.code === 'gatewayModel')
  // Advisor 'auto' stays allowed; Claude Agent SDK players keep 'auto'.
  assert.equal(buildConfig({ providers: ['anthropic'] }).config.roles.player.model, 'auto')
  assert.equal(buildConfig(ANSWERS).config.roles.advisor.model, 'auto')
  const t = createI18n('en')
  assert.notEqual(t('setup.error.gatewayModel', { role: 'player', id: 'ollama' }), 'setup.error.gatewayModel')
  const root = tmp()
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, providers: { ollama: { kind: 'ollama', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1' } }, roles: { player: { provider: 'ollama', model: 'auto' } } }))
  const rep = await runDoctor({ root, configFile, env: {}, quick: true, portCheck: async () => true })
  const c = rep.checks.find((x) => x.id === 'role.player')
  assert.equal(c.level, 'fail')
  assert.equal(c.key, 'doctor.player.gatewayModel')
  assert.notEqual(t(c.key, c.vars), c.key)
})

test('C11: an owner with only a Minecraft name is a people[] row with role owner (identities copied)', () => {
  const { config } = buildConfig(ANSWERS)
  assert.deepEqual(config.people[0], { minecraftName: 'OwnerMc', role: 'owner' })
  const withIds = buildConfig({ ...ANSWERS, owner: { minecraftName: 'OwnerMc', displayName: 'Boss', identities: { telegram: '42', web: 'panel' } } }).config
  assert.deepEqual(withIds.people[0], { minecraftName: 'OwnerMc', role: 'owner', displayName: 'Boss', identities: { telegram: '42', web: 'panel' } })
  assert.throws(() => buildConfig({ ...ANSWERS, owner: { minecraftName: 'OwnerMc', identities: { telegram: 'has space' } } }), (e) => e.code === 'identity')
  assert.deepEqual(buildConfig({ ...ANSWERS, owner: {} }).config.people, [])
})

test('A45-1: the wizard re-asks an invalid base URL, Discord id, token env name and a gateway player model', async () => {
  const root = tmp()
  const replies = [
    'en', '2', // language, player mode: local model
    'not a url', 'http://127.0.0.1:11434/v1', // base URL re-asked
    'n', // more providers? no
    '', 'auto', 'qwen3:8b', // player: provider (default ollama), 'auto' refused for the gateway, concrete model
    '', '', // advisor: provider, model (auto allowed)
    '', '', // budget
    '', '', '', '', 'MateBot', // host, port, version, auth, username
    'n', '', // login plugin, bot name
    'OwnerMc', '', '', // owner, owner discord, no friends
    'y', 'bad name', 'DISCORD_TOKEN', // discord: token env re-asked
    'abc', '100000000000002', '', '', // guild id re-asked, voice/text channel empty
    'n', // voice
    'n', // idle play off
  ]
  const shown = []
  const prompter = {
    async ask(q, def) { shown.push(q); const a = replies.shift(); assert.notEqual(a, undefined, `unexpected question: ${q}`); return a === '' && def !== undefined ? String(def) : a },
    async secret(q) { shown.push(q); return '' },
    say(line) { shown.push(line) },
    close() {},
  }
  const answers = await askAnswers({ prompter, makeT: (l) => createI18n(l), initialLanguage: 'en', root })
  assert.equal(replies.length, 0)
  assert.deepEqual(answers.autonomy, { enabled: false }, 'idle play answered no')
  assert.equal(answers.providers[0].baseUrl, 'http://127.0.0.1:11434/v1')
  assert.equal(answers.roles.player.model, 'qwen3:8b')
  assert.equal(answers.discord.tokenEnv, 'DISCORD_TOKEN')
  assert.equal(answers.discord.guildId, '100000000000002')
  const { config } = buildConfig(answers)
  assert.equal(config.channels.discord.guildId, '100000000000002')
})
