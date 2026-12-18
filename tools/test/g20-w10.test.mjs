// Görev 20 W10: doctor (connection plan line, hub port, identities.web). Temp folders only; nothing is started.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runDoctor } from '../mcmate/doctor.mjs'

function ossRoot(cfg) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-w10-'))
  fs.mkdirSync(path.join(root, 'packages', 'mcp'), { recursive: true })
  fs.mkdirSync(path.join(root, 'packages', 'bot'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'bot', 'mcp-profiles.json'), JSON.stringify({
    varsayilan: 'yerel', argumanlar: [],
    profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '25565', MINECRAFT_USERNAME: 'McmateBot', SERVER_PROFILE: 'local' } },
  }))
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, ...cfg }))
  return { root, configFile }
}
const run = (cfg, extra = {}) => { const r = ossRoot(cfg); return runDoctor({ ...r, env: {}, quick: true, portCheck: async () => true, ...extra }) }
const find = (rep, id) => rep.checks.find((c) => c.id === id)

test('W10 doctor: a remote host without --real fails with the connection plan code; --real + permission + strict passes', async () => {
  const remote = { host: 'play.example.invalid', auth: 'offline', username: 'BlueBot', profile: 'public_strict', ownerPermission: { confirmed: true, host: 'play.example.invalid' } }
  const noReal = find(await run({ server: remote }), 'connection')
  assert.equal(noReal?.level, 'fail')
  assert.equal(noReal.vars.code, 'REMOTE_NEEDS_REAL')
  const local = find(await run({ server: { ...remote, profile: 'local' } }, { real: true }), 'connection')
  assert.equal(local?.vars.code, 'NOT_STRICT')
  const noPerm = find(await run({ server: { ...remote, ownerPermission: undefined } }, { real: true }), 'connection')
  assert.equal(noPerm?.vars.code, 'OWNER_PERMISSION')
  const ok = find(await run({ server: remote }, { real: true }), 'connection')
  assert.equal(ok?.level, 'ok')
})

test('W10 doctor: without the compiled supervisor the old permission line stays', async () => {
  const remote = { host: 'play.example.invalid', auth: 'offline', username: 'BlueBot' }
  const rep = await run({ server: remote }, { connection: null })
  assert.equal(find(rep, 'connection'), undefined)
  assert.equal(find(rep, 'permission')?.level, 'warn')
})

test('W10 A21(1)(e): port 47811 held by the mcmate event hub is not "busy (foreign)"', async () => {
  const busy = async (port) => port !== 47811
  const hub = await run({}, { portCheck: busy, hubCheck: async () => true })
  assert.equal(find(hub, 'port.47811').key, 'doctor.port.hub')
  const foreign = await run({}, { portCheck: busy, hubCheck: async () => false })
  assert.equal(find(foreign, 'port.47811').key, 'doctor.port.busy')
})

test('W10 A41(4): identities.web other than "panel" warns', async () => {
  const rep = await run({ people: [{ minecraftName: 'Alice', role: 'friend', identities: { web: 'alice' } }, { minecraftName: 'Bob', role: 'friend', identities: { web: 'panel' } }] })
  assert.equal(find(rep, 'identities.web.0')?.level, 'warn')
  assert.equal(find(rep, 'identities.web.1'), undefined)
})

// ---------------------------------------------------------------- cli-commands (open-source layout forced with delegates: null)
import { main } from '../cli.mjs'

