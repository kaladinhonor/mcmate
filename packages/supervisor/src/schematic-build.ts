// Görev 8 md. 4: Haiku'nun yapı planı araçları (sema_bilgi, sema_insa) ve run_skill genişletmesi.
// Haiku yerleşim listesini hiç görmez (kopyalama/uydurma yok): sema_insa kökeni sabitler ve kısa bir
// run_skill çağrısı söyler ({sema, parca}); süpervizörün PreToolUse kancası genislet() ile bunu o parçanın
// mutlak `placements` listesine çevirir. Plan dosyası yalnız okunur; yol kaçışı schematic.ts'te engellenir.
import { tool, type SdkMcpToolDefinition } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import type { McpDurum } from './status.js'
import { SEMA_KOKU, eksikler, malzemeListesi, parcala, semaDosyaOku, semaOzeti, yerlesimler, type Malzeme, type Yerlesim } from './schematic.js'
import { eksikSecenekleri, ikameDenetle } from './schematic-substitute.js'
import { callsForLocks, flattenRunSkillCalls, matchesSkill, skillTail, type FlatRunSkill, type RunSkillCall } from './run-skill-calls.js'

export const SEMA_ARAC_ADLARI = ['sema_bilgi', 'sema_insa', 'sema_iptal'] as const
/**
 * Görev 11 md. 2: aktif inşa sürerken botu alandan her zaman uzaklaştıran beceriler (MCP skill kimlikleri;
 * hedefsiz arama/keşif/takip). Hedefli gezinme (HEDEFLI_BECERILER) yalnız hedef sınır dışındaysa reddedilir.
 */
export const UZAKLASTIRAN_BECERILER: readonly string[] = [
  'exploration.explore',
  'exploration.locate_stronghold',
  'resource.search_animals',
  'resource.hunt_food',
  'resource.branch_mine',
  'navigation.follow_player',
  'navigation.follow_player_once',
  'navigation.elytra_fly_to',
]
/** Görev 12 EK 8 md. 2: açlık eşiğinde inşa sürerken de izinli av becerileri. */
export const AV_BECERILERI: readonly string[] = ['resource.hunt_food', 'resource.search_animals']
export const HEDEFLI_BECERILER: readonly string[] = ['navigation.travel', 'movement.goto', 'navigation.goto_adaptive', 'navigation.parkour_to']
/** genislet() yalnız bu becerilere dokunur. */
export const SEMA_BECERILERI = ['building.place_blueprint', 'building.place_blueprint_resilient'] as const
/**
 * Task 26 B5: the blueprint skill an id resolves to on the MCP server (which also accepts a bare or mis-namespaced
 * id such as "place_blueprint_resilient"), or undefined when the id is not a blueprint skill.
 */
export function blueprintSkillFor(skillId: unknown): (typeof SEMA_BECERILERI)[number] | undefined {
  if (typeof skillId !== 'string') return undefined
  const tail = skillTail(skillId)
  return SEMA_BECERILERI.find((id) => id === skillId || skillTail(id) === tail)
}
/** What the area limit reads of one skill call (a flattened run_skill call has all three). */
export type AreaCall = Pick<RunSkillCall, 'skillId' | 'tail' | 'params'>
/** Haiku'nun run_skill params'ında korunan izinli alanlar (diğerleri atılır). */
const KORUNAN_ALANLAR = ['scaffoldItems', 'cleanup'] as const
/** Dünya yüksekliği (Overworld): köken + yükseklik bunun üstüne çıkamaz. */
const DUNYA_Y = { en_az: -64, en_cok: 319 }

