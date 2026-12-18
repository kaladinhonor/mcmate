// Task 12 Stage B (EK 9, EK 10): subscription provider presets, subscription-login opt-in, Sign in with ChatGPT
// against a fake OAuth server (127.0.0.1). No real network, no real tokens.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ChatGptAuth, ChatGptAuthError, SecretsStore, buildAuthorizeUrl, createPkce, credentialsFromToken } from '../provider/auth/chatgpt.js'
import { createProviderRegistry } from '../provider/builtin.js'
import { OpenAiCompatibleProvider } from '../provider/openai-compatible/index.js'
import { PresetError, loadProviderPresets, mergeProviderPresets } from '../provider/presets.js'
import { createRoleProviders, resolveRoles } from '../provider/roles.js'
import { SUBSCRIPTION_RISK_WARNING, SubscriptionRiskError } from '../provider/subscription.js'
import { FakeOpenAiServer } from './fixtures/fake-openai-server.js'

const WARNING = "This may violate the provider's terms of service. The risk is yours. Do not share the subscription or use it excessively."

// ---------------------------------------------------------------------------------------------
// Presets
// ---------------------------------------------------------------------------------------------

test('provider presets: all subscription presets load and validate', () => {
  const ps = loadProviderPresets()
  assert.deepEqual([...ps.keys()].sort(), ['commandcode', 'kimi', 'minimax', 'opencode-go', 'opencode-zen', 'openrouter', 'zai'])
  assert.equal(ps.get('commandcode')!.baseUrl, 'https://api.commandcode.ai/provider/v1')
  assert.equal(ps.get('commandcode')!.verified, true) // Gorev 18: verified with a real key (models + chat tool calls)
  assert.equal(ps.get('kimi')!.verified, false)
  assert.equal(ps.get('openrouter')!.kind, 'openrouter')
  assert.equal(ps.get('openrouter')!.costMode, 'auto')
  for (const p of ps.values()) {
    assert.equal(p.adapter, 'openai-compatible')
    assert.match(p.baseUrl, /^https:\/\//)
    if (p.subscription) assert.equal(p.costMode, 'unknown', `${p.id}: flat-rate subscription → cost unknown`)
    assert.ok(!/cloudcode-pa|antigravity/i.test(JSON.stringify(p)))
  }
})

test('mergeProviderPresets: preset fields as defaults, explicit fields win, addMissing, unknown preset, forbidden host', () => {
  const merged = mergeProviderPresets({
    go: { kind: 'custom', adapter: 'openai-compatible', preset: 'opencode-go', apiKeyEnv: 'MY_GO_KEY' },
    plain: { kind: 'ollama', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1' },
  })
  assert.deepEqual(merged.go, { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'https://opencode.ai/zen/go/v1', apiKeyEnv: 'MY_GO_KEY', costMode: 'unknown', preset: 'opencode-go' })
  assert.deepEqual(merged.plain, { kind: 'ollama', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:11434/v1' })
  assert.equal(merged.zai, undefined)
  const all = mergeProviderPresets({}, undefined, { addMissing: true })
  assert.equal(all.zai!.modelsUrl, 'https://api.z.ai/api/v1/models')
  assert.equal(all.openrouter!.apiKeyEnv, 'OPENROUTER_API_KEY')
  assert.throws(() => mergeProviderPresets({ x: { kind: 'custom', adapter: 'openai-compatible', preset: 'nope' } }), PresetError)
  assert.throws(() => mergeProviderPresets({ x: { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'https://cloudcode-pa.googleapis.com/v1internal' } }), /Antigravity internal endpoints are not supported/)
})

test('preset provider switch: player moves from the fake provider to a preset-based openai-compatible provider (local fake server)', async () => {
  const s = await new FakeOpenAiServer().start()
  try {
    s.push({ text: 'from preset provider', usage: { prompt_tokens: 10, completion_tokens: 2, cost: 0.9 } })
    // Preset 'opencode-go' with the endpoint redirected to the local fake server (explicit field wins).
    const providers = mergeProviderPresets({ go: { kind: 'custom', adapter: 'openai-compatible', preset: 'opencode-go', baseUrl: s.baseUrl, apiKeyEnv: 'MCMATE_TEST_GO_KEY' } })
    const registry = createProviderRegistry()
    const before = createRoleProviders(resolveRoles({ roles: { player: { provider: 'fake:openai', model: 'p' }, advisor: { provider: 'fake:anthropic', model: 'a' } } }), registry)
    assert.equal(before.player.id, 'fake:openai')
    const after = createRoleProviders(resolveRoles({ providers, roles: { player: { provider: 'go', model: 'kimi-test' }, advisor: { provider: 'fake:anthropic', model: 'a' } } }), registry)
    assert.ok(after.player instanceof OpenAiCompatibleProvider)
    process.env.MCMATE_TEST_GO_KEY = 'go-test-key-0123456789'
    try {
      const r = await after.player.complete({ system: 's', prompt: 'p', model: 'kimi-test', signal: new AbortController().signal })
      assert.equal(r.text, 'from preset provider')
      assert.equal(r.end.costSource, 'unknown', 'subscription preset: cost unknown even when the endpoint reports one')
      assert.equal(s.requests[0]!.headers.authorization, 'Bearer go-test-key-0123456789')
    } finally {
      delete process.env.MCMATE_TEST_GO_KEY
    }
  } finally {
    await s.stop()
  }
})

// ---------------------------------------------------------------------------------------------
// Subscription-login opt-in
// ---------------------------------------------------------------------------------------------

test('subscription login: opt-in required with the EN warning; manifests experimental; legacy claude-login grandfathered', () => {
  assert.equal(SUBSCRIPTION_RISK_WARNING, WARNING)
  const reg = createProviderRegistry()
  for (const id of ['chatgpt-login', 'copilot-login'] as const) {
    const pl = reg.require(id)
    assert.equal(pl.manifest.stability, 'experimental')
    assert.equal(pl.manifest.capabilities?.subscriptionLogin, true)
    assert.throws(
      () => pl.create({ id: 'sub', kind: 'openai', adapter: id }),
      (e: unknown) => e instanceof SubscriptionRiskError && e.message.includes(WARNING) && /acceptedRisk/.test(e.message),
    )
    assert.throws(() => pl.create({ id: 'sub', kind: 'openai', adapter: id, subscriptionLogin: { acceptedRisk: false } }), SubscriptionRiskError)
    // Accepted → passes the gate and builds the adapter (no network until a call; tokens come from the secrets store).
    const p = pl.create({ id: 'sub', kind: 'openai', adapter: id, subscriptionLogin: { acceptedRisk: true, acceptedAt: '2026-12-16T00:00:00Z' } })
    assert.equal(p.id, id)
    assert.equal((p as { startAgent?: unknown }).startAgent, undefined, 'complete()-only since G22 (player = Claude Agent SDK)')
    assert.equal(pl.manifest.capabilities?.complete, true)
  }
  assert.equal(reg.require('claude-agent').manifest.capabilities?.subscriptionLogin, true)
  const claude = reg.require('claude-agent')
  assert.throws(() => claude.create({ id: 'mine', kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login' }), SubscriptionRiskError)
  assert.throws(() => claude.create({ id: 'mine', kind: 'anthropic', adapter: 'claude-agent' }), SubscriptionRiskError, 'auth defaults to claude-login')
  assert.equal(claude.create({ id: 'mine', kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true } }).id, 'claude-agent')
  assert.equal(claude.create({ id: 'k', kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }).id, 'claude-agent', 'api-key needs no opt-in')
  // The private install's converted config carries the opt-in explicitly (no implicit grandfathering in code).
  const legacy = createRoleProviders(resolveRoles({ providers: { anthropic: { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true } } }, roles: { player: { provider: 'anthropic', model: 'claude-haiku-5-5' } } }), reg)
  assert.equal(legacy.player.id, 'claude-agent')
  assert.equal(legacy.researcher.id, 'claude-agent')
  // An explicit providers.anthropic claude-login entry is not legacy: it must opt in.
  assert.throws(
    () => createRoleProviders(resolveRoles({ providers: { anthropic: { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login' } }, roles: { player: { provider: 'anthropic', model: 'h' } } }), reg),
    SubscriptionRiskError,
  )
})

// ---------------------------------------------------------------------------------------------
// Sign in with ChatGPT (fake OAuth server)
// ---------------------------------------------------------------------------------------------

function jwt(payload: Record<string, unknown>): string {
  const b = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url')
  return `${b({ alg: 'none' })}.${b(payload)}.sig`
}

interface OAuthRec {
  path: string
  contentType: string | undefined
  body: Record<string, string>
}

async function fakeOAuth(handler: (r: OAuthRec) => { status?: number; body: unknown }) {
  const recs: OAuthRec[] = []
  const server = createServer(async (req: IncomingMessage, res) => {
    let raw = ''
    for await (const c of req) raw += c
    const ct = req.headers['content-type']
    const body = ct?.includes('json') ? (JSON.parse(raw) as Record<string, string>) : Object.fromEntries(new URLSearchParams(raw))
    const rec = { path: req.url ?? '', contentType: ct, body }
    recs.push(rec)
    const out = handler(rec)
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json' }).end(JSON.stringify(out.body))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { issuer, recs, stop: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) }
}

test('chatgpt auth: PKCE browser login → code exchange → secrets file (mode 600) → refresh; tokens never in errors', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcai-secrets-'))
  let refreshCount = 0
  let challenge = ''
  const oauth = await fakeOAuth((r) => {
    if (r.body.grant_type === 'authorization_code') {
      const ok = r.body.code === 'the-code' && createHash('sha256').update(r.body.code_verifier ?? '').digest('base64url') === challenge
      if (!ok) return { status: 400, body: { error: 'invalid_grant', error_description: `bad verifier ${r.body.code_verifier}` } }
      return { body: { access_token: jwt({ chatgpt_account_id: 'acct-1', n: 0 }), refresh_token: 'refresh-1-SECRET', id_token: jwt({ email: 'u@example.invalid' }), expires_in: 30 } }
    }
    if (r.body.grant_type === 'refresh_token') {
      refreshCount++
      if (r.body.refresh_token === 'revoked-SECRET') return { status: 401, body: { error: 'refresh_token_expired', error_description: `token ${r.body.refresh_token} expired` } }
      return { body: { access_token: jwt({ n: refreshCount }), expires_in: 3600 } }
    }
    return { status: 400, body: { error: 'unsupported_grant_type' } }
  })
  try {
    const store = new SecretsStore(path.join(dir, 'nested', 'secrets.json'))
    let now = 1_000_000
    const auth = new ChatGptAuth({ store, issuer: oauth.issuer, now: () => now })
    assert.equal(auth.status(), 'signed-out')
    await assert.rejects(auth.accessToken(), /not signed in/)
    const creds = await auth.login({
      port: 0,
      timeoutMs: 10_000,
      openUrl: async (url) => {
        const u = new URL(url)
        assert.equal(u.origin + u.pathname, `${oauth.issuer}/oauth/authorize`)
        assert.equal(u.searchParams.get('response_type'), 'code')
        assert.equal(u.searchParams.get('code_challenge_method'), 'S256')
        assert.match(u.searchParams.get('redirect_uri')!, /^http:\/\/localhost:\d+\/auth\/callback$/)
        challenge = u.searchParams.get('code_challenge')!
        const cb = new URL(u.searchParams.get('redirect_uri')!.replace('localhost', '127.0.0.1'))
        // Wrong state is rejected… (would fail the login) – so only the browser's real redirect is sent:
        cb.searchParams.set('code', 'the-code')
        cb.searchParams.set('state', u.searchParams.get('state')!)
        const res = await fetch(cb)
        assert.equal(res.status, 200)
      },
    })
    assert.equal(creds.accountId, 'acct-1')
    assert.equal(creds.refresh, 'refresh-1-SECRET')
    assert.equal(oauth.recs[0]!.contentType, 'application/x-www-form-urlencoded')
    assert.equal(auth.status(), 'signed-in')
    if (process.platform !== 'win32') assert.equal(statSync(store.file).mode & 0o777, 0o600)
    // Still valid (expires in 30 s, skew 60 s) → refresh happens immediately; single flight.
    const [a, b] = await Promise.all([auth.accessToken(), auth.accessToken()])
    assert.equal(a, b)
    assert.equal(refreshCount, 1)
    assert.equal(oauth.recs[1]!.contentType, 'application/json')
    assert.equal(auth.credentials()!.refresh, 'refresh-1-SECRET', 'refresh token kept when not rotated')
    assert.equal(auth.credentials()!.accountId, 'acct-1')
    // Fresh token → no refresh.
    await auth.accessToken()
    assert.equal(refreshCount, 1)
    now += 3_600_000
    await auth.accessToken()
    assert.equal(refreshCount, 2)
    // Revoked refresh token: error has status + allowlisted code only.
    store.set('chatgpt', { ...auth.credentials()!, refresh: 'revoked-SECRET', expires: 0 })
    await assert.rejects(auth.accessToken(), (e: unknown) => {
      assert.ok(e instanceof ChatGptAuthError)
      assert.equal(e.status, 401)
      assert.equal(e.oauthError, 'refresh_token_expired')
      assert.ok(!e.message.includes('SECRET'))
      return true
    })
    assert.ok(!readFileSync(store.file, 'utf8').includes('the-code'))
    auth.logout()
    assert.equal(auth.status(), 'signed-out')
  } finally {
    await oauth.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})

test('chatgpt auth: bad state is refused (login goes on), our state without a code fails it; token parsing; authorize URL', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcai-secrets-'))
  try {
    const auth = new ChatGptAuth({ store: new SecretsStore(path.join(dir, 's.json')), issuer: 'http://127.0.0.1:9' })
    await assert.rejects(
      auth.login({
        port: 0,
        // Short timeout: a regression shows up as "timed out" in seconds, not after the 5 min default.
        timeoutMs: 5000,
        openUrl: async (url) => {
          const cb = new URL(new URL(url).searchParams.get('redirect_uri')!.replace('localhost', '127.0.0.1'))
          cb.searchParams.set('code', 'c')
          cb.searchParams.set('state', 'forged')
          assert.equal((await fetch(cb)).status, 400)
          // Görev 20 A43(4): the forged state did not cancel the login; a callback with our state but no code ends it.
          const own = new URL(cb)
          own.searchParams.delete('code')
          own.searchParams.set('state', new URL(url).searchParams.get('state')!)
          assert.equal((await fetch(own)).status, 400)
        },
      }),
      /invalid callback/,
    )
    assert.throws(() => credentialsFromToken({ refresh_token: 'x' }), /missing access token/)
    assert.equal(credentialsFromToken({ access_token: 'a', expires_in: 'NaN' }, 'old', 0).expires, 3_600_000)
    const { verifier, challenge } = createPkce()
    assert.equal(createHash('sha256').update(verifier).digest('base64url'), challenge)
    const u = new URL(buildAuthorizeUrl({ redirectUri: 'http://localhost:1455/auth/callback', challenge, state: 's' }))
    assert.equal(u.origin, 'https://auth.openai.com')
    assert.equal(u.searchParams.get('client_id'), 'app_EMoamEEZ73f0CkXaXp7hrann')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
