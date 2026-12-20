// MCP durum ucu (STATUS_PORT, /status) yardımcıları: dürtü kararı, iş takibi, ses durum özeti,
// modelsiz "dur" tanıma, araç sonucu ayrıştırma. Saf fonksiyonlar (birim testli).
import { installSettings } from './config.js'

/** /status gövdesi (minecraft-agent-mcp status-server.ts StatusBody). İsteğe bağlı alanlar MCP sürümüne göre gelir. */
export interface McpDurum {
  connected: boolean
  activity: string | null
  connectionState?: string
  /** Görev 43: proxy join queue (connectionState 'queued'). */
  queue?: { position: number; total?: number; etaSec?: number; text?: string; /** Görev 44: seconds since the last queue line (silence keeps `queued`). */ ageSec?: number } | null
  username?: string | null
  health?: number | null
  food?: number | null
  dimension?: string | null
  inventorySummary?: Array<{ name: string; count: number }>
  /** Görev 8: bot konumu (schematic_build kökeni). Danışman istemine KOYULMAZ (koordinatsız kural). */
  position?: { x: number; y: number; z: number } | null
  nearbyPlayers?: Array<{ name: string; distance: number }>
  time?: { epochMs?: number; timeOfDay?: number | null; dayPhase?: string | null }
  /** İleride (P2): gökyüzü ışığı (0 = kaya altında). */
  skyLight?: number | null
  /** İleride (P2): progressionAdvice çıktısı. */
  advice?: string[]
  /** İleride (P2): arka plan işi bilgisi ve son biten iş. */
  job?: { id?: string; skillId?: string; state?: string } | null
  lastJob?: { id?: string; skillId?: string; ok?: boolean; code?: string; endedAt?: number; state?: string } | null
}

/** Model/otonom açısından "boşta" sayılan etkinlikler; geri kalan her şey (beceri adı, job:*, reflex) iş sürüyor demek (A02-4). */
const BOS_ETKINLIK = new Set(['idle', 'login_quiet'])

export function isSuruyor(activity: string | null | undefined): boolean {
  return !!activity && !BOS_ETKINLIK.has(activity)
}

/** Dürtü engeli (A05-10, A05-1c, A02-5b, A02-4). null: dürtü serbest. */
export function durtuEngeli(d: McpDurum | null, mcpProfilli: boolean): string | null {
  if (d === null) return mcpProfilli ? 'mcp_yok' : null
  if (d.connectionState?.startsWith('stopped')) return 'baglanti_durduruldu'
  if (!d.connected) return 'bagli_degil'
  if (isSuruyor(d.activity)) return 'is_suruyor'
  return null
}

const KAZMA = /_pickaxe$/
const YIYECEK =
  /^(?:cooked_\w+|bread|apple|baked_potato|carrot|potato|beetroot|\w+_stew|beetroot_soup|cookie|melon_slice|pumpkin_pie|sweet_berries|glow_berries|dried_kelp|honey_bottle|golden_carrot|golden_apple)$/

function gece(d: McpDurum): boolean {
  const p = d.time?.dayPhase ?? ''
  if (/night|midnight|gece/i.test(p)) return true
  const t = d.time?.timeOfDay
  return typeof t === 'number' && t >= 13000 && t < 23000
}

/**
 * Durum temelli tek satırlık öncelik ipucu (A03-5, isteğe bağlı). Model yine karar verir; ipucu yalnız odak.
 * MCP önerisi (advice) varsa onu tercih eder (ikinci doğruluk kaynağı yaratmamak için, G1 notu).
 */
export function durtuIpucu(d: McpDurum | null, dil: 'tr' | 'en' = 'tr'): string {
  if (!d || !d.connected) return ''
  // Görev 18: plugin mode speaks English to the harness model (same rules, English text).
  const t = dil === 'en' ? IPUCU_EN : IPUCU_TR
  if (d.advice?.length) return `${t.mcp}${d.advice[0]}`
  const inv = d.inventorySummary ?? []
  const kazma = inv.some((i) => KAZMA.test(i.name))
  const yiyecek = inv.filter((i) => YIYECEK.test(i.name)).reduce((s, i) => s + i.count, 0)
  const odun = inv.some((i) => /_log$|_planks$/.test(i.name))
  if (typeof d.health === 'number' && d.health <= 6) return t.canDusuk
  if (typeof d.food === 'number' && d.food <= 6 && yiyecek === 0) return t.ac
  if (!kazma) return odun ? t.kazmaUret : t.odunTopla
  if (gece(d)) {
    if (d.skyLight === 0) return t.geceYeralti
    return t.gece
  }
  if (yiyecek < 5) return t.yiyecekAz
  return ''
}