export interface SemaInsaSecenek {
  kok?: string
  durum: () => McpDurum | null
  yaz?: (satir: Record<string, unknown>) => void
  /** Bir run_skill çağrısındaki en çok blok (varsayılan 48). */
  parcaEnCok?: number
  /** Bu kadar bloktan büyük yapıda önce arkadaşa onay sorulur (varsayılan 64). */
  buyukEsik?: number
  /** Görev 11: aktif inşada kökenden (yapı merkezi, yatay) en çok uzaklık (varsayılan 32 blok). */
  alanSiniri?: number
  /** parca>1 isteğinde bot merkezden bundan uzaksa önce kökene dönme yönergesi (varsayılan 16 blok). */
  donusSiniri?: number
  /** Son sema etkinliğinden bu kadar dk sonra inşa "sürüyor" sayılmaz (varsayılan 45). */
  insaOmruDk?: number
  saat?: () => number
  /** Bayraklar (MCMATE_BLUEPRINT_AREA=0: alan sınırı ve dönüş yönergesi kapalı). Varsayılan process.env. */
  env?: NodeJS.ProcessEnv
}

type Konum = { x: number; y: number; z: number }

interface Aktif {
  dosya: string
  anahtar: string
  koken: Konum
  /** Yapının yatay merkezi (alan sınırı buna göre). */
  merkez: { x: number; z: number }
  parcalar: Yerlesim[][]
  /** Son parça job_done ile bitti (alan sınırı kalkar). */
  bitti: boolean
  sonEtkinlik: number
  /** Uygulanmış ikameler (kaynak → hedef). */
  ikame: Record<string, string>
}

/** /status gövdesinde position var (StatusBody); McpDurum tipinde henüz yok. */
type KonumluDurum = McpDurum & { position?: Konum | null }

/** Haiku'ya gösterilen dosya adı: kırpılmış, ters bölü → düz bölü, baştaki ./ yok. */
function dosyaGorunum(d: string): string {
  return d.trim().replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^(?:\.\/)+/, '')
}

/** Karşılaştırma anahtarı (Windows dosya sistemi büyük/küçük harf duyarsız). */
function dosyaAnahtari(d: string): string {
  return dosyaGorunum(d).toLowerCase()
}

function metin(text: string, hata = false) {
  return { content: [{ type: 'text' as const, text }], ...(hata ? { isError: true } : {}) }
}

function malzemeSay(p: Yerlesim[]): Malzeme[] {
  const m = new Map<string, number>()
  for (const y of p) m.set(y.item, (m.get(y.item) ?? 0) + 1)
  return [...m].map(([item, adet]) => ({ item, adet })).sort((a, b) => b.adet - a.adet || a.item.localeCompare(b.item))
}

const yatay = (a: { x: number; z: number }, b: { x: number; z: number }) => Math.hypot(a.x - b.x, a.z - b.z)
const sayiMi = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
/** A coordinate as the MCP server may read it: a finite number, or a numeric string. */
const coordinate = (v: unknown): number | undefined => {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined
  if (typeof v !== 'string' || !v.trim()) return undefined
  const n = Number(v)
  return Number.isFinite(n) ? n : undefined
}
/**
 * Horizontal target of a movement call. `params` are already flattened the way the MCP server does it
 * (target{} / position{} -> x,y,z); a nested target the server does not flatten for this skill is still read,
 * so the limit can only be stricter than the server, never looser.
 */
function targetXZ(params: Record<string, unknown>): { x: number; z: number } | undefined {
  for (const kaynak of [params, params.target, params.position]) {
    if (!kaynak || typeof kaynak !== 'object' || Array.isArray(kaynak)) continue
    const x = coordinate((kaynak as Record<string, unknown>).x)
    const z = coordinate((kaynak as Record<string, unknown>).z)
    if (x !== undefined && z !== undefined) return { x, z }
  }
  return undefined
}

function kisaListe(m: Malzeme[], enCok = 8): string {
  const s = m.slice(0, enCok).map((e) => `${e.adet} ${e.item}`).join(', ')
  return m.length > enCok ? `${s} (+${m.length - enCok} tür)` : s
}

export class SemaInsa {
  private readonly kok: string
  private readonly parcaEnCok: number
  private readonly buyukEsik: number
  private readonly alanSiniri: number
  private readonly donusSiniri: number
  private readonly insaOmruMs: number
  private readonly saat: () => number
  private aktif: Aktif | null = null
  private sonParca = 0
  /** Görev 11: arkadaşın onayladığı planlar (dosya anahtarı → kim/ne zaman). */
  private readonly onaylar = new Map<string, { kisi?: string; zaman: number }>()

