// Release fix 26, B1: which login a Claude child uses.
//  Layer 1: buildChildEnv() / filterCliEnv() do not forward the markers of whatever started the supervisor (desktop
//           app, editor extension, remote session); the SDK child always gets CLAUDE_CODE_ENTRYPOINT=sdk-ts.
//  Layer 2: key / base-URL / translation-gateway logins run with an isolated CLAUDE_CONFIG_DIR; the subscription
//           login never does.
// Unit level: synthetic names and values, temp folders, no process is started. The header-level proof with the real
// CLI is g26-identity-sdk.test.ts.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { INSTALL_ROOT } from '../config.js'
import { buildChildEnv, EMAIL_YER_TUTUCU, SDK_CLIENT_APP } from '../env.js'
import { UA } from '../download/checks.js'
import { authEnv, claudeChildExtraEnv, claudeConfigDirFor, playerClaudeConfigDir, ClaudeAgentProvider, CLAUDE_CONFIG_SUBDIR } from '../provider/claude-agent.js'
import { filterCliEnv } from '../provider/cli-subprocess.js'
import { startPlayerGateway } from '../provider/player-gateway.js'
import { ProviderError } from '../provider/types.js'
import { FakeOpenAiServer } from './fixtures/fake-openai-server.js'
import { fakeLoginProfile, fakeLoginSkipReason, removeTempDir, sdkCliSkipReason } from './fixtures/sdk-cli.js'

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-identity-'))
after(() => fs.rmSync(TMP, { recursive: true, force: true }))

const FAKE_KEY = 'synthetic-key-not-real-0000'
/** What a supervisor inherits when it is started from a desktop app / editor extension / remote session. */
const HOST = {
  CLAUDE_CODE_ENTRYPOINT: 'claude-desktop',
  CLAUDE_CODE_REMOTE: 'true',
  CLAUDE_CODE_REMOTE_SESSION_ID: 'r-1',
  CLAUDECODE: '1',
  CLAUDE_CODE_SESSION_ID: 's-1',
  CLAUDE_CODE_CHILD_INDEX: '2',
  CLAUDE_CODE_MESSAGING_SOCKET: '/synthetic/sock',
  CLAUDE_CODE_EXECPATH: '/synthetic/claude',
  CLAUDE_CODE_STARTER_KIND: 'x',
  CLAUDE_PID: '123',
  CLAUDE_EFFORT: 'high',
}
/** Settings that look similar but are not markers. */
const KEPT = { CLAUDE_CODE_GIT_BASH_PATH: 'S:\\git\\bash.exe', PATH: '/synthetic/bin' }

// ---------------------------------------------------------------------------------------------
// Layer 1
// ---------------------------------------------------------------------------------------------

