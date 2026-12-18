// Görev 12 B1-B: model discovery tests (HTTP limits, error classification, per-provider parsers).
// No real network: every request goes through a fake fetch; fixtures are small JSON files read from src/.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import {
  DiscoveryError,
  MODEL_DISCOVERY_MAX_MODEL_ID_LENGTH,
  extractEnvelopeRows,
  isValidModelId,
  parseRetryAfter,
  providerModelsUrl,
  readBoundedJson,
  requestJson,
  type FetchLike,
} from '../provider/discovery/http.js'
import { listAnthropicModels, parseAnthropicModels } from '../provider/discovery/anthropic.js'
import { listCustomModels, listOpenAiModels, parseOpenAiCompatibleModels } from '../provider/discovery/openai.js'
import { listGeminiModels, parseGeminiModels } from '../provider/discovery/gemini.js'
import { listOpenRouterModels, openRouterPricing, parseOpenRouterModels } from '../provider/discovery/openrouter.js'
import { isLikelyChatModelId, isOpenAiChatModelId, modelMatchKey } from '../provider/discovery/filters.js'
import { ollamaOpenAiBaseUrl } from '../provider/catalog.js'

// dist/test/*.js → ../../src/test/fixtures/models (fixtures are not copied by tsc).
const FIXTURES = new URL('../../src/test/fixtures/models/', import.meta.url)
const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(fileURLToPath(new URL(name, FIXTURES)), 'utf8'))

const NOW = Date.parse('2026-12-16T12:00:00Z')
const FETCHED = new Date(NOW).toISOString()
const SECRET = 'sk-test-not-a-real-key'

const json = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' }, ...init })

interface Call { url: string; headers: Record<string, string> }
function fakeFetch(handler: (url: string, call: Call) => Response | Promise<Response>): FetchLike & { calls: Call[] } {
  const calls: Call[] = []
  const f = (async (input: string, init?: RequestInit) => {
    const headers: Record<string, string> = {}
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v })
    const call = { url: input, headers }
    calls.push(call)
    return handler(input, call)
  }) as FetchLike & { calls: Call[] }
  f.calls = calls
  return f
}

async function rejectsKind(p: Promise<unknown>, kind: string): Promise<DiscoveryError> {
  try {
    await p
  } catch (e) {
    assert.ok(e instanceof DiscoveryError, `expected DiscoveryError, got ${String(e)}`)
    assert.equal(e.kind, kind, e.message)
    return e
  }
  assert.fail(`expected rejection with kind ${kind}`)
}

// --- http limits ------------------------------------------------------------------------------------

test('isValidModelId rejects padded, empty, control-char, oversized and non-string ids', () => {
  assert.equal(isValidModelId('vendor/model-1'), true)
  assert.equal(isValidModelId(' model'), false)
  assert.equal(isValidModelId('model '), false)
  assert.equal(isValidModelId(''), false)
  assert.equal(isValidModelId('bad\nid'), false)
  assert.equal(isValidModelId('bad id'), false)
  assert.equal(isValidModelId('x'.repeat(MODEL_DISCOVERY_MAX_MODEL_ID_LENGTH)), true)
  assert.equal(isValidModelId('x'.repeat(MODEL_DISCOVERY_MAX_MODEL_ID_LENGTH + 1)), false)
  assert.equal(isValidModelId(42), false)
  assert.equal(isValidModelId(null), false)
})

test('readBoundedJson: declared and streamed oversize bodies, invalid JSON', async () => {
  const declared = new Response('{"data":[]}', { headers: { 'content-length': '999999' } })
  assert.deepEqual(await readBoundedJson(declared, 100), { ok: false, reason: 'response_too_large' })

  const chunk = new TextEncoder().encode('{"data":[' + '"x",'.repeat(50))
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { controller.enqueue(chunk) }, // endless stream, no content-length
  })
  assert.deepEqual(await readBoundedJson(new Response(stream), 1_000), { ok: false, reason: 'response_too_large' })

  assert.deepEqual(await readBoundedJson(new Response('{not json'), 1_000), { ok: false, reason: 'invalid_json' })
  assert.deepEqual(await readBoundedJson(new Response('{"a":1}'), 1_000), { ok: true, value: { a: 1 } })
})

