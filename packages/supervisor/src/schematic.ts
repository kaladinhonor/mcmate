// Görev 8 md. 4: indirilen yapı planını okuma, malzeme listesi ve yerleşim sırası.
// Biçimler: Sponge .schem (v1/v2/v3), Litematica .litematic, vanilla yapı .nbt, MCEdit/Schematica .schematic.
// Yalnız NBT ayrıştırılır; dosya hiçbir şekilde çalıştırılmaz. Sınır aşımı ya da bozuk dosya → Türkçe Error.
// prismarine-nbt (resmi PrismarineJS, sürüm sabit) yalnız NBT ayrıştırıcı olarak kullanılır; gzip'i burada,
// açılmış boyut sınırıyla açarız (sıkıştırma bombası süpervizörü düşürmesin).
import fs from 'node:fs/promises'
import path from 'node:path'
import { type SemaBlok, type Sema, SEMA_SINIR, SEMA_UZANTILARI, UZANTI_BICIM, BICIM_ADI, YONELIM_UYARISI, CIFT_BASAMAK_UYARISI, SAKSI_UYARISI, kirp, durumAyristir, nbtCoz, bicimBul, spongeOku, litematicOku, yapiOku } from './schematic/formats.js'
import { mceditOku } from './schematic/legacy.js'

export { SEMA_KOKU, type SemaBicim, type SemaBlok, type Sema, SEMA_SINIR, SEMA_ACIK_EN_COK_BAYT, SEMA_UZANTILARI, BICIM_ADI, YONELIM_UYARISI, type DurumCozumu, durumAyristir } from './schematic/formats.js'

/** Biçimi uzantı + NBT yapısından tanır; bozuk/sınır aşımı → anlaşılır Türkçe Error. */
export async function semaOku(buf: Buffer, dosyaAdi: string): Promise<Sema> {
  if (!Buffer.isBuffer(buf)) throw new Error('Plan verisi Buffer değil.')
  if (buf.length > SEMA_SINIR.enCokDosyaBayt)
    throw new Error(`Plan dosyası çok büyük: ${(buf.length / 1048576).toFixed(1)} MB, en çok ${SEMA_SINIR.enCokDosyaBayt / 1048576} MB.`)
  if (buf.length === 0) throw new Error('Plan dosyası boş.')
  const uz = path.extname(String(dosyaAdi)).toLowerCase()
  if (!(SEMA_UZANTILARI as readonly string[]).includes(uz))
    throw new Error(`Desteklenmeyen uzantı "${uz || '(yok)'}": yalnız ${SEMA_UZANTILARI.join(', ')}.`)
  const kok = nbtCoz(buf)
  const b = bicimBul(kok)
  if (!b) throw new Error('Tanınmayan yapı planı biçimi (Sponge/Litematica/yapı .nbt/MCEdit değil).')
  const t =
    b.bicim === 'sponge' ? spongeOku(b.kok) : b.bicim === 'litematic' ? litematicOku(b.kok) : b.bicim === 'structure' ? yapiOku(b.kok) : mceditOku(b.kok)
  if (UZANTI_BICIM[uz] !== b.bicim && !(uz === '.schematic' && b.bicim === 'sponge'))
    t.uyarilar.unshift(`Uzantı ${uz} ama içerik ${BICIM_ADI[b.bicim]}; içeriğe göre okundu.`)
  if (!t.bloklar.length) throw new Error('Plan boş: hava dışında blok yok.')
  const s: Sema = { bicim: b.bicim, boyut: t.boyut, bloklar: t.bloklar, uyarilar: t.uyarilar }
  insaUyarilariEkle(s)
  return s
}

function icinde(kok: string, yol: string): boolean {
  const r = path.relative(kok, yol)
  return !!r && !r.startsWith('..') && !path.isAbsolute(r)
}

