// Görev 12 B1-B: model catalog tests (models.dev enrichment, merge, disk cache/TTL/stale fallback,
// per-provider error isolation, role recommendation, pin/autoUpgrade). Fake fetch and clock only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { ModelInfo } from '../provider/model-info.js'
import type { FetchLike } from '../provider/discovery/http.js'
import {
  CATALOG_TTL_MS,
  ModelCatalog,
  compareNewer,
  deriveFamily,
  enrichModel,
  isAliasModelId,
  lookupEnrichment,
  modelsFromEnrichment,
  parseModelsDev,
  recommendModel,
  resolveModelPin,
  scoreModel,
  versionTuple,
  type ProviderSource,
} from '../provider/catalog.js'

const FIXTURES = new URL('../../src/test/fixtures/models/', import.meta.url)
const fixture = (name: string): unknown => JSON.parse(fs.readFileSync(fileURLToPath(new URL(name, FIXTURES)), 'utf8'))
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-catalog-'))

const NOW = Date.parse('2026-12-16T12:00:00Z')
const HOUR = 60 * 60 * 1000
const KEY = 'sk-test-not-a-real-key'

const json = (body: unknown, init: ResponseInit = {}) => new Response(JSON.stringify(body), { status: 200, ...init })

type Route = (url: string) => Response | Promise<Response>
/** Fake fetch with per-host overrides; counts calls per host. */
function network(overrides: Record<string, Route> = {}) {
  const calls: string[] = []
  const routes: Record<string, Route> = {
    'api.anthropic.com': () => json(fixture('anthropic-models.json')),
    'api.openai.com': () => json(fixture('openai-models.json')),
    'openrouter.ai': () => json(fixture('openrouter-models.json')),
    'models.dev': () => json(fixture('models-dev.json')),
    ...overrides,
  }
  const fetch: FetchLike = async (input: string) => {
    const host = new URL(input).host
    calls.push(host)
    const route = routes[host]
    if (!route) throw new TypeError(`unexpected host ${host}`)
    return route(input)
  }
  const count = (host: string) => calls.filter(h => h === host).length
  return { fetch, calls, count, routes }
}

const SOURCES: ProviderSource[] = [
  { name: 'anthropic', kind: 'anthropic', apiKey: KEY },
  { name: 'openai', kind: 'openai', apiKey: KEY },
  { name: 'openrouter', kind: 'openrouter' },
]

function catalog(o: { dir?: string; fetch: FetchLike; clock?: { t: number }; sources?: ProviderSource[]; loadEnrichment?: null }) {
  const clock = o.clock ?? { t: NOW }
  return {
    clock,
    cat: new ModelCatalog({
      sources: o.sources ?? SOURCES,
      fetch: o.fetch,
      now: () => clock.t,
      cachePath: path.join(o.dir ?? tmpDir(), '.runtime', 'models-cache.json'),
      ...(o.loadEnrichment === null ? { loadEnrichment: null } : {}),
    }),
  }
}

const m = (id: string, extra: Partial<ModelInfo> = {}): ModelInfo => ({ id, provider: 'p', fetchedAt: new Date(NOW).toISOString(), ...extra })

// --- models.dev enrichment / merge ------------------------------------------------------------------

test('parseModelsDev: vendor filter, pricing, limits, capabilities, status, 0/0 cost treated as unknown', () => {
  const index = parseModelsDev(fixture('models-dev.json'), ['anthropic', 'openai'])
  assert.deepEqual(Object.keys(index).sort(), ['anthropic', 'openai'])
  const swift = index.anthropic!['acme-swift-5-5']!
  assert.deepEqual(swift.pricing, { inPerMTok: 1, outPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 })
  assert.equal(swift.contextWindow, 200_000)
  assert.equal(swift.maxOutput, 64_000)
  assert.equal(swift.toolCalling, true)
  assert.equal(swift.reasoning, true)
  assert.equal(swift.structuredOutput, true)
  assert.equal(swift.family, 'acme-swift')
  assert.equal(swift.releaseDate, '2026-09-01T00:00:00.000Z')
  assert.equal(swift.textOutput, true)
  assert.equal(index.anthropic!['acme-swift-4-5']!.deprecated, true)
  assert.equal(index.openai!['gpt-q-free']!.pricing, undefined)
  assert.deepEqual(parseModelsDev('nope'), {})
  assert.deepEqual(Object.keys(parseModelsDev(fixture('models-dev.json'))).length, 3)
})

