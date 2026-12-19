// Görev 11 md. 2: plandan inşada eksik malzeme seçenekleri. Her eksik için (a) üretim yolu (bot becerileriyle
// üretilebilir mi) ve (b) eşdeğer blokla değiştirme önerisi. schematic_build aracının `substitute` parametresi yalnız bu
// tablodaki eşdeğerlere ya da envanterde olan, değerli olmayan bloklara izin verir (rastgele değerli blok yok).
import type { Malzeme } from './schematic.js'

export const AGAC_TURLERI = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak', 'crimson', 'warped'] as const
const AGAC = AGAC_TURLERI.join('|')
const RENKLER = 'white|orange|magenta|light_blue|yellow|lime|pink|gray|light_gray|cyan|purple|blue|brown|green|red|black'
/** Tahtadan yapılan, ağaç türü değişince eşdeğer sayılan ekler. */
const TAHTA_EKLERI = 'planks|stairs|slab|fence|fence_gate|door|trapdoor|pressure_plate|button|sign'

/** Ad normalleştirme: kırp, küçük harf, `minecraft:` öneki at. Geçersiz ad → ''. */
export function blokAdi(s: unknown): string {
  if (typeof s !== 'string') return ''
  const t = s.trim().toLowerCase().replace(/^minecraft:/, '')
  return /^[a-z0-9_]{2,64}$/.test(t) ? t : ''
}

/** Kod düzeyinde yasak: değerli, tehlikeli ya da yaratıcı/teknik bloklar envanterde olsa da ikame edilemez. */
const DEGERLI =
  /(?:diamond|emerald|gold|netherite|ancient_debris|beacon|iron_block|lapis_block|redstone_block|amethyst_block|shulker|tnt|spawner|command|bedrock|barrier|structure|jigsaw|dragon|end_portal|end_gateway|nether_star|conduit|elytra|lava|water|_ingot|^raw_|enchant|anvil|respawn_anchor|lodestone|heavy_core|trial_spawner|vault)/
export function degerliMi(item: string): boolean {
  return DEGERLI.test(item)
}

/** Eşdeğer ailesi anahtarı: aynı anahtar = birbirinin yerine konabilir. Aile yoksa null. */
function aile(item: string): string | null {
  // Kütük/odun: soyulmuş ya da değil, log/wood/stem/hyphae, her ağaç türü (+ planks: hepsi ucuz tahta blok)
  if (new RegExp(`^(?:stripped_)?(?:${AGAC})_(?:log|wood|stem|hyphae)$`).test(item)) return 'odun'
  if (new RegExp(`^(?:${AGAC}|bamboo)_planks$`).test(item)) return 'odun'
  let m = item.match(new RegExp(`^(?:${AGAC}|bamboo)_(${TAHTA_EKLERI})$`))
  if (m) return `tahta_${m[1]}`
  // Cam blok ve cam panel pencerede birbirinin yerine geçer (ikisi de ucuz).
  if (/^(?:glass|tinted_glass|[a-z_]+_stained_glass|glass_pane|[a-z_]+_stained_glass_pane)$/.test(item)) return 'cam'
  if (
    /^(?:stone|cobblestone|mossy_cobblestone|stone_bricks|mossy_stone_bricks|cracked_stone_bricks|chiseled_stone_bricks|smooth_stone|andesite|polished_andesite|diorite|polished_diorite|granite|polished_granite|cobbled_deepslate|deepslate|polished_deepslate|deepslate_bricks|tuff)$/.test(
      item,
    )
  )
    return 'tas'
  m = item.match(
    /^(?:stone|cobblestone|mossy_cobblestone|stone_brick|mossy_stone_brick|smooth_stone|andesite|polished_andesite|diorite|polished_diorite|granite|polished_granite|cobbled_deepslate|polished_deepslate|deepslate_brick)_(stairs|slab|wall)$/,
  )
  if (m) return `tas_${m[1]}`
  if (/^(?:sandstone|cut_sandstone|chiseled_sandstone|smooth_sandstone)$/.test(item)) return 'kumtasi'
  if (/^(?:dirt|grass_block|dirt_path|coarse_dirt|rooted_dirt|podzol|farmland|mycelium)$/.test(item)) return 'toprak'
  m = item.match(new RegExp(`^(?:${RENKLER})_(wool|carpet|bed|concrete|terracotta|glazed_terracotta)$`))
  if (m) return `renk_${m[1]}`
  if (item === 'terracotta') return 'renk_terracotta'
  if (/^(?:torch|lantern|soul_torch|soul_lantern)$/.test(item)) return 'isik'
  return null
}

