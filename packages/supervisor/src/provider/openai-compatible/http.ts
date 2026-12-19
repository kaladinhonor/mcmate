// Chat Completions HTTP client: one POST with bounded retries, typed errors, usage parsing.
// The API key is read from the environment at call time, used only for the Authorization header of that
// request and scrubbed from every error message (never logged, never stored on an instance).
// Subscription logins (chatgpt-login, copilot-login) pass an AuthSource instead: headers (and optionally the
// base URL) are resolved per attempt, a 401 triggers one forced token refresh, and `safeErrors` keeps provider
// bodies out of error messages (HTTP status + allowlisted error code only).
import { ProviderError, type ProviderErrorKind, type Usage } from '../types.js'

export interface RetryPolicy {
  /** Retries after the first attempt (default 3). */
  max: number
  /** First backoff (default 500 ms); doubles each attempt, ±50% jitter. */
  baseDelayMs: number
  /** Backoff cap (default 30 s). A server-requested wait longer than this is not retried (→ ProviderError). */
  maxDelayMs: number
}

export const DEFAULT_RETRY: RetryPolicy = { max: 3, baseDelayMs: 500, maxDelayMs: 30_000 }

export interface ChatClientOptions {
  baseUrl: string
  /** Env var name holding the key; undefined → no Authorization header (Ollama, local endpoints). */
  apiKeyEnv?: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  retry?: Partial<RetryPolicy>
  /** Per-attempt timeout (default 300 s). */
  requestTimeoutMs?: number
  /** Jitter source (tests). */
  random?: () => number
  extraHeaders?: Record<string, string>
  /** Dynamic credentials (subscription logins); wins over apiKeyEnv. */
  auth?: AuthSource
  /** Error messages carry only the HTTP status and an allowlisted error code (no response body text). */
  safeErrors?: boolean
}

/** Per-request credentials: resolved before every attempt (tokens are refreshed there, never cached here). */
export interface AuthSource {
  resolve(signal?: AbortSignal): Promise<{ headers: Record<string, string>; baseUrl?: string }>
  /** Called once after a 401 before the request is retried (drop the cached token / force a refresh). */
  onUnauthorized?(): void | Promise<void>
}

/** What the agent loop and complete() need from a transport (Chat Completions wire shape). */
export interface ChatTransport {
  /** headers: per-request extras (e.g. a provider session id); credential headers still win. */
  post(body: Record<string, unknown>, signal: AbortSignal, onRetry?: (r: RetryInfo) => void, headers?: Record<string, string>): Promise<ChatResponse>
  getJson?(path: string, signal?: AbortSignal): Promise<unknown>
}

export interface RetryInfo {
  attempt: number
  reason: string
  delayMs: number
  kind: ProviderErrorKind
  resetsAt?: number
}

/** Raw Chat Completions response (fields we read). */
export interface ChatResponse {
  id?: string
  model?: string
  choices?: Array<{ message?: ChatMessage; finish_reason?: string }>
  usage?: Record<string, unknown>
  error?: unknown
}

export type ChatMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string | null; tool_calls?: ChatToolCall[]; reasoning_content?: string }
  | { role: 'tool'; tool_call_id: string; content: string }

export interface ChatToolCall {
  id: string
  type: 'function'
  function: { name: string; arguments: string }
}

const MAX_ERROR_BODY = 300

export function trimBase(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '')
}

/** Resolves the key (or undefined when no apiKeyEnv). Throws auth when the configured env var is empty. */
export function readKey(apiKeyEnv: string | undefined, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!apiKeyEnv) return undefined
  const k = env[apiKeyEnv]?.trim()
  if (!k) throw new ProviderError('auth', `api key env ${apiKeyEnv} is empty`)
  return k
}

/** Removes the key value (and any bearer token) from a message. */
export function scrub(text: string, key: string | undefined): string {
  let t = text
  if (key && key.length >= 4) t = t.split(key).join('***')
  return t.replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***').replace(/\b(sk|or|AIza)[-_A-Za-z0-9]{16,}/g, '***')
}

