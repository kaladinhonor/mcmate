// Eski MCEdit .schematic okuyucusu: sayısal blok kimliği/veri değeri → modern blok adı tabloları (schematic.ts'ten bölündü).
import { type Nesne, nesne, kisaU, kirp, boyutDenetle, Toplayici } from './formats.js'

const RENK = 'white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black'.split(' ')
const AGAC = 'oak spruce birch jungle acacia dark_oak'.split(' ')
const TAS_BASAMAK = 'smooth_stone sandstone oak cobblestone brick stone_brick nether_brick quartz'.split(' ')
const sec = (liste: string[], d: number, son = ''): string | undefined => (liste[d] === undefined ? undefined : liste[d] + son)
const yari = (d: number) => (d & 8 ? 'upper' : 'lower')
const kutuk = (tur: string | undefined, d: number) => tur && `${tur}${d >> 2 === 3 ? '_wood' : '_log'}`

/** Eski kimlik → 1.12 öncesi ad (SchematicaMapping/BlockIDs yoksa). */
const ESKI_KIMLIK: Record<number, string> = Object.fromEntries(
  (
    '1:stone 2:grass 3:dirt 4:cobblestone 5:planks 6:sapling 7:bedrock 8:flowing_water 9:water 10:flowing_lava 11:lava ' +
    '12:sand 13:gravel 14:gold_ore 15:iron_ore 16:coal_ore 17:log 18:leaves 19:sponge 20:glass 21:lapis_ore 22:lapis_block ' +
    '24:sandstone 26:bed 30:web 31:tallgrass 32:deadbush 35:wool 37:yellow_flower 38:red_flower 39:brown_mushroom ' +
    '40:red_mushroom 41:gold_block 42:iron_block 43:double_stone_slab 44:stone_slab 45:brick_block 46:tnt 47:bookshelf ' +
    '48:mossy_cobblestone 49:obsidian 50:torch 51:fire 52:mob_spawner 53:oak_stairs 54:chest 55:redstone_wire 56:diamond_ore ' +
    '57:diamond_block 58:crafting_table 59:wheat 60:farmland 61:furnace 62:lit_furnace 63:standing_sign 64:wooden_door ' +
    '65:ladder 66:rail 67:stone_stairs 68:wall_sign 69:lever 70:stone_pressure_plate 71:iron_door 72:wooden_pressure_plate ' +
    '73:redstone_ore 74:lit_redstone_ore 75:unlit_redstone_torch 76:redstone_torch 77:stone_button 78:snow_layer 79:ice ' +
    '80:snow 81:cactus 82:clay 83:reeds 84:jukebox 85:fence 86:pumpkin 87:netherrack 88:soul_sand 89:glowstone 90:portal ' +
    '91:lit_pumpkin 92:cake 95:stained_glass 96:trapdoor 98:stonebrick 101:iron_bars 102:glass_pane 103:melon_block ' +
    '104:pumpkin_stem 105:melon_stem 106:vine 107:fence_gate 108:brick_stairs 109:stone_brick_stairs 110:mycelium ' +
    '111:waterlily 112:nether_brick 113:nether_brick_fence 114:nether_brick_stairs 116:enchanting_table 117:brewing_stand ' +
    '118:cauldron 121:end_stone 125:double_wooden_slab 126:wooden_slab 128:sandstone_stairs 130:ender_chest 133:emerald_block ' +
    '134:spruce_stairs 135:birch_stairs 136:jungle_stairs 138:beacon 139:cobblestone_wall 140:flower_pot 141:carrots ' +
    '142:potatoes 143:wooden_button 145:anvil 146:trapped_chest 152:redstone_block 154:hopper 155:quartz_block ' +
    '156:quartz_stairs 159:stained_hardened_clay 160:stained_glass_pane 161:leaves2 162:log2 163:acacia_stairs ' +
    '164:dark_oak_stairs 168:prismarine 169:sea_lantern 170:hay_block 171:carpet 172:hardened_clay 173:coal_block ' +
    '174:packed_ice 175:double_plant 179:red_sandstone 183:spruce_fence_gate 184:birch_fence_gate 185:jungle_fence_gate ' +
    '186:dark_oak_fence_gate 187:acacia_fence_gate 188:spruce_fence 189:birch_fence 190:jungle_fence 191:dark_oak_fence ' +
    '192:acacia_fence 193:spruce_door 194:birch_door 195:jungle_door 196:acacia_door 197:dark_oak_door'
  )
    .split(' ')
    .map((p) => {
      const [k, v] = p.split(':')
      return [Number(k), v!]
    }),
)

