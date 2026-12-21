// Status endpoint (A6): GET http://127.0.0.1:STATUS_PORT/status.
// Loopback only. The voice bridge answers "where are you / what are you
// doing / inventory / health" from it without a model call. Coordinates go to Discord
// only, never to in-game chat.
//
// Gorev 31 (C6): another local user or process could read the bot's position, the players
// nearby and the inventory from /status. Those fields (and the account name, health, food)
// now go only to a request with the event key in the x-mcmate-event-key header: MCMATE_EVENT_KEY
// (standalone; the supervisor passes it) or the hub key file MCMATE_EVENT_HUB_KEY_FILE
// (plugin mode; read per request). Without a valid key the answer has only the
// non-sensitive fields (PUBLIC_STATUS_FIELDS) and `limited: true`. /health stays open.
//
// Gorev 5 (A06-2): Host must be 127.0.0.1:<port> or localhost:<port> and an Origin
// header is refused (browser CSRF / DNS rebinding). The only write route is the
// optional POST /cancel (A02-9, model-free "stop"): it needs application/json, the
// per-process key from MCMATE_CANCEL_KEY in the x-mcmate-cancel-key header, and only exists
// when the server is started with a cancel handler. It can only cancel the current
// action; it never starts anything.
// Gorev 31: the old names stay for one release: env MCAI_OLAY_ANAHTARI / MCAI_IPTAL_ANAHTARI
// (read when the new name is not set) and headers x-mcai-olay / x-mcai-iptal (read when the new
// header is absent; the first such request logs one warning).
// Gorev 7 E1: POST /safe-quit {maxBekleSn} (same key, same checks): stop the work, wait out a combat
// tag (reflexes keep running), close windows, quit. Answer {ok, bekledMs, neden}. Only exists with a
// safeQuit handler.

import { createServer, type IncomingMessage, type Server } from 'node:http'
import { timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'

export interface StatusBody {
  connected: boolean
  username: string | null
  health: number | null
  food: number | null
  position: { x: number; y: number; z: number } | null
  dimension: string | null
  activity: string | null
  inventorySummary: Array<{ name: string; count: number }>
  nearbyPlayers: Array<{ name: string; distance: number }>
  time: { epochMs: number; timeOfDay: number | null; dayPhase: string | null }
  connectionState?: string
  /** Görev 43: proxy join queue while waiting to enter the server (connectionState 'queued', connected false). */
  queue?: { position: number; total?: number; etaSec?: number; text: string; /** Görev 44: seconds since the last queue line (silence keeps `queued`). */ ageSec?: number } | null
  /** Optional (supervisor uses when present): sky light at the head, 0 = under rock. */
  skyLight?: number | null
  /** Optional: first progressionAdvice lines (status-compact.ts). */
  advice?: string[]
  /** Optional: running background job. */
  job?: { id?: string; skillId?: string; state?: string } | null
  /** Optional: last finished background job (lets the supervisor wake the model with a result). */
  lastJob?: { id?: string; skillId?: string; ok?: boolean; code?: string; endedAt?: number; state?: string } | null
  /** Optional (P10): primitive still winding down after the last job ended; not work in progress. */
  settling?: string
}

/**
 * P10: a primitive that started before the last background job ended and is still
 * active is a leftover of the job's aborted leg (a dig in progress cannot be
 * interrupted). Loop 1: /status showed the failed job as running ~16 s after
 * job_failed was pushed. Returns its skill id, or undefined.
 */
export function leftoverAction(input: {
  jobRunning: boolean
  lastJobEndedAt?: number
  activeAction?: { skillId?: string; startedAt?: number | string } | null
}): string | undefined {
  const action = input.activeAction
  if (input.jobRunning || !input.lastJobEndedAt || !action?.skillId) return undefined
  const started = typeof action.startedAt === 'number' ? action.startedAt : Date.parse(String(action.startedAt ?? ''))
  return Number.isFinite(started) && started <= input.lastJobEndedAt ? action.skillId : undefined
}

export const DEFAULT_STATUS_PORT = 47814

/** STATUS_PORT: unset = 47814, 0 = off. */
export function resolveStatusPort(raw: string | undefined): number {
  if (raw == null || raw.trim() === '') return DEFAULT_STATUS_PORT
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 0 || port > 65_535) return DEFAULT_STATUS_PORT
  return port
}

/**
 * Activity label with the background job FIRST (Gorev 5 A02-4): while a job runs a
 * skill, activeAction holds the skill id and the old order hid the job, so the
 * supervisor nudged the model mid-job (and a new run_skill stops the running job).
 */