/** a yerine b konabilir mi (yalnız eşdeğer tablosu; envanter kuralı ikameIzni'nde). */
export function esdegerMi(a: string, b: string): boolean {
  if (!a || !b || a === b) return false
  const k = aile(a)
  return k !== null && k === aile(b)
}

/** Tablodaki en doğal eşdeğer (envanterde olan önce). Haiku'ya öneri olarak gösterilir. */
export function esdegerOnerisi(item: string, envanter: { name: string; count: number }[] = []): { item: string; envanterde: number }[] {
  const aday: string[] = []
  const soy = item.match(new RegExp(`^stripped_(${AGAC})_(log|wood|stem|hyphae)$`))
  if (soy) aday.push(`${soy[1]}_${soy[2]}`)
  const odun = item.match(new RegExp(`^(${AGAC})_(wood|hyphae)$`))
  if (odun) aday.push(`${odun[1]}_${odun[2] === 'wood' ? 'log' : 'stem'}`)
  if (/stained_glass_pane$/.test(item)) aday.push('glass_pane')
  else if (/stained_glass$|^tinted_glass$/.test(item)) aday.push('glass')
  if (item === 'glass') aday.push('glass_pane')
  if (item === 'glass_pane') aday.push('glass')
  if (/^(?:mossy_cobblestone|stone_bricks|mossy_stone_bricks|cracked_stone_bricks|chiseled_stone_bricks|smooth_stone|stone)$/.test(item)) aday.push('cobblestone')
  if (/^(?:lantern|soul_lantern|soul_torch)$/.test(item)) aday.push('torch')
  // Envanterde olan aile üyeleri (çoktan aza)
  const env = envanter
    .map((e) => ({ item: blokAdi(e.name), envanterde: e.count }))
    .filter((e) => e.item && e.envanterde > 0 && esdegerMi(item, e.item) && !degerliMi(e.item))
    .sort((a, b) => b.envanterde - a.envanterde)
  const sayi = (ad: string) => envanter.filter((e) => blokAdi(e.name) === ad).reduce((t, e) => t + e.count, 0)
  const out: { item: string; envanterde: number }[] = []
  for (const e of env) if (!out.some((o) => o.item === e.item)) out.push(e)
  for (const a of aday) if (!out.some((o) => o.item === a) && esdegerMi(item, a)) out.push({ item: a, envanterde: sayi(a) })
  // Envanterdekiler önce, sonra tablo önerisi
  return out.sort((a, b) => (b.envanterde > 0 ? 1 : 0) - (a.envanterde > 0 ? 1 : 0)).slice(0, 2)
}

/** Bot becerileriyle üretim yolu: { uretilir, yol }. Bilinmiyorsa null. */
export function uretimYolu(item: string): { uretilir: boolean; yol: string } | null {
  let m = item.match(new RegExp(`^stripped_(${AGAC})_(log|wood|stem|hyphae)$`))
  if (m) return { uretilir: false, yol: `${m[1]}_${m[2]} balta ile soyulur ama botta soyma becerisi yok` }
  m = item.match(new RegExp(`^(${AGAC})_(wood|hyphae)$`))
  if (m) return { uretilir: true, yol: `4 ${m[1]}_${m[2] === 'wood' ? 'log' : 'stem'} → 3 (crafting.craft)` }
  m = item.match(new RegExp(`^(${AGAC}|bamboo)_planks$`))
  if (m) return { uretilir: true, yol: `${m[1] === 'bamboo' ? 'bamboo_block' : `${m[1]}_log`} → planks (crafting.craft)` }
  m = item.match(new RegExp(`^(${AGAC}|bamboo)_(${TAHTA_EKLERI})$`))
  if (m) return { uretilir: true, yol: `${m[1]}_planks'tan (crafting.craft)` }
  if (item === 'glass') return { uretilir: true, yol: 'sand eritilir (processing.smelt, yakıt gerekir)' }
  if (item === 'glass_pane') return { uretilir: true, yol: '6 glass → 16 (crafting.craft)' }
  if (/stained_glass/.test(item)) return { uretilir: false, yol: 'boya gerekir' }
  if (item === 'stone') return { uretilir: true, yol: 'cobblestone eritilir (processing.smelt)' }
  if (item === 'smooth_stone') return { uretilir: true, yol: 'stone eritilir (processing.smelt)' }
  if (item === 'stone_bricks') return { uretilir: true, yol: '4 stone → 4 (crafting.craft)' }
  if (/^(?:cobblestone|stone|stone_brick|mossy_cobblestone|sandstone)_(?:stairs|slab|wall)$/.test(item))
    return { uretilir: true, yol: 'ana bloktan (crafting.craft)' }
  if (item === 'bricks') return { uretilir: true, yol: 'clay_ball eritilip brick, 4 brick → 1 (crafting.craft)' }
  if (item === 'terracotta') return { uretilir: true, yol: 'clay eritilir (processing.smelt)' }
  if (/^(?:stick|crafting_table|chest|ladder|torch|furnace|barrel|lantern)$/.test(item)) return { uretilir: true, yol: 'crafting.craft' }
  if (/^(?:cobblestone|dirt|sand|gravel)$/.test(item)) return { uretilir: true, yol: 'kazılarak toplanır' }
  if (new RegExp(`^(?:${AGAC})_(?:log|stem)$`).test(item)) return { uretilir: true, yol: 'ağaç kesilir (resource.harvest_connected_tree)' }
  return null
}

