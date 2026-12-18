// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Source (commit cbf9de29): src/usage/price-catalog.ts:107-129 (models.dev `cost` parsing),
// src/providers/azure-model-metadata.ts:42-59 (models.dev `limit` parsing). Modified for mc-ai: capability
// fields, release date/status/family, per-vendor index. Disk cache, refresh policy, role scoring and
// pin/autoUpgrade are ours.
//
// Automatic model catalog (TASARIM §3). The model list comes directly from each provider's list endpoint
// (discovery/*); models.dev `api.json` is optional enrichment data (pricing, context, capabilities).
// No model names are hardcoded: role recommendation uses capabilities, pricing and release dates only.
// Network access only goes through the injected `fetch`; time only through the injected clock.

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { ModelInfo, ProviderKind } from './model-info.js'
import { listAnthropicModels } from './discovery/anthropic.js'
import { listGeminiModels } from './discovery/gemini.js'
import { listCustomModels, listOpenAiModels } from './discovery/openai.js'
import { listOpenRouterModels } from './discovery/openrouter.js'
import { isDiscoveryError, isValidModelId, plainRecord, trimBaseUrl, type DiscoveryErrorKind, type FetchLike, type ListModelsOptions } from './discovery/http.js'
import { MODELS_CACHE_FILE, CATALOG_TTL_MS, ENRICHMENT_TTL_MS, FAILURE_COOLDOWN_MS, OLLAMA_DEFAULT_BASE_URL, CACHE_VERSION, MODELS_DEV_VENDOR, type CatalogRole, type EnrichmentEntry, type EnrichmentIndex, parseModelsDev, fetchModelsDev, lookupEnrichment, enrichModel, modelsFromEnrichment, type RoleScoringOptions, type Recommendation, recommendModel, type ModelPin, type ModelSelection, resolveModelPin } from './catalog/models.js'

export { MODELS_CACHE_FILE, CATALOG_TTL_MS, ENRICHMENT_TTL_MS, FAILURE_COOLDOWN_MS, MODELS_DEV_URL, MODELS_DEV_MAX_BYTES, MODELS_DEV_TIMEOUT_MS, OLLAMA_DEFAULT_BASE_URL, MODELS_DEV_VENDOR, type CatalogRole, CATALOG_ROLES, type EnrichmentEntry, type EnrichmentIndex, parseModelsDevEntry, parseModelsDev, fetchModelsDev, lookupEnrichment, modelVariant, isAliasModelId, deriveFamily, versionTuple, compareNewer, enrichModel, modelsFromEnrichment, type RoleScoringOptions, DEFAULT_MIN_PLAYER_CONTEXT, blendedPrice, scoreModel, type Recommendation, recommendModel, type ModelPin, type ModelSelection, resolveModelPin } from './catalog/models.js'

export type ListModelsFn = (opts: ListModelsOptions) => Promise<ModelInfo[]>

export interface ProviderSource {
  /** Configured provider name (ModelInfo.provider, cache key). */
  name: string
  kind: ProviderKind
  baseUrl?: string
  apiKey?: string
  /**
   * 'live' (default): the provider's list endpoint. 'enrichment': models.dev entries of the vendor
   * (keyless subscription login path, where the list endpoint can't be called); falls back to cache.
   */
  discovery?: 'live' | 'enrichment'
  /** models.dev vendor key; default from MODELS_DEV_VENDOR; null disables enrichment. */
  enrichmentVendor?: string | null
}

export interface CatalogOptions {
  sources: readonly ProviderSource[]
  fetch?: FetchLike
  /** Clock (ms since epoch). */
  now?: () => number
  /** Default `.runtime/models-cache.json` relative to the process cwd. */
  cachePath?: string
  ttlMs?: number
  enrichmentTtlMs?: number
  failureCooldownMs?: number
  timeoutMs?: number
  /** Override list functions per kind (tests, extensions). */
  listers?: Partial<Record<ProviderKind, ListModelsFn>>
  /**
   * Raw models.dev api.json loader. Default: download MODELS_DEV_URL with the injected fetch.
   * `null` disables enrichment downloads (cached or `setEnrichment` data is still used).
   */
  loadEnrichment?: ((signal?: AbortSignal) => Promise<unknown>) | null
  scoring?: Omit<RoleScoringOptions, 'now'>
}

