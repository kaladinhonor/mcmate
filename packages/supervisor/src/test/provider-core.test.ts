// Task 12 Stage B: provider core unit tests (registry, fake provider, roles, cost helpers,
// claude-agent pure helpers). No network, no real keys: every key value below is a dummy string.
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { PLUGIN_API_VERSION, Registry, RegistryError, checkApiVersion, defineProvider, type ProviderPlugin } from '../provider/registry.js'
import { FakeProvider, fakeKind, fakeProviderPlugin } from '../provider/fake.js'
import { ProviderError, ROLES, estimateCost, resolveCost, type CompleteRequest, type Usage } from '../provider/types.js'
import { RolesError, createRoleProviders, resolveProvider, resolveRoles } from '../provider/roles.js'
import { DANISMAN_VARSAYILAN } from '../advisor.js'
import {
  ANTHROPIC_MODELS_URL,
  ClaudeAgentProvider,
  CumulativeCost,
  anthropicModelList,
  authEnv,
  claudeAgentProviderPlugin,
  hataTuru,
  sonucKullanimi,
  turnEndFromResult,
} from '../provider/claude-agent.js'
import { buildChildEnv } from '../env.js'

// ---------------------------------------------------------------------------------------------
// registry
// ---------------------------------------------------------------------------------------------

function dummyPlugin(id: string, apiVersion?: number): ProviderPlugin {
  return defineProvider({ id, ...(apiVersion !== undefined ? { apiVersion } : {}) }, () => {
    throw new Error('not used')
  })
}

test('registry: register / get / require / list', () => {
  const r = new Registry<ProviderPlugin>('provider')
  const p = dummyPlugin('p1')
  assert.equal(r.register(p), p)
  assert.equal(r.get('p1'), p)
  assert.equal(r.get('nope'), undefined)
  assert.equal(r.require('p1'), p)
  assert.throws(() => r.require('nope'), (e: unknown) => e instanceof RegistryError && /not registered \(known: p1\)/.test(e.message))
  assert.deepEqual(r.list(), [p])
  assert.throws(() => new Registry<ProviderPlugin>('provider').require('x'), /known: -/)
})

test('registry: duplicate id is rejected', () => {
  const r = new Registry<ProviderPlugin>('provider')
  r.register(dummyPlugin('dup'))
  assert.throws(() => r.register(dummyPlugin('dup')), (e: unknown) => e instanceof RegistryError && /already registered/.test(e.message))
  assert.equal(r.list().length, 1)
})

test('registry: missing id and wrong kind are rejected', () => {
  const r = new Registry<ProviderPlugin>('provider')
  assert.throws(() => r.register(dummyPlugin('  ')), /manifest id missing/)
  const wrongKind = { manifest: { id: 'c', kind: 'channel', apiVersion: PLUGIN_API_VERSION } } as unknown as ProviderPlugin
  assert.throws(() => r.register(wrongKind), /kind 'channel' registered into 'provider'/)
})

test('registry: apiVersion current and previous accepted, future/older/non-integer rejected', () => {
  assert.doesNotThrow(() => checkApiVersion({ id: 'a', apiVersion: PLUGIN_API_VERSION }))
  assert.doesNotThrow(() => checkApiVersion({ id: 'a', apiVersion: PLUGIN_API_VERSION - 1 }))
  assert.throws(() => checkApiVersion({ id: 'a', apiVersion: PLUGIN_API_VERSION + 1 }), RegistryError)
  assert.throws(() => checkApiVersion({ id: 'a', apiVersion: PLUGIN_API_VERSION - 2 }), RegistryError)
  assert.throws(() => checkApiVersion({ id: 'a', apiVersion: 1.5 }), RegistryError)
  assert.throws(() => checkApiVersion({ id: 'a', apiVersion: Number.NaN }), RegistryError)
  // Explicit core version: core 3 accepts 2..3 only.
  assert.doesNotThrow(() => checkApiVersion({ id: 'a', apiVersion: 2 }, 3))
  assert.throws(() => checkApiVersion({ id: 'a', apiVersion: 1 }, 3), /accepts 2\.\.3/)
  const r = new Registry<ProviderPlugin>('provider')
  assert.throws(() => r.register(dummyPlugin('future', PLUGIN_API_VERSION + 1)), /apiVersion/)
  assert.doesNotThrow(() => r.register(dummyPlugin('prev', PLUGIN_API_VERSION - 1)))
  assert.equal(r.get('future'), undefined)
})

test('registry: defineProvider fills kind and apiVersion defaults', () => {
  const p = defineProvider({ id: 'x', stability: 'experimental', capabilities: { complete: true } }, () => {
    throw new Error('unused')
  })
  assert.equal(p.manifest.kind, 'provider')
  assert.equal(p.manifest.apiVersion, PLUGIN_API_VERSION)
  assert.equal(p.manifest.id, 'x')
  assert.equal(p.manifest.stability, 'experimental')
  assert.deepEqual(p.manifest.capabilities, { complete: true })
  assert.equal(typeof p.create, 'function')
  assert.equal(defineProvider({ id: 'y', apiVersion: 0 }, () => null as never).manifest.apiVersion, 0)
})