  constructor(private readonly o: SemaInsaSecenek) {
    this.kok = o.kok ?? SEMA_KOKU
    this.parcaEnCok = Math.max(1, Math.floor(o.parcaEnCok ?? 48))
    this.buyukEsik = Math.max(0, Math.floor(o.buyukEsik ?? 64))
    this.alanSiniri = Math.max(8, o.alanSiniri ?? 32)
    this.donusSiniri = Math.max(4, o.donusSiniri ?? 16)
    this.insaOmruMs = Math.max(1, o.insaOmruDk ?? 45) * 60_000
    this.saat = o.saat ?? Date.now
  }

  /** MCMATE_LOCKS_LEGACY_SHAPES=1 (diagnosis only): exact-id, top-level-only reading of run_skill inputs, as before Task 26. */
  private get legacyShapes(): boolean {
    return (this.o.env ?? process.env).MCMATE_LOCKS_LEGACY_SHAPES === '1'
  }

  /** MCMATE_BLUEPRINT_AREA=0: alan sınırı ve kökene dönüş yönergesi kapalı (eski davranış). */
  private get alanAcik(): boolean {
    return (this.o.env ?? process.env).MCMATE_BLUEPRINT_AREA !== '0'
  }

  /** Görev 11 md. 1: arkadaş bu planı onayladı (büyük yapı onayı alınmış sayılır). */
  onayVer(dosya: string, kisi?: string): void {
    const anahtar = dosyaAnahtari(dosya)
    if (!anahtar) return
    this.onaylar.set(anahtar, { kisi, zaman: this.saat() })
    this.o.yaz?.({ t: 'sema_onay', dosya: dosyaGorunum(dosya), ...(kisi ? { kisi } : {}) })
  }

  onayliMi(dosya: string): boolean {
    return this.onaylar.has(dosyaAnahtari(dosya))
  }

  /** Aktif inşa sürüyor mu: köken sabit, son parça bitmedi, son etkinlik ömür içinde. */
  insaSuruyor(now = this.saat()): boolean {
    const a = this.aktif
    return !!a && !a.bitti && now - a.sonEtkinlik < this.insaOmruMs
  }

  private konum(): Konum | null {
    const p = (this.o.durum() as KonumluDurum | null)?.position
    return p && sayiMi(p.x) && sayiMi(p.y) && sayiMi(p.z) ? p : null
  }

  araclar(): SdkMcpToolDefinition<any>[] {
    return [
      tool(
        'sema_bilgi',
        'İndirilenler klasöründeki yapı planını (.schem/.litematic/.nbt/.schematic) oku: boyut, blok sayısı, malzeme listesi ve envanterdeki eksikler. İnşadan önce çağır. dosya: indirilenler klasörüne göre göreli ad (ör. ev.schem).',
        { dosya: z.string().min(1).max(200) },
        async ({ dosya }) => {
          const r = await this.bilgi(dosya)
          return metin(r.metin, r.hata)
        },
      ),
      tool(
        'sema_insa',
        'Yapı planını parça parça inşa et. parca=1 kökeni sabitler (yapı botun 2 blok doğusundan, ayak hizasından başlar ve doğuya, güneye büyür; önce düz, açık zeminde dur, uçurum/su kenarında değil; BLUEPRINT_NO_GROUND gelirse sema_iptal, düz yere geç, parca 1); dönen run_skill çağrısını AYNEN yap, bitince sıradaki parçayı iste. Büyük yapıda önce arkadaştan onay al. degistir (isteğe bağlı): eksik bloğu eşdeğeriyle değiştir, ör. {"stripped_oak_log":"oak_log"} (yalnız eşdeğer ya da envanterdeki blok; arkadaşa sorduktan sonra).',
        {
          dosya: z.string().min(1).max(200),
          parca: z.number().int().min(1).max(1000),
          degistir: z.record(z.string().max(64), z.string().max(64)).optional(),
        },
        async ({ dosya, parca, degistir }) => {
          const r = await this.insa(dosya, parca, degistir)
          return metin(r.metin, r.hata)
        },
      ),
      tool(
        'sema_iptal',
        'Süren plan inşasını bırak (arkadaş vazgeçti ya da başka yere gitmen gerekiyor). İnşa sürerken alandan uzaklaştıran beceriler reddedilir; bu çağrıdan sonra serbest kalırsın.',
        { neden: z.string().min(1).max(200) },
        async ({ neden }) => {
          const r = this.iptal(neden)
          return metin(r.metin, r.hata)
        },
      ),
    ]
  }