/** Göreli adı kök içindeki gerçek yola çevirir; kaçış, mutlak yol, izinsiz uzantı ve kök dışı bağlantı → Error. */
export async function semaYolu(kok: string, goreliAd: string): Promise<string> {
  if (typeof goreliAd !== 'string' || !goreliAd.trim()) throw new Error('Dosya adı boş.')
  const ad = goreliAd.trim()
  if (ad.includes('\0') || ad.length > 260) throw new Error('Geçersiz dosya adı.')
  if (path.isAbsolute(ad) || path.win32.isAbsolute(ad) || path.posix.isAbsolute(ad) || ad.includes(':'))
    throw new Error('Mutlak yol yasak: indirilenler klasörüne göre göreli ad ver (ör. ev.schem).')
  if (ad.split(/[\\/]+/).some((p) => p === '..')) throw new Error('Üst klasöre çıkış (..) yasak.')
  const uz = path.extname(ad).toLowerCase()
  if (!(SEMA_UZANTILARI as readonly string[]).includes(uz))
    throw new Error(`İzinsiz uzantı "${uz || '(yok)'}": yalnız ${SEMA_UZANTILARI.join(', ')} okunur.`)
  const kokTam = path.resolve(kok)
  // 'alt\\ev.schem' is a sub-folder on every platform (POSIX path.resolve would read '\\' as a file-name character).
  const tam = path.resolve(kokTam, path.sep === '/' ? ad.replace(/\\/g, '/') : ad)
  if (!icinde(kokTam, tam)) throw new Error('Dosya indirilenler klasörünün dışında.')
  let gercekKok: string
  let gercek: string
  try {
    gercekKok = await fs.realpath(kokTam)
    gercek = await fs.realpath(tam)
  } catch (e: any) {
    if (e?.code === 'ENOENT') throw new Error(`Dosya bulunamadı: ${kirp(ad, 80)} (indirilenler klasöründe yok).`)
    throw new Error(`Dosyaya erişilemedi: ${kirp(ad, 80)}.`)
  }
  if (!icinde(gercekKok, gercek)) throw new Error('Dosya bağlantısı indirilenler klasörünün dışına çıkıyor.')
  return gercek
}

/** Kök içindeki planı okur. Kök dışına çıkış (.., mutlak yol) → Error; yalnız .schem/.schematic/.litematic/.nbt. */
export async function semaDosyaOku(kok: string, goreliAd: string): Promise<Sema> {
  const yol = await semaYolu(kok, goreliAd)
  const st = await fs.stat(yol)
  if (!st.isFile()) throw new Error('Plan yolu bir dosya değil.')
  if (st.size > SEMA_SINIR.enCokDosyaBayt)
    throw new Error(`Plan dosyası çok büyük: ${(st.size / 1048576).toFixed(1)} MB, en çok ${SEMA_SINIR.enCokDosyaBayt / 1048576} MB.`)
  return semaOku(await fs.readFile(yol), yol)
}

// ---------------------------------------------------------------------------
// Malzeme eşlemesi (blok durumu → eşya)

export interface Malzeme {
  item: string
  adet: number
}

export type EsyaKarari =
  | { tur: 'esya'; esyalar: Malzeme[]; yerlestir: string; topraga?: boolean }
  | { tur: 'atla'; neden: string }
  | { tur: 'sayma' }

const ATLA: Record<string, string> = {
  air: 'hava',
  cave_air: 'hava',
  void_air: 'hava',
  structure_void: 'yapı boşluğu',
  barrier: 'yaratıcı mod bloğu',
  light: 'yaratıcı mod bloğu',
  structure_block: 'yaratıcı mod bloğu',
  jigsaw: 'yaratıcı mod bloğu',
  command_block: 'yaratıcı mod bloğu',
  chain_command_block: 'yaratıcı mod bloğu',
  repeating_command_block: 'yaratıcı mod bloğu',
  water: 'sıvı, kovayla ayrıca konur',
  lava: 'sıvı, kovayla ayrıca konur',
  bubble_column: 'kabarcık sütunu',
  fire: 'ateş',
  soul_fire: 'ateş',
  piston_head: 'piston parçası',
  moving_piston: 'piston parçası',
  nether_portal: 'portal',
  end_portal: 'portal',
  end_gateway: 'portal',
}

