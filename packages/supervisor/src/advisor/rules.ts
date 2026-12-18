// Danışman ayarları, tetikler, beceri sabitleri; arkadaş metninden karmaşık istek / onay tespiti (advisor.ts'ten bölündü).
import { type Ayarlar } from '../config.js'
import { arastirmaGerekliMi } from '../advisor-research.js'

// ---------------------------------------------------------------------------------------------
// Tetikler ve ayarlar
// ---------------------------------------------------------------------------------------------

/** Tetik adları log `tetik` alanında kullanılır; ölçüm araçları bunları sayar, DEĞİŞTİRME. */
export const TETIKLER = ['ayni_hata', 'sikisma', 'olum', 'karmasik_istek', 'hedef_bitti', 'periyodik', 'haiku_istegi'] as const
export type Tetik = (typeof TETIKLER)[number]

/** Ardışık danışma aralığını atlayabilen tetikler. Saatlik sınırı HİÇBİR tetik atlayamaz. */
export const ARALIK_ISTISNASI: ReadonlySet<Tetik> = new Set<Tetik>(['olum', 'karmasik_istek'])

export type AtlaNedeni = 'butce' | 'aralik' | 'kapali' | 'mesgul'

export interface DanismanAyar {
  acik: boolean
  model: string
  effort: 'low' | 'medium' | 'high'
  saatlikEnCok: number
  aralikSn: number
  zamanAsimiSn: number
  periyodikDk: number
  planOmruDk: number
  sikismaDk: number
  /** Görev 8: araştırmalı danışma (web + indirme) açık mı. MCMATE_ADVISOR_RESEARCH=0 kapatır (hızlı yola düşer). */
  arastirmaAcik: boolean
  /** Araştırmalı danışmanın zaman aşımı (sn; 30-300). Diğer danışmalar zamanAsimiSn kullanır. */
  arastirmaZamanAsimiSn: number
  /** Araştırma query() maxTurns (2-40). */
  arastirmaEnCokTur: number
  /**
   * Görev 11: arkadaşın onay/takip mesajı ("onay veriyorum", "danışmanın planıyla yap") geçerli plana bağlanır,
   * yeni danışma açmaz. MCMATE_APPROVAL_PLAN_BIND=0 eski davranış (her karmaşık metin yeni danışma).
   */
  onayPlanaBagla: boolean
  /**
   * Görev 21 EK 2: hızlı danışma planı SDK `outputFormat` (json_schema, StructuredOutput aracı) ile istenir; planAyristir
   * + planTemizle yine uygulanır. Varsayılan KAPALI (gerçek günlüklerde 57 danışmada gecersiz_plan 0; gerçek ölçüm
   * yapılmadan istem/araç düzeni değiştirilmez). advisor.structuredOutput; MCMATE_ADVISOR_STRUCTURED=1|0 ortamı önceliklidir.
   */
  yapilandirilmisCikti: boolean
  /** Görev 21 EK 3: hızlı danışma query() maxBudgetUsd tavanı (USD; advisor.maxUsdPerCall). 0: tavan yok. */
  cagriUsdTavani: number
  /** Görev 21 EK 3: araştırmalı danışma query() maxBudgetUsd tavanı (USD; advisor.research.maxUsdPerCall). 0: tavan yok. */
  arastirmaUsdTavani: number
  /**
   * Görev 22 D: danışmana giden oyuncu turu özeti sayısı (0-20; vars. 6; 0 = kapalı). Ayar alanı advisor.recentTurns
   * (şemaya ana oturum ekler; config.ts eşlemesi `sonTurSayisi`). MCMATE_ADVISOR_RECENT_TURNS ortamı önceliklidir.
   */
  sonTurSayisi: number
}

export const DANISMAN_VARSAYILAN: Readonly<DanismanAyar> = Object.freeze({
  acik: true,
  model: 'claude-sonnet-5-5',
  effort: 'medium',
  saatlikEnCok: 6,
  aralikSn: 120,
  zamanAsimiSn: 45,
  periyodikDk: 30,
  planOmruDk: 20,
  sikismaDk: 10,
  arastirmaAcik: true,
  arastirmaZamanAsimiSn: 180,
  arastirmaEnCokTur: 16,
  onayPlanaBagla: true,
  yapilandirilmisCikti: false,
  // Gerçek günlükler (Görev 20-21): hızlı danışma p50 $0,019 / en çok $0,024; araştırmalı p50 $0,047 / en çok $0,067.
  // Tavan ~4x ve ~7x pay bırakır (SDK tahmini tavanı biraz aşabilir); yalnız kaçak döngü / dev isteme karşı fren.
  cagriUsdTavani: 0.1,
  arastirmaUsdTavani: 0.5,
  sonTurSayisi: 6,
})

