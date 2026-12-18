// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Source (commit cbf9de29): src/providers/model-discovery-limits.ts:1-16, src/providers/model-discovery.ts:67-71,
// 293-357, 430-444. Modified for mc-ai: plain fetch, error classification and Retry-After handling are ours.
//
// Model keşfi için ortak HTTP katmanı: sınırlı JSON okuma, model kimliği doğrulama, zarf (envelope) çıkarma
// ve hata sınıflandırma (401/403 → auth, 429 → rate_limit + Retry-After). Gerçek ağ çağrısı yalnız
// çağıranın verdiği `fetch` ile yapılır; testler sahte fetch geçirir.

/** Tüm canlı keşif ayrıştırıcıları için süreç çapında sert sınırlar. */
export const MODEL_DISCOVERY_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
export const MODEL_DISCOVERY_MAX_MODELS = 2_000
export const MODEL_DISCOVERY_MAX_MODEL_ID_LENGTH = 1_024
/** Varsayılan istek zaman aşımı (opencodex ile aynı: 8 sn). */
export const MODEL_DISCOVERY_TIMEOUT_MS = 8_000

const MODEL_ID_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/

/** Katalogda güvenle yayımlanamayacak model kimliklerini reddeder. */
export function isValidModelId(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const normalized = value.trim()
  return Boolean(normalized)
    && normalized === value
    && normalized.length <= MODEL_DISCOVERY_MAX_MODEL_ID_LENGTH
    && !MODEL_ID_CONTROL_CHARS.test(normalized)
}

const TRAILING_SLASHES = /\/+$/
const TRAILING_MODELS = /\/models$/i

/** OpenAI uyumlu bir `baseUrl`'den `/models` adresini kurar (`…/v1` → `…/v1/models`). */
export function providerModelsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(TRAILING_SLASHES, '')
  return `${trimmed.replace(TRAILING_MODELS, '')}/models`
}

export function trimBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(TRAILING_SLASHES, '')
}

function positiveIntegerAtMost(value: number | undefined, hardLimit: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return hardLimit
  return Math.min(Math.floor(value), hardLimit)
}

// --- hata sınıflandırma ---------------------------------------------------------------------------

export type DiscoveryErrorKind =
  | 'auth' // 401/403: anahtar yok/yanlış/yetkisiz
  | 'rate_limit' // 429 (+ Retry-After)
  | 'http' // diğer 2xx dışı yanıtlar
  | 'redirect' // yönlendirme hata sayılır
  | 'timeout'
  | 'aborted' // çağıranın sinyali
  | 'network'
  | 'too_large'
  | 'invalid_json'
  | 'invalid_shape'
  | 'config' // eksik baseUrl/anahtar gibi yapılandırma sorunları

export class DiscoveryError extends Error {
  readonly kind: DiscoveryErrorKind
  readonly status?: number
  /** Yalnız `rate_limit` için: Retry-After'dan çıkarılan bekleme (ms). */
  readonly retryAfterMs?: number
  constructor(kind: DiscoveryErrorKind, message: string, extra: { status?: number; retryAfterMs?: number; cause?: unknown } = {}) {
    super(message, extra.cause === undefined ? undefined : { cause: extra.cause })
    this.name = 'DiscoveryError'
    this.kind = kind
    if (extra.status !== undefined) this.status = extra.status
    if (extra.retryAfterMs !== undefined) this.retryAfterMs = extra.retryAfterMs
  }
}

export function isDiscoveryError(e: unknown): e is DiscoveryError {
  return e instanceof DiscoveryError
}

/** `Retry-After` başlığı: saniye ya da HTTP tarihi. Geçersizse undefined. Üst sınır 1 saat. */
export function parseRetryAfter(value: string | null | undefined, nowMs: number = Date.now()): number | undefined {
  if (value == null) return undefined
  const text = value.trim()
  if (!text) return undefined
  const MAX = 3_600_000
  if (/^\d+(?:\.\d+)?$/.test(text)) return Math.min(Math.round(Number(text) * 1000), MAX)
  const at = Date.parse(text)
  if (!Number.isFinite(at)) return undefined
  return Math.min(Math.max(0, at - nowMs), MAX)
}

