// Plugin mode, part 2 (split from plugin-mode.ts): the bounded event queue and the stop / resume phrase rule.

// ---------------------------------------------------------------- event queue

export type QueuedSource = 'game' | 'voice' | 'discord' | 'chat' | 'system'

export interface QueuedEvent {
  id: number
  at: number
  source: QueuedSource
  kind: string
  user: string
  text: string
  priority: 'now' | 'next' | 'later'
  /** True only when the sender's identity was verified as a configured friend. */
  verifiedFriend: boolean
  data?: Record<string, unknown>
}

export type QueueInput = Omit<QueuedEvent, 'id' | 'at'> & { at?: number }

/** Bounded FIFO; oldest events drop first. Waiters wake on the next push. Identical events within dedupeMs merge. */
export class EventQueue {
  private items: QueuedEvent[] = []
  private nextId = 1
  private readonly waiters = new Set<() => void>()
  private readonly listeners = new Set<(event: QueuedEvent) => void>()
  private readonly recent = new Map<string, number>()
  dropped = 0
  merged = 0

  constructor (private readonly capacity = 200, private readonly now: () => number = Date.now, private readonly dedupeMs = 10_000) {}

  get size (): number { return this.items.length }

  push (input: QueueInput): QueuedEvent | undefined {
    const at = input.at ?? this.now()
    const key = `${input.source}|${input.kind}|${input.user.toLowerCase()}|${input.text}`
    const last = this.recent.get(key)
    if (last !== undefined && at - last < this.dedupeMs) { this.merged++; return undefined }
    this.recent.set(key, at)
    if (this.recent.size > 256) for (const [k, t] of this.recent) if (at - t >= this.dedupeMs) this.recent.delete(k)
    const event: QueuedEvent = { ...input, id: this.nextId++, at, text: input.text.slice(0, 400) }
    this.items.push(event)
    while (this.items.length > this.capacity) { this.items.shift(); this.dropped++ }
    for (const wake of [...this.waiters]) wake()
    for (const listener of this.listeners) { try { listener(event) } catch { /* a listener never breaks the queue */ } }
    return event
  }

  /** Görev 25: the queued events, oldest first (read only). */
  list (): readonly QueuedEvent[] { return this.items }

  /** Görev 25: removes the queued events that match (delivered elsewhere); returns how many. Not counted as dropped. */
  remove (match: (event: QueuedEvent) => boolean): number {
    const before = this.items.length
    this.items = this.items.filter((e) => !match(e))
    return before - this.items.length
  }

  /**
   * Gorev 26: puts drained events back with their id and time (no listeners, no waiters, no merge): another consumer
   * holds a lease on them at the hub, so they are neither delivered now nor lost. A later drain returns them again.
   */
  restore (events: readonly QueuedEvent[]): void {
    if (!events.length) return
    const have = new Set(this.items.map((e) => e.id))
    this.items = [...events.filter((e) => !have.has(e.id)), ...this.items].sort((a, b) => a.id - b.id)
    while (this.items.length > this.capacity) { this.items.shift(); this.dropped++ }
  }

  onPush (listener: (event: QueuedEvent) => void): () => void {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  /** Removes and returns up to max events, most urgent first, then oldest first. */
  drain (max = 20): QueuedEvent[] {
    const rank = { now: 0, next: 1, later: 2 } as const
    const sorted = [...this.items].sort((a, b) => rank[a.priority] - rank[b.priority] || a.id - b.id)
    const out = sorted.slice(0, Math.max(1, max))
    const taken = new Set(out.map((e) => e.id))
    this.items = this.items.filter((e) => !taken.has(e.id))
    return out
  }

  /** Waits until at least one event is queued or the timeout passes (an abort ends it early). */
  async wait (timeoutMs: number, max = 20, signal?: AbortSignal): Promise<QueuedEvent[]> {
    if (this.items.length || timeoutMs <= 0) return this.drain(max)
    await new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const done = (): void => {
        if (timer) clearTimeout(timer)
        this.waiters.delete(done)
        signal?.removeEventListener('abort', done)
        resolve()
      }
      timer = setTimeout(done, timeoutMs)
      this.waiters.add(done)
      signal?.addEventListener('abort', done, { once: true })
    })
    return this.items.length ? this.drain(max) : []
  }
}

// ---------------------------------------------------------------- stop / resume phrases

// Görev 31 M1: the voice bridge's model-free stop rule (reference: ses/src/stop.js), copied here because the packages
// do not import each other. The same twin lives in supervisor/src/status.ts and plugin/shared/waker-core.js; the word
// lists must be the same text and all four must decide ses/test/stop-corpus.json the same way
// (tools/test/g31-dur-stop-rule.test.mjs). Before, any message up to 80 characters holding "kes", "bırak" or "dur"
// was a lasting stop here ("ağacı kes", "orada dur"), while "iptal" and "yeter" were missed.
// Only a short, explicit stop: wake names (with suffixes) and filler may come before or after; every other word must
// be a stop word.

function durKatla (metin: string): string[] {
  return String(metin ?? '')
    .toLocaleLowerCase('tr-TR')
    .replace(/[ıİ]/g, 'i').replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ğ/g, 'g').replace(/ö/g, 'o').replace(/ü/g, 'u')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}