const OZEL_ESYA: Record<string, string> = {
  redstone_wire: 'redstone',
  tripwire: 'string',
  wheat: 'wheat_seeds',
  carrots: 'carrot',
  potatoes: 'potato',
  beetroots: 'beetroot_seeds',
  cocoa: 'cocoa_beans',
  sweet_berry_bush: 'sweet_berries',
  melon_stem: 'melon_seeds',
  attached_melon_stem: 'melon_seeds',
  pumpkin_stem: 'pumpkin_seeds',
  attached_pumpkin_stem: 'pumpkin_seeds',
  cave_vines: 'glow_berries',
  cave_vines_plant: 'glow_berries',
  torchflower_crop: 'torchflower_seeds',
  pitcher_crop: 'pitcher_pod',
  kelp_plant: 'kelp',
  twisting_vines_plant: 'twisting_vines',
  weeping_vines_plant: 'weeping_vines',
  bamboo_sapling: 'bamboo',
  tall_seagrass: 'seagrass',
  big_dripleaf_stem: 'big_dripleaf',
  water_cauldron: 'cauldron',
  lava_cauldron: 'cauldron',
  powder_snow_cauldron: 'cauldron',
  grass: 'short_grass',
}
const TOPRAK = new Set(['grass_block', 'farmland', 'dirt_path'])
const SAKSI_OZEL: Record<string, string> = { azalea_bush: 'azalea', flowering_azalea_bush: 'flowering_azalea' }

/** Tek blok için karar: hangi eşya(lar) kaç adet, atlanır mı, sayılmaz mı (kapı üstü, yatak başı). */
export function esyaKarari(ad: string, ozellik: Record<string, string> = {}): EsyaKarari {
  // Görev 20 A16(2b): düz nesne tablolarında yalnız kendi anahtarı (constructor/__proto__ prototipten gelmesin).
  const neden = Object.hasOwn(ATLA, ad) ? ATLA[ad] : undefined
  if (neden) return { tur: 'atla', neden }
  if (ozellik.half === 'upper' || ozellik.part === 'head') return { tur: 'sayma' }
  if (ad.startsWith('potted_')) {
    const bitki = (Object.hasOwn(SAKSI_OZEL, ad.slice(7)) ? SAKSI_OZEL[ad.slice(7)] : undefined) ?? ad.slice(7)
    return { tur: 'esya', esyalar: [{ item: 'flower_pot', adet: 1 }, { item: bitki, adet: 1 }], yerlestir: 'flower_pot' }
  }
  const mum = /^(.*_)?candle_cake$/.exec(ad)
  if (mum) return { tur: 'esya', esyalar: [{ item: 'cake', adet: 1 }, { item: `${mum[1] ?? ''}candle`, adet: 1 }], yerlestir: 'cake' }
  if (TOPRAK.has(ad)) return { tur: 'esya', esyalar: [{ item: 'dirt', adet: 1 }], yerlestir: 'dirt', topraga: true }
  const item = ((Object.hasOwn(OZEL_ESYA, ad) ? OZEL_ESYA[ad] : undefined) ?? ad)
    .replace(/(^|_)wall_torch$/, '$1torch')
    .replace(/_wall_hanging_sign$/, '_hanging_sign')
    .replace(/_wall_sign$/, '_sign')
    .replace(/_wall_banner$/, '_banner')
    .replace(/_wall_skull$/, '_skull')
    .replace(/_wall_head$/, '_head')
    .replace(/_wall_fan$/, '_fan')
  let adet = 1
  if (item.endsWith('_slab') && ozellik.type === 'double') adet = 2
  const cok = Number(ozellik.candles ?? ozellik.pickles ?? ozellik.eggs ?? ozellik.flower_amount ?? ozellik.segment_amount)
  if (Number.isInteger(cok) && cok > 1 && cok <= 4) adet = cok
  return { tur: 'esya', esyalar: [{ item, adet }], yerlestir: item }
}

function kararlayici(): (b: SemaBlok) => EsyaKarari {
  const onbellek = new Map<string, EsyaKarari>()
  return (b) => {
    let k = onbellek.get(b.durum)
    if (!k) {
      k = esyaKarari(b.ad, durumAyristir(b.durum).ozellik)
      onbellek.set(b.durum, k)
    }
    return k
  }
}

