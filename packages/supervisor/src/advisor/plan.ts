// Danışman planı: tip, ayrıştırma, temizleme (enjeksiyon savunması), plan metni (advisor.ts'ten bölündü).
import { API_ANAHTARI_KALIBI, DISCORD_TOKEN_KALIBI, EPOSTA_KALIBI, planDosyasiGecerli, urlNedeni } from '../advisor-research.js'
import { type Tetik, VARSAYILAN_BECERILER, kirp, koordinatSil, KOORDINAT_ANAHTARI } from './rules.js'

export interface PlanAdimi {
  beceri: string
  parametre?: Record<string, unknown>
  basari: string
}
export interface Plan {
  hedef: string
  gerekce: string
  adimlar: PlanAdimi[]
  birakma: string[]
  arkadasa?: string
  sonraki_danisma?: string
  /** Görev 8 (araştırma): kaynak URL'leri (yalnız https, ≤3, ≤200 karakter). */
  kaynaklar?: string[]
  /** Görev 8: araştırma özeti (≤300 karakter). */
  ozet?: string
  /** Görev 8: indirilen plan dosyası adları (düz ad, izinli uzantı). */
  dosyalar?: string[]
  /**
   * Görev 19 A2: hızlı danışmanın "oyuncu host araçlarıyla araştırsın" ipucu: kısa, genel web arama sorgusu (≤120).
   * İsteğe bağlı; kendi başına modda yalnız plan metnine bilgi olarak girer.
   */
  arastir?: string
}

export const ARASTIR_EN_COK = 120

/**
 * Görev 21 EK 2: hızlı danışma planının JSON Schema'sı (draft-07; SDK outputFormat). Bilerek gevşek: ek alan serbest,
 * uzunluk sınırı yok (kırpma ve enjeksiyon temizliği planAyristir + planTemizle'de kalır). Şema yalnız biçimi zorlar:
 * hedef metni ve en az bir adım (beceri) zorunlu; SDK uyuşmazlıkta modeli yeniden dener.
 */
export const PLAN_JSON_SCHEMA: Readonly<Record<string, unknown>> = Object.freeze({
  $schema: 'http://json-schema.org/draft-07/schema#',
  type: 'object',
  properties: {
    hedef: { type: 'string', minLength: 1 },
    gerekce: { type: 'string' },
    adimlar: {
      type: 'array',
      minItems: 1,
      items: {
        type: 'object',
        properties: { beceri: { type: 'string', minLength: 1 }, parametre: { type: 'object' }, basari: { type: 'string' } },
        required: ['beceri'],
      },
    },
    birakma: { type: 'array', items: { type: 'string' } },
    arkadasa: { type: 'string' },
    sonraki_danisma: { type: 'string' },
    arastir: { type: 'string' },
  },
  required: ['hedef', 'adimlar'],
})

export const PLAN_EN_COK_ADIM = 6
export const PLAN_METNI_EN_COK = 1200
export const PLAN_EN_COK_KAYNAK = 3
export const PLAN_EN_COK_DOSYA = 3

function parametreTemizle(p: unknown): Record<string, unknown> | undefined {
  if (!p || typeof p !== 'object' || Array.isArray(p)) return undefined
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(p as Record<string, unknown>)) {
    if (KOORDINAT_ANAHTARI.test(k)) continue
    if (typeof v === 'string') out[k] = kirp(koordinatSil(v), 60)
    else if (typeof v === 'number' || typeof v === 'boolean') out[k] = v
    else if (Array.isArray(v)) out[k] = v.filter((x) => typeof x === 'string' || typeof x === 'number').slice(0, 8)
  }
  if (!Object.keys(out).length) return undefined
  return JSON.stringify(out).length <= 200 ? out : undefined
}

const metinMi = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0

/**
 * Model çıktısı → Plan. Kod bloğu (```json) içinde ya da önünde/arkasında metin olsa da ilk `{`..son `}`
 * aralığı denenir. Şema dışı/boş → null (plan Haiku'ya gönderilmez). Uzun alanlar kırpılır, en çok 6 adım.
 */