test('lookupEnrichment: exact id, then normalized key (vendor prefix, dots), ambiguous keys skipped', () => {
  const entries = parseModelsDev(fixture('models-dev.json')).anthropic!
  assert.equal(lookupEnrichment(entries, 'acme-swift-5-5')?.id, 'acme-swift-5-5')
  assert.equal(lookupEnrichment(entries, 'anthropic/acme-swift-5.5')?.id, 'acme-swift-5-5')
  assert.equal(lookupEnrichment(entries, 'unknown-model'), undefined)
  const ambiguous = { 'a.1': { id: 'a.1' }, 'a-1': { id: 'a-1' } }
  assert.equal(lookupEnrichment(ambiguous, 'x/A-1'), undefined)
  assert.equal(lookupEnrichment(ambiguous, 'a-1')?.id, 'a-1')
})

test('enrichModel: live values win, enrichment fills unknowns, family derived when missing', () => {
  const entry = parseModelsDev(fixture('models-dev.json')).anthropic!['acme-swift-5-5']
  const live = m('acme-swift-5-5', { contextWindow: 150_000, toolCalling: null, reasoning: false, pricing: null })
  const out = enrichModel(live, entry)
  assert.equal(out.contextWindow, 150_000, 'live context wins')
  assert.equal(out.reasoning, false, 'explicit live false wins')
  assert.equal(out.toolCalling, true, 'unknown filled from models.dev')
  assert.equal(out.pricing!.inPerMTok, 1)
  assert.equal(out.family, 'acme-swift')
  assert.equal(out.createdAt, '2026-09-01T00:00:00.000Z')
  const bare = enrichModel(m('vendor/thing-7-mini-20261001'), undefined)
  assert.equal(bare.family, 'thing-mini')
  assert.equal(bare.toolCalling, undefined)
  const deprecated = enrichModel(m('acme-swift-4-5'), parseModelsDev(fixture('models-dev.json')).anthropic!['acme-swift-4-5'])
  assert.equal(deprecated.deprecated, true)
})

test('family/version heuristics', () => {
  assert.equal(deriveFamily('acme-haiku-5-5'), 'acme-haiku')
  assert.equal(deriveFamily('vendor/Acme-Haiku-6.0'), 'acme-haiku')
  assert.equal(deriveFamily('acme-6-mini'), 'acme-mini')
  assert.equal(deriveFamily('acme-6'), 'acme')
  assert.equal(deriveFamily('acme-6-2026-05-20'), 'acme')
  assert.equal(deriveFamily('acme-70b'), 'acme-70b')
  assert.deepEqual(versionTuple('acme-5-5-20261001'), [5, 5])
  assert.deepEqual(versionTuple('vendor/acme-5.10'), [5, 10])
  assert.ok(compareNewer({ id: 'acme-5-10' }, { id: 'acme-5-9' }) > 0)
  assert.ok(compareNewer({ id: 'acme-5', createdAt: '2026-01-01' }, { id: 'acme-6', createdAt: '2025-01-01' }) > 0, 'dates win over version tokens')
  assert.equal(isAliasModelId('acme-latest'), true)
  assert.equal(isAliasModelId('vendor/acme:free'), true)
  assert.equal(isAliasModelId('ft:acme:org::id'), false)
  assert.equal(isAliasModelId('acme-6'), false)
})

test('modelsFromEnrichment builds a keyless list (text output only)', () => {
  const entries = { ...parseModelsDev(fixture('models-dev.json')).anthropic!, 'painter-1': { id: 'painter-1', textOutput: false } }
  const list = modelsFromEnrichment(entries, 'claude', new Date(NOW).toISOString())
  assert.deepEqual(list.map(x => x.id), ['acme-deep-5-1', 'acme-swift-4-5', 'acme-swift-5-5'])
  assert.ok(list.every(x => x.provider === 'claude'))
  assert.equal(list.find(x => x.id === 'acme-swift-5-5')!.toolCalling, true)
})