/** Malzeme listesi (çoktan aza), atlananlar (nedenli) ve eşleme uyarıları. */
export function malzemeListesi(s: Sema): {
  malzeme: Malzeme[]
  atlanan: { ad: string; adet: number; neden: string }[]
  uyarilar: string[]
} {
  const karar = kararlayici()
  const say = new Map<string, number>()
  const atla = new Map<string, { adet: number; neden: string }>()
  const topraga = new Set<string>()
  for (const b of s.bloklar) {
    const k = karar(b)
    if (k.tur === 'atla') {
      const a = atla.get(b.ad)
      if (a) a.adet++
      else atla.set(b.ad, { adet: 1, neden: k.neden })
    } else if (k.tur === 'esya') {
      for (const e of k.esyalar) say.set(e.item, (say.get(e.item) ?? 0) + e.adet)
      if (k.topraga) topraga.add(b.ad)
    }
  }
  const malzeme = [...say].map(([item, adet]) => ({ item, adet })).sort((a, b) => b.adet - a.adet || a.item.localeCompare(b.item))
  const atlanan = [...atla].map(([ad, v]) => ({ ad, ...v })).sort((a, b) => b.adet - a.adet || a.ad.localeCompare(b.ad))
  const uyarilar = topraga.size ? [`${[...topraga].join('/')} toprak (dirt) olarak sayıldı (ipeksi dokunuş olmadan alınamaz).`] : []
  return { malzeme, atlanan, uyarilar }
}

// ---------------------------------------------------------------------------
// Yerleşim

export interface Yerlesim {
  item: string
  x: number
  y: number
  z: number
}

/** Bir yanına/altına tutunmak zorunda olan bloklar: aynı katmanda tam bloklardan sonra konur. */
const DESTEK =
  /(?:torch|_door$|_trapdoor$|^ladder$|_sign$|carpet$|_button$|^lever$|_pressure_plate$|_bed$|rail$|^redstone$|^repeater$|^comparator$|^tripwire_hook$|^string$|_banner$|(?<!sea_)lantern$|_sapling$|^(?:dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|wither_rose|sunflower|lilac|rose_bush|peony|short_grass|tall_grass|fern|large_fern|dead_bush|sugar_cane|cactus|bamboo|lily_pad|vine|kelp|seagrass|sea_pickle|cocoa_beans|sweet_berries|glow_berries|snow|bell|chain|flower_pot|cake|scaffolding|pink_petals|torchflower|wildflowers|leaf_litter|azalea|flowering_azalea|spore_blossom|hanging_roots|glow_lichen|sculk_vein|pointed_dripstone|small_dripleaf|big_dripleaf)$|_tulip$|_mushroom$|_seeds$|^carrot$|^potato$|_head$|_skull$|candle$|_fan$|_coral$|_pod$|_roots$|_fungus$|_vines$)/

export function destekIster(item: string): boolean {
  return DESTEK.test(item)
}

const YONELIM_OZ = ['facing', 'axis', 'rotation', 'face', 'hinge', 'attachment', 'orientation']

/** Sema.uyarilar'a inşa uyarılarını (yönelim kaybı, çift basamak, saksı içeriği) bir kez ekler. */
export function insaUyarilariEkle(s: Sema): void {
  let yonelim = false
  let cift = false
  let saksi = false
  const gorulen = new Set<string>()
  for (const b of s.bloklar) {
    if (gorulen.has(b.durum)) continue
    gorulen.add(b.durum)
    const oz = durumAyristir(b.durum).ozellik
    if (YONELIM_OZ.some((k) => k in oz) || oz.half === 'top' || oz.type === 'top') yonelim = true
    if (b.ad.endsWith('_slab') && oz.type === 'double') cift = true
    if (b.ad.startsWith('potted_')) saksi = true
  }
  const ekle = (m: string) => {
    if (!s.uyarilar.includes(m)) s.uyarilar.push(m)
  }
  if (yonelim) ekle(YONELIM_UYARISI)
  if (cift) ekle(CIFT_BASAMAK_UYARISI)
  if (saksi) ekle(SAKSI_UYARISI)
}

