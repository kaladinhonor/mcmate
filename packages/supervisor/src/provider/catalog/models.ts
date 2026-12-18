// Model kataloğu sabitleri, models.dev zenginleştirme ayrıştırması, model kimliği/sürüm karşılaştırma, rol puanlama ve sabitleme (catalog.ts'ten bölündü).
import path from 'node:path'
import type { ModelInfo, ModelPricing, ProviderKind } from '../model-info.js'
import { isValidModelId, plainRecord, positiveSafeInteger, requestJson, toIsoDate, type FetchLike } from '../discovery/http.js'
import { isMediaGenerationModelId, modelMatchKey } from '../discovery/filters.js'

// --- constants -------------------------------------------------------------------------------------

export const MODELS_CACHE_FILE = path.join('.runtime', 'models-cache.json')
export const CATALOG_TTL_MS = 24 * 60 * 60 * 1000
export const ENRICHMENT_TTL_MS = 7 * 24 * 60 * 60 * 1000
/** After a non-auth failure without Retry-After, do not hit the provider again for this long. */
export const FAILURE_COOLDOWN_MS = 30_000
export const MODELS_DEV_URL = 'https://models.dev/api.json'
/** models.dev api.json is several MB; allow more than the per-provider discovery limit. */
export const MODELS_DEV_MAX_BYTES = 32 * 1024 * 1024
export const MODELS_DEV_TIMEOUT_MS = 20_000
export const OLLAMA_DEFAULT_BASE_URL = 'http://localhost:11434/v1'
export const CACHE_VERSION = 1
const MAX_ENRICHMENT_VENDORS = 500
const MAX_ENRICHMENT_MODELS_PER_VENDOR = 5_000
const MAX_ENRICHMENT_ID_LENGTH = 256

/** Provider kind → models.dev vendor key. A mapping rule, not a model list. */
export const MODELS_DEV_VENDOR: Readonly<Partial<Record<ProviderKind, string>>> = Object.freeze({
  anthropic: 'anthropic',
  openai: 'openai',
  gemini: 'google',
  openrouter: 'openrouter',
})

export type CatalogRole = 'player' | 'advisor' | 'researcher' | 'summarizer'
export const CATALOG_ROLES: readonly CatalogRole[] = ['player', 'advisor', 'researcher', 'summarizer']

// --- models.dev enrichment -------------------------------------------------------------------------

export interface EnrichmentEntry {
  id: string
  name?: string
  family?: string
  toolCalling?: boolean
  reasoning?: boolean
  structuredOutput?: boolean
  pricing?: ModelPricing
  contextWindow?: number
  maxOutput?: number
  /** ISO 8601 (models.dev `release_date`). */
  releaseDate?: string
  deprecated?: boolean
  /** false when models.dev output modalities do not include text. */
  textOutput?: boolean
}

/** vendor key → exact model id → entry. */
export type EnrichmentIndex = Record<string, Record<string, EnrichmentEntry>>

const rate = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined)

function parseCost(value: unknown): ModelPricing | undefined {
  const cost = plainRecord(value)
  const input = rate(cost?.input)
  const output = rate(cost?.output)
  // 0/0 in models.dev usually means "not published"; treat as unknown (as opencodex does).
  if (input === undefined || output === undefined || (input === 0 && output === 0)) return undefined
  const cacheRead = rate(cost?.cache_read)
  const cacheWrite = rate(cost?.cache_write)
  return {
    inPerMTok: input,
    outPerMTok: output,
    ...(cacheRead !== undefined ? { cacheReadPerMTok: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWritePerMTok: cacheWrite } : {}),
  }
}

const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined)
const shortString = (v: unknown, max = 128): string | undefined =>
  typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : undefined

export function parseModelsDevEntry(id: string, raw: unknown): EnrichmentEntry | undefined {
  const row = plainRecord(raw)
  if (!row || !isValidModelId(id) || id.length > MAX_ENRICHMENT_ID_LENGTH) return undefined
  const limit = plainRecord(row.limit)
  const outputs = plainRecord(row.modalities)?.output
  const pricing = parseCost(row.cost)
  const contextWindow = positiveSafeInteger(limit?.context)
  const maxOutput = positiveSafeInteger(limit?.output)
  const releaseDate = toIsoDate(row.release_date)
  const name = shortString(row.name)
  const family = shortString(row.family, 64)?.toLowerCase()
  const toolCalling = bool(row.tool_call)
  const reasoning = bool(row.reasoning)
  const structuredOutput = bool(row.structured_output)
  const textOutput = Array.isArray(outputs) ? outputs.includes('text') : undefined
  return {
    id,
    ...(name ? { name } : {}),
    ...(family ? { family } : {}),
    ...(toolCalling !== undefined ? { toolCalling } : {}),
    ...(reasoning !== undefined ? { reasoning } : {}),
    ...(structuredOutput !== undefined ? { structuredOutput } : {}),
    ...(pricing ? { pricing } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutput !== undefined ? { maxOutput } : {}),
    ...(releaseDate ? { releaseDate } : {}),
    ...(row.status === 'deprecated' ? { deprecated: true } : {}),
    ...(textOutput !== undefined ? { textOutput } : {}),
  }
}