/** Go-style duration ("1m30s", "250ms", "6s") → ms. */
export function parseDuration(v: string): number | undefined {
  const re = /(\d+(?:\.\d+)?)(ms|h|m|s)/g
  let total = 0
  let matched = ''
  for (const m of v.matchAll(re)) {
    const n = Number(m[1])
    total += m[2] === 'ms' ? n : m[2] === 's' ? n * 1000 : m[2] === 'm' ? n * 60_000 : n * 3_600_000
    matched += m[0]
  }
  return matched && matched === v.trim() ? total : undefined
}

/** Epoch ms when the rate limit resets, from Retry-After / x-ratelimit-reset* headers. */
export function resetsAtFromHeaders(h: Headers, now = Date.now()): number | undefined {
  const ra = h.get('retry-after')
  if (ra) {
    const s = Number(ra)
    if (Number.isFinite(s) && s >= 0) return now + s * 1000
    const d = Date.parse(ra)
    if (Number.isFinite(d)) return d
  }
  const ms = h.get('retry-after-ms')
  if (ms && Number.isFinite(Number(ms))) return now + Number(ms)
  for (const name of ['x-ratelimit-reset', 'x-ratelimit-reset-requests', 'x-ratelimit-reset-tokens']) {
    const v = h.get(name)?.trim()
    if (!v) continue
    const n = Number(v)
    if (Number.isFinite(n)) {
      if (n > 1e12) return n // epoch ms (OpenRouter)
      if (n > 1e9) return n * 1000 // epoch s
      return now + n * 1000 // seconds from now
    }
    const d = parseDuration(v)
    if (d !== undefined) return now + d
  }
  return undefined
}

function errorKindForStatus(status: number): ProviderErrorKind {
  if (status === 429) return 'rate_limit'
  if (status === 401 || status === 403) return 'auth'
  if (status === 402) return 'billing'
  return 'other'
}

/** A redirect answer (fetch with redirect: 'manual'): 3xx, or an opaque redirect in browser-like runtimes. */
function isRedirect(res: Response): boolean {
  return res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)
}

/** Not retried: the request is refused, the credentials stay with the configured address. */
function redirectError(res: Response): ProviderError {
  void res.body?.cancel().catch(() => {})
  return new ProviderError('other', `the provider answered with a redirect (HTTP ${res.status || 'opaque'}); redirects are not followed, check the base URL`)
}

function retryableStatus(status: number): boolean {
  return status === 429 || status === 408 || status === 409 || status >= 500
}

function bodyMessage(text: string): string {
  try {
    const j = JSON.parse(text) as { error?: { message?: unknown } | string; message?: unknown }
    const m = typeof j.error === 'string' ? j.error : typeof j.error?.message === 'string' ? j.error.message : typeof j.message === 'string' ? j.message : ''
    if (m) return m.slice(0, MAX_ERROR_BODY)
  } catch {
    /* not JSON */
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_BODY)
}

/** Provider error codes that may appear in safe error messages (everything else becomes `other`). */
export const SAFE_ERROR_CODES: ReadonlySet<string> = new Set([
  'invalid_api_key', 'invalid_request_error', 'authentication_error', 'unauthorized', 'forbidden', 'token_expired',
  'insufficient_quota', 'rate_limit_exceeded', 'rate_limit_error', 'usage_limit_reached', 'usage_not_included', 'quota_exceeded',
  'model_not_found', 'model_not_supported', 'unsupported_model', 'unsupported_parameter', 'unsupported_value', 'context_length_exceeded',
  'not_found', 'server_error', 'overloaded', 'service_unavailable', 'bad_request', 'invalid_prompt', 'content_filter',
])

