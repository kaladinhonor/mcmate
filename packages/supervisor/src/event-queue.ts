// Olay kuyruğu: HTTP /event → SDK streaming input (SDKUserMessage).
// SDK 0.3.346'da SDKUserMessage.priority ('now'|'next'|'later'), origin ve shouldQuery
// alanları tiplerde var (sdk.d.ts). Bunlar CLI'a iletilir; ek olarak kendi kuyruğumuz:
//  - kapı kapalıyken (kota/hata beklemesi) olaylar burada bekler, açılınca öncelik sırasıyla çıkar,
//  - kuyruk sınırı: dolunca önce en eski 'later', sonra en eski 'next' düşer; 'now' yalnız kendi
//    tavanında (MAX_NOW, A05-12) en eskisi düşer,
//  - aynı kaynaktan aynı metin 5 sn içinde tekrar gelirse birleştirilir,
//  - eventStream bir AbortSignal alır: query yeniden başlarken eski üreteç olay çalmaz (A05-8).
import crypto from 'node:crypto'
import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { policyTimeZone } from './play-hours.js'

export type Priority = 'now' | 'next' | 'later'
export type Source = 'discord_voice' | 'discord_text' | 'game' | 'system' | 'chat'

export interface BotEvent {
  id: string
  source: Source
  user?: string
  discordId?: string
  text: string
  priority: Priority
  receivedAt: number
  /** false: modeli çağırmadan bağlama ekle (durum bilgisi). */
  shouldQuery: boolean
  /** Oyun olayı türü (yalnız source:"game"; MCP olay itme, ARAYUZLER.md). */
  kind?: string
  /** Oyun olayı ayrıntısı (yalnız source:"game"; düz nesne, ≤2 KB). */
  data?: Record<string, unknown>
  /** Discord görünen adı (ses köprüsü sözleşmesi, A06-1); kimlik için KULLANILMAZ. */
  displayName?: string
  /**
   * Discord kaynaklı olayda kimlik süpervizörde discordId → kisiler.json eşleşmesinden türetilir
   * (A06-1). true: eşleşen arkadaş (user = MC adı); false: misafir (user yok, displayName gösterilir).
   */
  dogrulandi?: boolean
  /** Görev 15 EK 2: verified sender's role (access.ts); shown in the label for owner/trusted. */
  rol?: string
  /**
   * Görev 19 B1: süren uzun turu kesmek için 'next'ten 'now'a yükseltildi (provider/pace.ts acilKesme). SDK 'now'
   * mesajında turu hemen bitirir; insan olayında origin human da verilir.
   */
  acil?: boolean
  /** Modele giden metnin sonuna eklenen kısa süpervizör notu (ör. [ses] canlı durum, A02-8). */
  ek?: string
  /** Ses köprüsü (A07-4): metnin kaynağı. stt = konuşmadan çevrildi (hatalı olabilir), yazi = Discord yazısı. */
  kaynak?: 'stt' | 'yazi'
  /** Ses köprüsü (A07-4): olayın neden iletildiği. pencere = uyandırma sözü yok, açık konuşma penceresinde duyuldu. */
  neden?: 'uyandirma' | 'pencere' | 'mention' | 'cevap'
  /**
   * Yalnız iç olay (Ö5): süpervizörün boşta dürtüsü. parseEvent (HTTP yolu) bu alanı ASLA koymaz;
   * dürtü metin önekine bakılarak tanınmaz.
   */
  durtu?: true
  /**
   * Yalnız iç (Ö2): doğrulanmış insan isteği (Discord arkadaşı, oyun içi doğrulanmış arkadaş) ya da 'now' oyun
   * olayı. Saatlik sınır dolunca yalnız bunlar (ve tur açmayan bağlam) modele gider. HTTP yolu bu alanı koymaz.
   */
  insan?: true
  /** Ses köprüsü istek kimliği (Ö11): /say'e geri verilir, köprü logunda uçtan uca zaman eşleşir. */
  istekId?: string
  /** Chat channel adapters (Task 14 item 2): channel id, e.g. "telegram", "web". Required for source "chat". */
  channel?: string
  /** Channel-specific user reference "<channel>:<id>"; identity comes ONLY from an exact people[].identities match. */
  userRef?: string
  /** Sub-route within the channel (e.g. "telegram", "web"); informational. */
  route?: string
  /** Opaque reply target (at most 256 bytes); the bridge routes /say answers for this request back to it. */
  replyTo?: string
}