/**
 * Parses models.dev `api.json` (`{ <vendor>: { models: { <id>: {...} } } }`) into a compact index.
 * `vendors` limits the result to the vendors actually configured (the full file is large).
 */
export function parseModelsDev(raw: unknown, vendors?: Iterable<string>): EnrichmentIndex {
  const root = plainRecord(raw)
  const out: EnrichmentIndex = {}
  if (!root) return out
  const wanted = vendors ? new Set(vendors) : undefined
  let vendorCount = 0
  for (const vendor of Object.keys(root)) {
    if (wanted && !wanted.has(vendor)) continue
    if (++vendorCount > MAX_ENRICHMENT_VENDORS) break
    const models = plainRecord(plainRecord(root[vendor])?.models)
    if (!models) continue
    const entries: Record<string, EnrichmentEntry> = {}
    let n = 0
    for (const id of Object.keys(models)) {
      if (++n > MAX_ENRICHMENT_MODELS_PER_VENDOR) break
      const entry = parseModelsDevEntry(id, models[id])
      if (entry) entries[id] = entry
    }
    out[vendor] = entries
  }
  return out
}

/** Downloads models.dev `api.json` with the injected fetch (bounded, no key). */
export function fetchModelsDev(opts: { fetch?: FetchLike; signal?: AbortSignal; url?: string } = {}): Promise<unknown> {
  return requestJson(opts.url ?? MODELS_DEV_URL, {
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    timeoutMs: MODELS_DEV_TIMEOUT_MS,
    maxBytes: MODELS_DEV_MAX_BYTES,
  })
}

const matchKeyCache = new WeakMap<Record<string, EnrichmentEntry>, Map<string, EnrichmentEntry | null>>()

/** Exact id first, then the normalized match key (ambiguous keys match nothing). */
export function lookupEnrichment(vendorEntries: Record<string, EnrichmentEntry> | undefined, id: string): EnrichmentEntry | undefined {
  if (!vendorEntries) return undefined
  if (Object.hasOwn(vendorEntries, id)) return vendorEntries[id]
  let byKey = matchKeyCache.get(vendorEntries)
  if (!byKey) {
    byKey = new Map()
    for (const entryId of Object.keys(vendorEntries)) {
      const key = modelMatchKey(stripVariant(entryId))
      byKey.set(key, byKey.has(key) ? null : vendorEntries[entryId]!)
    }
    matchKeyCache.set(vendorEntries, byKey)
  }
  return byKey.get(modelMatchKey(stripVariant(id))) ?? undefined
}

// --- family / version heuristics --------------------------------------------------------------------

/** OpenRouter-style `:variant` suffix (`:free`, `:thinking`, …) or empty. */
export function modelVariant(id: string): string {
  const i = id.lastIndexOf(':')
  return i > 0 && !id.startsWith('ft:') ? id.slice(i + 1).toLowerCase() : ''
}

function stripVariant(id: string): string {
  const v = modelVariant(id)
  return v ? id.slice(0, id.length - v.length - 1) : id
}

/** Aliases that move by themselves (`-latest`) or variants of a base model (`:free`). */
export function isAliasModelId(id: string): boolean {
  return /(?:^|[-_.])latest$/i.test(stripVariant(id)) || modelVariant(id) !== ''
}

const DATE_SUFFIX = /(?:-\d{8}|-\d{4}-\d{2}-\d{2}|-\d{2}-\d{2}|-\d{4})$/

/** Normalized key without vendor prefix, variant, `-latest` and a trailing date snapshot. */
function baseKey(id: string): string {
  let key = modelMatchKey(stripVariant(id)).replace(/-latest$/, '')
  // A date suffix only follows at least one name token; repeat for `-2026-05-20`-style stamps.
  for (let i = 0; i < 2 && DATE_SUFFIX.test(key) && key.replace(DATE_SUFFIX, '').length > 0; i++) key = key.replace(DATE_SUFFIX, '')
  return key
}

/**
 * Family when the source does not provide one: name tokens without pure version numbers.
 * `x-haiku-5-5` and `x-haiku-6` share a family; `x-6-mini` and `x-6` do not.
 */
export function deriveFamily(id: string): string {
  const tokens = baseKey(id).split('-').filter(t => t && !/^v?\d+$/.test(t))
  return tokens.join('-') || baseKey(id)
}