// ---------------------------------------------------------------------------------------------
// types: cost helpers
// ---------------------------------------------------------------------------------------------

const U = (input: number, output: number, cacheRead = 0, cacheWrite = 0): Usage => ({ input, output, cacheRead, cacheWrite })

test('types: estimateCost prices input/output/cache separately, falls back to input price', () => {
  const pricing = { inPerMTok: 3, outPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 }
  assert.equal(estimateCost(U(1_000_000, 0), pricing), 3)
  assert.equal(estimateCost(U(0, 1_000_000), pricing), 15)
  assert.equal(estimateCost(U(0, 0, 1_000_000, 1_000_000), pricing), 4.05)
  assert.equal(estimateCost(U(0, 0, 1_000_000, 1_000_000), { inPerMTok: 2, outPerMTok: 8 }), 4)
  assert.equal(estimateCost(U(1, 1), pricing), 0.000018)
  assert.equal(estimateCost(U(-5, Number.NaN), pricing), 0)
  assert.equal(estimateCost(U(1, 1), null), null)
  assert.equal(estimateCost(U(1, 1), undefined), null)
  assert.equal(estimateCost(U(1, 1), { inPerMTok: Number.NaN, outPerMTok: 1 }), null)
  assert.equal(estimateCost(U(1, 1), { inPerMTok: -1, outPerMTok: 1 }), null)
})

test('types: resolveCost prefers provider value, then estimate, then unknown', () => {
  const pricing = { inPerMTok: 1, outPerMTok: 2 }
  assert.deepEqual(resolveCost(U(1_000_000, 0), 0.5, pricing), { costUsd: 0.5, costSource: 'provider' })
  assert.deepEqual(resolveCost(U(1_000_000, 0), 0, pricing), { costUsd: 0, costSource: 'provider' })
  assert.deepEqual(resolveCost(U(1_000_000, 0), null, pricing), { costUsd: 1, costSource: 'estimated' })
  assert.deepEqual(resolveCost(U(1_000_000, 0), -1, pricing), { costUsd: 1, costSource: 'estimated' })
  assert.deepEqual(resolveCost(U(1_000_000, 0), undefined, null), { costUsd: null, costSource: 'unknown' })
})

test('types: ProviderError carries kind and resetsAt', () => {
  const e = new ProviderError('rate_limit', 'slow down', 123)
  assert.ok(e instanceof Error)
  assert.equal(e.name, 'ProviderError')
  assert.equal(e.kind, 'rate_limit')
  assert.equal(e.resetsAt, 123)
  assert.equal(e.message, 'slow down')
})

// ---------------------------------------------------------------------------------------------
// fake provider
// ---------------------------------------------------------------------------------------------

function req(o: Partial<CompleteRequest> = {}): CompleteRequest {
  return { system: 'sys', prompt: 'p', model: 'm-default', signal: new AbortController().signal, ...o }
}

test('fake: fakeKind maps the id suffix, unknown/missing → custom', () => {
  assert.equal(fakeKind('fake:openai'), 'openai')
  assert.equal(fakeKind('fake:anthropic'), 'anthropic')
  assert.equal(fakeKind('fake:ollama'), 'ollama')
  assert.equal(fakeKind('fake'), 'custom')
  assert.equal(fakeKind('fake:nope'), 'custom')
  assert.equal(fakeKind('openai'), 'custom')
  const p = new FakeProvider({ id: 'fake:gemini' })
  assert.equal(p.id, 'fake:gemini')
  assert.equal(p.kind, 'gemini')
  assert.equal(new FakeProvider().id, 'fake')
  assert.equal(new FakeProvider().kind, 'custom')
})

test('fake: scripted steps are answered in order; calls are recorded; exhaustion errors', async () => {
  const p = new FakeProvider({ script: [{ text: 'one', usage: { input: 10, output: 5 }, costUsd: 0.01 }] })
  p.push({ text: 'two', model: 'other-model', apiCalls: 3 })
  assert.equal(p.remaining, 2)
  const r1 = await p.complete(req({ prompt: 'first' }))
  assert.equal(r1.text, 'one')
  assert.deepEqual(r1.end.usage, { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 })
  assert.equal(r1.end.costUsd, 0.01)
  assert.equal(r1.end.costSource, 'provider')
  assert.equal(r1.end.model, 'm-default')
  assert.equal(r1.end.apiCalls, 1)
  assert.ok(r1.end.durationMs >= 0)
  assert.equal(r1.end.error, undefined)
  const r2 = await p.complete(req({ prompt: 'second' }))
  assert.equal(r2.text, 'two')
  assert.equal(r2.end.model, 'other-model')
  assert.equal(r2.end.apiCalls, 3)
  assert.equal(r2.end.costUsd, null)
  assert.equal(r2.end.costSource, 'unknown')
  assert.equal(p.remaining, 0)
  await assert.rejects(p.complete(req({ prompt: 'third' })), (e: unknown) => e instanceof ProviderError && e.kind === 'other' && /script exhausted/.test(e.message))
  assert.deepEqual(p.calls.map((c) => c.prompt), ['first', 'second', 'third'])
})

