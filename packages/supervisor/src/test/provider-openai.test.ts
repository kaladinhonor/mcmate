// Task 12 Stage B: openai-compatible adapter end to end over real HTTP against a local fake server
// (127.0.0.1, random port). complete() only: the SDK-free player loop was removed in G22. No real network, no real keys.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createProviderRegistry } from '../provider/builtin.js'
import { FakeProvider } from '../provider/fake.js'
import { OpenAiCompatibleProvider, sanitizeSchema, type OpenAiCompatibleOptions } from '../provider/openai-compatible/index.js'
import { createRoleProviders, resolveRoles } from '../provider/roles.js'
import { ProviderError } from '../provider/types.js'
import { FakeOpenAiServer } from './fixtures/fake-openai-server.js'

const KEY = 'sk-test-SECRETKEY0123456789abcdefXYZ'
const ENV = { MCMATE_TEST_OAI_KEY: KEY }

async function withServer(fn: (s: FakeOpenAiServer) => Promise<void>): Promise<void> {
  const s = await new FakeOpenAiServer().start()
  try {
    await fn(s)
  } finally {
    await s.stop()
  }
}

function provider(s: FakeOpenAiServer, o: Partial<OpenAiCompatibleOptions> = {}): OpenAiCompatibleProvider {
  return new OpenAiCompatibleProvider({ id: 'test', kind: 'openai', baseUrl: s.baseUrl, apiKeyEnv: 'MCMATE_TEST_OAI_KEY', env: ENV, retry: { baseDelayMs: 5, maxDelayMs: 5_000 }, random: () => 0.5, ...o })
}

const signal = () => new AbortController().signal

// ---------------------------------------------------------------------------------------------
// complete()
// ---------------------------------------------------------------------------------------------

test('openai-compatible complete(): text, usage delta, request shape, bearer key', async () => {
  await withServer(async (s) => {
    s.push({ text: 'hello there', model: 'gpt-test-2026', usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 20 } } })
    const r = await provider(s).complete({ system: 'sys', prompt: 'hi', model: 'gpt-test', signal: signal() })
    assert.equal(r.text, 'hello there')
    assert.deepEqual(r.end.usage, { input: 100, output: 30, cacheRead: 20, cacheWrite: 0 })
    assert.equal(r.end.model, 'gpt-test-2026')
    assert.equal(r.end.apiCalls, 1)
    assert.equal(r.end.costSource, 'unknown')
    assert.equal(r.end.costUsd, null)
    const req = s.requests[0]!
    assert.equal(req.method, 'POST')
    assert.equal(req.url, '/v1/chat/completions')
    assert.equal(req.headers.authorization, `Bearer ${KEY}`)
    assert.equal(req.body.model, 'gpt-test')
    assert.equal(req.body.stream, false)
    assert.deepEqual(req.body.messages, [
      { role: 'system', content: 'sys' },
      { role: 'user', content: 'hi' },
    ])
    assert.equal(req.body.tools, undefined)
  })
})

