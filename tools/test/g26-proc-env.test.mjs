// Release fix 26 (class 3, B4a / B4d / Y03 / A35 / B1): which environment names reach the processes the CLI starts.
// Each process is checked on its own (voice/chat bridge, event hub, plugin-mode MCP server, standalone supervisor), for
// both sources (the install's .env file and the caller's shell), through the real start functions with a fake spawn.
// Synthetic names and values only; nothing is started, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { main } from '../cli.mjs'
import { mcpChildEnv, mcpLaunchPlan } from '../mcmate/mcp-launch.mjs'
import {
  advisorKeyNames, bridgeChildEnv, bridgeEnvNames, configuredSecretNames, hubChildEnv, providerKeyName, serviceStart,
  servicePlan, startBridge, supervisorChildEnv, supervisorKeyNames,
} from '../mcmate/plugin-service.mjs'
import { SERVICE_NAME } from '../mcmate/event-hub.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const V = 'synthetic-value'
const tmp = (p = 'mcmate-g26-env-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const json = (body) => ({ ok: true, status: 200, json: async () => body })

/** Secrets that belong to no process under test unless the settings say so, plus harmless names that must pass. */
const SECRETS = {
  PROVIDER_CREDENTIAL: V, DISCORD_TOKEN: V, ELEVENLABS_API_KEY: V, GEMINI_API_KEY: V, GOOGLE_TTS_API_KEY: V,
  ANTHROPIC_API_KEY: V, OPENAI_API_KEY: V, OPENROUTER_API_KEY: V, MCMATE_TELEGRAM_TOKEN: V, MCMATE_PRIVATE_TOKEN: V,
  MCAI_OZEL_KEY: V, MY_SECRET: V, DB_PASSWORD: V, BOT_KEY: V, ZZ_UNRELATED_TOKEN: V,
}
const PLAIN = { PATH: 'p', MCMATE_EVENT_HUB_KEY_FILE: '1', MCMATE_LANG: 'en', MCAI_SOME_FLAG: '1' }
const dotenv = (o) => Object.entries(o).map(([k, v]) => `${k}=${v}`).join('\n')
const names = (env) => Object.keys(env).sort()
const leaked = (env, allowed = []) => Object.keys(SECRETS).filter((k) => env[k] !== undefined && !allowed.includes(k)).sort()

/** Runs `fn(source)` for a secret that lives only in .env and for one that lives only in the shell. */
function sources(config = null) {
  return ['file', 'shell'].map((source) => {
    const root = tmp()
    if (config) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config))
    if (source === 'file') fs.writeFileSync(path.join(root, '.env'), dotenv({ ...SECRETS, ...PLAIN }))
    return { source, root, shell: source === 'shell' ? { ...SECRETS, ...PLAIN } : { PATH: 'p' } }
  })
}

// ---------------------------------------------------------------- key names come from where the settings USE them

