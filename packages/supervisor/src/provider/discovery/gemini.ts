// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Source (commit cbf9de29): src/providers/google-ai-studio-model-discovery.ts:1-73, src/oauth/index.ts:1263-1270 (URL/header rule).
// Modified for mc-ai: ModelInfo output, displayName/thinking fields, nextPageToken paging, non-chat SKU filter.
//
// Gemini API anahtarıyla `models.list` (`GET /v1beta/models?pageSize=1000`, `x-goog-api-key`).
// Antigravity `fetchAvailableModels` ALINMAZ (ToS).

import type { ModelInfo } from '../model-info.js'
import {
  DiscoveryError,
  extractEnvelopeRows,
  isValidModelId,
  nowIso,
  plainRecord,
  positiveSafeInteger,
  requestJson,
  trimBaseUrl,
  type ListModelsOptions,
} from './http.js'
import { GOOGLE_IMAGE_OUTPUT_SKU, GOOGLE_NON_CHAT_SKU, isMediaGenerationModelId } from './filters.js'

export const GEMINI_DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta'
const GOOGLE_MODEL_PREFIX = 'models/'
const MAX_GENERATION_METHODS = 32
const MAX_GENERATION_METHOD_LENGTH = 64
const MAX_PAGES = 5
const MAX_PAGE_TOKEN_LENGTH = 4_096

/** `models[]` gövdesini ayrıştırır: `generateContent` destekleyenler, `models/` öneki atılır. */
export function parseGeminiModels(body: unknown, provider: string, fetchedAt: string): { models: ModelInfo[]; nextPageToken?: string } {
  const rows = extractEnvelopeRows(body, ['models'])
  const models: ModelInfo[] = []
  const seen = new Set<string>()
  for (const raw of rows) {
    const row = plainRecord(raw)
    if (!row) continue
    const name = row.name
    const generationMethods = row.supportedGenerationMethods
    if (!isValidModelId(name) || generationMethods === undefined) continue
    if (
      !Array.isArray(generationMethods)
      || generationMethods.length > MAX_GENERATION_METHODS
      || generationMethods.some(method => typeof method !== 'string' || method.length > MAX_GENERATION_METHOD_LENGTH)
    ) continue
    if (!generationMethods.includes('generateContent')) continue

    const id = name.startsWith(GOOGLE_MODEL_PREFIX) ? name.slice(GOOGLE_MODEL_PREFIX.length) : name
    if (!isValidModelId(id) || seen.has(id)) continue
    if (GOOGLE_NON_CHAT_SKU.test(id) || isMediaGenerationModelId(id)) continue
    seen.add(id)

    const contextWindow = positiveSafeInteger(row.inputTokenLimit)
    const maxOutput = positiveSafeInteger(row.outputTokenLimit)
    models.push({
      id,
      provider,
      ...(typeof row.displayName === 'string' && row.displayName.trim() ? { displayName: row.displayName.trim() } : {}),
      ...(contextWindow !== undefined ? { contextWindow } : {}),
      ...(maxOutput !== undefined ? { maxOutput } : {}),
      // Görüntü çıktılı SKU'lar function calling desteklemiyor; diğerleri için liste bilgi vermez.
      toolCalling: GOOGLE_IMAGE_OUTPUT_SKU.test(id) ? false : null,
      reasoning: typeof row.thinking === 'boolean' ? row.thinking : null,
      structuredOutput: null,
      fetchedAt,
    })
  }
  const token = plainRecord(body)?.nextPageToken
  const nextPageToken = typeof token === 'string' && token && token.length <= MAX_PAGE_TOKEN_LENGTH ? token : undefined
  return { models, ...(nextPageToken ? { nextPageToken } : {}) }
}

export async function listGeminiModels(opts: ListModelsOptions = {}): Promise<ModelInfo[]> {
  if (!opts.apiKey) throw new DiscoveryError('config', 'gemini: model listesi için API anahtarı gerekli')
  const provider = opts.provider ?? 'gemini'
  // Sohbet adaptörünün baseUrl'i `…/v1beta/openai` olabilir; liste yerel uçtan alınır.
  const base = trimBaseUrl(opts.baseUrl ?? GEMINI_DEFAULT_BASE_URL).replace(/\/openai$/i, '')
  const fetchedAt = nowIso(opts)
  const out: ModelInfo[] = []
  const seen = new Set<string>()
  let pageToken: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${base}/models?pageSize=1000${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`
    const body = await requestJson(url, {
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      headers: { 'x-goog-api-key': opts.apiKey },
    })
    const parsed = parseGeminiModels(body, provider, fetchedAt)
    for (const m of parsed.models) {
      if (!seen.has(m.id)) {
        seen.add(m.id)
        out.push(m)
      }
    }
    if (!parsed.nextPageToken || parsed.nextPageToken === pageToken) break
    pageToken = parsed.nextPageToken
  }
  return out
}