test('fake: cost is estimated from pricing when no provider cost is scripted', async () => {
  const p = new FakeProvider({ pricing: { inPerMTok: 2, outPerMTok: 10 }, script: [{ usage: { input: 500_000, output: 100_000 } }, { usage: { input: 1 }, costUsd: 0.25 }] })
  const a = await p.complete(req())
  assert.equal(a.end.costUsd, 2)
  assert.equal(a.end.costSource, 'estimated')
  const b = await p.complete(req())
  assert.equal(b.end.costUsd, 0.25)
  assert.equal(b.end.costSource, 'provider')
})

test('fake: injected 429 rate_limit carries resetsAt; 401 auth error', async () => {
  const resetsAt = 1_800_000_000
  const p = new FakeProvider({
    script: [{ error: { kind: 'rate_limit', message: 'HTTP 429', resetsAt } }, { error: { kind: 'auth', message: 'HTTP 401' } }, { error: { kind: 'billing' } }, { text: 'after' }],
  })
  await assert.rejects(p.complete(req()), (e: unknown) => e instanceof ProviderError && e.kind === 'rate_limit' && e.resetsAt === resetsAt && e.message === 'HTTP 429')
  await assert.rejects(p.complete(req()), (e: unknown) => e instanceof ProviderError && e.kind === 'auth' && e.resetsAt === undefined && /401/.test(e.message))
  await assert.rejects(p.complete(req()), (e: unknown) => e instanceof ProviderError && e.kind === 'billing' && e.message === 'billing')
  // A failed step is consumed; the script continues with the next step.
  assert.equal((await p.complete(req())).text, 'after')
})

test('fake: already-aborted signal fails fast without consuming a step', async () => {
  const p = new FakeProvider({ script: [{ text: 'kept' }] })
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(p.complete(req({ signal: ac.signal })), (e: unknown) => e instanceof ProviderError && e.kind === 'aborted')
  assert.equal(p.remaining, 1)
  assert.equal(p.calls.length, 1)
})

test('fake: abort during delay cancels with ProviderError(aborted)', async () => {
  const p = new FakeProvider({ script: [{ text: 'late', delayMs: 10_000 }] })
  const ac = new AbortController()
  const t0 = Date.now()
  const pr = p.complete(req({ signal: ac.signal }))
  setTimeout(() => ac.abort(), 10)
  await assert.rejects(pr, (e: unknown) => e instanceof ProviderError && e.kind === 'aborted')
  assert.ok(Date.now() - t0 < 5_000, 'abort must not wait for the full delay')
})

test('fake: delayed step completes when not aborted', async () => {
  const p = new FakeProvider({ script: [{ text: 'slow', delayMs: 20 }] })
  const r = await p.complete(req())
  assert.equal(r.text, 'slow')
  assert.ok(r.end.durationMs >= 15)
})

test('fake: listModels returns a copy; capabilities default false and can be overridden', async () => {
  const models = [{ id: 'm1', provider: 'fake', fetchedAt: '2026-01-01T00:00:00.000Z' }]
  const p = new FakeProvider({ models, capabilities: { webSearch: true } })
  const got = await p.listModels()
  assert.deepEqual(got, models)
  got.pop()
  assert.equal((await p.listModels()).length, 1)
  assert.deepEqual(p.capabilities, { webSearch: true, promptCache: false, streamingInputPriority: false, subscriptionQuota: false })
  const ac = new AbortController()
  ac.abort()
  await assert.rejects(p.listModels(ac.signal), (e: unknown) => e instanceof ProviderError && e.kind === 'aborted')
})

test('fake: plugin manifest and factory id/kind mapping', () => {
  assert.equal(fakeProviderPlugin.manifest.id, 'fake')
  assert.equal(fakeProviderPlugin.manifest.kind, 'provider')
  assert.equal(fakeProviderPlugin.manifest.apiVersion, PLUGIN_API_VERSION)
  const a = fakeProviderPlugin.create({ id: 'fake:openai', kind: 'openai', adapter: 'fake' })
  assert.equal(a.id, 'fake:openai')
  assert.equal(a.kind, 'openai')
  const b = fakeProviderPlugin.create({ id: 'my-local', kind: 'ollama', adapter: 'fake' })
  assert.equal(b.id, 'fake:ollama')
  assert.equal(b.kind, 'ollama')
  assert.ok(a instanceof FakeProvider && b instanceof FakeProvider)
  assert.notEqual(a, fakeProviderPlugin.create({ id: 'fake:openai', kind: 'openai', adapter: 'fake' }))
})

// ---------------------------------------------------------------------------------------------
// roles
// ---------------------------------------------------------------------------------------------

const CLAUDE_LOGIN = { kind: 'anthropic' as const, adapter: 'claude-agent' as const, auth: 'claude-login' as const, subscriptionLogin: { acceptedRisk: true } }