test('openai-compatible complete(): cost sources provider / estimated / unknown / forced unknown', async () => {
  await withServer(async (s) => {
    const pricing = { inPerMTok: 1, outPerMTok: 4, cacheReadPerMTok: 0.1 }
    // provider-reported (OpenRouter usage.cost) wins over the estimate
    s.push({ text: 'a', usage: { prompt_tokens: 1000, completion_tokens: 100, cost: 0.0123 } })
    const a = await provider(s, { kind: 'openrouter', pricingFor: () => pricing }).complete({ system: '', prompt: 'p', model: 'm', signal: signal() })
    assert.equal(a.end.costSource, 'provider')
    assert.equal(a.end.costUsd, 0.0123)
    assert.deepEqual(s.requests[0]!.body.usage, { include: true }, 'openrouter asks for usage accounting')
    assert.equal(s.requests[0]!.body.messages.length, 1, 'empty system prompt is not sent')
    // estimated from catalog pricing
    s.push({ text: 'b', usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 500 } } })
    const b = await provider(s, { pricingFor: () => pricing }).complete({ system: 's', prompt: 'p', model: 'm', signal: signal() })
    assert.equal(b.end.costSource, 'estimated')
    assert.equal(b.end.costUsd, Number(((500 * 1 + 100 * 4 + 500 * 0.1) / 1e6).toFixed(6)))
    // unknown: no pricing, no provider cost
    s.push({ text: 'c' })
    const c = await provider(s).complete({ system: 's', prompt: 'p', model: 'm', signal: signal() })
    assert.equal(c.end.costSource, 'unknown')
    // costMode unknown (flat-rate subscription preset): even a reported cost is ignored
    s.push({ text: 'd', usage: { prompt_tokens: 10, completion_tokens: 1, cost: 0.5 } })
    const d = await provider(s, { costMode: 'unknown', pricingFor: () => pricing }).complete({ system: 's', prompt: 'p', model: 'm', signal: signal() })
    assert.equal(d.end.costSource, 'unknown')
    assert.equal(d.end.costUsd, null)
  })
})

test('openai-compatible complete(): json_schema response_format vs. system-prompt fallback; tools rejected', async () => {
  await withServer(async (s) => {
    const schema = { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { plan: { type: 'string' } }, required: ['plan'] }
    s.push({ text: '{"plan":"x"}' }, { text: '{"plan":"y"}' })
    await provider(s).complete({ system: 's', prompt: 'p', model: 'm', signal: signal(), jsonSchema: schema })
    const rf = s.requests[0]!.body.response_format
    assert.equal(rf.type, 'json_schema')
    assert.equal(rf.json_schema.strict, false)
    assert.equal(rf.json_schema.schema.$schema, undefined)
    await provider(s, { kind: 'custom' }).complete({ system: 's', prompt: 'p', model: 'm', signal: signal(), jsonSchema: schema })
    assert.equal(s.requests[1]!.body.response_format, undefined)
    assert.match(s.requests[1]!.body.messages[0].content, /Respond with JSON only/)
    await assert.rejects(provider(s).complete({ system: 's', prompt: 'p', model: 'm', signal: signal(), tools: { web: true, maxTurns: 1 } }), /not supported/)
  })
})

test('openai-compatible: 429 with Retry-After is retried after the requested wait', async () => {
  await withServer(async (s) => {
    s.push({ status: 429, headers: { 'retry-after': '1' }, body: { error: { message: 'slow down' } } }, { text: 'ok' })
    const retries: Array<{ attempt: number; delayMs: number; kind: string }> = []
    const t0 = Date.now()
    const r = await provider(s).complete({ system: 's', prompt: 'p', model: 'm', signal: signal() }, (x) => retries.push(x))
    assert.equal(r.text, 'ok')
    assert.equal(s.requests.length, 2)
    assert.equal(retries.length, 1)
    assert.equal(retries[0]!.kind, 'rate_limit')
    assert.ok(retries[0]!.delayMs >= 900, `delay honours Retry-After (${retries[0]!.delayMs})`)
    assert.ok(Date.now() - t0 >= 900)
  })
})

test('openai-compatible: long Retry-After is not slept on (rate_limit error with resetsAt); 500 retried up to max', async () => {
  await withServer(async (s) => {
    s.push({ status: 429, headers: { 'retry-after': '3600' } })
    const before = Date.now()
    await assert.rejects(provider(s).complete({ system: 's', prompt: 'p', model: 'm', signal: signal() }), (e: unknown) => {
      assert.ok(e instanceof ProviderError)
      assert.equal(e.kind, 'rate_limit')
      assert.ok(e.resetsAt! >= before + 3_600_000 - 1000)
      return true
    })
    assert.equal(s.requests.length, 1)
    s.push({ status: 500 }, { status: 502 }, { status: 503 })
    await assert.rejects(provider(s, { retry: { max: 2, baseDelayMs: 1 } }).complete({ system: 's', prompt: 'p', model: 'm', signal: signal() }), (e: unknown) => e instanceof ProviderError && e.kind === 'other')
    assert.equal(s.requests.length, 4, '1 + 2 retries')
  })
})

