// Release fix 26, B1 — header-level proof with the REAL Agent SDK CLI (bundled Claude Code binary).
//
// The defect: a supervisor started from a host application (desktop app, editor extension, remote session) inherits
// that host's markers (CLAUDE_CODE_ENTRYPOINT=claude-desktop | local-agent | claude-vscode, CLAUDE_CODE_REMOTE=true).
// A Claude child that sees them ignores ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN and sends the subscription login of
// the OS profile as `Authorization: Bearer` to ANTHROPIC_BASE_URL (Anthropic, a gateway or a third party).
//
// Each test builds the child environment through the supervisor's own code (claudeChildExtraEnv + danismanSecenekleri
// → buildChildEnv), starts the real CLI against a loopback catcher and checks which credential arrives.
//
// Safety rules of this file:
//  - only FAKE keys / tokens are configured;
//  - the catcher never stores or prints a header value: it keeps "equal to the fake value" booleans and lengths;
//  - ANTHROPIC_BASE_URL is the loopback catcher and every other destination is cut by a loopback guard proxy
//    (HTTPS_PROXY / HTTP_PROXY), so nothing reaches a real API whatever the machine's login state is.
//  - the user's own Claude profile is never read: every child runs with HOME / USERPROFILE pointed at a temp profile
//    that holds a FAKE subscription login generated at run time (fixtures/sdk-cli.ts fakeLoginProfile).
// That fake login is what makes the file prove something on every machine (clean clone, CI, a machine without a
// Claude login): there is always "another login" the child could send. The control tests run the pre-fix
// configuration and ASSERT that the other login is sent (B1) or that the configured endpoint is never asked (N0);
// if a control fails, the fixture no longer reproduces the defect and the tests above it prove nothing.
// Skips (explicitly): MCMATE_SKIP_SDK_IT=1; no CLI binary for this platform (an ERROR with
// MCMATE_TEST_REQUIRE_BUILD=1, fixtures/sdk-cli.ts); the profile-login tests on macOS (Keychain).
import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { query } from '@anthropic-ai/claude-agent-sdk'
import { claudeChildExtraEnv, claudeConfigDirFor, danismanSecenekleri } from '../provider/claude-agent.js'
import { fakeLoginProfile, fakeLoginSkipReason, removeTempDir, sdkCliSkipReason, sdkTempDir, type FakeLoginProfile } from './fixtures/sdk-cli.js'

const skip = sdkCliSkipReason()
/** Tests that let the child read the profile's login (isolation off) need the fake file login. */
const skipProfileLogin = skip || fakeLoginSkipReason()

const FAKE_KEY = `sk-ant-fake-g26-${'0'.repeat(32)}`
const FAKE_TOKEN = `fake-gateway-token-g26-${'0'.repeat(24)}`
const MODEL = 'claude-haiku-5-5'

/** One request as the catcher saw it. No header value is kept. */
interface Seen {
  path: string
  keyHeader: 'none' | 'configured-key' | 'gateway-value' | 'other'
  keyHeaderLength: number
  authHeader: 'none' | 'bearer-configured-key' | 'bearer-gateway' | 'bearer-fake-login' | 'bearer-other' | 'other-scheme'
  authHeaderLength: number
  viaProxy: boolean
}

const seen: Seen[] = []
const blocked: string[] = []
let catcher: http.Server
let guard: http.Server
let catcherUrl = ''
let guardUrl = ''
/** The fake OS profile every child runs in (created in before()). */
let profile: FakeLoginProfile | undefined

function classify(req: http.IncomingMessage, viaProxy: boolean): Seen {
  const xk = req.headers['x-api-key']
  const au = req.headers.authorization
  let keyHeader: Seen['keyHeader'] = 'none'
  if (typeof xk === 'string') keyHeader = xk === FAKE_KEY ? 'configured-key' : xk === FAKE_TOKEN ? 'gateway-value' : 'other'
  let authHeader: Seen['authHeader'] = 'none'
  let authHeaderLength = 0
  if (typeof au === 'string') {
    const i = au.indexOf(' ')
    const scheme = i > 0 ? au.slice(0, i).toLowerCase() : ''
    const value = i > 0 ? au.slice(i + 1) : au
    authHeaderLength = value.length
    authHeader = scheme !== 'bearer' ? 'other-scheme' : value === FAKE_KEY ? 'bearer-configured-key' : value === FAKE_TOKEN ? 'bearer-gateway' : value === profile?.token ? 'bearer-fake-login' : 'bearer-other'
  }
  let p = '?'
  try {
    p = new URL(req.url ?? '/', 'http://127.0.0.1').pathname
  } catch {
    /* keep '?' */
  }
  return { path: p, keyHeader, keyHeaderLength: typeof xk === 'string' ? xk.length : 0, authHeader, authHeaderLength, viaProxy }
}