// --- catalog: merge, cache, TTL, stale fallback ------------------------------------------------------

test('refresh merges provider lists with enrichment and writes the cache with fetchedAt', async () => {
  const dir = tmpDir()
  const net = network()
  const { cat } = catalog({ dir, fetch: net.fetch })
  const report = await cat.refresh()
  assert.deepEqual(report.providers.map(p => [p.provider, p.outcome, p.stale]), [
    ['anthropic', 'fetched', false],
    ['openai', 'fetched', false],
    ['openrouter', 'fetched', false],
  ])
  assert.equal(report.enrichment.outcome, 'fetched')

  const swift = cat.models({ provider: 'anthropic' }).find(x => x.id === 'acme-swift-5-5')!
  assert.equal(swift.toolCalling, true, 'anthropic list has no tool leaf; models.dev fills it')
  assert.deepEqual(swift.pricing, { inPerMTok: 1, outPerMTok: 5, cacheReadPerMTok: 0.1, cacheWritePerMTok: 1.25 })
  assert.equal(swift.family, 'acme-swift')
  assert.equal(swift.displayName, 'Acme Swift 5.5')
  const mini = cat.models({ provider: 'openai' }).find(x => x.id === 'gpt-q-6-mini')!
  assert.equal(mini.contextWindow, 400_000)
  assert.equal(mini.pricing!.outPerMTok, 0.8)
  const orSwift = cat.models({ provider: 'openrouter' }).find(x => x.id === 'acme/swift-2')!
  assert.equal(orSwift.pricing!.inPerMTok, 0.1, 'openrouter live pricing kept (no openrouter vendor in models.dev fixture)')
  assert.equal(cat.models({ provider: 'openai', includeDeprecated: false }).some(x => x.id === 'gpt-q-5'), false)

  const file = JSON.parse(fs.readFileSync(path.join(dir, '.runtime', 'models-cache.json'), 'utf8'))
  assert.equal(file.version, 1)
  assert.equal(file.providers.anthropic.fetchedAt, new Date(NOW).toISOString())
  assert.equal(file.enrichment.fetchedAt, new Date(NOW).toISOString())
  assert.deepEqual(Object.keys(file.enrichment.vendors).sort(), ['anthropic', 'openai', 'openrouter'])
  assert.deepEqual(file.enrichment.vendors.openrouter, {}, 'vendor unknown to models.dev recorded as empty')
  assert.ok(!('unrelated-vendor' in file.enrichment.vendors), 'only configured vendors are cached')
  assert.ok(!JSON.stringify(file).includes(KEY), 'API keys are never written to the cache')
  assert.deepEqual(cat.status().map(s => s.state), ['fresh', 'fresh', 'fresh'])
})

test('ensureFresh respects the 24 h TTL; a new instance reads the disk cache', async () => {
  const dir = tmpDir()
  const net = network()
  const clock = { t: NOW }
  const { cat } = catalog({ dir, fetch: net.fetch, clock })
  await cat.refresh()
  assert.equal(net.count('api.openai.com'), 1)

  clock.t = NOW + CATALOG_TTL_MS - HOUR
  const second = catalog({ dir, fetch: net.fetch, clock }).cat
  const r = await second.ensureFresh()
  assert.deepEqual(r.providers.map(p => p.outcome), ['fresh', 'fresh', 'fresh'])
  assert.equal(r.enrichment.outcome, 'fresh')
  assert.equal(net.count('api.openai.com'), 1, 'no request inside the TTL')
  assert.ok(second.models({ provider: 'openai' }).length > 0, 'served from disk')

  clock.t = NOW + CATALOG_TTL_MS + 1
  const r2 = await second.ensureFresh()
  assert.deepEqual(r2.providers.map(p => p.outcome), ['fetched', 'fetched', 'fetched'])
  assert.equal(net.count('api.openai.com'), 2)
  assert.equal(net.count('models.dev'), 1, 'enrichment has its own (weekly) TTL')
})