export function statusActivity(input: { jobSkillId?: string | null; jobRunning: boolean; activeSkillId?: string | null; reflex: boolean; loginQuiet: boolean }): string {
  if (input.jobRunning) return `job:${input.jobSkillId ?? input.activeSkillId ?? 'background'}`
  if (input.activeSkillId) return input.activeSkillId
  if (input.reflex) return 'reflex'
  if (input.loginQuiet) return 'login_quiet'
  return 'idle'
}

/** Local request guard (A06-2). Returns a reason or null. */
export function localRequestError(request: IncomingMessage, port: number): string | null {
  const host = String(request.headers.host ?? '').toLowerCase()
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return 'host'
  if (request.headers.origin !== undefined) return 'origin'
  return null
}

function keyMatches(given: unknown, expected: string): boolean {
  if (typeof given !== 'string' || !expected) return false
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  return a.length === b.length && timingSafeEqual(a, b)
}

/** Gorev 31 (C6): header and key shape of the event key (same as the supervisor /event and the hub). */
export const STATUS_KEY_HEADER = 'x-mcmate-event-key'
/** Gorev 31: the header's name before the rename (accepted for one release). */
export const LEGACY_STATUS_KEY_HEADER = 'x-mcai-olay'
/** Key header of POST /cancel and POST /safe-quit, and its name before the rename (accepted for one release). */
export const CANCEL_KEY_HEADER = 'x-mcmate-cancel-key'
export const LEGACY_CANCEL_KEY_HEADER = 'x-mcai-iptal'
const EVENT_KEY_SHAPE = /^[A-Za-z0-9_-]{24,128}$/

/**
 * Keys that unlock the full /status body: MCMATE_EVENT_KEY (older name MCAI_OLAY_ANAHTARI; standalone: the supervisor gives the MCP the key
 * it writes to <root>/.runtime/olay-anahtari) and the content of MCMATE_EVENT_HUB_KEY_FILE (plugin mode: the same
 * file; read on every call, so a restarted hub's new key works at once). Values that are not key shaped are
 * ignored. Never logged.
 */
export function statusKeysFromEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const keys: string[] = []
  const fromEnv = (env.MCMATE_EVENT_KEY ?? env.MCAI_OLAY_ANAHTARI)?.trim()
  if (fromEnv && EVENT_KEY_SHAPE.test(fromEnv)) keys.push(fromEnv)
  const file = env.MCMATE_EVENT_HUB_KEY_FILE?.trim()
  if (file) {
    try {
      const fromFile = readFileSync(file, 'utf8').trim()
      if (EVENT_KEY_SHAPE.test(fromFile) && !keys.includes(fromFile)) keys.push(fromFile)
    } catch {
      // no file (hub not started yet): no key from it
    }
  }
  return keys
}

/** Fields any local caller may read; the rest of the body needs the event key. */
export const PUBLIC_STATUS_FIELDS: readonly string[] = Object.freeze(['connected', 'activity', 'settling', 'job', 'lastJob', 'connectionState', 'queue', 'time', 'error'])

/** The body without the sensitive fields, marked `limited: true`. */
export function publicStatusBody(body: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (body && typeof body === 'object') {
    for (const field of PUBLIC_STATUS_FIELDS) if (field in body) out[field] = (body as Record<string, unknown>)[field]
  }
  out.limited = true
  return out
}

/** Constant-time check of the header against every configured key (each compared, no early exit). */
function statusKeyMatches(given: unknown, keys: readonly string[]): boolean {
  let ok = false
  for (const key of keys) if (keyMatches(given, key)) ok = true
  return ok
}

export interface StatusServerActions {
  /** Model-free cancel of the current action/job. Absent: POST /cancel is 404. */
  cancel?: () => unknown | Promise<unknown>
  /** Shared key (MCMATE_CANCEL_KEY, older name MCAI_IPTAL_ANAHTARI). Without a key the cancel and safe-quit routes stay closed. */
  cancelKey?: string
  /** Gorev 7 E1: safe quit; the parsed JSON body is passed as is. Absent: POST /safe-quit is 404. */
  safeQuit?: (body: Record<string, unknown>) => Promise<{ ok: boolean; bekledMs: number; neden: string }>
  /** Gorev 31 (C6): keys that unlock the full GET /status body. Default: statusKeysFromEnv() on every request. */
  statusKeys?: () => readonly string[]
}

