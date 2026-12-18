// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Source (commit cbf9de29): src/codex/catalog/parsing.ts:222-248, src/providers/google-vertex-model-discovery.ts:33-35,
// src/providers/model-capability-inference.ts:39-43, src/codex/catalog/model-hints.ts:647-676, 842-905.
// Modified for mc-ai: Codex reasoning-effort and provider-specific branches removed; boolean capability output.
//
// Chat dışı model eleme ve OpenAI uyumlu `/models` satırlarından yetenek/sınır çıkarımı.

import { isValidModelId, plainRecord, positiveSafeInteger } from './http.js'

export const MEDIA_GEN_FAMILIES = [
  'dall-e', 'dalle', 'imagen', 'sora', 'veo', 'flux', 'kling',
  'seedance', 'hailuo', 'stable-diffusion', 'sdxl', 'midjourney',
]

export const MEDIA_GEN_ID_RE = new RegExp(
  `(?:^|[/_-])(?:image|video)(?:[/_-]|$)|(?:^|[/_-])(?:${MEDIA_GEN_FAMILIES.join('|')})(?:[/_-]|$|\\d)`,
  'i',
)

export function isMediaGenerationModelId(id: string): boolean {
  return MEDIA_GEN_ID_RE.test(id)
}

/** OpenAI ince ayar kimlikleri `ft:<taban>:<kurum>:<ek>:<id>` biçimindedir. */
function openAiBaseModelId(id: string): string {
  return id.startsWith('ft:') ? id.slice(3).split(':', 1)[0]! : id
}

/** OpenAI `/v1/models` chat/Responses modelleri ile özel uç modellerini (embedding, tts…) birlikte listeler. */
export function isOpenAiChatModelId(id: string): boolean {
  const base = openAiBaseModelId(id)
  if (!base || isMediaGenerationModelId(base)) return false
  if (/^(?:text-embedding|(?:text|omni)-moderation|whisper|tts|gpt-(?:audio|realtime|live|transcribe|translate)|csam-classifier)(?:-|$)/i.test(base)) return false
  if (/^gpt-4o(?:-mini)?-(?:transcribe|tts|audio|realtime|search-preview)(?:-|$)/i.test(base)) return false
  return !/^(?:(?:text-)?(?:ada|babbage|curie|davinci)|gpt-3[.]5-turbo-instruct|gpt-5-search-api)(?:-|$)/i.test(base)
}

/** Google chat dışı SKU'lar (embedding, tts, transcribe, live). */
export const GOOGLE_NON_CHAT_SKU = /(?:^|-)embedding(?:-|$)|-tts(?:-|$)|-transcribe(?:-|$)|(?:^|-)live(?:-|$)/i
/** Görüntü çıktılı Gemini SKU'ları: model kartlarında function calling desteklenmiyor. */
export const GOOGLE_IMAGE_OUTPUT_SKU = /-image(?:-|$)/i

/** Herhangi bir OpenAI uyumlu uç için genel chat dışı eleme (embedding, rerank, ses, medya). */
const GENERIC_NON_CHAT = /(?:^|[/_:-])(?:embed|embedding|embeddings|rerank|reranker|moderation|whisper|tts|transcribe|asr|speech)(?:[/_:-]|$|\d)/i

export function isLikelyChatModelId(id: string): boolean {
  if (!isValidModelId(id)) return false
  if (isMediaGenerationModelId(id)) return false
  return !GENERIC_NON_CHAT.test(id)
}

/**
 * Aynı model anahtarı: büyük/küçük harf, `vendor/` öneki, nokta↔tire yazımı ve `[...]` soneki yok sayılır.
 * Örn. `anthropic/claude-haiku-5.5` ve `claude-haiku-5-5` → `claude-haiku-5-5`.
 */
export function modelMatchKey(modelId: string): string {
  const bare = modelId.trim().replace(/^~/, '').replace(/\[[^\]]*\]$/, '')
  return bare.slice(bare.lastIndexOf('/') + 1).toLowerCase().replaceAll('.', '-')
}