/** Bugünkü adıyla aynı kalan eski adlar (veri değeri tür taşımıyor). */
const ESKI_AYNI = new Set(
  (
    'cobblestone bedrock gravel gold_ore iron_ore coal_ore sponge glass lapis_ore lapis_block brown_mushroom red_mushroom ' +
    'gold_block iron_block tnt bookshelf mossy_cobblestone obsidian fire oak_stairs chest redstone_wire diamond_ore ' +
    'diamond_block crafting_table wheat farmland furnace ladder rail lever stone_pressure_plate redstone_ore stone_button ' +
    'ice cactus clay jukebox netherrack soul_sand glowstone cake iron_bars glass_pane pumpkin_stem melon_stem vine ' +
    'brick_stairs stone_brick_stairs mycelium nether_brick_fence nether_brick_stairs enchanting_table brewing_stand cauldron ' +
    'end_stone sandstone_stairs ender_chest emerald_block spruce_stairs birch_stairs jungle_stairs beacon flower_pot carrots ' +
    'potatoes anvil trapped_chest redstone_block hopper quartz_stairs acacia_stairs dark_oak_stairs sea_lantern hay_block ' +
    'coal_block packed_ice red_sandstone spruce_fence_gate birch_fence_gate jungle_fence_gate dark_oak_fence_gate ' +
    'acacia_fence_gate spruce_fence birch_fence jungle_fence dark_oak_fence acacia_fence'
  ).split(' '),
)

