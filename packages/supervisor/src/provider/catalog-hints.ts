// Görev 20 A4/A23(4): model facts (pricing, reasoning, structured output) for the production provider instances,
// read synchronously from the model catalog cache that `mcmate models` writes (`<root>/.runtime/models-cache.json`:
// the provider's cached list + models.dev enrichment). No network: a missing or corrupt cache means "no hints"
// (the previous behaviour). MCMATE_PROVIDER_CATALOG=0 turns the lookup off (old behaviour: no catalog).
import { readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { rootDir } from '../settings/paths.js'
import { CACHE_VERSION, MODELS_CACHE_FILE, MODELS_DEV_VENDOR, enrichModel, lookupEnrichment, type EnrichmentEntry } from './catalog/models.js'
import type { ModelInfo, ModelPricing, ProviderKind } from './model-info.js'

export type CatalogHints = Pick<ModelInfo, 'structuredOutput' | 'reasoning' | 'pricing' | 'contextWindow'>

interface RawCache {
  version?: unknown
  providers?: Record<string, { models?: unknown }>
  enrichment?: { vendors?: Record<string, Record<string, EnrichmentEntry>> }
}

let memo: { file: string; mtimeMs: number; data: RawCache | null } | undefined

/** `<root>/.runtime/models-cache.json` (MCMATE_ROOT honoured). */
export function catalogCacheFile(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(rootDir(env), MODELS_CACHE_FILE)
}

function readCache(file: string): RawCache | null {
  let mtimeMs = -1
  try {
    mtimeMs = statSync(file).mtimeMs
  } catch {
    return null
  }
  if (memo && memo.file === file && memo.mtimeMs === mtimeMs) return memo.data
  let data: RawCache | null = null
  try {
    const j = JSON.parse(readFileSync(file, 'utf8')) as RawCache
    data = j && typeof j === 'object' && j.version === CACHE_VERSION ? j : null
  } catch {
    data = null
  }
  memo = { file, mtimeMs, data }
  return data
}

export function catalogEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.MCMATE_PROVIDER_CATALOG !== '0'
}

/**
 * Model hints for one configured provider (`providers.<name>`, kind) from the catalog cache; undefined when unknown.
 * Order: the provider's own cached model row (enriched), else the models.dev vendor entry for the kind.
 */
export function catalogHintsFor(provider: { name?: string; kind: ProviderKind }, model: string, o: { env?: NodeJS.ProcessEnv; file?: string } = {}): Partial<CatalogHints> | undefined {
  const env = o.env ?? process.env
  if (!catalogEnabled(env) || !model) return undefined
  const cache = readCache(o.file ?? catalogCacheFile(env))
  if (!cache) return undefined
  const vendor = MODELS_DEV_VENDOR[provider.kind]
  const vendorEntries = vendor ? cache.enrichment?.vendors?.[vendor] : undefined
  const entry = vendorEntries && typeof vendorEntries === 'object' ? lookupEnrichment(vendorEntries, model) : undefined
  const rows = provider.name ? cache.providers?.[provider.name]?.models : undefined
  const row = Array.isArray(rows) ? (rows as ModelInfo[]).find((m) => m && m.id === model) : undefined
  const info = row || entry ? enrichModel({ ...(row ?? {}), id: model, provider: provider.name ?? provider.kind, fetchedAt: row?.fetchedAt ?? '' }, entry) : undefined
  if (!info) return undefined
  const out: Partial<CatalogHints> = {}
  if (typeof info.reasoning === 'boolean') out.reasoning = info.reasoning
  if (typeof info.structuredOutput === 'boolean') out.structuredOutput = info.structuredOutput
  if (typeof info.contextWindow === 'number') out.contextWindow = info.contextWindow
  if (validPricing(info.pricing)) out.pricing = { ...info.pricing }
  return Object.keys(out).length ? out : undefined
}

function validPricing(p: unknown): p is ModelPricing {
  const x = p as ModelPricing | null | undefined
  return !!x && typeof x.inPerMTok === 'number' && typeof x.outPerMTok === 'number' && Number.isFinite(x.inPerMTok) && Number.isFinite(x.outPerMTok)
}

/** Catalog pricing for one provider/model, or null. */
export function catalogPricingFor(provider: { name?: string; kind: ProviderKind }, model: string, o: { env?: NodeJS.ProcessEnv; file?: string } = {}): ModelPricing | null {
  return catalogHintsFor(provider, model, o)?.pricing ?? null
}