/** Günlükler için anahtar/sorgu içermeyen adres (yalnız köken + yol). */
export function safeUrlForLog(url: string): string {
  try {
    const u = new URL(url)
    return `${u.origin}${u.pathname}`
  } catch {
    return '<geçersiz-url>'
  }
}

// --- sınırlı okuma ---------------------------------------------------------------------------------

export type BoundedJsonResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: 'response_too_large' | 'invalid_json' }

function cancelWithoutWaiting(reader: ReadableStreamDefaultReader<Uint8Array>, reason: unknown): void {
  try {
    void reader.cancel(reason).catch(() => undefined)
  } catch {
    // Uyumsuz bir akış cancel()'dan eşzamanlı fırlatabilir.
  }
}

/** Yanıtı JSON.parse serbestçe bellek ayırmadan önce katı bir bayt tavanı altında okur. */
export async function readBoundedJson(response: Response, maxResponseBytes: number): Promise<BoundedJsonResult> {
  const limit = positiveIntegerAtMost(maxResponseBytes, Number.MAX_SAFE_INTEGER)
  const declaredLength = Number(response.headers.get('content-length'))
  if (Number.isFinite(declaredLength) && declaredLength > limit) {
    try {
      void response.body?.cancel(new DOMException('Model discovery response is too large', 'QuotaExceededError')).catch(() => undefined)
    } catch {
      // Yalnız en iyi çaba iptal.
    }
    return { ok: false, reason: 'response_too_large' }
  }

  if (!response.body) return { ok: false, reason: 'invalid_json' }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      if (value.byteLength > limit - total) {
        cancelWithoutWaiting(reader, new DOMException('Model discovery response is too large', 'QuotaExceededError'))
        return { ok: false, reason: 'response_too_large' }
      }
      chunks.push(value)
      total += value.byteLength
    }
  } finally {
    try {
      reader.releaseLock()
    } catch {
      // İptal kilidi kısa süre tutabilir.
    }
  }

  const bytes = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    return { ok: true, value: JSON.parse(text) as unknown }
  } catch {
    return { ok: false, reason: 'invalid_json' }
  }
}

// --- zarf çıkarma ----------------------------------------------------------------------------------

export function plainRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** `{data:[…]}` / `{models:[…]}` gibi zarflardan satır dizisini alır; boyut sınırını uygular. */
export function extractEnvelopeRows(value: unknown, envelopeKeys: readonly string[], maxModels = MODEL_DISCOVERY_MAX_MODELS): unknown[] {
  const record = plainRecord(value)
  if (!record) throw new DiscoveryError('invalid_shape', 'model listesi bir JSON nesnesi değil')
  const rows = envelopeKeys.map(key => record[key]).find(Array.isArray)
  if (!rows) throw new DiscoveryError('invalid_shape', `model listesinde ${envelopeKeys.join('/')} dizisi yok`)
  const limit = positiveIntegerAtMost(maxModels, MODEL_DISCOVERY_MAX_MODELS)
  if (rows.length > limit) throw new DiscoveryError('invalid_shape', `model listesi çok uzun (${rows.length} > ${limit})`)
  return rows
}

// --- istek -----------------------------------------------------------------------------------------

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

export interface RequestJsonOptions {
  fetch?: FetchLike
  signal?: AbortSignal
  headers?: Record<string, string>
  method?: 'GET' | 'POST'
  body?: string
  timeoutMs?: number
  maxBytes?: number
}

function cancelBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined)
  } catch {
    // önemsiz
  }
}

/**
 * Tek bir JSON isteği: zaman aşımı, yönlendirme = hata, 2xx dışı sınıflandırma, sınırlı okuma.
 * Hata her zaman `DiscoveryError`; mesajlarda API anahtarı ya da sorgu dizgisi yer almaz.
 */