/** Minimal Anthropic Messages endpoint: answers "ok" (stream or JSON) and records the credential class. */
function handle(req: http.IncomingMessage, res: http.ServerResponse, viaProxy: boolean): void {
  const chunks: Buffer[] = []
  let size = 0
  req.on('data', (c: Buffer) => {
    size += c.length
    if (size < 4_000_000) chunks.push(c)
  })
  req.on('end', () => {
    const rec = classify(req, viaProxy)
    seen.push(rec)
    let stream = false
    try {
      stream = JSON.parse(Buffer.concat(chunks).toString('utf8')).stream === true
    } catch {
      /* not JSON: answered as a plain request */
    }
    if (req.method === 'POST' && /\/v1\/messages\/count_tokens$/.test(rec.path)) {
      res.writeHead(200, { 'content-type': 'application/json' })
      return void res.end('{"input_tokens":1}')
    }
    if (req.method === 'POST' && /\/v1\/messages$/.test(rec.path)) {
      const msg = { id: 'msg_g26', type: 'message', role: 'assistant', model: MODEL, content: [] as unknown[], stop_reason: null as string | null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } }
      if (!stream) {
        res.writeHead(200, { 'content-type': 'application/json' })
        return void res.end(JSON.stringify({ ...msg, content: [{ type: 'text', text: 'ok' }], stop_reason: 'end_turn' }))
      }
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
      const ev = (t: string, d: Record<string, unknown>) => res.write(`event: ${t}\ndata: ${JSON.stringify({ type: t, ...d })}\n\n`)
      ev('message_start', { message: msg })
      ev('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
      ev('content_block_delta', { index: 0, delta: { type: 'text_delta', text: 'ok' } })
      ev('content_block_stop', { index: 0 })
      ev('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
      ev('message_stop', {})
      return void res.end()
    }
    res.writeHead(404, { 'content-type': 'application/json' })
    res.end('{"type":"error","error":{"type":"not_found_error","message":"g26 catcher"}}')
  })
}

const listen = (s: http.Server) => new Promise<number>((resolve) => s.listen(0, '127.0.0.1', () => resolve((s.address() as AddressInfo).port)))

before(async () => {
  if (skip) return
  profile = fakeLoginProfile()
  catcher = http.createServer((req, res) => handle(req, res, false))
  const port = await listen(catcher)
  catcherUrl = `http://127.0.0.1:${port}`
  // Guard proxy: everything that is not the catcher is refused here and never leaves the machine.
  guard = http.createServer((req, res) => {
    let host = '?'
    try {
      host = new URL(req.url ?? '').host
    } catch {
      /* not an absolute URL */
    }
    if (host === `127.0.0.1:${port}`) return handle(req, res, true)
    blocked.push(host)
    res.writeHead(502)
    res.end()
  })
  guard.on('connect', (req, sock) => {
    blocked.push(String(req.url))
    sock.on('error', () => {})
    sock.end('HTTP/1.1 502 Bad Gateway\r\n\r\n')
  })
  guardUrl = `http://127.0.0.1:${await listen(guard)}`
})

after(async () => {
  for (const s of [catcher, guard]) {
    if (!s) continue
    s.closeAllConnections?.()
    await new Promise<void>((r) => s.close(() => r()))
  }
  if (profile) removeTempDir(profile.dir)
})

/**
 * The supervisor's inherited environment in the scenario: this process minus every Claude / Anthropic name, every
 * cloud provider login name and our own rollback flags.
 */
function cleanBase(add: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined || /^(CLAUDE|ANTHROPIC|AWS_|AZURE_|GOOGLE_|GCLOUD_|CLOUD_ML_|VERTEX_)/i.test(k) || /^MCMATE_(CHILD_|CLAUDE_CONFIG_DIR$)/i.test(k)) continue
    out[k] = v
  }
  return { ...out, ...add }
}

