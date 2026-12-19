// Görev 8: Sonnet danışmanın ARAŞTIRMA modu — web arama/okuma + güvenli indirme/şema okuma araçları.
//
// Sahip kararı (15.12.2026, kesin): "Sonnet'e araştırma ve çok işli şeyler için izin ver. İndirme de yapabilsin,
// mesela bir ev (yapı planı); bir klasöre indirsin. Zarar vermesine engel olacak şekilde açık yetkileri olsun;
// aşırı korumacı olma." Bu, Görev 3-7'deki "izinler yalnız sıkılaştırılır" kuralının YALNIZ danışman için bilinçli
// istisnasıdır. Ana Haiku oturumunun izinleri (permissions.ts) DEĞİŞMEZ; bu modül yalnız ayrı, tek atışlık
// araştırma query()'sinin seçeneklerini kurar.
//
// Katmanlar (araştırma query'si):
//  1) tools: yalnız yerleşik WebSearch + WebFetch; MCP: yalnız in-process 'research' sunucusu (download, schematic_read,
//     downloads). settingSources [] + strictMcpConfig: kullanıcı/proje ayarı, MCP'si, skill'i yüklenmez.
//  2) disallowedTools: permissions.ts DISALLOWED_TOOLS − {WebSearch, WebFetch} + Agent/Task (kabuk/dosya yasak kalır).
//  3) allowedTools: BOŞ (otomatik onay yok); izin listesi (5 ad) canUseTool + PreToolUse kararında; permissionMode 'default'.
//  4) canUseTool + PreToolUse kancası aynı arastirmaKarari'ndan geçer: izin listesi, girdide gizli bilgi (gizli yol,
//     e-posta, Discord token, API anahtarı, yerel dosya yolu), WebFetch/indir URL'si (yalnız https + port 443 (Görev 20 A15b), localhost,
//     özel/loopback/link-local IP, *.local/*.internal, tek etiketli ad), WebSearch sorgusu ≤ 300 karakter. İzinli
//     karardan sonra WebFetch/indir alan adı DNS ile çözülür; özel ağa çözülen ad reddedilir (SSRF).
//  5) Plan çıkışı (istemden bağımsız): advisor.ts planTemizle — bilinmeyen beceri, /komut, enjeksiyon kalıbı,
//     URL, e-posta, token temizliği.
//
// Bu modül advisor.ts'ten DEĞER import etmez (yalnız tip): advisor.ts bunu import eder, döngü yoktur.
// download.ts / schematic.ts ile gevşek bağ: ArastirmaAraclari arayüzü süpervizörde bağlanır. Verilmezse araştırma
// yalnız web ile çalışır (MCP sunucusu yok, izin listesi WebSearch/WebFetch).
import { promises as dnsP } from 'node:dns'
import net from 'node:net'
import {
  createSdkMcpServer,
  tool,
  type CanUseTool,
  type HookCallback,
  type McpSdkServerConfigWithInstance,
  type Options,
  type PermissionResult,
  type SdkMcpToolDefinition,
} from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { BOT_DIR } from './config.js'
import type { DanismanAyar } from './advisor.js'
import { buildChildEnv, hasSecretValue } from './env.js'
import { DISCORD_TOKEN_PATTERN, EMAIL_PATTERN } from './secret-patterns.js'
import { gizliBilgiVar, ozelAdresMi } from './download/checks.js'
import { DISALLOWED_TOOLS, mentionsSecret } from './permissions.js'

// ---------------------------------------------------------------------------------------------
// Gevşek bağ arayüzü (download.ts / schematic.ts süpervizörde bağlanır)
// ---------------------------------------------------------------------------------------------

/**
 * Araştırma araçlarının uygulaması. indir: yalnız <kurulum kökü>/indirilenler altına, yalnız https, boyut/uzantı/saatlik
 * sınırlar download.ts'te; her indirme orada loglanır (url, boyut, sha256, isteyen). Dosya adları düz ad
 * (`[A-Za-z0-9._-]+`); `dosya` alanı tam yol olabilir, modele yalnız adı gösterilir.
 */