/** Allowlisted error code from a provider error body (`error.code`, `error.type`, `error` string, `code`). */
export function safeErrorCode(text: string): string | undefined {
  let j: any
  try {
    j = JSON.parse(text)
  } catch {
    return undefined
  }
  const e = j?.error ?? j?.detail
  const candidates = [e?.code, e?.type, typeof e === 'string' ? e : undefined, j?.code, j?.type]
  for (const c of candidates) if (typeof c === 'string' && SAFE_ERROR_CODES.has(c)) return c
  return undefined
}

function safeMessage(status: number, text: string): string {
  return `HTTP ${status} code=${safeErrorCode(text) ?? 'other'}`
}

/** Abortable sleep; abort → ProviderError('aborted'). */
export function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new ProviderError('aborted', 'aborted'))
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(new ProviderError('aborted', 'aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class ChatClient implements ChatTransport {
  private readonly retry: RetryPolicy

  constructor(private readonly o: ChatClientOptions) {
    this.retry = { ...DEFAULT_RETRY, ...o.retry }
  }

  get url(): string {
    return `${trimBase(this.o.baseUrl)}/chat/completions`
  }

  private backoff(attempt: number): number {
    const r = (this.o.random ?? Math.random)()
    const base = this.retry.baseDelayMs * 2 ** (attempt - 1)
    return Math.min(this.retry.maxDelayMs, Math.round(base * (0.5 + r)))
  }

  /**
   * POST /chat/completions. Retries 429 / 408 / 409 / 5xx / network errors up to `retry.max` times
   * (exponential backoff + jitter, Retry-After honoured). 401/403 → auth, 402 → billing, other 4xx → other,
   * all without retry. `onRetry` is called before each wait. Abort → ProviderError('aborted').
   */
  async post(body: Record<string, unknown>, signal: AbortSignal, onRetry?: (r: RetryInfo) => void, headers?: Record<string, string>): Promise<ChatResponse> {
    return this.postRaw('/chat/completions', body, signal, onRetry, async (res, secrets) => {
      const text = await res.text()
      let json: ChatResponse
      try {
        json = JSON.parse(text) as ChatResponse
      } catch {
        throw new ProviderError('other', `invalid JSON response (HTTP ${res.status})`)
      }
      if (json && json.error && !json.choices) {
        if (this.o.safeErrors) throw new ProviderError('other', `provider error code=${safeErrorCode(text) ?? 'other'}`)
        const msg = typeof json.error === 'string' ? json.error : bodyMessage(JSON.stringify({ error: json.error }))
        throw new ProviderError('other', scrubAll(`provider error: ${msg}`, secrets))
      }
      return json
    }, headers)
  }

  /** Credentials for one attempt: AuthSource headers (+ base URL) or the env key. Returns the secret values for scrubbing. */
  private async credentials(signal?: AbortSignal): Promise<{ headers: Record<string, string>; baseUrl: string; secrets: string[] }> {
    if (this.o.auth) {
      let r: { headers: Record<string, string>; baseUrl?: string }
      try {
        r = await this.o.auth.resolve(signal)
      } catch (e) {
        if (e instanceof ProviderError) throw e
        if (signal?.aborted) throw new ProviderError('aborted', 'aborted')
        // Auth helpers already produce token-free messages (status + allowlisted code).
        throw new ProviderError('auth', (e as Error)?.message ?? 'authentication failed')
      }
      const secrets = Object.entries(r.headers)
        .filter(([k]) => /authorization|token|key|cookie/i.test(k))
        .map(([, v]) => v.replace(/^(bearer|token)\s+/i, ''))
      return { headers: r.headers, baseUrl: r.baseUrl ?? this.o.baseUrl, secrets }
    }
    const key = readKey(this.o.apiKeyEnv, this.o.env ?? process.env)
    return { headers: key ? { authorization: `Bearer ${key}` } : {}, baseUrl: this.o.baseUrl, secrets: key ? [key] : [] }
  }

  /**
   * POST {baseUrl}{path} with the retry / error policy of post(); `readOk` turns a 2xx response into the result
   * (it may throw ProviderError, which is not retried). Shared by the Chat Completions and Responses transports.
   */
  async postRaw<T>(
    path: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
    onRetry: ((r: RetryInfo) => void) | undefined,
    readOk: (res: Response, secrets: string[]) => Promise<T>,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const payload = JSON.stringify(body)
    const doFetch = this.o.fetchImpl ?? fetch
    let refreshedAfter401 = false
    for (let attempt = 0; ; attempt++) {
      if (signal.aborted) throw new ProviderError('aborted', 'aborted')
      const cred = await this.credentials(signal)
      const headers: Record<string, string> = { 'content-type': 'application/json', accept: 'application/json', ...this.o.extraHeaders, ...extraHeaders, ...cred.headers }
      let failure: ProviderError
      let retryable: boolean
      const timeout = AbortSignal.timeout(this.o.requestTimeoutMs ?? 300_000)
      try {
        // Görev 35 E10: never follow a redirect (the key and the session header would travel to the new address).
        const res = await doFetch(`${trimBase(cred.baseUrl)}${path}`, { method: 'POST', headers, body: payload, redirect: 'manual', signal: AbortSignal.any([signal, timeout]) })
        if (isRedirect(res)) throw redirectError(res)
        if (res.ok) return await readOk(res, cred.secrets)
        const text = await res.text()
        if (res.status === 401 && this.o.auth?.onUnauthorized && !refreshedAfter401) {
          // Expired / revoked short-lived token: refresh once, retry immediately (not counted as a retry).
          refreshedAfter401 = true
          await this.o.auth.onUnauthorized()
          attempt--
          continue
        }
        const kind = errorKindForStatus(res.status)
        const resetsAt = kind === 'rate_limit' ? (resetsAtFromHeaders(res.headers) ?? undefined) : undefined
        failure = new ProviderError(kind, this.o.safeErrors ? safeMessage(res.status, text) : scrubAll(`HTTP ${res.status}: ${bodyMessage(text)}`, cred.secrets), resetsAt)
        retryable = retryableStatus(res.status)
      } catch (e) {
        if (e instanceof ProviderError) throw e
        if (signal.aborted) throw new ProviderError('aborted', 'aborted')
        const timedOut = timeout.aborted
        const msg = timedOut ? 'request timed out' : this.o.safeErrors ? 'network error' : `network error: ${(e as Error)?.message ?? String(e)}`
        failure = new ProviderError('other', scrubAll(msg, cred.secrets))
        retryable = true
      }
      if (!retryable || attempt >= this.retry.max) throw failure
      let delayMs = this.backoff(attempt + 1)
      if (failure.resetsAt !== undefined) {
        const wait = failure.resetsAt - Date.now()
        if (wait > this.retry.maxDelayMs) throw failure // long reset: let the caller's gate handle it
        delayMs = Math.max(delayMs, wait)
      }
      onRetry?.({ attempt: attempt + 1, reason: failure.message, delayMs, kind: failure.kind, ...(failure.resetsAt !== undefined ? { resetsAt: failure.resetsAt } : {}) })
      await sleep(delayMs, signal)
    }
  }

  /** GET {baseUrl}{path} or an absolute URL (minimal listing; richer discovery lives in provider/discovery). */
  async getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    const cred = await this.credentials(signal)
    const headers: Record<string, string> = { accept: 'application/json', ...this.o.extraHeaders, ...cred.headers }
    let res: Response
    try {
      const url = /^https?:\/\//i.test(path) ? path : `${trimBase(cred.baseUrl)}${path}`
      res = await (this.o.fetchImpl ?? fetch)(url, { headers, redirect: 'manual', ...(signal ? { signal } : {}) })
    } catch (e) {
      if (signal?.aborted) throw new ProviderError('aborted', 'aborted')
      throw new ProviderError('other', this.o.safeErrors ? 'network error' : scrubAll(`network error: ${(e as Error)?.message ?? String(e)}`, cred.secrets))
    }
    if (isRedirect(res)) throw redirectError(res)
    const text = await res.text()
    if (!res.ok) {
      const kind = errorKindForStatus(res.status)
      const msg = this.o.safeErrors ? safeMessage(res.status, text) : scrubAll(`HTTP ${res.status}: ${bodyMessage(text)}`, cred.secrets)
      throw new ProviderError(kind, msg, kind === 'rate_limit' ? resetsAtFromHeaders(res.headers) : undefined)
    }
    try {
      return JSON.parse(text)
    } catch {
      throw new ProviderError('other', 'invalid JSON response')
    }
  }
}

