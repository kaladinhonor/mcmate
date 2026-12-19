// Plugin mode: long-polls the local mcmate event hub (`mcmate plugin service start`, tools/mcmate/event-hub.mjs)
// for chat/voice events from the voice bridge and chat channels. The hub verifies identities against the
// configured people; this client only trusts its `verifiedFriend` flag. Loopback only, keyed, never throws.
import crypto from 'node:crypto'
import fs from 'node:fs'

export interface HubEvent {
  id: number
  at: number
  source: 'voice' | 'discord' | 'chat' | 'system'
  user: string
  text: string
  verifiedFriend: boolean
  channel?: string
  /** Görev 18: kind and priority of hub-made system events (idle_nudge, session_summary ...). */
  kind?: string
  priority?: 'now' | 'next' | 'later'
  /** Gorev 26: epoch of the hub start whose answer carried this event (an id means something only with its epoch). */
  epoch?: string
}

/** Gorev 26: answer of POST /claim split by what the hub says about each id (see HubClient.claimDetailed). */
export interface ClaimAnswer {
  /** Ids this server may deliver now. */
  claimed: Set<number>
  /** Ids another consumer holds a lease on (not delivered yet): keep them queued, ask again later. */
  pending: Set<number>
}

/** Answer of a keyed request to the hub (advisor, say, status ...). status 0 = not reachable. */
export interface HubAnswer { ok: boolean, status: number, body: Record<string, unknown> | null }

export type HubRequestFetch = (url: string, init: { method: 'GET' | 'POST', headers: Record<string, string>, body?: string, signal: AbortSignal }) => Promise<{ ok: boolean, status: number, json(): Promise<unknown> }>

/** A game/system event of this MCP server, forwarded to the hub for harness plugins. */
export interface ForwardEvent {
  source: 'game' | 'system'
  kind: string
  user: string
  text: string
  priority: 'now' | 'next' | 'later'
  verifiedFriend: boolean
  /** Set by forward(): this process's origin tag, so its own events are not read back (Görev 17). */
  origin?: string
}

export type HubPostFetch = (url: string, init: { method: 'POST', headers: Record<string, string>, body: string, signal: AbortSignal }) => Promise<{ ok: boolean, json?: () => Promise<unknown> }>

/** Görev 25: answer of forwardEvent(): the hub's id of the forwarded event (and its epoch) when it answered with one. */
export interface ForwardResult { ok: boolean, id?: number, epoch?: string }

export type HubFetch = (url: string, init: { headers: Record<string, string>, signal: AbortSignal }) => Promise<{ ok: boolean, status: number, json(): Promise<unknown> }>

export interface HubClientOptions {
  url: string
  keyFile?: string
  onEvent: (event: HubEvent) => void
  fetch?: HubFetch
  postFetch?: HubPostFetch
  /** Görev 18: keyed GET/POST with a JSON answer (advisor, say, state, session end, status). */
  requestFetch?: HubRequestFetch
  waitMs?: number
  /** Back-off after a failed request (hub not running yet, restarted ...). */
  retryMs?: number
  /** Events older than this minus 60 s only move the cursor (default: client creation). */
  startedAt?: number
  log?: (line: string) => void
  /**
   * Gorev 26: the request shapes from before the epoch protocol (no `epoch` on GET /events, `reset` answers and
   * `pending` claims ignored, no replyEpoch). Default: MCMATE_PLUGIN_HUB_LEGACY=1.
   */
  legacy?: boolean
}

export const HUB_KEY_HEADER = 'x-mcmate-event-key'
/** Gorev 31: the key header's name before the rename. Sent too for one release, so a hub one release older accepts the request. */
export const LEGACY_HUB_KEY_HEADER = 'x-mcai-olay'
const keyHeaders = (key: string): Record<string, string> => ({ [HUB_KEY_HEADER]: key, [LEGACY_HUB_KEY_HEADER]: key })
/** Görev 25: how long a GET /wakers answer is reused (each wait_for_events call in a class 1 harness asks). */
export const WAKER_CACHE_MS = 5_000