function sinirla(v: unknown, varsayilan: number, enAz: number, enCok: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? Math.min(enCok, Math.max(enAz, v)) : varsayilan
}

/** ayarlar.danisman → tam ayar. MCMATE_ADVISOR=0 her şeyi kapatır (A kolu: yalnız Haiku). */
export function danismanAyari(a: Ayarlar['danisman'] | undefined, env: NodeJS.ProcessEnv = process.env): DanismanAyar {
  const d = DANISMAN_VARSAYILAN
  return {
    acik: (a?.acik ?? d.acik) !== false && env.MCMATE_ADVISOR !== '0',
    model: typeof a?.model === 'string' && a.model.trim() ? a.model.trim() : d.model,
    effort: a?.effort === 'low' || a?.effort === 'medium' || a?.effort === 'high' ? a.effort : d.effort,
    saatlikEnCok: Math.round(sinirla(a?.saatlikEnCok, d.saatlikEnCok, 0, 30)),
    aralikSn: sinirla(a?.aralikSn, d.aralikSn, 0, 3600),
    zamanAsimiSn: sinirla(a?.zamanAsimiSn, d.zamanAsimiSn, 5, 180),
    periyodikDk: sinirla(a?.periyodikDk, d.periyodikDk, 5, 240),
    planOmruDk: sinirla(a?.planOmruDk, d.planOmruDk, 1, 120),
    sikismaDk: sinirla(a?.sikismaDk, d.sikismaDk, 2, 120),
    arastirmaAcik: (a?.arastirmaAcik ?? d.arastirmaAcik) !== false && env.MCMATE_ADVISOR_RESEARCH !== '0',
    arastirmaZamanAsimiSn: sinirla(a?.arastirmaZamanAsimiSn, d.arastirmaZamanAsimiSn, 30, 300),
    arastirmaEnCokTur: Math.round(sinirla(a?.arastirmaEnCokTur, d.arastirmaEnCokTur, 2, 40)),
    onayPlanaBagla: env.MCMATE_APPROVAL_PLAN_BIND !== '0',
    yapilandirilmisCikti:
      env.MCMATE_ADVISOR_STRUCTURED === '1' ? true : env.MCMATE_ADVISOR_STRUCTURED === '0' ? false : (a?.yapilandirilmisCikti ?? d.yapilandirilmisCikti) === true,
    cagriUsdTavani: sinirla(a?.cagriUsdTavani, d.cagriUsdTavani, 0, 10),
    arastirmaUsdTavani: sinirla(a?.arastirmaUsdTavani, d.arastirmaUsdTavani, 0, 20),
    sonTurSayisi: sonTurSayisi(a, env),
  }
}

/**
 * Görev 22 D: tur özeti sayısı. Sıra: MCMATE_ADVISOR_RECENT_TURNS (tam sayı) > ayarlar.danisman.sonTurSayisi (şema
 * alanı advisor.recentTurns eklenene kadar ham okunur; tipte yok) > 6. 0-20 arası sınırlanır.
 */
function sonTurSayisi(a: Ayarlar['danisman'] | undefined, env: NodeJS.ProcessEnv): number {
  const d = DANISMAN_VARSAYILAN.sonTurSayisi
  const e = env.MCMATE_ADVISOR_RECENT_TURNS
  if (e !== undefined && e.trim() !== '' && Number.isFinite(Number(e))) return Math.round(sinirla(Number(e), d, 0, 20))
  return Math.round(sinirla((a as { sonTurSayisi?: unknown } | undefined)?.sonTurSayisi, d, 0, 20))
}

// ---------------------------------------------------------------------------------------------
// Sabit listeler (MCP minecraft-agent-mcp/src kodlarından)
// ---------------------------------------------------------------------------------------------

/**
 * Başarısızlık sayılmayan kodlar: ilerleme (`*_PROGRESS`, `*_PARTIAL`: aynı çağrı tekrar edilir), iptal,
 * kuyruk ve "zaten tamam" türleri (ESCAPE_NO_NET_PROGRESS ilerleme DEĞİL, başarısızlıktır). Geri kalan her kod (REPEATED_FAILED_ATTEMPT, ESCAPE_NO_NET_PROGRESS,
 * TRAVEL_BLOCKED, PATH_TIMEOUT, PATH_NOT_FOUND, NO_PICKAXE, NEEDS_PICKAXE, KIT_MISSING, TOOL_RESERVE,
 * SEARCH_EXHAUSTED, INSUFFICIENT_ITEM ...) sayılır.
 */