/** Channel id format (the bridge registry uses the same rule). */
export const CHANNEL_ID = /^[a-z][a-z0-9_-]{1,23}$/
/** Max replyTo size in bytes. */
export const MAX_REPLY_TO = 256

const KAYNAKLAR = ['stt', 'yazi'] as const
const NEDENLER = ['uyandirma', 'pencere', 'mention', 'cevap'] as const

const RANK: Record<Priority, number> = { now: 0, next: 1, later: 2 }
const SOURCES: Source[] = ['discord_voice', 'discord_text', 'game', 'system', 'chat']
/** Dış (HTTP) olay metni sınırı. */
export const MAX_TEXT = 600
/** İç (süpervizör kaynaklı) olay metni sınırı: dürtü/sistem talimatı kesilmesin (A02-1). */
export const MAX_INTERNAL_TEXT = 2000
/** Kuyrukta en çok bu kadar 'now' olay (A05-12); aşılırsa en eski 'now' düşer. */
export const MAX_NOW = 20

export class EventValidationError extends Error {}

export function defaultPriority(source: Source): Priority {
  if (source === 'discord_voice') return 'now'
  if (source === 'system') return 'later'
  return 'next'
}

/**
 * HTTP gövdesini doğrular ve olaya çevirir. opts.internal: süpervizörün kendi ürettiği olay
 * (dürtü, sistem notu); metin MAX_INTERNAL_TEXT'e kadar kesilmez. HTTP yolu internal vermez.
 */
export function parseEvent(body: unknown, now = Date.now(), opts: { internal?: boolean } = {}): BotEvent {
  if (!body || typeof body !== 'object') throw new EventValidationError('gövde JSON nesnesi olmalı')
  const b = body as Record<string, unknown>
  const source = b.source as Source
  if (!SOURCES.includes(source)) throw new EventValidationError('source geçersiz')
  if (typeof b.text !== 'string' || !b.text.trim()) throw new EventValidationError('text boş')
  let priority = (b.priority as Priority) ?? defaultPriority(source)
  if (!(priority in RANK)) throw new EventValidationError('priority geçersiz')
  // Yalnız ses köprüsü 'now' kullanabilir; diğer kaynaklar en çok 'next'.
  if (priority === 'now' && source !== 'discord_voice') priority = 'next'
  const chan = parseChannelFields(b, source)
  const user = typeof b.user === 'string' ? clean(tekSatir(b.user)).slice(0, 40) : undefined
  const discordId = typeof b.discordId === 'string' && /^\d{5,25}$/.test(b.discordId) ? b.discordId : undefined
  // Görev 20 A16(3): dış kaynaklı metinde satır/paragraf ayırıcı ve sekme boşluğa çevrilir (sahte olay satırı yok).
  const text = (opts.internal ? clean(b.text) : clean(tekSatir(b.text))).slice(0, opts.internal ? MAX_INTERNAL_TEXT : MAX_TEXT)
  const displayName = typeof b.displayName === 'string' && clean(tekSatir(b.displayName)) ? clean(tekSatir(b.displayName)).slice(0, 40) : undefined
  let kind: string | undefined
  let data: Record<string, unknown> | undefined
  if (source === 'game' && b.kind !== undefined) {
    if (typeof b.kind !== 'string' || !/^[a-z][a-z0-9_]{0,39}$/.test(b.kind)) throw new EventValidationError('kind geçersiz')
    kind = b.kind
    if (b.data !== undefined && b.data !== null) {
      if (typeof b.data !== 'object' || Array.isArray(b.data)) throw new EventValidationError('data nesne olmalı')
      if (JSON.stringify(b.data).length > 2048) throw new EventValidationError('data çok büyük')
      data = b.data as Record<string, unknown>
    }
  }
  // Bridge events (Discord and chat channels) may carry displayName / kaynak / neden / istekId.
  const kopru = source === 'discord_voice' || source === 'discord_text' || source === 'chat'
  return {
    id: crypto.randomUUID(),
    source,
    user,
    discordId,
    text,
    priority,
    receivedAt: now,
    shouldQuery: !(source === 'system' && priority === 'later'),
    ...(kind ? { kind } : {}),
    ...(data ? { data } : {}),
    ...(displayName && kopru ? { displayName } : {}),
    // Yalnız köprü kaynaklı olaylarda ve yalnız bilinen değerler (bilinmeyen değer sessizce yok sayılır).
    ...(kopru && (KAYNAKLAR as readonly unknown[]).includes(b.kaynak) ? { kaynak: b.kaynak as BotEvent['kaynak'] } : {}),
    ...(kopru && (NEDENLER as readonly unknown[]).includes(b.neden) ? { neden: b.neden as BotEvent['neden'] } : {}),
    ...(kopru && typeof b.istekId === 'string' && /^[A-Za-z0-9-]{4,40}$/.test(b.istekId) ? { istekId: b.istekId } : {}),
    ...chan,
  }
}