function readKey (file: string | undefined, problem?: (why: string) => void): string | undefined {
  if (!file) return undefined
  try {
    const key = fs.readFileSync(file, 'utf8').trim()
    if (/^[A-Za-z0-9_-]{24,128}$/.test(key)) return key
    problem?.('its content is not a hub key')
    return undefined
  } catch (error) {
    // Gorev 26: said once in the log; before, a missing or unreadable key looked like "hub not reachable".
    problem?.(String((error as NodeJS.ErrnoException | null)?.code ?? 'read error'))
    return undefined
  }
}

function parseEvent (raw: unknown, epoch?: string): HubEvent | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const e = raw as Record<string, unknown>
  const source = e.source
  if (source !== 'voice' && source !== 'discord' && source !== 'chat' && source !== 'system') return undefined
  if (typeof e.id !== 'number' || typeof e.text !== 'string' || !e.text.trim()) return undefined
  return {
    id: e.id,
    at: typeof e.at === 'number' ? e.at : Date.now(),
    source,
    user: typeof e.user === 'string' ? e.user.slice(0, 40) : '?',
    text: e.text.slice(0, 600),
    verifiedFriend: e.verifiedFriend === true,
    ...(typeof e.channel === 'string' ? { channel: e.channel.slice(0, 24) } : {}),
    ...(source === 'system' && typeof e.kind === 'string' && /^[a-z][a-z0-9_]{0,39}$/.test(e.kind) ? { kind: e.kind } : {}),
    ...(source === 'system' && (e.priority === 'now' || e.priority === 'next' || e.priority === 'later') ? { priority: e.priority } : {}),
    ...(epoch ? { epoch } : {})
  }
}

/** Gorev 26: how long two hub starts that gave out the same event id count as "which one did the model mean?". */
export const REPLY_AMBIGUOUS_MS = 10 * 60_000

/**
 * Gorev 26 (hub protocol v2, say_to_friends reply_to): hub event id -> epoch of the hub start that gave it to this
 * server. The model names only the number, and after a hub restart the numbers start at 1 again, so the same number
 * can be another person's message. The epoch goes to the hub as replyEpoch; the hub refuses a reply whose epoch is
 * not its own (SAY_STALE_EVENT) instead of sending it to whoever holds that number now.
 * When two hub starts gave out the same number within REPLY_AMBIGUOUS_MS, nobody can tell which message the model
 * answers: for that long the older epoch is returned on purpose, so the hub refuses and the model answers without
 * reply_to (a refused reply is repeatable, a reply in the wrong person's chat is not). Bounded; an unknown id = undefined.
 */
export class ReplyEpochs {
  private readonly seen = new Map<number, { epoch: string, at: number, earlier?: string }>()

  constructor (private readonly capacity = 1_000, private readonly now: () => number = Date.now) {}

  note (id: unknown, epoch: string | undefined, at = this.now()): void {
    if (typeof id !== 'number' || !Number.isInteger(id) || id <= 0 || !epoch) return
    const had = this.seen.get(id)
    if (had?.epoch === epoch) return
    this.seen.delete(id)
    this.seen.set(id, { epoch, at, ...(had && at - had.at < REPLY_AMBIGUOUS_MS ? { earlier: had.epoch } : {}) })
    if (this.seen.size > this.capacity) this.seen.delete(this.seen.keys().next().value as number)
  }

  get (id: number, at = this.now()): string | undefined {
    const e = this.seen.get(id)
    if (!e) return undefined
    return e.earlier && at - e.at < REPLY_AMBIGUOUS_MS ? e.earlier : e.epoch
  }
}

export class HubClient {
  private after = 0
  /** Görev 20 C15: the hub's per-start id; a new one means the hub restarted and its ids start at 1 again. */
  private epoch: string | undefined
  private stopped = false
  private controller: AbortController | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  readonly stats = { received: 0, failed: 0, ownSkipped: 0, oldSkipped: 0, resets: 0 }
  private readonly startedAt: number
  /** Gorev 26: old request shapes (HubClientOptions.legacy / MCMATE_PLUGIN_HUB_LEGACY=1). */
  readonly legacy: boolean
  /** Görev 17: origin tag of this process. The hub stores it on forwarded events; polling skips them. Without it the
   * MCP read its own "said stop" system notice back, queued it, forwarded it again: an echo loop (25 copies). */
  readonly origin = 'mcp-' + crypto.randomBytes(6).toString('hex')
  /** Fallback for hubs that drop `origin`: texts of recently forwarded system events (text -> time). */
  private readonly forwardedTexts = new Map<string, number>()
  /** Görev 25: cached GET /wakers answer and the request in flight. */
  private wakerCache: { at: number, active: boolean, harnesses: string[] } | undefined
  private wakerAsk: Promise<boolean> | undefined