export interface CatalogErrorInfo {
  kind: DiscoveryErrorKind | 'unknown'
  message: string
  status?: number
  retryAfterMs?: number
  at: string
}

interface ProviderCacheEntry {
  kind: ProviderKind
  /** kind + base URL; a different endpoint invalidates the entry. */
  endpoint: string
  /** Last successful fetch (ISO). */
  fetchedAt?: string
  /** Raw (un-enriched) list from the provider. */
  models: ModelInfo[]
  lastError?: CatalogErrorInfo
  /** No automatic attempt before this time (429 Retry-After / failure cooldown). */
  nextAttemptAt?: string
}

interface CacheFile {
  version: typeof CACHE_VERSION
  providers: Record<string, ProviderCacheEntry>
  enrichment?: { fetchedAt: string; vendors: EnrichmentIndex }
}

export type ProviderState = 'fresh' | 'stale' | 'auth_error' | 'error' | 'empty'

export interface ProviderStatus {
  provider: string
  state: ProviderState
  fetchedAt?: string
  count: number
  lastError?: CatalogErrorInfo
}

export interface ProviderRefreshResult {
  provider: string
  outcome: 'fetched' | 'fresh' | 'cooldown' | 'failed'
  /** Models available for this provider after the refresh (cache included). */
  count: number
  /** Serving models older than the TTL (or none were ever fetched). */
  stale: boolean
  error?: CatalogErrorInfo
}

export interface RefreshReport {
  providers: ProviderRefreshResult[]
  enrichment: { outcome: 'fetched' | 'fresh' | 'skipped' | 'failed'; error?: CatalogErrorInfo }
}

const DEFAULT_LISTERS: Record<ProviderKind, ListModelsFn> = {
  anthropic: listAnthropicModels,
  openai: listOpenAiModels,
  gemini: listGeminiModels,
  openrouter: listOpenRouterModels,
  ollama: opts => listCustomModels({ ...opts, baseUrl: ollamaOpenAiBaseUrl(opts.baseUrl) }),
  custom: listCustomModels,
}

/** Ollama's OpenAI-compatible list lives under `/v1`; accept `http://host:11434` as well. */
export function ollamaOpenAiBaseUrl(baseUrl: string | undefined): string {
  const trimmed = trimBaseUrl(baseUrl ?? OLLAMA_DEFAULT_BASE_URL).replace(/\/models$/i, '')
  return /\/v1$/i.test(trimmed) ? trimmed : `${trimmed}/v1`
}

function endpointOf(source: ProviderSource): string {
  return `${source.kind}|${source.discovery ?? 'live'}|${source.baseUrl ? trimBaseUrl(source.baseUrl) : ''}`
}

function vendorOf(source: ProviderSource): string | undefined {
  if (source.enrichmentVendor === null) return undefined
  return source.enrichmentVendor ?? MODELS_DEV_VENDOR[source.kind]
}

function errorInfo(e: unknown, at: string): CatalogErrorInfo {
  if (isDiscoveryError(e)) {
    return {
      kind: e.kind,
      message: e.message,
      ...(e.status !== undefined ? { status: e.status } : {}),
      ...(e.retryAfterMs !== undefined ? { retryAfterMs: e.retryAfterMs } : {}),
      at,
    }
  }
  return { kind: 'unknown', message: (e as Error)?.message ?? String(e), at }
}

function isModelInfo(v: unknown): v is ModelInfo {
  const r = plainRecord(v)
  return !!r && isValidModelId(r.id) && typeof r.provider === 'string' && typeof r.fetchedAt === 'string'
}