test('key names: derived from the roles in use, not from spelling (GEMINI_API_KEY is a model key or a voice key by use)', () => {
  const providers = {
    claude: { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key' },
    sub: { kind: 'anthropic', adapter: 'claude-agent' },
    gw: { kind: 'anthropic', adapter: 'claude-agent', baseUrl: 'https://gateway.example/v1', apiKeyEnv: 'MY_GATEWAY' },
    gem: { kind: 'gemini', adapter: 'openai-compatible', apiKeyEnv: 'GEMINI_API_KEY' },
    router: { kind: 'openrouter', adapter: 'openai-compatible', apiKeyEnv: 'OPENROUTER_API_KEY' },
    oc: { kind: 'custom', adapter: 'opencode-serve' },
  }
  assert.equal(providerKeyName(providers.claude), 'ANTHROPIC_API_KEY')
  assert.equal(providerKeyName(providers.sub), null, 'subscription login reads no key')
  assert.equal(providerKeyName(providers.gw), 'MY_GATEWAY')
  assert.equal(providerKeyName(providers.oc), null)
  assert.equal(providerKeyName(undefined), null)
  // Only the providers a role points at count; `router` is configured but unused.
  assert.deepEqual(supervisorKeyNames({ providers, roles: { player: { provider: 'claude' }, advisor: { provider: 'gem' } } }).sort(), ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY'])
  assert.deepEqual(supervisorKeyNames({ providers, roles: { player: { provider: 'sub' } } }), [])
  assert.deepEqual(supervisorKeyNames(null), [], 'no settings: no key (fail closed)')
  assert.deepEqual(advisorKeyNames({ providers, roles: { player: { provider: 'claude' }, advisor: { provider: 'gem' } } }), ['GEMINI_API_KEY'])
  assert.deepEqual(advisorKeyNames({ providers, roles: { player: { provider: 'router' } } }), ['OPENROUTER_API_KEY'], 'advisor follows the player')
  assert.deepEqual(advisorKeyNames({ providers, roles: { player: { provider: 'router' } }, advisor: { enabled: false } }), [])
  assert.deepEqual(configuredSecretNames({ providers, channels: { discord: { tokenEnv: 'MY_DISCORD' } }, server: { loginPlugin: { passwordEnv: 'MY_LOGIN' } } }).sort(),
    ['ANTHROPIC_API_KEY', 'GEMINI_API_KEY', 'MY_DISCORD', 'MY_GATEWAY', 'MY_LOGIN', 'OPENROUTER_API_KEY'])

  // Voice side: the cloud-free keys need the recorded consent; the model use of GEMINI_API_KEY gives the bridge nothing.
  assert.ok(!bridgeEnvNames({ providers, roles: { player: { provider: 'gem' } } }).includes('GEMINI_API_KEY'))
  assert.ok(!bridgeEnvNames({ voice: { provider: 'cloud-free' } }).includes('GEMINI_API_KEY'), 'no consent: no cloud-free key')
  assert.ok(!bridgeEnvNames({ voice: { provider: 'cloud-free', cloud: { acceptFreeTierDataUse: false } } }).includes('GOOGLE_TTS_API_KEY'))
  assert.deepEqual(bridgeEnvNames({ voice: { provider: 'cloud-free', cloud: { acceptFreeTierDataUse: true } } }).sort(), ['GEMINI_API_KEY', 'GOOGLE_TTS_API_KEY'])
  assert.deepEqual(bridgeEnvNames({ voice: { provider: 'cloud-paid' } }).sort(), ['ELEVENLABS_API_KEY'])
})

// ---------------------------------------------------------------- voice/chat bridge (B4a)

async function bridgeEnvFor({ root, shell, config }) {
  let seen
  const spawn = (cmd, args, opts) => { seen = opts.env; return { pid: 4711, unref() {} } }
  const base = servicePlan({ root, config, env: shell, exists: () => false })
  const plan = { ...base, bridge: { channels: [], reason: 'test' }, bridgeStateFile: path.join(root, 'state.json'), voice: { command: 'node', args: [path.join(root, 'bridge.js')], cwd: root, env: { MCMATE_ROOT: root } } }
  await startBridge({ root, plan, io: { spawn, procs: { isAlive: () => true, processInfo: () => null, listProcesses: async () => [], sameImage: () => false }, fetch: async () => { throw new Error('offline') }, now: () => new Date(), bridgeWaitMs: 0, env: shell } })
  return seen
}

test('bridge: .env and shell are filtered alike; only its own chat tokens pass with voice.provider=local', async () => {
  for (const s of sources()) {
    const env = await bridgeEnvFor({ ...s, config: { voice: { provider: 'local' }, channels: { discord: {} } } })
    assert.deepEqual(leaked(env, ['DISCORD_TOKEN']), [], `${s.source}: ${names(env)}`) // G29 Y03: Discord is enabled (its token passes); Telegram is not (checked below)
    assert.equal(env.DISCORD_TOKEN, V, `${s.source}: the bridge keeps its own Discord token`)
    assert.equal(env.MCMATE_TELEGRAM_TOKEN, undefined, `${s.source}: Telegram is not enabled`)
    assert.equal(env.MCMATE_PRIVATE_TOKEN, undefined, `${s.source}: the MCMATE_ prefix is no pass for a secret`)
    assert.equal(env.MCAI_OZEL_KEY, undefined, `${s.source}: the MCAI_ prefix is no pass for a secret`)
    assert.equal(env.MCMATE_EVENT_HUB_KEY_FILE, '1', `${s.source}: a switch that looks like a secret still arrives`)
    assert.equal(env.MCAI_SOME_FLAG, '1')
    assert.equal(env.PATH, 'p')
    assert.equal(env.MCMATE_ROOT, s.root)
  }
})

test('bridge: only the SELECTED voice provider\'s keys pass, cloud-free only with the consent', async () => {
  for (const s of sources()) {
    const paid = await bridgeEnvFor({ ...s, config: { voice: { provider: 'cloud-paid' } } })
    assert.equal(paid.ELEVENLABS_API_KEY, V, s.source)
    assert.equal(paid.GEMINI_API_KEY, undefined, s.source)
    const noConsent = await bridgeEnvFor({ ...s, config: { voice: { provider: 'cloud-free' } } })
    assert.equal(noConsent.GEMINI_API_KEY, undefined, `${s.source}: cloud-free without acceptFreeTierDataUse`)
    assert.equal(noConsent.GOOGLE_TTS_API_KEY, undefined, s.source)
    const free = await bridgeEnvFor({ ...s, config: { voice: { provider: 'cloud-free', cloud: { acceptFreeTierDataUse: true } } } })
    assert.equal(free.GEMINI_API_KEY, V, s.source)
    assert.equal(free.GOOGLE_TTS_API_KEY, V, s.source)
    assert.equal(free.ELEVENLABS_API_KEY, undefined, s.source)
    assert.equal(free.PROVIDER_CREDENTIAL, undefined, s.source)
  }
})

test('bridge: custom channel token name passes; a provider key stored under a plain MCMATE_ name does not', async () => {
  const config = { channels: { discord: { tokenEnv: 'MY_DISCORD' } }, providers: { r: { kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'MCMATE_ROUTER' } }, roles: { player: { provider: 'r' } } }
  const root = tmp()
  fs.writeFileSync(path.join(root, '.env'), dotenv({ MY_DISCORD: V, MCMATE_ROUTER: V }))
  const env = await bridgeEnvFor({ root, shell: { PATH: 'p' }, config })
  assert.equal(env.MY_DISCORD, V)
  assert.equal(env.MCMATE_ROUTER, undefined, 'configured key name without a secret shape')
})

test('bridge: the removed MCMATE_BRIDGE_FULL_ENV=1 changes nothing; the filter still applies', async () => {
  for (const s of sources()) {
    const env = await bridgeEnvFor({ ...s, shell: { ...s.shell, MCMATE_BRIDGE_FULL_ENV: '1' }, config: null })
    assert.equal(env.PROVIDER_CREDENTIAL, undefined, s.source)
    assert.equal(env.ELEVENLABS_API_KEY, undefined, s.source)
    assert.deepEqual(leaked(env), [], s.source)
  }
})

test('bridge on win32: names are compared without case; other spellings of a secret do not slip through', () => {
  const root = tmp()
  const base = { Path: 'p', discord_token: V, Provider_Credential: V, ElevenLabs_Api_Key: V, my_discord: V, Mcmate_Event_Hub_Key_File: '1', claude_code_entrypoint: 'claude-desktop' }
  const env = bridgeChildEnv({ root, baseEnv: base, planEnv: {}, names: bridgeEnvNames({ channels: { discord: { tokenEnv: 'MY_DISCORD' } } }), platform: 'win32' })
  assert.deepEqual(names(env), ['Mcmate_Event_Hub_Key_File', 'Path', 'my_discord']) // G29 Y03: discord_token is not this config's token name
  // POSIX: names are case-sensitive, so only the exact spelling is the bridge's token; secret shapes drop in any case.
  const posix = bridgeChildEnv({ root, baseEnv: base, planEnv: {}, names: bridgeEnvNames(null), platform: 'linux' })
  assert.deepEqual(names(posix).filter((k) => /token|credential|key/i.test(k)), [])
})

// ---------------------------------------------------------------- event hub (Y03 + B1)

async function hubSpawnFor({ root, shell, config }) {
  let seen = null
  const spawn = (cmd, args, opts) => { seen = { args, env: opts.env }; return { pid: 5151, unref() {} } }
  const fetchImpl = async () => { if (!seen) throw new Error('nothing listens'); return json({ service: SERVICE_NAME, pid: 5151, events: 0 }) }
  const configFile = path.join(root, 'config.json')
  const r = await serviceStart({ root, configFile, config, bridge: false, io: { spawn, procs: { isAlive: () => true, killTree: async () => true, listProcesses: async () => [], processInfo: () => null, sameImage: () => true }, fetch: fetchImpl, now: () => new Date(), execPath: 'node', env: shell, pollMs: 5, waitMs: 500 } })
  assert.equal(r.status, 'started')
  return seen
}

const HUB_CONFIG = {
  providers: { router: { kind: 'openrouter', adapter: 'openai-compatible', apiKeyEnv: 'OPENROUTER_API_KEY' }, oai: { kind: 'openai', adapter: 'openai-compatible', apiKeyEnv: 'OPENAI_API_KEY' } },
  roles: { player: { provider: 'oai', model: 'm' }, advisor: { provider: 'router', model: 'm' } },
}

test('hub: gets the advisor provider\'s key and no other secret, from .env or from the shell; no host markers', async () => {
  for (const s of sources(HUB_CONFIG)) {
    const shell = { ...s.shell, CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_REMOTE: 'true', CLAUDECODE: '1', CODEX_HOME: '/h' }
    const { env, args } = await hubSpawnFor({ root: s.root, shell, config: HUB_CONFIG })
    assert.deepEqual(leaked(env, ['OPENROUTER_API_KEY']), [], `${s.source}: ${names(env)}`)
    assert.equal(env.OPENROUTER_API_KEY, V, `${s.source}: the advisor key arrives`)
    assert.equal(env.OPENAI_API_KEY, undefined, `${s.source}: the player's key is not the hub's`)
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined, 'B1: host marker')
    assert.equal(env.CLAUDE_CODE_REMOTE, undefined, 'B1: host marker')
    assert.equal(env.CODEX_HOME, '/h', 'third-party settings stay (the hub starts CLIs)')
    // The hub selects what it loads from --env-file itself (event-hub.mjs); the spawn environment is checked here.
    assert.equal(args.includes('--env-file'), s.source === 'file')
  }
})

test('hub: the removed MCMATE_HUB_FULL_ENV=1 changes nothing; the chat token and host markers stay out', async () => {
  const root = tmp()
  fs.writeFileSync(path.join(root, '.env'), dotenv(SECRETS))
  const { env, args } = await hubSpawnFor({ root, shell: { PATH: 'p', MCMATE_HUB_FULL_ENV: '1', CLAUDE_CODE_ENTRYPOINT: 'cli' }, config: HUB_CONFIG })
  assert.equal(env.DISCORD_TOKEN, undefined)
  assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined)
  assert.ok(args.includes('--env-file'))
})