  /** sema_bilgi gövdesi: hata fırlatmaz, anlaşılır metin döner. */
  async bilgi(dosya: string): Promise<{ metin: string; hata: boolean }> {
    try {
      const s = await semaDosyaOku(this.kok, dosya)
      const envanter = this.o.durum()?.inventorySummary
      let m = semaOzeti(s, dosyaGorunum(dosya), envanter)
      const blok = yerlesimler(s, { x: 0, y: 0, z: 0 }).length
      const parca = Math.ceil(blok / this.parcaEnCok)
      m += ` İnşa: ${blok} yerleştirme, ${parca} parça (sema_insa parca 1..${parca}).`
      // Görev 11 md. 2: her eksik için üretim yolu + eşdeğer önerisi ve arkadaşa sorma talimatı.
      if (envanter) {
        const sec = eksikSecenekleri(eksikler(malzemeListesi(s).malzeme, envanter), envanter)
        if (sec) m += ` ${sec}`
      }
      if (blok > this.buyukEsik)
        m += this.onayliMi(dosya)
          ? ' BÜYÜK YAPI: arkadaş onayladı; eksikleri hallettikten sonra sema_insa {"dosya":' + JSON.stringify(dosyaGorunum(dosya)) + ',"parca":1} ile başla.'
          : ' BÜYÜK YAPI: önce arkadaşa malzeme listesini söyle ve onay iste; onay gelmeden sema_insa çağırma.'
      return { metin: m, hata: false }
    } catch (e: any) {
      return { metin: `Plan okunamadı: ${String(e?.message ?? e)}`, hata: true }
    }
  }