/** Eski ad + veri değeri → bugünkü blok durumu (tür ve sayım için gereken özellikler; yönelim yok). */
const ESKI_DONUSUM: Record<string, (d: number) => string | undefined> = {
  stone: (d) => sec('stone granite polished_granite diorite polished_diorite andesite polished_andesite'.split(' '), d),
  grass: () => 'grass_block',
  dirt: (d) => sec(['dirt', 'coarse_dirt', 'podzol'], d) ?? 'dirt',
  planks: (d) => sec(AGAC, d, '_planks'),
  sapling: (d) => sec(AGAC, d & 7, '_sapling'),
  flowing_water: () => 'water',
  water: () => 'water',
  flowing_lava: () => 'lava',
  lava: () => 'lava',
  sand: (d) => (d === 1 ? 'red_sand' : 'sand'),
  log: (d) => kutuk(AGAC[d & 3], d),
  log2: (d) => kutuk((d & 3) < 2 ? AGAC[4 + (d & 3)] : undefined, d),
  leaves: (d) => sec(AGAC, d & 3, '_leaves'),
  leaves2: (d) => ((d & 3) < 2 ? sec(AGAC, 4 + (d & 3), '_leaves') : undefined),
  sandstone: (d) => sec(['sandstone', 'chiseled_sandstone', 'cut_sandstone'], d) ?? 'sandstone',
  bed: (d) => `red_bed[part=${d & 8 ? 'head' : 'foot'}]`,
  web: () => 'cobweb',
  tallgrass: (d) => sec(['dead_bush', 'short_grass', 'fern'], d) ?? 'short_grass',
  deadbush: () => 'dead_bush',
  wool: (d) => sec(RENK, d, '_wool'),
  yellow_flower: () => 'dandelion',
  red_flower: (d) => sec('poppy blue_orchid allium azure_bluet red_tulip orange_tulip white_tulip pink_tulip oxeye_daisy'.split(' '), d) ?? 'poppy',
  double_stone_slab: (d) => sec(TAS_BASAMAK, d & 7, '_slab[type=double]'),
  stone_slab: (d) => sec(TAS_BASAMAK, d & 7, `_slab[type=${d & 8 ? 'top' : 'bottom'}]`),
  double_wooden_slab: (d) => sec(AGAC, d & 7, '_slab[type=double]'),
  wooden_slab: (d) => sec(AGAC, d & 7, `_slab[type=${d & 8 ? 'top' : 'bottom'}]`),
  brick_block: () => 'bricks',
  torch: (d) => (d >= 1 && d <= 4 ? 'wall_torch' : 'torch'),
  redstone_torch: (d) => (d >= 1 && d <= 4 ? 'redstone_wall_torch' : 'redstone_torch'),
  unlit_redstone_torch: (d) => (d >= 1 && d <= 4 ? 'redstone_wall_torch' : 'redstone_torch'),
  mob_spawner: () => 'spawner',
  lit_furnace: () => 'furnace',
  standing_sign: () => 'oak_sign',
  wall_sign: () => 'oak_wall_sign',
  wooden_door: (d) => `oak_door[half=${yari(d)}]`,
  iron_door: (d) => `iron_door[half=${yari(d)}]`,
  spruce_door: (d) => `spruce_door[half=${yari(d)}]`,
  birch_door: (d) => `birch_door[half=${yari(d)}]`,
  jungle_door: (d) => `jungle_door[half=${yari(d)}]`,
  acacia_door: (d) => `acacia_door[half=${yari(d)}]`,
  dark_oak_door: (d) => `dark_oak_door[half=${yari(d)}]`,
  stone_stairs: () => 'cobblestone_stairs',
  wooden_pressure_plate: () => 'oak_pressure_plate',
  lit_redstone_ore: () => 'redstone_ore',
  snow_layer: () => 'snow',
  snow: () => 'snow_block',
  reeds: () => 'sugar_cane',
  fence: () => 'oak_fence',
  pumpkin: () => 'carved_pumpkin',
  portal: () => 'nether_portal',
  lit_pumpkin: () => 'jack_o_lantern',
  stained_glass: (d) => sec(RENK, d, '_stained_glass'),
  trapdoor: () => 'oak_trapdoor',
  stonebrick: (d) => sec('stone_bricks mossy_stone_bricks cracked_stone_bricks chiseled_stone_bricks'.split(' '), d) ?? 'stone_bricks',
  melon_block: () => 'melon',
  fence_gate: () => 'oak_fence_gate',
  waterlily: () => 'lily_pad',
  nether_brick: () => 'nether_bricks',
  cobblestone_wall: (d) => (d === 1 ? 'mossy_cobblestone_wall' : 'cobblestone_wall'),
  wooden_button: () => 'oak_button',
  quartz_block: (d) => (d === 1 ? 'chiseled_quartz_block' : d >= 2 ? 'quartz_pillar' : 'quartz_block'),
  stained_hardened_clay: (d) => sec(RENK, d, '_terracotta'),
  stained_glass_pane: (d) => sec(RENK, d, '_stained_glass_pane'),
  carpet: (d) => sec(RENK, d, '_carpet'),
  hardened_clay: () => 'terracotta',
  prismarine: (d) => sec(['prismarine', 'prismarine_bricks', 'dark_prismarine'], d) ?? 'prismarine',
  double_plant: (d) => (d & 8 ? 'tall_grass[half=upper]' : `${sec('sunflower lilac tall_grass large_fern rose_bush peony'.split(' '), d & 7) ?? 'tall_grass'}[half=lower]`),
}

