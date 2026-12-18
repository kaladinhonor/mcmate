// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Source (commit cbf9de29): src/oauth/chatgpt.ts:150-230, 268-285 (authorize parameters, code exchange,
// refresh grant), src/oauth/chatgpt-shared.ts:11-41, 61-91 (client id, token URL, JWT account id, token
// response parsing). Modified for mc-ai: our own PKCE, callback server, secrets store and error handling;
// opencodex's pkce.ts and callback-server.ts are not used.
//
// "Sign in with ChatGPT" (TASARIM §19, §20.B; opt-in, experimental): OAuth 2.0 authorization code + PKCE
// against auth.openai.com with the public Codex CLI client (no client secret). Tokens live only in a local
// secrets file (mode 600, path injectable), are refreshed automatically and are never logged: error messages
// carry the HTTP status and an allowlisted OAuth error code only.
// Model calls with these tokens: subscription-plugins.ts (chatgpt-login → Responses transport, authSource()).
import { createHash, randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
import { atomicWriteFileSync, renameWithRetrySync } from '../../atomic-write.js'
import { childEnv } from '../../child-env.js'
import type { AuthSource } from '../openai-compatible/http.js'

export const CHATGPT_ISSUER = 'https://auth.openai.com'
/**
 * Public OAuth client id of the official Codex CLI (a public client: PKCE, no secret; not a credential). Kept in source
 * because "Sign in with ChatGPT" only works with a client the issuer knows; a deployment with its own registered client
 * sets MCMATE_CHATGPT_CLIENT_ID (subscription-plugins.ts). Subscription logins are an explicit, warned opt-in.
 */
export const CHATGPT_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann'
export const CHATGPT_SCOPE = 'openid profile email offline_access'
export const CHATGPT_CALLBACK_PORT = 1455
export const CHATGPT_CALLBACK_PATH = '/auth/callback'
const FETCH_TIMEOUT_MS = 30_000
/** Refresh when the access token expires within this window. */
const REFRESH_SKEW_MS = 60_000

export interface ChatGptCredentials {
  access: string
  refresh: string
  /** Epoch ms. */
  expires: number
  accountId?: string
}

export class ChatGptAuthError extends Error {
  constructor(message: string, readonly status?: number, readonly oauthError?: string) {
    super(message)
    this.name = 'ChatGptAuthError'
  }
}

// ---------------------------------------------------------------------------------------------
// Secrets store (local JSON file, mode 600)
// ---------------------------------------------------------------------------------------------

/** Receives a short English diagnostic (never a stored value). Default: one Node process warning per file and kind. */
export type SecretsStoreWarn = (message: string) => void

const warned = new Set<string>()
function warnOnce(file: string, kind: string, message: string): void {
  // The ACL note is about the machine, not one file: once per process. The others: once per file and kind.
  const k = kind === 'acl' ? kind : `${file}|${kind}`
  if (warned.has(k)) return
  warned.add(k)
  process.emitWarning(message, { code: 'LOGIN_STORE_WARNING' })
}

type StoreState = 'ok' | 'missing' | 'corrupt' | 'unreadable'

export class SecretsStore {
  private readonly warn: (kind: string, message: string) => void

  constructor(readonly file: string, warn?: SecretsStoreWarn) {
    this.warn = warn ? (_kind, m) => warn(m) : (kind, m) => warnOnce(file, kind, m)
  }

  /**
   * Release fix 26 (class 5): a store that exists but cannot be read or parsed is NOT the same as an empty one.
   * Before, both were `{}` and the next write replaced the file, silently dropping every other saved login.
   */
  private read(): { all: Record<string, unknown>; state: StoreState } {
    let raw: string
    try {
      raw = readFileSync(this.file, 'utf8')
    } catch (e) {
      return { all: {}, state: (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'missing' : 'unreadable' }
    }
    if (!raw.trim()) return { all: {}, state: 'missing' }
    try {
      const j = JSON.parse(raw) as unknown
      if (j && typeof j === 'object' && !Array.isArray(j)) return { all: j as Record<string, unknown>, state: 'ok' }
    } catch {
      /* reported as 'corrupt' below */
    }
    return { all: {}, state: 'corrupt' }
  }

  get<T = unknown>(key: string): T | undefined {
    const r = this.read()
    if (r.state === 'corrupt' || r.state === 'unreadable')
      this.warn(`read-${r.state}`, `secrets store ${path.basename(this.file)} is ${r.state === 'corrupt' ? 'not valid JSON' : 'not readable'}: saved logins are unavailable until it is repaired or removed`)
    return r.all[key] as T | undefined
  }

  /**
   * Atomic write (tmp + rename), file mode 600 (Windows: owner-only ACL through icacls; a failure is reported).
   * An unreadable store is never overwritten (throws). A corrupt one is kept beside the new file as
   * `<file>.corrupt-<time>` so the other logins in it can still be recovered by hand.
   */
  set(key: string, value: unknown): void {
    const r = this.read()
    if (r.state === 'unreadable') throw new Error(`secrets store ${path.basename(this.file)} exists but cannot be read; it was not overwritten`)
    if (r.state === 'corrupt') {
      const kept = `${this.file}.corrupt-${Date.now()}`
      try {
        renameWithRetrySync(this.file, kept)
      } catch (e) {
        throw new Error(`secrets store ${path.basename(this.file)} is not valid JSON and could not be set aside (${(e as NodeJS.ErrnoException)?.code ?? 'error'}); it was not overwritten`)
      }
      this.warn('corrupt-kept', `secrets store ${path.basename(this.file)} was not valid JSON: kept as ${path.basename(kept)}, a new store was started`)
    }
    const all = r.all
    if (value === undefined) delete all[key]
    else all[key] = value
    const dir = path.dirname(this.file)
    mkdirSync(dir, { recursive: true })
    // The default `<root>/secrets/` folder keeps itself out of git even where the repository's .gitignore lacks it.
    if (path.basename(dir) === 'secrets' && !existsSync(path.join(dir, '.gitignore'))) {
      try {
        writeFileSync(path.join(dir, '.gitignore'), '*\n', 'utf8')
      } catch {
        /* best effort */
      }
    }
    // Release fix 26 (A40 remainder): the shared helper retries the rename while a scanner or sync tool briefly holds
    // the target (EPERM / EBUSY / EACCES on Windows) and removes its temporary file when it gives up. A bare rename
    // failed the login outright and left the temporary copy of the tokens beside the store.
    atomicWriteFileSync(this.file, JSON.stringify(all, null, 2), { mode: 0o600, mkdir: false })
    try {
      chmodSync(this.file, 0o600)
    } catch {
      /* not supported */
    }
    if (!restrictToOwner(this.file))
      this.warn('acl', `secrets store ${path.basename(this.file)}: could not restrict access to the current Windows user (icacls failed); other local users may be able to read it`)
  }

  delete(key: string): void {
    this.set(key, undefined)
  }

  /** "present" / "absent" only (doctor output never shows values). */
  has(key: string): boolean {
    return this.get(key) !== undefined
  }
}

/**
 * Environment for the operating system helpers started here (icacls). MCMATE_CHILD_ENV_LEGACY=1 restores the full
 * inherited environment (childEnv reads the flag itself).
 */
function helperEnv(): NodeJS.ProcessEnv {
  return childEnv('helper', process.env)
}

/** Well-known SID "OWNER RIGHTS": the access entry applies to whoever owns the file, without naming an account. */
const OWNER_RIGHTS_SID = '*S-1-3-4'

/**
 * Görev 20 A24(2): Windows ignores the POSIX mode; the file would inherit the folder's ACL (often readable by every
 * local user). Drops inherited entries and grants only the current user full control (icacls, no shell).
 *
 * Release fix 26 (class 5): the result is checked. When the account name cannot be used (no USERNAME, or a name the
 * system cannot map: service and machine accounts), the entry is granted to the file's owner instead. Returns false
 * when neither worked on Windows (icacls missing or failed) so the caller can say so; true elsewhere (POSIX mode).
 */
export function restrictToOwner(file: string, platform: NodeJS.Platform = process.platform, run: typeof spawnSync = spawnSync): boolean {
  if (platform !== 'win32') return true
  const grant = (who: string): boolean => {
    try {
      // Release fix 26 (class 3): the system tool gets the base environment only, not the supervisor's keys.
      const r = run('icacls', [file, '/inheritance:r', '/grant:r', `${who}:F`], { stdio: 'ignore', windowsHide: true, timeout: 10_000, env: helperEnv() })
      return !r.error && r.status === 0
    } catch {
      return false
    }
  }
  const user = process.env.USERNAME?.trim()
  if (user && /^[^"%\r\n]{1,256}$/.test(user)) {
    const domain = process.env.USERDOMAIN?.trim()
    const who = domain && /^[^"%\\\r\n]{1,256}$/.test(domain) ? `${domain}\\${user}` : user
    if (grant(who)) return true
  }
  return grant(OWNER_RIGHTS_SID)
}

// ---------------------------------------------------------------------------------------------
// PKCE + URLs (our own implementation, RFC 7636 S256)
// ---------------------------------------------------------------------------------------------

export function createPkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(48).toString('base64url')
  return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') }
}

export function buildAuthorizeUrl(o: { issuer?: string; clientId?: string; redirectUri: string; challenge: string; state: string }): string {
  const p = new URLSearchParams({
    response_type: 'code',
    client_id: o.clientId ?? CHATGPT_CLIENT_ID,
    redirect_uri: o.redirectUri,
    scope: CHATGPT_SCOPE,
    code_challenge: o.challenge,
    code_challenge_method: 'S256',
    state: o.state,
    id_token_add_organizations: 'true',
    codex_cli_simplified_flow: 'true',
  })
  return `${(o.issuer ?? CHATGPT_ISSUER).replace(/\/+$/, '')}/oauth/authorize?${p}`
}

function decodeJwtPayload(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.')
  if (parts.length !== 3 || !parts[1]) return undefined
  try {
    const j = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as unknown
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

/** ChatGPT account id from the id/access token claims (routing marker only, not proof of authenticity). */
export function extractAccountId(...tokens: Array<string | undefined>): string | undefined {
  for (const t of tokens) {
    if (!t) continue
    const p = decodeJwtPayload(t)
    if (!p) continue
    if (typeof p.chatgpt_account_id === 'string') return p.chatgpt_account_id
    const ns = p['https://api.openai.com/auth'] as Record<string, unknown> | undefined
    if (ns && typeof ns === 'object' && typeof ns.chatgpt_account_id === 'string') return ns.chatgpt_account_id
  }
  return undefined
}

/** Token endpoint response → credentials (validated; a 200 without access_token is an error). */
export function credentialsFromToken(data: Record<string, unknown>, previousRefresh = '', now = Date.now()): ChatGptCredentials {
  const access = typeof data.access_token === 'string' && data.access_token ? data.access_token : undefined
  if (!access) throw new ChatGptAuthError('ChatGPT token response missing access token')
  const refresh = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : previousRefresh
  const ein = typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in >= 0 && data.expires_in < 10 * 365 * 86400 ? data.expires_in : 3600
  const idToken = typeof data.id_token === 'string' ? data.id_token : undefined
  const c: ChatGptCredentials = { access, refresh, expires: now + ein * 1000 }
  const acct = extractAccountId(idToken, access)
  if (acct) c.accountId = acct
  return c
}

// ---------------------------------------------------------------------------------------------
// Token endpoint
// ---------------------------------------------------------------------------------------------

export interface ChatGptAuthOptions {
  store: SecretsStore
  /** Secrets key (default 'chatgpt'). */
  key?: string
  issuer?: string
  clientId?: string
  fetchImpl?: typeof fetch
  now?: () => number
}

async function tokenRequest(o: ChatGptAuthOptions, body: URLSearchParams | Record<string, string>, label: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const url = `${(o.issuer ?? CHATGPT_ISSUER).replace(/\/+$/, '')}/oauth/token`
  const form = body instanceof URLSearchParams
  let res: Response
  try {
    res = await (o.fetchImpl ?? fetch)(url, {
      method: 'POST',
      headers: { 'content-type': form ? 'application/x-www-form-urlencoded' : 'application/json', accept: 'application/json' },
      body: form ? body.toString() : JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]) : AbortSignal.timeout(FETCH_TIMEOUT_MS),
    })
  } catch {
    // No cause / reason: request bodies carry codes and refresh tokens.
    throw new ChatGptAuthError(`${label} failed: network error`)
  }
  const text = await res.text().catch(() => '')
  if (!res.ok) {
    let code: string | undefined
    try {
      const e = (JSON.parse(text) as { error?: unknown }).error
      const c = typeof e === 'string' ? e : typeof (e as { code?: unknown })?.code === 'string' ? (e as { code: string }).code : undefined
      if (c && /^[a-z_]{1,64}$/.test(c)) code = c
    } catch {
      /* not JSON */
    }
    throw new ChatGptAuthError(`${label} failed: HTTP ${res.status} code=${code ?? 'none'}`, res.status, code)
  }
  try {
    return JSON.parse(text) as Record<string, unknown>
  } catch {
    throw new ChatGptAuthError(`${label} failed: invalid JSON`)
  }
}

/**
 * Görev 20 A24(3): one refresh per secrets file + key in this process, shared by every ChatGptAuth instance (player
 * gateway, advisor, ...). The refresh token rotates: two parallel refreshes with the same token can revoke the login.
 */
const sharedRefresh = new Map<string, Promise<ChatGptCredentials>>()
const LOCK_STALE_MS = 60_000
const LOCK_WAIT_MS = 35_000

/** Cross-process lock next to the secrets file (`<file>.lock`, created exclusively; stale after 60 s). */
async function withFileLock<T>(file: string, fn: () => Promise<T>): Promise<T> {
  const lock = `${file}.lock`
  const t0 = Date.now()
  let held = false
  try {
    mkdirSync(path.dirname(file), { recursive: true })
  } catch {
    /* reported by the write */
  }
  while (!held) {
    try {
      writeFileSync(lock, String(process.pid), { flag: 'wx' })
      held = true
    } catch {
      try {
        if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) rmSync(lock, { force: true })
      } catch {
        /* removed meanwhile */
      }
      if (Date.now() - t0 > LOCK_WAIT_MS) break // proceed unlocked rather than block the player forever
      await new Promise((r) => setTimeout(r, 50))
    }
  }
  try {
    return await fn()
  } finally {
    if (held) rmSync(lock, { force: true })
  }
}

/** Waits for a shared promise; the caller's abort only stops this wait, not the shared work. */
function waitFor<T>(p: Promise<T>, signal: AbortSignal | undefined, what: string): Promise<T> {
  if (!signal) return p
  if (signal.aborted) return Promise.reject(new ChatGptAuthError(`${what} cancelled`))
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new ChatGptAuthError(`${what} cancelled`))
    signal.addEventListener('abort', onAbort, { once: true })
    p.then(
      (v) => {
        signal.removeEventListener('abort', onAbort)
        resolve(v)
      },
      (e) => {
        signal.removeEventListener('abort', onAbort)
        reject(e)
      },
    )
  })
}

