// Release fix 26, class 3 (environment forwarding to child processes): contract test for the three child-env twins
// (tools/child-env.mjs master, supervisor child-env.ts, voice child-env.js).
//
// 1. the twins hold the same tables and return the same output for the same input matrix;
// 2. a secret reaches only the role that needs it (synthetic names and values only);
// 3. source contracts: every name the MCP server reads passes the 'mcp' role, and every secret-shaped project
//    setting name in the sources is classified (secret or NOT_SECRET), so a new flag cannot be dropped silently.
//
// The supervisor twin is compiled code: without a build that arm is skipped out loud; with
// MCMATE_TEST_REQUIRE_BUILD=1 a missing build fails the test.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import * as master from '../child-env.mjs'
import { ROOT, VOICE_SRC, MCP_DIST, SUP_DIST, importSup, importVoice } from './layout.mjs'

const voice = await importVoice('child-env.js')
/** Throws when MCMATE_TEST_REQUIRE_BUILD=1 and the supervisor is not built (layout.mjs supBuilt). */
const sup = await importSup('child-env.js')
const IMPLS = [['tools', master], ['voice', voice], ...(sup ? [['supervisor', sup]] : [])]
const SUP_SKIP = sup ? false : 'supervisor is not built (run the supervisor build; MCMATE_TEST_REQUIRE_BUILD=1 makes this a failure)'

// ---- synthetic input ---------------------------------------------------------------------------------------------