/** Numeric version tokens in order (`x-5-5` → [5,5]); date snapshot excluded. */
export function versionTuple(id: string): number[] {
  return baseKey(id).split('-').filter(t => /^v?\d+$/.test(t)).map(t => Number(t.replace(/^v/, '')))
}

function compareTuples(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/** > 0 when `a` is newer than `b`: release date first, version tokens when dates are missing or equal. */
export function compareNewer(a: Pick<ModelInfo, 'id' | 'createdAt'>, b: Pick<ModelInfo, 'id' | 'createdAt'>): number {
  const ta = a.createdAt ? Date.parse(a.createdAt) : NaN
  const tb = b.createdAt ? Date.parse(b.createdAt) : NaN
  if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb
  return compareTuples(versionTuple(a.id), versionTuple(b.id))
}

// --- merge ------------------------------------------------------------------------------------------

const known = <T>(v: T | null | undefined): v is T => v !== null && v !== undefined

/** Live data wins; enrichment fills fields the provider list did not report. */
export function enrichModel(model: ModelInfo, entry: EnrichmentEntry | undefined): ModelInfo {
  const out: ModelInfo = { ...model }
  if (entry) {
    if (!out.displayName && entry.name) out.displayName = entry.name
    if (out.contextWindow === undefined && entry.contextWindow !== undefined) out.contextWindow = entry.contextWindow
    if (out.maxOutput === undefined && entry.maxOutput !== undefined) out.maxOutput = entry.maxOutput
    if (!known(out.toolCalling) && entry.toolCalling !== undefined) out.toolCalling = entry.toolCalling
    if (!known(out.reasoning) && entry.reasoning !== undefined) out.reasoning = entry.reasoning
    if (!known(out.structuredOutput) && entry.structuredOutput !== undefined) out.structuredOutput = entry.structuredOutput
    if (!known(out.pricing) && entry.pricing) out.pricing = { ...entry.pricing }
    if (!out.createdAt && entry.releaseDate) out.createdAt = entry.releaseDate
    if (entry.deprecated) out.deprecated = true
    if (!out.family && entry.family) out.family = entry.family
  }
  if (!out.family) out.family = deriveFamily(out.id)
  return out
}

/** Models of a vendor built from enrichment data only (keyless Anthropic login path, TASARIM §3). */
export function modelsFromEnrichment(entries: Record<string, EnrichmentEntry> | undefined, provider: string, fetchedAt: string): ModelInfo[] {
  if (!entries) return []
  const out: ModelInfo[] = []
  for (const id of Object.keys(entries).sort()) {
    const e = entries[id]!
    if (e.textOutput === false || isMediaGenerationModelId(id)) continue
    out.push(enrichModel({ id, provider, fetchedAt }, e))
  }
  return out
}

// --- role scoring (pure) ----------------------------------------------------------------------------

export interface RoleScoringOptions {
  /** Clock for recency (ms). */
  now?: number
  /** Minimum context for the player role (unknown context is allowed with a penalty). Default 128k. */
  minPlayerContext?: number
  /** Optional blended price ceiling ($/MTok) for advisor/researcher. */
  advisorMaxPricePerMTok?: number
}

export const DEFAULT_MIN_PLAYER_CONTEXT = 128_000
const YEAR_MS = 365.25 * 24 * 60 * 60 * 1000
/** Price assumed for unpriced models: expensive enough that priced cheap models win. */
const UNKNOWN_PRICE_GUESS = 10

/** Blended $/MTok assuming a 3:1 input:output token ratio. */
export function blendedPrice(p: ModelPricing | null | undefined): number | undefined {
  if (!p || !Number.isFinite(p.inPerMTok) || !Number.isFinite(p.outPerMTok)) return undefined
  return (3 * p.inPerMTok + p.outPerMTok) / 4
}

function ageYears(m: ModelInfo, now: number): number {
  const t = m.createdAt ? Date.parse(m.createdAt) : NaN
  if (!Number.isFinite(t)) return 2
  return Math.min(5, Math.max(0, (now - t) / YEAR_MS))
}

const cheapness = (price: number | undefined) => -Math.log10((price ?? UNKNOWN_PRICE_GUESS) + 0.01)

/** Score for a role; `null` = not eligible. Higher is better. */
export function scoreModel(role: CatalogRole, m: ModelInfo, opts: RoleScoringOptions = {}): number | null {
  if (m.deprecated || isAliasModelId(m.id)) return null
  const now = opts.now ?? Date.now()
  const price = blendedPrice(m.pricing)
  const age = ageYears(m, now)
  switch (role) {
    case 'player': {
      // Cheap + fast; tool calling is mandatory (unknown is not enough).
      if (m.toolCalling !== true) return null
      const minContext = opts.minPlayerContext ?? DEFAULT_MIN_PLAYER_CONTEXT
      if (m.contextWindow !== undefined && m.contextWindow < minContext) return null
      return 10 * cheapness(price) - (price === undefined ? 5 : 0) - (m.contextWindow === undefined ? 2 : 0) - 2 * age
    }
    case 'advisor':
    case 'researcher': {
      // Stronger reasoning; tool calling not required. Price acts as a strength proxy under the ceiling.
      if (opts.advisorMaxPricePerMTok !== undefined && price !== undefined && price > opts.advisorMaxPricePerMTok) return null
      const reasoning = m.reasoning === true ? 20 : m.reasoning === false ? -10 : 0
      const structured = m.structuredOutput === true ? 2 : 0
      const tools = m.toolCalling === true ? 1 : 0
      const strength = price === undefined ? -5 : 5 * Math.log10(price + 0.01)
      const context = m.contextWindow === undefined ? -1 : Math.max(-2, Math.min(2, Math.log2(m.contextWindow / DEFAULT_MIN_PLAYER_CONTEXT)))
      return reasoning + structured + tools + strength + context - 2 * age
    }
    case 'summarizer':
      // Cheapest; tools not needed. Unpriced models only win when nothing is priced.
      return 10 * cheapness(price) - (price === undefined ? 20 : 0) - 0.5 * age
  }
}

export interface Recommendation {
  role: CatalogRole
  model: ModelInfo
  score: number
}

/** Best model for a role from capabilities/pricing; ties: newer, then id. */
export function recommendModel(models: readonly ModelInfo[], role: CatalogRole, opts: RoleScoringOptions = {}): Recommendation | undefined {
  // researcher follows advisor.
  const scoringRole: CatalogRole = role === 'researcher' ? 'advisor' : role
  let best: Recommendation | undefined
  for (const m of models) {
    const score = scoreModel(scoringRole, m, opts)
    if (score === null || !Number.isFinite(score)) continue
    if (
      !best
      || score > best.score + 1e-9
      || (Math.abs(score - best.score) <= 1e-9 && (compareNewer(m, best.model) > 0 || (compareNewer(m, best.model) === 0 && m.id < best.model.id)))
    ) best = { role, model: m, score }
  }
  return best
}

// --- pin / autoUpgrade (pure) -----------------------------------------------------------------------

export interface ModelPin {
  model: 'auto' | string
  autoUpgrade?: boolean
}

export interface ModelSelection {
  role: CatalogRole
  /** Model id to use; undefined when `auto` found no eligible model. */
  model: string | undefined
  info?: ModelInfo
  source: 'auto' | 'pinned' | 'upgraded'
  /** For `upgraded`: the pinned id it replaced. */
  previous?: string
  warnings: string[]
}

/**
 * `auto` → role recommendation. A pin is never changed, except with `autoUpgrade`: then a newer,
 * non-deprecated, non-alias model of the same family (and same `:variant`) replaces it.
 */
export function resolveModelPin(models: readonly ModelInfo[], role: CatalogRole, pin: ModelPin, opts: RoleScoringOptions = {}): ModelSelection {
  const warnings: string[] = []
  const wanted = typeof pin.model === 'string' ? pin.model.trim() : ''
  if (!wanted || wanted === 'auto') {
    const rec = recommendModel(models, role, opts)
    if (!rec) warnings.push(`no eligible model for role '${role}' in the catalog`)
    return { role, model: rec?.model.id, ...(rec ? { info: rec.model } : {}), source: 'auto', warnings }
  }

  const current = models.find(m => m.id === wanted)
  if (!current) warnings.push(models.length ? `pinned model '${wanted}' is not in the provider's model list` : `model list is empty; pinned model '${wanted}' not verified`)
  else if (current.deprecated) warnings.push(`pinned model '${wanted}' is deprecated`)

  if (pin.autoUpgrade) {
    const family = current?.family ?? deriveFamily(wanted)
    const variant = modelVariant(wanted)
    const base: Pick<ModelInfo, 'id' | 'createdAt'> = current ?? { id: wanted }
    let best: ModelInfo | undefined
    for (const m of models) {
      if (m.id === wanted || m.deprecated || modelVariant(m.id) !== variant) continue
      if (/(?:^|[-_.])latest$/i.test(stripVariant(m.id))) continue
      if ((m.family ?? deriveFamily(m.id)) !== family) continue
      if (role === 'player' ? m.toolCalling !== true : m.toolCalling === false && current?.toolCalling === true) continue
      if (compareNewer(m, base) <= 0) continue
      if (!best || compareNewer(m, best) > 0) best = m
    }
    if (best) return { role, model: best.id, info: best, source: 'upgraded', previous: wanted, warnings: [] }
  }
  return { role, model: wanted, ...(current ? { info: current } : {}), source: 'pinned', warnings }
}

// --- catalog ----------------------------------------------------------------------------------------
