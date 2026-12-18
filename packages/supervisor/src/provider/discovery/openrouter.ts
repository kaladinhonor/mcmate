// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Source (commit cbf9de29): src/usage/price-catalog.ts:84-88, 131-148 (rate parsing, per-token → per-MTok),
// src/codex/catalog/parsing.ts:265-269 (media model exclusion). Modified for mc-ai: ModelInfo output;
// supported_parameters, created and expiration_date reading are ours (opencodex does not read them).
//
// OpenRouter `GET /api/v1/models`: fiyat (USD/token → $/MTok), `supported_parameters ∋ tools`, bağlam.

import type { ModelInfo, ModelPricing } from '../model-info.js'
import {
  extractEnvelopeRows,
  isValidModelId,
  nowIso,
  plainRecord,
  positiveSafeInteger,
  providerModelsUrl,
  requestJson,
  toIsoDate,
  type ListModelsOptions,
} from './http.js'
import { isMediaGenerationModelId } from './filters.js'

export const OPENROUTER_DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1'

const rate = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && v.trim() ? Number(v) : v
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : undefined
}
const perMillion = (v: unknown): number | undefined => {
  const n = rate(v)
  // Kayan nokta gürültüsünü (0.1 * 1e6 = 100000.00000000001) temizle.
  return n === undefined ? undefined : Math.round(n * 1_000_000 * 1e6) / 1e6
}

/** OpenRouter `pricing` (USD/token, dizgi) → $/MTok. Girdi ya da çıktı yoksa null. Negatif (-1 = değişken) null. */
export function openRouterPricing(value: unknown): ModelPricing | null {
  const p = plainRecord(value)
  if (!p) return null
  const inPerMTok = perMillion(p.prompt)
  const outPerMTok = perMillion(p.completion)
  if (inPerMTok === undefined || outPerMTok === undefined) return null
  const cacheRead = perMillion(p.input_cache_read)
  const cacheWrite = perMillion(p.input_cache_write)
  return {
    inPerMTok,
    outPerMTok,
    ...(cacheRead !== undefined ? { cacheReadPerMTok: cacheRead } : {}),
    ...(cacheWrite !== undefined ? { cacheWritePerMTok: cacheWrite } : {}),
  }
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((s): s is string => typeof s === 'string').map(s => s.toLowerCase()) : undefined
}

export function parseOpenRouterModels(body: unknown, provider: string, fetchedAt: string): ModelInfo[] {
  const rows = extractEnvelopeRows(body, ['data'])
  const out: ModelInfo[] = []
  const seen = new Set<string>()
  for (const raw of rows) {
    const row = plainRecord(raw)
    if (!row || !isValidModelId(row.id) || seen.has(row.id)) continue
    const arch = plainRecord(row.architecture)
    const outputs = stringList(arch?.output_modalities)
    // Metin üretmeyen (yalnız görüntü/ses) modeller chat için değil.
    if (outputs && !outputs.includes('text')) continue
    if (!outputs && isMediaGenerationModelId(row.id)) continue
    seen.add(row.id)
    const params = stringList(row.supported_parameters)
    const top = plainRecord(row.top_provider)
    const contextWindow = positiveSafeInteger(row.context_length, top?.context_length)
    const maxOutput = positiveSafeInteger(top?.max_completion_tokens)
    const createdAt = toIsoDate(row.created)
    const expiration = row.expiration_date
    out.push({
      id: row.id,
      provider,
      ...(typeof row.name === 'string' && row.name.trim() ? { displayName: row.name.trim() } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutput !== undefined ? { maxOutput } : {}),
      toolCalling: params ? params.includes('tools') : null,
      reasoning: params ? params.includes('reasoning') || params.includes('include_reasoning') : null,
      structuredOutput: params ? params.includes('structured_outputs') || params.includes('response_format') : null,
      pricing: openRouterPricing(row.pricing),
      ...(createdAt ? { createdAt } : {}),
      ...(expiration !== undefined && expiration !== null && expiration !== '' ? { deprecated: true } : {}),
      fetchedAt,
    })
  }
  return out
}

/** Anahtar isteğe bağlı (uç anahtarsız da yanıt verir). */
export async function listOpenRouterModels(opts: ListModelsOptions = {}): Promise<ModelInfo[]> {
  const body = await requestJson(providerModelsUrl(opts.baseUrl ?? OPENROUTER_DEFAULT_BASE_URL), {
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    headers: opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {},
  })
  return parseOpenRouterModels(body, opts.provider ?? 'openrouter', nowIso(opts))
}