// --- satırdan yetenek/sınır çıkarımı -------------------------------------------------------------

function normalizedString(value: unknown, maxLength = 64): string | undefined {
  if (typeof value !== 'string') return undefined
  const s = value.trim().toLowerCase()
  return s && s.length <= maxLength ? s : undefined
}

function normalizedStringList(value: unknown, maxItems = 32): string[] {
  if (!Array.isArray(value)) return []
  const out: string[] = []
  for (const raw of value.slice(0, 256)) {
    const n = normalizedString(raw)
    if (n && !out.includes(n)) out.push(n)
    if (out.length >= maxItems) break
  }
  return out
}

/** Satırdaki yetenek beyanlarını tek bir küçük harfli listeye toplar (`tools`, `reasoning`, …). */
export function rowCapabilities(item: Record<string, unknown>): Set<string> {
  const metadata = plainRecord(item.metadata)
  const metadataCapabilities = metadata?.capabilities
  const capabilityRecord = plainRecord(metadataCapabilities) ?? plainRecord(item.capabilities) ?? plainRecord(item.features)
  const out = new Set<string>()
  for (const list of [item.capabilities, item.features, item.supported_features, metadataCapabilities]) {
    for (const capability of normalizedStringList(list)) out.add(capability)
  }
  let inspected = 0
  for (const key in capabilityRecord ?? {}) {
    if (!Object.hasOwn(capabilityRecord!, key)) continue
    if (++inspected > 256 || out.size >= 32) break
    const v = capabilityRecord![key]
    const on = v === true || plainRecord(v)?.supported === true
    if (on) {
      const n = normalizedString(key)
      if (n) out.add(n === 'tool_calling' || n === 'function_calling' ? 'tools' : n)
    }
  }
  for (const field of ['supports_tools', 'supports_tool_calling', 'supports_function_calling', 'tool_call'] as const) {
    if (item[field] === true) out.add('tools')
  }
  for (const field of ['supports_reasoning', 'reasoning'] as const) {
    if (item[field] === true) out.add('reasoning')
  }
  if (out.has('function_calling') || out.has('tool_use') || out.has('function-calling')) out.add('tools')
  if (out.has('thinking')) out.add('reasoning')
  return out
}

export interface RowHints {
  contextWindow?: number
  maxOutput?: number
  toolCalling: boolean | null
  reasoning: boolean | null
}

/** OpenAI uyumlu `/models` satırından bağlam, çıktı, araç ve akıl yürütme ipuçları. */
export function hintsFromModelsRow(item: Record<string, unknown>): RowHints {
  const metadata = plainRecord(item.metadata)
  const limits = plainRecord(metadata?.limits)
  const capabilityRecord = plainRecord(metadata?.capabilities) ?? plainRecord(item.capabilities)
  const meta = plainRecord(item.meta)
  const contextWindow = positiveSafeInteger(
    limits?.max_context_length,
    metadata?.context_length,
    item.context_length,
    item.context_size,
    item.max_model_len,
    item.max_context_length,
    meta?.n_ctx,
    meta?.n_ctx_train,
    capabilityRecord?.context_length,
    item.context_window,
  )
  const maxOutput = positiveSafeInteger(
    capabilityRecord?.max_output_tokens,
    limits?.max_output_tokens,
    metadata?.max_output_tokens,
    item.max_output_tokens,
  )
  const caps = rowCapabilities(item)
  // Beyan yoksa "bilinmiyor" (null): genel uçlar yetenek bildirmez, yokluk desteklenmediği anlamına gelmez.
  const explicitNoTools = item.supports_tools === false || item.supports_function_calling === false || item.tool_call === false
  const toolCalling = caps.has('tools') ? true : explicitNoTools ? false : null
  const reasoning = caps.has('reasoning') ? true : item.supports_reasoning === false ? false : null
  return {
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxOutput !== undefined ? { maxOutput } : {}),
    toolCalling,
    reasoning,
  }
}