export class ChatGptAuth {
  private readonly key: string

  constructor(private readonly o: ChatGptAuthOptions) {
    this.key = o.key ?? 'chatgpt'
  }

  private now(): number {
    return (this.o.now ?? Date.now)()
  }

  credentials(): ChatGptCredentials | undefined {
    const c = this.o.store.get<ChatGptCredentials>(this.key)
    return c && typeof c.access === 'string' && typeof c.expires === 'number' ? c : undefined
  }

  status(): 'signed-in' | 'signed-out' {
    return this.credentials() ? 'signed-in' : 'signed-out'
  }

  logout(): void {
    this.o.store.delete(this.key)
  }

  async exchangeCode(code: string, verifier: string, redirectUri: string, signal?: AbortSignal): Promise<ChatGptCredentials> {
    const data = await tokenRequest(
      this.o,
      new URLSearchParams({ grant_type: 'authorization_code', client_id: this.o.clientId ?? CHATGPT_CLIENT_ID, code, redirect_uri: redirectUri, code_verifier: verifier }),
      'ChatGPT token exchange',
      signal,
    )
    const c = credentialsFromToken(data, '', this.now())
    this.o.store.set(this.key, c)
    return c
  }

  /**
   * Refreshes with the stored refresh token. Single flight per secrets file + key across instances, serialized across
   * processes with a lock file; the request itself is not bound to the caller's signal (an interrupted turn must not
   * lose the rotated refresh token), the caller only stops waiting. If another instance / process already stored newer
   * tokens, those are returned instead of refreshing again. The new tokens replace the stored ones.
   */
  refresh(signal?: AbortSignal): Promise<ChatGptCredentials> {
    const k = `${path.resolve(this.o.store.file)}\0${this.key}`
    let p = sharedRefresh.get(k)
    if (!p) {
      const seen = this.credentials()?.access
      p = withFileLock(this.o.store.file, () => this.doRefresh(seen)).finally(() => sharedRefresh.delete(k))
      p.catch(() => {})
      sharedRefresh.set(k, p)
    }
    return waitFor(p, signal, 'ChatGPT refresh')
  }