test('requestJson classifies 401/403 as auth, 429 as rate_limit with Retry-After, others', async () => {
  const at = (status: number, headers: Record<string, string> = {}) => fakeFetch(() => new Response('{}', { status, headers }))
  for (const status of [401, 403]) {
    const e = await rejectsKind(requestJson('https://api.example.test/v1/models?key=SECRETQ', { fetch: at(status) }), 'auth')
    assert.equal(e.status, status)
    assert.ok(!e.message.includes('SECRETQ'), 'query string must not leak into messages')
  }
  const r1 = await rejectsKind(requestJson('https://api.example.test/v1/models', { fetch: at(429, { 'retry-after': '7' }) }), 'rate_limit')
  assert.equal(r1.retryAfterMs, 7_000)
  const r2 = await rejectsKind(requestJson('https://api.example.test/v1/models', { fetch: at(429) }), 'rate_limit')
  assert.equal(r2.retryAfterMs, undefined)
  await rejectsKind(requestJson('https://api.example.test/v1/models', { fetch: at(500) }), 'http')
  await rejectsKind(requestJson('https://api.example.test/v1/models', { fetch: at(302, { location: 'https://elsewhere.test' }) }), 'redirect')
  await rejectsKind(requestJson('https://api.example.test/v1/models', { fetch: fakeFetch(() => { throw new TypeError('ECONNREFUSED') }) }), 'network')
  await rejectsKind(requestJson('https://api.example.test/v1/models', { fetch: fakeFetch(() => new Response('x'.repeat(200))), maxBytes: 50 }), 'too_large')
  await rejectsKind(requestJson('https://api.example.test/v1/models', { fetch: fakeFetch(() => new Response('<html>')) }), 'invalid_json')
})

test('parseRetryAfter: seconds, HTTP date, invalid, 1 h cap', () => {
  assert.equal(parseRetryAfter('3', NOW), 3_000)
  assert.equal(parseRetryAfter('1.5', NOW), 1_500)
  assert.equal(parseRetryAfter(new Date(NOW + 10_000).toUTCString(), NOW), 10_000)
  assert.equal(parseRetryAfter(new Date(NOW - 10_000).toUTCString(), NOW), 0)
  assert.equal(parseRetryAfter('soon', NOW), undefined)
  assert.equal(parseRetryAfter(null, NOW), undefined)
  assert.equal(parseRetryAfter('99999', NOW), 3_600_000)
})

test('extractEnvelopeRows enforces shape and row count', () => {
  assert.deepEqual(extractEnvelopeRows({ data: [1, 2] }, ['data']), [1, 2])
  assert.deepEqual(extractEnvelopeRows({ models: [3] }, ['data', 'models']), [3])
  assert.throws(() => extractEnvelopeRows([1], ['data']), /JSON/)
  assert.throws(() => extractEnvelopeRows({ data: 'x' }, ['data']), (e: unknown) => e instanceof DiscoveryError && e.kind === 'invalid_shape')
  assert.throws(() => extractEnvelopeRows({ data: [1, 2, 3] }, ['data'], 2), (e: unknown) => e instanceof DiscoveryError && e.kind === 'invalid_shape')
})

test('providerModelsUrl and Ollama-style base URLs', () => {
  assert.equal(providerModelsUrl('https://api.example.test/v1'), 'https://api.example.test/v1/models')
  assert.equal(providerModelsUrl('https://api.example.test/v1/'), 'https://api.example.test/v1/models')
  assert.equal(providerModelsUrl('https://api.example.test/v1/models'), 'https://api.example.test/v1/models')
  assert.equal(providerModelsUrl('http://localhost:11434/v1'), 'http://localhost:11434/v1/models')
  assert.equal(ollamaOpenAiBaseUrl('http://localhost:11434'), 'http://localhost:11434/v1')
  assert.equal(ollamaOpenAiBaseUrl('http://localhost:11434/'), 'http://localhost:11434/v1')
  assert.equal(ollamaOpenAiBaseUrl('http://gpu-box:11434/v1/'), 'http://gpu-box:11434/v1')
  assert.equal(ollamaOpenAiBaseUrl(undefined), 'http://localhost:11434/v1')
})

test('filters: chat model detection and match key', () => {
  assert.equal(isOpenAiChatModelId('gpt-q-6'), true)
  assert.equal(isOpenAiChatModelId('text-embedding-3-small'), false)
  assert.equal(isOpenAiChatModelId('whisper-1'), false)
  assert.equal(isOpenAiChatModelId('ft:gpt-q-6-mini:org::id'), true)
  assert.equal(isLikelyChatModelId('nomic-embed-text:latest'), false)
  assert.equal(isLikelyChatModelId('vendor/rerank-2'), false)
  assert.equal(isLikelyChatModelId('llamaq:8b'), true)
  assert.equal(modelMatchKey('vendor/Acme-Swift-5.5'), 'acme-swift-5-5')
})

