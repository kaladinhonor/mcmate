// Görev 12 B1-B: OpenAI (`GET /v1/models`, Bearer) ve genel OpenAI uyumlu (`custom`, `GET {baseUrl}/models`)
// model listeleri. ChatGPT aboneliğinin iç uçları (chatgpt.com/backend-api) ALINMAZ (ToS).

import type { ModelInfo } from '../model-info.js'
import {
  DiscoveryError,
  extractEnvelopeRows,
  isValidModelId,
  nowIso,
  plainRecord,
  providerModelsUrl,
  requestJson,
  toIsoDate,
  type ListModelsOptions,
} from './http.js'
import { hintsFromModelsRow, isLikelyChatModelId, isOpenAiChatModelId } from './filters.js'

export const OPENAI_DEFAULT_BASE_URL = 'https://api.openai.com/v1'

export interface ParseOpenAiOptions {
  provider: string
  fetchedAt: string
  /** Satır kabul filtresi (varsayılan: genel chat dışı eleme). */
  accept?: (id: string) => boolean
}

/** `{data:[{id, created, owned_by, …}]}` (ya da üst düzey dizi) gövdesini ayrıştırır. */
export function parseOpenAiCompatibleModels(body: unknown, opts: ParseOpenAiOptions): ModelInfo[] {
  const rows = Array.isArray(body) ? body : extractEnvelopeRows(body, ['data'])
  const accept = opts.accept ?? isLikelyChatModelId
  const out: ModelInfo[] = []
  const seen = new Set<string>()
  for (const raw of rows) {
    const row = plainRecord(raw)
    if (!row || !isValidModelId(row.id) || seen.has(row.id) || !accept(row.id)) continue
    seen.add(row.id)
    const hints = hintsFromModelsRow(row)
    const createdAt = toIsoDate(row.created) ?? toIsoDate(row.created_at)
    const shutdown = row.shutdown_date ?? row.deprecation_date
    out.push({
      id: row.id,
      provider: opts.provider,
      ...(typeof row.name === 'string' && row.name.trim() && row.name !== row.id ? { displayName: row.name.trim() } : {}),
      ...(hints.contextWindow !== undefined ? { contextWindow: hints.contextWindow } : {}),
      ...(hints.maxOutput !== undefined ? { maxOutput: hints.maxOutput } : {}),
      toolCalling: hints.toolCalling,
      reasoning: hints.reasoning,
      structuredOutput: null,
      ...(createdAt ? { createdAt } : {}),
      // Kapanış tarihi ilan edilmiş model kullanımdan kalkıyor demektir.
      ...(toIsoDate(shutdown) ? { deprecated: true } : {}),
      fetchedAt: opts.fetchedAt,
    })
  }
  return out
}

function requestModels(url: string, opts: ListModelsOptions): Promise<unknown> {
  return requestJson(url, {
    ...(opts.fetch ? { fetch: opts.fetch } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    headers: opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {},
  })
}

export async function listOpenAiModels(opts: ListModelsOptions = {}): Promise<ModelInfo[]> {
  if (!opts.apiKey) throw new DiscoveryError('config', 'openai: model listesi için API anahtarı gerekli')
  const body = await requestModels(providerModelsUrl(opts.baseUrl ?? OPENAI_DEFAULT_BASE_URL), opts)
  return parseOpenAiCompatibleModels(body, { provider: opts.provider ?? 'openai', fetchedAt: nowIso(opts), accept: isOpenAiChatModelId })
}

/** Genel OpenAI uyumlu uç (LM Studio, llama.cpp, opencodex, vLLM…). Anahtar isteğe bağlı. */
export async function listCustomModels(opts: ListModelsOptions = {}): Promise<ModelInfo[]> {
  if (!opts.baseUrl) throw new DiscoveryError('config', 'custom: baseUrl gerekli')
  const body = await requestModels(providerModelsUrl(opts.baseUrl), opts)
  return parseOpenAiCompatibleModels(body, { provider: opts.provider ?? 'custom', fetchedAt: nowIso(opts) })
}