const IPUCU_TR = {
  mcp: 'Öncelik ipucu (MCP): ',
  canDusuk: 'Öncelik ipucu: can düşük; önce güvenli yer ve yemek.',
  ac: 'Öncelik ipucu: aç ve yanında yiyecek yok; yiyecek bul (hayvan/balık/sandık).',
  kazmaUret: 'Öncelik ipucu: kazma yok; tahta/taş kazma üret.',
  odunTopla: 'Öncelik ipucu: kazma yok; önce odun topla.',
  geceYeralti: 'Öncelik ipucu: gece ve yeraltındasın; beklemek yerine maden kaz (branch_mine) ya da üretim yap.',
  gece: 'Öncelik ipucu: gece; yüzeyde gezme, yeraltında maden/üretim ya da yatakta uyu.',
  yiyecekAz: 'Öncelik ipucu: gündüz ve yiyecek stoğu az; yiyecek topla.',
}
const IPUCU_EN: typeof IPUCU_TR = {
  mcp: 'Priority hint (MCP): ',
  canDusuk: 'Priority hint: health is low; first a safe spot and food.',
  ac: 'Priority hint: hungry and no food carried; find food (animals, fishing, chests).',
  kazmaUret: 'Priority hint: no pickaxe; craft a wooden/stone pickaxe.',
  odunTopla: 'Priority hint: no pickaxe; gather wood first.',
  geceYeralti: 'Priority hint: night and underground; mine (branch_mine) or craft instead of waiting.',
  gece: 'Priority hint: night; do not roam the surface: mine/craft underground or sleep in a bed.',
  yiyecekAz: 'Priority hint: daytime and little food stocked; gather food.',
}

/** [ses] olayına eklenecek kısa, KOORDİNATSIZ canlı durum özeti (A02-8). yasMs: önbellek yaşı. */
export function sesDurumOzeti(d: McpDurum | null, yasMs: number): string {
  if (!d) return ''
  const sn = Math.max(0, Math.round(yasMs / 1000))
  if (!d.connected && d.queue) return `[durum ${sn} sn önce: oyunda değil, sunucu sırasında ${d.queue.total !== undefined ? `${d.queue.position}/${d.queue.total}` : d.queue.position}]`
  if (!d.connected) return `[durum ${sn} sn önce: oyunda değil${d.connectionState ? ` (${d.connectionState})` : ''}]`
  const parca: string[] = []
  if (typeof d.health === 'number') parca.push(`can ${d.health}/20`)
  if (typeof d.food === 'number') parca.push(`açlık ${d.food}/20`)
  parca.push(isSuruyor(d.activity) ? `iş: ${d.activity}` : 'boşta')
  if (d.time) parca.push(gece(d) ? 'gece' : 'gündüz')
  const inv = (d.inventorySummary ?? []).slice(0, 4).map((i) => `${i.name} x${i.count}`)
  if (inv.length) parca.push(`envanter: ${inv.join(', ')}`)
  return `[durum ${sn} sn önce: ${parca.join(', ')}]`.slice(0, 240)
}

// Modelsiz durdurma (A02-9, Görev 7 Ö3): yalnız AÇIK ve KISA durdurma sözü. Uyandırma kelimesi (botun adı ve
// ayarlardaki uyandırma kelimeleri, ekli biçimleriyle: <ad>ım, bota...) ve dolgu (tamam, lütfen, hemen...) önde ya da arkada olabilir; geri kalan her kelime bir
// durdurma sözü olmalı. "dur bakalım ne var", "durum ne", "orada dur" DUR DEĞİL.
// Görev 31 M7: ses köprüsünün kuralının ikizi (başvuru: ses/src/stop.js). Aynı kural MCP eklenti kipinde
// (minecraft-agent-mcp/src/plugin-mode-events.ts) ve waker'da (plugin/shared/waker-core.js) da var; dördü
// ses/test/stop-corpus.json ile sınanır ve sözcük listeleri aynı metin olmalı (tools/test/g31-dur-stop-rule.test.mjs).
// Eski kalıp bayrağı (MCMATE_STOP_LEGACY) kaldırıldı: tanımlı olsa da yok sayılır.