/** Eksik listesi → Haiku'ya kısa seçenek metni (≤ enCokKarakter). Eksik yoksa ''. */
export function eksikSecenekleri(eks: Malzeme[], envanter: { name: string; count: number }[] = [], enCok = 6, enCokKarakter = 520): string {
  if (!eks.length) return ''
  const satir: string[] = []
  const ornek: Record<string, string> = {}
  for (const e of eks.slice(0, enCok)) {
    const u = uretimYolu(e.item)
    const es = esdegerOnerisi(e.item, envanter)
    const p: string[] = []
    if (u) p.push(u.uretilir ? `üret: ${u.yol}` : `üretilemez (${u.yol})`)
    else p.push('üretim yolu bilinmiyor (knowledge_obtain)')
    if (es.length) {
      p.push(`yerine ${es.map((x) => `${x.item}${x.envanterde ? ` (envanterde ${x.envanterde})` : ''}`).join(' ya da ')}`)
      if (Object.keys(ornek).length < 2) ornek[e.item] = es[0]!.item
    }
    satir.push(`${e.adet} ${e.item}: ${p.join('; ')}`)
  }
  let m = `Eksikler için seçenek: ${satir.join(' | ')}${eks.length > enCok ? ` (+${eks.length - enCok} tür)` : ''}.`
  const ilk = Object.entries(ornek)[0]
  m += ilk
    ? ` Arkadaşa sor: "eksikleri üreteyim mi, yoksa ${ilk[0]} yerine ${ilk[1]} mi koyayım?"; ikame seçilirse schematic_build aracına substitute ${JSON.stringify(ornek)} ver.`
    : ' Üretilemeyeni arkadaşa sor (getirsin mi, atlansın mı).'
  return m.length > enCokKarakter ? m.slice(0, enCokKarakter - 1) + '…' : m
}

/** Envanterde olsa da yerleştirilemeyen (blok olmayan) sık eşyalar. */
const BLOK_DEGIL =
  /(?:_sword|_pickaxe|_axe|_shovel|_hoe|_helmet|_chestplate|_leggings|_boots|_nugget|bucket|arrow|^bow$|^stick$|^string$|^bread$|^apple$|beef|porkchop|chicken|mutton|^cod$|^salmon$|potato|carrot|^coal$|charcoal|^flint$|^bone$|^feather$|^leather$|_dye$|^paper$|^book$)/

export interface IkameKarari {
  kabul: Record<string, string>
  red: { kaynak: string; hedef: string; neden: string }[]
}

/**
 * `degistir` tablosu denetimi: kaynak ve hedef geçerli blok adı; hedef değerli değil; hedef eşdeğer tablosunda
 * ya da envanterde. En çok 16 kural.
 */
export function ikameDenetle(tablo: unknown, envanter: { name: string; count: number }[] = []): IkameKarari {
  const r: IkameKarari = { kabul: {}, red: [] }
  if (!tablo || typeof tablo !== 'object' || Array.isArray(tablo)) return r
  const env = new Set(envanter.filter((e) => e.count > 0).map((e) => blokAdi(e.name)))
  for (const [k0, v0] of Object.entries(tablo as Record<string, unknown>).slice(0, 16)) {
    const k = blokAdi(k0)
    const v = blokAdi(v0)
    if (!k || !v) r.red.push({ kaynak: String(k0).slice(0, 40), hedef: String(v0).slice(0, 40), neden: 'gecersiz_ad' })
    else if (k === v) continue
    else if (degerliMi(v)) r.red.push({ kaynak: k, hedef: v, neden: 'degerli' })
    else if (BLOK_DEGIL.test(v)) r.red.push({ kaynak: k, hedef: v, neden: 'blok_degil' })
    else if (esdegerMi(k, v) || env.has(v)) r.kabul[k] = v
    else r.red.push({ kaynak: k, hedef: v, neden: 'esdeger_degil' })
  }
  return r
}
