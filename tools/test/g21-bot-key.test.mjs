// Görev 21 EK 2: the bot plays with an API key (auth: api-key) and doctor shows which identity each role uses and the
// monthly budget left (spend ledger). Model keys never reach the MCP server. Temp folders and dummy values only;
// nothing is started and no real key file is touched.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { roleAuth } from '../mcmate/providers.mjs'
import { keyFileState, readSpend, runDoctor } from '../mcmate/doctor.mjs'
import { mcpLaunchPlan, withoutModelKeys } from '../mcmate/mcp-launch.mjs'
import { supBuilt } from './layout.mjs'

const tmp = (p = 'mcmate-g21-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const DUMMY = 'dummy-test-value-not-a-key-0001'
const API = { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }
const SUB = { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true } }

test('roleAuth: claude-agent api-key / claude-login / no auth (= subscription, as authEnv); other adapters', () => {
  const cfg = {
    providers: { a: API, s: SUB, plain: { kind: 'anthropic', adapter: 'claude-agent' }, oai: { kind: 'openai', adapter: 'openai-compatible', apiKeyEnv: 'OPENAI_API_KEY' }, gpt: { kind: 'openai', adapter: 'chatgpt-login', subscriptionLogin: { acceptedRisk: true } }, oc: { kind: 'custom', adapter: 'opencode-serve' }, ol: { kind: 'ollama', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1' } },
    roles: { player: { provider: 'a' }, advisor: { provider: 's' }, r1: { provider: 'plain' }, r2: { provider: 'oai' }, r3: { provider: 'gpt' }, r4: { provider: 'oc' }, r5: { provider: 'ol' } },
  }
  const by = Object.fromEntries(roleAuth(cfg).map((a) => [a.role, [a.mode, a.keyEnv]]))
  assert.deepEqual(by, { player: ['api-key', 'ANTHROPIC_API_KEY'], advisor: ['subscription', null], r1: ['subscription', null], r2: ['api-key', 'OPENAI_API_KEY'], r3: ['subscription', null], r4: ['harness', null], r5: ['none', null] })
  assert.deepEqual(roleAuth(null), [])
  // api-key with a subscriptionLogin left over is still an API key (auth wins, like authEnv).
  assert.equal(roleAuth({ providers: { a: { ...API, subscriptionLogin: { acceptedRisk: true } } }, roles: { player: { provider: 'a' } } })[0].mode, 'api-key')
})

test('plugin MCP: model keys from the harness environment are removed; other values pass', () => {
  assert.deepEqual(withoutModelKeys({ ANTHROPIC_API_KEY: DUMMY, anthropic_auth_token: DUMMY, CLAUDE_CODE_OAUTH_TOKEN: DUMMY, OPENAI_API_KEY: DUMMY, GEMINI_APIKEY: DUMMY, PATH: 'p', MCMATE_EVENT_HUB_KEY_FILE: 'f', MCMATE_EVENT_KEY: 'k' }), { PATH: 'p', MCMATE_EVENT_HUB_KEY_FILE: 'f', MCMATE_EVENT_KEY: 'k' })
  const root = tmp()
  const server = path.join(root, 'minecraft-agent-mcp', 'dist', 'mcp-server.js')
  fs.mkdirSync(path.dirname(server), { recursive: true })
  fs.writeFileSync(server, '// fake\n')
  fs.mkdirSync(path.join(root, 'bot'), { recursive: true })
  fs.writeFileSync(path.join(root, 'bot', 'mcp-profiles.json'), JSON.stringify({ varsayilan: 'yerel', argumanlar: ['minecraft-agent-mcp/dist/mcp-server.js'], profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1' } } }))
  const plan = mcpLaunchPlan({ root, config: null, env: { ANTHROPIC_API_KEY: DUMMY, OPENROUTER_API_KEY: DUMMY, PATH: 'x' }, execPath: 'node' })
  assert.equal(plan.env.ANTHROPIC_API_KEY, undefined)
  assert.equal(plan.env.OPENROUTER_API_KEY, undefined)
  assert.equal(plan.env.PATH, 'x')
  assert.ok(!JSON.stringify(plan.env).includes(DUMMY))
})

test('keyFileState: existence and size only (an empty file is "missing"); no file → null', () => {
  const d = tmp()
  const f = path.join(d, 'bot-key.env')
  assert.equal(keyFileState(null), null)
  assert.deepEqual(keyFileState({ file: f, env: 'ANTHROPIC_API_KEY' }), { file: f, env: 'ANTHROPIC_API_KEY', present: false })
  fs.writeFileSync(f, '')
  assert.equal(keyFileState({ file: f, env: 'ANTHROPIC_API_KEY' }).present, false)
  fs.writeFileSync(f, `ANTHROPIC_API_KEY=${DUMMY}\n`)
  assert.equal(keyFileState({ file: f, env: 'ANTHROPIC_API_KEY' }).present, true)
})

async function doctorFor(cfg, { env = {}, keyFile, ledger } = {}) {
  const root = tmp('doc-g21-')
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, ...cfg }))
  if (ledger) {
    fs.mkdirSync(path.join(root, 'data'), { recursive: true })
    fs.writeFileSync(path.join(root, 'data', 'spend-ledger.json'), JSON.stringify(ledger))
  }
  const r = await runDoctor({ root, configFile, env, quick: true, portCheck: async () => true, home: root, keyFile, spendAt: new Date('2026-12-17T12:00:00Z') })
  return { root, r, by: Object.fromEntries(r.checks.map((c) => [c.id, c])) }
}

test('doctor: API key identity: from the environment, from the key file (never read), or missing', async () => {
  const cfg = { providers: { anthropic: API }, roles: { player: { provider: 'anthropic', model: 'm' }, advisor: { provider: 'anthropic', model: 'm' } } }
  const envSet = await doctorFor(cfg, { env: { ANTHROPIC_API_KEY: DUMMY } })
  assert.equal(envSet.by['auth.player'].key, 'doctor.auth.key')
  assert.equal(envSet.by['auth.advisor'].key, 'doctor.auth.key')
  assert.ok(!JSON.stringify(envSet.r).includes(DUMMY), 'the value never appears in the report')

  const d = tmp()
  const f = path.join(d, 'bot-key.env')
  fs.writeFileSync(f, `ANTHROPIC_API_KEY=${DUMMY}\n`)
  const viaFile = await doctorFor(cfg, { keyFile: { file: f, env: 'ANTHROPIC_API_KEY' } })
  assert.equal(viaFile.by['auth.player'].key, 'doctor.auth.keyFile')
  assert.equal(viaFile.by['auth.player'].level, 'ok')
  assert.equal(viaFile.by['provider.anthropic'].key, 'doctor.key.file')
  assert.equal(viaFile.by['provider.anthropic'].level, 'ok')
  assert.ok(!JSON.stringify(viaFile.r).includes(DUMMY))

  const none = await doctorFor(cfg, { keyFile: { file: path.join(d, 'absent.env'), env: 'ANTHROPIC_API_KEY' } })
  assert.equal(none.by['auth.player'].key, 'doctor.auth.keyMissing')
  assert.equal(none.by['auth.player'].level, 'warn')
  assert.equal(none.by['provider.anthropic'].level, 'fail')
  assert.equal(none.r.ok, false)
})

test('doctor: subscription identity is shown as such; no paid key → no budget warning', async () => {
  const { by } = await doctorFor({ providers: { s: SUB }, roles: { player: { provider: 's', model: 'm' } } })
  assert.equal(by['auth.player'].key, 'doctor.auth.subscription')
  assert.equal(by['budget.month'].key, 'doctor.budget.none')
  assert.equal(by['budget.month'].level, 'skip')
})

test('doctor: paid API key without budgets.monthlyUsd is an info line (Görev 39: the wizard asks for a monthly limit)', async () => {
  const { by } = await doctorFor({ providers: { anthropic: API }, roles: { player: { provider: 'anthropic', model: 'm' } } }, { env: { ANTHROPIC_API_KEY: DUMMY } })
  assert.equal(by['budget.month'].key, 'doctor.budget.noneApiKey')
  assert.equal(by['budget.month'].level, 'skip')
  assert.equal(by['budget.month'].level === 'fail', false)
})

test('doctor: monthly budget left from the spend ledger (player + advisor incl. research); used up → warn', { skip: !supBuilt('spend-ledger.js') && 'supervisor not built' }, async () => {
  const cfg = { providers: { anthropic: API }, roles: { player: { provider: 'anthropic', model: 'm' } }, budgets: { monthlyUsd: 450, dailyUsd: 25, onLimit: 'stop' } }
  const ledger = { version: 1, days: { '2026-12-17': { player: 1.5, advisor: 0.5 } }, months: { '2026-12': { player: 30, advisor: 12.25 }, '2026-11': { player: 400, advisor: 0 } } }
  const { by } = await doctorFor(cfg, { env: { ANTHROPIC_API_KEY: DUMMY, MCMATE_TIMEZONE: 'UTC' }, ledger })
  const b = by['budget.month']
  assert.equal(b.key, 'doctor.budget.month')
  assert.equal(b.level, 'ok')
  assert.equal(b.vars.spent, '42.25')
  assert.equal(b.vars.left, '407.75')
  assert.equal(b.vars.player, '30.00')
  assert.equal(b.vars.advisor, '12.25')
  assert.equal(b.vars.today, '2.00')
  assert.equal(b.vars.daily, '25.00')
  assert.equal(b.vars.onLimit, 'stop')
  assert.equal(b.vars.month, '2026-12')

  const empty = await doctorFor(cfg, { env: { ANTHROPIC_API_KEY: DUMMY, MCMATE_TIMEZONE: 'UTC' } })
  assert.equal(empty.by['budget.month'].vars.left, '450.00', 'no ledger yet → full budget')
  assert.equal(fs.existsSync(path.join(empty.root, 'data', 'spend-ledger.json')), false, 'doctor writes nothing')

  const full = await doctorFor({ ...cfg, budgets: { monthlyUsd: 40 } }, { env: { ANTHROPIC_API_KEY: DUMMY, MCMATE_TIMEZONE: 'UTC' }, ledger })
  assert.equal(full.by['budget.month'].key, 'doctor.budget.exhausted')
  assert.equal(full.by['budget.month'].level, 'warn')
  assert.equal(full.by['budget.month'].vars.left, '0.00')
})

test('readSpend: uses the policy time zone (MCMATE_TIMEZONE) for the month key', { skip: !supBuilt('spend-ledger.js') && 'supervisor not built' }, async () => {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'data'), { recursive: true })
  fs.writeFileSync(path.join(root, 'data', 'spend-ledger.json'), JSON.stringify({ version: 1, days: {}, months: { '2027-01': { player: 5, advisor: 1 }, '2026-12': { player: 2, advisor: 0 } } }))
  const at = new Date('2026-12-31T23:30:00Z') // already January in Istanbul
  assert.equal((await readSpend(root, { MCMATE_TIMEZONE: 'Europe/Istanbul' }, { monthlyUsd: 10 }, at)).spent, 6)
  assert.equal((await readSpend(root, { MCMATE_TIMEZONE: 'UTC' }, { monthlyUsd: 10 }, at)).spent, 2)
})