/** Türkçe harf katlama (ı→i, ş→s ...), küçük harf, noktalama → boşluk. */
function durKatla(metin: string): string[] {
  return metin
    .toLocaleLowerCase('tr-TR')
    .replace(/[ıİ]/g, 'i')
    .replace(/ş/g, 's')
    .replace(/ç/g, 'c')
    .replace(/ğ/g, 'g')
    .replace(/ö/g, 'o')
    .replace(/ü/g, 'u')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}
const DUR_BOT = /^bot(?:um|a|cum|cugum|cigim)?$/
/** Suffixes after a wake name: <name>im, <name>cim, <name>e ... */
const AD_EKI = /^(?:im|cim|cigim|e|a|i|in|um|ya|ye|yi)$/

/** Folded wake names (multi-word first). Same rule as ses/src/stop.js. */
export function durAdKaliplari(adlar: readonly string[]): string[][] {
  const out = adlar.map((a) => durKatla(a)).filter((p) => p.join('').length >= 3)
  return out.sort((x, y) => y.length - x.length)
}

/** Tokens consumed by a wake name at tok[i] (0 = none). */
export function adEslesir(tok: readonly string[], i: number, kaliplar: readonly string[][]): number {
  const t = tok[i]!
  for (const k of kaliplar) {
    if (k.length > 1) {
      if (k.every((p, j) => tok[i + j] === p)) return k.length
      continue
    }
    const a = k[0]!
    if (t === a || (t.startsWith(a) && AD_EKI.test(t.slice(a.length)))) return 1
  }
  return 0
}

/** Bot name + configured wake words (voice.wakeWords) from the install settings. */
export function durAdlari(): string[] {
  const s = installSettings().settings
  return [...(s.botName ? [s.botName] : []), ...s.voice.wakeWords]
}
const DUR_DOLGU = ['hey', 'ey', 'ya', 'yahu', 'abi', 'kanka', 'lan', 'be', 'tamam', 'lutfen', 'hemen', 'artik', 'simdi', 'hadi', 'oglum', 'dostum']
/** English filler skipped only next to a stop word ("please stop", "stop it", "stop playing"); never a stop alone. */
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
/** Filler for "leave the game" (cikisIstegiMi): the Turkish list only, as before. */
const CIKIS_DOLGU = new Set(DUR_DOLGU)

/**
 * adlar: wake names (bot name, wake words); default: from the install settings.
 * Görev 31: the third argument (environment) is ignored; MCMATE_STOP_LEGACY no longer selects the old pattern.
 */
export function durIstegiMi(metin: string, adlar: readonly string[] = durAdlari(), _env?: NodeJS.ProcessEnv): boolean {
  // A repeated stop word counts once ("STOP STOP STOP STOP", "dur dur dur dur"), before the length limit.
  const tok = durKatla(metin).filter((t, i, a) => !(i > 0 && t === a[i - 1] && DUR_SOZ.test(t)))
  if (!tok.length || tok.length > 7) return false
  const kaliplar = durAdKaliplari(adlar)
  const kalan: string[] = []
  for (let i = 0; i < tok.length; i++) {
    const t = tok[i]!
    const n = adEslesir(tok, i, kaliplar)
    if (n) {
      i += n - 1
      continue
    }
    if (DUR_BOT.test(t) || DOLGU.has(t)) continue
    // "iptal et": et yalnız iptal'in ardından
    if (t === 'et' && kalan[kalan.length - 1] === 'iptal') continue
    kalan.push(t)
  }
  return durKalaniMi(kalan)
}

