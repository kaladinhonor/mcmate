// Süpervizörün bota verdiği in-process MCP araçları: say + 4 not aracı.
import { createSdkMcpServer, tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import fs from 'node:fs'
import path from 'node:path'
import { INSTALL_ROOT } from './config.js'
import { BOT_SERVER } from './permissions.js'
import { notesContext, notesCreate, notesEdit, notesRead, type NotesOptions } from './notes.js'
import { bridgeUrlProblem } from './settings/schema.js'

export type Channel = 'voice' | 'text' | 'both'

export interface SayOptions {
  url: string
  timeoutMs: number
  fetchImpl?: typeof fetch
  /**
   * Task 26 (A14a): the bridge's /say key. Default: `bridgeSayKey()` (the same source the bridge checks against),
   * read on every call. `null` sends no header.
   */
  key?: string | null | (() => string | null)
  /** Where a refused key (HTTP 401) is reported; default: one console warning per process. */
  warn?: (message: string) => void
}

/** Header the voice bridge checks on POST /say (same header and key as the supervisor's /event). */
export const SAY_KEY_HEADER = 'x-mcmate-event-key'
/** Görev 31: the header's name before the rename. Sent too for one release, so a bridge one release older accepts /say. */
export const LEGACY_SAY_KEY_HEADER = 'x-mcai-olay'
const SAY_KEY_SHAPE = /^[A-Za-z0-9_-]{24,128}$/

/**
 * The key the voice bridge validates /say with (ses/src/event.js olayAnahtari): the NEWEST valid file of
 * `<root>/.runtime/olay-anahtari` and the older `<root>/packages/.runtime/olay-anahtari`, else MCMATE_EVENT_KEY
 * (older name MCAI_OLAY_ANAHTARI).
 * Returns null when there is none; the value is never logged.
 */
export function bridgeSayKey(root: string = INSTALL_ROOT, env: NodeJS.ProcessEnv = process.env): string | null {
  let best: { key: string; t: number } | null = null
  for (const f of [path.join(root, '.runtime', 'olay-anahtari'), path.join(root, 'packages', '.runtime', 'olay-anahtari')]) {
    try {
      const key = fs.readFileSync(f, 'utf8').trim()
      if (!SAY_KEY_SHAPE.test(key)) continue
      const t = fs.statSync(f).mtimeMs
      if (!best || t > best.t) best = { key, t }
    } catch {
      // missing file: next candidate
    }
  }
  if (best) return best.key
  const e = (env.MCMATE_EVENT_KEY ?? env.MCAI_OLAY_ANAHTARI)?.trim()
  return e && SAY_KEY_SHAPE.test(e) ? e : null
}

let sayKeyWarned = false
let sayUrlWarned = false
/** Test seam: forget that the 401 warning and the unsafe-address warning were already printed. */
export function resetSayKeyWarning(): void {
  sayKeyWarned = false
  sayUrlWarned = false
}

/** §10-5: köprünün /say?bekle=1 cevabı. durum: caliyor | yazildi | yaziya_dustu | kuyrukta | (eski köprü: undefined). */
export interface SaySonucu {
  durum?: string
  uyari?: string
  atilan?: number
  /** Görev 20 C14: the istekId the answer was sent for (onSay log). */
  istekId?: string
}

/** /say?bekle=1 en çok bekleme (ms): çalma başlayınca ya da başarısız olunca köprü cevap verir. */
export const SAY_BEKLE_MS = 1500

/**
 * Ses köprüsüne POST /say. Köprü kapalıysa hata fırlatır (oyun sohbetine düşmez).
 * §10-5: o.bekle ise köprü TTS/Discord sonucunu (en çok SAY_BEKLE_MS) bildirir; hiçbir kanala gidemediyse ya da
 * kuyruk taşıp atıldıysa hata fırlatır, ses olmayıp yazıya düştüyse uyarı döner. istekId (Ö11) köprü loguna geçer.
 */
export async function sayViaBridge(
  o: SayOptions,
  text: string,
  channel: Channel,
  ek: { bekle?: boolean; istekId?: string; replyTo?: string; dmUserId?: string } = {},
): Promise<SaySonucu> {
  const f = o.fetchImpl ?? fetch
  // replyTo (Task 14 item 2): opaque chat-channel target; the bridge sends the answer back there instead of Discord.
  const replyTo = typeof ek.replyTo === 'string' && ek.replyTo && Buffer.byteLength(ek.replyTo, 'utf8') <= 256 ? ek.replyTo : undefined
  // dmUserId (Task 26 Y10): Discord user id; the bridge sends the text ONLY to that user as a private message and
  // answers durum "ozel" / "ozel_basarisiz" (HTTP 200, no fallback to the channel: the caller decides).
  const dmUserId = typeof ek.dmUserId === 'string' && /^\d{15,22}$/.test(ek.dmUserId) ? ek.dmUserId : undefined
  if (ek.dmUserId !== undefined && !dmUserId) throw new Error('dmUserId must be a Discord user id (15-22 digits); nothing was sent')
  const body = JSON.stringify({ text: text.slice(0, 400), channel, ...(ek.istekId ? { istekId: ek.istekId } : {}), ...(replyTo ? { replyTo } : {}), ...(dmUserId ? { dmUserId } : {}) })
  const bekle = !!ek.bekle && process.env.MCMATE_SAY_WAIT !== '0'
  // Task 26 (A14a): the bridge requires the key header by default. No key available -> the request goes without the
  // header and a 401 is reported below (never swallowed).
  let key: string | null = null
  try {
    key = o.key === undefined ? bridgeSayKey() : typeof o.key === 'function' ? o.key() : o.key
  } catch {
    key = null
  }
  // Release fix 26: the key header goes only to an https or loopback bridge address (the voice.bridge.url rule,
  // settings/schema.ts bridgeUrlProblem). The settings refuse any other address; this covers a URL that reached this
  // function another way. The request is still sent, without the header, so the caller gets the bridge's own answer.
  // Old behaviour: MCMATE_BRIDGE_URL_ALLOW_HTTP=1.
  const unsafeUrl = key ? bridgeUrlProblem(o.url) : null
  if (unsafeUrl) {
    key = null
    const mesaj = `the /say key is not sent to this voice bridge address: ${unsafeUrl}`
    if (o.warn) o.warn(mesaj)
    else if (!sayUrlWarned) {
      sayUrlWarned = true
      console.warn(`[say] ${mesaj}`)
    }
  }
  let res: Response
  try {
    res = await f(new URL(bekle ? `/say?bekle=1&ms=${SAY_BEKLE_MS}` : '/say', o.url), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { [SAY_KEY_HEADER]: key, [LEGACY_SAY_KEY_HEADER]: key } : {}) },
      body,
      signal: AbortSignal.timeout(o.timeoutMs + (bekle ? SAY_BEKLE_MS : 0)),
    })
  } catch (e: any) {
    throw new Error(`ses köprüsüne ulaşılamadı (${e?.name === 'TimeoutError' ? 'zaman aşımı' : 'bağlantı yok'})`)
  }
  let veri: any = null
  try {
    veri = await res.json()
  } catch {}
  if (res.status === 401) {
    const mesaj = unsafeUrl
      ? `the voice bridge requires a /say key (HTTP 401) and the key was withheld: ${unsafeUrl}`
      : key
      ? 'the voice bridge refused the /say key (HTTP 401): bridge and supervisor read different keys; restart the bridge after the supervisor so both use <root>/.runtime/olay-anahtari'
      : 'the voice bridge requires a /say key (HTTP 401) and none was found (<root>/.runtime/olay-anahtari or MCMATE_EVENT_KEY); start the supervisor before the bridge'
    if (o.warn) o.warn(mesaj)
    else if (!sayKeyWarned) {
      sayKeyWarned = true
      console.warn(`[say] ${mesaj}`)
    }
    throw new Error(`ses köprüsü söyleyemedi: HTTP 401 (${mesaj})`)
  }
  if (!res.ok) {
    const neden = typeof veri?.hata === 'string' ? veri.hata : typeof veri?.error === 'string' ? veri.error : ''
    throw new Error(`ses köprüsü söyleyemedi: ${veri?.durum === 'atildi' ? 'kuyruk dolu, mesaj atıldı' : `HTTP ${res.status}`}${neden ? ` (${neden.slice(0, 120)})` : ''}`)
  }
  const out: SaySonucu = {}
  if (typeof veri?.durum === 'string') out.durum = veri.durum
  if (veri?.durum === 'ozel_basarisiz') out.uyari = `private message was not delivered (${String(veri.hata ?? '').slice(0, 120)}); nothing was sent to the channel`
  if (veri?.durum === 'yaziya_dustu') out.uyari = `sesli söylenemedi (${String(veri.hata ?? '').slice(0, 120)}); yazılı kanala yazıldı`
  if (typeof veri?.atilan === 'number' && veri.atilan > 0) {
    out.atilan = veri.atilan
    out.uyari = [out.uyari, 'köprü kuyruğu doluydu: bekleyen en eski mesaj atıldı; daha az ve kısa konuş'].filter(Boolean).join('; ')
  }
  return out
}