export async function requestJson(url: string, opts: RequestJsonOptions = {}): Promise<unknown> {
  const doFetch: FetchLike = opts.fetch ?? ((input, init) => fetch(input, init))
  const timeoutMs = opts.timeoutMs ?? MODEL_DISCOVERY_TIMEOUT_MS
  const timeout = AbortSignal.timeout(timeoutMs)
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout
  const where = safeUrlForLog(url)
  let response: Response
  try {
    response = await doFetch(url, {
      method: opts.method ?? 'GET',
      headers: { accept: 'application/json', ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}), ...opts.headers },
      ...(opts.body !== undefined ? { body: opts.body } : {}),
      redirect: 'error',
      signal,
    })
  } catch (e) {
    if (opts.signal?.aborted) throw new DiscoveryError('aborted', `${where}: istek iptal edildi`, { cause: e })
    if (timeout.aborted) throw new DiscoveryError('timeout', `${where}: ${timeoutMs} ms içinde yanıt yok`, { cause: e })
    throw new DiscoveryError('network', `${where}: ağ hatası (${(e as Error)?.message ?? String(e)})`, { cause: e })
  }

  const status = response.status
  if (status >= 300 && status < 400) {
    cancelBody(response)
    throw new DiscoveryError('redirect', `${where}: yönlendirme (${status}) kabul edilmez`, { status })
  }
  if (status === 401 || status === 403) {
    cancelBody(response)
    throw new DiscoveryError('auth', `${where}: kimlik doğrulama başarısız (${status}); API anahtarını kontrol et`, { status })
  }
  if (status === 429) {
    const retryAfterMs = parseRetryAfter(response.headers.get('retry-after'))
    cancelBody(response)
    throw new DiscoveryError('rate_limit', `${where}: hız sınırı (429)${retryAfterMs !== undefined ? `, ${Math.ceil(retryAfterMs / 1000)} sn sonra` : ''}`, {
      status,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    })
  }
  if (status < 200 || status >= 300) {
    cancelBody(response)
    throw new DiscoveryError('http', `${where}: HTTP ${status}`, { status })
  }

  let result: BoundedJsonResult
  try {
    result = await readBoundedJson(response, opts.maxBytes ?? MODEL_DISCOVERY_MAX_RESPONSE_BYTES)
  } catch (e) {
    if (opts.signal?.aborted) throw new DiscoveryError('aborted', `${where}: istek iptal edildi`, { cause: e })
    if (timeout.aborted) throw new DiscoveryError('timeout', `${where}: yanıt ${timeoutMs} ms içinde okunamadı`, { cause: e })
    throw new DiscoveryError('network', `${where}: yanıt okunamadı`, { cause: e })
  }
  if (!result.ok) {
    throw result.reason === 'response_too_large'
      ? new DiscoveryError('too_large', `${where}: yanıt boyut sınırını aştı`)
      : new DiscoveryError('invalid_json', `${where}: geçersiz JSON`)
  }
  return result.value
}

/** Her sağlayıcı ayrıştırıcısının ortak seçenekleri. */
export interface ListModelsOptions {
  baseUrl?: string
  apiKey?: string
  fetch?: FetchLike
  signal?: AbortSignal
  /** ModelInfo.provider değeri (varsayılan: sağlayıcı türü). */
  provider?: string
  timeoutMs?: number
  /** fetchedAt için saat (test). */
  now?: () => number
}

export function nowIso(opts: { now?: () => number }): string {
  return new Date(opts.now ? opts.now() : Date.now()).toISOString()
}

/** Unix saniyesi ya da ISO dizgiyi ISO 8601'e çevirir; geçersizse undefined. */
export function toIsoDate(value: unknown): string | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value
    const d = new Date(ms)
    return Number.isNaN(d.getTime()) ? undefined : d.toISOString()
  }
  if (typeof value === 'string' && value.trim()) {
    const t = Date.parse(value)
    return Number.isFinite(t) ? new Date(t).toISOString() : undefined
  }
  return undefined
}

export function positiveSafeInteger(...values: unknown[]): number | undefined {
  for (const value of values) {
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  }
  return undefined
}