  private async doRefresh(seenAccess: string | undefined): Promise<ChatGptCredentials> {
    const cur = this.credentials()
    if (!cur?.refresh) throw new ChatGptAuthError('ChatGPT: not signed in')
    // Someone else refreshed while we waited for the lock: use their tokens (their refresh token is the live one).
    if (cur.access !== seenAccess && cur.expires - this.now() > REFRESH_SKEW_MS) return cur
    const data = await tokenRequest(this.o, { client_id: this.o.clientId ?? CHATGPT_CLIENT_ID, grant_type: 'refresh_token', refresh_token: cur.refresh }, 'ChatGPT refresh')
    const c = credentialsFromToken(data, cur.refresh, this.now())
    if (!c.accountId && cur.accountId) c.accountId = cur.accountId
    this.o.store.set(this.key, c)
    return c
  }

  /** Valid access token, refreshed when it expires within 60 s. */
  async accessToken(signal?: AbortSignal): Promise<string> {
    const c = this.credentials()
    if (!c) throw new ChatGptAuthError('ChatGPT: not signed in (run the login first)')
    if (c.expires - this.now() > REFRESH_SKEW_MS) return c.access
    return (await this.refresh(signal)).access
  }

  /** AuthSource for the Responses transport: bearer access token (auto refresh) + ChatGPT account id header. */
  authSource(): AuthSource {
    return {
      resolve: async (signal) => {
        const access = await this.accessToken(signal)
        const acct = this.credentials()?.accountId
        return { headers: { authorization: `Bearer ${access}`, ...(acct ? { 'chatgpt-account-id': acct } : {}) } }
      },
      onUnauthorized: async () => {
        // Access token rejected before its stated expiry: refresh once (a failed refresh surfaces as the next 401).
        await this.refresh().catch(() => {})
      },
    }
  }