/**
 * Optional channel fields (backward compatible). source "chat" requires channel + userRef; Discord events may carry
 * them too (channel must then be "discord"); other sources ignore them. The userRef prefix must equal the channel.
 */
function parseChannelFields(b: Record<string, unknown>, source: Source): Pick<BotEvent, 'channel' | 'userRef' | 'route' | 'replyTo'> {
  const chat = source === 'chat'
  if (!chat && source !== 'discord_voice' && source !== 'discord_text') return {}
  if (!chat && b.channel === undefined && b.userRef === undefined && b.replyTo === undefined && b.route === undefined) return {}
  const channel = b.channel === undefined && !chat ? 'discord' : b.channel
  if (typeof channel !== 'string' || !CHANNEL_ID.test(channel)) throw new EventValidationError('channel invalid')
  if (chat && channel === 'discord') throw new EventValidationError('channel discord must use discord_* sources')
  if (!chat && channel !== 'discord') throw new EventValidationError('channel must be discord for discord_* sources')
  const out: Pick<BotEvent, 'channel' | 'userRef' | 'route' | 'replyTo'> = { channel }
  if (b.userRef !== undefined || chat) {
    if (typeof b.userRef !== 'string' || !b.userRef.startsWith(channel + ':') || !/^[a-z][a-z0-9_-]{1,23}:[^\s]{1,128}$/.test(b.userRef))
      throw new EventValidationError('userRef invalid')
    out.userRef = b.userRef
  }
  if (b.route !== undefined) {
    if (typeof b.route !== 'string' || !/^[a-z][a-z0-9_:-]{0,47}$/.test(b.route)) throw new EventValidationError('route invalid')
    out.route = b.route
  }
  if (b.replyTo !== undefined) {
    if (typeof b.replyTo !== 'string' || !b.replyTo || Buffer.byteLength(b.replyTo, 'utf8') > MAX_REPLY_TO || /[\u0000-\u001f\u007f]/.test(b.replyTo))
      throw new EventValidationError('replyTo invalid')
    out.replyTo = b.replyTo
  }
  return out
}

/** Person as seen by the chat identity resolver (settings people[] entries). */
export interface ChatPerson {
  minecraftName: string
  role?: string
  discordId?: string
  identities?: Record<string, string | undefined>
}

/**
 * Chat identity (the A06-1 rule for every channel): exact `people[].identities.<channel>` match on the id part of
 * userRef; display names are never used. `discord:<id>` also matches the legacy `discordId`. `web:panel` falls back
 * to the person with role "owner" when nobody claims a web identity (the panel key is held by the local user);
 * MCMATE_WEB_PANEL_OWNER_FALLBACK=0 turns that fallback off, as in the voice bridge (Görev 31, 7e). Only the roles
 * owner / trusted / friend (or no role = friend) are people: "guest", a typo or an unknown role is never verified
 * (Görev 31, 2c; same rule as the bridge isMember).
 */
const CHAT_MEMBER_ROLES: ReadonlySet<string> = new Set(['owner', 'trusted', 'friend'])

export function chatPersonFor(people: readonly ChatPerson[], userRef: string | undefined): ChatPerson | undefined {
  if (!userRef) return undefined
  const i = userRef.indexOf(':')
  if (i <= 0) return undefined
  const channel = userRef.slice(0, i)
  const id = userRef.slice(i + 1)
  if (!id) return undefined
  const list = (people ?? []).filter((p) => p && typeof p.minecraftName === 'string' && p.minecraftName)
  let p = list.find((x) => {
    const v = x.identities && Object.prototype.hasOwnProperty.call(x.identities, channel) ? x.identities[channel] : undefined
    return typeof v === 'string' && v === id
  })
  if (!p && channel === 'discord') p = list.find((x) => !!x.discordId && x.discordId === id)
  if (!p && userRef === 'web:panel' && process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK !== '0' && !list.some((x) => x.identities?.web)) p = list.find((x) => x.role === 'owner')
  return p && (p.role === undefined || p.role === null || CHAT_MEMBER_ROLES.has(p.role)) ? p : undefined
}