test('stale cache is used when a fetch fails; other providers are isolated', async () => {
  const dir = tmpDir()
  const clock = { t: NOW }
  await catalog({ dir, fetch: network().fetch, clock }).cat.refresh()

  clock.t = NOW + 2 * CATALOG_TTL_MS
  const net = network({
    'api.openai.com': () => new Response('upstream down', { status: 503 }),
    'models.dev': () => { throw new TypeError('offline') },
  })
  const { cat } = catalog({ dir, fetch: net.fetch, clock })
  const r = await cat.refresh()
  const openai = r.providers.find(p => p.provider === 'openai')!
  assert.equal(openai.outcome, 'failed')
  assert.equal(openai.error!.kind, 'http')
  assert.equal(openai.stale, true)
  assert.ok(openai.count > 0, 'stale models still served')
  assert.equal(r.providers.find(p => p.provider === 'anthropic')!.outcome, 'fetched')
  assert.equal(r.enrichment.outcome, 'failed')
  assert.equal(cat.models({ provider: 'openai' }).find(x => x.id === 'gpt-q-6-mini')!.pricing!.inPerMTok, 0.2, 'old enrichment kept')
  const st = cat.status().find(s => s.provider === 'openai')!
  assert.equal(st.state, 'stale')
  assert.equal(st.fetchedAt, new Date(NOW).toISOString())
})

test('429 keeps the cache and honors Retry-After; force refresh ignores the cooldown', async () => {
  const dir = tmpDir()
  const clock = { t: NOW }
  await catalog({ dir, fetch: network().fetch, clock }).cat.refresh()

  clock.t = NOW + CATALOG_TTL_MS + 1
  const net = network({ 'openrouter.ai': () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } }) })
  const { cat } = catalog({ dir, fetch: net.fetch, clock })
  const r = await cat.ensureFresh()
  const or = r.providers.find(p => p.provider === 'openrouter')!
  assert.equal(or.outcome, 'failed')
  assert.equal(or.error!.kind, 'rate_limit')
  assert.equal(or.error!.retryAfterMs, 120_000)
  assert.ok(or.count > 0)
  assert.equal(net.count('openrouter.ai'), 1)

  clock.t += 60_000
  const r2 = await cat.ensureFresh()
  assert.equal(r2.providers.find(p => p.provider === 'openrouter')!.outcome, 'cooldown')
  assert.equal(net.count('openrouter.ai'), 1, 'no request during Retry-After')

  net.routes['openrouter.ai'] = () => json(fixture('openrouter-models.json'))
  clock.t += 61_000
  const r3 = await cat.ensureFresh()
  assert.equal(r3.providers.find(p => p.provider === 'openrouter')!.outcome, 'fetched')

  net.routes['openrouter.ai'] = () => new Response('{}', { status: 429, headers: { 'retry-after': '600' } })
  clock.t += CATALOG_TTL_MS + 1
  await cat.ensureFresh()
  const before = net.count('openrouter.ai')
  await cat.refresh({ force: true })
  assert.equal(net.count('openrouter.ai'), before + 1, 'explicit refresh ignores the cooldown')
})

test('401 is reported as an auth error and that provider is excluded from recommendations', async () => {
  const dir = tmpDir()
  const clock = { t: NOW }
  await catalog({ dir, fetch: network().fetch, clock }).cat.refresh()

  clock.t = NOW + HOUR
  const net = network({ 'api.anthropic.com': () => new Response('{"error":"invalid x-api-key"}', { status: 401 }) })
  const { cat } = catalog({ dir, fetch: net.fetch, clock })
  const r = await cat.refresh()
  const a = r.providers.find(p => p.provider === 'anthropic')!
  assert.equal(a.outcome, 'failed')
  assert.equal(a.error!.kind, 'auth')
  assert.equal(a.error!.status, 401)
  assert.ok(!a.error!.message.includes(KEY))
  assert.equal(cat.status().find(s => s.provider === 'anthropic')!.state, 'auth_error')
  assert.ok(cat.models({ provider: 'anthropic' }).length > 0, 'cached list kept on disk/in memory')
  assert.equal(cat.recommend('advisor', { provider: 'anthropic' }), undefined)
  assert.ok(cat.recommend('advisor'), 'other providers still recommend')
  assert.notEqual(cat.recommend('advisor')!.model.provider, 'anthropic')

  // Auth errors do not set a cooldown: the next ensureFresh after the TTL tries again.
  net.routes['api.anthropic.com'] = () => json(fixture('anthropic-models.json'))
  clock.t = NOW + CATALOG_TTL_MS + 1
  await cat.ensureFresh()
  assert.equal(cat.status().find(s => s.provider === 'anthropic')!.state, 'fresh')
})

