// Görev 22 D: oyuncunun (Haiku) son turlarının kompakt özeti, danışman istemine "Son oyuncu turları" bölümü olarak gider.
// Halka tampon süpervizörde (base.ts) durur; turns.ts/jobs.ts tur başı, araç çağrısı, araç sonucu, `say` ve tur sonu
// olaylarıyla besler. Koordinat ve ham arkadaş metni tutulmaz: yalnız olay kaynağı/türü, araç/beceri adı + sonuç kodu,
// kısaltılmış ve koordinatı silinmiş `say` metni (oyuncunun kendi sözü) ve süre.
import { kirp, koordinatSil } from './rules.js'

export interface TurAraci {
  /** Kısa araç adı (mcp__x__ öneki yok); run_skill için beceri kimliği. */
  ad: string
  /** Sonuç: 'ok' | hata kodu | 'HATA' | 'iş başladı'; sonuç gelmediyse yok. */
  sonuc?: string
}

export interface TurOzeti {
  /** Turu açan olay: kaynak (discord_voice, game, system, durtu...) ve varsa tür (ör. game/job_failed). */
  tetik: string
  araclar: TurAraci[]
  /** Oyuncunun `say` metinleri (kısaltılmış, koordinatsız). */
  say: string[]
  sureSn?: number
  /** Tur hatayla / kesmeyle kapandıysa kısa neden. */
  hata?: string
}

/** Bir turda tutulan en çok araç ve `say` (özet kısa kalsın). */
const TUR_EN_COK_ARAC = 12
const TUR_EN_COK_SAY = 2

function kisaAd(ad: string): string {
  return ad.replace(/^mcp__.+?__/, '')
}

export class OyuncuTurlari {
  private halka: TurOzeti[] = []
  private acik: (TurOzeti & { basla: number; bekleyen: Map<string, TurAraci>; aracSayisi: number }) | undefined

  constructor(private readonly boyut = 20) {}

  /** Yeni tur (boştan meşgule geçiş). Açık tur kaldıysa (result gelmedi) önce kapatılır. */
  basla(tetik: string, now = Date.now()): void {
    if (this.acik) this.bitir(now, 'sonuçsuz')
    this.acik = { tetik: kirp(koordinatSil(tetik), 40), araclar: [], say: [], basla: now, bekleyen: new Map(), aracSayisi: 0 }
  }

  /** Asistan mesajındaki tool_use. `beceri`: run_skill'in skillId'si (varsa ad yerine o yazılır). */
  arac(id: string | undefined, ad: string, beceri?: string, now = Date.now()): void {
    // Tur içinde verilen mesajlar SDK'da sonraki turu kendisi açar (modeleVerildi o an meşgul görür, basla çağrılmaz):
    // açık tur yoksa 'devam' etiketiyle açılır.
    if (!this.acik) this.basla('devam', now)
    const t = this.acik!
    t.aracSayisi++
    if (t.araclar.length >= TUR_EN_COK_ARAC) return
    const k = kisaAd(ad)
    const a: TurAraci = { ad: kirp(koordinatSil(k === 'run_skill' && beceri ? beceri : k), 50) }
    t.araclar.push(a)
    if (id) t.bekleyen.set(id, a)
  }

  /** PostToolUse sonucu (tool_use_id ile eşlenir). */
  aracSonuc(id: string | undefined, r: { ok?: boolean; code?: string; jobId?: string }): void {
    const a = id ? this.acik?.bekleyen.get(id) : undefined
    if (!a) return
    this.acik!.bekleyen.delete(id!)
    a.sonuc = r.code ? kirp(r.code, 40) : r.ok === false ? 'HATA' : r.jobId ? 'iş başladı' : r.ok === true ? 'ok' : undefined
  }