test('B1 layer 1: buildChildEnv drops host markers and always writes CLAUDE_CODE_ENTRYPOINT=sdk-ts', () => {
  const out = buildChildEnv({ ...HOST, ...KEPT }, {}, { secretNames: [] })
  assert.equal(out.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  for (const k of Object.keys(HOST)) if (k !== 'CLAUDE_CODE_ENTRYPOINT') assert.equal(k in out, false, `${k} reached the SDK child`)
  assert.equal(out.CLAUDE_CODE_GIT_BASH_PATH, KEPT.CLAUDE_CODE_GIT_BASH_PATH, 'Git Bash path is a setting, not a marker')
  assert.equal(out.PATH, KEPT.PATH)
  // The supervisor's own child settings are still written.
  assert.equal(out.CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000')
  assert.equal(out.CLAUDE_CODE_PROMPT_CACHE_TTL, '5m')
})

test('B1 layer 1: every measured trigger value is replaced, and a clean start gets the same value', () => {
  for (const v of ['claude-desktop', 'local-agent', 'claude-vscode', 'cli', 'sdk-cli', 'anything-new']) {
    assert.equal(buildChildEnv({ CLAUDE_CODE_ENTRYPOINT: v }, {}, { secretNames: [] }).CLAUDE_CODE_ENTRYPOINT, 'sdk-ts', v)
  }
  assert.equal(buildChildEnv({}, {}, { secretNames: [] }).CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  // Lower-case spelling (Windows environments are case-insensitive) must not survive beside the written value.
  const mixed = buildChildEnv({ claude_code_remote: 'true', Claude_Code_Entrypoint: 'claude-desktop' }, {}, { secretNames: [] })
  if (process.platform === 'win32') {
    assert.equal(Object.keys(mixed).some((k) => k.toUpperCase() === 'CLAUDE_CODE_REMOTE'), false)
    assert.deepEqual(Object.entries(mixed).filter(([k]) => k.toUpperCase() === 'CLAUDE_CODE_ENTRYPOINT').map(([, v]) => v), ['sdk-ts'])
  }
})

test('B1 layer 1: `extra` is applied last (a caller can still set a value on purpose)', () => {
  const out = buildChildEnv({ ...HOST }, { CLAUDE_CODE_ENTRYPOINT: 'explicit', ANTHROPIC_API_KEY: FAKE_KEY }, { secretNames: [] })
  assert.equal(out.CLAUDE_CODE_ENTRYPOINT, 'explicit')
  assert.equal(out.ANTHROPIC_API_KEY, FAKE_KEY)
})

test('B1 layer 1: the removed MCMATE_CHILD_HOST_ENV=inherit changes nothing (markers stripped, keys dropped)', () => {
  const out = buildChildEnv({ ...HOST, ...KEPT, ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CHILD_HOST_ENV: 'inherit' }, {}, { secretNames: [] })
  assert.equal(out.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  for (const k of Object.keys(HOST)) if (k !== 'CLAUDE_CODE_ENTRYPOINT') assert.equal(k in out, false, k)
  assert.equal(out.ANTHROPIC_API_KEY, undefined)
})

test('B1 layer 1: the key-filter rollback (MCMATE_CHILD_ENV_LEGACY=1) does not bring the host markers back', () => {
  const out = buildChildEnv({ ...HOST, ...KEPT, ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CHILD_ENV_LEGACY: '1' })
  assert.equal(out.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  assert.equal('CLAUDE_CODE_REMOTE' in out, false)
  assert.equal('CLAUDECODE' in out, false)
  assert.equal(out.ANTHROPIC_API_KEY, undefined)
  // The removed host switch next to the legacy filter: still no host markers.
  const both = buildChildEnv({ ...HOST, MCMATE_CHILD_ENV_LEGACY: '1', MCMATE_CHILD_HOST_ENV: 'inherit' })
  assert.equal(both.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  assert.equal('CLAUDE_CODE_REMOTE' in both, false)
})

test('B1 layer 1: filterCliEnv (harness / CLI child) drops host markers too; no flag keeps them', () => {
  const out = filterCliEnv({ ...HOST, ...KEPT, CODEX_HOME: '/synthetic/codex' }, { secretNames: [] })
  for (const k of Object.keys(HOST)) assert.equal(k in out, false, `${k} reached the harness CLI`)
  assert.equal(out.PATH, KEPT.PATH)
  assert.equal(out.CODEX_HOME, '/synthetic/codex', 'the CLI keeps its own settings')
  assert.equal('CLAUDECODE' in filterCliEnv({ ...HOST, MCMATE_CHILD_HOST_ENV: 'inherit' }, { secretNames: [] }), false, 'the removed switch changes nothing')
  // Pre-fix deny list (rollback) still without host markers, also with the removed host switch.
  assert.equal('CLAUDECODE' in filterCliEnv({ ...HOST, MCMATE_CHILD_ENV_LEGACY: '1' }), false)
  assert.equal('CLAUDECODE' in filterCliEnv({ ...HOST, MCMATE_CHILD_ENV_LEGACY: '1', MCMATE_CHILD_HOST_ENV: 'inherit' }), false)
})

// ---------------------------------------------------------------------------------------------
// Same class (K1 N0): inherited provider / login switches
// ---------------------------------------------------------------------------------------------

/** What a shell set up for a cloud provider login leaves behind. Synthetic values. */
const CLOUD = {
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_USE_VERTEX: '1',
  CLAUDE_CODE_USE_FOUNDRY: '1',
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
  CLAUDE_CODE_SKIP_VERTEX_AUTH: '1',
  CLAUDE_CODE_SKIP_FOUNDRY_AUTH: '1',
  ANTHROPIC_BEDROCK_BASE_URL: 'http://127.0.0.1:9/b',
  ANTHROPIC_VERTEX_BASE_URL: 'http://127.0.0.1:9/v',
  ANTHROPIC_VERTEX_PROJECT_ID: 'synthetic-project',
  ANTHROPIC_FOUNDRY_BASE_URL: 'http://127.0.0.1:9/f',
  ANTHROPIC_FOUNDRY_RESOURCE: 'synthetic-resource',
  ANTHROPIC_UNIX_SOCKET: '/synthetic/api.sock',
  ANTHROPIC_CUSTOM_HEADERS: 'X-Synthetic: 1',
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1',
}

test('N0: buildChildEnv drops inherited provider / login switches (the child cannot leave the configured login)', () => {
  const out = buildChildEnv({ ...CLOUD, ...KEPT, ANTHROPIC_MODEL: 'm1', AWS_REGION: 'synthetic-region' }, { ANTHROPIC_API_KEY: FAKE_KEY }, { secretNames: [] })
  for (const k of Object.keys(CLOUD)) assert.equal(k in out, false, `${k} reached the SDK child`)
  assert.equal(out.ANTHROPIC_API_KEY, FAKE_KEY, 'the configured login arrives through extra')
  assert.equal(out.ANTHROPIC_MODEL, 'm1', 'model choice is a setting, not a login')
  assert.equal(out.AWS_REGION, 'synthetic-region', 'cloud SDK settings do nothing without a switch and stay')
  assert.equal(out.PATH, KEPT.PATH)
  // The key-filter rollback does not bring them back either.
  const legacy = buildChildEnv({ ...CLOUD, MCMATE_CHILD_ENV_LEGACY: '1' })
  for (const k of Object.keys(CLOUD)) assert.equal(k in legacy, false, `${k} reached the SDK child (legacy key filter)`)
})

test('N0: the removed MCMATE_CHILD_HOST_ENV=inherit forwards nothing; a deliberate extra value always wins', () => {
  const out = buildChildEnv({ ...CLOUD, MCMATE_CHILD_HOST_ENV: 'inherit' }, {}, { secretNames: [] })
  for (const k of Object.keys(CLOUD)) assert.equal(k in out, false, k)
  const both = buildChildEnv({ ...CLOUD, MCMATE_CHILD_ENV_LEGACY: '1', MCMATE_CHILD_HOST_ENV: 'inherit' })
  assert.equal('CLAUDE_CODE_USE_BEDROCK' in both, false)
  assert.equal(buildChildEnv({}, { CLAUDE_CODE_USE_VERTEX: '1' }, { secretNames: [] }).CLAUDE_CODE_USE_VERTEX, '1')
})

// ---------------------------------------------------------------------------------------------
// The real-CLI proof (g26-identity-sdk.test.ts) must not pass empty or skip in silence (K1 N1, K6)
// ---------------------------------------------------------------------------------------------

test('real-CLI fixture: a missing CLI binary is a skip by default and an ERROR in a release run', () => {
  const none = { platform: 'g26-no-such-platform', arch: 'none' }
  assert.match(String(sdkCliSkipReason({}, none)), /Agent SDK CLI binary is not available \(.*not installed\)/)
  assert.throws(() => sdkCliSkipReason({ MCMATE_TEST_REQUIRE_BUILD: '1' }, none), /MCMATE_TEST_REQUIRE_BUILD=1 does not allow skipping/)
  assert.match(String(sdkCliSkipReason({ MCMATE_TEST_REQUIRE_BUILD: 'true' }, none)), /not available/, "only the exact value '1'")
  // The deliberate switch still skips, also in a release run.
  assert.equal(sdkCliSkipReason({ MCMATE_SKIP_SDK_IT: '1', MCMATE_TEST_REQUIRE_BUILD: '1' }, none), 'MCMATE_SKIP_SDK_IT=1')
})

test('real-CLI fixture: the fake login profile is self-made, lives in the temp folder and is never the user profile', () => {
  const p = fakeLoginProfile()
  try {
    assert.equal(path.resolve(path.dirname(p.dir)), path.resolve(os.tmpdir()))
    assert.notEqual(path.resolve(p.dir), path.resolve(os.homedir()))
    assert.deepEqual([p.env.HOME, p.env.USERPROFILE], [p.dir, p.dir])
    for (const v of Object.values(p.env)) assert.ok(path.resolve(v).startsWith(path.resolve(p.dir)), 'every profile path stays inside the temp profile')
    const login = JSON.parse(fs.readFileSync(path.join(p.dir, '.claude', '.credentials.json'), 'utf8')).claudeAiOauth
    assert.equal(login.accessToken, p.token)
    assert.match(p.token, /fakeG26A{80}$/, 'a made-up value, valid for no service')
    assert.ok(login.expiresAt > Date.now())
  } finally {
    removeTempDir(p.dir)
  }
  assert.equal(fakeLoginSkipReason('win32'), false)
  assert.equal(fakeLoginSkipReason('linux'), false)
  assert.match(String(fakeLoginSkipReason('darwin')), /Keychain/)
})

// ---------------------------------------------------------------------------------------------
// Product identity sent to other services
// ---------------------------------------------------------------------------------------------

test('outgoing identity: client app, download User-Agent and the placeholder address carry the public product name', () => {
  const internal = new RegExp(['mc', 'ai'].join('[-_ ]?'), 'i')
  assert.match(SDK_CLIENT_APP, /^mcmate-supervisor\/\d+\.\d+\.\d+/)
  assert.equal(buildChildEnv({}, {}, { secretNames: [] }).CLAUDE_AGENT_SDK_CLIENT_APP, SDK_CLIENT_APP)
  assert.match(UA, /^mcmate-downloader\/\d+\.\d+$/)
  assert.match(EMAIL_YER_TUTUCU, /^[a-z]+@mcmate\.invalid$/)
  for (const v of [SDK_CLIENT_APP, UA, EMAIL_YER_TUTUCU]) assert.equal(internal.test(v), false, 'the internal code name must not leave the machine')
})

// ---------------------------------------------------------------------------------------------
// Layer 2
// ---------------------------------------------------------------------------------------------

test('B1 layer 2: claudeConfigDirFor is undefined for the subscription login and a folder for every other mode', () => {
  const root = path.join(TMP, 'root-a')
  const env = {}
  // Subscription: no auth, explicit claude-login, and a config without anything.
  assert.equal(claudeConfigDirFor(undefined, { root, env }), undefined)
  assert.equal(claudeConfigDirFor({}, { root, env }), undefined)
  assert.equal(claudeConfigDirFor({ auth: 'claude-login' }, { root, env }), undefined)
  assert.equal(fs.existsSync(path.join(root, '.runtime')), false, 'subscription mode creates nothing')
  const expected = path.join(root, '.runtime', 'claude-config')
  assert.equal(path.join(root, CLAUDE_CONFIG_SUBDIR), expected)
  assert.equal(claudeConfigDirFor({ auth: 'api-key' }, { root, env, create: false }), expected)
  assert.equal(fs.existsSync(expected), false, 'create:false only computes the path')
  assert.equal(claudeConfigDirFor({ auth: 'api-key' }, { root, env }), expected)
  assert.equal(fs.statSync(expected).isDirectory(), true, 'created on demand (recursive)')
  assert.equal(claudeConfigDirFor({ baseUrl: 'http://127.0.0.1:9/api' }, { root, env }), expected)
  assert.equal(claudeConfigDirFor({ auth: 'claude-login', baseUrl: 'http://127.0.0.1:9/api' }, { root, env }), expected, 'a base URL is never given the subscription login')
  assert.equal(claudeConfigDirFor(undefined, { gateway: true, root, env }), expected)
  // Unknown auth value: not the subscription (fail closed).
  assert.equal(claudeConfigDirFor({ auth: 'something-new' as never }, { root, env }), expected)
})

test('B1 layer 2: default folder is under the install root; MCMATE_CLAUDE_CONFIG_DIR=home turns isolation off; an absolute path replaces the folder', () => {
  assert.equal(claudeConfigDirFor({ auth: 'api-key' }, { env: {}, create: false }), path.join(INSTALL_ROOT, '.runtime', 'claude-config'))
  for (const cfg of [{ auth: 'api-key' as const }, { baseUrl: 'http://127.0.0.1:9' }]) assert.equal(claudeConfigDirFor(cfg, { env: { MCMATE_CLAUDE_CONFIG_DIR: 'home' } }), undefined)
  assert.equal(claudeConfigDirFor(undefined, { gateway: true, env: { MCMATE_CLAUDE_CONFIG_DIR: 'home' } }), undefined)
  const custom = path.join(TMP, 'custom', 'cfg')
  assert.equal(claudeConfigDirFor({ auth: 'api-key' }, { env: { MCMATE_CLAUDE_CONFIG_DIR: custom } }), custom)
  assert.equal(fs.statSync(custom).isDirectory(), true)
  // The override never isolates the subscription login.
  assert.equal(claudeConfigDirFor({ auth: 'claude-login' }, { env: { MCMATE_CLAUDE_CONFIG_DIR: custom } }), undefined)
  // A relative value is not a folder choice: the default applies.
  assert.equal(claudeConfigDirFor({ auth: 'api-key' }, { env: { MCMATE_CLAUDE_CONFIG_DIR: 'relative/dir' }, root: path.join(TMP, 'root-b'), create: false }), path.join(TMP, 'root-b', '.runtime', 'claude-config'))
})

test('B1 layer 2: a folder that cannot be created stops the start (no child with a half-set login)', () => {
  const file = path.join(TMP, 'a-file')
  fs.writeFileSync(file, 'x')
  assert.throws(
    () => claudeConfigDirFor({ auth: 'api-key' }, { env: {}, root: file }),
    (e: unknown) => e instanceof ProviderError && /isolated Claude config folder/.test(e.message),
  )
})

test('B1 layer 2: authEnv writes CLAUDE_CONFIG_DIR for api-key and baseUrl, never for the subscription login', () => {
  const dir = path.join(TMP, 'auth-env')
  const env = { ANTHROPIC_API_KEY: FAKE_KEY, GW_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: dir }
  assert.deepEqual(authEnv({}, env), {})
  assert.deepEqual(authEnv({ auth: 'claude-login' }, env), {})
  assert.equal(fs.existsSync(dir), false, 'subscription mode leaves the file system alone')
  assert.deepEqual(authEnv({ auth: 'api-key' }, env), { ANTHROPIC_API_KEY: FAKE_KEY, CLAUDE_CONFIG_DIR: dir })
  assert.deepEqual(authEnv({ baseUrl: 'http://127.0.0.1:9/api', apiKeyEnv: 'GW_KEY' }, env), { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/api', ANTHROPIC_AUTH_TOKEN: FAKE_KEY, CLAUDE_CONFIG_DIR: dir })
  assert.deepEqual(authEnv({ baseUrl: 'http://127.0.0.1:9/api' }, env), { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/api', CLAUDE_CONFIG_DIR: dir })
  // Rollback flag: exactly the pre-fix result.
  assert.deepEqual(authEnv({ auth: 'api-key' }, { ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: 'home' }), { ANTHROPIC_API_KEY: FAKE_KEY })
  // An empty key is still an auth error, and no folder is made for a login that will not start.
  const dir2 = path.join(TMP, 'auth-env-2')
  assert.throws(() => authEnv({ auth: 'api-key', apiKeyEnv: 'MISSING' }, { MCMATE_CLAUDE_CONFIG_DIR: dir2 }), (e: unknown) => e instanceof ProviderError && e.kind === 'auth')
  assert.equal(fs.existsSync(dir2), false)
})

test('B1 layer 2: the child env carries the isolated folder; an inherited CLAUDE_CONFIG_DIR never reaches a subscription child', () => {
  const dir = path.join(TMP, 'child-env')
  const base = { PATH: '/synthetic/bin', CLAUDE_CONFIG_DIR: '/synthetic/inherited', ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: dir }
  const sub = buildChildEnv(base, claudeChildExtraEnv({ auth: 'claude-login' }, {}, base), { secretNames: [] })
  assert.equal('CLAUDE_CONFIG_DIR' in sub, false, 'subscription child reads the profile folder')
  assert.equal(sub.ANTHROPIC_API_KEY, undefined)
  const key = buildChildEnv(base, claudeChildExtraEnv({ auth: 'api-key' }, {}, base), { secretNames: [] })
  assert.equal(key.CLAUDE_CONFIG_DIR, dir)
  assert.equal(key.ANTHROPIC_API_KEY, FAKE_KEY)
  // Gateway extra (player-gateway output) keeps its folder through claudeChildExtraEnv.
  const gw = claudeChildExtraEnv(undefined, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN: 'gw', CLAUDE_CONFIG_DIR: dir }, {})
  assert.equal(gw.CLAUDE_CONFIG_DIR, dir)
})

test('B1 layer 2: ClaudeAgentProvider (advisor path) follows the same rule (fake query, no SDK process)', async () => {
  const dir = path.join(TMP, 'advisor')
  const seen: Record<string, string>[] = []
  const queryImpl: any = (p: any) => {
    seen.push(p.options.env)
    return (async function* () {
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', total_cost_usd: 0.001, usage: {} }
    })()
  }
  const req = { system: 'S', prompt: 'P', model: 'm', signal: new AbortController().signal }
  const env = { ...HOST, PATH: '/synthetic/bin', K: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: dir }
  await new ClaudeAgentProvider({ auth: 'claude-login', env, queryImpl }).complete(req)
  await new ClaudeAgentProvider({ auth: 'api-key', apiKeyEnv: 'K', env, queryImpl }).complete(req)
  assert.equal('CLAUDE_CONFIG_DIR' in seen[0]!, false)
  assert.equal(seen[1]!.CLAUDE_CONFIG_DIR, dir)
  assert.equal(seen[1]!.ANTHROPIC_API_KEY, FAKE_KEY)
  for (const e of seen) {
    assert.equal(e.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
    assert.equal('CLAUDE_CODE_REMOTE' in e, false)
  }
})

test('B1 layer 2: startPlayerGateway returns the folder in gateway and api-key modes, nothing for a subscription player', async () => {
  const dir = path.join(TMP, 'player-gw')
  const fake = await new FakeOpenAiServer().start()
  try {
    const source = { roles: { player: { provider: 'local', model: 'fake-model' } }, providers: { local: { kind: 'custom' as const, adapter: 'openai-compatible' as const, baseUrl: fake.baseUrl } } }
    const gw = await startPlayerGateway(source, { MCMATE_CLAUDE_CONFIG_DIR: dir })
    try {
      assert.equal(gw.mode, 'gateway')
      assert.equal(gw.env.CLAUDE_CONFIG_DIR, dir)
      assert.equal(fs.statSync(dir).isDirectory(), true)
      assert.ok(gw.env.ANTHROPIC_AUTH_TOKEN && gw.env.ANTHROPIC_BASE_URL)
    } finally {
      await gw.close()
    }
    const old = await startPlayerGateway(source, { MCMATE_CLAUDE_CONFIG_DIR: 'home' })
    try {
      assert.equal('CLAUDE_CONFIG_DIR' in old.env, false, 'rollback flag')
    } finally {
      await old.close()
    }
  } finally {
    await fake.stop()
  }
  const key = await startPlayerGateway(
    { roles: { player: { provider: 'a', model: 'claude-x' } }, providers: { a: { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'MY_ANT_KEY' } } },
    { MY_ANT_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: dir },
  )
  assert.deepEqual(key.env, { ANTHROPIC_API_KEY: FAKE_KEY, CLAUDE_CONFIG_DIR: dir })
  const login = await startPlayerGateway(
    { roles: { player: { provider: 'l', model: 'c' } }, providers: { l: { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true } } } },
    { MCMATE_CLAUDE_CONFIG_DIR: dir },
  )
  assert.deepEqual(login.env, {}, 'subscription player: unchanged, no CLAUDE_CONFIG_DIR')
})

test('B1 layer 2: playerClaudeConfigDir names the folder the player child really uses (for the session transcript lookup)', () => {
  const dir = path.join(TMP, 'player-dir')
  const apiKey = { roles: { player: { provider: 'a' } }, providers: { a: { adapter: 'claude-agent' as const, auth: 'api-key' as const } } }
  const login = { roles: { player: { provider: 'l' } }, providers: { l: { adapter: 'claude-agent' as const, auth: 'claude-login' as const } } }
  const gateway = { roles: { player: { provider: 'o' } }, providers: { o: { adapter: 'openai-compatible' as const } } }
  const env = { MCMATE_CLAUDE_CONFIG_DIR: dir }
  assert.equal(playerClaudeConfigDir(login, {}, env), undefined)
  assert.equal(playerClaudeConfigDir({}, {}, env), undefined, 'no roles: legacy subscription setup')
  assert.equal(playerClaudeConfigDir(apiKey, {}, env), dir)
  assert.equal(fs.existsSync(dir), false, 'a lookup creates nothing')
  // The supervisor's player extra env (gateway output) wins: the child gets exactly that value.
  assert.equal(playerClaudeConfigDir(gateway, { CLAUDE_CONFIG_DIR: '/synthetic/from-gateway' }, env), '/synthetic/from-gateway')
  assert.equal(playerClaudeConfigDir(gateway, {}, env), undefined, 'gateway player with the rollback flag: extra has no folder')
  assert.equal(playerClaudeConfigDir(apiKey, {}, { MCMATE_CLAUDE_CONFIG_DIR: 'home' }), undefined)
})