/** Accepts a cache file only if it has the expected shape; drops malformed parts. */
function sanitizeCache(raw: unknown): CacheFile {
  const root = plainRecord(raw)
  const out: CacheFile = { version: CACHE_VERSION, providers: {} }
  if (!root || root.version !== CACHE_VERSION) return out
  const providers = plainRecord(root.providers) ?? {}
  for (const name of Object.keys(providers)) {
    const p = plainRecord(providers[name])
    if (!p || typeof p.kind !== 'string' || typeof p.endpoint !== 'string' || !Array.isArray(p.models)) continue
    out.providers[name] = {
      kind: p.kind as ProviderKind,
      endpoint: p.endpoint,
      models: p.models.filter(isModelInfo),
      ...(typeof p.fetchedAt === 'string' ? { fetchedAt: p.fetchedAt } : {}),
      ...(plainRecord(p.lastError) ? { lastError: p.lastError as unknown as CatalogErrorInfo } : {}),
      ...(typeof p.nextAttemptAt === 'string' ? { nextAttemptAt: p.nextAttemptAt } : {}),
    }
  }
  const enr = plainRecord(root.enrichment)
  if (enr && typeof enr.fetchedAt === 'string' && plainRecord(enr.vendors)) {
    out.enrichment = { fetchedAt: enr.fetchedAt, vendors: enr.vendors as EnrichmentIndex }
  }
  return out
}

/** Write to a temp file and rename (atomic on POSIX; on Windows fall back to a direct write if rename fails). */
async function writeFileAtomic(file: string, data: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(tmp, data, 'utf8')
  try {
    await rename(tmp, file)
  } catch {
    await writeFile(file, data, 'utf8')
    await rm(tmp, { force: true }).catch(() => undefined)
  }
}

export class ModelCatalog {
  readonly cachePath: string
  private readonly sources: readonly ProviderSource[]
  private readonly opts: CatalogOptions
  private readonly now: () => number
  private cache: CacheFile | undefined
  private inFlight: Promise<RefreshReport> | undefined

  constructor(opts: CatalogOptions) {
    const names = new Set<string>()
    for (const s of opts.sources) {
      if (names.has(s.name)) throw new Error(`duplicate provider name in catalog sources: ${s.name}`)
      names.add(s.name)
    }
    this.opts = opts
    this.sources = opts.sources
    this.now = opts.now ?? Date.now
    this.cachePath = opts.cachePath ?? path.resolve(MODELS_CACHE_FILE)
  }

  private nowIso(): string {
    return new Date(this.now()).toISOString()
  }

  /** Loads the disk cache once; a missing or corrupt file is an empty cache. */
  async load(): Promise<void> {
    if (this.cache) return
    try {
      this.cache = sanitizeCache(JSON.parse(await readFile(this.cachePath, 'utf8')))
    } catch {
      this.cache = { version: CACHE_VERSION, providers: {} }
    }
  }

  private async save(): Promise<void> {
    if (!this.cache) return
    await writeFileAtomic(this.cachePath, `${JSON.stringify(this.cache, null, 2)}\n`)
  }

  private entry(source: ProviderSource): ProviderCacheEntry | undefined {
    const e = this.cache?.providers[source.name]
    return e && e.endpoint === endpointOf(source) ? e : undefined
  }

  /** Replace enrichment with already-downloaded models.dev data (raw api.json). */
  setEnrichment(raw: unknown, fetchedAt: string = this.nowIso()): void {
    this.cache ??= { version: CACHE_VERSION, providers: {} }
    this.cache.enrichment = { fetchedAt, vendors: parseModelsDev(raw, this.vendors()) }
  }

  private vendors(): Set<string> {
    const out = new Set<string>()
    for (const s of this.sources) {
      const v = vendorOf(s)
      if (v) out.add(v)
    }
    return out
  }

  private isFresh(iso: string | undefined, ttl: number): boolean {
    if (!iso) return false
    const t = Date.parse(iso)
    return Number.isFinite(t) && this.now() - t < ttl && t <= this.now() + 60_000
  }

  /**
   * Refreshes every provider in parallel (errors isolated per provider) plus enrichment, then saves the cache.
   * `force` (default true) ignores the TTL and cooldowns; `ensureFresh()` is the TTL-respecting variant.
   */
  refresh(options: { force?: boolean; signal?: AbortSignal } = {}): Promise<RefreshReport> {
    if (this.inFlight) return this.inFlight
    this.inFlight = this.doRefresh(options.force ?? true, options.signal).finally(() => {
      this.inFlight = undefined
    })
    return this.inFlight
  }

  /** Refreshes only what is older than the TTL and not cooling down. */
  ensureFresh(signal?: AbortSignal): Promise<RefreshReport> {
    return this.refresh({ force: false, ...(signal ? { signal } : {}) })
  }