test('providers refresh in parallel', { timeout: 5_000 }, async () => {
  let release!: () => void
  const gate = new Promise<void>(r => { release = r })
  const started: string[] = []
  const cat = new ModelCatalog({
    sources: [{ name: 'a', kind: 'custom', baseUrl: 'http://a.test/v1' }, { name: 'b', kind: 'custom', baseUrl: 'http://b.test/v1' }],
    now: () => NOW,
    cachePath: path.join(tmpDir(), 'models-cache.json'),
    loadEnrichment: null,
    listers: {
      custom: async opts => {
        started.push(opts.provider!)
        if (opts.provider === 'a') await gate // 'a' waits until 'b' has started
        else release()
        return [{ id: `${opts.provider}-model-1`, provider: opts.provider!, fetchedAt: new Date(NOW).toISOString() }]
      },
    },
  })
  const r = await cat.refresh()
  assert.deepEqual(started, ['a', 'b'])
  assert.deepEqual(r.providers.map(p => p.outcome), ['fetched', 'fetched'])
  assert.equal(r.enrichment.outcome, 'skipped')
})

test('ollama source uses the OpenAI-compatible list under /v1', async () => {
  const urls: string[] = []
  const fetch: FetchLike = async url => { urls.push(url); return json(fixture('ollama-models.json')) }
  const { cat } = catalog({ fetch, sources: [{ name: 'local', kind: 'ollama', baseUrl: 'http://localhost:11434' }] })
  const r = await cat.refresh()
  assert.deepEqual(urls, ['http://localhost:11434/v1/models'])
  assert.equal(r.enrichment.outcome, 'skipped', 'no models.dev vendor for ollama')
  assert.deepEqual(cat.models().map(x => [x.id, x.provider]), [['llamaq:8b', 'local']])
  assert.equal(cat.recommend('player'), undefined, 'unknown tool calling is never recommended for player')
})

test('keyless enrichment-only source (subscription login) lists models.dev entries; cache is the last resort', async () => {
  const dir = tmpDir()
  const net = network()
  const sources: ProviderSource[] = [{ name: 'claude', kind: 'anthropic', discovery: 'enrichment' }]
  const { cat } = catalog({ dir, fetch: net.fetch, sources })
  const r = await cat.refresh()
  assert.equal(net.count('api.anthropic.com'), 0, 'list endpoint never called without a key')
  assert.equal(r.providers[0]!.outcome, 'fetched')
  assert.deepEqual(cat.models().map(x => x.id), ['acme-deep-5-1', 'acme-swift-4-5', 'acme-swift-5-5'])
  assert.equal(cat.recommend('player')!.model.id, 'acme-swift-5-5')

  // models.dev down and no enrichment in a fresh cache: nothing to list.
  const empty = catalog({ fetch: network({ 'models.dev': () => new Response('', { status: 500 }) }).fetch, sources }).cat
  const r2 = await empty.refresh()
  assert.equal(r2.providers[0]!.outcome, 'failed')
  assert.equal(empty.models().length, 0)
})