  /** Oyuncunun `say` metni (kısaltılmış, koordinatsız). */
  say(metin: string): void {
    const t = this.acik
    if (!t || t.say.length >= TUR_EN_COK_SAY) return
    const m = kirp(koordinatSil(String(metin ?? '')), 80)
    if (m) t.say.push(m)
  }

  /** Tur sonu (`result` ya da turKapat). */
  bitir(now = Date.now(), hata?: string): void {
    const t = this.acik
    if (!t) return
    this.acik = undefined
    const fazla = t.aracSayisi - t.araclar.length
    const oz: TurOzeti = {
      tetik: t.tetik,
      araclar: fazla > 0 ? [...t.araclar, { ad: `+${fazla} araç` }] : t.araclar,
      say: t.say,
      sureSn: Math.max(0, Math.round((now - t.basla) / 1000)),
      ...(hata ? { hata: kirp(hata, 40) } : {}),
    }
    this.halka.push(oz)
    while (this.halka.length > this.boyut) this.halka.shift()
  }

  /** Son n kapanmış tur (eskiden yeniye). */
  son(n = this.boyut): TurOzeti[] {
    return n > 0 ? this.halka.slice(-n) : []
  }
}

/** Tur satırı en çok bu kadar karakter (kırpma yalnız araç listesine uygulanır; say/süre/hata kalır). */
export const TUR_SATIRI_EN_COK = 260

/**
 * Tek tur satırı: `tetik → araç ok, araç KOD ×3; say «…»; 12 sn`. Art arda aynı araç+sonuç `×n` ile birleşir; satır
 * uzunsa araç listesi kırpılır (sonek: say, süre, tur hatası korunur).
 */
export function turSatiri(t: TurOzeti): string {
  const gruplar: { m: string; n: number }[] = []
  // `say` metni ayrıca yazılıyorsa say aracı listede tekrar edilmez.
  for (const a of t.araclar.filter((x) => !(t.say.length && x.ad === 'say'))) {
    const m = `${a.ad}${a.sonuc ? ` ${a.sonuc}` : ''}`
    const son = gruplar[gruplar.length - 1]
    if (son && son.m === m) son.n++
    else gruplar.push({ m, n: 1 })
  }
  const ar = gruplar.length ? gruplar.map((g) => (g.n > 1 ? `${g.m} ×${g.n}` : g.m)).join(', ') : 'araç yok'
  const say = t.say.length ? `; say «${t.say.join(' / ')}»` : ''
  const sure = typeof t.sureSn === 'number' ? `; ${t.sureSn} sn` : ''
  const hata = t.hata ? `; tur ${t.hata}` : ''
  const on = `${koordinatSil(t.tetik)} → `
  const son = koordinatSil(`${say}${sure}${hata}`).replace(/\s+/g, ' ')
  const yer = Math.max(20, TUR_SATIRI_EN_COK - on.length - son.length)
  return `${on}${kirp(koordinatSil(ar), yer)}${son}`
}

/**
 * Turu açan olayın kısa etiketi (kişi adı ve metin yok): dürtü, game/<tür>, system/<danışman planı|danışman notu|iş
 * bitti|süpervizör>, insan kaynaklarında doğrulanmış arkadaş mı misafir mi.
 */
export function turTetigi(e: { source: string; kind?: string; text?: string; durtu?: boolean; dogrulandi?: boolean }): string {
  if (e.durtu) return 'dürtü'
  if (e.source === 'game') return e.kind ? `game/${e.kind}` : 'game'
  if (e.source === 'system') {
    const t = String(e.text ?? '')
    if (t.startsWith('[danışman planı')) return 'system/danışman planı'
    if (t.startsWith('[danışman]')) return 'system/danışman notu'
    if (t.startsWith('İş bitti')) return 'system/iş bitti'
    if (t.startsWith('[süpervizör]')) return 'system/süpervizör'
    return 'system'
  }
  return `${e.source} (${e.dogrulandi ? 'arkadaş' : 'doğrulanmamış'})`
}
