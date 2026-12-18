// Görev 12 B1-B: Anthropic API anahtarıyla model listesi (`GET /v1/models`, `x-api-key`).
// Abonelik OAuth'uyla (Claude hesabı) liste ALINMAZ (ToS); bu dosya yalnız API anahtarı yolunu bilir.

import type { ModelInfo } from '../model-info.js'
import {
  DiscoveryError,
  extractEnvelopeRows,
  isValidModelId,
  nowIso,
  plainRecord,
  positiveSafeInteger,
  requestJson,
  toIsoDate,
  trimBaseUrl,
  type ListModelsOptions,
} from './http.js'

export const ANTHROPIC_DEFAULT_BASE_URL = 'https://api.anthropic.com'
export const ANTHROPIC_VERSION = '2023-06-01'
const MAX_PAGES = 5

/** `capabilities` ağacında bir yaprağın `supported` değeri (yoksa undefined). */
function supported(node: unknown): boolean | undefined {
  const r = plainRecord(node)
  return typeof r?.supported === 'boolean' ? r.supported : undefined
}

/** Ağaçta herhangi bir alt düğümde `supported: true` var mı (ör. `thinking.types.adaptive`). */
function anySupported(node: unknown, depth = 0): boolean {
  const r = plainRecord(node)
  if (!r || depth > 4) return false
  if (r.supported === true) return true
  return Object.values(r).some(v => anySupported(v, depth + 1))
}

export function parseAnthropicModelRow(raw: unknown, provider: string, fetchedAt: string): ModelInfo | undefined {
  const row = plainRecord(raw)
  if (!row || !isValidModelId(row.id)) return undefined
  const caps = plainRecord(row.capabilities)
  const contextWindow = positiveSafeInteger(row.max_input_tokens)
  const maxOutput = positiveSafeInteger(row.max_tokens)
  const createdAt = toIsoDate(row.created_at)
  const thinking = caps?.thinking
  const reasoning = caps === undefined ? null : supported(thinking) ?? (thinking !== undefined ? anySupported(thinking) : null)
  const structuredOutput = caps === undefined ? null : supported(caps.structured_outputs) ?? null
  // Ağaçta araç kullanımı yaprağı yok; bilinmiyor (models.dev zenginleştirir).
  const toolLeaf = supported(caps?.tool_use) ?? supported(caps?.tools)
  return {
    id: row.id,
    provider,
    ...(typeof row.display_name === 'string' && row.display_name.trim() ? { displayName: row.display_name.trim() } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutput !== undefined ? { maxOutput } : {}),
    toolCalling: toolLeaf ?? null,
    reasoning,
    structuredOutput,
    ...(createdAt ? { createdAt } : {}),
    fetchedAt,
  }
}

/** Yanıt gövdesini ayrıştırır (test ve sayfalama için ayrı). */
export function parseAnthropicModels(body: unknown, provider: string, fetchedAt: string): { models: ModelInfo[]; hasMore: boolean; lastId?: string } {
  const rows = extractEnvelopeRows(body, ['data'])
  const models: ModelInfo[] = []
  for (const raw of rows) {
    const m = parseAnthropicModelRow(raw, provider, fetchedAt)
    if (m) models.push(m)
  }
  const rec = plainRecord(body)!
  const lastId = typeof rec.last_id === 'string' && rec.last_id ? rec.last_id : undefined
  return { models, hasMore: rec.has_more === true, ...(lastId ? { lastId } : {}) }
}

export async function listAnthropicModels(opts: ListModelsOptions = {}): Promise<ModelInfo[]> {
  if (!opts.apiKey) throw new DiscoveryError('config', 'anthropic: model listesi için API anahtarı gerekli (abonelik girişiyle liste alınmaz)')
  const provider = opts.provider ?? 'anthropic'
  const base = trimBaseUrl(opts.baseUrl ?? ANTHROPIC_DEFAULT_BASE_URL).replace(/\/v1$/i, '')
  const fetchedAt = nowIso(opts)
  const out: ModelInfo[] = []
  const seen = new Set<string>()
  let afterId: string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${base}/v1/models?limit=1000${afterId ? `&after_id=${encodeURIComponent(afterId)}` : ''}`
    const body = await requestJson(url, {
      ...(opts.fetch ? { fetch: opts.fetch } : {}),
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      headers: { 'x-api-key': opts.apiKey, 'anthropic-version': ANTHROPIC_VERSION },
    })
    const parsed = parseAnthropicModels(body, provider, fetchedAt)
    for (const m of parsed.models) {
      if (!seen.has(m.id)) {
        seen.add(m.id)
        out.push(m)
      }
    }
    if (!parsed.hasMore || !parsed.lastId || parsed.lastId === afterId) break
    afterId = parsed.lastId
  }
  return out
}