  constructor (private readonly o: HubClientOptions) {
    this.startedAt = o.startedAt ?? Date.now()
    this.legacy = o.legacy ?? process.env.MCMATE_PLUGIN_HUB_LEGACY === '1'
  }

  /** Görev 20 C15 / Görev 25: the epoch of the hub start this client last read (claims name it). */
  get hubEpoch (): string | undefined { return this.epoch }

  start (): void {
    this.stopped = false
    void this.loop()
  }

  stop (): void {
    this.stopped = true
    this.controller?.abort()
    if (this.timer) clearTimeout(this.timer)
  }

  private keyProblemLogged = false
  /**
   * Gorev 26: the hub key file is set but unusable. Requests then go out without a key and the hub refuses them
   * (closed side, unchanged); the reason is logged once instead of only "not reachable". Never logs the key.
   */
  private readonly keyProblem = (why: string): void => {
    if (this.keyProblemLogged) return
    this.keyProblemLogged = true
    this.o.log?.(`[plugin-hub] the event hub key file (MCMATE_EVENT_HUB_KEY_FILE) cannot be used: ${why}; the hub will refuse this server until the file is readable (mcmate plugin service start writes it)`)
  }

  private async sleep (ms: number): Promise<void> {
    await new Promise<void>((resolve) => { this.timer = setTimeout(resolve, ms); (this.timer as any).unref?.() })
  }

  /**
   * One request; returns false on any failure. Exposed for tests.
   * Gorev 26 (hub protocol v2): the request names the epoch the cursor belongs to, so a restarted hub answers at once
   * with `reset: true` instead of holding the long poll for ids it will never give (a voice/Discord "stop" used to
   * arrive up to waitMs late). On `reset`, or on a new epoch with a cursor from the old one, the cursor goes back to 0
   * and the hub is asked again at once; the reset answer's events are not read. `again` bounds that to one re-ask per
   * call: a hub that keeps answering `reset` counts as a failure, so the loop backs off instead of spinning.
   */
  async pollOnce (again = false): Promise<boolean> {
    const fetchImpl = this.o.fetch ?? (globalThis.fetch as unknown as HubFetch)
    const key = readKey(this.o.keyFile, this.keyProblem)
    const waitMs = this.o.waitMs ?? 25_000
    this.controller = new AbortController()
    const timeout = setTimeout(() => this.controller?.abort(), waitMs + 5_000)
    ;(timeout as any).unref?.()
    try {
      // An old hub ignores the unknown query parameter; a client that knows no epoch yet sends none.
      const known = !this.legacy && this.epoch ? `&epoch=${encodeURIComponent(this.epoch)}` : ''
      const response = await fetchImpl(`${this.o.url}/events?after=${this.after}&waitMs=${waitMs}${known}`, { headers: key ? keyHeaders(key) : {}, signal: this.controller.signal })
      if (!response.ok) { this.stats.failed++; return false }
      const body = await response.json() as { events?: unknown[], last?: number, epoch?: unknown, reset?: unknown }
      const restarted = typeof body.epoch === 'string' && body.epoch !== this.epoch && this.epoch !== undefined
      if (typeof body.epoch === 'string') this.epoch = body.epoch
      const reset = !this.legacy && body.reset === true
      // The answer was computed for the old cursor (ids past it do not exist yet): read the new hub from 0 at once.
      if (reset || (restarted && this.after > 0)) {
        this.after = 0
        this.stats.resets++
        if (again) { this.stats.failed++; return false }
        return await this.pollOnce(true)
      }
      for (const raw of body.events ?? []) {
        const id = (raw as { id?: unknown } | null)?.id
        if (typeof id !== 'number' || id <= this.after) continue
        // Game/system events this server forwarded itself (forward()) only move the cursor.
        this.after = id
        if (this.isOwn(raw)) { this.stats.ownSkipped++; continue }
        // Görev 17: a long-running hub keeps earlier sessions' events. Replaying them re-applied an old "stop" (and
        // would re-run old requests): skip events from before this process started, like the harness plugin does.
        const at = (raw as { at?: unknown }).at
        if (typeof at === 'number' && at < this.startedAt - 60_000) { this.stats.oldSkipped++; continue }
        const event = parseEvent(raw, this.epoch)
        if (!event) continue
        this.stats.received++
        try { this.o.onEvent(event) } catch { /* never breaks polling */ }
      }
      // A restarted hub counts from 1 again (hubs without an epoch).
      if (typeof body.last === 'number' && body.last < this.after) this.after = body.last
      return true
    } catch {
      this.stats.failed++
      return false
    } finally {
      clearTimeout(timeout)
    }
  }

