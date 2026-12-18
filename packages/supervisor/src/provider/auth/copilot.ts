// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Source (commit cbf9de29): src/oauth/github-copilot.ts:9-35 (client id, endpoints, editor headers), 107-136
// (Copilot API host allowlist), 138-243 (device authorization + polling: authorization_pending, slow_down +5 s,
// expired_token, access_denied), 245-306 (GitHub refresh grant, copilot_internal token exchange and expiry),
// src/providers/github-copilot-transport.ts:30-55 (editor headers on chat requests). Modified for mc-ai: our own
// secrets store, injectable URLs / clock / sleep for tests, no identity lookup or account pool, honest mcmate
// client headers, error messages with HTTP status + allowlisted OAuth code only.
//
// GitHub Copilot subscription login (TASARIM §20.B; opt-in, experimental): GitHub OAuth device flow with the
// public VS Code GitHub app client id → GitHub token in the local secrets store → short-lived Copilot API token
// (copilot_internal/v2/token), cached in memory and re-exchanged before it expires. Tokens are never logged.
import type { AuthSource } from '../openai-compatible/http.js'
import { SecretsStore } from './chatgpt.js'

/**
 * Public client id of the VS Code GitHub app (device flow: public client, no secret; not a credential). A deployment
 * with its own registered GitHub app sets MCMATE_COPILOT_CLIENT_ID (subscription-plugins.ts). The login is a warned opt-in.
 */
export const COPILOT_GITHUB_CLIENT_ID = 'Iv1.b507a08c87ecfe98'
export const COPILOT_GITHUB_URL = 'https://github.com'
export const COPILOT_TOKEN_EXCHANGE_URL = 'https://api.github.com/copilot_internal/v2/token'
export const COPILOT_DEFAULT_API_BASE = 'https://api.githubcopilot.com'
const OAUTH_SCOPE = 'read:user'
const DEFAULT_POLL_INTERVAL_MS = 5000
const DEFAULT_DEVICE_TTL_MS = 15 * 60_000
const MIN_POLL_MS = 1000
/** Re-exchange the Copilot token when it expires within this window. */
const COPILOT_REFRESH_SKEW_MS = 2 * 60_000
const FETCH_TIMEOUT_MS = 30_000
const SAFE_OAUTH_CODES = new Set(['invalid_grant', 'access_denied', 'expired_token', 'bad_refresh_token', 'unsupported_grant_type', 'incorrect_device_code', 'incorrect_client_credentials', 'device_flow_disabled', 'bad_verification_code'])

/** Honest client fingerprint (Copilot chat requires editor headers; the integration id is the public chat one). */
export const COPILOT_EDITOR_HEADERS: Readonly<Record<string, string>> = Object.freeze({
  'editor-version': 'mcmate/0.1.0',
  'editor-plugin-version': 'mcmate/0.1.0',
  'copilot-integration-id': 'vscode-chat',
  'user-agent': 'mcmate',
})

function waitShared<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p
  if (signal.aborted) return Promise.reject(new CopilotAuthError('Copilot token request cancelled'))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new CopilotAuthError('Copilot token request cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => (signal.removeEventListener('abort', onAbort), resolve(v)),
      (e) => (signal.removeEventListener('abort', onAbort), reject(e)),
    )
  })
}

export interface CopilotCredentials {
  /** Durable GitHub OAuth token (gho_… or the access token of an expiring-token app). */
  github: string
  /** ghr_… refresh token (expiring-token apps only). */
  githubRefresh?: string
  /** Epoch ms when `github` expires (expiring-token apps only). */
  githubExpires?: number
  createdAt: number
}

export interface CopilotToken {
  token: string
  /** Epoch ms. */
  expires: number
  apiBaseUrl: string
}

export interface DeviceCode {
  userCode: string
  verificationUri: string
  /** Epoch ms. */
  expiresAt: number
  intervalMs: number
  /** Opaque, never printed. */
  deviceCode: string
}