test('hub on win32: another spelling of the advisor key is still the advisor key; other secrets drop', () => {
  const env = hubChildEnv({ root: tmp(), baseEnv: { Path: 'p', openrouter_api_key: V, Discord_Token: V, provider_credential: V }, names: ['OPENROUTER_API_KEY'], platform: 'win32' })
  assert.deepEqual(names(env), ['Path', 'openrouter_api_key'])
})

// ---------------------------------------------------------------- plugin-mode MCP server (B4d)

function fakeMcpInstall() {
  const root = tmp()
  const server = path.join(root, 'minecraft-agent-mcp', 'dist', 'mcp-server.js')
  fs.mkdirSync(path.dirname(server), { recursive: true })
  fs.writeFileSync(server, '// fake\n')
  fs.mkdirSync(path.join(root, 'bot'), { recursive: true })
  fs.writeFileSync(path.join(root, 'bot', 'mcp-profiles.json'), JSON.stringify({ varsayilan: 'yerel', argumanlar: ['minecraft-agent-mcp/dist/mcp-server.js'], profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1' } } }))
  return root
}

test('MCP: the harness environment reaches the server without any secret; settings, flags and key FILE paths arrive', () => {
  const root = fakeMcpInstall()
  const harness = { ...SECRETS, ...PLAIN, MCMATE_EVENT_KEY: V, SERVER_LOGIN_PASSWORD_FILE: '/f', MCAI_WAIT_LEGACY: '1', MINECRAFT_VERSION: '1.21', CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', UNRELATED_SETTING: 'x' }
  const plan = mcpLaunchPlan({ root, config: null, env: harness, execPath: 'node' })
  assert.deepEqual(leaked(plan.env), [], names(plan.env).join(' '))
  assert.equal(plan.env.PATH, 'p')
  assert.equal(plan.env.MCMATE_PLUGIN_MODE, '1', 'what the launcher sets is applied last')
  assert.equal(plan.env.MCMATE_EVENT_HUB_KEY_FILE, path.join(root, '.runtime', 'olay-anahtari'), 'a key FILE path is not a secret')
  assert.equal(plan.env.SERVER_LOGIN_PASSWORD_FILE, '/f')
  assert.equal(plan.env.MCAI_WAIT_LEGACY, '1', 'rollback flags pass by prefix')
  assert.equal(plan.env.MINECRAFT_VERSION, '1.21')
  assert.equal(plan.env.CLAUDECODE, '1', 'the server names its host with it')
  assert.equal(plan.env.CLAUDE_CODE_ENTRYPOINT, undefined)
  assert.equal(plan.env.UNRELATED_SETTING, undefined, 'allow list: an unrelated name is not inherited')
  assert.ok(!Object.values(plan.env).includes(V) || plan.env.MCMATE_EVENT_KEY === V, 'only the process key may carry the synthetic value')
})

test('MCP: the removed MCMATE_MCP_ENV_LEGACY=1 changes nothing (chat tokens stay out); win32 spellings drop too', () => {
  const legacy = mcpChildEnv({ ...SECRETS, PATH: 'p', MCMATE_MCP_ENV_LEGACY: '1' }, { X: '1' })
  assert.equal(legacy.DISCORD_TOKEN, undefined, 'a chat token does not pass')
  assert.equal(legacy.PROVIDER_CREDENTIAL, undefined)
  assert.equal(legacy.ANTHROPIC_API_KEY, undefined, 'model keys never pass')
  assert.equal(legacy.X, '1')
  assert.equal(mcpChildEnv({ ANTHROPIC_API_KEY: V, DISCORD_TOKEN: V, MCMATE_CHILD_ENV_LEGACY: '1' }).ANTHROPIC_API_KEY, undefined, 'the global rollback keeps model keys out as well')
  const win = mcpChildEnv({ Path: 'p', discord_token: V, Provider_Credential: V, elevenlabs_api_key: V, minecraft_host: 'h' }, {}, { platform: 'win32' })
  assert.deepEqual(names(win), ['Path', 'minecraft_host'])
})

// K2 (B4d, remaining gap): the role passes project-prefixed names, so a key the settings keep under a name without a
// secret shape (apiKeyEnv: "MCMATE_MYROUTER") reached the plugin-mode MCP server. The launcher now hands the configured
// key names to the selection.
test('MCP: a configured key name with a project prefix and no secret shape does not reach the server', () => {
  const root = fakeMcpInstall()
  const config = {
    providers: { router: { kind: 'openrouter', adapter: 'openai-compatible', apiKeyEnv: 'MCMATE_MYROUTER' }, gw: { kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'MCP_GATEWAY' } },
    channels: { telegram: { enabled: false, tokenEnv: 'MCAI_MYCHAT' } },
    server: { loginPlugin: { passwordEnv: 'MINECRAFT_MYLOGIN' } },
    roles: { player: { provider: 'router', model: 'm' } },
  }
  const CONFIGURED = ['MCMATE_MYROUTER', 'MCP_GATEWAY', 'MCAI_MYCHAT', 'MINECRAFT_MYLOGIN']
  assert.deepEqual(CONFIGURED.filter((n) => !configuredSecretNames(config).includes(n)), [])
  const harness = { PATH: 'p', ...Object.fromEntries(CONFIGURED.map((n) => [n, V])), MCMATE_LANG: 'en', MCAI_WAIT_LEGACY: '1', MINECRAFT_VERSION: '1.21', MCMATE_EVENT_KEY: V }
  // settings mapping (compiled supervisor) is not under test here: runtime null keeps the plan independent of a build
  const plan = mcpLaunchPlan({ root, config, env: harness, execPath: 'node', runtime: null })
  for (const n of CONFIGURED) assert.equal(plan.env[n], undefined, `${n} reached the MCP server`)
  assert.equal(plan.env.MCMATE_LANG, 'en', 'ordinary project settings still pass')
  assert.equal(plan.env.MCAI_WAIT_LEGACY, '1')
  assert.equal(plan.env.MINECRAFT_VERSION, '1.21')
  assert.equal(plan.env.MCMATE_EVENT_KEY, V, 'the server\'s own key is not affected by the list')
  // Control: the same environment without the settings (the call before this fix). The values pass: this is the gap.
  const before = mcpLaunchPlan({ root, config: null, env: harness, execPath: 'node' })
  for (const n of CONFIGURED) assert.equal(before.env[n], V, `${n}: without the configured names the role passes it by prefix`)
  // The removed MCMATE_MCP_ENV_LEGACY=1 is not a way back.
  const legacy = mcpLaunchPlan({ root, config, env: { ...harness, MCMATE_MCP_ENV_LEGACY: '1' }, execPath: 'node', runtime: null })
  for (const n of CONFIGURED) assert.equal(legacy.env[n], undefined, n)
  // Helper level, win32: another spelling of the configured name is the same name.
  const win = mcpChildEnv({ Path: 'p', mcmate_myrouter: V, MCMATE_LANG: 'en' }, {}, { platform: 'win32', secretNames: ['MCMATE_MYROUTER'] })
  assert.deepEqual(names(win), ['MCMATE_LANG', 'Path'])
  // What the launcher itself sets still wins (applied last).
  assert.equal(mcpChildEnv({ PATH: 'p' }, { MCMATE_MYROUTER: 'deliberate' }, { secretNames: ['MCMATE_MYROUTER'] }).MCMATE_MYROUTER, 'deliberate')
})

// ---------------------------------------------------------------- standalone supervisor (`mcmate start`, Y03)

function supInstall(config) {
  const root = tmp()
  const sup = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
  fs.mkdirSync(path.dirname(sup), { recursive: true })
  fs.writeFileSync(sup, '')
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config))
  return root
}

async function supervisorEnvFor({ root, shell }) {
  const calls = []
  const spawn = (file, args, opts) => { calls.push(opts); const c = new EventEmitter(); process.nextTick(() => c.emit('exit', 0)); return c }
  const out = []
  const code = await main(['--root', root, 'start', '--force'], { env: { MCMATE_LANG: 'en', ...shell }, out: (s) => out.push(s), err: (s) => out.push(s), interactive: false, delegates: null, spawn, signals: new EventEmitter() })
  assert.equal(code, 0, out.join('\n'))
  assert.equal(calls.length, 1)
  return calls[0].env
}

const SUP_CONFIG = {
  version: 1,
  providers: { router: { kind: 'openrouter', adapter: 'openai-compatible', apiKeyEnv: 'OPENROUTER_API_KEY' }, oai: { kind: 'openai', adapter: 'openai-compatible', apiKeyEnv: 'OPENAI_API_KEY' } },
  roles: { player: { provider: 'router', model: 'm' } },
  voice: { provider: 'cloud-free', cloud: { acceptFreeTierDataUse: true } },
}

test('supervisor: `mcmate start` passes the keys of the roles in use and nothing else, from .env or from the shell', async () => {
  for (const source of ['file', 'shell']) {
    const root = supInstall(SUP_CONFIG)
    if (source === 'file') fs.writeFileSync(path.join(root, '.env'), dotenv({ ...SECRETS, ...PLAIN }))
    const shell = source === 'shell' ? { ...SECRETS, ...PLAIN } : { PATH: 'p' }
    const env = await supervisorEnvFor({ root, shell: { ...shell, CLAUDE_CODE_ENTRYPOINT: 'claude-vscode', CODEX_HOME: '/h' } })
    assert.deepEqual(leaked(env, ['OPENROUTER_API_KEY']), [], `${source}: ${names(env)}`)
    assert.equal(env.OPENROUTER_API_KEY, V, `${source}: the player's key arrives`)
    assert.equal(env.OPENAI_API_KEY, undefined, `${source}: a configured but unused provider's key stays out`)
    assert.equal(env.GEMINI_API_KEY, undefined, `${source}: a voice key is not a model key here`)
    assert.equal(env.CLAUDE_CODE_ENTRYPOINT, undefined, 'B1: host marker')
    assert.equal(env.CODEX_HOME, '/h')
    assert.equal(env.MCAI_SOME_FLAG, '1')
    assert.equal(env.MCMATE_ROOT, root)
    assert.equal(env.MCMATE_CONFIG, path.join(root, 'config.json'))
  }
})

test('supervisor: the shell wins over .env; the removed MCMATE_START_FULL_ENV=1 changes nothing', async () => {
  const root = supInstall(SUP_CONFIG)
  fs.writeFileSync(path.join(root, '.env'), dotenv({ OPENROUTER_API_KEY: 'from-file', DISCORD_TOKEN: V }))
  assert.equal((await supervisorEnvFor({ root, shell: { OPENROUTER_API_KEY: 'from-shell' } })).OPENROUTER_API_KEY, 'from-shell')
  assert.equal((await supervisorEnvFor({ root, shell: {} })).DISCORD_TOKEN, undefined)
  assert.equal((await supervisorEnvFor({ root, shell: { MCMATE_START_FULL_ENV: '1' } })).DISCORD_TOKEN, undefined)
})

test('supervisor on win32: another spelling of the role key passes, other secrets drop; unreadable settings give no key', () => {
  const root = tmp()
  const base = { Path: 'p', openrouter_api_key: V, Discord_Token: V, ElevenLabs_Api_Key: V, provider_credential: V }
  assert.deepEqual(names(supervisorChildEnv({ root, baseEnv: base, config: SUP_CONFIG, platform: 'win32' })), ['Path', 'openrouter_api_key'])
  assert.deepEqual(names(supervisorChildEnv({ root, baseEnv: base, config: SUP_CONFIG, platform: 'linux' })), ['Path'], 'POSIX: the configured name is case-sensitive')
  assert.deepEqual(names(supervisorChildEnv({ root, baseEnv: { PATH: 'p', OPENROUTER_API_KEY: V }, config: null })), ['PATH'])
})