/** Supervisor-side identity for source "chat": verified friend (user = MC name) or guest (user dropped). */
export function resolveChatIdentity(e: BotEvent, people: readonly ChatPerson[]): BotEvent {
  if (e.source !== 'chat') return e
  const p = chatPersonFor(people, e.userRef)
  if (p) return { ...e, user: p.minecraftName, dogrulandi: true }
  const displayName = e.displayName ?? (e.user && e.user.toLowerCase() !== 'misafir' ? e.user : undefined)
  return { ...e, user: undefined, displayName, dogrulandi: false }
}

/** CR/LF, sekme, dikey sekme, form feed, NEL, satır/paragraf ayırıcı → tek boşluk. */
function tekSatir(s: string): string {
  return s.replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, ' ')
}

function clean(s: string): string {
  // Kontrol karakterleri, bidi ve sıfır genişlikli karakterler; §-renk kodları.
  return s
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, '')
    .replace(/§./g, '')
    .trim()
}

/**
 * Model-facing event labels (Görev 14 B4). The label language follows the install `language` setting
 * (index.ts calls setEventLabelLanguage). 'en' is the open-source default; 'tr' keeps the labels the private
 * bot prompt (bot/CLAUDE.md) was written for. Module default stays 'tr' for the tests only: index.ts always sets it from
 * the settings at start (schema default 'en', Görev 38 EK), so users never see this default. Existing behaviour does not change
 * when nothing sets it.
 */
export interface EventLabels {
  voice: string
  voiceWindow: string
  discord: string
  game: string
  system: string
  guest: string
  owner: string
  trusted: string
  time: string
}
export const EVENT_LABELS: Readonly<Record<'en' | 'tr', EventLabels>> = Object.freeze({
  en: { voice: '[voice]', voiceWindow: '[voice·window]', discord: '[discord]', game: '[game]', system: '[system]', guest: 'guest', owner: 'owner', trusted: 'trusted', time: 'time' },
  tr: { voice: '[ses]', voiceWindow: '[ses·pencere]', discord: '[discord]', game: '[oyun]', system: '[sistem]', guest: 'misafir', owner: 'sahip', trusted: 'güvenilir', time: 'saat' },
})
let labels: EventLabels = EVENT_LABELS.tr

/** Picks the label set: 'tr*' → Turkish, anything else → English. Returns the active set. */
export function setEventLabelLanguage(language: string | undefined): EventLabels {
  labels = /^tr\b/i.test(language ?? '') ? EVENT_LABELS.tr : EVENT_LABELS.en
  return labels
}
export function eventLabels(): EventLabels {
  return labels
}

function prefixFor(source: Source): string {
  switch (source) {
    case 'discord_voice':
      return labels.voice
    case 'discord_text':
      return labels.discord
    case 'game':
      return labels.game
    case 'system':
      return labels.system
    default:
      return '[chat]'
  }
}

/**
 * Olayın yerel saati (SS:DD): bot notlara saat uydurmasın (bot/CLAUDE.md "Hafıza"). Görev 20 A40(6): saat dilimi
 * MCMATE_TIMEZONE, yoksa sistem dilimi (eskiden sabit Europe/Istanbul; eski davranış: MCMATE_TIMEZONE=Europe/Istanbul).
 */
export function olaySaati(ms: number): string {
  return new Date(ms).toLocaleTimeString('tr-TR', { timeZone: policyTimeZone(), hour: '2-digit', minute: '2-digit', hour12: false })
}

/** Misafir (kisiler.json'da discordId eşleşmeyen Discord kullanıcısı) için görünen ad etiketi. */
export function misafirEtiketi(e: Pick<BotEvent, 'displayName' | 'user'>): string {
  const ad = e.displayName ?? (e.user && e.user.toLowerCase() !== 'misafir' && e.user.toLowerCase() !== 'guest' ? e.user : undefined)
  return ad ? `${labels.guest} (${ad})` : labels.guest
}

/**
 * Önek (P4 önerisi, A07-4): ses olayı uyandırma sözü olmadan açık pencerede duyulduysa `[ses·pencere]`;
 * söz bota söylenmemiş olabilir. Misafir biçimi `[ses] misafir (<ad>):` olarak kalır (bot/CLAUDE.md bunu anlatıyor).
 */