/** `say` description when Discord is on (the text before Görev 37, unchanged). */
export const SAY_DESCRIPTION_DISCORD =
  "Discord ses kanalında kısa konuş (TTS) ya da yazılı kanala yaz; sohbet kanalından (telegram/web) gelen isteğin cevabı o kanala gider. 1-2 kısa Türkçe cümle. Aynı turda birden çok kişi/kanal cevap bekliyorsa 'to' alanına kişinin adını yaz. Köprü kapalıysa hata döner; o zaman oyun sohbetine geçme."

type ChannelSettings = { channels?: { discord?: { enabled?: boolean }; web?: { enabled?: boolean }; telegram?: { enabled?: boolean } } }

/**
 * Görev 37 B2: which text channel a message with no request behind it reaches (the voice bridge's rule, ses/src/
 * http-api.js): Discord when it is on; with Discord off the local web panel when it is on; otherwise none.
 */
export function textChannelsOf(s: ChannelSettings | undefined): { discord: boolean; web: boolean; telegram: boolean } {
  const c = s?.channels
  return { discord: c?.discord?.enabled !== false, web: c?.web?.enabled === true, telegram: c?.telegram?.enabled === true }
}

/** Görev 37 B2: the `say` description for this install (G36: with Discord off the model kept writing about Discord). */
export function sayToolDescription(s: ChannelSettings | undefined): string {
  const k = textChannelsOf(s)
  if (k.discord) return SAY_DESCRIPTION_DISCORD
  const ortak = "1-2 kısa Türkçe cümle. Aynı turda birden çok kişi/kanal cevap bekliyorsa 'to' alanına kişinin adını yaz. Köprü kapalıysa hata döner; o zaman oyun sohbetine geçme."
  const sohbet = k.telegram ? 'Telegram ya da web panelinden gelen isteğin cevabı o kanala gider. ' : 'Sohbet kanalından gelen isteğin cevabı o kanala gider. '
  if (k.web) return `Sahibe yaz. Bu kurulumda Discord yok ve sesli konuşma kanalı yok: her mesaj (channel ne olursa olsun) yazı olarak sahibin yerel web paneline gider. ${sohbet}${ortak}`
  return `Bu kurulumda Discord yok ve web paneli kapalı: yalnız sohbet kanalından (${k.telegram ? 'Telegram' : 'telegram/web'}) gelen isteğin cevabı o kanala gider; istek dışı mesaj kimseye ulaşmaz. ${ortak}`
}