export function mceditOku(k: Nesne): Toplayici {
  const boyut = boyutDenetle(kisaU(k.Width), kisaU(k.Height), kisaU(k.Length))
  const bloklar = k.Blocks as unknown[]
  const veri = Array.isArray(k.Data) ? (k.Data as number[]) : []
  const ek = Array.isArray(k.AddBlocks) ? (k.AddBlocks as number[]) : []
  const hacim = boyut.x * boyut.y * boyut.z
  if (bloklar.length < hacim) throw new Error('Plan bozuk: MCEdit blok dizisi boyuttan kısa.')
  const t = new Toplayici(boyut)
  t.uyar('Eski biçim (MCEdit/Schematica): kısmi destek; bazı bloklar/türler eksik ya da yaklaşık olabilir.')
  if (typeof k.Materials === 'string' && k.Materials !== 'Alpha') t.uyar(`Malzeme kümesi "${kirp(k.Materials, 20)}" (Alpha değil); kimlikler yanlış olabilir.`)
  // Kimlik → ad eşlemesi: SchematicaMapping {ad: kimlik} ya da MCEdit-Unified BlockIDs {"kimlik": ad}.
  let eslem: Map<number, string> | undefined
  const sm = nesne(k.SchematicaMapping)
  const bi = nesne(k.BlockIDs)
  if (sm) {
    eslem = new Map()
    for (const [ad, id] of Object.entries(sm)) if (typeof id === 'number') eslem.set(id, ad)
  } else if (bi) {
    eslem = new Map()
    for (const [id, ad] of Object.entries(bi)) if (typeof ad === 'string' && Number.isInteger(Number(id))) eslem.set(Number(id), ad)
  }
  const bilinmeyen = new Map<string, number>()
  const dogrulanmamis = new Set<string>()
  const onbellek = new Map<number, { durum: string | null; etiket?: string }>()
  for (let idx = 0; idx < hacim; idx++) {
    let id = (bloklar[idx] as number) & 0xff
    const yarim = idx >> 1
    if (yarim < ek.length) id += idx & 1 ? (ek[yarim]! & 0xf0) << 4 : (ek[yarim]! & 0x0f) << 8
    if (id === 0) continue
    const d = ((veri[idx] ?? 0) as number) & 0x0f
    const anahtar = id * 16 + d
    let c = onbellek.get(anahtar)
    if (!c) {
      const hamAd = eslem ? eslem.get(id) : ESKI_KIMLIK[id]
      const ad = hamAd?.toLowerCase().replace(/^minecraft:/, '')
      const cev = ad ? ESKI_DONUSUM[ad] : undefined
      if (ad === 'air') c = { durum: null }
      else if (!ad) c = { durum: null, etiket: `#${id}` }
      else if (cev) {
        const v = cev(d)
        c = v ? { durum: v } : { durum: null, etiket: `${ad}:${d}` }
      } else if (ESKI_AYNI.has(ad)) c = { durum: ad }
      else if (eslem) {
        c = { durum: hamAd!.toLowerCase() }
        dogrulanmamis.add(ad)
      } else c = { durum: null, etiket: `#${id}` }
      onbellek.set(anahtar, c)
    }
    if (!c.durum) {
      if (c.etiket) bilinmeyen.set(c.etiket, (bilinmeyen.get(c.etiket) ?? 0) + 1)
      continue
    }
    t.ekle(idx % boyut.x, Math.floor(idx / (boyut.x * boyut.z)), Math.floor(idx / boyut.x) % boyut.z, t.coz(c.durum))
  }
  const tanimsiz = [...bilinmeyen]
  if (tanimsiz.length)
    t.uyar(
      `Tanınmayan eski blok kimlikleri atlandı (${tanimsiz.reduce((s, [, n]) => s + n, 0)} blok): ${tanimsiz
        .slice(0, 6)
        .map(([a, n]) => `${a}×${n}`)
        .join(', ')}${tanimsiz.length > 6 ? ', …' : ''}.`,
    )
  if (dogrulanmamis.size)
    t.uyar(`Eşlemeden gelen bazı eski adlar doğrulanmadan alındı: ${[...dogrulanmamis].slice(0, 6).join(', ')}${dogrulanmamis.size > 6 ? ', …' : ''}.`)
  return t
}

// ---------------------------------------------------------------------------
// Okuma giriş noktaları