async function cli(root, argv, { fetch: fetchImpl } = {}) {
  const out = [], err = []
  const code = await main(['--root', root, '--config', path.join(root, 'config.json'), ...argv], {
    env: { MCMATE_LANG: 'en' }, out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null,
    portCheck: async () => true, spawnSync: () => { throw new Error('no spawnSync') }, runCommand: () => { throw new Error('no service manager') },
    now: () => new Date('2026-12-16T10:00:00.000Z'), ...(fetchImpl ? { fetch: fetchImpl } : {}),
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

test('W10 A45(3): plugin service stop --json and validate --fetch-schemas --json print pure JSON', async () => {
  const { root } = ossRoot({})
  const REPO = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', '..')
  const stop = await cli(root, ['plugin', 'service', 'stop', '--json'])
  assert.equal(stop.code, 0, stop.err)
  assert.deepEqual(JSON.parse(stop.out), [])
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-w10-plugin-'))
  const b = await cli(REPO, ['plugin', 'build', '--out', outDir, '--harness', 'claude'])
  assert.equal(b.code, 0, b.err)
  const failing = async () => { throw new Error('offline in test') }
  const v = await cli(REPO, ['plugin', 'validate', '--out', outDir, '--harness', 'claude', '--fetch-schemas', '--json'], { fetch: failing })
  assert.doesNotThrow(() => JSON.parse(v.out), v.out)
  assert.match(v.err, /offline in test/)
})

test('W10 cmdLogs: --delete without --days uses logging.retentionDays', async () => {
  const { root, configFile } = ossRoot({ logging: { retentionDays: 3 } })
  const r = await cli(root, ['logs', '--delete'])
  assert.equal(r.code, 0, r.err)
  assert.match(r.out, /older than 3 days/)
  fs.writeFileSync(configFile, JSON.stringify({ version: 1 }))
  assert.match((await cli(root, ['logs', '--delete'])).out, /older than 14 days/)
  assert.match((await cli(root, ['logs', '--delete', '--days', '5'])).out, /older than 5 days/)
})

test('W10 resetConnection (open-source layout): the saved server picks the AGENT_DB of the state file', async () => {
  const { root } = ossRoot({ server: { host: 'localhost', port: 25999, auth: 'offline', username: 'BlueBot' } })
  const profiles = path.join(root, 'packages', 'bot', 'mcp-profiles.json')
  const f = JSON.parse(fs.readFileSync(profiles, 'utf8'))
  f.profiller.yerel.AGENT_DB = 'bot/veri/agent-yerel.sqlite'
  fs.writeFileSync(profiles, JSON.stringify(f))
  fs.mkdirSync(path.join(root, 'packages', 'supervisor', 'dist'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'dist', 'index.js'), '')
  const r = await cli(root, ['start', '--reset-connection', '--dry-run'])
  assert.match(r.out, /agent-localhost-25999\.sqlite\.baglanti\.json/, r.out)
})

// ---------------------------------------------------------------- plugin service: .env filtering for the bridge (A35(1))
import { startBridge, bridgeEnvNames } from '../mcmate/plugin-service.mjs'

test('W10 A35(1): the bridge gets only channel token names and MCMATE_/MCAI_ names from .env', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-w10-env-'))
  fs.writeFileSync(path.join(root, '.env'), ['ANTHROPIC_API_KEY=provider-secret', 'MY_DISCORD=chat-token', 'MCMATE_TELEGRAM_TOKEN=tg', 'MCAI_X=1', 'OTHER_SECRET=nope'].join('\n'))
  const config = { channels: { discord: { tokenEnv: 'MY_DISCORD' } } }
  assert.deepEqual(bridgeEnvNames(config).sort(), ['MY_DISCORD']) // G29 Y03: Telegram is not enabled, so its token name does not pass
  let seen
  const spawn = (cmd, args, opts) => { seen = opts.env; return { pid: 99999, unref() {} } }
  const plan = { bridgeEnvNames: bridgeEnvNames(config), bridge: { channels: [], reason: 'x' }, bridgeStateFile: path.join(root, 'state.json'), voice: { command: 'node', args: ['x.js'], cwd: root, env: { MCMATE_ROOT: root } } }
  await startBridge({ root, plan, io: { spawn, procs: { isAlive: () => true }, fetch: async () => { throw new Error('x') }, now: () => new Date(), bridgeWaitMs: 0, env: {} } })
  assert.equal(seen.MY_DISCORD, 'chat-token')
  assert.equal(seen.MCMATE_TELEGRAM_TOKEN, undefined)
  assert.equal(seen.MCAI_X, '1')
  assert.equal(seen.ANTHROPIC_API_KEY, undefined)
  assert.equal(seen.OTHER_SECRET, undefined)
})

// ---------------------------------------------------------------- providers (A6)
import { PROVIDER_PRESETS, findPreset, withSupervisorPresets } from '../mcmate/providers.mjs'

test('W10 A6: the wizard writes the supervisor id "commandcode" (old "command-code" still resolves); rows follow the supervisor JSON', () => {
  assert.ok(PROVIDER_PRESETS.some((p) => p.id === 'commandcode'))
  assert.ok(!PROVIDER_PRESETS.some((p) => p.id === 'command-code'))
  assert.equal(findPreset('command-code')?.id, 'commandcode')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-w10-presets-'))
  fs.writeFileSync(path.join(dir, 'zai.json'), JSON.stringify({ id: 'zai', adapter: 'openai-compatible', apiKeyEnv: 'ZAI_OTHER_KEY', baseUrl: 'https://example.invalid/v1' }))
  const rows = withSupervisorPresets([{ id: 'zai', adapter: 'openai-compatible', apiKeyEnv: 'ZAI_API_KEY', baseUrl: 'https://old.invalid', subscription: true }, { id: 'kimi', adapter: 'openai-compatible', apiKeyEnv: 'K', baseUrl: 'u', subscription: true }], dir)
  assert.equal(rows[0].apiKeyEnv, 'ZAI_OTHER_KEY')
  assert.equal(rows[0].baseUrl, 'https://example.invalid/v1')
  assert.equal(rows[1].apiKeyEnv, 'K', 'no file: the row stays')
})