export function startStatusServer(
  port: number,
  provider: () => StatusBody,
  log: (message: string) => void = () => undefined,
  actions: StatusServerActions = {}
): Server | undefined {
  if (port === 0) return undefined
  const cancelKey = actions.cancelKey ?? process.env.MCMATE_CANCEL_KEY ?? process.env.MCAI_IPTAL_ANAHTARI ?? ''
  // Gorev 31: the new header first, the old name as a fallback; one warning per old header name and server.
  const warnedLegacy = new Set<string>()
  const headerValue = (request: IncomingMessage, name: string, legacy: string): unknown => {
    if (request.headers[name] !== undefined) return request.headers[name]
    if (request.headers[legacy] !== undefined && !warnedLegacy.has(legacy)) {
      warnedLegacy.add(legacy)
      log(`[status] WARNING: a request used the old header ${legacy}; send ${name} (the old name works until the next release)`)
    }
    return request.headers[legacy]
  }
  const server = createServer((request, response) => {
    const send = (code: number, body: unknown, extra: Record<string, string> = {}): void => {
      response.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra })
      response.end(JSON.stringify(body))
    }
    const url = String(request.url ?? '').split('?')[0]
    const isGet = request.method === 'GET' && (url === '/status' || url === '/health')
    const isCancel = request.method === 'POST' && url === '/cancel' && typeof actions.cancel === 'function' && Boolean(cancelKey)
    const isSafeQuit = request.method === 'POST' && url === '/safe-quit' && typeof actions.safeQuit === 'function' && Boolean(cancelKey)
    if (!isGet && !isCancel && !isSafeQuit) return send(404, { ok: false, error: 'not_found' })
    const actualPort = (server.address() as { port?: number } | null)?.port ?? port
    const refused = localRequestError(request, actualPort)
    if (refused) return send(403, { ok: false, error: refused })
    if (isCancel || isSafeQuit) {
      if (!/^application\/json\s*(;|$)/i.test(String(request.headers['content-type'] ?? ''))) return send(415, { ok: false, error: 'content_type' })
      if (!keyMatches(headerValue(request, CANCEL_KEY_HEADER, LEGACY_CANCEL_KEY_HEADER), cancelKey)) return send(403, { ok: false, error: 'key' })
    }
    if (isSafeQuit) {
      const chunks: Buffer[] = []
      let size = 0
      // Gorev 20 A46(3): over the limit the answer goes out at once and the connection is closed
      // instead of reading (and discarding) the rest of the body.
      let refused = false
      request.on('data', (chunk: Buffer) => {
        if (refused) return
        size += chunk.length
        if (size <= 4096) { chunks.push(chunk); return }
        refused = true
        chunks.length = 0
        response.writeHead(413, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', connection: 'close' })
        response.end(JSON.stringify({ ok: false, error: 'body_too_large' }), () => request.destroy())
      })
      request.on('end', () => {
        if (refused) return
        if (size > 4096) return send(413, { ok: false, error: 'body_too_large' })
        let parsed: unknown = {}
        try { parsed = size ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {} } catch { return send(400, { ok: false, error: 'json' }) }
        const input = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {}
        Promise.resolve()
          .then(() => actions.safeQuit!(input))
          .then((result) => send(200, result), (error) => send(500, { ok: false, error: String(error instanceof Error ? error.message : error).slice(0, 200) }))
      })
      return
    }
    if (isCancel) {
      request.resume()
      request.on('end', () => {
        Promise.resolve()
          .then(() => actions.cancel!())
          .then((result) => send(200, { ok: true, result: result ?? null }), (error) => send(500, { ok: false, error: String(error instanceof Error ? error.message : error).slice(0, 200) }))
      })
      return
    }
    let body: unknown
    try {
      body = url === '/health' ? { ok: true } : provider()
    } catch (error) {
      body = { connected: false, error: String(error instanceof Error ? error.message : error).slice(0, 200) }
    }
    if (url === '/status' && !statusKeyMatches(headerValue(request, STATUS_KEY_HEADER, LEGACY_STATUS_KEY_HEADER), (actions.statusKeys ?? statusKeysFromEnv)())) body = publicStatusBody(body)
    send(200, body)
  })
  server.on('error', (error: NodeJS.ErrnoException) => log(`[status] ${port} dinlenemedi (${error.code ?? error.message}); durum ucu kapali`))
  server.listen(port, '127.0.0.1', () => log(`[status] http://127.0.0.1:${port}/status`))
  server.unref()
  return server
}