/** Test-only additions to the child: the fake OS profile, the loopback guard and no side traffic. */
function guardEnv(): Record<string, string> {
  return {
    // Applied last (extra): replaces the profile folder buildChildEnv writes, so the user's own profile is never read.
    ...(profile?.env ?? {}),
    // The cloud credential chain must not probe the instance metadata address (not loopback, not proxied).
    AWS_EC2_METADATA_DISABLED: 'true',
    HTTPS_PROXY: guardUrl,
    HTTP_PROXY: guardUrl,
    https_proxy: guardUrl,
    http_proxy: guardUrl,
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    DISABLE_TELEMETRY: '1',
    DISABLE_ERROR_REPORTING: '1',
  }
}

interface Run {
  childEnv: Record<string, string | undefined>
  requests: Seen[]
  messages: Seen[]
  result?: { subtype?: string; is_error?: boolean }
  error?: string
  diag: string
}

/** Starts the real CLI once with the supervisor-built environment and returns what the catcher saw. */
async function runChild(base: NodeJS.ProcessEnv, extra: Record<string, string>): Promise<Run> {
  const cwd = sdkTempDir('g26-b1-cwd-')
  const ac = new AbortController()
  const options = danismanSecenekleri({ model: MODEL, effort: 'medium', sistem: 'Answer briefly.', abortController: ac, cwd, env: base, extraEnv: { ...extra, ...guardEnv() } })
  let stderrBytes = 0
  options.stderr = (s: string) => {
    stderrBytes += s.length
  }
  const from = seen.length
  const run: Run = { childEnv: options.env ?? {}, requests: [], messages: [], diag: '' }
  assert.equal(run.childEnv.HOME, profile!.dir, 'the child must run in the fake profile')
  assert.equal(run.childEnv.USERPROFILE, profile!.dir, 'the child must run in the fake profile')
  const limit = setTimeout(() => {
    run.error = 'no result within 70 s'
    ac.abort()
  }, 70_000)
  let q: ReturnType<typeof query> | undefined
  try {
    q = query({ prompt: 'Reply with the single word ok.', options })
    for await (const m of q) {
      if (m.type === 'result') run.result = { subtype: m.subtype, is_error: m.is_error }
    }
  } catch (e) {
    // The message of a CLI failure can quote its environment: keep its length only.
    run.error = `${run.error ? `${run.error}; ` : ''}query failed (message length ${String((e as Error)?.message ?? e).length})`
  } finally {
    clearTimeout(limit)
    try {
      q?.close()
    } catch {
      /* already closed */
    }
    removeTempDir(cwd)
  }
  run.requests = seen.slice(from)
  run.messages = run.requests.filter((r) => /\/v1\/messages$/.test(r.path))
  run.diag = JSON.stringify({ result: run.result, error: run.error, stderrBytes, requests: run.requests, blockedDestinations: [...new Set(blocked)] })
  return run
}

