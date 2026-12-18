// Şema tipleri, sınırlar, blok durumu ayrıştırma, NBT çözme; Sponge/Litematica/yapı (structure) okuyucuları (schematic.ts'ten bölündü).
import path from 'node:path'
import zlib from 'node:zlib'
import nbt from 'prismarine-nbt'
import { MC_AI_ROOT } from '../config.js'

/** İndirilen planların kökü (danışmanın indirme klasörüyle aynı yer; download.ts'e bağımlı değil). */
export const SEMA_KOKU = path.join(MC_AI_ROOT, 'indirilenler')

export type SemaBicim = 'sponge' | 'litematic' | 'structure' | 'mcedit'

export interface SemaBlok {
  x: number
  y: number
  z: number
  /** Tam blok durumu, ör. 'minecraft:oak_stairs[facing=north]'. */
  durum: string
  /** Kısa ad, ör. 'oak_stairs' (minecraft dışı ad alanı varsa 'ad:blok'). */
  ad: string
}

export interface Sema {
  bicim: SemaBicim
  boyut: { x: number; y: number; z: number }
  /** Hava/boşluk hariç, 0 tabanlı göreli konumlar. */
  bloklar: SemaBlok[]
  uyarilar: string[]
}

export const SEMA_SINIR = { enCokBlok: 20000, enCokKenar: 256, enCokDosyaBayt: 50 * 1024 * 1024 } as const
/** gzip açıldıktan sonra en çok bayt (sıkıştırma bombasına karşı). Görev 20 A16(2a): 160 MB → 64 MB (256³ hücre, 16 bit palet sığar). */
export const SEMA_ACIK_EN_COK_BAYT = 64 * 1024 * 1024
/** Görev 20 A16(2a): okuyucunun gezdiği toplam hücre (tek bölge en çok 256³; çok bölgeli Litematica da bu kadar). */
export const SEMA_EN_COK_HACIM = 256 * 256 * 256
export const LITEMATIC_EN_COK_BOLGE = 64
export const SEMA_UZANTILARI = ['.schem', '.schematic', '.litematic', '.nbt'] as const

export const UZANTI_BICIM: Record<string, SemaBicim> = {
  '.schem': 'sponge',
  '.schematic': 'mcedit',
  '.litematic': 'litematic',
  '.nbt': 'structure',
}
export const BICIM_ADI: Record<SemaBicim, string> = {
  sponge: 'Sponge .schem',
  litematic: 'Litematica',
  structure: 'vanilla yapı .nbt',
  mcedit: 'MCEdit/Schematica (eski)',
}

export const YONELIM_UYARISI =
  'Yönelim korunmaz: merdiven, kütük, kapı vb. bloklar plandaki yöne (facing/axis/rotation) göre değil, botun konumuna göre yerleşir.'
export const CIFT_BASAMAK_UYARISI = 'Çift basamaklar (type=double) tek basamak olarak yerleşir; malzemede 2 sayıldı.'
export const SAKSI_UYARISI = 'Saksı içindeki bitkiler yerleştirilmez (yalnız saksı konur); malzemede ayrıca sayıldı.'

export type Nesne = Record<string, unknown>

export function nesne(v: unknown): Nesne | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Nesne) : undefined
}

function tamsayi(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isInteger(v) ? v : undefined
}

/** NBT short alanları işaretli gelir; boyutlar işaretsiz okunur. */
export function kisaU(v: unknown): number | undefined {
  const n = tamsayi(v)
  return n === undefined ? undefined : n & 0xffff
}