  /**
   * sema_insa gövdesi: parca=1 kökeni sabitler; parca>1 aynı dosyanın kökenini kullanır. `degistir` (Görev 11):
   * kabul edilen ikameler bu parçadan itibaren yerleşimlere uygulanır (genislet çıktısına yansır).
   */
  async insa(dosya: string, parca: number, degistir?: Record<string, string>): Promise<{ metin: string; hata: boolean }> {
    const gorunum = dosyaGorunum(dosya)
    const anahtar = dosyaAnahtari(dosya)
    if (!Number.isInteger(parca) || parca < 1) return { metin: 'parca 1 ya da daha büyük bir tamsayı olmalı.', hata: true }
    // Görev 11 demo 5: kısmi kalan parça 1 için sema_insa parca 1 yeniden çağrılınca köken botun yeni yerine (yarım
    // yapının üstüne) taşınıyordu. Aynı dosyanın aktif kökeni varken korunur; yeniden sabitlemek için önce sema_iptal.
    // Eski: MCMATE_BLUEPRINT_ORIGIN_FIXED=0.
    const kokenKorundu = parca === 1 && !!this.aktif && this.aktif.anahtar === anahtar && process.env.MCMATE_BLUEPRINT_ORIGIN_FIXED !== '0'
    if (kokenKorundu) this.o.yaz?.({ t: 'sema_koken_korundu', dosya: gorunum, koken: this.aktif!.koken })
    if (parca === 1 && !kokenKorundu) {
      let yerlesim: Yerlesim[]
      let koken: Konum
      try {
        const s = await semaDosyaOku(this.kok, dosya)
        const d = this.o.durum() as KonumluDurum | null
        const p = d?.position
        if (!d || !d.connected || !p || ![p.x, p.y, p.z].every((v) => typeof v === 'number' && Number.isFinite(v)))
          return { metin: 'Bot oyunda değil ya da konumu bilinmiyor; sema_insa şimdi yapılamaz.', hata: true }
        koken = { x: Math.floor(p.x) + 2, y: Math.floor(p.y), z: Math.floor(p.z) }
        if (koken.y < DUNYA_Y.en_az || koken.y + s.boyut.y - 1 > DUNYA_Y.en_cok)
          return { metin: `Yapı (${s.boyut.y} blok yüksek) buradan dünya yükseklik sınırını aşar; başka yere geç.`, hata: true }
        yerlesim = yerlesimler(s, koken)
      } catch (e: any) {
        return { metin: `Plan okunamadı: ${String(e?.message ?? e)}`, hata: true }
      }
      if (!yerlesim.length) return { metin: 'Planda yerleştirilecek blok yok (yalnız sıvı/hava/yaratıcı blokları).', hata: true }
      const xler = yerlesim.map((y) => y.x)
      const zler = yerlesim.map((y) => y.z)
      const orta = (d: number[]) => (Math.min(...d) + Math.max(...d)) / 2
      this.aktif = {
        dosya: gorunum,
        anahtar,
        koken,
        merkez: { x: orta(xler), z: orta(zler) },
        parcalar: parcala(yerlesim, this.parcaEnCok),
        bitti: false,
        sonEtkinlik: this.saat(),
        ikame: {},
      }
      this.sonParca = 0
      this.o.yaz?.({ t: 'sema_koken', dosya: gorunum, koken, blok: yerlesim.length, toplamParca: this.aktif.parcalar.length })
    }
    const a = this.aktif
    if (!a || a.anahtar !== anahtar)
      return { metin: `Bu plan için köken yok: önce sema_insa {"dosya":${JSON.stringify(gorunum)},"parca":1} çağır.`, hata: true }
    const toplam = a.parcalar.length
    if (parca > toplam) return { metin: `Parça aralık dışı: bu planın ${toplam} parçası var.`, hata: true }
    a.sonEtkinlik = this.saat()
    a.bitti = false // sema_insa çağrısı inşayı yeniden etkin sayar
    const envanter = this.o.durum()?.inventorySummary
    let ikameMetni = ''
    if (degistir && Object.keys(degistir).length) ikameMetni = this.ikameUygula(a, parca, degistir, envanter ?? [])
    const p = a.parcalar[parca - 1]!
    // background: MCP'de ön plan run_skill 18-25 sn ile sınırlı; 48 bloklu parça arka plan işi olarak koşar (job_done olayı gelir).
    const cagri = JSON.stringify({ skillId: 'building.place_blueprint_resilient', params: { sema: a.dosya, parca }, background: true })
    let m = `${kokenKorundu ? 'Köken korundu (aynı yer; kısmi parçayı tamamlar; başka yere taşımak için önce sema_iptal). ' : ''}Parça ${parca}/${toplam}: ${p.length} blok (${kisaListe(malzemeSay(p))}).`
    if (parca === 1 && !kokenKorundu) m += ' Köken sabitlendi: yapı botun 2 blok doğusundan, ayak hizasından başlar.'
    if (ikameMetni) m += ` ${ikameMetni}`
    if (envanter) {
      const eks = eksikler(malzemeSay(p), envanter)
      if (eks.length) {
        m += ` Envanterde eksik: ${kisaListe(eks, 6)}.`
        const sec = eksikSecenekleri(eks, envanter, 4, 360)
        if (sec) m += ` ${sec}`
      }
    }
    // Görev 11 md. 2: bot alandan uzaklaştıysa önce kökene dönsün (parça yerleşimleri mutlak koordinat).
    const k = this.konum()
    if (parca > 1 && this.alanAcik && k) {
      const uzak = yatay(k, a.merkez)
      if (uzak > this.donusSiniri) {
        const hedef = { x: a.koken.x - 2, y: a.koken.y, z: a.koken.z }
        const donus =
          uzak > 24
            ? { skillId: 'navigation.travel', params: { x: hedef.x, z: hedef.z, y: hedef.y, arriveRadius: 3 }, background: true }
            : { skillId: 'movement.goto', params: { ...hedef, tolerance: 2 } }
        m += ` ÖNCE inşa alanına dön (${Math.round(uzak)} blok uzaktasın): run_skill ${JSON.stringify(donus)}; vardıktan sonra:`
        this.o.yaz?.({ t: 'sema_donus', dosya: a.dosya, parca, uzaklik: Math.round(uzak), beceri: donus.skillId })
      }
    }
    m += ` Şimdi TAM OLARAK şunu çağır: run_skill ${cagri}`
    m +=
      parca < toplam
        ? ` İş bitince (job_done) sıradaki: sema_insa {"dosya":${JSON.stringify(a.dosya)},"parca":${parca + 1}}.`
        : ' Bu son parça.'
    return { metin: m, hata: false }
  }