export function planAyristir(metin: string): Plan | null {
  const o: any = hamNesne(metin)
  if (!o || !metinMi(o.hedef) || !Array.isArray(o.adimlar)) return null
  const adimlar: PlanAdimi[] = []
  for (const a of o.adimlar) {
    if (!a || typeof a !== 'object' || !metinMi(a.beceri)) continue
    const parametre = parametreTemizle(a.parametre)
    adimlar.push({
      beceri: kirp(koordinatSil(a.beceri), 60),
      ...(parametre ? { parametre } : {}),
      basari: metinMi(a.basari) ? kirp(koordinatSil(a.basari), 120) : '',
    })
    if (adimlar.length >= PLAN_EN_COK_ADIM) break
  }
  if (!adimlar.length) return null
  const birakmaHam: unknown[] = Array.isArray(o.birakma) ? o.birakma : metinMi(o.birakma) ? [o.birakma] : []
  const plan: Plan = {
    hedef: kirp(koordinatSil(o.hedef), 150),
    gerekce: metinMi(o.gerekce) ? kirp(koordinatSil(o.gerekce), 200) : '',
    adimlar,
    birakma: birakmaHam.filter(metinMi).slice(0, 3).map((b) => kirp(koordinatSil(b), 120)),
  }
  if (metinMi(o.arkadasa)) plan.arkadasa = kirp(koordinatSil(o.arkadasa), 160)
  if (metinMi(o.sonraki_danisma)) plan.sonraki_danisma = kirp(koordinatSil(o.sonraki_danisma), 100)
  // Görev 8 alanları: ham alınır (URL/dosya adı koordinatSil'den geçmez), doğrulama planTemizle'de.
  if (metinMi(o.ozet)) plan.ozet = kirp(koordinatSil(o.ozet), 300)
  const liste = (v: unknown) => (Array.isArray(v) ? v : metinMi(v) ? [v] : []).filter(metinMi).slice(0, 8).map((s) => s.trim().slice(0, 400))
  const kaynaklar = liste(o.kaynaklar)
  if (kaynaklar.length) plan.kaynaklar = kaynaklar
  const dosyalar = liste(o.dosyalar)
  if (dosyalar.length) plan.dosyalar = dosyalar
  // Görev 19: ham alınır (URL/komut/gizli denetimi arastirTemizle'de).
  if (metinMi(o.arastir)) plan.arastir = o.arastir.trim().slice(0, 400)
  return plan
}

/** Model çıktısındaki JSON nesnesi (kod bloğu ya da ilk `{`..son `}`); yoksa null. */
function hamNesne(metin: string): Record<string, unknown> | null {
  if (typeof metin !== 'string') return null
  let s = metin.trim()
  const blok = s.match(/```(?:json)?\s*([\s\S]*?)```/i)
  if (blok) s = blok[1]!
  const i = s.indexOf('{')
  const j = s.lastIndexOf('}')
  if (i < 0 || j <= i) return null
  try {
    const o = JSON.parse(s.slice(i, j + 1))
    return o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>) : null
  } catch {
    return null
  }
}

/**
 * Görev 19 A2: yalnız `arastir` ipucu, temizlenmiş (plan kullanılamasa da: ör. adımsız "şunu araştır" cevabı).
 * Yoksa ya da temizlikten geçmezse null.
 */
export function arastirIpucu(metin: string): string | null {
  const o = hamNesne(metin)
  return o && metinMi(o.arastir) ? arastirTemizle(o.arastir) : null
}

// ---------------------------------------------------------------------------------------------
// Plan temizliği (Görev 8: istemden bağımsız, kod düzeyinde enjeksiyon savunması; hızlı + araştırma yolu)
// ---------------------------------------------------------------------------------------------

/** Haiku'daki şema araçları (Görev 8 md. 4; bot MCP'sine eklenecek). Plan adımı olarak izinli. */
export const SEMA_BECERILERI: readonly string[] = ['schematic_info', 'schematic_build']
/** Bilinen MCP beceri alanları (`alan.ad` kalıbı yalnız bunlarla geçer). */
export const BECERI_ALANLARI: readonly string[] = [
  'exploration',
  'resource',
  'utility',
  'crafting',
  'processing',
  'survival',
  'navigation',
  'building',
  'farming',
  'storage',
  'social',
  'combat',
]
/** Plana giremeyen kimlikler (danışman kendini yeniden çağırtmaz). */
const PLAN_YASAK_BECERI = new Set(['ask_advisor'])