const HOST_MARKERS = { CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' }
/** A request that carries a credential other than the configured one (the fake profile login included). */
const foreign = (x: Seen): boolean => x.keyHeader === 'other' || x.authHeader === 'bearer-fake-login' || x.authHeader === 'bearer-other' || x.authHeader === 'other-scheme'

test('B1 (real CLI): api-key login under an inherited host marker sends the configured key, not another login', { skip, timeout: 150_000 }, async (t) => {
  const cfgDir = sdkTempDir('g26-b1-cfg-')
  try {
    const base = cleanBase({ ...HOST_MARKERS, ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: cfgDir })
    const extra = claudeChildExtraEnv({ auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }, { ANTHROPIC_BASE_URL: catcherUrl }, base)
    const r = await runChild(base, extra)
    t.diagnostic(r.diag)
    assert.equal(r.childEnv.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts', 'layer 1: the marker is replaced')
    assert.equal(r.childEnv.CLAUDE_CONFIG_DIR, cfgDir, 'layer 2: isolated config folder')
    assert.ok(r.messages.length >= 1, `the child sent no model request\n${r.diag}`)
    for (const m of r.messages) {
      assert.equal(m.keyHeader, 'configured-key', `x-api-key must be the configured key\n${r.diag}`)
      assert.equal(m.authHeader, 'none', `no Authorization header in api-key mode\n${r.diag}`)
    }
    // No request at all (side requests included) carries a credential that is not ours.
    assert.equal(r.requests.some(foreign), false, r.diag)
    assert.equal(r.result?.subtype, 'success', r.diag)
  } finally {
    removeTempDir(cfgDir)
  }
})

test('B1 (real CLI): gateway token under CLAUDE_CODE_REMOTE / local-agent markers is sent as the Bearer token', { skip, timeout: 150_000 }, async (t) => {
  const cfgDir = sdkTempDir('g26-b1-cfg-')
  try {
    const base = cleanBase({ CLAUDE_CODE_ENTRYPOINT: 'local-agent', CLAUDE_CODE_REMOTE: 'true', MCMATE_CLAUDE_CONFIG_DIR: cfgDir })
    // Same key set as the player gateway's CLI env (player-gateway.ts); the player is not a claude-agent provider.
    const extra = claudeChildExtraEnv(
      undefined,
      {
        ANTHROPIC_BASE_URL: catcherUrl,
        ANTHROPIC_AUTH_TOKEN: FAKE_TOKEN,
        ANTHROPIC_DEFAULT_HAIKU_MODEL: MODEL,
        ANTHROPIC_DEFAULT_SONNET_MODEL: MODEL,
        ANTHROPIC_DEFAULT_OPUS_MODEL: MODEL,
        ANTHROPIC_SMALL_FAST_MODEL: MODEL,
        CLAUDE_CODE_SUBAGENT_MODEL: MODEL,
        CLAUDE_CONFIG_DIR: claudeConfigDirFor(undefined, { gateway: true, env: base })!,
      },
      base,
    )
    const r = await runChild(base, extra)
    t.diagnostic(r.diag)
    assert.equal(r.childEnv.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
    assert.equal('CLAUDE_CODE_REMOTE' in r.childEnv, false)
    assert.equal(r.childEnv.CLAUDE_CONFIG_DIR, cfgDir)
    assert.ok(r.messages.length >= 1, `the child sent no model request\n${r.diag}`)
    for (const m of r.messages) assert.equal(m.authHeader, 'bearer-gateway', `Bearer must be the gateway token\n${r.diag}`)
    assert.equal(r.requests.some(foreign), false, r.diag)
    assert.equal(r.result?.subtype, 'success', r.diag)
  } finally {
    removeTempDir(cfgDir)
  }
})

test('B1 (real CLI): layer 1 alone is enough (isolation off: MCMATE_CLAUDE_CONFIG_DIR=home)', { skip: skipProfileLogin, timeout: 150_000 }, async (t) => {
  const base = cleanBase({ ...HOST_MARKERS, ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: 'home' })
  const extra = claudeChildExtraEnv({ auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }, { ANTHROPIC_BASE_URL: catcherUrl }, base)
  const r = await runChild(base, extra)
  t.diagnostic(r.diag)
  assert.equal('CLAUDE_CONFIG_DIR' in r.childEnv, false, 'the profile folder (with the fake login in it) is used')
  assert.equal(r.childEnv.CLAUDE_CODE_ENTRYPOINT, 'sdk-ts')
  assert.ok(r.messages.length >= 1, r.diag)
  for (const m of r.messages) {
    assert.equal(m.keyHeader, 'configured-key', r.diag)
    assert.equal(m.authHeader, 'none', r.diag)
  }
  assert.equal(r.requests.some(foreign), false, r.diag)
})

// Görev 31: MCMATE_CHILD_HOST_ENV was removed, so the marker is handed over as a deliberate extra value (applied last,
// unfiltered) to reach the child anyway.
test('B1 (real CLI): layer 2 alone is enough (marker forwarded as an extra value)', { skip, timeout: 150_000 }, async (t) => {
  const cfgDir = sdkTempDir('g26-b1-cfg-')
  try {
    const base = cleanBase({ ...HOST_MARKERS, ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: cfgDir })
    const extra = { ...claudeChildExtraEnv({ auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }, { ANTHROPIC_BASE_URL: catcherUrl }, base), ...HOST_MARKERS }
    const r = await runChild(base, extra)
    t.diagnostic(r.diag)
    assert.equal(r.childEnv.CLAUDE_CODE_ENTRYPOINT, 'claude-desktop', 'the marker really reached the child in this test')
    assert.equal(r.childEnv.CLAUDE_CONFIG_DIR, cfgDir)
    assert.ok(r.messages.length >= 1, r.diag)
    for (const m of r.messages) {
      assert.equal(m.keyHeader, 'configured-key', r.diag)
      assert.equal(m.authHeader, 'none', r.diag)
    }
    assert.equal(r.requests.some(foreign), false, r.diag)
  } finally {
    removeTempDir(cfgDir)
  }
})

// CONTROL (always on): the marker forwarded (as an extra value) with the isolation off = the configuration before the fix. The child must send the profile's
// login (here: the fake one) instead of the configured key. That is the defect, reproduced on any machine; without
// this result the four tests above would pass with or without the fix.
test('B1 control (real CLI): the pre-fix configuration sends the profile login instead of the configured key', { skip: skipProfileLogin, timeout: 150_000 }, async (t) => {
  const base = cleanBase({ ...HOST_MARKERS, ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: 'home' })
  const extra = { ...claudeChildExtraEnv({ auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }, { ANTHROPIC_BASE_URL: catcherUrl }, base), ...HOST_MARKERS }
  const r = await runChild(base, extra)
  t.diagnostic(r.diag)
  assert.equal(r.childEnv.CLAUDE_CODE_ENTRYPOINT, 'claude-desktop', 'the marker reached the child')
  assert.equal('CLAUDE_CONFIG_DIR' in r.childEnv, false, 'no isolated folder')
  assert.equal(r.childEnv.ANTHROPIC_API_KEY, FAKE_KEY, 'the configured key was handed to the child all the same')
  const why = 'the fake profile login no longer reproduces B1 with this CLI version: the B1 tests in this file prove nothing until the fixture is updated'
  assert.ok(r.messages.length >= 1, `${why} (no model request)\n${r.diag}`)
  for (const m of r.messages) {
    assert.equal(m.authHeader, 'bearer-fake-login', `${why}\n${r.diag}`)
    assert.equal(m.keyHeader, 'none', `${why}\n${r.diag}`)
  }
})

// ---------------------------------------------------------------------------------------------
// Same class (K1 N0): an inherited provider switch
// ---------------------------------------------------------------------------------------------

/** A shell prepared for a cloud provider login. The profile named here does not exist; the home folder is the fake one. */
const CLOUD_SWITCH = { CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', AWS_PROFILE: 'g26-no-such-profile' }

test('N0 (real CLI): an inherited CLAUDE_CODE_USE_BEDROCK does not move the child off the configured key', { skip, timeout: 150_000 }, async (t) => {
  const cfgDir = sdkTempDir('g26-n0-cfg-')
  try {
    const base = cleanBase({ ...CLOUD_SWITCH, ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: cfgDir })
    const extra = claudeChildExtraEnv({ auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }, { ANTHROPIC_BASE_URL: catcherUrl }, base)
    const r = await runChild(base, extra)
    t.diagnostic(r.diag)
    assert.equal('CLAUDE_CODE_USE_BEDROCK' in r.childEnv, false, 'the switch must not reach the child')
    assert.ok(r.messages.length >= 1, `the child sent no model request to the configured endpoint\n${r.diag}`)
    for (const m of r.messages) {
      assert.equal(m.keyHeader, 'configured-key', r.diag)
      assert.equal(m.authHeader, 'none', r.diag)
    }
    assert.equal(r.requests.some(foreign), false, r.diag)
    assert.equal(r.result?.subtype, 'success', r.diag)
  } finally {
    removeTempDir(cfgDir)
  }
})

// CONTROL: the switch forwarded as before the fix (now only possible as a deliberate extra value). The child leaves the configured
// endpoint and key: nothing arrives at the catcher and the run does not succeed.
test('N0 control (real CLI): with the switch forwarded the child never asks the configured endpoint', { skip, timeout: 150_000 }, async (t) => {
  const cfgDir = sdkTempDir('g26-n0-cfg-')
  try {
    const base = cleanBase({ ...CLOUD_SWITCH, ANTHROPIC_API_KEY: FAKE_KEY, MCMATE_CLAUDE_CONFIG_DIR: cfgDir })
    const extra = { ...claudeChildExtraEnv({ auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }, { ANTHROPIC_BASE_URL: catcherUrl }, base), ...CLOUD_SWITCH }
    const r = await runChild(base, extra)
    t.diagnostic(r.diag)
    assert.equal(r.childEnv.CLAUDE_CODE_USE_BEDROCK, '1', 'the switch reached the child in this test')
    assert.equal(r.childEnv.ANTHROPIC_API_KEY, FAKE_KEY, 'the configured key was handed to the child all the same')
    const why = 'an inherited provider switch no longer moves this CLI version off the configured key: the N0 test above proves nothing until the fixture is updated'
    assert.equal(r.messages.length, 0, `${why}\n${r.diag}`)
    // The CLI reports a failed provider login as a result with is_error (or throws): never a clean answer.
    assert.equal(r.result?.subtype === 'success' && r.result.is_error === false, false, `${why}\n${r.diag}`)
  } finally {
    removeTempDir(cfgDir)
  }
})