export function kirp(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`
}

// ---------------------------------------------------------------------------
// Blok durumu

export interface DurumCozumu {
  durum: string
  ad: string
  ozellik: Record<string, string>
}

const HAVA = new Set(['air', 'cave_air', 'void_air', 'structure_void'])

/** 'minecraft:oak_door[half=upper]' → { durum, ad: 'oak_door', ozellik: { half: 'upper' } }. */
export function durumAyristir(durum: string): DurumCozumu {
  const s = String(durum).trim()
  const k = s.indexOf('[')
  let tam = (k >= 0 ? s.slice(0, k) : s).trim().toLowerCase()
  const ozellik: Record<string, string> = {}
  if (k >= 0) {
    const ic = s.slice(k + 1, s.endsWith(']') ? -1 : undefined)
    for (const p of ic.split(',')) {
      const e = p.indexOf('=')
      if (e > 0) ozellik[p.slice(0, e).trim().toLowerCase()] = p.slice(e + 1).trim().toLowerCase()
    }
  }
  if (!tam.includes(':')) tam = `minecraft:${tam}`
  const ad = tam.startsWith('minecraft:') ? tam.slice(10) : tam
  const oz = Object.entries(ozellik)
    .map(([a, b]) => `${a}=${b}`)
    .join(',')
  return { durum: oz ? `${tam}[${oz}]` : tam, ad, ozellik }
}

/** Görev 20 A16(1): blok kimliği `ad_alanı:yol` (küçük harf, rakam, _ . - /) ve özellik `ad=değer` biçimi. */
export const BLOK_KIMLIGI = /^[a-z0-9_.-]{1,32}:[a-z0-9_./-]{1,64}$/
const OZELLIK_PARCASI = /^[a-z0-9_]{1,32}$/
const GECERSIZ_AD_UYARISI = ' geçersiz palet adı atlandı (Minecraft blok kimliği biçiminde değil).'

/** Geçersiz kimlikte null; geçersiz özellikler düşürülür (yalnız biçimi uyanlar durum metnine girer). */
export function guvenliDurum(d: DurumCozumu): DurumCozumu | null {
  const k = d.durum.indexOf('[')
  const tam = k >= 0 ? d.durum.slice(0, k) : d.durum
  if (!BLOK_KIMLIGI.test(tam)) return null
  const ozellik: Record<string, string> = {}
  for (const [a, b] of Object.entries(d.ozellik)) if (OZELLIK_PARCASI.test(a) && OZELLIK_PARCASI.test(b)) ozellik[a] = b
  const oz = Object.entries(ozellik)
    .map(([a, b]) => `${a}=${b}`)
    .join(',')
  return { durum: oz ? `${tam}[${oz}]` : tam, ad: d.ad, ozellik }
}

/** Litematica/yapı paleti girdisi {Name, Properties} → durum metni. */
function paletDurumu(g: unknown): string | undefined {
  const n = nesne(g)
  if (!n || typeof n.Name !== 'string' || !n.Name) return undefined
  const oz = nesne(n.Properties)
  const ek = oz
    ? Object.entries(oz)
        .filter(([, v]) => typeof v === 'string' || typeof v === 'number')
        .map(([a, v]) => `${a}=${v}`)
        .join(',')
    : ''
  return ek ? `${n.Name}[${ek}]` : n.Name
}

// ---------------------------------------------------------------------------
// Toplayıcı ve sınırlar

export function boyutDenetle(x: unknown, y: unknown, z: unknown): { x: number; y: number; z: number } {
  const adlar: Array<[string, unknown]> = [
    ['genişlik (x)', x],
    ['yükseklik (y)', y],
    ['uzunluk (z)', z],
  ]
  for (const [ad, v] of adlar) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1) throw new Error(`Plan bozuk: ${ad} geçersiz (${String(v)}).`)
    if (v > SEMA_SINIR.enCokKenar) throw new Error(`Plan çok büyük: ${ad} ${v} blok, en çok ${SEMA_SINIR.enCokKenar} desteklenir.`)
  }
  return { x: x as number, y: y as number, z: z as number }
}

export class Toplayici {
  readonly bloklar: SemaBlok[] = []
  readonly uyarilar: string[] = []
  private readonly onbellek = new Map<string, DurumCozumu | null>()
  private readonly konum = new Map<number, number>()

  constructor(
    readonly boyut: { x: number; y: number; z: number },
    /** Aynı hücreye ikinci blok gelirse sonrakini tut (Litematica bölge çakışması). */
    private readonly tekil = false,
  ) {}

  coz(durum: string): DurumCozumu | null {
    let c = this.onbellek.get(durum)
    if (c === undefined) {
      const d = guvenliDurum(durumAyristir(durum))
      if (!d) {
        // Görev 20 A16(1): Minecraft kimliği biçiminde olmayan palet adı (istem enjeksiyonu, URL, boşluk) atlanır.
        this.gecersizAd++
        const eski = this.uyarilar.findIndex((u) => u.endsWith(GECERSIZ_AD_UYARISI))
        if (eski >= 0) this.uyarilar.splice(eski, 1)
        this.uyarilar.push(`${this.gecersizAd}${GECERSIZ_AD_UYARISI}`)
      }
      c = !d || HAVA.has(d.ad) ? null : d
      this.onbellek.set(durum, c)
    }
    return c
  }
  private gecersizAd = 0

  ekle(x: number, y: number, z: number, c: DurumCozumu | null): void {
    if (!c) return
    const blok: SemaBlok = { x, y, z, durum: c.durum, ad: c.ad }
    if (this.tekil) {
      const k = x + this.boyut.x * (z + this.boyut.z * y)
      const i = this.konum.get(k)
      if (i !== undefined) {
        this.bloklar[i] = blok
        return
      }
      this.konum.set(k, this.bloklar.length)
    }
    this.bloklar.push(blok)
    if (this.bloklar.length > SEMA_SINIR.enCokBlok)
      throw new Error(`Plan çok büyük: ${SEMA_SINIR.enCokBlok} bloktan fazla dolu blok var; desteklenmiyor.`)
  }

  uyar(m: string): void {
    if (!this.uyarilar.includes(m)) this.uyarilar.push(m)
  }
}

// ---------------------------------------------------------------------------
// NBT çözme ve biçim tanıma

export function nbtCoz(buf: Buffer): Nesne {
  let veri = buf
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    try {
      veri = zlib.gunzipSync(buf, { maxOutputLength: SEMA_ACIK_EN_COK_BAYT })
    } catch (e: any) {
      if (e?.code === 'ERR_BUFFER_TOO_LARGE' || e instanceof RangeError)
        throw new Error(`Plan açılınca çok büyük (${Math.round(SEMA_ACIK_EN_COK_BAYT / 1048576)} MB üstü); desteklenmiyor.`)
      throw new Error('Plan bozuk: gzip açılamadı.')
    }
  }
  if (veri.length < 3 || veri[0] !== 0x0a) throw new Error('Plan bozuk ya da NBT değil (kök bileşik etiket yok).')
  let ham: unknown
  try {
    ham = nbt.parseUncompressed(veri, 'big')
  } catch (e: any) {
    const m = String(e?.message ?? e)
    if (/abnormally large/.test(m)) throw new Error('Plan çok büyük: NBT dizisi 16 milyon öğeyi aşıyor; desteklenmiyor.')
    throw new Error(`Plan bozuk: NBT okunamadı (${kirp(m, 80)}).`)
  }
  let sade: unknown
  try {
    sade = nbt.simplify(ham as any)
  } catch {
    sade = undefined
  }
  const n = nesne(sade)
  if (!n) throw new Error('Plan bozuk: NBT kökü bileşik değil.')
  return n
}

export function bicimBul(k: Nesne): { bicim: SemaBicim; kok: Nesne } | null {
  if (nesne(k.Regions)) return { bicim: 'litematic', kok: k }
  const ic = nesne(k.Schematic)
  if (ic && (nesne(ic.Blocks) || ic.BlockData !== undefined || ic.Width !== undefined)) return { bicim: 'sponge', kok: ic }
  if (nesne(k.Blocks) && nesne((k.Blocks as Nesne).Palette)) return { bicim: 'sponge', kok: k }
  if (nesne(k.Palette) && Array.isArray(k.BlockData)) return { bicim: 'sponge', kok: k }
  if (Array.isArray(k.Blocks) && k.Width !== undefined) return { bicim: 'mcedit', kok: k }
  if (Array.isArray(k.size) && Array.isArray(k.blocks)) return { bicim: 'structure', kok: k }
  return null
}

// ---------------------------------------------------------------------------
// Sponge .schem v1/v2/v3

export function spongeOku(k: Nesne): Toplayici {
  const boyut = boyutDenetle(kisaU(k.Width), kisaU(k.Height), kisaU(k.Length))
  const bl = nesne(k.Blocks)
  const palet = nesne(bl ? bl.Palette : k.Palette)
  const veri = bl ? bl.Data : k.BlockData
  if (!palet || !Array.isArray(veri)) throw new Error('Plan bozuk: Sponge paleti ya da blok verisi yok.')
  const ters: string[] = []
  for (const [d, id] of Object.entries(palet)) if (typeof id === 'number' && id >= 0 && id < 1 << 20) ters[id] = d
  const t = new Toplayici(boyut)
  const { x: W, z: L } = boyut
  const hacim = W * boyut.y * L
  const n = veri.length
  let i = 0
  let tanimsiz = 0
  for (let idx = 0; idx < hacim; idx++) {
    let deger = 0
    let kayma = 0
    let b: number
    do {
      if (i >= n) throw new Error('Plan bozuk: Sponge blok verisi eksik.')
      b = (veri[i++] as number) & 0xff
      deger |= (b & 0x7f) << kayma
      kayma += 7
      if (kayma >= 35 && b & 0x80) throw new Error('Plan bozuk: geçersiz varint.')
    } while (b & 0x80)
    const d = ters[deger]
    if (d === undefined) {
      tanimsiz++
      continue
    }
    t.ekle(idx % W, Math.floor(idx / (W * L)), Math.floor(idx / W) % L, t.coz(d))
  }
  if (tanimsiz) t.uyar(`${tanimsiz} hücre palette olmayan kimlik taşıyor; atlandı.`)
  return t
}

// ---------------------------------------------------------------------------
// Litematica .litematic

interface Bolge {
  ad: string
  min: { x: number; y: number; z: number }
  boy: { x: number; y: number; z: number }
  palet: unknown[]
  durumlar: unknown[]
}

function xyz(v: unknown): { x: number; y: number; z: number } | undefined {
  const n = nesne(v)
  const x = tamsayi(n?.x)
  const y = tamsayi(n?.y)
  const z = tamsayi(n?.z)
  return x === undefined || y === undefined || z === undefined ? undefined : { x, y, z }
}

export function litematicOku(k: Nesne): Toplayici {
  const bolgeNesne = nesne(k.Regions)!
  const bolgeler: Bolge[] = []
  // Görev 20 A16(2a): bölge sayısı ve toplam hacim (Σ, hava dahil gezilen hücre) okumadan önce sınırlanır;
  // önceden 8 × 256³ hava bölgesi 33 KB dosyayla olay döngüsünü saniyelerce donduruyordu.
  const bolgeSayisi = Object.keys(bolgeNesne).length
  if (bolgeSayisi > LITEMATIC_EN_COK_BOLGE) throw new Error(`Plan çok büyük: ${bolgeSayisi} Litematica bölgesi, en çok ${LITEMATIC_EN_COK_BOLGE} bölge desteklenir.`)
  let toplamHacim = 0
  for (const [ad, r] of Object.entries(bolgeNesne)) {
    const rn = nesne(r)
    const pos = xyz(rn?.Position)
    const size = xyz(rn?.Size)
    if (!rn || !pos || !size) throw new Error(`Plan bozuk: Litematica bölgesi "${kirp(ad, 30)}" konum/boyut taşımıyor.`)
    if (!size.x || !size.y || !size.z) continue
    const boy = { x: Math.abs(size.x), y: Math.abs(size.y), z: Math.abs(size.z) }
    boyutDenetle(boy.x, boy.y, boy.z)
    toplamHacim += boy.x * boy.y * boy.z
    if (toplamHacim > SEMA_EN_COK_HACIM)
      throw new Error(`Plan çok büyük: Litematica bölgelerinin toplam hacmi ${SEMA_EN_COK_HACIM} hücreyi aşıyor; desteklenmiyor.`)
    // Negatif boyutta bölge Position'dan geriye uzanır; kap (0,0,0) en küçük köşededir.
    const min = {
      x: size.x < 0 ? pos.x + size.x + 1 : pos.x,
      y: size.y < 0 ? pos.y + size.y + 1 : pos.y,
      z: size.z < 0 ? pos.z + size.z + 1 : pos.z,
    }
    if (!Array.isArray(rn.BlockStatePalette) || !Array.isArray(rn.BlockStates))
      throw new Error(`Plan bozuk: Litematica bölgesi "${kirp(ad, 30)}" paleti ya da blok durumları yok.`)
    bolgeler.push({ ad, min, boy, palet: rn.BlockStatePalette, durumlar: rn.BlockStates })
  }
  if (!bolgeler.length) throw new Error('Plan bozuk: Litematica dosyasında dolu bölge yok.')
  const enKucuk = { x: Infinity, y: Infinity, z: Infinity }
  const enBuyuk = { x: -Infinity, y: -Infinity, z: -Infinity }
  for (const b of bolgeler)
    for (const e of ['x', 'y', 'z'] as const) {
      enKucuk[e] = Math.min(enKucuk[e], b.min[e])
      enBuyuk[e] = Math.max(enBuyuk[e], b.min[e] + b.boy[e] - 1)
    }
  const boyut = boyutDenetle(enBuyuk.x - enKucuk.x + 1, enBuyuk.y - enKucuk.y + 1, enBuyuk.z - enKucuk.z + 1)
  const t = new Toplayici(boyut, bolgeler.length > 1)
  if (bolgeler.length > 1) t.uyar(`${bolgeler.length} Litematica bölgesi birleştirildi.`)
  for (const b of bolgeler) {
    const palet = b.palet.map((g) => paletDurumu(g))
    if (!palet.length) throw new Error(`Plan bozuk: Litematica bölgesi "${kirp(b.ad, 30)}" paleti boş.`)
    // LitematicaBitArray: değerler sıkı paketli, iki long arasında bölünebilir. long = [üst, alt] int32.
    const bit = Math.max(2, 32 - Math.clz32(palet.length - 1))
    const maske = bit >= 32 ? 0xffffffff : (1 << bit) - 1
    const kelime = new Uint32Array(b.durumlar.length * 2 + 1)
    for (let j = 0; j < b.durumlar.length; j++) {
      const l = b.durumlar[j]
      if (!Array.isArray(l) || l.length !== 2) throw new Error('Plan bozuk: Litematica blok durumları long dizisi değil.')
      kelime[2 * j] = (l[1] as number) >>> 0
      kelime[2 * j + 1] = (l[0] as number) >>> 0
    }
    const { x: ax, y: ay, z: az } = b.boy
    const hacim = ax * ay * az
    if (b.durumlar.length * 64 < hacim * bit) throw new Error('Plan bozuk: Litematica blok durumları eksik.')
    let tanimsiz = 0
    for (let idx = 0; idx < hacim; idx++) {
      const p = idx * bit
      const w = Math.floor(p / 32)
      const o = p % 32
      let v = kelime[w]! >>> o
      if (o + bit > 32) v |= kelime[w + 1]! << (32 - o)
      v = (v & maske) >>> 0
      const d = palet[v]
      if (d === undefined) {
        tanimsiz++
        continue
      }
      const x = idx % ax
      const z = Math.floor(idx / ax) % az
      const y = Math.floor(idx / (ax * az))
      t.ekle(b.min.x - enKucuk.x + x, b.min.y - enKucuk.y + y, b.min.z - enKucuk.z + z, t.coz(d))
    }
    if (tanimsiz) t.uyar(`${tanimsiz} hücre Litematica paletinde yok; atlandı.`)
  }
  return t
}

// ---------------------------------------------------------------------------
// Vanilla yapı .nbt

export function yapiOku(k: Nesne): Toplayici {
  const size = k.size as unknown[]
  const boyut = boyutDenetle(size[0], size[1], size[2])
  let palet: unknown[] | undefined = Array.isArray(k.palette) ? k.palette : undefined
  const t = new Toplayici(boyut)
  if (!palet && Array.isArray(k.palettes) && Array.isArray(k.palettes[0])) {
    palet = k.palettes[0] as unknown[]
    if (k.palettes.length > 1) t.uyar(`Yapıda ${k.palettes.length} palet var; ilki kullanıldı.`)
  }
  if (!palet) throw new Error('Plan bozuk: yapı dosyasında palet yok.')
  const durumlar = palet.map((g) => paletDurumu(g))
  let disarida = 0
  for (const g of k.blocks as unknown[]) {
    const b = nesne(g)
    const pos = Array.isArray(b?.pos) ? (b!.pos as unknown[]) : undefined
    const st = tamsayi(b?.state)
    const [x, y, z] = (pos ?? []).map((v) => tamsayi(v))
    if (st === undefined || x === undefined || y === undefined || z === undefined)
      throw new Error('Plan bozuk: yapı bloğu pos/state taşımıyor.')
    const d = durumlar[st]
    if (d === undefined || x < 0 || y < 0 || z < 0 || x >= boyut.x || y >= boyut.y || z >= boyut.z) {
      disarida++
      continue
    }
    t.ekle(x, y, z, t.coz(d))
  }
  if (disarida) t.uyar(`${disarida} yapı bloğu sınır/palet dışında; atlandı.`)
  return t
}

// ---------------------------------------------------------------------------
// MCEdit/Schematica .schematic (sayısal eski kimlikler; kısmi destek)