export const SAYILMAYAN_KOD = /(?:(?<!_NO_NET)_PROGRESS|_PARTIAL)$|^(?:ACTION_CANCELLED|QUEUED|FOUND|INVENTORY_KEPT|FOOD_FULL)$/

/** Başarıyla bitince yeni plan istenen büyük hedef becerileri (MCP skills.ts / skill-packs.ts kimlikleri). */
export const BUYUK_HEDEF_BECERILERI: ReadonlySet<string> = new Set([
  'building.build_house',
  'building.place_blueprint',
  'building.place_blueprint_resilient',
  'building.nether_portal',
  'farming.create_field',
])

/** Envanterde ilk kez görülünce hedef_bitti (süreç başına bir kez; ilk gözlem taban sayılır). */
export const KILOMETRE_TASLARI: ReadonlyArray<readonly [string, RegExp]> = [
  ['fırın', /^furnace$/],
  ['yatak', /_bed$/],
  ['demir kazma', /^iron_pickaxe$/],
  ['elmas kazma', /^diamond_pickaxe$/],
]

/** Danışmana verilen beceri listesi (bot/CLAUDE.md survival planı + MCP kataloğundan sık kullanılanlar). */
export const VARSAYILAN_BECERILER: readonly string[] = [
  'exploration.explore',
  'resource.harvest_connected_tree',
  'resource.collect_visible_blocks',
  'resource.mine_block',
  'resource.branch_mine',
  'resource.hunt_food',
  'resource.search_animals',
  'utility.fish',
  'crafting.craft',
  'processing.smelt',
  'processing.collect_smelted',
  'survival.eat',
  'survival.place_bed',
  'survival.sleep',
  'survival.build_emergency_shelter',
  'survival.recover_death_drops',
  'navigation.travel',
  'navigation.escape_to_surface',
  'navigation.hand_stair_up',
  'navigation.descend_stairs',
  'navigation.follow_player',
  'building.build_house',
  'building.place_blueprint',
  'building.light_area',
  'farming.create_field',
  'farming.harvest_replant',
  'storage.deposit',
  'storage.withdraw',
  'social.give_item',
  'catalog_search (araç: bilinmeyen beceri/parametre)',
  'knowledge_obtain (araç: tarif/drop)',
  'minecraft_lookup (araç: yerel Minecraft bilgi kütüphanesi)',
]

// ---------------------------------------------------------------------------------------------
// Karmaşık istek tanıma
// ---------------------------------------------------------------------------------------------

// Türkçe ekler (kaba): -ı/-i/-u/-ü, -a/-e (y/n kaynaştırma), -lar/-ler(-ı), -ımız, -cık, -sı.
const EK = String.raw`(?:[yns]?[ıiuü]|[yn]?[ae]|l[ae]r(?:[ıi])?|[ıiuü]m[ıiuü]z(?:[ıiuü])?|c[ıiuü][kğ]|[yn]?[ıiuü]n)?`
const YAPI_KOKLERI = [
  'ev',
  'üss?',
  'çiftli[kğ]',
  'tarla',
  'köprü',
  'kule',
  'depo',
  'maden',
  'ahır',
  'yapı',
  'bina',
  'kale',
  'barına[kğ]',
  'ağıl',
  'kümes',
  'bahçe',
  'duvar',
  'çit',
  'portal',
  'tünel',
  'sera',
  'kulübe',
  'iskele',
  'liman',
  'redstone',
]
const YAPI = new RegExp(String.raw`(?:^|[^\p{L}])(?:${YAPI_KOKLERI.join('|')})${EK}(?![\p{L}])`, 'u')
// yap (yapıyor/yapılı değil), kur (kurtar/kurs/kurşun/kuru değil), inşa, planla, hazırla, dik (dikkat değil).
const FIIL = /(?:^|[^\p{L}])(?:yap(?!ı(?:yo|r|l))|kur(?![tsşu])|inşa|planla|hazırla|dik(?!kat))\p{L}*/u
const ACIK_ISTEK = /(?:^|[^\p{L}])(?:sonnet|danışman|danış|plan\s+(?:yap|çıkar|hazırla|kur)|planla)\p{L}*/u

/**
 * Doğrulanmış arkadaştan gelen çok adımlı/inşa isteği, açık "Sonnet'e sor / danış / plan yap" ya da (Görev 8)
 * araştırma isteği ("şunu araştır", "en iyi X nasıl yapılır", "ev planı bul").
 */
