// Release fix 26, class 3 (environment forwarding) and neighbours, supervisor provider layer:
//  B4b  the harness MCP gateway gives a stdio MCP server the `mcp` role selection, not the supervisor's environment
//  B4d  env.ts filters by secret name shape + configured key names (free-text apiKeyEnv names included)
//  B12  a `.cmd` / `.bat` program path is validated before it goes through cmd.exe
//  class 5  the subscription secrets store does not treat a broken file as an empty one
// Synthetic names and values only; temp folders; loopback / local child processes only.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildChildEnv, configuredSecretNames, modelKeyBlanks, secretFreeEnv } from '../env.js'
import { SecretsStore, restrictToOwner } from '../provider/auth/chatgpt.js'
import { filterCliEnv, isSafeShellFile, resolveCommand, runCli, shellLine } from '../provider/cli-subprocess.js'
import { spawnHarness } from '../provider/harness/driver.js'
import { harnessBinaryProblem } from '../provider/harness/index.js'
import { McpGateway, stdioUpstreamEnv } from '../provider/harness/mcp-gateway.js'
import { ProviderError } from '../provider/types.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ENV_REPORT_MCP = path.resolve(HERE, '../../src/test/fixtures/g26-env-report-mcp.mjs')
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-env-'))
after(() => fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }))

/** Secrets the supervisor may hold that an MCP server / helper / CLI child has no use for. */
const SECRETS: Record<string, string> = {
  G26_PROVIDER_CREDENTIAL: 'syn-1',
  DISCORD_TOKEN: 'syn-2',
  ELEVENLABS_API_KEY: 'syn-3',
  GEMINI_API_KEY: 'syn-4',
  OPENAI_API_KEY: 'syn-5',
  MCMATE_TELEGRAM_TOKEN: 'syn-6',
  MCMATE_LOGIN_PASSWORD: 'syn-7',
  G26_BOT_KEY: 'syn-8',
  G26_DB_PASSWD: 'syn-9',
  G26_GIT_PAT: 'syn-10',
}
/** A key stored under a name that does not look like a secret (settings accept any name for apiKeyEnv). */
const FREE_NAME = 'G26_MY_OPENROUTER'

// ---------------------------------------------------------------------------------------------
// B4b: MCP gateway → stdio MCP server
// ---------------------------------------------------------------------------------------------

test('B4b: stdioUpstreamEnv gives the MCP server its own names and the spec env, not the supervisor secrets', () => {
  const base = { PATH: '/synthetic/bin', SYSTEMROOT: 'S:\\Windows', ...SECRETS, MCAI_WAIT_LEGACY: '1', MCMATE_BOT_NAME: 'Bot', MINECRAFT_HOST: '127.0.0.1', SERVER_LOGIN_PASSWORD_FILE: '/synthetic/pw', CODEX_HOME: '/synthetic/codex', G26_UNRELATED: 'x' }
  const spec = { MCMATE_EVENT_KEY: 'event-key', MCMATE_CANCEL_KEY: 'cancel-key', ANTHROPIC_API_KEY: '', STATUS_PORT: '9' }
  const out = stdioUpstreamEnv(spec, base)
  for (const k of Object.keys(SECRETS)) assert.equal(k in out, false, `${k} reached the MCP server`)
  assert.equal('G26_UNRELATED' in out, false, 'allow-list role: unrelated names stay out')
  assert.equal('CODEX_HOME' in out, false)
  // What the MCP server needs still arrives: system names, project flags, game settings, the key FILE path.
  assert.equal(out.PATH, '/synthetic/bin')
  assert.equal(out.MCAI_WAIT_LEGACY, '1')
  assert.equal(out.MCMATE_BOT_NAME, 'Bot')
  assert.equal(out.MINECRAFT_HOST, '127.0.0.1')
  assert.equal(out.SERVER_LOGIN_PASSWORD_FILE, '/synthetic/pw')
  // spec.env last, unfiltered: event / cancel keys and blanks.
  assert.equal(out.MCMATE_EVENT_KEY, 'event-key')
  assert.equal(out.MCMATE_CANCEL_KEY, 'cancel-key')
  assert.equal(out.ANTHROPIC_API_KEY, '')
  assert.equal(out.STATUS_PORT, '9')
  // Görev 31: the removed MCMATE_MCP_ENV_LEGACY=1 does not hand over the whole base.
  const legacy = stdioUpstreamEnv(spec, { ...base, MCMATE_MCP_ENV_LEGACY: '1' })
  assert.equal(legacy.DISCORD_TOKEN, undefined)
  assert.equal(legacy.MCMATE_EVENT_KEY, 'event-key')
})

