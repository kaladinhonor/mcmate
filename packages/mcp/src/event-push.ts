// Game event push (MCP -> supervisor), see ARAYUZLER.md "Oyun olayı itme".
// Fire-and-forget: a slow or dead supervisor never blocks the game loop,
// failures are dropped silently. Each kind + person is rate limited (30 s).
// Görev 7 §10-6: chat kinds (whisper, mentioned_in_chat) are keyed by person + exact text, so only a repeat
// of the SAME message is dropped; a friend's different second message within 30 s still reaches the
// supervisor, which owns the real suppression table (bot/notifications.json). Old: MCMATE_CHAT_SUPPRESS_LEGACY=1
// (older name MCAI_SOHBET_BASTIRMA_ESKI).

export type PushKind =
  | 'death'
  | 'attacked_by_player'
  | 'low_health'
  | 'friend_joined'
  | 'friend_left'
  | 'stranger_nearby'
  | 'kick'
  | 'connection_stopped'
  | 'whisper'
  | 'mentioned_in_chat'
  | 'tool_low_durability'
  | 'permission_granted'
  | 'job_done'
  | 'job_failed'
  /** Gorev 7: Grim setback storm guard fired (context/log only; off unless MCMATE_SETBACK_EVENT=1). */
  | 'setback_storm'

export interface PushEvent {
  source: 'game'
  kind: PushKind
  /** Related player, or the bot itself. */
  user: string
  /** Short Turkish summary (supervisor templates may replace it). */
  text: string
  priority: 'now' | 'next' | 'later'
  data: Record<string, unknown>
}

export type FetchLike = (url: string, init: { method: string; headers: Record<string, string>; body: string; signal?: AbortSignal }) => Promise<{ ok: boolean; status: number }>

export interface EventPusherOptions {
  url?: string
  minIntervalMs?: number
  timeoutMs?: number
  maxInFlight?: number
  fetch?: FetchLike
  now?: () => number
  /**
   * Görev 7 Ö10: süpervizör /event anahtarı (`x-mcmate-event-key` başlığı; Görev 31: bir sürüm eski adı `x-mcai-olay`
   * da gönderilir). Verilmezse MCMATE_EVENT_KEY, o da yoksa eski adı MCAI_OLAY_ANAHTARI (süpervizör MCP'ye ortamla
   * verir). Anahtar loglanmaz.
   */
  key?: string
}

export class EventPusher {
  readonly url?: string
  private readonly minIntervalMs: number
  private readonly timeoutMs: number
  private readonly maxInFlight: number
  private readonly fetchImpl?: FetchLike
  private readonly now: () => number
  private readonly key?: string
  private readonly lastSent = new Map<string, number>()
  private inFlight = 0
  readonly stats = { sent: 0, failed: 0, rateLimited: 0, dropped: 0 }

  constructor(options: EventPusherOptions = {}) {
    const url = options.url?.trim()
    // Only plain http(s) URLs; anything else keeps the channel off.
    this.url = url && /^https?:\/\//i.test(url) ? url : undefined
    this.minIntervalMs = options.minIntervalMs ?? 30_000
    this.timeoutMs = options.timeoutMs ?? 1_500
    this.maxInFlight = options.maxInFlight ?? 8
    this.fetchImpl = options.fetch ?? (typeof fetch === 'function' ? (fetch as unknown as FetchLike) : undefined)
    this.now = options.now ?? Date.now
    const key = (options.key ?? process.env.MCMATE_EVENT_KEY ?? process.env.MCAI_OLAY_ANAHTARI ?? '').trim()
    this.key = /^[A-Za-z0-9_-]{24,128}$/.test(key) ? key : undefined
  }

  get enabled(): boolean {
    return Boolean(this.url && this.fetchImpl)
  }

  /**
   * Queue one event. Returns false when it was not sent (channel off, rate
   * limited, too many requests in flight). Never throws, never awaits.
   */
  push(event: Omit<PushEvent, 'source'>, options: { rateKey?: string } = {}): boolean {
    if (!this.enabled) return false
    // rateKey: events that are distinct by nature (one per background job) are not merged by person.
    const chat = (event.kind === 'whisper' || event.kind === 'mentioned_in_chat') && (process.env.MCMATE_CHAT_SUPPRESS_LEGACY ?? process.env.MCAI_SOHBET_BASTIRMA_ESKI) !== '1'
    const textKey = chat ? `|${String(event.text ?? '').toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 200)}` : ''
    const key = `${event.kind}|${options.rateKey ?? String(event.user ?? '').toLowerCase()}${textKey}`
    const at = this.now()
    const last = this.lastSent.get(key)
    if (last !== undefined && at - last < this.minIntervalMs) { this.stats.rateLimited++; return false }
    if (this.inFlight >= this.maxInFlight) { this.stats.dropped++; return false }
    this.lastSent.set(key, at)
    if (this.lastSent.size > 512) {
      for (const [entry, sentAt] of this.lastSent) if (at - sentAt >= this.minIntervalMs) this.lastSent.delete(entry)
    }
    const body = JSON.stringify({ source: 'game', ...event, text: String(event.text).slice(0, 300) })
    this.inFlight++
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      controller = new AbortController()
      timer = setTimeout(() => controller?.abort(), this.timeoutMs)
      ;(timer as any).unref?.()
      Promise.resolve()
        .then(() => this.fetchImpl!(this.url!, { method: 'POST', headers: { 'content-type': 'application/json', ...(this.key ? { 'x-mcmate-event-key': this.key, 'x-mcai-olay': this.key } : {}) }, body, signal: controller!.signal }))
        .then((response) => { if (response.ok) this.stats.sent++; else this.stats.failed++ }, () => { this.stats.failed++ })
        .finally(() => { this.inFlight--; if (timer) clearTimeout(timer) })
    } catch {
      this.inFlight--
      if (timer) clearTimeout(timer)
      this.stats.failed++
    }
    return true
  }
}