// --- anthropic --------------------------------------------------------------------------------------

test('anthropic parser: display name, limits, created_at, thinking/structured capabilities, invalid rows skipped', () => {
  const { models, hasMore } = parseAnthropicModels(fixture('anthropic-models.json'), 'anthropic', FETCHED)
  assert.equal(hasMore, false)
  assert.deepEqual(models.map(m => m.id), ['acme-swift-5-5', 'acme-deep-5-1'])
  const [swift, deep] = models
  assert.equal(swift!.displayName, 'Acme Swift 5.5')
  assert.equal(swift!.contextWindow, 200_000)
  assert.equal(swift!.maxOutput, 64_000)
  assert.equal(swift!.createdAt, '2026-09-01T00:00:00.000Z')
  assert.equal(swift!.reasoning, true)
  assert.equal(swift!.structuredOutput, true)
  assert.equal(swift!.toolCalling, null, 'the list has no tool-use leaf: unknown until enriched')
  assert.equal(deep!.reasoning, true, 'nested thinking.types.*.supported counts')
  assert.equal(deep!.structuredOutput, false)
  assert.equal(swift!.fetchedAt, FETCHED)
})

test('anthropic lister: x-api-key + version headers, after_id paging, key required', async () => {
  const page1 = { data: [{ id: 'acme-a-1' }], has_more: true, last_id: 'acme-a-1' }
  const page2 = { data: [{ id: 'acme-b-1' }, { id: 'acme-a-1' }], has_more: false, last_id: 'acme-b-1' }
  const f = fakeFetch(url => json(url.includes('after_id=acme-a-1') ? page2 : page1))
  const models = await listAnthropicModels({ apiKey: SECRET, fetch: f, now: () => NOW })
  assert.deepEqual(models.map(m => m.id), ['acme-a-1', 'acme-b-1'])
  assert.equal(f.calls.length, 2)
  assert.match(f.calls[0]!.url, /^https:\/\/api\.anthropic\.com\/v1\/models\?limit=1000$/)
  assert.equal(f.calls[0]!.headers['x-api-key'], SECRET)
  assert.ok(f.calls[0]!.headers['anthropic-version'])
  await rejectsKind(listAnthropicModels({ fetch: f }), 'config')
  assert.equal(f.calls.length, 2, 'no request without a key (subscription login never lists)')
})

// --- openai / compatible ----------------------------------------------------------------------------

test('openai parser: non-chat models filtered, duplicates removed, fine-tunes kept, shutdown → deprecated', async () => {
  const f = fakeFetch(() => json(fixture('openai-models.json')))
  const models = await listOpenAiModels({ apiKey: SECRET, fetch: f, now: () => NOW })
  assert.deepEqual(models.map(m => m.id), ['gpt-q-6', 'gpt-q-6-mini', 'ft:gpt-q-6-mini:acme-org::abc123', 'gpt-q-5'])
  assert.equal(f.calls[0]!.url, 'https://api.openai.com/v1/models')
  assert.equal(f.calls[0]!.headers.authorization, `Bearer ${SECRET}`)
  const q6 = models[0]!
  assert.equal(q6.createdAt, new Date(1780000000 * 1000).toISOString())
  assert.equal(q6.toolCalling, null)
  assert.equal(q6.provider, 'openai')
  assert.equal(models.find(m => m.id === 'gpt-q-5')!.deprecated, true)
  await rejectsKind(listOpenAiModels({ fetch: f }), 'config')
})

test('openai-compatible parser reads capability hints from rich rows', () => {
  const models = parseOpenAiCompatibleModels({
    data: [
      { id: 'local-a', context_length: 131072, supports_tools: true, supports_reasoning: false },
      { id: 'local-b', metadata: { limits: { max_context_length: 32768 }, capabilities: { function_calling: true } } },
      { id: 'local-c', supports_tools: false },
    ],
  }, { provider: 'lab', fetchedAt: FETCHED })
  assert.deepEqual(models.map(m => [m.id, m.contextWindow, m.toolCalling, m.reasoning]), [
    ['local-a', 131072, true, false],
    ['local-b', 32768, true, null],
    ['local-c', undefined, false, null],
  ])
})

test('custom lister with an Ollama-style base URL: optional key, embeddings filtered', async () => {
  const f = fakeFetch(() => json(fixture('ollama-models.json')))
  const models = await listCustomModels({ baseUrl: 'http://localhost:11434/v1/', provider: 'ollama', fetch: f, now: () => NOW })
  assert.equal(f.calls[0]!.url, 'http://localhost:11434/v1/models')
  assert.equal(f.calls[0]!.headers.authorization, undefined)
  assert.deepEqual(models.map(m => [m.id, m.provider]), [['llamaq:8b', 'ollama']])
  await rejectsKind(listCustomModels({ fetch: f }), 'config')
})

