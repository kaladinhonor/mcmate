// Release fix 26, class 3 (environment forwarding to child processes): the supervisor twin of the per-role child
// environment module (src/child-env.ts). Synthetic names and values only. The cross-package contract (same tables
// and same output as the tools and voice copies) is tools/test/g26-child-env-contract.test.mjs.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { childEnv, isLoginSwitch, isSecretName, pickNames, stripHostMarkers, HOST_MARKERS, LOGIN_SWITCHES, NOT_SECRET, ROLES, SECRET_NAME, type ChildRole } from '../child-env.js'

const SYSTEM = { PATH: '/synthetic/bin', SYSTEMROOT: 'S:\\Windows', TEMP: '/synthetic/tmp', HOME: '/synthetic/home', USERPROFILE: 'S:\\Profiles\\synthetic', APPDATA: 'S:\\AppData', LANG: 'en_US.UTF-8', LC_ALL: 'C', TZ: 'UTC', HTTPS_PROXY: 'http://127.0.0.1:9' }
/** Synthetic secrets nobody asked for. */
const SECRETS = { PROVIDER_CREDENTIAL: 'syn-1', DISCORD_TOKEN: 'syn-2', ELEVENLABS_API_KEY: 'syn-3', GEMINI_API_KEY: 'syn-4', OPENAI_API_KEY: 'syn-5', MCMATE_TELEGRAM_TOKEN: 'syn-6', BOT_KEY: 'syn-7', X_SECRET: 'syn-8', ANTHROPIC_API_KEY: 'syn-9', DB_PASSWORD: 'syn-10', HF_TOKEN: 'syn-11', MCMATE_PRIVATE_TOKEN: 'syn-12', MCAI_OZEL_KEY: 'syn-13', ZZ_UNRELATED_TOKEN: 'syn-14', MCAI_OLAY_ANAHTARI: 'syn-15', MCAI_IPTAL_ANAHTARI: 'syn-16', MCMATE_EVENT_KEY: 'syn-17', MCMATE_CANCEL_KEY: 'syn-18' }
/** The only secrets a role receives without opts.allow (G31: the new key names and, for one release, the old ones). */
const ROLE_SECRETS = { supervisor: ['MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI'], 'event-hub': ['MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI'], 'voice-bridge': ['DISCORD_TOKEN', 'MCMATE_TELEGRAM_TOKEN', 'MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI'], mcp: ['MCMATE_EVENT_KEY', 'MCMATE_CANCEL_KEY', 'MCAI_OLAY_ANAHTARI', 'MCAI_IPTAL_ANAHTARI'] }
const SWITCHES = { MCMATE_EVENT_HUB_KEY_FILE: '/synthetic/hub.key' }
const FLAGS = { MCMATE_ROOT: '/synthetic/root', MCMATE_WAIT_LEGACY: '1', MCAI_PATHFINDER_GOTO_LEGACY: '1', MCMATE_GATEWAY_MAX_TOKENS: '512' }
const HOST = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'r1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's1', CLAUDE_CODE_CHILD_INDEX: '2', CLAUDE_CODE_MESSAGING_SOCKET: '/synthetic/sock', CLAUDE_CODE_EXECPATH: '/synthetic/claude', CLAUDE_CODE_STARTER_KIND: 'x', CLAUDE_PID: '1', CLAUDE_EFFORT: 'high' }
const HOST_KEPT = { CLAUDE_CODE_GIT_BASH_PATH: 'S:\\git\\bash.exe', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000', CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' }
const MISC = { MINECRAFT_HOST: '127.0.0.1', SERVER_LOGIN_PASSWORD_FILE: '/synthetic/pw', PYTHONUNBUFFERED: '1', HF_HOME: '/synthetic/hf', OMP_NUM_THREADS: '2', MCMATE_TTS_DEVICE: 'cpu', CODEX_HOME: '/synthetic/codex', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', CLAUDE_CONFIG_DIR: '/synthetic/claude', MAX_THINKING_TOKENS: '1000' }
const FULL: Record<string, string> = { ...SYSTEM, ...SECRETS, ...SWITCHES, ...FLAGS, ...HOST, ...HOST_KEPT, ...MISC }
const PLATFORMS = ['win32', 'linux']

test('child-env: a secret reaches only the role that needs it', () => {
  for (const platform of PLATFORMS) {
    for (const role of ROLES) {
      const mine: readonly string[] = ROLE_SECRETS[role as keyof typeof ROLE_SECRETS] ?? []
      for (const base of [SECRETS, FULL]) {
        const out = childEnv(role, base, { platform })
        for (const [name, value] of Object.entries(SECRETS)) {
          if (mine.includes(name)) assert.equal(out[name], value, `${role} must receive its own ${name}`)
          else assert.equal(name in out, false, `${name} leaked to ${role} (${platform})`)
        }
      }
    }
  }
})

test('child-env: lower-case secret names do not slip through (win32 and elsewhere)', () => {
  const base = { ...SYSTEM, discord_token: 'syn-a', openai_api_key: 'syn-b', provider_credential: 'syn-c', bot_key: 'syn-d', x_secret: 'syn-e' }
  for (const platform of PLATFORMS) {
    for (const role of ROLES) {
      const leaked = Object.keys(childEnv(role, base, { platform })).filter((k) => /token|key|credential|secret/i.test(k))
      // on win32 the bridge's own channel token is the same variable whatever the case
      assert.deepEqual(leaked, platform === 'win32' && role === 'voice-bridge' ? ['discord_token'] : [], `${role} ${platform}`)
    }
  }
  // two spellings of one name fold into one entry on win32; the secret is still dropped
  assert.deepEqual(childEnv('mcp', { Path: 'a', PATH: 'b', DISCORD_TOKEN: 'syn', discord_token: 'syn' }, { platform: 'win32' }), { PATH: 'b' })
})

test('child-env: secret-shaped switches and project flags arrive', () => {
  for (const platform of PLATFORMS) {
    for (const role of ['supervisor', 'voice-bridge', 'event-hub', 'mcp', 'worker', 'sdk-child', 'helper'] as ChildRole[]) {
      const out = childEnv(role, FULL, { platform })
      for (const [k, v] of Object.entries({ ...SWITCHES, ...FLAGS })) assert.equal(out[k], v, `${k} must reach ${role} (${platform})`)
      assert.equal(out.PATH, SYSTEM.PATH)
    }
    assert.equal(childEnv('mcp', FULL, { platform }).SERVER_LOGIN_PASSWORD_FILE, MISC.SERVER_LOGIN_PASSWORD_FILE)
  }
  for (const n of NOT_SECRET) {
    assert.equal(isSecretName(n), false, n)
    assert.ok(SECRET_NAME.test(n), `${n}: NOT_SECRET holds only secret-shaped names`)
  }
  for (const n of Object.keys(SECRETS)) assert.equal(isSecretName(n), true, n)
  for (const n of ['MCMATE_GATEWAY_MAX_TOKENS', 'MAX_THINKING_TOKENS', 'PATH', 'PATHEXT', 'MINECRAFT_AUTH']) assert.equal(isSecretName(n), false, n)
})

test('child-env: opts.allow, opts.secretNames and opts.extra', () => {
  for (const platform of PLATFORMS) {
    const bridge = childEnv('voice-bridge', FULL, { platform, allow: ['ELEVENLABS_API_KEY'] })
    assert.equal(bridge.ELEVENLABS_API_KEY, SECRETS.ELEVENLABS_API_KEY)
    assert.equal('GEMINI_API_KEY' in bridge, false)
    const sup = childEnv('supervisor', FULL, { platform, allow: ['OPENAI_API_KEY'] })
    assert.equal(sup.OPENAI_API_KEY, SECRETS.OPENAI_API_KEY)
    assert.equal('ANTHROPIC_API_KEY' in sup, false)
    assert.equal('DISCORD_TOKEN' in sup, false)
    // a configured key name without a secret shape is dropped once the caller reports it
    const odd = { ...SYSTEM, MY_OPENROUTER: 'syn-odd' }
    assert.equal(childEnv('sdk-child', odd, { platform }).MY_OPENROUTER, 'syn-odd')
    assert.equal('MY_OPENROUTER' in childEnv('sdk-child', odd, { platform, secretNames: ['MY_OPENROUTER'] }), false)
    assert.equal(childEnv('supervisor', odd, { platform, secretNames: ['MY_OPENROUTER'], allow: ['MY_OPENROUTER'] }).MY_OPENROUTER, 'syn-odd')
    const mcp = childEnv('mcp', FULL, { platform, extra: { MCMATE_EVENT_KEY: 'syn-own', ANTHROPIC_API_KEY: '', GONE: undefined } })
    assert.equal(mcp.MCMATE_EVENT_KEY, 'syn-own')
    assert.equal(mcp.ANTHROPIC_API_KEY, '')
    assert.equal('GONE' in mcp, false)
  }
  assert.deepEqual(pickNames({ discord_token: 'a', OTHER: 'b' }, ['DISCORD_TOKEN'], 'win32'), { DISCORD_TOKEN: 'a' })
  assert.deepEqual(pickNames({ discord_token: 'a' }, ['DISCORD_TOKEN'], 'linux'), {})
})

test('child-env: host markers are removed; sdk-child writes its own entry point', () => {
  for (const platform of PLATFORMS) {
    for (const role of ['sdk-child', 'supervisor', 'event-hub', 'voice-bridge', 'mcp', 'harness-cli'] as ChildRole[]) {
      const out = childEnv(role, FULL, { platform })
      for (const k of Object.keys(HOST)) {
        if (k === 'CLAUDE_CODE_ENTRYPOINT' && role === 'sdk-child') continue
        if (k === 'CLAUDECODE' && role === 'mcp') continue
        assert.equal(k in out, false, `${k} reached ${role} (${platform})`)
      }
    }
    const sdk = childEnv('sdk-child', FULL, { platform })
    assert.equal(sdk.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
    for (const [k, v] of Object.entries(HOST_KEPT)) assert.equal(sdk[k], v, k)
    assert.equal('ANTHROPIC_BASE_URL' in sdk, false)
    assert.equal('CLAUDE_CONFIG_DIR' in sdk, false)
    assert.equal(childEnv('mcp', FULL, { platform }).CLAUDECODE, '1')
  }
  // Görev 31: MCMATE_CHILD_HOST_ENV=inherit was removed; defined or not, the markers are stripped and the entry point is written
  const inherit = childEnv('sdk-child', { ...FULL, MCMATE_CHILD_HOST_ENV: 'inherit' }, { platform: 'linux' })
  for (const k of Object.keys(HOST)) if (k !== 'CLAUDE_CODE_ENTRYPOINT') assert.equal(k in inherit, false, k)
  assert.equal(inherit.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  assert.equal('OPENAI_API_KEY' in inherit, false)
  const stripped = stripHostMarkers(FULL, 'linux')
  for (const k of Object.keys(HOST)) assert.equal(k in stripped, false, k)
  assert.equal(stripped.CLAUDE_CODE_GIT_BASH_PATH, HOST_KEPT.CLAUDE_CODE_GIT_BASH_PATH)
  assert.ok(HOST_MARKERS.names.includes('CLAUDE_CODE_ENTRYPOINT'))
})

test('child-env: MCMATE_CHILD_ENV_LEGACY=1 returns base + extra unchanged', () => {
  const base = { ...FULL, MCMATE_CHILD_ENV_LEGACY: '1' }
  for (const role of ROLES) {
    assert.deepEqual(childEnv(role, base, { platform: 'linux', extra: { EXTRA_ONE: 'e' } }), { ...base, EXTRA_ONE: 'e' }, role)
    assert.equal('OPENAI_API_KEY' in childEnv(role, base, { platform: 'linux', legacy: false }), false, role)
  }
})

// The role filters must not be weaker than the filters they replace (frozen copies of the earlier lists).
test('child-env: sdk-child and harness-cli drop everything the earlier filters dropped', () => {
  const OLD_SDK = [/^ANTHROPIC_API_KEY$/i, /^ANTHROPIC_AUTH_TOKEN$/i, /^CLAUDE_CODE_OAUTH_TOKEN$/i, /^ANTHROPIC_BASE_URL$/i, /^CLAUDE_CONFIG_DIR$/i, /^DISCORD_TOKEN$/i, /TOKEN$/i, /SECRET/i, /PASSWORD/i, /^MCAI_.*ANAHTAR/i, /(?:^|_)API_?KEY$/i, /_KEY$/i]
  const OLD_CLI = [/API[_-]?KEY/i, /(^|_)KEY$/i, /TOKEN/i, /SECRET/i, /PASSWORD/i, /CREDENTIAL/i, /^ANTHROPIC_/i, /^OPENAI_/i, /^CLAUDE_CODE_OAUTH/i, /^MCAI_/i, /^MCMATE_/i, /^DISCORD_/i]
  const corpus: Record<string, string> = { ...FULL, MCMATE_SECRETS_FILE: '/synthetic/.env', OPENAI_BASE_URL: 'u', ANTHROPIC_MODEL: 'm', DISCORD_GUILD: 'g', MY_SECRET_THING: 's', CLIENTSECRET: 's', GITHUB_TOKEN_FILE: 'f', npm_config_authtoken: 't', APIKEY: 'k', KEY: 'k' }
  // Deliberate differences: limits that only contain the word TOKENS.
  const SDK_NOW_PASSES = new Set<string>()
  const CLI_NOW_PASSES = new Set(['MAX_THINKING_TOKENS'])
  for (const platform of PLATFORMS) {
    const sdk = childEnv('sdk-child', corpus, { platform, extra: {} })
    const cli = childEnv('harness-cli', corpus, { platform })
    for (const name of Object.keys(corpus)) {
      if (OLD_SDK.some((re) => re.test(name)) && !SDK_NOW_PASSES.has(name)) assert.equal(name in sdk, false, `sdk-child now passes ${name} (${platform})`)
      if (OLD_CLI.some((re) => re.test(name)) && !CLI_NOW_PASSES.has(name)) assert.equal(name in cli, false, `harness-cli now passes ${name} (${platform})`)
    }
    for (const name of SDK_NOW_PASSES) assert.equal(sdk[name], corpus[name], name)
    for (const name of CLI_NOW_PASSES) assert.equal(cli[name], corpus[name], name)
  }
})

test('child-env: an unknown role throws', () => {
  assert.throws(() => childEnv('no-such-role' as ChildRole, FULL), /unknown role/)
})

// K1 N0: provider / login switches are not secret-shaped, so the broad 'sdk-child' role forwarded them and the Claude
// child ignored the configured key (CLAUDE_CODE_USE_BEDROCK=1 -> cloud credential chain).
test('child-env: provider and login switches do not reach the Agent SDK child', () => {
  const LOGIN: Record<string, string> = { CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', CLAUDE_CODE_SKIP_VERTEX_AUTH: '1', ANTHROPIC_BEDROCK_BASE_URL: 'http://127.0.0.1:9/b', ANTHROPIC_VERTEX_BASE_URL: 'http://127.0.0.1:9/v', ANTHROPIC_VERTEX_PROJECT_ID: 'synthetic', ANTHROPIC_FOUNDRY_BASE_URL: 'http://127.0.0.1:9/f', ANTHROPIC_FOUNDRY_RESOURCE: 'synthetic', ANTHROPIC_UNIX_SOCKET: '/synthetic/sock', ANTHROPIC_CUSTOM_HEADERS: 'X-Synthetic: 1', CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', CLAUDE_CODE_HOST_AUTH_ENV_VAR: 'NAME' }
  const KEPT: Record<string, string> = { ANTHROPIC_MODEL: 'm1', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'm2', CLAUDE_CODE_SUBAGENT_MODEL: 'm3', AWS_REGION: 'synthetic-region' }
  for (const platform of PLATFORMS) {
    const sdk = childEnv('sdk-child', { ...FULL, ...LOGIN, ...KEPT }, { platform })
    for (const k of Object.keys(LOGIN)) {
      assert.equal(k in sdk, false, `${k} reached the SDK child (${platform})`)
      assert.equal(isLoginSwitch(k, platform), true, k)
    }
    for (const [k, v] of Object.entries(KEPT)) assert.equal(sdk[k], v, k)
    assert.equal(sdk.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  }
  assert.ok(LOGIN_SWITCHES.prefixes.includes('CLAUDE_CODE_USE_'))
  // the removed MCMATE_CHILD_HOST_ENV=inherit does not bring them back
  const inherit = childEnv('sdk-child', { ...FULL, ...LOGIN, MCMATE_CHILD_HOST_ENV: 'inherit' }, { platform: 'linux' })
  for (const k of Object.keys(LOGIN)) assert.equal(k in inherit, false, k)
  // the caller's deliberate value still arrives
  assert.equal(childEnv('sdk-child', FULL, { platform: 'linux', extra: { CLAUDE_CODE_USE_BEDROCK: '1' } }).CLAUDE_CODE_USE_BEDROCK, '1')
})