  /**
   * PreToolUse kancası için: run_skill'in skillId/params'ı plan parçası istiyorsa mutlak placements üretir.
   * `sema` alanı yoksa ya da beceri blueprint değilse null (dokunma).
   * Task 26 B5: a bare / mis-namespaced blueprint id (the MCP server resolves it) is expanded too.
   */
  genislet(skillId: unknown, params: unknown): { ok: true; params: Record<string, unknown> } | { ok: false; mesaj: string } | null {
    const beceri = this.legacyShapes
      ? (SEMA_BECERILERI as readonly string[]).includes(skillId as string) ? (skillId as (typeof SEMA_BECERILERI)[number]) : undefined
      : blueprintSkillFor(skillId)
    if (!beceri) return null
    if (params === null || typeof params !== 'object' || Array.isArray(params)) return null
    const g = params as Record<string, unknown>
    if (!('sema' in g)) return null
    const sema = g.sema
    const parca = g.parca
    if (typeof sema !== 'string' || !sema.trim()) return { ok: false, mesaj: 'sema alanı dosya adı olmalı (sema_insa\'nın verdiği çağrıyı aynen kullan).' }
    if (typeof parca !== 'number' || !Number.isInteger(parca) || parca < 1)
      return { ok: false, mesaj: 'parca 1 ya da daha büyük bir tamsayı olmalı (sema_insa\'nın verdiği çağrıyı aynen kullan).' }
    const a = this.aktif
    if (!a) return { ok: false, mesaj: `Plan kökeni yok: önce sema_insa {"dosya":${JSON.stringify(dosyaGorunum(sema))},"parca":1} çağır.` }
    if (a.anahtar !== dosyaAnahtari(sema))
      return { ok: false, mesaj: `Aktif plan ${a.dosya}; ${dosyaGorunum(sema)} için önce sema_insa parca 1 çağır.` }
    if (parca > a.parcalar.length) return { ok: false, mesaj: `Parça aralık dışı: ${a.dosya} planının ${a.parcalar.length} parçası var.` }
    const placements = a.parcalar[parca - 1]!.map((y) => ({ item: y.item, x: y.x, y: y.y, z: y.z }))
    const out: Record<string, unknown> = { placements, stopOnFailure: false }
    if (beceri === 'building.place_blueprint_resilient') for (const k of KORUNAN_ALANLAR) if (k in g) out[k] = g[k]
    this.sonParca = parca
    a.sonEtkinlik = this.saat()
    this.o.yaz?.({ t: 'sema_insa', dosya: a.dosya, parca, blok: placements.length })
    return { ok: true, params: out }
  }

  /**
   * Task 26 B5: a plan part request ({sema, parca}) is expanded only for the top-level call. Anywhere else in the
   * input (steps, nested params wrapper, a structure the server ignores) it is refused with a clear instruction;
   * unexpanded it would reach the MCP server as invalid blueprint params. Returns the refusal text or null.
   */
  planCallOutsideTopLevel(flat: FlatRunSkill): string | null {
    const ust = flat.shape === 'single' && flat.calls[0]?.path === '$' ? flat.calls[0] : undefined
    for (const c of callsForLocks(flat)) {
      if (c === ust || !blueprintSkillFor(c.skillId) || !('sema' in c.rawParams)) continue
      const ornek = JSON.stringify({ skillId: 'building.place_blueprint_resilient', params: { sema: this.aktif?.dosya ?? '<file>', parca: 1 }, background: true })
      return `A plan part ({sema, parca}) is only expanded when the blueprint skill is called directly, not inside steps or a nested params wrapper. Use the exact call sema_insa gave, e.g. run_skill ${ornek}.`
    }
    return null
  }