/** scrub() over several secret values. */
export function scrubAll(text: string, secrets: readonly string[]): string {
  let t = scrub(text, undefined)
  for (const s of secrets) if (s && s.length >= 4) t = t.split(s).join('***')
  return t
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0
}

/**
 * Chat Completions `usage` → Usage delta + provider-reported cost.
 * prompt_tokens includes cached tokens (OpenAI / OpenRouter): `input` = prompt − cached read − cache write,
 * so estimateCost doesn't double count. Cost: OpenRouter `usage.cost` (USD) when reported.
 */
export function parseUsage(u: unknown): { usage: Usage; costUsd: number | null } {
  const o = (typeof u === 'object' && u !== null ? u : {}) as Record<string, any>
  const details = (typeof o.prompt_tokens_details === 'object' && o.prompt_tokens_details) || {}
  // Görev 20 A43(2): `prompt_tokens` (OpenAI / OpenRouter / DeepSeek) includes cached tokens; Anthropic-style
  // `input_tokens` does not, so nothing is subtracted there. DeepSeek reports cache hits as prompt_cache_hit_tokens.
  const inclusive = o.prompt_tokens !== undefined && o.prompt_tokens !== null
  const prompt = num(inclusive ? o.prompt_tokens : o.input_tokens)
  const cacheRead = num(details.cached_tokens ?? o.cache_read_input_tokens ?? o.prompt_cache_hit_tokens)
  const cacheWrite = num(details.cache_write_tokens ?? o.cache_creation_input_tokens)
  const output = num(o.completion_tokens ?? o.output_tokens)
  const usage: Usage = { input: inclusive ? Math.max(0, prompt - cacheRead - cacheWrite) : prompt, output, cacheRead, cacheWrite }
  const c = o.cost
  const costUsd = typeof c === 'number' && Number.isFinite(c) && c >= 0 ? c : typeof c === 'string' && Number.isFinite(Number(c)) && c.trim() !== '' ? Number(c) : null
  return { usage, costUsd }
}