test('corrupt cache and changed endpoints are ignored', async () => {
  const dir = tmpDir()
  const file = path.join(dir, '.runtime', 'models-cache.json')
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, '{ not json')
  const net = network()
  const { cat } = catalog({ dir, fetch: net.fetch })
  await cat.load()
  assert.equal(cat.models().length, 0)
  await cat.refresh()
  assert.ok(cat.models({ provider: 'openai' }).length > 0)

  // Same name, different base URL: the old entry does not apply.
  const moved = catalog({ dir, fetch: net.fetch, sources: [{ name: 'openai', kind: 'openai', apiKey: KEY, baseUrl: 'https://proxy.example.test/v1' }] }).cat
  await moved.load()
  assert.equal(moved.models().length, 0)
})

test('setEnrichment accepts already-downloaded models.dev data without any request', async () => {
  const net = network()
  const { cat } = catalog({ fetch: net.fetch, loadEnrichment: null, sources: [{ name: 'openai', kind: 'openai', apiKey: KEY }] })
  cat.setEnrichment(fixture('models-dev.json'))
  const r = await cat.refresh()
  assert.equal(r.enrichment.outcome, 'skipped')
  assert.equal(net.count('models.dev'), 0)
  assert.equal(cat.models().find(x => x.id === 'gpt-q-6')!.reasoning, true)
})

// --- role recommendation ----------------------------------------------------------------------------

const POOL: ModelInfo[] = [
  m('cheap-tools', { toolCalling: true, contextWindow: 200_000, pricing: { inPerMTok: 0.2, outPerMTok: 0.8 }, createdAt: '2026-10-01' }),
  m('cheaper-no-tools', { toolCalling: false, contextWindow: 200_000, pricing: { inPerMTok: 0.05, outPerMTok: 0.1 }, createdAt: '2026-10-01' }),
  m('cheapest-unknown-tools', { toolCalling: null, contextWindow: 200_000, pricing: { inPerMTok: 0.01, outPerMTok: 0.02 } }),
  m('cheap-small-context', { toolCalling: true, contextWindow: 32_000, pricing: { inPerMTok: 0.05, outPerMTok: 0.1 } }),
  m('cheap-deprecated', { toolCalling: true, contextWindow: 200_000, pricing: { inPerMTok: 0.05, outPerMTok: 0.1 }, deprecated: true }),
  m('vendor/cheap-tools:free', { toolCalling: true, contextWindow: 200_000, pricing: { inPerMTok: 0, outPerMTok: 0 } }),
  m('mid-reasoner', { toolCalling: true, reasoning: true, structuredOutput: true, contextWindow: 400_000, pricing: { inPerMTok: 3, outPerMTok: 15 }, createdAt: '2026-08-01' }),
  m('big-reasoner-no-tools', { toolCalling: false, reasoning: true, contextWindow: 1_000_000, pricing: { inPerMTok: 15, outPerMTok: 75 }, createdAt: '2026-08-01' }),
  m('pricey-non-reasoner', { toolCalling: true, reasoning: false, contextWindow: 200_000, pricing: { inPerMTok: 20, outPerMTok: 80 }, createdAt: '2026-08-01' }),
]
const SCORING = { now: NOW }

test('player: cheapest tool-calling model with enough context; unknown tools, aliases, deprecated excluded', () => {
  assert.equal(recommendModel(POOL, 'player', SCORING)!.model.id, 'cheap-tools')
  assert.equal(scoreModel('player', POOL.find(x => x.id === 'cheapest-unknown-tools')!, SCORING), null)
  assert.equal(scoreModel('player', POOL.find(x => x.id === 'cheap-small-context')!, SCORING), null)
  assert.equal(scoreModel('player', POOL.find(x => x.id === 'cheap-deprecated')!, SCORING), null)
  assert.equal(scoreModel('player', POOL.find(x => x.id === 'vendor/cheap-tools:free')!, SCORING), null)
  // A smaller context floor admits the smaller model, which is cheaper.
  assert.equal(recommendModel(POOL, 'player', { ...SCORING, minPlayerContext: 16_000 })!.model.id, 'cheap-small-context')
  assert.equal(recommendModel([POOL[1]!, POOL[2]!], 'player', SCORING), undefined)
})