  /**
   * Forwards one of this server's own game/system events to the hub (POST /event, same key), so a class 1 harness
   * plugin (OpenCode) can wake its session on it. Fire and forget; never throws.
   */
  async forward (event: ForwardEvent): Promise<boolean> {
    return (await this.forwardEvent(event)).ok
  }

  /** Görev 25: forward() that also returns the hub's id of the event (POST /event answers { ok, id, epoch }). */
  async forwardEvent (event: ForwardEvent): Promise<ForwardResult> {
    const fetchImpl = this.o.postFetch ?? (globalThis.fetch as unknown as HubPostFetch)
    const key = readKey(this.o.keyFile)
    if (!key) return { ok: false }
    const now = Date.now()
    for (const [t, at] of this.forwardedTexts) if (now - at > 120_000) this.forwardedTexts.delete(t)
    if (event.source === 'system') this.forwardedTexts.set(event.text, now)
    try {
      const response = await fetchImpl(`${this.o.url}/event`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...keyHeaders(key) },
        body: JSON.stringify({ ...event, origin: this.origin }),
        signal: AbortSignal.timeout(3_000)
      })
      if (!response.ok) return { ok: false }
      let body: { id?: unknown, epoch?: unknown } | null = null
      try { body = typeof response.json === 'function' ? await response.json() as { id?: unknown, epoch?: unknown } : null } catch { body = null }
      const id = Number(body?.id)
      return { ok: true, ...(Number.isInteger(id) && id > 0 ? { id } : {}), ...(typeof body?.epoch === 'string' ? { epoch: body.epoch } : {}) }
    } catch { return { ok: false } }
  }

  /**
   * Görev 25: is a class 1 harness plugin (waker) polling the hub right now? GET /wakers, cached WAKER_CACHE_MS.
   * Unreachable or old hub (404) = false, so the caller keeps the old blocking wait_for_events.
   */
  async wakerActive (at = Date.now()): Promise<boolean> {
    if (this.wakerCache && at - this.wakerCache.at < WAKER_CACHE_MS) return this.wakerCache.active
    this.wakerAsk ??= (async () => {
      const r = await this.request('GET', '/wakers', undefined, 1_500)
      const active = r.ok && r.body?.active === true
      const harnesses = Array.isArray(r.body?.harnesses) ? (r.body.harnesses as unknown[]).filter((h): h is string => typeof h === 'string').slice(0, 8) : []
      this.wakerCache = { at: Date.now(), active, harnesses }
      return active
    })().finally(() => { this.wakerAsk = undefined })
    return this.wakerAsk
  }

  /** Görev 25: the last GET /wakers answer (plugin_status). */
  get wakers (): { active: boolean, harnesses: string[], ageMs: number } | null {
    return this.wakerCache ? { active: this.wakerCache.active, harnesses: [...this.wakerCache.harnesses], ageMs: Date.now() - this.wakerCache.at } : null
  }

  /**
   * Görev 25: claims hub event ids for delivery by this MCP server (POST /claim, by 'mcp'). Returns the ids it may
   * deliver (nobody delivered them before), or null when the hub cannot say (unreachable, old hub, bad answer):
   * the caller then delivers everything (fail open).
   */
  /**
   * Görev 25: which of these ids another claimant (the harness plugin) already delivered; records nothing
   * (POST /claim with peek). null = the hub cannot say.
   */
  async delivered (ids: number[], epoch = this.epoch): Promise<Set<number> | null> {
    const list = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))].slice(0, 200)
    if (!list.length) return new Set()
    const r = await this.request('POST', '/claim', { ids: list, by: 'mcp', peek: true, ...(epoch ? { epoch } : {}) }, 1_500)
    if (!r.ok || !Array.isArray(r.body?.delivered)) return null
    return new Set((r.body.delivered as unknown[]).filter((id): id is number => typeof id === 'number'))
  }

  async claim (ids: number[], epoch = this.epoch): Promise<Set<number> | null> {
    return (await this.claimDetailed(ids, epoch))?.claimed ?? null
  }

  /**
   * Gorev 26 (hub protocol v2): claim() that also returns the ids another consumer holds a lease on (`pending`: the
   * harness plugin is delivering them right now and has not confirmed). They are not delivered yet, so the caller
   * keeps them queued; when the lease runs out or is released a later claim gets them. An id in neither set was
   * delivered by someone else. The claim stays permanent (no leaseMs): a wait_for_events result counts as delivered
   * the moment it returns. An old hub sends no `pending` (empty set); null = the hub cannot say (fail open).
   */
  async claimDetailed (ids: number[], epoch = this.epoch): Promise<ClaimAnswer | null> {
    const list = [...new Set(ids.filter((id) => Number.isInteger(id) && id > 0))].slice(0, 200)
    if (!list.length) return { claimed: new Set(), pending: new Set() }
    const r = await this.request('POST', '/claim', { ids: list, by: 'mcp', ...(epoch ? { epoch } : {}) }, 1_500)
    if (!r.ok || !Array.isArray(r.body?.claimed)) return null
    const numbers = (v: unknown): number[] => Array.isArray(v) ? (v as unknown[]).filter((id): id is number => typeof id === 'number') : []
    const claimed = new Set(numbers(r.body.claimed))
    // An id the hub lists as claimed is deliverable even if a confused answer also lists it as pending.
    const pending = new Set(this.legacy ? [] : numbers(r.body.pending).filter((id) => !claimed.has(id)))
    return { claimed, pending }
  }

  /**
   * Görev 18: one keyed request to a hub endpoint with a JSON answer. Never throws: an unreachable hub is
   * { ok: false, status: 0 }. The hub runs the advisor, the channel bridge, the idle nudge and the session summary.
   */
  async request (method: 'GET' | 'POST', pathname: string, body?: unknown, timeoutMs = 3_000): Promise<HubAnswer> {
    const fetchImpl = this.o.requestFetch ?? (globalThis.fetch as unknown as HubRequestFetch)
    const key = readKey(this.o.keyFile)
    if (!key) return { ok: false, status: 0, body: { code: 'HUB_NO_KEY' } }
    try {
      const response = await fetchImpl(`${this.o.url}${pathname}`, {
        method,
        headers: { ...keyHeaders(key), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
        ...(body !== undefined ? { body: JSON.stringify({ ...(body as object), origin: this.origin }) } : {}),
        signal: AbortSignal.timeout(timeoutMs)
      })
      let parsed: unknown = null
      try { parsed = await response.json() } catch { parsed = null }
      return { ok: response.ok, status: response.status, body: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null }
    } catch { return { ok: false, status: 0, body: null } }
  }

  /** An event this process forwarded: same origin tag, or (old hub without origin) a system event with a text we sent. */
  private isOwn (raw: unknown): boolean {
    const e = raw as { origin?: unknown, source?: unknown, text?: unknown } | null
    if (!e) return false
    if (e.origin === this.origin) return true
    if (e.source === 'system' && typeof e.text === 'string' && e.origin === undefined) {
      const at = this.forwardedTexts.get(e.text)
      return at !== undefined && Date.now() - at <= 120_000
    }
    return false
  }

  private async loop (): Promise<void> {
    let failures = 0
    while (!this.stopped) {
      const ok = await this.pollOnce()
      if (this.stopped) return
      failures = ok ? 0 : failures + 1
      if (!ok) {
        if (failures === 1) this.o.log?.('[plugin-hub] event hub not reachable; retrying in the background')
        await this.sleep(Math.min(60_000, (this.o.retryMs ?? 5_000) * Math.min(failures, 6)))
      }
    }
  }
}