export function onek(e: Pick<BotEvent, 'source' | 'neden' | 'channel'>): string {
  if (e.source === 'discord_voice' && e.neden === 'pencere') return labels.voiceWindow
  if (e.source === 'chat' && e.channel && CHANNEL_ID.test(e.channel)) return `[${e.channel}]`
  return prefixFor(e.source)
}

export function formatEvent(e: BotEvent): string {
  const discord = e.source === 'discord_voice' || e.source === 'discord_text' || e.source === 'chat'
  const rolEki = e.user && (e.rol === 'owner' || e.rol === 'trusted') ? ` (${labels[e.rol]})` : ''
  const kim = discord && e.dogrulandi === false ? misafirEtiketi(e) : e.user ? `${e.user}${rolEki}` : e.user
  const who = kim ? `${kim}: ` : ''
  return `${onek(e)} ${who}${e.text} (${labels.time} ${olaySaati(e.receivedAt)})${e.ek ? ' ' + e.ek : ''}`
}

export function toUserMessage(e: BotEvent): SDKUserMessage {
  const msg: SDKUserMessage = {
    type: 'user',
    message: { role: 'user', content: formatEvent(e) },
    parent_tool_use_id: null,
    priority: e.priority,
    shouldQuery: e.shouldQuery,
    timestamp: new Date(e.receivedAt).toISOString(),
  }
  // 'now' + origin human: çalışan MCP çağrısını arka plana alıp hemen okur (sdk.d.ts / ARASTIRMA §2.1).
  if (e.source === 'discord_voice' || (e.acil && e.insan)) msg.origin = { kind: 'human' }
  return msg
}

/**
 * Kuyruk birleştirme anahtarı (5 sn içinde aynı olay). Görev 20 C24: kaynak + kişi + metin yanında kanal, kanal
 * kullanıcı kimliği (misafirde user yoktur), oyun olayı türü ve cevap hedefi de eşleşmeli; yoksa iki farklı misafir
 * ya da aynı kişinin iki kanalı tek olaya birleşip biri cevapsız kalıyordu. Eski anahtar: MCMATE_QUEUE_MERGE_LEGACY=1.
 */
export function ayniOlay(x: BotEvent, e: BotEvent): boolean {
  if (x.source !== e.source || x.user !== e.user || x.text !== e.text) return false
  if (process.env.MCMATE_QUEUE_MERGE_LEGACY === '1') return true
  return x.channel === e.channel && x.userRef === e.userRef && x.kind === e.kind && x.replyTo === e.replyTo && x.discordId === e.discordId
}

export class EventQueue {
  private items: BotEvent[] = []
  private waiters: (() => void)[] = []
  private closed = false
  constructor(
    private readonly max = 50,
    private readonly maxNow = MAX_NOW,
  ) {}

  get size() {
    return this.items.length
  }

  push(e: BotEvent): { accepted: boolean; merged?: boolean; dropped?: string } {
    if (this.closed) return { accepted: false }
    const dup = this.items.find((x) => ayniOlay(x, e) && e.receivedAt - x.receivedAt < 5000)
    if (dup) {
      if (RANK[e.priority] < RANK[dup.priority]) dup.priority = e.priority
      return { accepted: true, merged: true }
    }
    let dropped: string | undefined
    if (e.priority === 'now' && this.items.filter((x) => x.priority === 'now').length >= this.maxNow) {
      // 'now' tavanı (A05-12): kapı uzun kapalıyken bayat sesli istekler sınırsız birikmesin.
      const victim = this.oldestOf('now')!
      this.items.splice(this.items.indexOf(victim), 1)
      dropped = victim.id
    } else if (this.items.length >= this.max) {
      const victim = this.oldestOf('later') ?? this.oldestOf('next')
      if (!victim) {
        if (e.priority !== 'now') return { accepted: false }
      } else {
        this.items.splice(this.items.indexOf(victim), 1)
        dropped = victim.id
      }
    }
    this.items.push(e)
    this.wake()
    return { accepted: true, dropped }
  }

  private oldestOf(p: Priority): BotEvent | undefined {
    return this.items.filter((x) => x.priority === p).sort((a, b) => a.receivedAt - b.receivedAt)[0]
  }