  /** `degistir` tablosunu denetler ve kabul edilenleri parca..son parçalara uygular. Haiku'ya kısa metin döner. */
  private ikameUygula(a: Aktif, parca: number, degistir: Record<string, string>, envanter: { name: string; count: number }[]): string {
    const k = ikameDenetle(degistir, envanter)
    let adet = 0
    if (Object.keys(k.kabul).length)
      for (let i = parca - 1; i < a.parcalar.length; i++)
        a.parcalar[i] = a.parcalar[i]!.map((y) => {
          const yeni = k.kabul[y.item]
          if (!yeni) return y
          adet++
          return { ...y, item: yeni }
        })
    Object.assign(a.ikame, k.kabul)
    this.o.yaz?.({ t: 'sema_ikame', dosya: a.dosya, parca, uygulanan: k.kabul, adet, ...(k.red.length ? { reddedilen: k.red } : {}) })
    const parcalar: string[] = []
    const kabul = Object.entries(k.kabul)
    if (kabul.length) parcalar.push(`İkame: ${kabul.map(([x, y]) => `${x}→${y}`).join(', ')} (${adet} blok, parça ${parca}'den itibaren).`)
    if (k.red.length)
      parcalar.push(
        `Reddedilen ikame: ${k.red.map((r) => `${r.kaynak}→${r.hedef} (${r.neden === 'degerli' ? 'değerli blok' : r.neden === 'esdeger_degil' ? 'eşdeğer değil, envanterde de yok' : r.neden === 'blok_degil' ? 'blok değil' : 'geçersiz ad'})`).join(', ')}.`,
      )
    return parcalar.join(' ')
  }

  /** Arka plan iş sonucu (süpervizör isSonucYaz): son parçanın blueprint işi başarıyla bitince inşa biter. */
  isSonucu(r: { ok: boolean; skill?: string }): void {
    const a = this.aktif
    if (!a || a.bitti || !r.ok || !r.skill) return
    // A bare / mis-namespaced blueprint id is expanded since Task 26 B5, so its job result ends the build too.
    if (this.legacyShapes ? !(SEMA_BECERILERI as readonly string[]).includes(r.skill) : !blueprintSkillFor(r.skill)) return
    a.sonEtkinlik = this.saat()
    if (this.sonParca === a.parcalar.length) {
      a.bitti = true
      this.o.yaz?.({ t: 'sema_bitti', dosya: a.dosya, toplamParca: a.parcalar.length })
    }
  }

  /** sema_iptal: aktif inşayı bırakır (köken silinir; alan sınırı kalkar). */
  iptal(neden: string): { metin: string; hata: boolean } {
    const a = this.aktif
    if (!a) return { metin: 'Süren plan inşası yok.', hata: false }
    this.aktif = null
    this.sonParca = 0
    this.o.yaz?.({ t: 'sema_iptal', dosya: a.dosya, neden: String(neden ?? '').slice(0, 120), bitti: a.bitti })
    return { metin: `${a.dosya} inşası bırakıldı; alan sınırı kalktı. Yeniden başlamak için sema_insa parca 1 (köken yeniden sabitlenir).`, hata: false }
  }