// --- gemini -----------------------------------------------------------------------------------------

test('gemini parser: generateContent only, models/ prefix stripped, non-chat SKUs filtered', () => {
  const { models, nextPageToken } = parseGeminiModels(fixture('gemini-page1.json'), 'gemini', FETCHED)
  assert.equal(nextPageToken, 'tok-2')
  assert.deepEqual(models.map(m => m.id), ['gem-3-flash'])
  const flash = models[0]!
  assert.equal(flash.displayName, 'Gem 3 Flash')
  assert.equal(flash.contextWindow, 1_048_576)
  assert.equal(flash.maxOutput, 65_536)
  assert.equal(flash.reasoning, true)
  assert.equal(flash.toolCalling, null)
})

test('gemini lister follows nextPageToken, de-duplicates across pages, uses the native endpoint', async () => {
  const f = fakeFetch(url => json(fixture(url.includes('pageToken=tok-2') ? 'gemini-page2.json' : 'gemini-page1.json')))
  const models = await listGeminiModels({
    apiKey: SECRET,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
    fetch: f,
    now: () => NOW,
  })
  assert.equal(f.calls.length, 2)
  assert.equal(f.calls[0]!.url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000')
  assert.equal(f.calls[1]!.url, 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000&pageToken=tok-2')
  assert.equal(f.calls[0]!.headers['x-goog-api-key'], SECRET)
  assert.ok(!f.calls[0]!.url.includes(SECRET), 'key goes in a header, not the URL')
  assert.deepEqual(models.map(m => m.id), ['gem-3-flash', 'gem-3-pro'])
  assert.equal(models[0]!.displayName, 'Gem 3 Flash', 'first page wins for duplicates')
})

test('gemini lister stops when the token repeats (no endless paging)', async () => {
  const f = fakeFetch(() => json({ models: [], nextPageToken: 'same' }))
  await listGeminiModels({ apiKey: SECRET, fetch: f })
  assert.equal(f.calls.length, 2)
})

// --- openrouter -------------------------------------------------------------------------------------

test('openrouter pricing: USD per token → USD per million tokens', () => {
  assert.deepEqual(openRouterPricing({ prompt: '0.0000001', completion: '0.0000004', input_cache_read: '0.00000001' }), {
    inPerMTok: 0.1,
    outPerMTok: 0.4,
    cacheReadPerMTok: 0.01,
  })
  assert.deepEqual(openRouterPricing({ prompt: '0.000003', completion: '0.000015', input_cache_write: '0.00000375' }), {
    inPerMTok: 3,
    outPerMTok: 15,
    cacheWritePerMTok: 3.75,
  })
  assert.equal(openRouterPricing({ prompt: '-1', completion: '-1' }), null)
  assert.equal(openRouterPricing({ prompt: '0.000001' }), null)
  assert.equal(openRouterPricing(undefined), null)
})

test('openrouter parser: tools/reasoning from supported_parameters, image-only filtered, expiration → deprecated', async () => {
  const f = fakeFetch(() => json(fixture('openrouter-models.json')))
  const models = await listOpenRouterModels({ fetch: f, now: () => NOW })
  assert.equal(f.calls[0]!.url, 'https://openrouter.ai/api/v1/models')
  assert.deepEqual(models.map(m => m.id), ['acme/swift-2', 'acme/swift-2:free', 'acme/old-1', 'acme/router'])
  const swift = models[0]!
  assert.equal(swift.toolCalling, true)
  assert.equal(swift.reasoning, true)
  assert.equal(swift.structuredOutput, true)
  assert.equal(swift.contextWindow, 262_144)
  assert.equal(swift.maxOutput, 32_768)
  assert.deepEqual(swift.pricing, { inPerMTok: 0.1, outPerMTok: 0.4, cacheReadPerMTok: 0.01 })
  const old = models.find(m => m.id === 'acme/old-1')!
  assert.equal(old.deprecated, true)
  assert.equal(old.toolCalling, false)
  assert.equal(models.find(m => m.id === 'acme/router')!.pricing, null)
  assert.equal(models.find(m => m.id === 'acme/router')!.toolCalling, null)
  // Direct parse works the same.
  assert.equal(parseOpenRouterModels(fixture('openrouter-models.json'), 'or', FETCHED)[0]!.provider, 'or')
})