test('roles: English roles only; advisor follows player, researcher follows advisor, summarizer follows player', () => {
  const r = resolveRoles({ providers: { anthropic: CLAUDE_LOGIN }, roles: { player: { provider: 'anthropic', model: ' claude-haiku-5-5 ', effort: 'low' }, advisor: { provider: 'anthropic', model: 'claude-sonnet-x', effort: 'high' } } })
  assert.equal(r.player.model, 'claude-haiku-5-5')
  assert.equal(r.player.effort, 'low')
  assert.equal(r.player.source, 'roles')
  assert.deepEqual(r.player.provider, { ...CLAUDE_LOGIN, id: 'anthropic' })
  assert.equal(r.advisor.model, 'claude-sonnet-x')
  assert.equal(r.advisor.effort, 'high')
  assert.equal(r.researcher.source, 'advisor')
  assert.equal(r.researcher.model, 'claude-sonnet-x')
  assert.equal(r.summarizer.source, 'player')
  assert.equal(r.summarizer.model, 'claude-haiku-5-5')
  // Followers get their own provider object (mutation does not leak back).
  assert.notEqual(r.researcher.provider, r.advisor.provider)
  assert.deepEqual(r.researcher.provider, r.advisor.provider)
  assert.deepEqual(Object.keys(r).sort(), [...ROLES].sort())
  const only = resolveRoles({ roles: { player: { provider: 'fake:openai', model: 'p' } } })
  assert.equal(only.advisor.source, 'player')
  assert.equal(only.advisor.model, 'p')
  assert.equal(only.researcher.source, 'advisor')
})

test('roles: roles.player is required; old Turkish-keyed fields are not read', () => {
  assert.throws(() => resolveRoles({}), (e: unknown) => e instanceof RolesError && /roles\.player/.test(e.message))
  assert.throws(() => resolveRoles({ model: 'h', danisman: { model: 'x' } } as never), RolesError)
})