  private async doRefresh(force: boolean, signal: AbortSignal | undefined): Promise<RefreshReport> {
    await this.load()
    const enrichmentDone = this.refreshEnrichment(force, signal)
    // Live providers run in parallel with each other and with the enrichment download; enrichment-only
    // sources need the enrichment result first.
    const providers = await Promise.all(this.sources.map(s =>
      s.discovery === 'enrichment'
        ? enrichmentDone.then(() => this.refreshProvider(s, force, signal))
        : this.refreshProvider(s, force, signal)))
    const enrichment = await enrichmentDone
    try {
      await this.save()
    } catch {
      // A read-only disk must not break model selection; the in-memory catalog stays valid.
    }
    return { providers, enrichment: enrichment! }
  }

  private async refreshEnrichment(force: boolean, signal: AbortSignal | undefined): Promise<RefreshReport['enrichment']> {
    const vendors = this.vendors()
    if (vendors.size === 0 || this.opts.loadEnrichment === null) return { outcome: 'skipped' }
    const ttl = this.opts.enrichmentTtlMs ?? ENRICHMENT_TTL_MS
    const current = this.cache!.enrichment
    const covered = current && [...vendors].every(v => Object.hasOwn(current.vendors, v))
    if (!force && covered && this.isFresh(current.fetchedAt, ttl)) return { outcome: 'fresh' }
    const load = this.opts.loadEnrichment ?? ((sig?: AbortSignal) => fetchModelsDev({
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
      ...(sig ? { signal: sig } : {}),
    }))
    try {
      const raw = await load(signal)
      const index = parseModelsDev(raw, vendors)
      if (Object.keys(index).length === 0) throw new Error('models.dev data has none of the configured vendors')
      // Remember vendors models.dev does not know, so the TTL check does not re-download for them.
      for (const v of vendors) index[v] ??= {}
      this.cache!.enrichment = { fetchedAt: this.nowIso(), vendors: index }
      return { outcome: 'fetched' }
    } catch (e) {
      // Keep the previous enrichment (stale is better than nothing).
      return { outcome: 'failed', error: errorInfo(e, this.nowIso()) }
    }
  }

  private async refreshProvider(source: ProviderSource, force: boolean, signal: AbortSignal | undefined): Promise<ProviderRefreshResult> {
    const ttl = this.opts.ttlMs ?? CATALOG_TTL_MS
    let entry = this.entry(source)
    if (!entry) {
      entry = { kind: source.kind, endpoint: endpointOf(source), models: [] }
      this.cache!.providers[source.name] = entry
    }
    const result = (outcome: ProviderRefreshResult['outcome'], error?: CatalogErrorInfo): ProviderRefreshResult => ({
      provider: source.name,
      outcome,
      count: this.modelsFor(source).length,
      stale: !this.isFresh(entry!.fetchedAt, ttl),
      ...(error ? { error } : {}),
    })

    if (source.discovery === 'enrichment') {
      // Nothing to call; the list is derived from enrichment at read time (cache is the last resort).
      const vendorEntries = this.enrichmentFor(source)
      if (vendorEntries && Object.keys(vendorEntries).length) {
        entry.models = modelsFromEnrichment(vendorEntries, source.name, this.cache!.enrichment!.fetchedAt).map(bareModel)
        entry.fetchedAt = this.cache!.enrichment!.fetchedAt
        delete entry.lastError
        return result('fetched')
      }
      return result('failed', { kind: 'config', message: `${source.name}: no enrichment data for the keyless model list`, at: this.nowIso() })
    }

    if (!force && this.isFresh(entry.fetchedAt, ttl)) return result('fresh')
    if (!force && entry.nextAttemptAt && Date.parse(entry.nextAttemptAt) > this.now()) return result('cooldown', entry.lastError)

    const lister = this.opts.listers?.[source.kind] ?? DEFAULT_LISTERS[source.kind]
    try {
      const models = await lister({
        provider: source.name,
        now: this.now,
        ...(source.baseUrl ? { baseUrl: source.baseUrl } : {}),
        ...(source.apiKey ? { apiKey: source.apiKey } : {}),
        ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
        ...(signal ? { signal } : {}),
        ...(this.opts.timeoutMs ? { timeoutMs: this.opts.timeoutMs } : {}),
      })
      entry.models = models.filter(isModelInfo)
      entry.fetchedAt = this.nowIso()
      delete entry.lastError
      delete entry.nextAttemptAt
      return result('fetched')
    } catch (e) {
      const info = errorInfo(e, this.nowIso())
      entry.lastError = info
      // 401/403: retry on the next refresh (the user may fix the key). Others: back off.
      if (info.kind === 'auth' || info.kind === 'config' || info.kind === 'aborted') delete entry.nextAttemptAt
      else entry.nextAttemptAt = new Date(this.now() + (info.retryAfterMs ?? this.opts.failureCooldownMs ?? FAILURE_COOLDOWN_MS)).toISOString()
      // The cached list is kept in every case (stale fallback).
      return result('failed', info)
    }
  }