test('player prefers newer among equally priced models; priced beats unpriced', () => {
  const a = m('fam-a', { toolCalling: true, contextWindow: 200_000, pricing: { inPerMTok: 1, outPerMTok: 4 }, createdAt: '2025-01-01' })
  const b = m('fam-b', { toolCalling: true, contextWindow: 200_000, pricing: { inPerMTok: 1, outPerMTok: 4 }, createdAt: '2026-11-01' })
  const c = m('fam-c', { toolCalling: true, contextWindow: 200_000, createdAt: '2026-12-01' })
  assert.equal(recommendModel([a, b, c], 'player', SCORING)!.model.id, 'fam-b')
})

test('advisor: stronger reasoning, tool calling not required; price ceiling; researcher follows advisor', () => {
  assert.equal(recommendModel(POOL, 'advisor', SCORING)!.model.id, 'big-reasoner-no-tools')
  assert.equal(recommendModel(POOL, 'researcher', SCORING)!.model.id, 'big-reasoner-no-tools')
  assert.equal(recommendModel(POOL, 'advisor', { ...SCORING, advisorMaxPricePerMTok: 10 })!.model.id, 'mid-reasoner')
  assert.equal(recommendModel(POOL, 'researcher', { ...SCORING, advisorMaxPricePerMTok: 10 })!.model.id, 'mid-reasoner')
  // Reasoning beats a pricier non-reasoner.
  const pool = POOL.filter(x => x.id !== 'big-reasoner-no-tools')
  assert.equal(recommendModel(pool, 'advisor', SCORING)!.model.id, 'mid-reasoner')
})

test('summarizer: cheapest priced model, tools not needed', () => {
  // Unknown tool calling does not matter; deprecated and `:free` aliases are still excluded.
  assert.equal(recommendModel(POOL, 'summarizer', SCORING)!.model.id, 'cheapest-unknown-tools')
  assert.equal(recommendModel(POOL.filter(x => x.id !== 'cheapest-unknown-tools'), 'summarizer', SCORING)!.model.id, 'cheaper-no-tools')
  const unpriced = [m('u-1'), m('u-2', { createdAt: '2026-11-01' })]
  assert.equal(recommendModel(unpriced, 'summarizer', SCORING)!.model.id, 'u-2', 'falls back to unpriced models when nothing is priced')
})

test('catalog.recommend works per provider over merged data', async () => {
  const { cat } = catalog({ fetch: network().fetch })
  await cat.refresh()
  assert.equal(cat.recommend('player', { provider: 'openai' })!.model.id, 'gpt-q-6-mini')
  assert.equal(cat.recommend('advisor', { provider: 'openai' })!.model.id, 'gpt-q-6')
  assert.equal(cat.recommend('player', { provider: 'anthropic' })!.model.id, 'acme-swift-5-5')
  assert.equal(cat.recommend('advisor', { provider: 'anthropic' })!.model.id, 'acme-deep-5-1')
  assert.equal(cat.recommend('player', { provider: 'openrouter' })!.model.id, 'acme/swift-2', ':free variant not auto-picked')
  assert.equal(cat.recommend('summarizer', { provider: 'openrouter' })!.model.id, 'acme/swift-2')
})

// --- pin / autoUpgrade ------------------------------------------------------------------------------

const FAMILY: ModelInfo[] = [
  m('acme-swift-5-0', { family: 'acme-swift', toolCalling: true, createdAt: '2026-01-01' }),
  m('acme-swift-5-5', { family: 'acme-swift', toolCalling: true, createdAt: '2026-06-01' }),
  m('acme-swift-6-0', { family: 'acme-swift', toolCalling: true, createdAt: '2026-11-01', deprecated: true }),
  m('acme-swift-latest', { family: 'acme-swift', toolCalling: true, createdAt: '2026-12-01' }),
  m('acme-deep-7-0', { family: 'acme-deep', toolCalling: true, createdAt: '2026-12-01' }),
  m('acme-swift-5-8', { family: 'acme-swift', toolCalling: false, createdAt: '2026-09-01' }),
]

test('auto pin uses the role recommendation', () => {
  const sel = resolveModelPin(POOL, 'player', { model: 'auto' }, SCORING)
  assert.deepEqual([sel.model, sel.source, sel.warnings], ['cheap-tools', 'auto', []])
  const none = resolveModelPin([], 'player', { model: 'auto' }, SCORING)
  assert.equal(none.model, undefined)
  assert.equal(none.warnings.length, 1)
})