test('roles: explicit roles/providers config', () => {
  const r = resolveRoles({
    providers: {
      openai: { kind: 'openai', adapter: 'openai-compatible', baseUrl: 'https://example.invalid/v1', apiKeyEnv: 'OPENAI_API_KEY' },
      anthropic: { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' },
    },
    roles: {
      player: { provider: 'openai', model: 'auto', autoUpgrade: false },
      advisor: { provider: 'anthropic', model: ' claude-sonnet-5-5 ', effort: 'medium' },
      summarizer: { provider: 'openai', model: '' },
    },
  })
  assert.equal(r.player.source, 'roles')
  assert.equal(r.player.model, 'auto')
  assert.equal(r.player.autoUpgrade, false)
  assert.equal(r.player.provider.id, 'openai')
  assert.equal(r.player.provider.adapter, 'openai-compatible')
  assert.equal(r.player.provider.apiKeyEnv, 'OPENAI_API_KEY')
  assert.equal(r.advisor.model, 'claude-sonnet-5-5')
  assert.equal(r.advisor.provider.auth, 'api-key')
  assert.equal(r.researcher.source, 'advisor')
  assert.equal(r.researcher.provider.id, 'anthropic')
  assert.equal(r.summarizer.source, 'roles')
  assert.equal(r.summarizer.model, 'auto', 'empty model → auto')
})

test('roles: explicit player + explicit advisor on different providers', () => {
  const b = resolveRoles({ roles: { player: { provider: 'fake:openai', model: 'haiku' }, advisor: { provider: 'fake:anthropic', model: 'sonnet' } } })
  assert.equal(b.player.provider.id, 'fake:openai')
  assert.equal(b.advisor.provider.id, 'fake:anthropic')
  assert.equal(b.researcher.provider.id, 'fake:anthropic')
  assert.equal(b.summarizer.provider.id, 'fake:openai')
})

test('roles: resolveProvider precedence and unknown id error', () => {
  // No implicit claude-login default: 'anthropic' must be defined like any other provider.
  assert.throws(() => resolveProvider('anthropic'), (e: unknown) => e instanceof RolesError && /known: none/.test(e.message))
  assert.deepEqual(resolveProvider('fake'), { kind: 'custom', adapter: 'fake', id: 'fake' })
  assert.deepEqual(resolveProvider('fake:openai'), { kind: 'openai', adapter: 'fake', id: 'fake:openai' })
  const custom = { kind: 'custom' as const, adapter: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:1/v1' }
  assert.deepEqual(resolveProvider('mine', { mine: custom }), { ...custom, id: 'mine' })
  assert.throws(() => resolveProvider('nope', { mine: custom }), (e: unknown) => e instanceof RolesError && /'nope'/.test(e.message) && /known: mine/.test(e.message))
  assert.throws(() => resolveProvider('fake:bogus'), RolesError)
  // Prototype keys are not treated as configured providers.
  assert.throws(() => resolveProvider('toString'), RolesError)
  assert.throws(() => resolveRoles({ roles: { player: { provider: 'missing', model: 'x' } } }), RolesError)
  // The configured object is not mutated by resolution.
  const cfg = { anthropic: { ...CLAUDE_LOGIN } }
  resolveProvider('anthropic', cfg).auth = 'api-key'
  assert.equal(cfg.anthropic.auth, 'claude-login')
})

test('roles: createRoleProviders builds one instance per provider id via the registry', () => {
  const registry = new Registry<ProviderPlugin>('provider')
  registry.register(fakeProviderPlugin)
  const resolved = resolveRoles({ roles: { player: { provider: 'fake:openai', model: 'p' }, advisor: { provider: 'fake:anthropic', model: 'a' } } })
  const ps = createRoleProviders(resolved, registry)
  assert.equal(ps.player.kind, 'openai')
  assert.equal(ps.advisor.kind, 'anthropic')
  assert.notEqual(ps.player, ps.advisor)
  assert.equal(ps.researcher, ps.advisor, 'researcher shares the advisor provider instance (same id)')
  assert.equal(ps.summarizer, ps.player, 'summarizer shares the player provider instance (same id)')
  // Unregistered adapter → RegistryError listing known ids.
  const legacy = resolveRoles({ providers: { anthropic: CLAUDE_LOGIN }, roles: { player: { provider: 'anthropic', model: 'h' } } })
  assert.throws(() => createRoleProviders(legacy, registry), (e: unknown) => e instanceof RegistryError && /'claude-agent' not registered \(known: fake\)/.test(e.message))
})

// ---------------------------------------------------------------------------------------------
// claude-agent pure helpers (no SDK / network calls)
// ---------------------------------------------------------------------------------------------

test('claude-agent: sonucKullanimi sums modelUsage across models', () => {
  const k = sonucKullanimi(
    {
      total_cost_usd: 0.1234567,
      modelUsage: {
        'claude-a': { inputTokens: 10, outputTokens: 20, cacheReadInputTokens: 30, cacheCreationInputTokens: 40, costUSD: 0.05 },
        'claude-b': { inputTokens: 1, outputTokens: 2, cacheReadInputTokens: 3, cacheCreationInputTokens: 4, costUSD: 0.07 },
      },
    },
    'requested',
  )
  assert.deepEqual(k.usage, { input: 11, output: 22, cacheRead: 33, cacheWrite: 44 })
  assert.equal(k.usd, 0.123457, 'total_cost_usd wins, rounded to 6 decimals')
  assert.equal(k.model, 'claude-a,claude-b')
})

test('claude-agent: sonucKullanimi falls back to modelUsage cost, then usage block', () => {
  const a = sonucKullanimi({ total_cost_usd: 0, modelUsage: { m: { inputTokens: 5, costUSD: 0.02 } } }, 'req')
  assert.equal(a.usd, 0.02)
  assert.deepEqual(a.usage, { input: 5, output: 0, cacheRead: 0, cacheWrite: 0 })
  const b = sonucKullanimi({ usage: { input_tokens: 7, output_tokens: 8, cache_read_input_tokens: 9, cache_creation_input_tokens: 'x' } }, 'req')
  assert.deepEqual(b.usage, { input: 7, output: 8, cacheRead: 9, cacheWrite: 0 })
  assert.equal(b.usd, null)
  assert.equal(b.model, 'req')
  const c = sonucKullanimi(undefined, 'req')
  assert.deepEqual(c, { usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usd: null, model: 'req' })
})

test('claude-agent: hataTuru classifies SDK result errors', () => {
  assert.equal(hataTuru({ subtype: 'error_max_turns', result: 'rate limit' }), 'max_turns')
  assert.equal(hataTuru({ subtype: 'error_during_execution', errors: ['Rate limit exceeded'] }), 'rate_limit')
  assert.equal(hataTuru({ subtype: 'success', is_error: true, result: "You've hit your usage limit" }), 'rate_limit')
  assert.equal(hataTuru({ subtype: 'error_during_execution', errors: ['API Error: 401 Unauthorized'] }), 'auth')
  assert.equal(hataTuru({ subtype: 'success', is_error: true, result: 'Invalid API key · Please run /login' }), 'auth')
  assert.equal(hataTuru({ subtype: 'error_during_execution', errors: ['HTTP 403'] }), 'auth')
  assert.equal(hataTuru({ subtype: 'success', is_error: true, result: 'Credit balance is too low' }), 'billing')
  assert.equal(hataTuru({ subtype: 'error_during_execution', errors: ['boom'] }), 'other')
  assert.equal(hataTuru(undefined), 'other')
  assert.equal(hataTuru({ subtype: 'error_during_execution', errors: ['port 4010 closed'] }), 'other', '401 must match as a word only')
})

test('claude-agent: turnEndFromResult builds a delta TurnEnd with costSource', () => {
  const ok = { subtype: 'success', is_error: false, total_cost_usd: 0.02, duration_ms: 1500, usage: { input_tokens: 100, output_tokens: 10 } }
  const e1 = turnEndFromResult(ok, 'm', { apiCalls: 2, startedAt: 0 })
  assert.deepEqual(e1, { usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.02, costSource: 'provider', model: 'm', apiCalls: 2, durationMs: 1500 })
  assert.equal(turnEndFromResult(ok, 'm', { apiCalls: 1, startedAt: 0, viaGateway: true }).costSource, 'estimated')
  const noCost = turnEndFromResult({ subtype: 'success' }, 'm', { apiCalls: 1, startedAt: 1000, now: 1250 })
  assert.equal(noCost.costUsd, null)
  assert.equal(noCost.costSource, 'unknown')
  assert.equal(noCost.durationMs, 250)
  assert.equal(noCost.error, undefined)
  const err = turnEndFromResult({ subtype: 'error_during_execution', errors: ['429 rate limit'] }, 'm', { apiCalls: 0, startedAt: 0, now: 0 })
  assert.deepEqual(err.error, { kind: 'rate_limit', message: 'sdk_error_during_execution' })
  const isErr = turnEndFromResult({ subtype: 'success', is_error: true, result: 'Invalid API key' }, 'm', { apiCalls: 1, startedAt: 0, now: 0 })
  assert.equal(isErr.error?.kind, 'auth')
  assert.equal(turnEndFromResult({ subtype: 'success' }, 'm', { apiCalls: 1, startedAt: 5000, now: 1000 }).durationMs, 0, 'clock skew → 0')
})

test('claude-agent: CumulativeCost turns cumulative total_cost_usd into deltas; reset/new session', () => {
  const c = new CumulativeCost()
  assert.equal(c.delta(0.1), 0.1)
  assert.ok(Math.abs(c.delta(0.25) - 0.15) < 1e-12)
  assert.equal(c.delta(0.25), 0)
  // Invalid / zero values (crash, startup error) are ignored and do not move the baseline.
  assert.equal(c.delta(undefined), 0)
  assert.equal(c.delta(0), 0)
  assert.equal(c.delta(Number.NaN), 0)
  assert.equal(c.delta(-1), 0)
  assert.ok(Math.abs(c.delta(0.3) - 0.05) < 1e-12)
  // Decrease without reset (new session counter): counted from the start.
  assert.equal(c.delta(0.04), 0.04)
  assert.ok(Math.abs(c.delta(0.06) - 0.02) < 1e-12)
  // Explicit reset: next cumulative value is the whole delta.
  c.reset()
  assert.equal(c.delta(0.5), 0.5)
  // Sum of deltas within one session equals the final cumulative value.
  const d = new CumulativeCost()
  let sum = 0
  for (const v of [0.01, 0.03, 0.03, 0.07, 0.1]) sum += d.delta(v)
  assert.ok(Math.abs(sum - 0.1) < 1e-12)
})

const DUMMY_KEY = 'sk-test-dummy-value-not-a-real-key'
const DUMMY_KEY2 = 'gw-test-dummy-token-not-real'
// Release fix 26 (B1): key / base-URL logins get an isolated CLAUDE_CONFIG_DIR. The tests point it at a temp folder.
const CFG_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-core-cfg-'))
after(() => fs.rmSync(CFG_DIR, { recursive: true, force: true }))

test('claude-agent: authEnv claude-login adds nothing; buildChildEnv strips keys', () => {
  const env = { ANTHROPIC_API_KEY: DUMMY_KEY, MY_KEY: DUMMY_KEY2, PATH: 'x', MCMATE_CLAUDE_CONFIG_DIR: CFG_DIR }
  assert.deepEqual(authEnv({}, env), {})
  assert.deepEqual(authEnv({ auth: 'claude-login' }, env), {})
  assert.deepEqual(authEnv({ auth: 'claude-login', apiKeyEnv: 'MY_KEY' }, env), {})
  const child = buildChildEnv(env, authEnv({ auth: 'claude-login' }, env))
  assert.equal(child.ANTHROPIC_API_KEY, undefined)
  assert.equal(child.ANTHROPIC_AUTH_TOKEN, undefined)
  assert.equal(child.CLAUDE_CONFIG_DIR, undefined, 'subscription login keeps the profile config folder')
  assert.equal(child.PATH, 'x')
})

test('claude-agent: authEnv api-key maps apiKeyEnv to ANTHROPIC_API_KEY', () => {
  const env = { ANTHROPIC_API_KEY: DUMMY_KEY, MY_KEY: `  ${DUMMY_KEY2}  `, MCMATE_CLAUDE_CONFIG_DIR: CFG_DIR }
  assert.deepEqual(authEnv({ auth: 'api-key' }, env), { ANTHROPIC_API_KEY: DUMMY_KEY, CLAUDE_CONFIG_DIR: CFG_DIR })
  assert.deepEqual(authEnv({ auth: 'api-key', apiKeyEnv: 'MY_KEY' }, env), { ANTHROPIC_API_KEY: DUMMY_KEY2, CLAUDE_CONFIG_DIR: CFG_DIR }, 'value trimmed, read from apiKeyEnv')
  // buildChildEnv applies the extra AFTER stripping, so the key reaches the child only in api-key mode.
  const child = buildChildEnv(env, authEnv({ auth: 'api-key', apiKeyEnv: 'MY_KEY' }, env))
  assert.equal(child.ANTHROPIC_API_KEY, DUMMY_KEY2)
  assert.equal(child.CLAUDE_CONFIG_DIR, CFG_DIR)
})

test('claude-agent: authEnv missing key throws auth error without leaking any key value', () => {
  const env = { ANTHROPIC_API_KEY: DUMMY_KEY, EMPTY: '   ' }
  for (const cfg of [{ auth: 'api-key' as const, apiKeyEnv: 'EMPTY' }, { auth: 'api-key' as const, apiKeyEnv: 'MISSING' }, { auth: 'api-key' as const, apiKeyEnv: 'MISSING', baseUrl: 'http://127.0.0.1:9/x' }]) {
    assert.throws(
      () => authEnv(cfg, env),
      (e: unknown) => e instanceof ProviderError && e.kind === 'auth' && e.message.includes(cfg.apiKeyEnv) && !e.message.includes(DUMMY_KEY) && !JSON.stringify(e).includes(DUMMY_KEY),
    )
  }
})

test('claude-agent: authEnv baseUrl gateway sets base URL and token only from the configured key', () => {
  const env = { ANTHROPIC_API_KEY: DUMMY_KEY, GW_KEY: DUMMY_KEY2, MCMATE_CLAUDE_CONFIG_DIR: CFG_DIR }
  assert.deepEqual(authEnv({ baseUrl: 'http://127.0.0.1:9/api', apiKeyEnv: 'GW_KEY' }, env), { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/api', ANTHROPIC_AUTH_TOKEN: DUMMY_KEY2, CLAUDE_CONFIG_DIR: CFG_DIR })
  assert.deepEqual(authEnv({ baseUrl: 'http://127.0.0.1:9/api', auth: 'api-key', apiKeyEnv: 'GW_KEY' }, env), { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/api', ANTHROPIC_AUTH_TOKEN: DUMMY_KEY2, CLAUDE_CONFIG_DIR: CFG_DIR })
  // No apiKeyEnv configured (e.g. a keyless local gateway): the Anthropic key must NOT be sent to a third-party URL.
  assert.deepEqual(authEnv({ baseUrl: 'http://127.0.0.1:9/api' }, env), { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/api', CLAUDE_CONFIG_DIR: CFG_DIR })
  // Explicit api-key auth with no apiKeyEnv uses the default ANTHROPIC_API_KEY name.
  assert.deepEqual(authEnv({ baseUrl: 'http://127.0.0.1:9/api', auth: 'api-key' }, env), { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/api', ANTHROPIC_AUTH_TOKEN: DUMMY_KEY, CLAUDE_CONFIG_DIR: CFG_DIR })
  assert.deepEqual(authEnv({ baseUrl: 'http://127.0.0.1:9/api', apiKeyEnv: 'MISSING' }, env), { ANTHROPIC_BASE_URL: 'http://127.0.0.1:9/api', CLAUDE_CONFIG_DIR: CFG_DIR })
  const child = buildChildEnv(env, authEnv({ baseUrl: 'http://127.0.0.1:9/api', apiKeyEnv: 'GW_KEY' }, env))
  assert.equal(child.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9/api')
  assert.equal(child.ANTHROPIC_AUTH_TOKEN, DUMMY_KEY2)
  assert.equal(child.ANTHROPIC_API_KEY, undefined)
})

function fakeQuery(result: Record<string, unknown>, seen: { options?: any }[]) {
  return ((args: { prompt: unknown; options: any }) => {
    seen.push({ options: args.options })
    return (async function* () {
      yield { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'text', text: 'hello' }] } }
      yield { type: 'assistant', message: { id: 'msg_1', content: [{ type: 'text', text: 'again' }] } }
      yield { type: 'result', ...result }
    })()
  }) as never
}

test('claude-agent: complete() child env follows auth (fake query, no SDK process)', async () => {
  const env = { ANTHROPIC_API_KEY: DUMMY_KEY, MY_KEY: DUMMY_KEY2, PATH: 'x', MCMATE_CLAUDE_CONFIG_DIR: CFG_DIR }
  const ok = { subtype: 'success', is_error: false, result: 'final', total_cost_usd: 0.003, duration_ms: 10, usage: { input_tokens: 3, output_tokens: 4 } }
  const seen: { options?: any }[] = []
  const login = new ClaudeAgentProvider({ auth: 'claude-login', env, queryImpl: fakeQuery(ok, seen) })
  const r = await login.complete(req({ model: 'claude-x' }))
  assert.equal(r.text, 'final')
  assert.equal(r.end.apiCalls, 1, 'same assistant message id counts once')
  assert.equal(r.end.costSource, 'provider')
  assert.equal(seen[0].options.env.ANTHROPIC_API_KEY, undefined)
  assert.equal(seen[0].options.env.CLAUDE_CONFIG_DIR, undefined, 'subscription login: no isolated config folder')
  const apiKey = new ClaudeAgentProvider({ auth: 'api-key', apiKeyEnv: 'MY_KEY', env, queryImpl: fakeQuery(ok, seen) })
  await apiKey.complete(req())
  assert.equal(seen[1].options.env.ANTHROPIC_API_KEY, DUMMY_KEY2)
  assert.equal(seen[1].options.env.CLAUDE_CONFIG_DIR, CFG_DIR)
  const gw = new ClaudeAgentProvider({ baseUrl: 'http://127.0.0.1:9/api', env, queryImpl: fakeQuery(ok, seen) })
  assert.equal((await gw.complete(req())).end.costSource, 'estimated')
  assert.equal(seen[2].options.env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9/api')
  assert.equal(seen[2].options.env.ANTHROPIC_AUTH_TOKEN, undefined)
  assert.equal(seen[2].options.env.ANTHROPIC_API_KEY, undefined)
  assert.equal(seen[2].options.env.CLAUDE_CONFIG_DIR, CFG_DIR)
  // Capabilities: subscription quota only for claude-login without a gateway.
  assert.equal(login.capabilities.subscriptionQuota, true)
  assert.equal(apiKey.capabilities.subscriptionQuota, false)
  assert.equal(gw.capabilities.subscriptionQuota, false)
})

test('claude-agent: complete() error result throws with TurnEnd attached', async () => {
  const seen: { options?: any }[] = []
  const p = new ClaudeAgentProvider({ env: {}, queryImpl: fakeQuery({ subtype: 'error_during_execution', errors: ['API Error: 401'], total_cost_usd: 0.001 }, seen) })
  await assert.rejects(p.complete(req()), (e: any) => e.message === 'sdk_error_during_execution' && e.end?.error?.kind === 'auth' && e.end.costUsd === 0.001)
})

test('claude-agent: anthropicModelList parses /v1/models and skips invalid rows', () => {
  const now = new Date('2026-12-16T00:00:00.000Z')
  const out = anthropicModelList(
    {
      data: [
        { id: 'claude-sonnet-5-5', display_name: 'Claude Sonnet 5.5', created_at: '2026-01-01T00:00:00Z', max_input_tokens: 200000, type: 'model' },
        { id: 'claude-haiku-5-5' },
        { id: 'bad id with spaces' },
        { id: 42 },
        null,
        { id: 'x'.repeat(129) },
        { id: 'claude-x', display_name: 5, max_input_tokens: '1' },
      ],
    },
    'anthropic',
    now,
  )
  assert.deepEqual(out, [
    { id: 'claude-sonnet-5-5', provider: 'anthropic', fetchedAt: now.toISOString(), displayName: 'Claude Sonnet 5.5', createdAt: '2026-01-01T00:00:00Z', contextWindow: 200000 },
    { id: 'claude-haiku-5-5', provider: 'anthropic', fetchedAt: now.toISOString() },
    { id: 'claude-x', provider: 'anthropic', fetchedAt: now.toISOString() },
  ])
  assert.deepEqual(anthropicModelList(null), [])
  assert.deepEqual(anthropicModelList({}), [])
  assert.deepEqual(anthropicModelList({ data: 'x' }), [])
  assert.equal(anthropicModelList({ data: [{ id: 'm' }] }, 'gateway')[0].provider, 'gateway')
})

function fakeFetch(status: number, body: unknown, headers: Record<string, string> = {}, seen: { url: string; init: any }[] = []) {
  return (async (url: string, init: any) => {
    seen.push({ url, init })
    return new Response(JSON.stringify(body), { status, headers })
  }) as never
}

test('claude-agent: listModels uses the key only in the request header (fake fetch)', async () => {
  const env = { MY_KEY: DUMMY_KEY }
  // claude-login and gateway never list (and never touch fetch).
  const never = (async () => {
    throw new Error('fetch must not be called')
  }) as never
  assert.deepEqual(await new ClaudeAgentProvider({ env, fetchImpl: never }).listModels(), [])
  assert.deepEqual(await new ClaudeAgentProvider({ auth: 'api-key', baseUrl: 'http://127.0.0.1:9', env, fetchImpl: never }).listModels(), [])
  const seen: { url: string; init: any }[] = []
  const p = new ClaudeAgentProvider({ auth: 'api-key', apiKeyEnv: 'MY_KEY', env, fetchImpl: fakeFetch(200, { data: [{ id: 'claude-a' }] }, {}, seen) })
  const models = await p.listModels()
  assert.equal(models.length, 1)
  assert.equal(models[0].provider, 'anthropic')
  assert.equal(seen[0].url, ANTHROPIC_MODELS_URL)
  assert.equal(seen[0].init.headers['x-api-key'], DUMMY_KEY)
  const noKey = (e: unknown) => e instanceof ProviderError && !e.message.includes(DUMMY_KEY)
  await assert.rejects(new ClaudeAgentProvider({ auth: 'api-key', apiKeyEnv: 'MISSING', env, fetchImpl: never }).listModels(), (e: unknown) => noKey(e) && (e as ProviderError).kind === 'auth')
  await assert.rejects(new ClaudeAgentProvider({ auth: 'api-key', apiKeyEnv: 'MY_KEY', env, fetchImpl: fakeFetch(401, {}) }).listModels(), (e: unknown) => noKey(e) && (e as ProviderError).kind === 'auth')
  const before = Date.now()
  await assert.rejects(
    new ClaudeAgentProvider({ auth: 'api-key', apiKeyEnv: 'MY_KEY', env, fetchImpl: fakeFetch(429, {}, { 'retry-after': '30' }) }).listModels(),
    (e: unknown) => noKey(e) && (e as ProviderError).kind === 'rate_limit' && (e as ProviderError).resetsAt! >= before + 30_000,
  )
  await assert.rejects(new ClaudeAgentProvider({ auth: 'api-key', apiKeyEnv: 'MY_KEY', env, fetchImpl: fakeFetch(500, {}) }).listModels(), (e: unknown) => noKey(e) && (e as ProviderError).kind === 'other')
})

test('claude-agent: plugin manifest and created provider kind', () => {
  assert.equal(claudeAgentProviderPlugin.manifest.id, 'claude-agent')
  assert.equal(claudeAgentProviderPlugin.manifest.kind, 'provider')
  // claude-login is a subscription login: explicit configs must opt in (TASARIM §20.B).
  const p = claudeAgentProviderPlugin.create({ id: 'anthropic', kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true } })
  assert.equal(p.id, 'claude-agent')
  assert.equal(p.kind, 'anthropic')
  assert.equal(p.capabilities.webSearch, true)
})