export class CopilotAuthError extends Error {
  constructor(message: string, readonly status?: number, readonly oauthError?: string) {
    super(message)
    this.name = 'CopilotAuthError'
  }
}

export interface CopilotAuthOptions {
  store: SecretsStore
  /** Secrets key (default 'github-copilot'). */
  key?: string
  clientId?: string
  /** GitHub web base for the device flow (default https://github.com). */
  githubUrl?: string
  /** Copilot token exchange URL (default https://api.github.com/copilot_internal/v2/token). */
  tokenExchangeUrl?: string
  /** Fixed Copilot API base (tests / proxies); default: the allowlisted host from the exchange, else api.githubcopilot.com. */
  apiBaseUrl?: string
  fetchImpl?: typeof fetch
  now?: () => number
  /** Poll wait (tests replace it). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Allowlisted Copilot API origin from the exchange's `endpoints.api` (https, *.githubcopilot.com, no port/userinfo). */
export function validateCopilotApiBaseUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined
  let u: URL
  try {
    u = new URL(raw.trim())
  } catch {
    return undefined
  }
  if (u.protocol !== 'https:' || u.username || u.password || (u.port && u.port !== '443')) return undefined
  const host = u.hostname.toLowerCase()
  if (host !== 'api.githubcopilot.com' && !host.endsWith('.githubcopilot.com')) return undefined
  return `https://${host}`
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new CopilotAuthError('GitHub Copilot login cancelled'))
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(new CopilotAuthError('GitHub Copilot login cancelled'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function trim(u: string): string {
  return u.replace(/\/+$/, '')
}

export class CopilotAuth {
  private readonly key: string
  private cached: CopilotToken | null = null
  private inflight: Promise<CopilotToken> | null = null

  constructor(private readonly o: CopilotAuthOptions) {
    this.key = o.key ?? 'github-copilot'
  }

  private now(): number {
    return (this.o.now ?? Date.now)()
  }

  private get clientId(): string {
    return this.o.clientId ?? COPILOT_GITHUB_CLIENT_ID
  }

  private async send(url: string, init: RequestInit, label: string, signal?: AbortSignal): Promise<{ status: number; ok: boolean; json: Record<string, unknown> }> {
    let res: Response
    try {
      res = await (this.o.fetchImpl ?? fetch)(url, { ...init, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(FETCH_TIMEOUT_MS) })
    } catch {
      if (signal?.aborted) throw new CopilotAuthError('GitHub Copilot login cancelled')
      // No cause: request bodies carry device codes and tokens.
      throw new CopilotAuthError(`${label} failed: network error`)
    }
    let json: Record<string, unknown> = {}
    try {
      const j = (await res.json()) as unknown
      if (j && typeof j === 'object' && !Array.isArray(j)) json = j as Record<string, unknown>
    } catch {
      /* empty / not JSON */
    }
    return { status: res.status, ok: res.ok, json }
  }

  private form(url: string, params: Record<string, string>, label: string, signal?: AbortSignal) {
    return this.send(
      url,
      { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded', 'user-agent': 'mcmate' }, body: new URLSearchParams(params).toString() },
      label,
      signal,
    )
  }

  credentials(): CopilotCredentials | undefined {
    const c = this.o.store.get<CopilotCredentials>(this.key)
    return c && typeof c.github === 'string' && c.github ? c : undefined
  }

  status(): 'signed-in' | 'signed-out' {
    return this.credentials() ? 'signed-in' : 'signed-out'
  }

  logout(): void {
    this.cached = null
    this.o.store.delete(this.key)
  }

  /** Step 1 of the device flow. The verification URL is built locally (never taken from the response). */
  async requestDeviceCode(signal?: AbortSignal): Promise<DeviceCode> {
    const base = trim(this.o.githubUrl ?? COPILOT_GITHUB_URL)
    const r = await this.form(`${base}/login/device/code`, { client_id: this.clientId, scope: OAUTH_SCOPE }, 'GitHub device authorization', signal)
    if (!r.ok) throw new CopilotAuthError(`GitHub device authorization failed: HTTP ${r.status}`, r.status)
    const userCode = r.json.user_code
    const deviceCode = r.json.device_code
    if (typeof userCode !== 'string' || !/^[A-Z0-9-]{4,32}$/i.test(userCode) || typeof deviceCode !== 'string' || !deviceCode)
      throw new CopilotAuthError('GitHub device authorization response missing required fields')
    const ein = typeof r.json.expires_in === 'number' && r.json.expires_in > 0 ? r.json.expires_in * 1000 : DEFAULT_DEVICE_TTL_MS
    const iv = typeof r.json.interval === 'number' && r.json.interval > 0 ? r.json.interval * 1000 : DEFAULT_POLL_INTERVAL_MS
    return { userCode, verificationUri: `${base}/login/device`, expiresAt: this.now() + ein, intervalMs: iv, deviceCode }
  }

  /** Step 2: polls until the user approves (RFC 8628: wait before each poll, slow_down adds 5 s). Stores the GitHub token. */
  async pollDeviceToken(dc: DeviceCode, signal?: AbortSignal): Promise<CopilotCredentials> {
    const base = trim(this.o.githubUrl ?? COPILOT_GITHUB_URL)
    const sleep = this.o.sleep ?? defaultSleep
    let wait = Math.max(MIN_POLL_MS, dc.intervalMs)
    while (this.now() < dc.expiresAt) {
      await sleep(wait, signal)
      if (signal?.aborted) throw new CopilotAuthError('GitHub Copilot login cancelled')
      if (this.now() >= dc.expiresAt) break
      const r = await this.form(
        `${base}/login/oauth/access_token`,
        { client_id: this.clientId, device_code: dc.deviceCode, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' },
        'GitHub device token poll',
        signal,
      )
      const access = r.json.access_token
      if (r.ok && typeof access === 'string' && access) {
        const c: CopilotCredentials = { github: access, createdAt: this.now() }
        if (typeof r.json.refresh_token === 'string' && r.json.refresh_token) c.githubRefresh = r.json.refresh_token
        if (typeof r.json.expires_in === 'number' && r.json.expires_in > 0) c.githubExpires = this.now() + r.json.expires_in * 1000
        this.cached = null
        this.o.store.set(this.key, c)
        return c
      }
      const err = typeof r.json.error === 'string' ? r.json.error : undefined
      if (err === 'authorization_pending') continue
      if (err === 'slow_down') {
        const asked = typeof r.json.interval === 'number' && r.json.interval > 0 ? r.json.interval * 1000 : 0
        wait = Math.max(wait + 5000, asked)
        continue
      }
      if (err === 'expired_token') throw new CopilotAuthError('GitHub device code expired: run the login again', r.status, err)
      if (err === 'access_denied') throw new CopilotAuthError('GitHub device authorization denied', r.status, err)
      const code = err && SAFE_OAUTH_CODES.has(err) ? err : undefined
      throw new CopilotAuthError(`GitHub device token poll failed: HTTP ${r.status} code=${code ?? 'none'}`, r.status, code)
    }
    throw new CopilotAuthError('GitHub device code expired: run the login again', undefined, 'expired_token')
  }

  /**
   * Full device login: shows the code through `onCode` (verification URL + user code only), waits for approval,
   * then exchanges once for a Copilot token to confirm the account has Copilot access.
   */
  async login(o: { onCode: (info: { verificationUri: string; userCode: string; expiresAt: number }) => void | Promise<void>; signal?: AbortSignal }): Promise<{ expiresAt: number }> {
    const dc = await this.requestDeviceCode(o.signal)
    await o.onCode({ verificationUri: dc.verificationUri, userCode: dc.userCode, expiresAt: dc.expiresAt })
    await this.pollDeviceToken(dc, o.signal)
    const t = await this.copilotToken(o.signal)
    return { expiresAt: t.expires }
  }

  /** Renews an expired GitHub token with its refresh token (expiring-token apps). */
  private async githubToken(signal?: AbortSignal): Promise<string> {
    const c = this.credentials()
    if (!c) throw new CopilotAuthError('GitHub Copilot: not signed in (run `mcmate login --provider <id>` first)')
    if (!c.githubRefresh || c.githubExpires === undefined || c.githubExpires - this.now() > COPILOT_REFRESH_SKEW_MS) return c.github
    const base = trim(this.o.githubUrl ?? COPILOT_GITHUB_URL)
    const r = await this.form(`${base}/login/oauth/access_token`, { client_id: this.clientId, grant_type: 'refresh_token', refresh_token: c.githubRefresh }, 'GitHub token refresh', signal)
    const access = r.json.access_token
    if (!r.ok || typeof access !== 'string' || !access) {
      const err = typeof r.json.error === 'string' && SAFE_OAUTH_CODES.has(r.json.error) ? r.json.error : undefined
      throw new CopilotAuthError(`GitHub token refresh failed: HTTP ${r.status} code=${err ?? 'none'}`, r.status, err)
    }
    const next: CopilotCredentials = { ...c, github: access }
    if (typeof r.json.refresh_token === 'string' && r.json.refresh_token) next.githubRefresh = r.json.refresh_token
    if (typeof r.json.expires_in === 'number' && r.json.expires_in > 0) next.githubExpires = this.now() + r.json.expires_in * 1000
    this.o.store.set(this.key, next)
    return access
  }

  /** Valid Copilot API token: cached, re-exchanged within 2 minutes of expiry (single flight). */
  copilotToken(signal?: AbortSignal): Promise<CopilotToken> {
    const c = this.cached
    if (c && c.expires - this.now() > COPILOT_REFRESH_SKEW_MS) return Promise.resolve(c)
    // Görev 20 A24(3): the shared exchange is not bound to the first caller's signal; each caller only stops waiting.
    if (this.inflight) return waitShared(this.inflight, signal)
    this.inflight = (async () => {
      try {
        const gh = await this.githubToken()
        const r = await this.send(this.o.tokenExchangeUrl ?? COPILOT_TOKEN_EXCHANGE_URL, { method: 'GET', headers: { ...COPILOT_EDITOR_HEADERS, accept: 'application/json', authorization: `token ${gh}` } }, 'Copilot token exchange')
        if (!r.ok) {
          const hint = r.status === 401 ? ' (GitHub login expired or revoked: run the login again)' : r.status === 403 || r.status === 404 ? ' (no Copilot access on this account?)' : ''
          throw new CopilotAuthError(`Copilot token exchange failed: HTTP ${r.status}${hint}`, r.status)
        }
        const token = r.json.token
        if (typeof token !== 'string' || !token) throw new CopilotAuthError('Copilot token exchange response missing token')
        const ea = r.json.expires_at
        const ri = r.json.refresh_in
        const expires =
          typeof ea === 'number' && Number.isFinite(ea) && ea > 0 ? ea * 1000 : typeof ri === 'number' && ri > 0 ? this.now() + ri * 1000 : this.now() + 25 * 60_000
        const endpoints = r.json.endpoints as { api?: unknown } | undefined
        const apiBaseUrl = this.o.apiBaseUrl ? trim(this.o.apiBaseUrl) : (validateCopilotApiBaseUrl(endpoints?.api) ?? COPILOT_DEFAULT_API_BASE)
        const t: CopilotToken = { token, expires, apiBaseUrl }
        this.cached = t
        return t
      } finally {
        this.inflight = null
      }
    })()
    this.inflight.catch(() => {})
    return waitShared(this.inflight, signal)
  }

  /** Drops the cached Copilot token (next call re-exchanges). */
  invalidate(): void {
    this.cached = null
  }

  /** AuthSource for the Chat Completions / Responses clients: Copilot token + editor headers + API base. */
  authSource(): AuthSource {
    return {
      resolve: async (signal) => {
        const t = await this.copilotToken(signal)
        return { headers: { ...COPILOT_EDITOR_HEADERS, authorization: `Bearer ${t.token}` }, baseUrl: t.apiBaseUrl }
      },
      onUnauthorized: () => this.invalidate(),
    }
  }
}