  /** Öncelik sırasıyla (eşitlikte eski önce) bir sonraki olayı çıkarır. filtre: yalnız uyan olaylar arasından (Ö2). */
  shift(filtre?: (e: BotEvent) => boolean): BotEvent | undefined {
    let best = -1
    for (let i = 0; i < this.items.length; i++) {
      const a = this.items[i]!
      if (filtre && !filtre(a)) continue
      const b = best >= 0 ? this.items[best]! : undefined
      if (!b || RANK[a.priority] < RANK[b.priority] || (RANK[a.priority] === RANK[b.priority] && a.receivedAt < b.receivedAt))
        best = i
    }
    return best >= 0 ? this.items.splice(best, 1)[0] : undefined
  }

  /** Filtreye uyan olay var mı. */
  has(filtre: (e: BotEvent) => boolean): boolean {
    return this.items.some(filtre)
  }

  /** Kuyruktaki olaylar (salt okunur kopya; ölçüm/test). */
  snapshot(): readonly BotEvent[] {
    return [...this.items]
  }

  close() {
    this.closed = true
    this.wake()
  }

  isClosed() {
    return this.closed
  }

  /**
   * Yeni olay gelince (kuyrukta olay olsa bile), kapanınca, iptalde ya da timeoutMs dolunca çözülür (Ö2 filtreli
   * bekleme). Görev 20 A25(1): zaman aşımında bekleyici diziden ve abort dinleyicisi sinyalden kaldırılır (eskiden
   * eventStream her 2 sn'de bir yeni bekleyici ekliyor, olay gelene kadar biriktiriyordu).
   */
  waitForPush(signal?: AbortSignal, timeoutMs?: number): Promise<void> {
    if (this.closed || signal?.aborted) return Promise.resolve()
    return new Promise((r) => {
      let t: NodeJS.Timeout | undefined
      const done = () => {
        if (t) clearTimeout(t)
        signal?.removeEventListener('abort', done)
        const i = this.waiters.indexOf(done)
        if (i >= 0) this.waiters.splice(i, 1)
        r()
      }
      this.waiters.push(done)
      signal?.addEventListener('abort', done, { once: true })
      if (timeoutMs !== undefined) {
        t = setTimeout(done, Math.max(0, timeoutMs))
        t.unref?.()
      }
    })
  }

  /** Olay gelince, kuyruk kapanınca ya da signal iptal edilince çözülür. */
  waitForItem(signal?: AbortSignal): Promise<void> {
    if (this.items.length || this.closed || signal?.aborted) return Promise.resolve()
    return new Promise((r) => {
      const done = () => {
        signal?.removeEventListener('abort', done)
        r()
      }
      this.waiters.push(done)
      signal?.addEventListener('abort', done, { once: true })
    })
  }

  private wake() {
    const w = this.waiters
    this.waiters = []
    for (const f of w) f()
  }
}

/**
 * SDK'ya verilen streaming input üreteci. gate(): olay çıkmadan önce beklenecek kapı
 * (kota/hata beklemesi). 'now' olaylar da kapıya takılır: kota bittiyse model zaten cevap veremez.
 * signal: bu üretecin ait olduğu query bittiğinde iptal edilir; iptal edilmiş üreteç kuyruktan
 * olay almaz (A05-8: SDK ölü query'nin girdi döngüsünde üreteci beklemeye devam ediyordu).
 */
export async function* eventStream(
  q: EventQueue,
  gate: () => Promise<void>,
  onYield?: (e: BotEvent) => void,
  initial?: SDKUserMessage[],
  signal?: AbortSignal,
  /**
   * Ö2: o an modele gidebilecek olay filtresi (ör. saatlik sınır dolunca yalnız insan isteği ve bağlam).
   * undefined: hepsi. Uyan olay yoksa yeni olay ya da 2 sn (filtre değişebilir, ör. saat başı) beklenir.
   */
  filtre?: () => ((e: BotEvent) => boolean) | undefined,
): AsyncGenerator<SDKUserMessage> {
  for (const m of initial ?? []) yield m
  while (!q.isClosed() && !signal?.aborted) {
    await q.waitForItem(signal)
    if (q.isClosed() || signal?.aborted) return
    await gate()
    if (signal?.aborted) return
    const f = filtre?.()
    if (f && !q.has(f)) {
      await q.waitForPush(signal, 2000)
      continue
    }
    const e = q.shift(f)
    if (!e) continue
    onYield?.(e)
    yield toUserMessage(e)
  }
}