const DUR_BOT = /^bot(?:um|a|cum|cugum|cigim)?$/
const AD_EKI = /^(?:im|cim|cigim|e|a|i|in|um|ya|ye|yi)$/
const DUR_DOLGU = ['hey', 'ey', 'ya', 'yahu', 'abi', 'kanka', 'lan', 'be', 'tamam', 'lutfen', 'hemen', 'artik', 'simdi', 'hadi', 'oglum', 'dostum']
const DUR_DOLGU_EK = ['please', 'it', 'playing', 'now', 'ok', 'okay', 'right', 'just', 'that', 'pls', 'no']
const DUR_SOZ = /^(?:dur+|dursana|durun|durunuz|durdur|durdurun|stop|halt|freeze|iptal|birak|yeter|kes|vazgec|cancel|abort)$/
const DOLGU = new Set([...DUR_DOLGU, ...DUR_DOLGU_EK])
// Görev 33 (D03): explicit action cancels and short waits are stops too. A short wait: stop/wait words with only a
// duration ("dur bir dakika", "biraz bekle", "wait a minute", "hold on"). An action cancel: a Turkish verbal noun of a
// known action before bırak/kes/durdur/vazgeç ("kazmayı bırak", "ağaç kesmeyi bırak", "kazmaktan vazgeç"), or
// stop/quit before an English -ing verb ("stop mining", "stop following me"). Still not a stop: "sakın durma",
// "don't stop", "kazmayı bırakma", "elmayı bırak", "beni bekle", "kazmayı bırak ve gel".
const BEKLE_SOZ = /^(?:bekle|bekleyin|beklesene|wait)$/
const SURE_SOZ = /^(?:bir|bi|biraz|birazcik|dakika|dakka|saniye|sn|a|one|minute|min|sec|second|moment|bit)$/
const TUT_SOZ = /^(?:hold|hang)$/
const EYLEM_ISIM = /^(?:kaz|kes|kir|yap|kos|saldir|topla|ara|yuru|zipla|avla|savas|dovus|oyna|yik|boz|kovala|et|gez|dolas|tasi|koy|izle|ilerle|yuz|tirman|vur|ye|ic)(?:mayi|meyi|maktan|mekten)$/
const EYLEM_BIRAK = /^(?:birak|birakin|kes|durdur|durdurun|vazgec)$/
const GERUND = /^[a-z]{2,}ing$/
const GERUND_DEGIL = /^(?:thing|nothing|something|anything|everything|king|ring|wing|spring|string|sing|swing|bring|sting|ceiling|morning|evening|ping)$/

/** The words left after names and filler: a plain stop, a short wait or an explicit action cancel (Görev 33 D03). */
function durKalaniMi (kalan: readonly string[]): boolean {
  if (!kalan.length || kalan.length > 4) return false
  if (kalan.length <= 3 && kalan.every((t) => DUR_SOZ.test(t))) return true
  let cekirdek = 0
  let bekleme = true
  for (let i = 0; i < kalan.length; i++) {
    const t = kalan[i]!
    if (DUR_SOZ.test(t) || BEKLE_SOZ.test(t)) { cekirdek++; continue }
    if (TUT_SOZ.test(t) && (kalan[i + 1] === 'on' || kalan[i + 1] === 'up')) { cekirdek++; i++; continue }
    if (SURE_SOZ.test(t)) continue
    bekleme = false
    break
  }
  if (bekleme && cekirdek > 0) return true
  if (kalan.length >= 2 && EYLEM_BIRAK.test(kalan[kalan.length - 1]!) && EYLEM_ISIM.test(kalan[kalan.length - 2]!)) return true
  return kalan.length >= 2 && (kalan[0] === 'stop' || kalan[0] === 'quit') && GERUND.test(kalan[1]!) && !GERUND_DEGIL.test(kalan[1]!)
}

function durAdKaliplari (adlar: readonly string[]): string[][] {
  return adlar.map((a) => durKatla(a)).filter((p) => p.join('').length >= 3).sort((x, y) => y.length - x.length)
}

function adEslesir (tok: readonly string[], i: number, kaliplar: readonly string[][]): number {
  const t = tok[i]!
  for (const k of kaliplar) {
    if (k.length > 1) { if (k.every((p, j) => tok[i + j] === p)) return k.length; continue }
    if (t === k[0] || (t.startsWith(k[0]!) && AD_EKI.test(t.slice(k[0]!.length)))) return 1
  }
  return 0
}

/**
 * A short message whose intent is "stop" (the voice bridge's rule). `names`: wake names to skip, e.g. the bot's name
 * (MCMATE_BOT_NAME); "bot", "botum" are always skipped.
 */
export function isStopRequest (message: string, names: readonly string[] = []): boolean {
  // A repeated stop word counts once ("STOP STOP STOP STOP", "dur dur dur dur"), before the length limit.
  const tok = durKatla(message).filter((t, i, a) => !(i > 0 && t === a[i - 1] && DUR_SOZ.test(t)))
  if (!tok.length || tok.length > 7) return false
  const kaliplar = durAdKaliplari(names.filter(Boolean))
  const kalan: string[] = []
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i]!
    const n = adEslesir(tok, i, kaliplar)
    if (n) { i += n - 1; continue }
    if (DUR_BOT.test(t) || DOLGU.has(t)) continue
    if (t === 'et' && kalan[kalan.length - 1] === 'iptal') continue
    kalan.push(t)
  }
  return durKalaniMi(kalan)
}

const RESUME_WORDS = /(?:^|[^\p{L}\p{N}_])(resume|continue|carry on|keep playing|go on|devam|devam et|devam edebilirsin)(?=$|[^\p{L}\p{N}_])/iu

/** A short message with a resume word and no stop word ("don't continue, stop" is not a resume). Unchanged by Görev 31. */
export function isResumeRequest (message: string): boolean {
  const m = message.trim()
  return m.length > 0 && m.length <= 80 && RESUME_WORDS.test(m) && !durKatla(m).some((t) => DUR_SOZ.test(t))
}