export function karmasikIstekMi(metin: string): boolean {
  const t = metin.toLocaleLowerCase('tr-TR')
  return ACIK_ISTEK.test(t) || (YAPI.test(t) && FIIL.test(t)) || arastirmaGerekliMi(metin)
}

// Görev 11 md. 1: onay/takip mesajı tanıma. Olumsuz kalıp her şeyi ezer (onay DEĞİL).
const ONAY_OLUMSUZ =
  /(?:^|[^\p{L}])(?:hayır|yapma|yapmayın|iptal\p{L}*|bekle\p{L}*|dur|durun|vazgeç\p{L}*|istemiyorum|istemem|olmaz|sakın|onaylamıyorum|vermiyorum|değil)(?![\p{L}])/u
/** Güçlü işaret: açık onay ya da bekleyen plana atıf ("planıyla", "o planı", "danışmanın planı"). */
const ONAY_GUCLU =
  /(?:^|[^\p{L}])(?:onay\p{L}*|plan[ıi]yla|plan[ıi]\s+ile|plana\s+göre|(?:o|bu|aynı|şu)\s+plan\p{L}*|plan[ıi]\s+uygula\p{L}*|plandak[iı]|danışman\p{L}*\s+plan\p{L}*)/u
/** Zayıf işaret: yalnız kısa cevapta onay sayılır ("evet", "tamam yap", "başla", "yapabilirsin"). */
const ONAY_ZAYIF = /(?:^|[^\p{L}])(?:evet|tamam\p{L}*|olur|başla\p{L}*|devam\s+et\p{L}*|yap|yapın|yapabilirsin|kur|hadi|peki|ok|okey)(?![\p{L}])/u
/** Kısa cevabı yeni isteğe çeviren sözcükler ("tamam ama önce…", "şimdi bir de kule yap"). */
const ONAY_YENI_IS = /(?:^|[^\p{L}])(?:ama|fakat|ancak|önce|sonra|yerine|şimdi|başka|yeni|bir\s+de|mı|mi)(?![\p{L}])/u

/**
 * Onay/takip mesajı mı (Görev 11 md. 1). Olumsuz ("hayır", "yapma", "iptal", "bekle") → false. Güçlü işaret
 * ("onay", "planıyla", "o planı", "danışmanın planı") → true. Zayıf işaret ("evet", "tamam", "olur", "başla",
 * "devam et", "yap/yapabilirsin") yalnız en çok 6 sözcüklük, yeni iş bildirmeyen ve kendi başına karmaşık istek
 * olmayan kısa cevapta true.
 */
export function onayMesajiMi(metin: string): boolean {
  if (typeof metin !== 'string') return false
  const t = metin.toLocaleLowerCase('tr-TR').replace(/\s+/g, ' ').trim()
  if (!t || ONAY_OLUMSUZ.test(t)) return false
  if (ONAY_GUCLU.test(t)) return true
  const sozcuk = t.split(/[^\p{L}\p{N}]+/u).filter(Boolean).length
  // Kısa ama kendi başına iş isteği olan metin ("ev yap", "plan bul") onay değil, yeni istektir.
  return sozcuk <= 6 && ONAY_ZAYIF.test(t) && !ONAY_YENI_IS.test(t) && !karmasikIstekMi(metin)
}

// ---------------------------------------------------------------------------------------------
// Koordinat temizliği ve kırpma
// ---------------------------------------------------------------------------------------------

export function kirp(s: string, n: number): string {
  const t = s.replace(/\s+/g, ' ').trim()
  return t.length > n ? t.slice(0, Math.max(0, n - 1)) + '…' : t
}

/** Danışman girdisi ve plan metni koordinat taşımaz: üçlü sayı ve x/y/z=sayı kalıpları silinir. */
export function koordinatSil(s: string): string {
  return s
    .replace(/-?\d{1,7}(?:[.,]\d+)?(?:\s*[,/;]\s*|\s+)-?\d{1,4}(?:[.,]\d+)?(?:\s*[,/;]\s*|\s+)-?\d{1,7}(?:[.,]\d+)?/g, '[koordinat]')
    .replace(/\b[xyz]\s*[:=]\s*-?\d+(?:\.\d+)?/gi, '[koordinat]')
}

export const KOORDINAT_ANAHTARI = /^(?:x|y|z|pos|position|coords?|koordinat\w*|konum|target)$/i

// ---------------------------------------------------------------------------------------------
// Plan sözleşmesi ve ayrıştırıcı
// ---------------------------------------------------------------------------------------------