test('openai-compatible: 401 is an auth error without retry, the key never appears in errors', async () => {
  await withServer(async (s) => {
    // A hostile/echoing server puts the key into the error body.
    s.push((req) => ({ status: 401, body: { error: { message: `Incorrect API key provided: ${String(req.headers.authorization).slice(7)} (header ${req.headers.authorization})` } } }))
    await assert.rejects(provider(s).complete({ system: 's', prompt: 'p', model: 'm', signal: signal() }), (e: unknown) => {
      assert.ok(e instanceof ProviderError)
      assert.equal(e.kind, 'auth')
      assert.ok(!e.message.includes(KEY), e.message)
      assert.ok(!e.message.includes(KEY.slice(0, 20)), e.message)
      assert.ok(!(e.stack ?? '').includes(KEY))
      return true
    })
    assert.equal(s.requests.length, 1, 'no retry on 401')
    s.push({ status: 403, body: { error: { message: 'forbidden' } } })
    await assert.rejects(provider(s).listModels(), (e: unknown) => e instanceof ProviderError && e.kind === 'auth')
    // Empty key env: auth error before any request, naming the env var but no value.
    const n = s.requests.length
    await assert.rejects(provider(s, { env: {} }).complete({ system: 's', prompt: 'p', model: 'm', signal: signal() }), (e: unknown) => e instanceof ProviderError && e.kind === 'auth' && /MCMATE_TEST_OAI_KEY/.test(e.message))
    assert.equal(s.requests.length, n)
  })
})

test('openai-compatible: abort before/while waiting → aborted', async () => {
  await withServer(async (s) => {
    s.push({ text: 'late', delayMs: 3_000 })
    const ac = new AbortController()
    const p = provider(s).complete({ system: 's', prompt: 'p', model: 'm', signal: ac.signal })
    await s.waitForRequests(1)
    ac.abort()
    await assert.rejects(p, (e: unknown) => e instanceof ProviderError && e.kind === 'aborted')
  })
})

test('openai-compatible listModels(): {baseUrl}/models, modelsUrl override, slug/name ids', async () => {
  await withServer(async (s) => {
    s.push({ body: { data: [{ id: 'gpt-a' }, { id: 'gpt-b' }] } }, { body: { models: [{ slug: 'glm-x' }, { name: 'models/gem-y' }] } })
    const a = await provider(s).listModels()
    assert.deepEqual(a.map((m) => m.id), ['gpt-a', 'gpt-b'])
    assert.equal(a[0]!.provider, 'test')
    assert.equal(s.requests[0]!.url, '/v1/models')
    const b = await provider(s, { modelsUrl: `${s.baseUrl.replace(/\/v1$/, '')}/api/v1/models` }).listModels()
    assert.deepEqual(b.map((m) => m.id), ['glm-x', 'gem-y'])
    assert.equal(s.requests[1]!.url, '/api/v1/models')
  })
})

// ---------------------------------------------------------------------------------------------
// Schema sanitizer (gemini dialect)
// ---------------------------------------------------------------------------------------------

const SHAPES = {
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  additionalProperties: false,
  properties: {
    when: { type: 'string', format: 'date-time' },
    email: { type: 'string', format: 'email', default: 'a@b.c' },
    mode: { anyOf: [{ type: 'string', enum: ['fast'] }, { type: 'string', enum: ['safe'] }, { type: 'null' }] },
    pos: { $ref: '#/$defs/vec' },
  },
  required: ['when', 'ghost'],
  $defs: { vec: { type: 'object', properties: { x: { type: 'integer' }, y: { type: ['integer', 'null'] } }, additionalProperties: false } },
}

const GEMINI_SHAPES = {
  type: 'object',
  properties: {
    when: { type: 'string', format: 'date-time' },
    email: { type: 'string' },
    mode: { type: 'string', enum: ['fast', 'safe'], nullable: true },
    pos: { type: 'object', properties: { x: { type: 'integer' }, y: { type: 'integer', nullable: true } } },
  },
  required: ['when'],
}