const SYSTEM = { PATH: '/synthetic/bin', SYSTEMROOT: 'S:\\Windows', TEMP: '/synthetic/tmp', TMP: '/synthetic/tmp', HOME: '/synthetic/home', USERPROFILE: 'S:\\Profiles\\synthetic', APPDATA: 'S:\\AppData', LOCALAPPDATA: 'S:\\Local', LANG: 'en_US.UTF-8', LC_ALL: 'C', TZ: 'UTC', COMSPEC: 'S:\\cmd.exe', PATHEXT: '.EXE', WINDIR: 'S:\\Windows', PROGRAMFILES: 'S:\\PF', 'PROGRAMFILES(X86)': 'S:\\PF86', HTTPS_PROXY: 'http://127.0.0.1:9', NO_PROXY: 'localhost', NODE_OPTIONS: '--no-warnings', NODE_EXTRA_CA_CERTS: '/synthetic/ca.pem' }
/** Secrets nobody asked for. Values are synthetic and built at run time (syn-1, syn-2, ...), so no line here looks like a credential. */
const SECRETS = Object.fromEntries(['PROVIDER_CREDENTIAL', 'DISCORD_TOKEN', 'ELEVENLABS_API_KEY', 'GEMINI_API_KEY', 'OPENAI_API_KEY', 'MCMATE_TELEGRAM_TOKEN', 'BOT_KEY', 'X_SECRET', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'MY_SECRET', 'DB_PASSWORD', 'SVC_PASSWD', 'GH_PAT', 'HF_TOKEN', 'MCMATE_PRIVATE_TOKEN', 'MCAI_OZEL_KEY', 'MCMATE_LOGIN_PASSWORD', 'ZZ_UNRELATED_TOKEN', 'MCMATE_HARNESS_MCP_TOKEN', 'GOOGLE_TTS_API_KEY', 'APIKEY', 'MCAI_IPTAL_ANAHTARI', 'MCAI_OLAY_ANAHTARI', 'MCMATE_CANCEL_KEY', 'MCMATE_EVENT_KEY'].map((name, i) => [name, `syn-${i + 1}`]))
/** The only secrets a role receives without opts.allow (Görev 31: the renamed key names and their older names, for one release). */
const ROLE_SECRETS = { supervisor: ['MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI'], 'event-hub': ['MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI'], 'voice-bridge': ['DISCORD_TOKEN', 'MCMATE_TELEGRAM_TOKEN', 'MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI'], mcp: ['MCMATE_EVENT_KEY', 'MCMATE_CANCEL_KEY', 'MCAI_OLAY_ANAHTARI', 'MCAI_IPTAL_ANAHTARI'] }
/** Secret-shaped names that are switches or file paths: they must arrive. */
const NOT_SECRET_SAMPLES = { MCMATE_EVENT_HUB_KEY_FILE: '/synthetic/hub.key', MCMATE_SECRETS_FILE: '/synthetic/.env', SERVER_LOGIN_PASSWORD_FILE: '/synthetic/pw' }
const FLAGS = { MCMATE_ROOT: '/synthetic/root', MCMATE_CONFIG: '/synthetic/config.json', MCMATE_WAIT_LEGACY: '1', MCAI_PATHFINDER_GOTO_LEGACY: '1', MCMATE_GATEWAY_MAX_TOKENS: '512', MCMATE_VOICE_ENV_FILE: '/synthetic/voice.env', MCMATE_TTS_DEVICE: 'cpu' }
const HOST = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop', CLAUDE_CODE_REMOTE: 'true', CLAUDE_CODE_REMOTE_SESSION_ID: 'r1', CLAUDECODE: '1', CLAUDE_CODE_SESSION_ID: 's1', CLAUDE_CODE_CHILD_INDEX: '2', CLAUDE_CODE_MESSAGING_SOCKET: '/synthetic/sock', CLAUDE_CODE_EXECPATH: '/synthetic/claude', CLAUDE_CODE_STARTER_KIND: 'x', CLAUDE_PID: '1', CLAUDE_EFFORT: 'high' }
const HOST_KEPT = { CLAUDE_CODE_GIT_BASH_PATH: 'S:\\git\\bash.exe', CLAUDE_CODE_AUTO_COMPACT_WINDOW: '100000', CLAUDE_CODE_PROMPT_CACHE_TTL: '5m' }
const MISC = { MINECRAFT_HOST: '127.0.0.1', MCP_TOOL_PROFILE: 'core', AGENT_DB: '/synthetic/db', FRIENDS: 'a,b', PYTHONUNBUFFERED: '1', HF_HOME: '/synthetic/hf', HF_HUB_OFFLINE: '1', OMP_NUM_THREADS: '2', CODEX_HOME: '/synthetic/codex', JAVA_HOME: '/synthetic/java', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', CLAUDE_CONFIG_DIR: '/synthetic/claude', OPENAI_BASE_URL: 'http://127.0.0.1:9', MAX_THINKING_TOKENS: '1000', TOKENIZERS_PARALLELISM: 'false' }
/**
 * Provider / login switches (LOGIN_SWITCHES): with one of them a Claude child ignores the key it was given and uses
 * the machine's cloud credentials or the host's login. Values are synthetic.
 */
const LOGIN = {
  CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_USE_VERTEX: '1', CLAUDE_CODE_USE_FOUNDRY: '1', CLAUDE_CODE_USE_ANTHROPIC_AWS: '1', CLAUDE_CODE_USE_GATEWAY: '1',
  CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', CLAUDE_CODE_SKIP_VERTEX_AUTH: '1', CLAUDE_CODE_SKIP_FOUNDRY_AUTH: '1',
  ANTHROPIC_BEDROCK_BASE_URL: 'http://127.0.0.1:9/b', ANTHROPIC_BEDROCK_MANTLE_BASE_URL: 'http://127.0.0.1:9/m', ANTHROPIC_VERTEX_BASE_URL: 'http://127.0.0.1:9/v',
  ANTHROPIC_VERTEX_PROJECT_ID: 'synthetic-project', ANTHROPIC_FOUNDRY_BASE_URL: 'http://127.0.0.1:9/f', ANTHROPIC_FOUNDRY_RESOURCE: 'synthetic-resource',
  ANTHROPIC_AWS_BASE_URL: 'http://127.0.0.1:9/a', ANTHROPIC_AWS_WORKSPACE_ID: 'w1', ANTHROPIC_GOOGLE_CLOUD_PROJECT: 'p1',
  ANTHROPIC_UNIX_SOCKET: '/synthetic/api.sock', ANTHROPIC_CUSTOM_HEADERS: 'X-Synthetic: 1', ANTHROPIC_PROFILE: 'other', ANTHROPIC_CONFIG_DIR: '/synthetic/anthropic',
  ANTHROPIC_ORGANIZATION_ID: 'o1', ANTHROPIC_WORKSPACE_ID: 'w2', ANTHROPIC_FEDERATION_RULE_ID: 'r1',
  CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST: '1', CLAUDE_CODE_HOST_AUTH_ENV_VAR: 'SOME_NAME', CLAUDE_CODE_HOST_OWNED_CONFIG_DIR: '/synthetic/host',
  CLAUDE_CODE_CUSTOM_OAUTH_URL: 'http://127.0.0.1:9/o', CLAUDE_SECURESTORAGE_CONFIG_DIR: '/synthetic/store',
}
/** Model choice and plain settings of the Claude child: not a login, they stay. */
const LOGIN_KEPT = { ANTHROPIC_MODEL: 'm1', ANTHROPIC_DEFAULT_HAIKU_MODEL: 'm2', ANTHROPIC_DEFAULT_SONNET_MODEL: 'm3', ANTHROPIC_SMALL_FAST_MODEL: 'm4', CLAUDE_CODE_SUBAGENT_MODEL: 'm5', CLAUDE_CODE_MAX_OUTPUT_TOKENS: '4096', AWS_REGION: 'synthetic-region', AWS_PROFILE: 'synthetic', CLOUD_ML_REGION: 'synthetic-region' }
const FULL = { ...SYSTEM, ...SECRETS, ...NOT_SECRET_SAMPLES, ...FLAGS, ...HOST, ...HOST_KEPT, ...MISC, ...LOGIN, ...LOGIN_KEPT }

const each = (name, fn, { skip } = {}) => {
  for (const [label, impl] of IMPLS) test(`${name} [${label}]`, { skip }, () => fn(impl))
}

// ---- 1. twins agree ----------------------------------------------------------------------------------------------

test('twins: tables are identical (tools vs voice)', () => {
  assert.deepEqual(voice.tableSnapshot(), master.tableSnapshot())
})

test('twins: tables are identical (tools vs supervisor)', { skip: SUP_SKIP }, () => {
  assert.deepEqual(sup.tableSnapshot(), master.tableSnapshot())
})

test('twins: the voice copy is the master text below its header', () => {
  const marker = '/** Every role `childEnv` accepts. */'
  const body = (file) => {
    const s = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
    assert.ok(s.includes(marker), `${file}: marker line missing`)
    return s.slice(s.indexOf(marker))
  }
  assert.equal(body(path.join(VOICE_SRC, 'child-env.js')), body(path.join(ROOT, 'tools', 'child-env.mjs')))
})

const MATRIX_BASES = {
  full: FULL,
  empty: {},
  mixedCase: { Path: 'p1', PATH: 'p2', discord_token: 'syn-a', Discord_Token: 'syn-b', mcmate_root: 'r', MCMATE_ROOT: 'R', claudecode: '1', SystemRoot: 'S:\\W', http_proxy: 'h', Mcmate_Say_Require_Key: '1', openai_api_key: 'syn-c', claude_code_use_bedrock: '1', Anthropic_Vertex_Project_Id: 'p', anthropic_unix_socket: '/s' },
  legacy: { ...FULL, MCMATE_CHILD_ENV_LEGACY: '1' },
  removedHostSwitch: { ...FULL, MCMATE_CHILD_HOST_ENV: 'inherit' },
  undefinedValues: { PATH: 'p', GONE: undefined, MCMATE_X: undefined, DISCORD_TOKEN: undefined },
}
const MATRIX_OPTS = {
  none: {},
  allow: { allow: ['ELEVENLABS_API_KEY', 'PROVIDER_CREDENTIAL', 'CODEX_HOME', 'discord_token'] },
  extra: { extra: { ANTHROPIC_API_KEY: '', MCMATE_EVENT_KEY: 'syn-extra', path: 'extra-path', SKIPPED: undefined } },
  secretNames: { secretNames: ['CODEX_HOME', 'MCMATE_ROOT', 'DISCORD_TOKEN'], allow: ['MCMATE_ROOT'] },
  legacyOff: { legacy: false },
  legacyOn: { legacy: true, extra: { A: '1' } },
}

test('twins: same output for the same input matrix', { skip: IMPLS.length < 2 }, () => {
  let compared = 0
  for (const role of master.ROLES) {
    for (const platform of ['win32', 'linux', 'darwin']) {
      for (const [bName, base] of Object.entries(MATRIX_BASES)) {
        for (const [oName, opts] of Object.entries(MATRIX_OPTS)) {
          const want = master.childEnv(role, base, { ...opts, platform })
          for (const [label, impl] of IMPLS.slice(1)) {
            const got = impl.childEnv(role, base, { ...opts, platform })
            assert.deepEqual(got, want, `${label} differs: role=${role} platform=${platform} base=${bName} opts=${oName}`)
            assert.deepEqual(Object.keys(got), Object.keys(want), `${label} key order differs: role=${role} platform=${platform} base=${bName} opts=${oName}`)
            compared += 1
          }
        }
      }
    }
  }
  assert.ok(compared >= master.ROLES.length * 3 * 6 * 6)
  for (const [, impl] of IMPLS.slice(1)) {
    for (const n of [...Object.keys(FULL), 'discord_token', 'mcmate_say_require_key', 'KEYBOARD', 'MONKEY', 'PATH']) {
      for (const platform of ['win32', 'linux']) {
        assert.equal(impl.isSecretName(n, platform), master.isSecretName(n, platform), `isSecretName(${n}, ${platform})`)
        assert.equal(impl.isHostMarker(n, platform), master.isHostMarker(n, platform), `isHostMarker(${n}, ${platform})`)
        assert.equal(impl.isLoginSwitch(n, platform), master.isLoginSwitch(n, platform), `isLoginSwitch(${n}, ${platform})`)
      }
    }
    assert.deepEqual(impl.stripHostMarkers(FULL, 'linux'), master.stripHostMarkers(FULL, 'linux'))
    assert.deepEqual(impl.pickNames(MATRIX_BASES.mixedCase, ['DISCORD_TOKEN', 'PATH', 'NOPE'], 'win32'), master.pickNames(MATRIX_BASES.mixedCase, ['DISCORD_TOKEN', 'PATH', 'NOPE'], 'win32'))
  }
})

test('twins: the supervisor arm ran or was skipped out loud', { skip: SUP_SKIP }, () => {
  assert.equal(typeof sup.childEnv, 'function')
})

// ---- 2. behaviour (run against every twin) -----------------------------------------------------------------------

each('exports: the documented API is present', (m) => {
  assert.ok(m.SECRET_NAME instanceof RegExp)
  assert.ok(m.NOT_SECRET instanceof Set)
  assert.ok(Array.isArray(m.HOST_MARKERS.names) && Array.isArray(m.HOST_MARKERS.prefixes))
  assert.ok(Array.isArray(m.LOGIN_SWITCHES.names) && Array.isArray(m.LOGIN_SWITCHES.prefixes))
  for (const f of ['childEnv', 'isSecretName', 'isHostMarker', 'isLoginSwitch', 'stripHostMarkers', 'pickNames', 'tableSnapshot']) assert.equal(typeof m[f], 'function', f)
  assert.deepEqual([...m.ROLES], ['supervisor', 'voice-bridge', 'event-hub', 'mcp', 'tts-python', 'worker', 'sdk-child', 'harness-cli', 'helper'])
  assert.throws(() => m.childEnv('no-such-role', FULL), /unknown role/)
  assert.throws(() => m.childEnv('toString', FULL), /unknown role/)
})

each('secrets: none reaches a role that does not need it (file-only, shell-only and merged input)', (m) => {
  for (const platform of ['win32', 'linux']) {
    for (const role of m.ROLES) {
      const mine = ROLE_SECRETS[role] ?? []
      // "file only" = just the secrets; "shell only" = system + secrets; "both" = everything merged
      for (const base of [SECRETS, { ...SYSTEM, ...SECRETS }, FULL]) {
        const out = m.childEnv(role, base, { platform })
        for (const name of Object.keys(SECRETS)) {
          if (mine.includes(name)) assert.equal(out[name], SECRETS[name], `${role} must receive its own ${name}`)
          else assert.equal(name in out, false, `${name} leaked to ${role} (${platform})`)
        }
      }
    }
  }
})

each('secrets: the same input passes untouched with MCMATE_CHILD_ENV_LEGACY=1 (the filter is what blocks them)', (m) => {
  for (const role of m.ROLES) {
    const base = { ...FULL, MCMATE_CHILD_ENV_LEGACY: '1' }
    const out = m.childEnv(role, base, { extra: { EXTRA_ONE: 'e' }, platform: 'linux' })
    assert.deepEqual(out, { ...base, EXTRA_ONE: 'e' }, `${role}: legacy = base + extra`)
    // opts.legacy overrides the variable both ways
    assert.equal('OPENAI_API_KEY' in m.childEnv(role, base, { legacy: false, platform: 'linux' }), false)
    assert.equal(m.childEnv(role, FULL, { legacy: true, platform: 'linux' }).OPENAI_API_KEY, SECRETS.OPENAI_API_KEY)
  }
  // lower-case spelling of the switch on win32
  assert.equal(m.childEnv('mcp', { ...FULL, mcmate_child_env_legacy: '1' }, { platform: 'win32' }).DISCORD_TOKEN, SECRETS.DISCORD_TOKEN)
  assert.equal('DISCORD_TOKEN' in m.childEnv('mcp', { ...FULL, mcmate_child_env_legacy: '1' }, { platform: 'linux' }), false)
})

each('secrets: lower-case and mixed-case spellings do not slip through', (m) => {
  const base = { ...SYSTEM, discord_token: 'syn-a', Openai_Api_Key: 'syn-b', provider_credential: 'syn-c', bot_key: 'syn-d', x_secret: 'syn-e', mcmate_telegram_token: 'syn-f' }
  for (const platform of ['win32', 'linux']) {
    for (const role of m.ROLES) {
      const out = m.childEnv(role, base, { platform })
      const leaked = Object.keys(out).filter((k) => /token|key|credential|secret/i.test(k))
      // on win32 the bridge's own channel tokens are the same variables whatever the case
      const own = platform === 'win32' && role === 'voice-bridge' ? ['discord_token', 'mcmate_telegram_token'] : []
      assert.deepEqual(leaked.sort(), own.sort(), `${role} ${platform}`)
    }
  }
})

each('win32: two spellings of one name fold into one entry, the last wins', (m) => {
  const out = m.childEnv('helper', { Path: 'first', PATH: 'second', MCMATE_ROOT: 'a', mcmate_root: 'b' }, { platform: 'win32' })
  assert.deepEqual(out, { PATH: 'second', mcmate_root: 'b' })
  // elsewhere they are different variables
  const posix = m.childEnv('helper', { Path: 'first', PATH: 'second' }, { platform: 'linux' })
  assert.deepEqual(posix, { Path: 'first', PATH: 'second' })
  // extra replaces any spelling on win32
  assert.deepEqual(m.childEnv('worker', { Path: 'p' }, { platform: 'win32', extra: { PATH: 'x' } }), { PATH: 'x' })
  // a secret hidden behind a second spelling is still dropped
  assert.deepEqual(m.childEnv('mcp', { DISCORD_TOKEN: 'syn', discord_token: 'syn' }, { platform: 'win32' }), {})
})

each('NOT_SECRET names and project flags arrive', (m) => {
  // Which roles read each secret-shaped switch / path. Paths of secret files stay out of the model process and helpers.
  const OURS = ['supervisor', 'voice-bridge', 'event-hub', 'mcp', 'worker']
  const READERS = { MCMATE_EVENT_HUB_KEY_FILE: [...OURS, 'sdk-child', 'helper'], MCMATE_SECRETS_FILE: OURS, SERVER_LOGIN_PASSWORD_FILE: ['supervisor', 'event-hub', 'mcp'] }
  assert.deepEqual(Object.keys(READERS).sort(), Object.keys(NOT_SECRET_SAMPLES).sort())
  for (const platform of ['win32', 'linux']) {
    for (const role of m.ROLES) {
      const out = m.childEnv(role, FULL, { platform })
      for (const [k, roles] of Object.entries(READERS)) {
        if (roles.includes(role)) assert.equal(out[k], NOT_SECRET_SAMPLES[k], `${k} must reach ${role} (${platform})`)
        else assert.equal(k in out, false, `${k} is not read by ${role} (${platform})`)
      }
    }
    for (const role of ['supervisor', 'voice-bridge', 'event-hub', 'mcp', 'worker', 'sdk-child', 'helper']) {
      const out = m.childEnv(role, FULL, { platform })
      for (const [k, v] of Object.entries(FLAGS)) assert.equal(out[k], v, `${k} must reach ${role} (${platform})`)
      for (const k of ['PATH', 'SYSTEMROOT', 'TEMP', 'HOME', 'LANG', 'LC_ALL', 'TZ', 'HTTPS_PROXY', 'NODE_OPTIONS']) assert.equal(out[k], SYSTEM[k], `${k} must reach ${role}`)
    }
  }
  for (const n of Object.keys(NOT_SECRET_SAMPLES)) {
    assert.equal(m.isSecretName(n), false, n)
    assert.ok(m.SECRET_NAME.test(n), `${n} is listed in NOT_SECRET but is not secret-shaped (remove it from the list)`)
  }
  for (const n of m.NOT_SECRET) assert.ok(m.SECRET_NAME.test(n), `${n}: NOT_SECRET holds only secret-shaped names`)
  for (const n of [...m.KNOWN_SECRETS, ...Object.keys(SECRETS)]) assert.equal(m.isSecretName(n), true, n)
  for (const n of ['MCMATE_GATEWAY_MAX_TOKENS', 'MAX_THINKING_TOKENS', 'TOKENIZERS_PARALLELISM', 'MCAI_PATHFINDER_GOTO_LEGACY', 'PATH', 'PATHEXT', 'KEYBOARD_LAYOUT', 'MINECRAFT_AUTH']) assert.equal(m.isSecretName(n), false, n)
  // the documented minimum pattern is covered
  const MINIMUM = /(API_?KEY|_KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|_PAT)$/i
  for (const n of ['A_API_KEY', 'AAPIKEY', 'A_KEY', 'A_TOKEN', 'ATOKEN', 'A_SECRET', 'A_PASSWORD', 'A_PASSWD', 'A_CREDENTIAL', 'A_PAT', 'a_token']) {
    assert.ok(MINIMUM.test(n))
    assert.equal(m.isSecretName(n), true, n)
  }
})

each('opts.allow passes exactly the named secrets; opts.secretNames drops configured names', (m) => {
  for (const platform of ['win32', 'linux']) {
    const bridge = m.childEnv('voice-bridge', FULL, { platform, allow: ['ELEVENLABS_API_KEY'] })
    assert.equal(bridge.ELEVENLABS_API_KEY, SECRETS.ELEVENLABS_API_KEY)
    assert.equal('GEMINI_API_KEY' in bridge, false)
    assert.equal('OPENAI_API_KEY' in bridge, false)
    const supervisor = m.childEnv('supervisor', FULL, { platform, allow: ['OPENAI_API_KEY', 'PROVIDER_CREDENTIAL'] })
    assert.equal(supervisor.OPENAI_API_KEY, SECRETS.OPENAI_API_KEY)
    assert.equal(supervisor.PROVIDER_CREDENTIAL, SECRETS.PROVIDER_CREDENTIAL)
    for (const n of ['DISCORD_TOKEN', 'ELEVENLABS_API_KEY', 'GEMINI_API_KEY', 'MCMATE_TELEGRAM_TOKEN', 'ANTHROPIC_API_KEY']) assert.equal(n in supervisor, false, n)
    const hub = m.childEnv('event-hub', FULL, { platform, allow: ['ANTHROPIC_API_KEY'] })
    assert.equal(hub.ANTHROPIC_API_KEY, SECRETS.ANTHROPIC_API_KEY)
    assert.equal('OPENAI_API_KEY' in hub, false)
    // a key name without a secret shape (settings apiKeyEnv is free text) is dropped once the caller reports it
    const odd = { ...SYSTEM, MY_OPENROUTER: 'syn-odd', OTHER_PROVIDER: 'syn-odd2' }
    assert.equal(m.childEnv('supervisor', odd, { platform }).MY_OPENROUTER, 'syn-odd')
    const told = m.childEnv('supervisor', odd, { platform, secretNames: ['MY_OPENROUTER', 'OTHER_PROVIDER'], allow: ['OTHER_PROVIDER'] })
    assert.equal('MY_OPENROUTER' in told, false)
    assert.equal(told.OTHER_PROVIDER, 'syn-odd2')
    for (const role of m.ROLES) assert.equal('MY_OPENROUTER' in m.childEnv(role, odd, { platform, secretNames: ['MY_OPENROUTER'] }), false, role)
  }
  // win32: allow matches without case; elsewhere a differently spelled name is another variable
  assert.equal(m.childEnv('mcp', { discord_token: 'syn' }, { platform: 'win32', allow: ['DISCORD_TOKEN'] }).discord_token, 'syn')
  assert.deepEqual(m.childEnv('mcp', { discord_token: 'syn' }, { platform: 'linux', allow: ['DISCORD_TOKEN'] }), {})
})

each('opts.extra is applied last and unfiltered', (m) => {
  const out = m.childEnv('mcp', FULL, { platform: 'linux', extra: { MCMATE_EVENT_KEY: 'syn-own', ANTHROPIC_API_KEY: '', NEW_NAME: 'n', DROPPED: undefined } })
  assert.equal(out.MCMATE_EVENT_KEY, 'syn-own')
  assert.equal(out.ANTHROPIC_API_KEY, '')
  assert.equal(out.NEW_NAME, 'n')
  assert.equal('DROPPED' in out, false)
  const sdk = m.childEnv('sdk-child', FULL, { platform: 'linux', extra: { CLAUDE_CODE_ENTRYPOINT: 'custom', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', CLAUDE_CONFIG_DIR: '/synthetic/isolated' } })
  assert.equal(sdk.CLAUDE_CODE_ENTRYPOINT, 'custom')
  assert.equal(sdk.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1')
  assert.equal(sdk.CLAUDE_CONFIG_DIR, '/synthetic/isolated')
})

each('host markers: removed for the six roles, sdk-child writes its own entry point', (m) => {
  for (const platform of ['win32', 'linux']) {
    for (const role of ['sdk-child', 'supervisor', 'event-hub', 'voice-bridge', 'mcp', 'harness-cli']) {
      const out = m.childEnv(role, FULL, { platform })
      for (const k of Object.keys(HOST)) {
        if (k === 'CLAUDE_CODE_ENTRYPOINT' && role === 'sdk-child') continue
        if (k === 'CLAUDECODE' && role === 'mcp') continue
        assert.equal(k in out, false, `${k} reached ${role} (${platform})`)
      }
    }
    const sdk = m.childEnv('sdk-child', FULL, { platform })
    assert.equal(sdk.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
    for (const [k, v] of Object.entries(HOST_KEPT)) assert.equal(sdk[k], v, `${k} is a setting, not a marker`)
    assert.equal(m.childEnv('sdk-child', {}, { platform }).CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
    // only sdk-child writes the entry point
    for (const role of ['supervisor', 'event-hub', 'voice-bridge', 'mcp', 'harness-cli', 'helper', 'worker', 'tts-python']) assert.equal('CLAUDE_CODE_ENTRYPOINT' in m.childEnv(role, {}, { platform }), false, role)
    // the MCP server reads CLAUDECODE to name its host; no other marker stays
    assert.equal(m.childEnv('mcp', FULL, { platform }).CLAUDECODE, '1')
    // the supervisor and the hub keep the Claude settings their SDK child needs
    for (const role of ['supervisor', 'event-hub']) for (const [k, v] of Object.entries(HOST_KEPT)) assert.equal(m.childEnv(role, FULL, { platform })[k], v, `${role} ${k}`)
  }
  // lower-case marker on win32
  assert.deepEqual(m.childEnv('supervisor', { claude_code_entrypoint: 'claude-vscode', claude_code_remote: 'true' }, { platform: 'win32' }), {})
  const stripped = m.stripHostMarkers(FULL, 'linux')
  for (const k of Object.keys(HOST)) assert.equal(k in stripped, false, k)
  assert.equal(stripped.CLAUDE_CODE_GIT_BASH_PATH, HOST_KEPT.CLAUDE_CODE_GIT_BASH_PATH)
  assert.equal(stripped.OPENAI_API_KEY, SECRETS.OPENAI_API_KEY, 'stripHostMarkers only removes markers')
})

// Görev 31: MCMATE_CHILD_HOST_ENV=inherit was removed. Defined or not, the default applies (same output, markers stripped).
each('host markers: MCMATE_CHILD_HOST_ENV is ignored even when defined; secrets stay out', (m) => {
  const base = { ...FULL, MCMATE_CHILD_HOST_ENV: 'inherit', CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'syn-host' }
  const plain = { ...FULL, CLAUDE_CODE_SESSION_ACCESS_TOKEN: 'syn-host' }
  for (const role of ['sdk-child', 'supervisor', 'event-hub', 'voice-bridge', 'mcp']) {
    const out = m.childEnv(role, base, { platform: 'linux' })
    delete out.MCMATE_CHILD_HOST_ENV // a project-prefixed name may pass as an ordinary setting; it is not read
    assert.deepEqual(out, m.childEnv(role, plain, { platform: 'linux' }), role)
    const spec = m.ROLE_TABLE[role]
    if (spec.stripHost) for (const k of Object.keys(HOST)) if (k !== 'CLAUDE_CODE_ENTRYPOINT' && !spec.keepHost.includes(k)) assert.equal(k in out, false, `${role} ${k}`)
    assert.equal('CLAUDE_CODE_SESSION_ACCESS_TOKEN' in out, false, role)
    assert.equal('OPENAI_API_KEY' in out, false, role)
  }
})

// K1 N0: an inherited CLAUDE_CODE_USE_BEDROCK=1 (or _VERTEX / _FOUNDRY) passed the broad 'sdk-child' role because the
// name is not secret-shaped; the real CLI then ignored the configured key and asked for cloud credentials.
each('login switches: none reaches the Agent SDK child; model choice and settings do', (m) => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const sdk = m.childEnv('sdk-child', FULL, { platform })
    for (const k of Object.keys(LOGIN)) assert.equal(k in sdk, false, `${k} reached the SDK child (${platform})`)
    for (const [k, v] of Object.entries(LOGIN_KEPT)) assert.equal(sdk[k], v, `${k} is a setting, not a login switch (${platform})`)
    for (const k of Object.keys(LOGIN)) assert.equal(m.isLoginSwitch(k, platform), true, k)
    for (const k of [...Object.keys(LOGIN_KEPT), ...Object.keys(HOST_KEPT), 'PATH', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CONFIG_DIR']) assert.equal(m.isLoginSwitch(k, platform), false, k)
  }
  // a future provider switch is caught by its prefix
  assert.equal('CLAUDE_CODE_USE_SOMETHING_NEW' in m.childEnv('sdk-child', { CLAUDE_CODE_USE_SOMETHING_NEW: '1' }, { platform: 'linux' }), false)
  // another spelling on win32 is the same name; on other platforms names are case-sensitive, as the OS treats them
  assert.deepEqual(Object.keys(m.childEnv('sdk-child', { claude_code_use_bedrock: '1', Anthropic_Unix_Socket: '/s' }, { platform: 'win32' })), ['CLAUDE_CODE_ENTRYPOINT'])
  assert.equal(m.isLoginSwitch('claude_code_use_vertex', 'win32'), true)
  assert.equal(m.isLoginSwitch('claude_code_use_vertex', 'linux'), false)
  // opts.allow does not bring a switch back; a deliberate value goes through opts.extra
  assert.equal('CLAUDE_CODE_USE_BEDROCK' in m.childEnv('sdk-child', FULL, { platform: 'linux', allow: ['CLAUDE_CODE_USE_BEDROCK'] }), false)
  assert.equal(m.childEnv('sdk-child', FULL, { platform: 'linux', extra: { CLAUDE_CODE_USE_BEDROCK: '1' } }).CLAUDE_CODE_USE_BEDROCK, '1')
  // only the SDK child role strips them: the supervisor and the hub pass them on and select again for their own child,
  // and a third-party CLI keeps the provider its user configured for it
  for (const role of ['supervisor', 'event-hub', 'harness-cli', 'helper']) assert.equal(m.childEnv(role, FULL, { platform: 'linux' }).CLAUDE_CODE_USE_BEDROCK, '1', role)
  assert.deepEqual(m.ROLES.filter((r) => m.ROLE_TABLE[r].stripLogin), ['sdk-child'])
})

each('login switches: the removed MCMATE_CHILD_HOST_ENV does not bring them back, whatever its value', (m) => {
  const out = m.childEnv('sdk-child', { ...FULL, MCMATE_CHILD_HOST_ENV: 'inherit' }, { platform: 'linux' })
  for (const k of Object.keys(LOGIN)) assert.equal(k in out, false, k)
  assert.equal('ANTHROPIC_API_KEY' in out, false)
  assert.equal('ANTHROPIC_BASE_URL' in out, false)
  for (const v of ['inherit', 'INHERIT', '1', 'true', '']) assert.equal('CLAUDE_CODE_USE_BEDROCK' in m.childEnv('sdk-child', { ...FULL, MCMATE_CHILD_HOST_ENV: v }, { platform: 'linux' }), false, v)
})

// Görev 31: MCMATE_SAY_REQUIRE_KEY and MCMATE_EVENT_NO_KEY were removed; nothing reads them, so they are no longer
// exempt from the secret-name filter (a name that ends in KEY is dropped like any other).
each('removed key switches are not exempt from the secret filter', (m) => {
  for (const k of ['MCMATE_SAY_REQUIRE_KEY', 'MCMATE_EVENT_NO_KEY']) {
    assert.equal(m.NOT_SECRET.has(k), false, k)
    for (const role of m.ROLES) assert.equal(k in m.childEnv(role, { [k]: '0' }, { platform: 'linux' }), false, `${role} ${k}`)
  }
})

// K2: the companion inside the hub reads MCMATE_EVENT_KEY (older name MCAI_OLAY_ANAHTARI) as the fallback for the
// bridge's /say key; the role dropped it, so an install whose key file cannot be written got HTTP 401 from the bridge.
each('event hub: receives the event key (the /say key fallback of its companion) and no other secret', (m) => {
  for (const platform of ['win32', 'linux']) {
    const hub = m.childEnv('event-hub', FULL, { platform })
    assert.equal(hub.MCMATE_EVENT_KEY, SECRETS.MCMATE_EVENT_KEY)
    assert.equal(hub.MCAI_OLAY_ANAHTARI, SECRETS.MCAI_OLAY_ANAHTARI)
    for (const n of ['MCMATE_CANCEL_KEY', 'MCAI_IPTAL_ANAHTARI']) assert.equal(n in hub, false, 'the cancel key belongs to the MCP server only')
    for (const name of Object.keys(SECRETS)) if (name !== 'MCAI_OLAY_ANAHTARI' && name !== 'MCMATE_EVENT_KEY') assert.equal(name in hub, false, name)
  }
})

each('role tables: each role gets what it reads and no more', (m) => {
  const P = { platform: 'linux' }
  const mcp = m.childEnv('mcp', FULL, P)
  for (const k of ['MINECRAFT_HOST', 'MCP_TOOL_PROFILE', 'AGENT_DB', 'FRIENDS', 'SERVER_LOGIN_PASSWORD_FILE', 'MCMATE_EVENT_HUB_KEY_FILE', 'MCAI_PATHFINDER_GOTO_LEGACY']) assert.equal(mcp[k], FULL[k], k)
  for (const k of ['CODEX_HOME', 'JAVA_HOME', 'ANTHROPIC_BASE_URL', 'HF_HOME', 'PYTHONUNBUFFERED', 'OPENAI_BASE_URL']) assert.equal(k in mcp, false, k)

  const tts = m.childEnv('tts-python', FULL, P)
  for (const k of ['PYTHONUNBUFFERED', 'HF_HOME', 'HF_HUB_OFFLINE', 'OMP_NUM_THREADS', 'MCMATE_TTS_DEVICE', 'TOKENIZERS_PARALLELISM', 'PATH', 'HOME']) assert.equal(tts[k], FULL[k], k)
  for (const k of ['MCMATE_ROOT', 'MCMATE_EVENT_HUB_KEY_FILE', 'MINECRAFT_HOST', 'CODEX_HOME', 'HF_TOKEN', 'MCMATE_EVENT_KEY', 'MCAI_OLAY_ANAHTARI', 'CLAUDECODE', 'ANTHROPIC_BASE_URL']) assert.equal(k in tts, false, k)
  // whatever the speech server may receive, its parent (the bridge) receives too
  const bridge = m.childEnv('voice-bridge', FULL, P)
  for (const [k, v] of Object.entries(tts)) assert.equal(bridge[k], v, `voice-bridge must carry ${k} for tts-python`)
  for (const k of ['CODEX_HOME', 'JAVA_HOME', 'MINECRAFT_HOST', 'ANTHROPIC_BASE_URL']) assert.equal(k in bridge, false, k)

  const worker = m.childEnv('worker', FULL, P)
  assert.equal(worker.MCMATE_ROOT, FULL.MCMATE_ROOT)
  for (const k of ['MINECRAFT_HOST', 'CODEX_HOME', 'HF_HOME', 'DISCORD_TOKEN']) assert.equal(k in worker, false, k)

  // broad roles keep third-party settings (a harness CLI's home folder), still without secrets
  for (const role of ['supervisor', 'event-hub', 'sdk-child', 'harness-cli', 'helper']) {
    const out = m.childEnv(role, FULL, P)
    assert.equal(out.CODEX_HOME, FULL.CODEX_HOME, role)
    assert.equal(out.JAVA_HOME, FULL.JAVA_HOME, role)
    assert.equal(out.MAX_THINKING_TOKENS, FULL.MAX_THINKING_TOKENS, role)
  }
  const sdk = m.childEnv('sdk-child', FULL, P)
  assert.equal('ANTHROPIC_BASE_URL' in sdk, false, 'inherited endpoint override must come through extra')
  assert.equal('CLAUDE_CONFIG_DIR' in sdk, false)
  const cli = m.childEnv('harness-cli', FULL, P)
  for (const k of Object.keys(cli)) assert.equal(/^(ANTHROPIC_|OPENAI_|MCAI_|MCMATE_|DISCORD_)/.test(k), false, `${k} reached a third-party CLI`)
  assert.equal(m.childEnv('supervisor', FULL, P).ANTHROPIC_BASE_URL, FULL.ANTHROPIC_BASE_URL)
})

each('pickNames: exact names, requested spelling, case-insensitive only on win32', (m) => {
  assert.deepEqual(m.pickNames({ discord_token: 'a', OTHER: 'b' }, ['DISCORD_TOKEN'], 'win32'), { DISCORD_TOKEN: 'a' })
  assert.deepEqual(m.pickNames({ discord_token: 'a', OTHER: 'b' }, ['DISCORD_TOKEN'], 'linux'), {})
  assert.deepEqual(m.pickNames({ A: '1', B: undefined, C: '3' }, ['A', 'B', 'D'], 'linux'), { A: '1' })
})

each('the result is a new plain object and the input is not modified', (m) => {
  const base = Object.freeze({ ...FULL })
  const extra = Object.freeze({ X: '1' })
  const out = m.childEnv('supervisor', base, { extra, platform: 'linux' })
  assert.notEqual(out, base)
  out.PATH = 'changed'
  assert.equal(base.PATH, SYSTEM.PATH)
  for (const v of Object.values(out)) assert.equal(typeof v, 'string')
})

// ---- 3. source contracts -----------------------------------------------------------------------------------------

const walk = (dir, out = []) => {
  if (!fs.existsSync(dir)) return out
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (['node_modules', 'dist', '.git', '.venv', 'models'].includes(e.name)) continue
    const p = path.join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else if (/\.(?:ts|js|mjs|cjs)$/.test(e.name)) out.push(p)
  }
  return out
}
const MCP_SRC = path.join(path.dirname(MCP_DIST), 'src')
const SUP_SRC = path.join(path.dirname(SUP_DIST), 'src')

test('source contract: every name the MCP server reads passes the mcp role', () => {
  // Developer-only entry points (live trials, benchmarks) and tests read their own switches.
  const devOnly = /\.test\.ts$|[\\/](?:live-|benchmark)[^\\/]*$|[\\/]test[\\/]/
  const files = walk(MCP_SRC).filter((f) => f.endsWith('.ts') && !devOnly.test(f))
  assert.ok(files.length > 20, `MCP sources not found under ${MCP_SRC}`)
  const names = new Set()
  for (const f of files) {
    const s = fs.readFileSync(f, 'utf8')
    for (const x of s.matchAll(/process\.env(?:\.([A-Za-z_][A-Za-z0-9_]*)|\[['"]([A-Za-z0-9_]+)['"]\])/g)) names.add(x[1] ?? x[2])
  }
  assert.ok(names.size > 30, 'the scan found too few names; the pattern no longer matches the sources')
  const secretRead = []
  for (const n of names) {
    const out = master.childEnv('mcp', { [n]: 'x' }, { platform: 'linux' })
    assert.equal(out[n], 'x', `the MCP server reads ${n} but the mcp role drops it (add it to the role table, or to NOT_SECRET when it is a switch or path)`)
    if (master.SECRET_NAME.test(n) && !master.NOT_SECRET.has(n)) secretRead.push(n)
  }
  // The server holds only its own two process keys (Görev 31: each under its new and, for one release, its older name);
  // a new secret read needs a decision here.
  assert.deepEqual(secretRead.sort(), ['MCAI_IPTAL_ANAHTARI', 'MCAI_OLAY_ANAHTARI', 'MCMATE_CANCEL_KEY', 'MCMATE_EVENT_KEY'])
})

test('source contract: every secret-shaped project setting name is classified', () => {
  const roots = [path.join(ROOT, 'tools'), path.join(ROOT, 'plugin'), VOICE_SRC, MCP_SRC, SUP_SRC]
  // Tests invent secret-shaped names on purpose (synthetic leak probes), so test files are not scanned.
  const TEST_ONLY = /^MCMATE_TEST_/
  const testFile = /[\\/](?:test|tests|fixtures)[\\/]|\.test\.[a-z]+$/
  // Görev 31: the removal registry names switches that no code reads any more (MCMATE_SAY_REQUIRE_KEY, ...), so those
  // names need no class; every name still read by code does.
  const registry = /[\\/]env-compat\.(?:mjs|ts)$/
  const found = new Set()
  for (const r of roots) {
    for (const f of walk(r)) {
      if (testFile.test(f) || registry.test(f)) continue
      for (const x of fs.readFileSync(f, 'utf8').matchAll(/\b(?:MCMATE|MCAI)_[A-Z0-9]+(?:_[A-Z0-9]+)*\b/g)) found.add(x[0])
    }
  }
  assert.ok(found.size > 100, 'the scan found too few names')
  const unclassified = [...found].filter((n) => master.SECRET_NAME.test(n) && !TEST_ONLY.test(n) && !master.NOT_SECRET.has(n) && !master.KNOWN_SECRETS.has(n))
  assert.deepEqual(unclassified.sort(), [], 'secret-shaped setting names must be listed in NOT_SECRET (switch or path: it must reach the child) or KNOWN_SECRETS (a real credential, dropped by default) in all three child-env twins')
})