export interface ArastirmaAraclari {
  indir(g: { url: string; dosyaAdi?: string; isteyen: string }): Promise<{ ok: boolean; mesaj: string; dosya?: string }>
  semaOzet(dosya: string): Promise<string>
  dosyalar(): Promise<string[]>
}

export const ARASTIRMA_SUNUCU = 'research'
export const ARASTIRMA_MCP_ARACLARI = ['download', 'schematic_read', 'downloads'] as const
/** Araştırma oturumunda izinli araçların TAMAMI (allowedTools ve karar listesi). */
export const ARASTIRMA_ARACLARI: readonly string[] = Object.freeze([
  'WebSearch',
  'WebFetch',
  ...ARASTIRMA_MCP_ARACLARI.map((t) => `mcp__${ARASTIRMA_SUNUCU}__${t}`),
])
const YALNIZ_WEB: readonly string[] = Object.freeze(['WebSearch', 'WebFetch'])

/** Plan/sema dosyası için izinli uzantılar (download.ts listesinin plan tarafı; çalıştırılabilir/betik yok). */
export const IZINLI_DOSYA_UZANTILARI: readonly string[] = Object.freeze([
  '.schem',
  '.schematic',
  '.litematic',
  '.nbt',
  '.json',
  '.txt',
  '.md',
  '.png',
  '.jpg',
  '.jpeg',
  '.zip',
])

const AD_PARCASI = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}$/

/** Düz dosya adı: `[A-Za-z0-9._-]+`, nokta ile başlamaz, `..` yok, ≤100 (download `fileName`). */
export function duzAdGecerli(s: unknown): s is string {
  return typeof s === 'string' && AD_PARCASI.test(s) && !s.includes('..')
}

/**
 * İndirilenler köküne göre göreli dosya adı: her parça `[A-Za-z0-9._-]+`, ayraç yalnız `/`, en çok 4 düzey
 * (download.ts zip içeriğini `klasor/ad.ext` olarak açar), `..` yok, mutlak yol yok, ≤160. Asıl yol kaçışı
 * denetimi download.ts/schematic.ts'te (guvenliYol); bu ikinci kattır.
 */
export function dosyaAdiGecerli(s: unknown): s is string {
  if (typeof s !== 'string' || !s || s.length > 160 || s.includes('..')) return false
  const p = s.split('/')
  return p.length <= 4 && p.every((x) => AD_PARCASI.test(x))
}

/** Göreli ad + izinli uzantı (plan `dosyalar` alanı ve sema adımlarının `dosya` parametresi). */
export function planDosyasiGecerli(s: unknown): s is string {
  if (!dosyaAdiGecerli(s)) return false
  const k = s.toLowerCase()
  const ad = k.slice(k.lastIndexOf('/') + 1)
  return IZINLI_DOSYA_UZANTILARI.some((u) => ad.endsWith(u) && ad.length > u.length)
}