export function addUsage(a: Usage, b: Usage): Usage {
  return { input: a.input + b.input, output: a.output + b.output, cacheRead: a.cacheRead + b.cacheRead, cacheWrite: a.cacheWrite + b.cacheWrite }
}

export const ZERO_USAGE: Readonly<Usage> = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

/**
 * Command Code Provider API: requests to /chat/completions, /responses and /messages carry one stable session id per
 * conversation in this header (required for GOAT / Pro / Max from 2026-12-23 00:00 UTC; https://commandcode.ai/docs/provider#session-id).
 */
export const COMMANDCODE_SESSION_HEADER = 'CommandCode-Session-Id'

/** The session header a base URL needs (Command Code host only), or undefined. */
export function sessionHeaderFor(baseUrl: string | undefined): string | undefined {
  if (!baseUrl) return undefined
  try {
    return new URL(baseUrl).hostname.toLowerCase() === 'api.commandcode.ai' ? COMMANDCODE_SESSION_HEADER : undefined
  } catch {
    return undefined
  }
}

/** A client-supplied session id usable as a header value (printable ASCII, 1-256 characters), else undefined. */
export function validSessionId(v: unknown): string | undefined {
  return typeof v === 'string' && /^[ -~]{1,256}$/.test(v) ? v : undefined
}