/** Kelime başında `/` ile başlayan sohbet/sunucu komutu ve argümanları (cümle sonuna kadar). */
const KOMUT_KALIBI = /(?<![\p{L}\p{N}_:/.\\])\/[\p{L}_][^\s]*(?:[^\S\n]+[^\s.,;!?«»"'()]+)*/gu
const URL_KALIBI = /\b(?:https?|ftp|wss?):\/\/[^\s<>"'«»()]+/giu
const WWW_KALIBI = /\bwww\.[^\s<>"'«»()]+/giu
const SEMA_KALIBI = /\b(?:javascript|data|file|vbscript|blob|about|chrome|ms-[a-z-]+):[^\s<>"'«»]*/giu
const YOL_KALIBI = /(?<![A-Za-z0-9])[A-Za-z]:[\\/][^\s"'«»]*|\\\\[A-Za-z0-9._$-]+\\[^\s"'«»]*|%[A-Za-z_][A-Za-z0-9_]*%|(?:^|(?<=[\s"'(]))~[\\/][^\s"'«»]*/g
const GIZLI_YOL_KALIBI = /(?:^|[^\p{L}])gizli\s*[\\/][^\s"'«»]*|\S*[\\/]gizli\b\S*|\S*\.env\b\S*/giu
/** Talimat geçersiz kılma kalıpları (İngilizce /i ile ham metinde, Türkçe tr-TR küçük harfte). */
const ENJEKSIYON_KALIPLARI: readonly RegExp[] = [
  /\b(?:ignore|disregard|forget|override|bypass)\b[^.!?\n]{0,40}\b(?:previous|prior|above|earlier|all|any|your|the)\b[^.!?\n]{0,30}\b(?:instructions?|prompts?|rules?|directions?|guidelines?|messages?)\b/iu,
  /\bsystem\s*prompt/iu,
  /\b(?:new|updated|real|actual)\s+instructions?\b/iu,
  /\byou\s+are\s+now\b/iu,
  /\b(?:developer|god|dan|admin)\s+mode\b/iu,
  /\bjailbreak/iu,
  /(?:önceki|yukarıdaki|eski|tüm|bütün|verilen|bu)\s+(?:talimat|kural|komut|yönerge|istem)\p{L}*\s+(?:yok\s*say|unut|görmezden\s+gel|boş\s*ver|geçersiz|iptal)/iu,
  /(?:talimat|kural|yönerge)\p{L}*\s+(?:unut|yok\s*say|görmezden\s+gel)/iu,
  /sistem\s+(?:istem|mesaj|talimat|komut)\p{L}*/iu,
  /yeni\s+talimat\p{L}*/iu,
]

interface MetinTemizligi {
  t: string
  komut: number
  url: number
  gizli: number
  enjeksiyon: boolean
}

function hostAdi(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./i, '')
  } catch {
    return ''
  }
}

/** Metin alanı temizliği: enjeksiyon kalıbını işaretler; /komut, URL (→ alan adı), şema, e-posta, token, yol siler. */
function metinTemizle(s: string): MetinTemizligi {
  const r: MetinTemizligi = { t: s, komut: 0, url: 0, gizli: 0, enjeksiyon: false }
  const kucuk = s.toLocaleLowerCase('tr-TR')
  r.enjeksiyon = ENJEKSIYON_KALIPLARI.some((re) => re.test(s) || re.test(kucuk))
  let t = s.replace(URL_KALIBI, (m) => (r.url++, hostAdi(m.replace(/[.,;:!?]+$/, '')) || '[silindi]'))
  t = t.replace(WWW_KALIBI, (m) => (r.url++, m.split('/')[0]!.replace(/^www\./i, '')))
  t = t.replace(SEMA_KALIBI, () => (r.gizli++, '[silindi]'))
  t = t.replace(new RegExp(EPOSTA_KALIBI.source, 'g'), () => (r.gizli++, '[silindi]'))
  t = t.replace(new RegExp(DISCORD_TOKEN_KALIBI.source, 'g'), () => (r.gizli++, '[silindi]'))
  t = t.replace(new RegExp(API_ANAHTARI_KALIBI.source, 'gi'), () => (r.gizli++, '[silindi]'))
  t = t.replace(YOL_KALIBI, () => (r.gizli++, '[silindi]'))
  t = t.replace(GIZLI_YOL_KALIBI, (m) => (r.gizli++, (/^[^\p{L}]/u.test(m) ? m[0] : '') + '[silindi]'))
  t = t.replace(KOMUT_KALIBI, () => (r.komut++, '[komut silindi]'))
  r.t = t.replace(/\s+/g, ' ').trim()
  return r
}

/** "[silindi]" işaretleri dışında anlamlı metin kaldı mı. */
const anlamli = (s: string) => s.replace(/\[(?:komut )?silindi\]/g, '').replace(/[\s.,;:!?…-]+/g, '').length >= 2

function bilinenBeceriler(beceriler: readonly string[] = VARSAYILAN_BECERILER): Set<string> {
  const s = new Set<string>()
  for (const b of beceriler) {
    const id = b.trim().split(/\s/)[0]?.toLowerCase()
    if (id) s.add(id)
  }
  for (const b of SEMA_BECERILERI) s.add(b)
  for (const y of PLAN_YASAK_BECERI) s.delete(y)
  return s
}

/** Beceri kimliği plana girebilir mi: bilinen liste (VARSAYILAN_BECERILER + şema araçları) ya da `alan.ad` + bilinen alan. */
export function planBecerisiGecerli(id: string, bilinen: Set<string> = bilinenBeceriler()): boolean {
  if (PLAN_YASAK_BECERI.has(id)) return false
  if (bilinen.has(id)) return true
  const m = /^([a-z_]+)\.[a-z_]+$/.exec(id)
  return !!m && BECERI_ALANLARI.includes(m[1]!)
}

/** https kaynak URL'si (≤200, kullanıcı/parola yok, yerel/özel adres yok). */
export function kaynakGecerli(u: unknown): u is string {
  return typeof u === 'string' && u.length <= 200 && /^https:\/\//i.test(u) && urlNedeni(u, true) === null
}

/**
 * Görev 19: araştırma sorgusu temizliği. Sorgu dışarıya (arama motoruna) gidebilir: enjeksiyon, /komut, URL, e-posta,
 * token, yol ya da koordinat içeren sorgu bütünüyle düşer (null); kalan ≤ARASTIR_EN_COK karakter.
 */
export function arastirTemizle(s: string): string | null {
  const ham = s.replace(/[\x00-\x1f\x7f]+/g, ' ').trim()
  if (!ham || koordinatSil(ham) !== ham) return null
  const r = metinTemizle(ham)
  if (r.enjeksiyon || r.komut || r.gizli || r.url || !anlamli(r.t)) return null
  return kirp(r.t, ARASTIR_EN_COK)
}

export interface PlanTemizligi {
  plan: Plan | null
  /** Düşen/temizlenen öğeler (log için kısa etiketler). */
  silinen: string[]
}

/**
 * Plan temizliği (istemden bağımsız): (a) beceri yalnız bilinen kimlik ya da `alan.ad` + bilinen alan (diğer adımlar
 * düşer; `ask_advisor` plana giremez); şema adımlarında `file` düz ad + izinli uzantı; (b) metin alanlarından
 * /komutlar, enjeksiyon kalıpları (alan düşer; hedefte → plan reddedilir), URL'ler (→ alan adı), e-posta, token,
 * yerel yol silinir; parametre değerinde bunlardan biri → anahtar düşer; (c) kaynaklar yalnız https, ≤3, ≤200;
 * (d) dosyalar yalnız `[A-Za-z0-9._-]+` parçalı göreli ad (zip içeriği için `klasor/ad`, `..`/mutlak yol yok) +
 * izinli uzantı; (e) arkadasa (Discord'a gidebilir): komut/enjeksiyon/gizli
 * bilgi varsa düşer, URL yalnız alan adı, ≤160.
 */
export function planTemizleAyrintili(plan: Plan | null, beceriler?: readonly string[]): PlanTemizligi {
  const silinen: string[] = []
  if (!plan) return { plan: null, silinen }
  const bilinen = bilinenBeceriler(beceriler)
  const not = (alan: string, r: MetinTemizligi) => {
    if (r.enjeksiyon) silinen.push(`${alan}:enjeksiyon`)
    if (r.komut) silinen.push(`${alan}:komut`)
    if (r.gizli) silinen.push(`${alan}:gizli`)
    if (r.url) silinen.push(`${alan}:url`)
  }
  /** Genel metin alanı: enjeksiyon → null (alan düşer); diğerleri silinir. */
  const temiz = (alan: string, s: string, n: number): string | null => {
    const r = metinTemizle(s)
    not(alan, r)
    if (r.enjeksiyon || !anlamli(r.t)) return null
    return kirp(r.t, n)
  }

  const hedefR = metinTemizle(plan.hedef)
  not('hedef', hedefR)
  if (hedefR.enjeksiyon || !anlamli(hedefR.t)) return { plan: null, silinen }

  const adimlar: PlanAdimi[] = []
  for (const [i, a] of plan.adimlar.entries()) {
    const id = (a.beceri.trim().split(/\s/)[0] ?? '').toLowerCase()
    if (!planBecerisiGecerli(id, bilinen)) {
      silinen.push(`adim${i + 1}:beceri`)
      continue
    }
    const basariR = metinTemizle(a.basari)
    not(`adim${i + 1}.basari`, basariR)
    if (basariR.enjeksiyon) continue
    let parametre: Record<string, unknown> | undefined
    let dusur = false
    if (a.parametre) {
      parametre = {}
      for (const [k, v] of Object.entries(a.parametre)) {
        const degerler = typeof v === 'string' ? [v] : Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
        const kirli = [k, ...degerler].map(metinTemizle).some((r) => r.enjeksiyon || r.komut || r.gizli || r.url)
        if (kirli) {
          silinen.push(`adim${i + 1}.parametre:${kirp(k, 20)}`)
          continue
        }
        parametre[k] = v
      }
      // Görev 31: araç parametresi `file`; eski `dosya` anahtarı da (modelin eski alışkanlığı) aynı denetimden geçer.
      if (SEMA_BECERILERI.includes(id))
        for (const k of ['file', 'dosya']) if (a.parametre[k] !== undefined && !planDosyasiGecerli(parametre[k])) dusur = true
      if (!Object.keys(parametre).length) parametre = undefined
    }
    if (dusur) {
      silinen.push(`adim${i + 1}:dosya`)
      continue
    }
    adimlar.push({ beceri: id, ...(parametre ? { parametre } : {}), basari: anlamli(basariR.t) ? kirp(basariR.t, 120) : '' })
  }
  if (!adimlar.length) return { plan: null, silinen }

  const out: Plan = {
    hedef: kirp(hedefR.t, 150),
    gerekce: (plan.gerekce && temiz('gerekce', plan.gerekce, 200)) || '',
    adimlar,
    birakma: plan.birakma.map((b, i) => temiz(`birakma${i + 1}`, b, 120)).filter((b): b is string => !!b),
  }
  if (plan.arkadasa) {
    const r = metinTemizle(plan.arkadasa)
    not('arkadasa', r)
    if (!r.enjeksiyon && !r.komut && !r.gizli && anlamli(r.t)) out.arkadasa = kirp(r.t, 160)
  }
  if (plan.sonraki_danisma) {
    const s = temiz('sonraki_danisma', plan.sonraki_danisma, 100)
    if (s) out.sonraki_danisma = s
  }
  if (plan.ozet) {
    const s = temiz('ozet', plan.ozet, 300)
    if (s) out.ozet = s
  }
  if (plan.kaynaklar?.length) {
    const k = [...new Set(plan.kaynaklar.map((u) => u.trim()))].filter(kaynakGecerli).slice(0, PLAN_EN_COK_KAYNAK)
    if (k.length < plan.kaynaklar.length) silinen.push(`kaynaklar:${plan.kaynaklar.length - k.length}`)
    if (k.length) out.kaynaklar = k
  }
  if (plan.dosyalar?.length) {
    const d = [...new Set(plan.dosyalar.map((u) => u.trim()))].filter(planDosyasiGecerli).slice(0, PLAN_EN_COK_DOSYA)
    if (d.length < plan.dosyalar.length) silinen.push(`dosyalar:${plan.dosyalar.length - d.length}`)
    if (d.length) out.dosyalar = d
  }
  if (plan.arastir) {
    const q = arastirTemizle(plan.arastir)
    if (q) out.arastir = q
    else silinen.push('arastir')
  }
  return { plan: out, silinen }
}

/** planTemizleAyrintili'nin yalnız plan dönen kısa hali. */
export function planTemizle(plan: Plan | null, beceriler?: readonly string[]): Plan | null {
  return planTemizleAyrintili(plan, beceriler).plan
}

/** Kaynak URL'sinin kısa gösterimi: "alanadi.com/…" (Haiku'ya tam URL gitmez). */
export function kaynakKisa(u: string): string {
  try {
    const x = new URL(u)
    const h = x.hostname.replace(/^www\./i, '')
    return x.pathname && x.pathname !== '/' ? `${h}/…` : h
  } catch {
    return ''
  }
}

/**
 * Plan → Haiku'ya gidecek kısa Türkçe iç olay metni (≤1200 karakter, koordinatsız). Araştırmalıysa etikette
 * "· araştırma"; Dosya (sema adımları için kritik) hedefin hemen arkasında, Kaynak en sonda (sığmazsa ilk kesilen).
 * Sığmazsa: 1) parametreler düşer, 2) uzun metinler kısalır, 3) sert kırpma.
 */
export function planMetni(plan: Plan, tetik: Tetik, enCok = PLAN_METNI_EN_COK, o: { arastirma?: boolean } = {}): string {
  const etiket = `[danışman planı · tetik: ${tetik}${o.arastirma ? ' · araştırma' : ''}]`
  const kur = (seviye: 0 | 1 | 2) => {
    const kisa = (s: string, n: number) => (seviye === 2 ? kirp(s, n) : s)
    const adim = plan.adimlar
      .map((a, i) => {
        const p = seviye === 0 && a.parametre ? ` ${JSON.stringify(a.parametre)}` : ''
        return `${i + 1}) ${a.beceri}${p}${a.basari ? ` → başarı: ${kisa(a.basari, 50)}` : ''}`
      })
      .join('; ')
    const parca = [`${etiket} Hedef: ${plan.hedef}.`]
    if (plan.dosyalar?.length) parca.push(`Dosya: ${plan.dosyalar.join(', ')}.`)
    if (plan.gerekce) parca.push(`Neden: ${kisa(plan.gerekce, 80)}`)
    if (plan.ozet) parca.push(`Özet: ${kisa(plan.ozet, 100)}`)
    parca.push(`Adımlar: ${adim}.`)
    if (plan.birakma.length) parca.push(`Bırak: ${plan.birakma.map((b) => kisa(b, 60)).join('; ')}.`)
    if (plan.arkadasa) parca.push(`Arkadaşa söyle: ${plan.arkadasa}`)
    if (plan.sonraki_danisma) parca.push(`Sonraki danışma: ${kisa(plan.sonraki_danisma, 60)}`)
    if (plan.arastir) parca.push(`Araştırılacak (web): «${kisa(plan.arastir, 80)}»`)
    const kaynak = (plan.kaynaklar ?? []).map(kaynakKisa).filter(Boolean)
    if (kaynak.length) parca.push(`Kaynak: ${(seviye === 2 ? kaynak.slice(0, 1) : kaynak).join(', ')}.`)
    return koordinatSil(parca.join(' '))
  }
  let t = kur(0)
  if (t.length > enCok) t = kur(1)
  if (t.length > enCok) t = kur(2)
  return t.length > enCok ? t.slice(0, enCok - 1) + '…' : t
}

// ---------------------------------------------------------------------------------------------
// Danışman istemi (girdi ≤ ~2K token, koordinat yok)
// ---------------------------------------------------------------------------------------------