/** Yol → indirilenler köküne göre göreli ad ('/' ile). Kök dışı mutlak yolda yalnız son parça (yerel yol modele gitmez). */
export function goreliAd(p: string): string {
  let s = String(p).replace(/\\/g, '/')
  const i = s.toLowerCase().lastIndexOf('/indirilenler/')
  if (i >= 0) s = s.slice(i + '/indirilenler/'.length)
  else if (/^(?:[A-Za-z]:\/|\/)/.test(s)) s = s.split('/').pop() ?? ''
  return s.replace(/^\.\//, '')
}

// ---------------------------------------------------------------------------------------------
// Araştırma isteği tanıma
// ---------------------------------------------------------------------------------------------

const KB = String.raw`(?:^|[^\p{L}])` // kelime başı (Türkçe harfler dahil)
/** Tek başına yeten işaretler: araştır, internet(ten), web, google, schematic/litematic/şematik, nasıl yapılır, en iyi. */
const GUCLU = new RegExp(
  [
    KB +
      String.raw`(?:araştır\p{L}*|internet\p{L}*|web(?![\p{L}])|webde\p{L}*|google\p{L}*|youtube\p{L}*|schem(?:atic)?\p{L}*|şematik\p{L}*|litematic\p{L}*|blueprint\p{L}*|research\p{L}*|download\p{L}*)`,
    KB + String.raw`nasıl\s+(?:yapılır|yapılıyor|kurulur|inşa\s+edilir|çalışır|yapabiliriz|yapabilirim)(?![\p{L}])`,
    KB + String.raw`en\s+iyi(?![\p{L}])`,
  ].join('|'),
  'u',
)
/** Plan/tasarım nesnesi ("planla" fiili hariç). */
const NESNE = new RegExp(KB + String.raw`(?:plan(?!la)|şema|tasarım|çizim|proje|dosya|model)\p{L}*`, 'u')
/** Arama/indirme fiili: bul (bulut değil), indir, ara (arada/araba değil). */
const ARAMA_FIILI = new RegExp(
  KB + String.raw`(?:bul(?!ut)\p{L}*|indir\p{L}*|ara(?:r\p{L}*|sana|yın|yalım|yıp|yıver\p{L}*|t\p{L}*)?(?![\p{L}]))`,
  'u',
)

/**
 * Arkadaş metni web araştırması / plan dosyası gerektiriyor mu. "ev yap" tek başına HAYIR; "küçük bir ev planı bul
 * ve yap", "şunu araştır", "en iyi X nasıl yapılır", "internetten kale şeması indir" EVET. "beni aşağı indir",
 * "biraz ara ver", "elmas bul" HAYIR (plan/tasarım nesnesi yok).
 */
export function arastirmaGerekliMi(metin: string): boolean {
  if (typeof metin !== 'string' || !metin.trim()) return false
  for (const t of new Set([metin.toLocaleLowerCase('tr-TR'), metin.toLowerCase()])) {
    if (GUCLU.test(t)) return true
    if (NESNE.test(t) && ARAMA_FIILI.test(t)) return true
  }
  return false
}

// ---------------------------------------------------------------------------------------------
// Gizli bilgi ve adres kalıpları (advisor.ts planTemizle de kullanır)
// ---------------------------------------------------------------------------------------------

// E-posta ve Discord tokenı: tek kaynak secret-patterns.ts (eski adlar korunur).
export const EPOSTA_KALIBI = EMAIL_PATTERN
export const DISCORD_TOKEN_KALIBI = DISCORD_TOKEN_PATTERN
/** Sağlayıcı anahtarı (Anthropic, OpenRouter, OpenAI proje/genel, Google AIza). Görev 20 A15(e). */
export const API_ANAHTARI_KALIBI = /\b(?:sk-ant-[\w-]{8,}|sk-or-(?:v1-)?[\w-]{16,}|sk-proj-[\w-]{16,}|sk-[A-Za-z0-9]{20,}|AIza[\w-]{30,})/i
/** Yerel dosya yolu: `C:\` / `C:/`, UNC `\\sunucu\`, `%DEGISKEN%`, `~/`. */
export const YEREL_YOL_KALIBI = /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]|\\\\[A-Za-z0-9._$-]+\\|%[A-Za-z_][A-Za-z0-9_]*%|(?:^|[\s"'(])~[\\/]/

function dizeler(v: unknown, out: string[] = [], derinlik = 0): string[] {
  if (derinlik > 5 || out.length > 200) return out
  if (typeof v === 'string') out.push(v)
  else if (Array.isArray(v)) for (const x of v) dizeler(x, out, derinlik + 1)
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) (out.push(k), dizeler(x, out, derinlik + 1))
  return out
}

/** Girdide gizli/kişisel bilgi varsa ret nedeni; yoksa null. */
export function gizliBilgiNedeni(girdi: unknown): string | null {
  if (mentionsSecret(girdi)) return 'Gizli dosya/klasör yolu içeren girdi yasak.'
  for (const s0 of dizeler(girdi)) {
    // Görev 20 A15(e): URL kodlaması (%40, %2D, çift kodlama) çözülerek de bakılır; indirme denetimi (gizliBilgiVar)
    // ve günlük maskesinin anahtar listesi (env.ts) ortak kaynaktır.
    for (const s of new Set([s0, yuzdeCoz(s0)])) {
      if (EPOSTA_KALIBI.test(s)) return 'E-posta adresi içeren girdi yasak (kişisel bilgi).'
      if (DISCORD_TOKEN_KALIBI.test(s) || API_ANAHTARI_KALIBI.test(s) || hasSecretValue(s)) return 'Token/anahtar içeren girdi yasak.'
      if (YEREL_YOL_KALIBI.test(s)) return 'Yerel dosya yolu içeren girdi yasak.'
      if (gizliBilgiVar(s)) return 'Gizli/kişisel bilgi içeren girdi yasak.'
    }
  }
  return null
}

/** %XX dizilerini çözer (iki tur: çift kodlama). Bozuk dizide patlamaz. */
function yuzdeCoz(s: string): string {
  let r = s
  for (let i = 0; i < 2; i++) r = r.replace(/%([0-9a-f]{2})/gi, (_m, h: string) => String.fromCharCode(parseInt(h, 16)))
  return r
}

/**
 * IP sabiti özel/loopback/link-local/ayrılmış mı. Görev 20 A15(f): tek kaynak indirme denetimi
 * (download/checks.ts; 6to4, NAT64, belgeleme, Teredo dahil); araştırmadaki zayıf kopya kaldırıldı.
 */
export { ozelAdresMi }

const YEREL_AD = /^(?:localhost|localhost\.localdomain|ip6-localhost|ip6-loopback)$|\.(?:localhost|local|internal|intranet|lan|home|corp|home\.arpa)$/

/** URL ret nedeni (yoksa null). Görev 20: indir ve WebFetch ikisi de yalnız https + port 443 (`sadeceHttps` yalnız mesajı seçer). */
export function urlNedeni(u: unknown, sadeceHttps: boolean): string | null {
  if (typeof u !== 'string' || !u.trim()) return 'URL yok.'
  if (u.length > 2000) return 'URL çok uzun.'
  let url: URL
  try {
    url = new URL(u.trim())
  } catch {
    return 'Geçersiz URL.'
  }
  // Görev 20 A15(b): WebFetch de yalnız https ve varsayılan port (http + keyfi port yerel servis taraması olurdu).
  if (url.protocol !== 'https:') return sadeceHttps ? 'Yalnız https adresinden indirilebilir.' : 'Yalnız https adresi okunabilir.'
  if (url.port !== '' && url.port !== '443') return 'Yalnız varsayılan https portu (443) izinli.'
  if (url.username || url.password) return 'URL içinde kullanıcı adı/parola olamaz.'
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  const ip = host.replace(/^\[|\]$/g, '')
  if (net.isIP(ip)) return ozelAdresMi(ip) ? 'Özel/loopback/link-local IP adresine erişim yasak.' : null
  if (!host || YEREL_AD.test(host)) return 'Yerel ağ adına (localhost, *.local, *.internal …) erişim yasak.'
  if (!host.includes('.')) return 'Tek etiketli (yerel ağ) ada erişim yasak.'
  return null
}

// ---------------------------------------------------------------------------------------------
// İzin kararı (canUseTool + PreToolUse aynı fonksiyon)
// ---------------------------------------------------------------------------------------------

export const WEB_ARAMA_EN_COK = 300

const red = (message: string): PermissionResult => ({ behavior: 'deny', message })

/** Araştırma oturumu araç kararı (senkron). İzinli 5 araç dışı, gizli bilgi, yerel/özel adres, uzun sorgu → deny. */
export function arastirmaKarari(ad: string, girdi: unknown): PermissionResult {
  if (!ARASTIRMA_ARACLARI.includes(ad))
    return red(`Araştırma oturumunda izinli değil: ${String(ad).slice(0, 60)}. İzinli: WebSearch, WebFetch, download, schematic_read, downloads.`)
  const g = (girdi && typeof girdi === 'object' && !Array.isArray(girdi) ? girdi : {}) as Record<string, unknown>
  const gizli = gizliBilgiNedeni(girdi)
  if (gizli) return red(gizli)
  if (ad === 'WebSearch') {
    const q = g.query
    if (typeof q !== 'string' || !q.trim()) return red('Arama sorgusu yok.')
    if (q.length > WEB_ARAMA_EN_COK) return red(`Arama sorgusu en çok ${WEB_ARAMA_EN_COK} karakter.`)
  } else if (ad === 'WebFetch') {
    const n = urlNedeni(g.url, false)
    if (n) return red(n)
  } else if (ad === `mcp__${ARASTIRMA_SUNUCU}__download`) {
    const n = urlNedeni(g.url, true)
    if (n) return red(n)
    if (g.fileName !== undefined && !duzAdGecerli(g.fileName)) return red('fileName düz ad olmalı ([A-Za-z0-9._-], yol yok).')
  } else if (ad === `mcp__${ARASTIRMA_SUNUCU}__schematic_read`) {
    if (!dosyaAdiGecerli(g.file)) return red('file, indirilenler listesindeki göreli ad olmalı (ör. ev.schem ya da klasor/ev.schem; mutlak yol ve .. yok).')
  }
  return { behavior: 'allow', updatedInput: g }
}

export type AdresCozucu = (host: string) => Promise<string[]>

/** Gerçek DNS çözücü (tüm adresler). */
export const dnsCozucu: AdresCozucu = async (host) => (await dnsP.lookup(host, { all: true, verbatim: true })).map((a) => a.address)

/**
 * WebFetch/indir alan adını çözer; özel ağa çözülen ad reddedilir (ör. localtest.me → 127.0.0.1 ile süpervizör
 * olay API'si). Çözülemezse/zaman aşımında reddeder (Görev 20 A15(a)). null: karışma (genel adres).
 */
export async function adresKarari(ad: string, girdi: unknown, cozumle: AdresCozucu, zamanAsimiMs = 3000): Promise<PermissionResult | null> {
  if (ad !== 'WebFetch' && ad !== `mcp__${ARASTIRMA_SUNUCU}__download`) return null
  const u = (girdi as { url?: unknown } | null)?.url
  if (typeof u !== 'string') return null
  let host: string
  try {
    host = new URL(u.trim()).hostname.toLowerCase().replace(/\.$/, '')
  } catch {
    // Not a decision to allow: `null` hands the input to the next rule, and urlNedeni() rejects an unparsable URL.
    return null
  }
  if (!host || net.isIP(host.replace(/^\[|\]$/g, ''))) return null
  let zaman: NodeJS.Timeout | undefined
  // Görev 20 A15(a): çözülemeyen ad, boş yanıt ve zaman aşımı REDDEDİLİR (fail-closed); önceden "karışma" idi ve
  // geciken çözücü yarışı kaybedince yerel adrese çözülen ad geçebiliyordu.
  // Eski (yalnız tanı için): MCMATE_RESEARCH_DNS_FAIL_OPEN=1.
  const acik = process.env.MCMATE_RESEARCH_DNS_FAIL_OPEN === '1'
  try {
    const adresler = await Promise.race([
      cozumle(host),
      new Promise<null>((r) => {
        zaman = setTimeout(() => r(null), zamanAsimiMs)
      }),
    ])
    if (adresler === null) return acik ? null : red('Alan adı zamanında çözülemedi; erişim reddedildi.')
    if (!adresler.length) return acik ? null : red('Alan adı çözülemedi; erişim reddedildi.')
    if (adresler.some((a) => ozelAdresMi(a))) return red('Alan adı özel/yerel ağ adresine çözülüyor; erişim yasak.')
  } catch {
    return acik ? null : red('Alan adı çözülemedi; erişim reddedildi.')
  } finally {
    if (zaman) clearTimeout(zaman)
  }
  return null
}

// ---------------------------------------------------------------------------------------------
// Ölçüm (log sözleşmesi: araclar/webArama/turlar — ADLARI KORU)
// ---------------------------------------------------------------------------------------------

// Görev 31: araç adları download / schematic_read / downloads oldu; günlük anahtarları (indir, sema_oku, indirilenler)
// ölçüm araçları ayrıştırdığı için değişmez (ARAC_ANAHTARI yeni araç adını eski anahtara eşler).
export interface AracSayimi {
  WebSearch: number
  WebFetch: number
  indir: number
  sema_oku: number
  indirilenler: number
  red: number
}

export interface ArastirmaOlcumu {
  araclar: AracSayimi
  /** modelUsage.webSearchRequests toplamı ya da usage.server_tool_use.web_search_requests (büyük olan). */
  webArama: number
  /** result.num_turns */
  turlar: number
  /** Bu danışmada başarıyla indirilen dosya adları. */
  indirilen: string[]
  /** tool_use kimliği tekilleştirme (iç). */
  readonly gorulen: Set<string>
  readonly redler: Set<string>
}

export function yeniOlcum(): ArastirmaOlcumu {
  return {
    araclar: { WebSearch: 0, WebFetch: 0, indir: 0, sema_oku: 0, indirilenler: 0, red: 0 },
    webArama: 0,
    turlar: 0,
    indirilen: [],
    gorulen: new Set(),
    redler: new Set(),
  }
}

const ARAC_ANAHTARI: Readonly<Record<string, keyof AracSayimi>> = {
  WebSearch: 'WebSearch',
  web_search: 'WebSearch',
  WebFetch: 'WebFetch',
  web_fetch: 'WebFetch',
  [`mcp__${ARASTIRMA_SUNUCU}__download`]: 'indir',
  [`mcp__${ARASTIRMA_SUNUCU}__schematic_read`]: 'sema_oku',
  [`mcp__${ARASTIRMA_SUNUCU}__downloads`]: 'indirilenler',
}

/** assistant mesajındaki tool_use / server_tool_use bloklarını sayar (blok kimliğiyle tekil). */
export function aracKullaniminiSay(olcum: ArastirmaOlcumu, m: unknown): void {
  const msg = m as { type?: unknown; message?: { content?: unknown } } | null
  if (msg?.type !== 'assistant' || !Array.isArray(msg.message?.content)) return
  for (const b of msg.message!.content as Array<{ type?: unknown; id?: unknown; name?: unknown }>) {
    if (!b || (b.type !== 'tool_use' && b.type !== 'server_tool_use') || typeof b.name !== 'string') continue
    if (typeof b.id === 'string') {
      if (olcum.gorulen.has(b.id)) continue
      olcum.gorulen.add(b.id)
    }
    const k = ARAC_ANAHTARI[b.name]
    if (k) olcum.araclar[k]++
  }
}

/** Ret sayacı (kanca + canUseTool aynı çağrıyı iki kez saymasın: tool_use kimliğiyle tekil). */
export function redSay(olcum: ArastirmaOlcumu, kimlik?: string): void {
  if (kimlik) {
    if (olcum.redler.has(kimlik)) return
    olcum.redler.add(kimlik)
  }
  olcum.araclar.red++
}

const sayiMi = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** result mesajından web arama sayısı: modelUsage[*].webSearchRequests toplamı ile server_tool_use'un büyüğü. */
export function webAramaSayisi(sonuc: unknown): number {
  const s = sonuc as { modelUsage?: Record<string, { webSearchRequests?: unknown }>; usage?: { server_tool_use?: { web_search_requests?: unknown } | null } } | null
  let mu = 0
  if (s?.modelUsage && typeof s.modelUsage === 'object') for (const u of Object.values(s.modelUsage)) if (sayiMi(u?.webSearchRequests)) mu += u.webSearchRequests
  const st = s?.usage?.server_tool_use?.web_search_requests
  return Math.max(mu, sayiMi(st) ? st : 0)
}

/** Log için düz kopya (Set'ler hariç). */
export function olcumOzeti(o: ArastirmaOlcumu): { araclar: AracSayimi; webArama: number; turlar: number } {
  return { araclar: { ...o.araclar }, webArama: o.webArama, turlar: o.turlar }
}

// ---------------------------------------------------------------------------------------------
// In-process MCP sunucusu: download, schematic_read, downloads
// ---------------------------------------------------------------------------------------------

/** Çağrı başına araştırma bağlamı (Danisman → Cagirici). */
export interface ArastirmaCagrisi {
  enCokTur: number
  /** Yoksa yalnız web (MCP sunucusu yok). */
  araclar?: ArastirmaAraclari
  /** download.ts loguna "kim istedi" (ör. danisman:karmasik_istek:Alice). */
  isteyen: string
  /** Canlı sayaç: çağrı sürerken güncellenir (zaman aşımında da kısmi değerler loglanır). */
  olcum?: ArastirmaOlcumu
}

/** Araç çıktısında yerel tam yol görünmesin (indirilenler köküne göre göreli ad). */
const yolGizle = (s: string) => s.replace(/[A-Za-z]:[\\/][^\s"'<>|]*/g, (m) => goreliAd(m)).replace(/\\\\[^\s"'<>|]+/g, (m) => goreliAd(m))
const kisalt = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s)
const hataMetni = (e: unknown) => kisalt(yolGizle(String((e as Error)?.message ?? e)), 200)

/** In-process 'research' sunucusunun araç tanımları (download, schematic_read, downloads). */
export function arastirmaAracTanimlari(araclar: ArastirmaAraclari, o: { isteyen: string; olcum?: ArastirmaOlcumu }): SdkMcpToolDefinition<any>[] {
  const sonuc = (text: string, isError = false) => ({ content: [{ type: 'text' as const, text }], ...(isError ? { isError: true } : {}) })
  return [
      tool(
        'download',
        'Download a build plan or data file into the downloads folder. https only; allowed extensions .schem .schematic .litematic .nbt .json .txt .md .png .jpg (.zip if needed). Size and hourly count limits apply. A downloaded file is NEVER executed. Download only the plan file you need.',
        { url: z.string().min(8).max(2000), fileName: z.string().min(1).max(100).optional() },
        async ({ url, fileName }) => {
          try {
            const r = await araclar.indir({ url, ...(fileName ? { dosyaAdi: fileName } : {}), isteyen: o.isteyen })
            const ad = r.dosya ? goreliAd(r.dosya) : ''
            if (r.ok && ad && o.olcum && !o.olcum.indirilen.includes(ad)) o.olcum.indirilen.push(ad)
            return sonuc(kisalt(yolGizle(`${r.mesaj}${ad ? ` (dosya: ${ad})` : ''}`), 600), !r.ok)
          } catch (e) {
            return sonuc(`İndirme hatası: ${hataMetni(e)}`, true)
          }
        },
        { annotations: { openWorldHint: true } },
      ),
      tool(
        'schematic_read',
        'Summary of a downloaded build plan file (size, block count, material list). file: plain name from the downloads list.',
        { file: z.string().min(1).max(100) },
        async ({ file }) => {
          try {
            return sonuc(kisalt(yolGizle(String(await araclar.semaOzet(file))), 3000))
          } catch (e) {
            return sonuc(`Şema okunamadı: ${hataMetni(e)}`, true)
          }
        },
        { annotations: { readOnlyHint: true } },
      ),
      tool(
        'downloads',
        'Names of the files in the downloads folder.',
        {},
        async () => {
          try {
            const l = (await araclar.dosyalar()).map(goreliAd).filter(Boolean)
            return sonuc(l.length ? kisalt(l.join(', '), 1500) : 'Klasör boş.')
          } catch (e) {
            return sonuc(`Liste alınamadı: ${hataMetni(e)}`, true)
          }
        },
        { annotations: { readOnlyHint: true } },
      ),
  ]
}

export function arastirmaMcpSunucusu(araclar: ArastirmaAraclari, o: { isteyen: string; olcum?: ArastirmaOlcumu }): McpSdkServerConfigWithInstance {
  return createSdkMcpServer({ name: ARASTIRMA_SUNUCU, version: '1.0.0', alwaysLoad: true, tools: arastirmaAracTanimlari(araclar, o) })
}

// ---------------------------------------------------------------------------------------------
// Araştırma query() seçenekleri
// ---------------------------------------------------------------------------------------------

/** permissions.ts DISALLOWED_TOOLS − {WebSearch, WebFetch} + Agent/Task (+ kullanıcıya soru/plan modu). */
export function arastirmaYasakliAraclar(): string[] {
  const cik = new Set(['WebSearch', 'WebFetch', 'Agent', 'Task'])
  return [...DISALLOWED_TOOLS.filter((t) => !cik.has(t)), 'Agent', 'Task', 'AskUserQuestion', 'EnterPlanMode', 'ExitPlanMode']
}

export function arastirmaSecenekleri(o: {
  model: string
  effort: DanismanAyar['effort']
  sistem: string
  abortController: AbortController
  enCokTur: number
  araclar?: ArastirmaAraclari
  isteyen?: string
  olcum?: ArastirmaOlcumu
  cwd?: string
  env?: NodeJS.ProcessEnv
  extraEnv?: Record<string, string>
  /** DNS kontrolü; null: kapalı (test). Varsayılan gerçek çözücü. */
  cozumle?: AdresCozucu | null
  /** Görev 21 EK 3: bu araştırmanın USD tavanı (SDK maxBudgetUsd → error_max_budget_usd). */
  maxBudgetUsd?: number
}): Options {
  const izinli = o.araclar ? ARASTIRMA_ARACLARI : YALNIZ_WEB
  const cozumle = o.cozumle === undefined ? dnsCozucu : o.cozumle
  const karar = async (ad: string, girdi: unknown, kimlik?: string): Promise<PermissionResult> => {
    let r = arastirmaKarari(ad, girdi)
    if (r.behavior === 'allow' && !izinli.includes(ad)) r = red(`Bu araştırmada indirme araçları yok: ${ad}`)
    if (r.behavior === 'allow' && cozumle) r = (await adresKarari(ad, girdi, cozumle)) ?? r
    if (r.behavior === 'deny' && o.olcum) redSay(o.olcum, kimlik)
    return r
  }
  const canUseTool: CanUseTool = async (ad, girdi, s) => {
    try {
      // MCP aracı yalnız bu sürecin kaydettiği in-process sunucudan olabilir (yapılandırma kaynaklı ad güvenilmez).
      if (s?.mcpServer && s.mcpServer.source !== 'sdk') {
        if (o.olcum) redSay(o.olcum, s.toolUseID)
        return red('Yalnız in-process araştırma sunucusu araçları izinli.')
      }
      return await karar(ad, girdi, s?.toolUseID)
    } catch {
      return red('İzin kararı verilemedi.')
    }
  }
  const kanca: HookCallback = async (input, toolUseID) => {
    if (input.hook_event_name !== 'PreToolUse') return {}
    const kimlik = input.tool_use_id ?? toolUseID
    let r: PermissionResult
    try {
      if (input.mcp_server && input.mcp_server.source !== 'sdk') {
        if (o.olcum) redSay(o.olcum, kimlik)
        r = red('Yalnız in-process araştırma sunucusu araçları izinli.')
      } else r = await karar(input.tool_name, input.tool_input, kimlik) // karar reddi kendisi sayar
    } catch {
      r = red('İzin kararı verilemedi.')
    }
    if (r.behavior === 'allow') return {}
    return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: r.message } }
  }
  return {
    model: o.model,
    effort: o.effort,
    cwd: o.cwd ?? BOT_DIR,
    settingSources: [],
    systemPrompt: o.sistem,
    tools: [...YALNIZ_WEB],
    // Otomatik onay listesi BOŞ: her çağrı hem canUseTool'dan hem PreToolUse kancasından geçer (dolu liste
    // canUseTool'u gölgeliyordu — SDK uyarısı CLAUDE_SDK_CAN_USE_TOOL_SHADOWED, Görev 8 duman testi).
    allowedTools: [],
    disallowedTools: arastirmaYasakliAraclar(),
    mcpServers: o.araclar
      ? { [ARASTIRMA_SUNUCU]: arastirmaMcpSunucusu(o.araclar, { isteyen: o.isteyen ?? 'danisman', olcum: o.olcum }) }
      : {},
    strictMcpConfig: true,
    permissionMode: 'default',
    canUseTool,
    hooks: { PreToolUse: [{ hooks: [kanca] }] },
    maxTurns: o.enCokTur,
    ...(typeof o.maxBudgetUsd === 'number' && o.maxBudgetUsd > 0 ? { maxBudgetUsd: o.maxBudgetUsd } : {}),
    persistSession: false,
    env: buildChildEnv(o.env ?? process.env, o.extraEnv ?? {}),
    verbatimPrompts: true,
    settingsDelivery: 'initialize',
    abortController: o.abortController,
    title: 'mcmate advisor research',
  }
}