  /**
   * Browser login: local callback server on 127.0.0.1 (default port 1455, path /auth/callback), PKCE, state
   * check, code exchange. `openUrl` receives the authorize URL (open the browser or print it).
   */
  async login(o: { openUrl: (url: string) => void | Promise<void>; port?: number; signal?: AbortSignal; timeoutMs?: number }): Promise<ChatGptCredentials> {
    const pkce = createPkce()
    const state = randomBytes(24).toString('base64url')
    const server = createServer()
    let timer: NodeJS.Timeout | undefined
    const code = new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
      const fail = (e: Error) => reject(e)
      server.on('request', (req, res) => {
        const u = new URL(req.url ?? '/', 'http://localhost')
        if (u.pathname !== CHATGPT_CALLBACK_PATH) {
          res.writeHead(404).end()
          return
        }
        const c = u.searchParams.get('code')
        // Görev 20 A43(4): a request with a wrong state (e.g. a forged local <img>) is refused but does not cancel the
        // login; only a callback carrying our state can end it (with a code, or with the issuer's `error`).
        if (u.searchParams.get('state') !== state) {
          res.writeHead(400, { 'content-type': 'text/plain' }).end('Login failed: invalid state. You can close this tab.')
          return
        }
        if (!c) {
          res.writeHead(400, { 'content-type': 'text/plain' }).end('Login failed: missing code. You can close this tab.')
          fail(new ChatGptAuthError(u.searchParams.get('error') ? `ChatGPT login failed: ${String(u.searchParams.get('error')).replace(/[^a-z_]/g, '').slice(0, 64)}` : 'ChatGPT login failed: invalid callback'))
          return
        }
        res.writeHead(200, { 'content-type': 'text/plain' }).end('Signed in. You can close this tab.')
        resolve({ code: c, redirectUri: `http://localhost:${(server.address() as AddressInfo).port}${CHATGPT_CALLBACK_PATH}` })
      })
      o.signal?.addEventListener('abort', () => fail(new ChatGptAuthError('ChatGPT login cancelled')), { once: true })
      timer = setTimeout(() => fail(new ChatGptAuthError('ChatGPT login timed out')), o.timeoutMs ?? 5 * 60_000)
      timer.unref()
    })
    // A failed callback may arrive while openUrl is still running; it is awaited (and rethrown) below.
    code.catch(() => {})
    try {
      await new Promise<void>((res, rej) => {
        server.once('error', rej)
        server.listen(o.port ?? CHATGPT_CALLBACK_PORT, '127.0.0.1', () => res())
      })
      const redirectUri = `http://localhost:${(server.address() as AddressInfo).port}${CHATGPT_CALLBACK_PATH}`
      await o.openUrl(buildAuthorizeUrl({ issuer: this.o.issuer, clientId: this.o.clientId, redirectUri, challenge: pkce.challenge, state }))
      const got = await code
      return await this.exchangeCode(got.code, pkce.verifier, got.redirectUri, o.signal)
    } finally {
      if (timer) clearTimeout(timer)
      server.closeAllConnections?.()
      server.close()
    }
  }
}