/**
 * Mutlak yerleşim listesi: y artan; aynı katmanda önce tam bloklar, sonra destek isteyenler; katman içinde
 * z artan, x yılan düzeninde. Yalnız yerleştirilebilir bloklar (atlanan/kapı üstü/yatak başı çıkmaz).
 * item = malzeme eşlemesindeki eşya adı (minecraft: öneki yok).
 */
export function yerlesimler(s: Sema, koken: { x: number; y: number; z: number }): Yerlesim[] {
  insaUyarilariEkle(s)
  const karar = kararlayici()
  const liste: Array<{ b: SemaBlok; item: string; grup: number }> = []
  for (const b of s.bloklar) {
    const k = karar(b)
    if (k.tur !== 'esya') continue
    liste.push({ b, item: k.yerlestir, grup: destekIster(k.yerlestir) ? 1 : 0 })
  }
  liste.sort((p, q) => p.b.y - q.b.y || p.grup - q.grup || p.b.z - q.b.z || (p.b.z % 2 ? q.b.x - p.b.x : p.b.x - q.b.x))
  return liste.map(({ b, item }) => ({ item, x: koken.x + b.x, y: koken.y + b.y, z: koken.z + b.z }))
}

export function parcala<T>(dizi: T[], enCok: number): T[][] {
  const n = Math.max(1, Math.floor(enCok) || 1)
  const out: T[][] = []
  for (let i = 0; i < dizi.length; i += n) out.push(dizi.slice(i, i + n))
  return out
}

// ---------------------------------------------------------------------------
// Özet

function envanterHaritasi(envanter: { name: string; count: number }[]): Map<string, number> {
  const m = new Map<string, number>()
  for (const e of envanter) {
    if (!e || typeof e.name !== 'string') continue
    const ad = e.name.replace(/^minecraft:/, '')
    m.set(ad, (m.get(ad) ?? 0) + (Number(e.count) || 0))
  }
  return m
}

/** Eksik malzemeler (envanterdekinden fazla gereken kısım). */
export function eksikler(malzeme: Malzeme[], envanter: { name: string; count: number }[]): Malzeme[] {
  const var_ = envanterHaritasi(envanter)
  return malzeme
    .map((m) => ({ item: m.item, adet: m.adet - (var_.get(m.item) ?? 0) }))
    .filter((m) => m.adet > 0)
}

/** "12 oak_planks, 4 glass (+3 tür)": en çok enCok kalem, bütçe aşılırsa kalanı sayı olarak. */
function liste(m: Malzeme[], butce: number, enCok = 15): string {
  let s = ''
  let i = 0
  for (; i < Math.min(m.length, enCok); i++) {
    const p = `${i ? ', ' : ''}${m[i]!.adet} ${m[i]!.item}`
    if (s.length + p.length > butce - 12) break
    s += p
  }
  return i < m.length ? `${s} (+${m.length - i} tür)` : s
}

/** ≤ 700 karakter Türkçe özet: biçim, boyut, blok sayısı, ilk ~15 malzeme, envanterle eksikler, uyarılar. */
export function semaOzeti(s: Sema, dosya: string, envanter?: { name: string; count: number }[]): string {
  const { malzeme, atlanan, uyarilar } = malzemeListesi(s)
  const toplam = malzeme.reduce((t, m) => t + m.adet, 0)
  const parcalar: string[] = [
    `Plan ${kirp(dosya, 60)} (${BICIM_ADI[s.bicim]}): boyut ${s.boyut.x}×${s.boyut.y}×${s.boyut.z} (x×y×z), ${s.bloklar.length} blok, ${toplam} eşya.`,
    `Malzeme: ${liste(malzeme, 280)}.`,
  ]
  if (envanter) {
    const eks = eksikler(malzeme, envanter)
    parcalar.push(eks.length ? `Eksik (envantere göre): ${liste(eks, 170, 10)}.` : 'Envanter yeterli.')
  }
  if (atlanan.length) parcalar.push(`Atlanan: ${atlanan.slice(0, 4).map((a) => `${a.ad} ${a.adet} (${a.neden})`).join(', ')}.`)
  const tum = [...uyarilar, ...s.uyarilar]
  if (tum.length) parcalar.push(`Uyarı: ${tum.join(' ')}`)
  return kirp(parcalar.join(' '), 700)
}