  private enrichmentFor(source: ProviderSource): Record<string, EnrichmentEntry> | undefined {
    const vendor = vendorOf(source)
    return vendor ? this.cache?.enrichment?.vendors[vendor] : undefined
  }

  private modelsFor(source: ProviderSource): ModelInfo[] {
    const entry = this.entry(source)
    if (!entry) return []
    const vendorEntries = this.enrichmentFor(source)
    return entry.models.map(m => enrichModel({ ...m, provider: source.name }, lookupEnrichment(vendorEntries, m.id)))
  }

  /** Enriched models, optionally for one provider. Deprecated models are included unless excluded. */
  models(filter: { provider?: string; includeDeprecated?: boolean } = {}): ModelInfo[] {
    const out: ModelInfo[] = []
    for (const s of this.sources) {
      if (filter.provider !== undefined && s.name !== filter.provider) continue
      for (const m of this.modelsFor(s)) if (filter.includeDeprecated !== false || !m.deprecated) out.push(m)
    }
    return out
  }

  status(): ProviderStatus[] {
    const ttl = this.opts.ttlMs ?? CATALOG_TTL_MS
    return this.sources.map(s => {
      const entry = this.entry(s)
      const count = this.modelsFor(s).length
      const lastError = entry?.lastError
      const errorIsNewer = !!lastError && (!entry?.fetchedAt || Date.parse(lastError.at) >= Date.parse(entry.fetchedAt))
      let state: ProviderState
      if (errorIsNewer && lastError!.kind === 'auth') state = 'auth_error'
      else if (count === 0) state = errorIsNewer ? 'error' : 'empty'
      else state = this.isFresh(entry?.fetchedAt, ttl) && !errorIsNewer ? 'fresh' : 'stale'
      return {
        provider: s.name,
        state,
        count,
        ...(entry?.fetchedAt ? { fetchedAt: entry.fetchedAt } : {}),
        ...(lastError ? { lastError } : {}),
      }
    })
  }

  /** Providers whose key was rejected are not used for recommendations (their cached list stays on disk). */
  private usableModels(provider: string | undefined): ModelInfo[] {
    const blocked = new Set(this.status().filter(s => s.state === 'auth_error').map(s => s.provider))
    return this.models({ ...(provider !== undefined ? { provider } : {}) }).filter(m => !blocked.has(m.provider))
  }

  recommend(role: CatalogRole, filter: { provider?: string } = {}): Recommendation | undefined {
    return recommendModel(this.usableModels(filter.provider), role, { ...this.opts.scoring, now: this.now() })
  }

  /** Applies `auto` / pin / autoUpgrade for a role (pure resolution over the current catalog). */
  resolve(role: CatalogRole, pin: ModelPin, filter: { provider?: string } = {}): ModelSelection {
    const models = pin.model === 'auto' || !pin.model ? this.usableModels(filter.provider) : this.models({ ...(filter.provider !== undefined ? { provider: filter.provider } : {}) })
    return resolveModelPin(models, role, pin, { ...this.opts.scoring, now: this.now() })
  }
}

/** Enrichment-only entries are cached bare; enrichment is re-applied on read. */
function bareModel(m: ModelInfo): ModelInfo {
  return { id: m.id, provider: m.provider, fetchedAt: m.fetchedAt }
}