  /**
   * Görev 11 md. 2 (PreToolUse): aktif inşa sürerken botu alandan uzaklaştıran run_skill çağrısını reddet.
   * Ret metni döner; izinliyse null. `steps` (çok adımlı run_skill) her adım için denetlenir. MCMATE_BLUEPRINT_AREA=0: hep null.
   */
  alanDenetimi(skillId: unknown, params: unknown, steps?: unknown): string | null {
    if (this.legacyShapes) {
      // Old reading: the top-level call and `steps`, exact ids, numeric x/z only.
      const adimlar: AreaCall[] = []
      const ekle = (id: unknown, pr: unknown) => {
        if (typeof id === 'string') adimlar.push({ skillId: id, tail: '', params: (pr && typeof pr === 'object' ? pr : {}) as Record<string, unknown> })
      }
      ekle(skillId, params)
      if (Array.isArray(steps)) for (const st of steps) if (st && typeof st === 'object') ekle((st as { skillId?: unknown }).skillId, (st as { params?: unknown }).params)
      return this.areaCheck(adimlar, true)
    }
    // Task 26 B5: read the input the way the MCP server unwraps it (shared flattener).
    const girdi: Record<string, unknown> = {}
    if (skillId !== undefined) girdi.skillId = skillId
    if (params !== undefined) girdi.params = params
    if (steps !== undefined) girdi.steps = steps
    return this.areaCheck(callsForLocks(flattenRunSkillCalls(girdi)), false)
  }

  /**
   * The area limit for an already flattened run_skill input (`callsForLocks(flattenRunSkillCalls(input))`): ids are
   * matched canonically (aliases, bare and mis-namespaced ids), coordinates are read from the flattened params.
   */
  areaCheckCalls(calls: readonly AreaCall[]): string | null {
    return this.areaCheck(calls, false)
  }

  private areaCheck(calls: readonly AreaCall[], legacy: boolean): string | null {
    if (!this.alanAcik || !this.insaSuruyor()) return null
    const a = this.aktif!
    const icinde = (c: AreaCall, liste: readonly string[]) => (legacy ? liste.includes(c.skillId) : matchesSkill(c, liste))
    for (const c of calls) {
      const id = c.skillId
      let neden = ''
      if (icinde(c, AV_BECERILERI) && this.acliktaAvIzni()) {
        // Görev 12 EK 8 md. 2 (sahip kararı): inşa sürerken açlık eşiğinde avlanma serbest (alan sınırı istisnası).
        this.o.yaz?.({ t: 'sema_alan_istisna', dosya: a.dosya, beceri: id, neden: 'aclik', food: this.o.durum()?.food ?? null })
        continue
      }
      if (icinde(c, UZAKLASTIRAN_BECERILER)) neden = `${id} botu alandan uzaklaştırır`
      else if (icinde(c, HEDEFLI_BECERILER)) {
        const g = c.params
        const hedef = legacy ? (sayiMi(g.x) && sayiMi(g.z) ? { x: g.x, z: g.z } : undefined) : targetXZ(g)
        if (hedef) {
          const d = yatay(hedef, a.merkez)
          if (d > this.alanSiniri) neden = `${id} hedefi inşa alanından ${Math.round(d)} blok uzakta (sınır ${this.alanSiniri})`
        }
      }
      if (neden) {
        this.o.yaz?.({ t: 'sema_alan_red', dosya: a.dosya, beceri: id, neden })
        return `İnşa sürüyor (${a.dosya}, son parça ${this.sonParca}/${a.parcalar.length}): ${neden}. Önce inşayı bitir; malzemeyi yakında topla ya da arkadaşa sor (getirsin mi, eşdeğerle mi değiştireyim). Arkadaş başka yere çağırdıysa ya da vazgeçildiyse önce sema_iptal çağır.`
      }
    }
    return null
  }

  /**
   * Açlık istisnası: food ≤ MCMATE_BLUEPRINT_HUNT_THRESHOLD (varsayılan 10) iken av becerileri alan sınırına takılmaz.
   * Geri alma: MCMATE_BLUEPRINT_HUNT=0 (eski davranış: inşa sürerken av da reddedilir).
   */
  private acliktaAvIzni(): boolean {
    const env = this.o.env ?? process.env
    if (env.MCMATE_BLUEPRINT_HUNT === '0') return false
    const food = this.o.durum()?.food
    if (typeof food !== 'number') return false
    const esik = Number(env.MCMATE_BLUEPRINT_HUNT_THRESHOLD ?? 10)
    return food <= (Number.isFinite(esik) ? esik : 10)
  }

  ozet(): { aktif: string | null; parca: number; toplamParca: number } {
    return { aktif: this.aktif?.dosya ?? null, parca: this.sonParca, toplamParca: this.aktif?.parcalar.length ?? 0 }
  }
}