/** Runs the real McpGateway against the reporting fake and returns what the child saw. */
async function gatewayChildReport(extraProcessEnv: Record<string, string>, names: string[]): Promise<Record<string, string>> {
  const out = path.join(TMP, `report-${Date.now()}-${Math.random().toString(36).slice(2)}.json`)
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(extraProcessEnv)) {
    saved[k] = process.env[k]
    process.env[k] = v
  }
  const gw = new McpGateway({
    upstreams: { fake: { type: 'stdio', command: process.execPath, args: [ENV_REPORT_MCP, out, JSON.stringify(names)], env: { MCMATE_EVENT_KEY: 'event-key', MCMATE_CANCEL_KEY: 'cancel-key', OPENAI_API_KEY: '' } } },
    guard: { before: async (_n, input) => ({ allow: true, input }) },
  })
  try {
    await gw.start()
    assert.deepEqual(gw.status(), [{ name: 'fake', status: 'connected' }], 'the MCP server starts with the reduced environment')
    return JSON.parse(fs.readFileSync(out, 'utf8')) as Record<string, string>
  } finally {
    await gw.close()
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

test('B4b: a real stdio MCP child of McpGateway does not inherit the supervisor secrets (and still gets its keys)', async () => {
  const names = [...Object.keys(SECRETS), 'MCMATE_EVENT_KEY', 'MCMATE_CANCEL_KEY', 'G26_MCMATE_FLAG_PROBE', 'MCMATE_G26_FLAG']
  const seen = await gatewayChildReport({ ...SECRETS, MCMATE_G26_FLAG: '1' }, names)
  // OPENAI_API_KEY is in spec.env as a blank: present but empty. Every other secret is absent.
  assert.deepEqual(seen, { OPENAI_API_KEY: 'empty', MCMATE_EVENT_KEY: 'set', MCMATE_CANCEL_KEY: 'set', MCMATE_G26_FLAG: 'set' })
})

test('B4b: the removed MCMATE_MCP_ENV_LEGACY=1 does not hand the child the whole environment', async () => {
  const seen = await gatewayChildReport({ ...SECRETS, MCMATE_MCP_ENV_LEGACY: '1' }, Object.keys(SECRETS))
  assert.equal(seen.DISCORD_TOKEN, undefined)
  assert.equal(seen.G26_PROVIDER_CREDENTIAL, undefined)
  assert.equal(seen.OPENAI_API_KEY, 'empty', 'spec.env still wins')
})

// ---------------------------------------------------------------------------------------------
// B4d: env.ts
// ---------------------------------------------------------------------------------------------

test('B4d: buildChildEnv / secretFreeEnv / filterCliEnv drop secrets the old deny list let through (no suffix match)', () => {
  const base = { PATH: '/synthetic/bin', ...SECRETS, MAX_THINKING_TOKENS: '2048', TOKENIZERS_PARALLELISM: 'false', G26_PLAIN: 'kept' }
  for (const [label, out] of [
    ['buildChildEnv', buildChildEnv(base, {}, { secretNames: [] })],
    ['secretFreeEnv', secretFreeEnv(base, { secretNames: [] })],
    ['filterCliEnv', filterCliEnv(base, { secretNames: [] })],
  ] as const) {
    for (const k of Object.keys(SECRETS)) assert.equal(k in out, false, `${label}: ${k} leaked`)
    assert.equal(out.PATH, '/synthetic/bin', label)
    assert.equal(out.G26_PLAIN, 'kept', label)
    assert.equal(out.MAX_THINKING_TOKENS, '2048', `${label}: a token LIMIT is not a secret`)
  }
  // Pre-fix behaviour for comparison (rollback flag): the suffix-less names pass again.
  const legacy = buildChildEnv({ ...base, MCMATE_CHILD_ENV_LEGACY: '1' })
  assert.equal(legacy.G26_PROVIDER_CREDENTIAL, 'syn-1')
  assert.equal(legacy.G26_DB_PASSWD, 'syn-9')
  assert.equal(legacy.DISCORD_TOKEN, undefined, 'the old list still applies under the flag')
})

test('B4d: a key stored under a free-text apiKeyEnv name is dropped through the configured names', () => {
  const base = { PATH: '/synthetic/bin', [FREE_NAME]: 'syn-free', G26_PLAIN: 'kept' }
  // Without the configured list the name looks harmless (this is the gap the shape test alone leaves).
  assert.equal(buildChildEnv(base, {}, { secretNames: [] })[FREE_NAME], 'syn-free')
  for (const out of [buildChildEnv(base, {}, { secretNames: [FREE_NAME] }), secretFreeEnv(base, { secretNames: [FREE_NAME] }), filterCliEnv(base, { secretNames: [FREE_NAME] })]) {
    assert.equal(FREE_NAME in out, false)
    assert.equal(out.G26_PLAIN, 'kept')
  }
  // The caller can still hand the value over on purpose.
  assert.equal(buildChildEnv(base, { [FREE_NAME]: 'explicit' }, { secretNames: [FREE_NAME] })[FREE_NAME], 'explicit')
})

test('B4d: configuredSecretNames collects every *Env name of the settings (providers, channels, login)', () => {
  const settings = {
    providers: { a: { adapter: 'openai-compatible', apiKeyEnv: FREE_NAME }, b: { adapter: 'claude-agent', apiKeyEnv: 'ANTHROPIC_API_KEY' }, c: { adapter: 'claude-agent' } },
    channels: { telegram: { tokenEnv: 'G26_TG' } },
    server: { loginPlugin: { kind: 'authme', passwordEnv: 'G26_LOGIN' } },
    owner: { minecraftName: 'someone', apiKeyEnvNote: 7 },
  }
  assert.deepEqual(configuredSecretNames(settings).sort(), ['ANTHROPIC_API_KEY', FREE_NAME, 'G26_LOGIN', 'G26_TG'].sort())
  assert.deepEqual(configuredSecretNames({}), [])
  assert.deepEqual(configuredSecretNames(null), [])
  // Default source: the loaded install settings (whatever they are, the call works and returns names only).
  assert.ok(configuredSecretNames().every((n) => typeof n === 'string' && n.length > 0))
})

test('B4d: modelKeyBlanks blanks every secret-shaped name of the child extra env, never the MCP server\'s own keys', () => {
  const blanks = modelKeyBlanks({ X_API_KEY: 'a', G26_GATEWAY_TOKEN: 'b', G26_PROVIDER_CREDENTIAL: 'c', MCMATE_EVENT_KEY: 'd', MCMATE_CANCEL_KEY: 'e', MCAI_OLAY_ANAHTARI: 'd', MCAI_IPTAL_ANAHTARI: 'e', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', PATH: 'p' }, {})
  assert.deepEqual(blanks, { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', X_API_KEY: '', G26_GATEWAY_TOKEN: '', G26_PROVIDER_CREDENTIAL: '' })
  // Rollback flag: the old *_API_KEY-only rule.
  assert.deepEqual(modelKeyBlanks({ X_API_KEY: 'a', G26_GATEWAY_TOKEN: 'b' }, { MCMATE_CHILD_ENV_LEGACY: '1' }), { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', X_API_KEY: '' })
})

test('B4d: helper processes keep the switches that only look like secrets; the SDK child loses secret FILE paths', () => {
  const base = { MCMATE_EVENT_HUB_KEY_FILE: '/synthetic/hub.key', SERVER_LOGIN_PASSWORD_FILE: '/synthetic/pw', MCMATE_SECRETS_FILE: '/synthetic/s.json', ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', CLAUDE_CONFIG_DIR: '/synthetic/cfg' }
  const helper = secretFreeEnv(base, { secretNames: [] })
  assert.equal(helper.MCMATE_EVENT_HUB_KEY_FILE, '/synthetic/hub.key')
  assert.equal('ANTHROPIC_BASE_URL' in helper, false, 'as before the fix')
  assert.equal('CLAUDE_CONFIG_DIR' in helper, false, 'as before the fix')
  const child = buildChildEnv(base, {}, { secretNames: [] })
  assert.equal('SERVER_LOGIN_PASSWORD_FILE' in child, false)
  assert.equal('MCMATE_SECRETS_FILE' in child, false)
  assert.equal('ANTHROPIC_BASE_URL' in child, false)
  assert.equal('CLAUDE_CONFIG_DIR' in child, false)
})

// ---------------------------------------------------------------------------------------------
// B12: program path on a cmd.exe command line
// ---------------------------------------------------------------------------------------------

const INJECTED = 'C:\\nowhere\\x" & echo G26INJECTED & "C:\\nowhere\\y.cmd'

test('B12: shellLine validates the program path as well as the arguments', () => {
  assert.equal(shellLine('C:\\Program Files (x86)\\tool\\run.cmd', ['--version', 'a=b']), '"C:\\Program Files (x86)\\tool\\run.cmd" "--version" "a=b"')
  // Paths that are legitimate on Windows: spaces, parentheses, non-ASCII letters, apostrophes.
  for (const ok of ['C:\\Programme (Größe)\\Zubehör ünïcode\\npm\\codex.cmd', "C:\\it's here\\bin\\x.cmd", 'D:\\tools+extra\\a,b\\x.bat', '\\\\server\\share\\x.cmd']) assert.equal(isSafeShellFile(ok), true, ok)
  for (const bad of [INJECTED, 'C:\\a%PATH%\\x.cmd', 'C:\\a!b\\x.cmd', 'C:\\a&b\\x.cmd', 'C:\\a|b.cmd', 'C:\\a<b.cmd', 'C:\\a>b.cmd', 'C:\\a^b.cmd', 'C:\\a\nb.cmd', 'C:\\a\rb.cmd', 'C:\\a\tb.cmd', '']) {
    assert.equal(isSafeShellFile(bad), false, JSON.stringify(bad))
    assert.throws(() => shellLine(bad, []), (e: unknown) => e instanceof ProviderError && /unsafe character in the path/.test(e.message), JSON.stringify(bad))
  }
  assert.throws(() => shellLine('C:\\ok\\x.cmd', ['a & b']), /unsafe argument/)
  assert.throws(() => shellLine('C:\\ok\\x.cmd', ['%PATH%']), /unsafe argument/)
})

test('B12: the injected path is one that really takes the cmd.exe branch', () => {
  assert.deepEqual(resolveCommand(INJECTED, {}, 'win32'), { file: INJECTED, viaShell: true })
})

test('B12: runCli, spawnHarness and the harness start check refuse the injected path without running anything', { skip: process.platform === 'win32' ? false : 'cmd.exe branch exists on Windows only (the pure checks above run everywhere)' }, async () => {
  const marker = path.join(TMP, 'injected.txt')
  // The second command would create the marker file if the line reached cmd.exe.
  const cmd = `${path.join(TMP, 'x')}" & echo G26>"${marker}" & "${path.join(TMP, 'y.cmd')}`
  await assert.rejects(
    runCli({ command: cmd, args: ['--version'], stdin: '', env: filterCliEnv(process.env), timeoutMs: 10_000, signal: new AbortController().signal }),
    (e: unknown) => e instanceof ProviderError && /unsafe character in the path/.test(e.message),
  )
  assert.throws(() => spawnHarness(cmd, ['--version'], { cwd: TMP }), /harness: unsafe character in the path/)
  let ran = 0
  const problem = harnessBinaryProblem({ id: 'h', kind: 'custom', adapter: 'codex-app-server', harness: { command: cmd } } as never, ((..._a: unknown[]) => {
    ran++
    return { status: 0, stdout: '1.0', error: undefined }
  }) as never)
  assert.match(String(problem), /providers\.h\.harness\.command: unsafe characters/)
  assert.equal(ran, 0, 'the start check does not run an unsafe line')
  await new Promise((r) => setTimeout(r, 300))
  assert.equal(fs.existsSync(marker), false, 'the injected command did not run')
})

test('B12: a .cmd shim in a folder with spaces and parentheses still runs', { skip: process.platform === 'win32' ? false : 'Windows only' }, async () => {
  const dir = path.join(TMP, 'Program Files (x86)', 'tool dir')
  fs.mkdirSync(dir, { recursive: true })
  const shim = path.join(dir, 'hello.cmd')
  fs.writeFileSync(shim, '@echo off\r\necho G26-SHIM-OK %~1\r\n')
  const r = await runCli({ command: shim, args: ['arg1'], stdin: '', env: filterCliEnv(process.env), timeoutMs: 20_000, signal: new AbortController().signal })
  assert.equal(r.code, 0)
  assert.match(r.stdout, /G26-SHIM-OK arg1/)
})

// ---------------------------------------------------------------------------------------------
// Class 5: secrets store
// ---------------------------------------------------------------------------------------------

test('class 5: a corrupt secrets store is kept aside, not silently replaced', () => {
  const dir = path.join(TMP, 'store-corrupt')
  fs.mkdirSync(dir)
  const file = path.join(dir, 'subscriptions.json')
  const broken = '{"other-login":{"refresh":"SYN-OTHER"'
  fs.writeFileSync(file, broken)
  const warnings: string[] = []
  const store = new SecretsStore(file, (m) => warnings.push(m))
  assert.equal(store.get('other-login'), undefined)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /not valid JSON/)
  store.set('chatgpt', { refresh: 'SYN-NEW' })
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { chatgpt: { refresh: 'SYN-NEW' } })
  const kept = fs.readdirSync(dir).filter((f) => f.startsWith('subscriptions.json.corrupt-'))
  assert.equal(kept.length, 1, 'the unreadable content is still on disk')
  assert.equal(fs.readFileSync(path.join(dir, kept[0]!), 'utf8'), broken)
  assert.ok(warnings.some((w) => /kept as subscriptions\.json\.corrupt-/.test(w)))
  assert.ok(warnings.every((w) => !w.includes('SYN-')), 'warnings never carry stored values')
  // A healthy store keeps every other entry on write (unchanged behaviour).
  store.set('github-copilot', { token: 'SYN-C' })
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))).sort(), ['chatgpt', 'github-copilot'])
})

test('class 5: a store that exists but cannot be read is never overwritten; missing and empty files start fresh', () => {
  const dir = path.join(TMP, 'store-unreadable')
  fs.mkdirSync(dir)
  // A directory at the store path: reading fails with something other than "not found".
  const blocked = path.join(dir, 'blocked.json')
  fs.mkdirSync(blocked)
  const warnings: string[] = []
  const store = new SecretsStore(blocked, (m) => warnings.push(m))
  assert.equal(store.get('x'), undefined)
  assert.match(warnings[0] ?? '', /not readable/)
  assert.throws(() => store.set('x', 1), /cannot be read; it was not overwritten/)
  assert.equal(fs.statSync(blocked).isDirectory(), true)
  const quiet: string[] = []
  const missing = new SecretsStore(path.join(dir, 'new.json'), (m) => quiet.push(m))
  assert.equal(missing.get('x'), undefined)
  missing.set('x', 1)
  assert.equal(missing.get<number>('x'), 1)
  const empty = path.join(dir, 'empty.json')
  fs.writeFileSync(empty, '')
  const e = new SecretsStore(empty, (m) => quiet.push(m))
  e.set('y', 2)
  assert.equal(e.get<number>('y'), 2)
  assert.equal(fs.readdirSync(dir).some((f) => f.includes('.corrupt-')), false, 'an empty file is not "corrupt"')
  assert.deepEqual(quiet.filter((w) => !/icacls/.test(w)), [])
})

test('class 5: the Windows ACL restriction is checked; an unusable account name falls back to the file owner; a failure is reported', () => {
  const calls: string[][] = []
  /** Fake icacls: one result per call, in order. */
  const run = (...results: Array<number | Error>) =>
    ((cmd: string, args: string[]) => {
      calls.push([cmd, ...args])
      const r = results.shift()
      if (r instanceof Error) return { status: null, error: r }
      return { status: r ?? 1, error: undefined }
    }) as never
  assert.equal(restrictToOwner('S:\\x.json', 'linux', run(1)), true, 'POSIX mode applies elsewhere')
  assert.equal(calls.length, 0)
  const saved = { USERNAME: process.env.USERNAME, USERDOMAIN: process.env.USERDOMAIN }
  const who = (i: number) => calls[i]!.at(-1)
  try {
    process.env.USERNAME = 'synthetic-user'
    delete process.env.USERDOMAIN
    assert.equal(restrictToOwner('S:\\x.json', 'win32', run(0)), true)
    assert.deepEqual(calls[0], ['icacls', 'S:\\x.json', '/inheritance:r', '/grant:r', 'synthetic-user:F'])
    assert.equal(calls.length, 1, 'no second call when the first one worked')
    // The account name cannot be mapped (exit code 1332 for service / machine accounts): owner entry instead.
    calls.length = 0
    assert.equal(restrictToOwner('S:\\x.json', 'win32', run(1332, 0)), true)
    assert.deepEqual([who(0), who(1)], ['synthetic-user:F', '*S-1-3-4:F'])
    // Both fail, icacls missing, spawn throws: reported as false (before the fix: silently "done").
    assert.equal(restrictToOwner('S:\\x.json', 'win32', run(5, 5)), false, 'icacls exit code')
    assert.equal(restrictToOwner('S:\\x.json', 'win32', run(new Error('ENOENT'), new Error('ENOENT'))), false, 'icacls missing')
    assert.equal(restrictToOwner('S:\\x.json', 'win32', (() => { throw new Error('spawn failed') }) as never), false)
    // No user name at all: straight to the owner entry.
    delete process.env.USERNAME
    calls.length = 0
    assert.equal(restrictToOwner('S:\\x.json', 'win32', run(0)), true)
    assert.equal(who(0), '*S-1-3-4:F')
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
})

test('class 5: SecretsStore.set reports an ACL failure through its warning hook (Windows)', { skip: process.platform === 'win32' ? false : 'Windows ACL only' }, () => {
  // An unusable account name AND a PATH without icacls: neither grant can work.
  const saved = { USERNAME: process.env.USERNAME, PATH: process.env.PATH, Path: process.env.Path }
  const warnings: string[] = []
  try {
    process.env.USERNAME = 'g26-no-such-account'
    for (const k of Object.keys(process.env)) if (k.toUpperCase() === 'PATH') process.env[k] = path.join(TMP, 'no-bin')
    const file = path.join(TMP, 'store-acl.json')
    new SecretsStore(file, (m) => warnings.push(m)).set('x', { v: 'SYN-ACL' })
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).x.v, 'SYN-ACL', 'the login is still saved')
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  assert.equal(warnings.length, 1)
  assert.match(warnings[0]!, /could not restrict access to the current Windows user \(icacls failed\)/)
  assert.equal(warnings[0]!.includes('SYN-ACL'), false)
})