test('a pin without autoUpgrade never changes; missing/deprecated pins only warn', () => {
  const sel = resolveModelPin(FAMILY, 'player', { model: 'acme-swift-5-0' }, SCORING)
  assert.deepEqual([sel.model, sel.source, sel.warnings], ['acme-swift-5-0', 'pinned', []])
  const missing = resolveModelPin(FAMILY, 'player', { model: 'gone-model-1' }, SCORING)
  assert.equal(missing.model, 'gone-model-1')
  assert.equal(missing.source, 'pinned')
  assert.match(missing.warnings[0]!, /not in the provider's model list/)
  const dep = resolveModelPin(FAMILY, 'advisor', { model: 'acme-swift-6-0', autoUpgrade: false }, SCORING)
  assert.equal(dep.model, 'acme-swift-6-0')
  assert.match(dep.warnings[0]!, /deprecated/)
})

test('autoUpgrade moves to the newest non-deprecated, non-alias model of the same family', () => {
  // 6-0 is deprecated, -latest is an alias, deep is another family, 5-8 has no tool calling (player needs it).
  const player = resolveModelPin(FAMILY, 'player', { model: 'acme-swift-5-0', autoUpgrade: true }, SCORING)
  assert.deepEqual([player.model, player.source, player.previous], ['acme-swift-5-5', 'upgraded', 'acme-swift-5-0'])
  // Advisor: tool calling is not required unless the pinned model had it.
  const advisor = resolveModelPin(FAMILY.map(x => (x.id === 'acme-swift-5-0' ? { ...x, toolCalling: null } : x)), 'advisor', { model: 'acme-swift-5-0', autoUpgrade: true }, SCORING)
  assert.equal(advisor.model, 'acme-swift-5-8')
  // Already newest → stays pinned.
  const top = resolveModelPin(FAMILY, 'player', { model: 'acme-swift-5-5', autoUpgrade: true }, SCORING)
  assert.deepEqual([top.model, top.source], ['acme-swift-5-5', 'pinned'])
})

test('autoUpgrade without dates compares version tokens; family derived from the id; variants kept', () => {
  const list = [
    m('vendor/thing-2-1', { toolCalling: true }),
    m('vendor/thing-2-10', { toolCalling: true }),
    m('vendor/thing-2-10-mini', { toolCalling: true }),
    m('vendor/thing-3:free', { toolCalling: true }),
  ]
  const sel = resolveModelPin(list, 'player', { model: 'vendor/thing-2-1', autoUpgrade: true }, SCORING)
  assert.equal(sel.model, 'vendor/thing-2-10')
  // Pinned id not in the list: family from the id itself.
  const gone = resolveModelPin(list, 'player', { model: 'vendor/thing-1-0', autoUpgrade: true }, SCORING)
  assert.equal(gone.model, 'vendor/thing-2-10')
  assert.deepEqual(gone.warnings, [])
  const freeVariant = resolveModelPin([...list, m('vendor/thing-2:free', { toolCalling: true })], 'player', { model: 'vendor/thing-2:free', autoUpgrade: true }, SCORING)
  assert.equal(freeVariant.model, 'vendor/thing-3:free')
})

test('catalog.resolve applies pins over the merged catalog', async () => {
  const { cat } = catalog({ fetch: network().fetch })
  await cat.refresh()
  assert.equal(cat.resolve('player', { model: 'auto' }, { provider: 'openai' }).model, 'gpt-q-6-mini')
  const pinned = cat.resolve('advisor', { model: 'gpt-q-5' }, { provider: 'openai' })
  assert.equal(pinned.model, 'gpt-q-5')
  assert.match(pinned.warnings[0]!, /deprecated/)
  const up = cat.resolve('advisor', { model: 'gpt-q-5', autoUpgrade: true }, { provider: 'openai' })
  assert.equal(up.model, 'gpt-q-6')
  assert.equal(up.source, 'upgraded')
})