/**
 * Görev 13: uzaktan acil çıkış ("oyundan çık", "acil çıkış", "quit"). Yalnız kısa, açık kalıplar: "çık" tek başına
 * ("sudan çık", "dışarı çık") oyun isteğidir, çıkış değildir. Ad/uyandırma sözcükleri ve dolgu (hemen, lütfen) atlanır.
 * Kapatma: MCMATE_EMERGENCY_QUIT=0 (süpervizör kalıbı hiç aramaz).
 */
const CIKIS_KALIP = /^(?:(?:acil (?:durum )?)?(?:oyundan|sunucudan) (?:cik|cikin|ciksana|cikis yap|cikiver)|cik oyundan|acil (?:durum )?cikis(?: yap)?|(?:quit|logout|log out|disconnect)(?: game| now| the game)?)$/
export function cikisIstegiMi(metin: string | undefined, adlar: readonly string[] = durAdlari()): boolean {
  const tok = durKatla(metin ?? '')
  if (!tok.length || tok.length > 8) return false
  const kaliplar = durAdKaliplari(adlar)
  const kalan: string[] = []
  for (let i = 0; i < tok.length; i++) {
    const n = adEslesir(tok, i, kaliplar)
    if (n) { i += n - 1; continue }
    if (DUR_BOT.test(tok[i]!) || CIKIS_DOLGU.has(tok[i]!)) continue
    kalan.push(tok[i]!)
  }
  return CIKIS_KALIP.test(kalan.join(' '))
}

/**
 * Görev 31: the model-free stop's short answer ("Durdum.") and the context note to the model, in the install
 * `language` (settings schema, default 'en'). 'tr*' → Turkish (the text before Görev 31), anything else → English,
 * the same split as the model-facing event labels (event-queue.ts setEventLabelLanguage).
 */
export function durCevabi(language: string | undefined, ok: boolean): { cevap: string; not: (kim: string) => string } {
  if (/^tr\b/i.test(language ?? '')) {
    return {
      cevap: ok ? 'Durdum.' : 'Durmaya çalıştım ama oyundaki işe ulaşamadım.',
      not: (kim) => `[süpervizör: ${kim} dur dedi; süren iş modelsiz iptal edildi ve "Durdum" denildi. Yeni eylem başlatma, buna cevap verme; sonraki isteği bekle]`,
    }
  }
  return {
    cevap: ok ? 'Stopped.' : 'I tried to stop but could not reach the task in the game.',
    not: (kim) => `[supervisor: ${kim} said stop; the running job was cancelled without the model and "Stopped." was said. Do not start a new action and do not answer this; wait for the next request]`,
  }
}

/** PostToolUse tool_response → ayrıştırılmış sonuç alanları (A08-2). */
export interface AracSonucAlanlari {
  ok?: boolean
  code?: string
  retryable?: boolean
  ms?: number
  jobId?: string
}

function metneCevir(resp: unknown): string | undefined {
  if (typeof resp === 'string') return resp
  const blocks = Array.isArray(resp) ? resp : Array.isArray((resp as any)?.content) ? (resp as any).content : undefined
  if (blocks) {
    const t = blocks.find((b: any) => b && b.type === 'text' && typeof b.text === 'string')
    return t?.text
  }
  return undefined
}

export function aracSonucAlanlari(resp: unknown): AracSonucAlanlari {
  let o: any = resp
  const metin = metneCevir(resp)
  if (metin !== undefined) {
    try {
      o = JSON.parse(metin)
    } catch {
      return /^HATA:/.test(metin) ? { ok: false } : {}
    }
  }
  if (!o || typeof o !== 'object') return {}
  const r = o.result && typeof o.result === 'object' ? o.result : o
  const out: AracSonucAlanlari = {}
  if (typeof r.ok === 'boolean') out.ok = r.ok
  else if (typeof o.ok === 'boolean') out.ok = o.ok
  const code = r.code ?? o.code
  if (typeof code === 'string') out.code = code.slice(0, 60)
  if (typeof r.retryable === 'boolean') out.retryable = r.retryable
  if (typeof r.startedAt === 'number' && typeof r.endedAt === 'number') out.ms = r.endedAt - r.startedAt
  const jobId = o.jobId ?? o.job?.id ?? r.jobId ?? r.job?.id
  if (typeof jobId === 'string' || typeof jobId === 'number') out.jobId = String(jobId).slice(0, 60)
  return out
}