test('schema sanitizer: gemini dialect inlines $ref, drops unsupported keywords, collapses anyOf/nullable', () => {
  assert.deepEqual(sanitizeSchema(SHAPES, 'gemini'), GEMINI_SHAPES)
  // openai dialect: lenient, only meta keywords dropped, $defs kept for $ref.
  const o = sanitizeSchema(SHAPES, 'openai')
  assert.equal(o.$schema, undefined)
  assert.equal((o.properties as any).pos.$ref, '#/$defs/vec')
  assert.ok(o.$defs)
  assert.equal(o.additionalProperties, false)
  // Root without `type` but with properties stays an object with its properties.
  assert.deepEqual(sanitizeSchema({ properties: { a: { type: 'string' } } }, 'openai'), { type: 'object', properties: { a: { type: 'string' } } })
  assert.deepEqual(sanitizeSchema({ properties: { a: { type: 'string', default: 'x' } } }, 'gemini'), { type: 'object', properties: { a: { type: 'string' } } })
  // Non-object root / garbage → empty object schema.
  assert.deepEqual(sanitizeSchema({ type: 'string' }, 'gemini'), { type: 'object', properties: {} })
  assert.deepEqual(sanitizeSchema(null, 'openai'), { type: 'object', properties: {} })
  // Recursive $ref does not loop.
  const rec = { type: 'object', properties: { node: { $ref: '#/$defs/n' } }, $defs: { n: { type: 'object', properties: { child: { $ref: '#/$defs/n' } } } } }
  const g = sanitizeSchema(rec, 'gemini') as any
  assert.equal(g.properties.node.properties.child.type, 'object')
  // Input not mutated.
  assert.equal(SHAPES.additionalProperties, false)
})

// ---------------------------------------------------------------------------------------------
// Registry + mixed pair
// ---------------------------------------------------------------------------------------------

test('registry: openai-compatible plugin is built in; mixed pair player openai-compatible + advisor fake', async () => {
  await withServer(async (s) => {
    const registry = createProviderRegistry()
    assert.equal(registry.require('openai-compatible').manifest.stability, 'experimental')
    const resolved = resolveRoles({
      providers: { local: { kind: 'custom', adapter: 'openai-compatible', baseUrl: s.baseUrl } },
      roles: { player: { provider: 'local', model: 'local-player' }, advisor: { provider: 'fake:anthropic', model: 'sonnet' } },
    })
    const ps = createRoleProviders(resolved, registry)
    assert.ok(ps.player instanceof OpenAiCompatibleProvider)
    assert.equal(ps.summarizer, ps.player)
    assert.ok(ps.advisor instanceof FakeProvider)
    assert.equal(ps.advisor.kind, 'anthropic')
    ;(ps.advisor as FakeProvider).push({ text: 'advice: mine iron', costUsd: 0.002, usage: { input: 50, output: 10 } })

    // The player loop is the Claude Agent SDK (G22): this adapter is complete()-only.
    assert.equal((ps.player as { startAgent?: unknown }).startAgent, undefined)
    s.push({ text: 'played', usage: { prompt_tokens: 10, completion_tokens: 2 } })
    const [played, advice] = await Promise.all([ps.player.complete({ system: 'p', prompt: 'play', model: 'local-player', signal: signal() }), ps.advisor.complete({ system: 'a', prompt: 'b', model: 'sonnet', signal: signal() })])
    assert.equal(played.text, 'played')
    assert.equal(played.end.costSource, 'unknown', 'custom endpoint without pricing')
    assert.equal(advice.text, 'advice: mine iron')
    assert.equal(advice.end.costSource, 'provider')
    assert.equal(s.requests[0]!.headers.authorization, undefined, 'keyless endpoint sends no Authorization header')
    assert.equal(s.requests[0]!.body.model, 'local-player')
  })
})