/** Görev 37 B2: system prompt note when Discord is off ('' when it is on: the prompt stays as before). */
export function textChannelPromptNote(s: ChannelSettings | undefined): string {
  const k = textChannelsOf(s)
  if (k.discord) return ''
  const hedef = k.web
    ? '`say` ile yazdığın her şey sahibin yerel web paneline yazı olarak gider (ses kanalı yok)'
    : 'yazı kanalı yok: `say` yalnız sohbet kanalından gelen isteğe cevap verir, istek dışı mesaj kimseye ulaşmaz'
  const yer = k.web ? 'sahibin web paneli' : 'gelen isteğin sohbet kanalı'
  return `## Kanallar (bu kurulum)\nBu kurulumda Discord yok; ${hedef}. Bu istemde ve araç cevaplarında Discord ya da ses kanalı diye geçen yer bu kurulumda ${yer} demektir: izin, eşya ya da istek için sahibe ${k.web ? '"panelden yaz"' : '"sohbetten yaz"'} de. Mesajlarında Discord'u hiç anma (köprüsü dahil).`
}

const ok = (data: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(data) }] })
const fail = (msg: string) => ({ content: [{ type: 'text' as const, text: `HATA: ${msg}` }], isError: true })

export function createBotServer(o: {
  say: SayOptions
  notes: NotesOptions
  onSay?: (t: string, c: Channel, r?: SaySonucu) => void
  /** Ö11: o anki turun ses/yazı istek kimliği (köprü uçtan uca zaman eşlemesi). */
  istekId?: () => string | undefined
  /** Task 14 item 2: reply target of the current turn's chat event (optional; the bridge also maps istekId). */
  replyTo?: () => string | undefined
  /**
   * Görev 20 C14: per-event reply target for `say` (supervisor reply-targets.ts). `to` is the model's optional
   * addressee; `{hata}` refuses the call (several people/channels wait and `to` is missing or unknown). When given,
   * it replaces istekId/replyTo.
   */
  hedef?: (to?: string) => { istekId?: string; replyTo?: string } | { hata: string }
  /** Görev 7 B': ek araçlar (ör. ask_advisor; yalnız danışman açıkken verilir, A kolunda araç yok). */
  ekAraclar?: SdkMcpToolDefinition<any>[]
  /** Görev 37 B2: `say` description for this install's channels (sayToolDescription); default: the Discord text. */
  sayDescription?: string
}) {
  const wrap =
    <A,>(fn: (a: A) => unknown | Promise<unknown>) =>
    async (a: A) => {
      try {
        return ok(await fn(a))
      } catch (e: any) {
        return fail(String(e?.message ?? e))
      }
    }

  return createSdkMcpServer({
    name: BOT_SERVER,
    version: '0.1.0',
    alwaysLoad: true,
    tools: [
      tool(
        'say',
        o.sayDescription ?? SAY_DESCRIPTION_DISCORD,
        { text: z.string().min(1).max(400), channel: z.enum(['voice', 'text', 'both']).default('voice'), to: z.string().min(1).max(80).optional() },
        wrap(async ({ text, channel, to }: { text: string; channel: Channel; to?: string }) => {
          const h = o.hedef ? o.hedef(to) : { istekId: o.istekId?.(), replyTo: o.replyTo?.() }
          if ('hata' in h) throw new Error(h.hata)
          const r = await sayViaBridge(o.say, text, channel, { bekle: true, istekId: h.istekId, replyTo: h.replyTo })
          o.onSay?.(text, channel, { ...r, ...(h.istekId ? { istekId: h.istekId } : {}) })
          return { ok: true, ...(r.durum ? { durum: r.durum } : {}), ...(r.uyari ? { uyari: r.uyari } : {}) }
        }),
      ),
      tool(
        'notes_context',
        'Botun notlarında (kisiler/yerler/olaylar/kararlar/istekler) kısa arama. Kısa parçalar döner.',
        { query: z.string().min(1).max(200) },
        wrap(({ query }: { query: string }) => notesContext(o.notes, query)),
      ),
      tool(
        'notes_read',
        "Bir notu oku. path göreli (örn. 'kisiler.md'). Dönen sha256 bilgi içindir.",
        { path: z.string().min(1).max(160) },
        wrap(({ path }: { path: string }) => notesRead(o.notes, path)),
      ),
      tool(
        'notes_edit',
        "Notta tam bir kez geçen 'old' metnini 'new' ile değiştir. Satır eklemek için son satırı old yap, new'de altına ekle.",
        { path: z.string().min(1).max(160), old: z.string().min(1).max(4000), new: z.string().max(4000) },
        wrap((a: { path: string; old: string; new: string }) => notesEdit(o.notes, a.path, a.old, a.new)),
      ),
      tool(
        'notes_create',
        'Yeni not oluştur (var olanın üzerine yazmaz). Yalnız .md, göreli yol.',
        { path: z.string().min(1).max(160), content: z.string().max(16000) },
        wrap((a: { path: string; content: string }) => notesCreate(o.notes, a.path, a.content)),
      ),
      ...(o.ekAraclar ?? []),
    ],
  })
}
