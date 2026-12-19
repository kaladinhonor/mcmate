// Görev 8 md. 4: yapı planı okuyucu (Sponge v2/v3, Litematica, yapı .nbt, MCEdit), malzeme eşlemesi,
// sınırlar, yol kaçışı, yerleşim sırası/parçalama ve SemaInsa araçları (sahte durum; sunucu YOK).
// Fikstürler bellekte prismarine-nbt ile yazılır (writeUncompressed + gzip).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import nbt from 'prismarine-nbt'
import {
  SEMA_ACIK_EN_COK_BAYT,
  SEMA_SINIR,
  YONELIM_UYARISI,
  durumAyristir,
  malzemeListesi,
  parcala,
  semaDosyaOku,
  semaOku,
  semaOzeti,
  yerlesimler,
  type Sema,
} from '../schematic.js'
import { SEMA_ARAC_ADLARI, SemaInsa } from '../schematic-build.js'
import type { McpDurum } from '../status.js'

// ---- NBT fikstür yardımcıları ----

type Etiket = { type: string; value: unknown }
type Bilesik = Record<string, Etiket>
const comp = (value: Bilesik): Etiket => ({ type: 'compound', value })
const int = (v: number): Etiket => ({ type: 'int', value: v })
const short = (v: number): Etiket => ({ type: 'short', value: v })
const str = (v: string): Etiket => ({ type: 'string', value: v })
const byteArr = (v: number[]): Etiket => ({ type: 'byteArray', value: v.map((b) => (b << 24) >> 24) })
const longArr = (v: [number, number][]): Etiket => ({ type: 'longArray', value: v })
const list = (type: string, value: unknown[]): Etiket => ({ type: 'list', value: { type, value } })

function nbtYaz(kok: Bilesik, ad = ''): Buffer {
  return zlib.gzipSync(nbt.writeUncompressed({ type: 'compound', name: ad, value: kok } as any))
}

function varint(ids: number[]): number[] {
  const out: number[] = []
  for (let v of ids) {
    while (v >= 0x80) {
      out.push((v & 0x7f) | 0x80)
      v >>>= 7
    }
    out.push(v)
  }
  return out
}

const paletEtiket = (p: Record<string, number>): Etiket => comp(Object.fromEntries(Object.entries(p).map(([k, v]) => [k, int(v)])))

function spongeV2(W: number, H: number, L: number, palet: Record<string, number>, ids: number[]): Buffer {
  return nbtYaz(
    {
      Version: int(2),
      DataVersion: int(3700),
      Width: short(W),
      Height: short(H),
      Length: short(L),
      Palette: paletEtiket(palet),
      PaletteMax: int(Object.keys(palet).length),
      BlockData: byteArr(varint(ids)),
    },
    'Schematic',
  )
}

function spongeV3(W: number, H: number, L: number, palet: Record<string, number>, ids: number[]): Buffer {
  return nbtYaz({
    Schematic: comp({
      Version: int(3),
      DataVersion: int(3953),
      Width: short(W),
      Height: short(H),
      Length: short(L),
      Blocks: comp({ Palette: paletEtiket(palet), Data: byteArr(varint(ids)), BlockEntities: list('end', []) }),
    }),
  })
}

/** LitematicaBitArray kodlayıcı (test tarafı, BigInt): long = [üst, alt] işaretli int32. */
function litePaket(degerler: number[], bit: number): [number, number][] {
  const n = Math.ceil((degerler.length * bit) / 64)
  const l: bigint[] = new Array(n).fill(0n)
  const M64 = (1n << 64n) - 1n
  degerler.forEach((v, i) => {
    const p = BigInt(i * bit)
    const k = Number(p / 64n)
    const o = p % 64n
    l[k] = (l[k]! | (BigInt(v) << o)) & M64
    if (o + BigInt(bit) > 64n) l[k + 1] = l[k + 1]! | (BigInt(v) >> (64n - o))
  })
  return l.map((x) => {
    const u = BigInt.asUintN(64, x)
    return [Number(BigInt.asIntN(32, u >> 32n)), Number(BigInt.asIntN(32, u & 0xffffffffn))]
  })
}

const xyzEt = (x: number, y: number, z: number) => comp({ x: int(x), y: int(y), z: int(z) })
const paletGirdi = (ad: string, oz?: Record<string, string>) =>
  oz ? { Name: str(ad), Properties: comp(Object.fromEntries(Object.entries(oz).map(([k, v]) => [k, str(v)]))) } : { Name: str(ad) }

function litematicBolge(pos: [number, number, number], size: [number, number, number], palet: object[], degerler: number[]): Etiket {
  const bit = Math.max(2, 32 - Math.clz32(palet.length - 1))
  return comp({
    Position: xyzEt(...pos),
    Size: xyzEt(...size),
    BlockStatePalette: list('compound', palet),
    BlockStates: longArr(litePaket(degerler, bit)),
    TileEntities: list('end', []),
    Entities: list('end', []),
  })
}

function litematic(bolgeler: Record<string, Etiket>): Buffer {
  return nbtYaz({
    MinecraftDataVersion: int(3953),
    Version: int(6),
    Metadata: comp({ Name: str('test'), Author: str('test') }),
    Regions: comp(bolgeler),
  })
}

const blokBul = (s: Sema, x: number, y: number, z: number) => s.bloklar.find((b) => b.x === x && b.y === y && b.z === z)
const blok = (x: number, y: number, z: number, durum: string) => {
  const c = durumAyristir(durum)
  return { x, y, z, durum: c.durum, ad: c.ad }
}
const harita = (m: { item: string; adet: number }[]) => Object.fromEntries(m.map((e) => [e.item, e.adet]))

function geciciKok(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sema-test-'))
}

// ---- Biçimler ----

test('Sponge v2: palet, çok baytlı varint, hava atlanır, x + z*W + y*W*L sırası', async () => {
  const palet = { 'minecraft:air': 0, 'minecraft:stone': 1, 'minecraft:oak_stairs[facing=north,half=bottom]': 2, 'minecraft:glass': 200 }
  const ids = [1, 1, 1, 1, 1, 1, 0, 2, 200, 0, 0, 1]
  const s = await semaOku(spongeV2(3, 2, 2, palet, ids), 'ev.schem')
  assert.equal(s.bicim, 'sponge')
  assert.deepEqual(s.boyut, { x: 3, y: 2, z: 2 })
  assert.equal(s.bloklar.length, 9)
  assert.equal(blokBul(s, 1, 1, 0)?.durum, 'minecraft:oak_stairs[facing=north,half=bottom]')
  assert.equal(blokBul(s, 1, 1, 0)?.ad, 'oak_stairs')
  assert.equal(blokBul(s, 2, 1, 0)?.ad, 'glass')
  assert.equal(blokBul(s, 2, 1, 1)?.ad, 'stone')
  assert.equal(blokBul(s, 0, 1, 0), undefined)
  assert.ok(s.uyarilar.includes(YONELIM_UYARISI))
})

test('Sponge v3: Schematic > Blocks.Palette/Data', async () => {
  const s = await semaOku(spongeV3(2, 1, 2, { 'minecraft:air': 0, 'minecraft:oak_planks': 1 }, [1, 0, 0, 1]), 'ev3.schem')
  assert.equal(s.bicim, 'sponge')
  assert.deepEqual(s.boyut, { x: 2, y: 1, z: 2 })
  assert.deepEqual(
    s.bloklar.map((b) => [b.x, b.y, b.z, b.ad]),
    [
      [0, 0, 0, 'oak_planks'],
      [1, 0, 1, 'oak_planks'],
    ],
  )
  assert.equal(s.uyarilar.length, 0)
})

test('Litematica: 5 elemanlı palet = 3 bit, long sınırında bölünen değer, negatif boyutlu ikinci bölge birleşir', async () => {
  const palet = ['minecraft:air', 'minecraft:stone', 'minecraft:oak_planks', 'minecraft:glass', 'minecraft:torch'].map((a) => paletGirdi(a))
  const degerler = Array.from({ length: 27 }, (_, i) => i % 5)
  degerler[21] = 3 // bit 63..65: iki long arasında bölünür
  const s = await semaOku(
    litematic({
      Ana: litematicBolge([0, 0, 0], [3, 3, 3], palet, degerler),
      Ek: litematicBolge([5, 0, 0], [-2, 1, 1], [paletGirdi('minecraft:air'), paletGirdi('minecraft:cobblestone')], [1, 1]),
    }),
    'kule.litematic',
  )
  assert.equal(s.bicim, 'litematic')
  assert.deepEqual(s.boyut, { x: 6, y: 3, z: 3 })
  const adlar = ['air', 'stone', 'oak_planks', 'glass', 'torch']
  for (let i = 0; i < 27; i++) {
    const x = i % 3
    const z = Math.floor(i / 3) % 3
    const y = Math.floor(i / 9)
    const b = blokBul(s, x, y, z)
    if (degerler[i] === 0) assert.equal(b, undefined, `hücre ${i}`)
    else assert.equal(b?.ad, adlar[degerler[i]!], `hücre ${i}`)
  }
  assert.equal(blokBul(s, 0, 2, 1)?.ad, 'glass') // bölünen değer
  assert.equal(blokBul(s, 4, 0, 0)?.ad, 'cobblestone')
  assert.equal(blokBul(s, 5, 0, 0)?.ad, 'cobblestone')
  assert.equal(blokBul(s, 3, 0, 0), undefined)
  assert.ok(s.uyarilar.some((u) => u.includes('2 Litematica bölgesi')))
})

test('Litematica: negatif konum en küçük köşe 0 olacak şekilde kaydırılır; özellikler durum metnine geçer', async () => {
  const palet = [paletGirdi('minecraft:air'), paletGirdi('minecraft:oak_log', { axis: 'x' })]
  const s = await semaOku(litematic({ R: litematicBolge([-3, 10, 2], [2, -2, 1], palet, [1, 0, 0, 1]) }), 'a.litematic')
  assert.deepEqual(s.boyut, { x: 2, y: 2, z: 1 })
  assert.equal(blokBul(s, 0, 0, 0)?.durum, 'minecraft:oak_log[axis=x]')
  assert.equal(blokBul(s, 1, 1, 0)?.ad, 'oak_log')
  assert.equal(s.bloklar.length, 2)
})

test('Vanilla yapı .nbt: size/palette/blocks; kapı üst yarısı sayılmaz', async () => {
  const buf = nbtYaz({
    DataVersion: int(3953),
    size: list('int', [2, 2, 1]),
    palette: list('compound', [
      paletGirdi('minecraft:air'),
      paletGirdi('minecraft:oak_door', { half: 'lower', facing: 'north' }),
      paletGirdi('minecraft:oak_door', { half: 'upper', facing: 'north' }),
      paletGirdi('minecraft:cobblestone'),
    ]),
    blocks: list('compound', [
      { pos: list('int', [0, 0, 0]), state: int(1) },
      { pos: list('int', [0, 1, 0]), state: int(2) },
      { pos: list('int', [1, 0, 0]), state: int(3) },
      { pos: list('int', [1, 1, 0]), state: int(0) },
    ]),
    entities: list('end', []),
  })
  const s = await semaOku(buf, 'kapi.nbt')
  assert.equal(s.bicim, 'structure')
  assert.equal(s.bloklar.length, 3)
  assert.deepEqual(harita(malzemeListesi(s).malzeme), { oak_door: 1, cobblestone: 1 })
})

test('Vanilla yapı .nbt: palettes[0] kullanılır', async () => {
  const buf = nbtYaz({
    size: list('int', [1, 1, 1]),
    palettes: list('list', [
      { type: 'compound', value: [paletGirdi('minecraft:stone')] },
      { type: 'compound', value: [paletGirdi('minecraft:dirt')] },
    ]),
    blocks: list('compound', [{ pos: list('int', [0, 0, 0]), state: int(0) }]),
  })
  const s = await semaOku(buf, 'p.nbt')
  assert.equal(s.bloklar[0]?.ad, 'stone')
  assert.ok(s.uyarilar.some((u) => u.includes('2 palet')))
})

test('MCEdit tablolu: eski kimlik + veri değeri türü, tanınmayan kimlik uyarısı, kapı üst yarısı', async () => {
  // W=6, H=2, L=1: y=0: taş, ladin tahta, kırmızı yün, meşale, bilinmeyen #200, kapı alt; y=1: ... kapı üst
  const blocks = [1, 5, 35, 50, 200, 64, 0, 0, 0, 0, 0, 64]
  const data = [0, 1, 14, 5, 0, 0, 0, 0, 0, 0, 0, 8]
  const buf = nbtYaz(
    { Width: short(6), Height: short(2), Length: short(1), Materials: str('Alpha'), Blocks: byteArr(blocks), Data: byteArr(data) },
    'Schematic',
  )
  const s = await semaOku(buf, 'eski.schematic')
  assert.equal(s.bicim, 'mcedit')
  assert.deepEqual(
    s.bloklar.map((b) => b.durum),
    ['minecraft:stone', 'minecraft:spruce_planks', 'minecraft:red_wool', 'minecraft:torch', 'minecraft:oak_door[half=lower]', 'minecraft:oak_door[half=upper]'],
  )
  assert.ok(s.uyarilar.some((u) => u.includes('kısmi destek')))
  assert.ok(s.uyarilar.some((u) => u.includes('#200×1')))
  assert.deepEqual(harita(malzemeListesi(s).malzeme), { stone: 1, spruce_planks: 1, red_wool: 1, torch: 1, oak_door: 1 })
})

test('MCEdit eşlemeli (SchematicaMapping): ad eşlemeden, veri dönüşümü yine uygulanır; tanınmayan ad uyarıyla geçer', async () => {
  const buf = nbtYaz(
    {
      Width: short(3),
      Height: short(1),
      Length: short(1),
      Materials: str('Alpha'),
      Blocks: byteArr([1, 5, 7]),
      Data: byteArr([3, 2, 0]),
      SchematicaMapping: comp({ 'minecraft:stone': short(1), 'minecraft:planks': short(5), 'minecraft:mymod_thing': short(7) }),
    },
    'Schematic',
  )
  const s = await semaOku(buf, 'eslem.schematic')
  assert.deepEqual(
    s.bloklar.map((b) => b.ad),
    ['diorite', 'birch_planks', 'mymod_thing'],
  )
  assert.ok(s.uyarilar.some((u) => u.includes('doğrulanmadan') && u.includes('mymod_thing')))
})

// ---- Malzeme eşlemesi ----

test('malzemeListesi: kapı/yatak/çift basamak/duvar varyantları/saksı/ekinler; sıvı ve yaratıcı blokları atlanır', () => {
  const s: Sema = {
    bicim: 'sponge',
    boyut: { x: 5, y: 3, z: 5 },
    uyarilar: [],
    bloklar: [
      blok(0, 0, 0, 'minecraft:oak_door[half=lower,facing=north]'),
      blok(0, 1, 0, 'minecraft:oak_door[half=upper,facing=north]'),
      blok(1, 0, 0, 'minecraft:red_bed[part=foot,facing=east]'),
      blok(2, 0, 0, 'minecraft:red_bed[part=head,facing=east]'),
      blok(1, 1, 0, 'minecraft:oak_slab[type=double]'),
      blok(1, 2, 0, 'minecraft:oak_slab[type=bottom]'),
      blok(3, 0, 0, 'minecraft:wall_torch[facing=east]'),
      blok(3, 1, 0, 'minecraft:soul_wall_torch[facing=east]'),
      blok(3, 2, 0, 'minecraft:redstone_wall_torch[facing=east,lit=true]'),
      blok(4, 0, 0, 'minecraft:potted_poppy'),
      blok(4, 1, 0, 'minecraft:water[level=0]'),
      blok(4, 2, 0, 'minecraft:grass_block[snowy=false]'),
      blok(0, 0, 4, 'minecraft:oak_wall_sign[facing=north]'),
      blok(1, 0, 4, 'minecraft:oak_wall_hanging_sign[facing=north]'),
      blok(2, 0, 4, 'minecraft:white_wall_banner[facing=north]'),
      blok(3, 0, 4, 'minecraft:skeleton_wall_skull[facing=north]'),
      blok(4, 0, 4, 'minecraft:zombie_wall_head[facing=north]'),
      blok(0, 1, 4, 'minecraft:redstone_wire[power=0]'),
      blok(1, 1, 4, 'minecraft:tripwire'),
      blok(2, 1, 4, 'minecraft:wheat[age=7]'),
      blok(3, 1, 4, 'minecraft:carrots[age=0]'),
      blok(4, 1, 4, 'minecraft:cave_vines[berries=true]'),
      blok(0, 2, 4, 'minecraft:melon_stem[age=3]'),
      blok(1, 2, 4, 'minecraft:sunflower[half=upper]'),
      blok(2, 2, 4, 'minecraft:sunflower[half=lower]'),
      blok(3, 2, 4, 'minecraft:potted_azalea_bush'),
      blok(4, 2, 4, 'minecraft:lava[level=0]'),
      blok(0, 2, 2, 'minecraft:barrier'),
      blok(1, 2, 2, 'minecraft:piston_head[facing=up]'),
      blok(2, 2, 2, 'minecraft:farmland[moisture=7]'),
    ],
  }
  const r = malzemeListesi(s)
  assert.deepEqual(harita(r.malzeme), {
    oak_door: 1,
    red_bed: 1,
    oak_slab: 3,
    torch: 1,
    soul_torch: 1,
    redstone_torch: 1,
    flower_pot: 2,
    poppy: 1,
    azalea: 1,
    dirt: 2,
    oak_sign: 1,
    oak_hanging_sign: 1,
    white_banner: 1,
    skeleton_skull: 1,
    zombie_head: 1,
    redstone: 1,
    string: 1,
    wheat_seeds: 1,
    carrot: 1,
    glow_berries: 1,
    melon_seeds: 1,
    sunflower: 1,
  })
  assert.deepEqual(
    Object.fromEntries(r.atlanan.map((a) => [a.ad, a.adet])),
    { water: 1, lava: 1, barrier: 1, piston_head: 1 },
  )
  assert.ok(r.atlanan.every((a) => a.neden.length > 0))
  assert.ok(r.uyarilar.some((u) => u.includes('grass_block') && u.includes('dirt')))
  // Çoktan aza sıralı
  for (let i = 1; i < r.malzeme.length; i++) assert.ok(r.malzeme[i - 1]!.adet >= r.malzeme[i]!.adet)
})

// ---- Sınırlar ve bozuk dosyalar ----

test('Sınır: kenar > 256 → Error', async () => {
  await assert.rejects(semaOku(spongeV2(300, 1, 1, { 'minecraft:stone': 0 }, new Array(300).fill(0)), 'b.schem'), /çok büyük.*256/)
})

test('Sınır: 20000 bloktan fazla dolu blok → Error', async () => {
  await assert.rejects(semaOku(spongeV2(30, 30, 30, { 'minecraft:stone': 1 }, new Array(27000).fill(1)), 'b.schem'), new RegExp(String(SEMA_SINIR.enCokBlok)))
})

test('Sınır: gzip bombası (açılmış boyut sınırı) → Error, süreç düşmez', async () => {
  const bomba = zlib.gzipSync(Buffer.concat([Buffer.from([0x0a, 0, 0]), Buffer.alloc(SEMA_ACIK_EN_COK_BAYT + 10)]))
  assert.ok(bomba.length < 1024 * 1024)
  await assert.rejects(semaOku(bomba, 'bomba.schem'), /açılınca çok büyük/)
})

test('Sınır: dosya > 50 MB → Error', async () => {
  await assert.rejects(semaOku(Buffer.alloc(SEMA_SINIR.enCokDosyaBayt + 1), 'b.schem'), /çok büyük/)
})

test('Bozuk dosyalar → anlaşılır Error', async () => {
  await assert.rejects(semaOku(Buffer.from('bu bir yapı planı değil, düz metin'), 'x.schem'), /bozuk|NBT/)
  const iyi = spongeV2(2, 1, 1, { 'minecraft:stone': 0 }, [0, 0])
  await assert.rejects(semaOku(iyi.subarray(0, Math.floor(iyi.length / 2)), 'x.schem'), /bozuk/)
  await assert.rejects(semaOku(nbtYaz({ foo: int(1) }), 'x.schem'), /Tanınmayan/)
  // Blok verisi boyuttan kısa
  await assert.rejects(semaOku(spongeV2(4, 4, 4, { 'minecraft:stone': 0 }, [0, 0, 0]), 'x.schem'), /eksik/)
  // Litematica: blok durumları eksik
  const kisa = nbtYaz({
    Regions: comp({
      R: comp({
        Position: xyzEt(0, 0, 0),
        Size: xyzEt(8, 8, 8),
        BlockStatePalette: list('compound', [paletGirdi('minecraft:air'), paletGirdi('minecraft:stone')]),
        BlockStates: longArr([[0, 1]]),
      }),
    }),
  })
  await assert.rejects(semaOku(kisa, 'x.litematic'), /eksik/)
  // Yalnız hava
  await assert.rejects(semaOku(spongeV2(2, 1, 1, { 'minecraft:air': 0 }, [0, 0]), 'x.schem'), /boş/)
  // İzinsiz uzantı
  await assert.rejects(semaOku(iyi, 'x.exe'), /uzantı/)
})

test('Uzantı ile içerik uyuşmazsa içeriğe göre okunur ve uyarılır', async () => {
  const s = await semaOku(spongeV2(1, 1, 1, { 'minecraft:stone': 0 }, [0]), 'yanlis.nbt')
  assert.equal(s.bicim, 'sponge')
  assert.ok(s.uyarilar[0]?.includes('içeriğe göre'))
})

// ---- Yol kaçışı ----

test('schematic file read (semaDosyaOku): escape, absolute path, disallowed extension and missing file rejected; sub-folder allowed with / and \\', async () => {
  const kok = geciciKok()
  const disari = geciciKok()
  const buf = spongeV2(1, 1, 1, { 'minecraft:stone': 0 }, [0])
  fs.mkdirSync(path.join(kok, 'alt'))
  fs.writeFileSync(path.join(kok, 'alt', 'ev.schem'), buf)
  fs.writeFileSync(path.join(kok, 'ev.exe'), buf)
  fs.writeFileSync(path.join(disari, 'gizli.schem'), buf)
  const s = await semaDosyaOku(kok, 'alt/ev.schem')
  assert.equal(s.bloklar.length, 1)
  assert.equal((await semaDosyaOku(kok, 'alt\\ev.schem')).bloklar.length, 1)
  await assert.rejects(semaDosyaOku(kok, '../gizli.schem'), /\.\./)
  await assert.rejects(semaDosyaOku(kok, 'alt/../../gizli.schem'), /\.\./)
  await assert.rejects(semaDosyaOku(kok, path.join(disari, 'gizli.schem')), /Mutlak/)
  await assert.rejects(semaDosyaOku(kok, 'C:gizli.schem'), /Mutlak/)
  await assert.rejects(semaDosyaOku(kok, '/etc/gizli.schem'), /Mutlak/)
  await assert.rejects(semaDosyaOku(kok, 'ev.exe'), /uzantı/)
  await assert.rejects(semaDosyaOku(kok, 'yok.schem'), /bulunamadı/)
  await assert.rejects(semaDosyaOku(kok, ''), /boş/)
  // Kök içinden dışarı giden bağlantı (Windows'ta junction yönetici izni istemez)
  let baglandi = false
  try {
    fs.symlinkSync(disari, path.join(kok, 'baglanti'), 'junction')
    baglandi = true
  } catch {}
  if (baglandi) await assert.rejects(semaDosyaOku(kok, 'baglanti/gizli.schem'), /dışına/)
})

// ---- Yerleşim sırası ve parçalama ----

test('yerlesimler: y artan; aynı katmanda meşale/kapı tam bloktan sonra; kapı üstü ve su çıkmaz; mutlak koordinat', () => {
  const s: Sema = {
    bicim: 'sponge',
    boyut: { x: 3, y: 2, z: 1 },
    uyarilar: [],
    bloklar: [
      blok(0, 0, 0, 'minecraft:torch'),
      blok(2, 0, 0, 'minecraft:oak_door[half=lower,facing=north]'),
      blok(2, 1, 0, 'minecraft:oak_door[half=upper,facing=north]'),
      blok(0, 1, 0, 'minecraft:wall_torch[facing=east]'),
      blok(1, 1, 0, 'minecraft:stone'),
      blok(1, 0, 0, 'minecraft:stone'),
      blok(0, 0, 0, 'minecraft:water'),
    ],
  }
  const y = yerlesimler(s, { x: 10, y: 64, z: -5 })
  assert.deepEqual(y, [
    { item: 'stone', x: 11, y: 64, z: -5 },
    { item: 'torch', x: 10, y: 64, z: -5 },
    { item: 'oak_door', x: 12, y: 64, z: -5 },
    { item: 'stone', x: 11, y: 65, z: -5 },
    { item: 'torch', x: 10, y: 65, z: -5 },
  ])
  assert.ok(s.uyarilar.includes(YONELIM_UYARISI))
  // Bir kez yazılır
  yerlesimler(s, { x: 0, y: 0, z: 0 })
  assert.equal(s.uyarilar.filter((u) => u === YONELIM_UYARISI).length, 1)
})

test('parcala: 100 → 48+48+4; boş dizi; geçersiz sınır 1 sayılır', () => {
  const d = Array.from({ length: 100 }, (_, i) => i)
  const p = parcala(d, 48)
  assert.deepEqual(
    p.map((x) => x.length),
    [48, 48, 4],
  )
  assert.deepEqual(p.flat(), d)
  assert.deepEqual(parcala([], 5), [])
  assert.deepEqual(parcala([1, 2], 0), [[1], [2]])
})

// ---- Özet ----

test('semaOzeti: biçim/boyut/blok/malzeme, envanter eksikleri, ≤ 700 karakter', async () => {
  const s = await semaOku(spongeV2(5, 2, 5, { 'minecraft:stone': 0 }, new Array(50).fill(0)), 'ev.schem')
  const o = semaOzeti(s, 'ev.schem', [
    { name: 'stone', count: 10 },
    { name: 'minecraft:stone', count: 5 },
  ])
  assert.match(o, /Sponge/)
  assert.match(o, /5×2×5/)
  assert.match(o, /50 blok/)
  assert.match(o, /50 stone/)
  assert.match(o, /Eksik \(envantere göre\): 35 stone/)
  assert.match(semaOzeti(s, 'ev.schem', [{ name: 'stone', count: 64 }]), /Envanter yeterli/)
  assert.doesNotMatch(semaOzeti(s, 'ev.schem'), /Eksik|Envanter/)
  // Çok türlü ve uyarılı plan da 700'ü aşmaz
  const renk = 'white orange magenta light_blue yellow lime pink gray light_gray cyan purple blue brown green red black'.split(' ')
  const cok: Sema = {
    bicim: 'mcedit',
    boyut: { x: 40, y: 1, z: 1 },
    uyarilar: ['a'.repeat(300), 'b'.repeat(300)],
    bloklar: [...renk.map((r, i) => blok(i, 0, 0, `minecraft:${r}_wool`)), ...renk.map((r, i) => blok(16 + i, 0, 0, `minecraft:${r}_concrete`))],
  }
  const uzun = semaOzeti(cok, 'cok-uzun-adli-bir-plan-dosyasi.schematic', [])
  assert.ok(uzun.length <= 700, `uzunluk ${uzun.length}`)
  assert.match(uzun, /\(\+\d+ tür\)/)
})

// ---- SemaInsa araçları ----

function insaKur(o: { parcaEnCok?: number; buyukEsik?: number } = {}) {
  const kok = geciciKok()
  // 5×2×5 taş = 50 blok
  fs.writeFileSync(path.join(kok, 'ev.schem'), spongeV2(5, 2, 5, { 'minecraft:stone': 0 }, new Array(50).fill(0)))
  fs.writeFileSync(path.join(kok, 'baska.schem'), spongeV2(1, 1, 1, { 'minecraft:oak_planks': 0 }, [0]))
  const durum: McpDurum & { position?: { x: number; y: number; z: number } | null } = {
    connected: true,
    activity: 'idle',
    position: { x: 10.7, y: 64, z: -3.2 },
    inventorySummary: [{ name: 'stone', count: 30 }],
  }
  const satirlar: Record<string, unknown>[] = []
  const si = new SemaInsa({ kok, durum: () => durum, yaz: (s) => satirlar.push(s), parcaEnCok: o.parcaEnCok ?? 20, buyukEsik: o.buyukEsik })
  const [bilgi, insa] = si.araclar()
  const metin = (r: any) => String(r.content[0].text)
  return { kok, durum, satirlar, si, bilgi: bilgi!, insa: insa!, metin }
}

test('SemaInsa: araç adları; schematic_info özet + eksik; büyük yapı onay uyarısı; izinsiz yol → ret metni (fırlatmaz)', async () => {
  const k = insaKur()
  assert.deepEqual(
    k.si.araclar().map((a) => a.name),
    [...SEMA_ARAC_ADLARI],
  )
  const r = await k.bilgi.handler({ file: 'ev.schem' }, {})
  const m = k.metin(r)
  assert.match(m, /50 blok/)
  assert.match(m, /Eksik \(envantere göre\): 20 stone/)
  assert.match(m, /3 parça/)
  assert.doesNotMatch(m, /BÜYÜK YAPI/)
  assert.ok(!(r as any).isError)

  const kucukEsik = insaKur({ buyukEsik: 10 })
  assert.match(k.metin(await kucukEsik.bilgi.handler({ file: 'ev.schem' }, {})), /BÜYÜK YAPI: önce arkadaşa malzeme listesini söyle ve onay iste; onay gelmeden schematic_build çağırma\./)

  const kac = await k.bilgi.handler({ file: '../../gizli/token.schem' }, {})
  assert.equal((kac as any).isError, true)
  assert.match(k.metin(kac), /Plan okunamadı: .*\.\./)
  const exe = await k.bilgi.handler({ file: 'virus.exe' }, {})
  assert.match(k.metin(exe), /uzantı/)
})

test('SemaInsa: köken/parça akışı ve genislet', async () => {
  const k = insaKur()
  // Köken yokken
  assert.match(k.metin(await k.insa.handler({ file: 'ev.schem', part: 2 }, {})), /önce schematic_build/)
  const yok = k.si.genislet('building.place_blueprint_resilient', { sema: 'ev.schem', parca: 1 })
  assert.equal(yok?.ok, false)
  // Bağlı değilken
  k.durum.connected = false
  const bagsiz = await k.insa.handler({ file: 'ev.schem', part: 1 }, {})
  assert.match(k.metin(bagsiz), /oyunda değil/)
  assert.equal((bagsiz as any).isError, true)
  k.durum.connected = true

  const r1 = k.metin(await k.insa.handler({ file: 'ev.schem', part: 1 }, {}))
  assert.ok(r1.includes('run_skill {"skillId":"building.place_blueprint_resilient","params":{"sema":"ev.schem","parca":1},"background":true}'), r1)
  assert.match(r1, /Parça 1\/3: 20 blok \(20 stone\)/)
  assert.match(r1, /schematic_build \{"file":"ev.schem","part":2\}/)
  assert.doesNotMatch(r1, /"x"|placements/)
  assert.deepEqual(k.satirlar.at(-1), { t: 'sema_koken', dosya: 'ev.schem', koken: { x: 12, y: 64, z: -4 }, blok: 50, toplamParca: 3 })

  // genislet: placements üretir, sema/parca/izinsiz alanlar atılır, scaffoldItems/cleanup korunur
  const g = k.si.genislet('building.place_blueprint_resilient', {
    sema: 'ev.schem',
    parca: 1,
    scaffoldItems: ['dirt'],
    cleanup: false,
    placements: [{ item: 'tnt', x: 0, y: 0, z: 0 }],
    background: true,
  })
  assert.ok(g && g.ok)
  if (!g || !g.ok) return
  const pl = g.params.placements as { item: string; x: number; y: number; z: number }[]
  assert.equal(pl.length, 20)
  assert.deepEqual(pl[0], { item: 'stone', x: 12, y: 64, z: -4 })
  assert.ok(pl.every((p) => p.item === 'stone' && p.y === 64))
  assert.deepEqual(Object.keys(g.params).sort(), ['cleanup', 'placements', 'scaffoldItems', 'stopOnFailure'])
  assert.equal(g.params.stopOnFailure, false)
  assert.deepEqual(g.params.scaffoldItems, ['dirt'])
  assert.deepEqual(k.satirlar.at(-1), { t: 'sema_insa', dosya: 'ev.schem', parca: 1, blok: 20 })

  // Bot yürüse de parca>1 aynı kökeni kullanır; ad büyük/küçük harf duyarsız
  k.durum.position = { x: 500, y: 70, z: 500 }
  const r3 = k.metin(await k.insa.handler({ file: 'ev.schem', part: 3 }, {}))
  assert.match(r3, /Parça 3\/3: 10 blok/)
  assert.match(r3, /Bu son parça/)
  const g3 = k.si.genislet('building.place_blueprint', { sema: 'EV.schem', parca: 3, scaffoldItems: ['dirt'] })
  assert.ok(g3 && g3.ok)
  if (!g3 || !g3.ok) return
  const pl3 = g3.params.placements as { x: number; y: number; z: number }[]
  assert.equal(pl3.length, 10)
  assert.ok(pl3.every((p) => p.y === 65 && p.x >= 12 && p.x <= 16 && p.z >= -4 && p.z <= 0))
  assert.equal('scaffoldItems' in g3.params, false) // düz place_blueprint şemasında yok
  // Tüm parçalar birlikte planın tamamı, tekrarsız
  const g2 = k.si.genislet('building.place_blueprint_resilient', { sema: 'ev.schem', parca: 2 })
  assert.ok(g2 && g2.ok)
  if (!g2 || !g2.ok) return
  const hepsi = [...pl, ...(g2.params.placements as typeof pl), ...(pl3 as typeof pl)]
  assert.equal(new Set(hepsi.map((p) => `${p.x},${p.y},${p.z}`)).size, 50)
  assert.deepEqual(k.si.ozet(), { aktif: 'ev.schem', parca: 2, toplamParca: 3 })

  // Dokunulmayanlar ve retler
  assert.equal(k.si.genislet('building.place_blueprint', { placements: [{ item: 'stone', x: 1, y: 2, z: 3 }] }), null)
  assert.equal(k.si.genislet('movement.goto', { sema: 'ev.schem', parca: 1 }), null)
  assert.equal(k.si.genislet('building.place_blueprint', null), null)
  const disari = k.si.genislet('building.place_blueprint_resilient', { sema: 'ev.schem', parca: 4 })
  assert.equal(disari?.ok, false)
  assert.match((disari as { mesaj: string }).mesaj, /aralık dışı/)
  assert.equal(k.si.genislet('building.place_blueprint_resilient', { sema: 'baska.schem', parca: 1 })?.ok, false)
  assert.equal(k.si.genislet('building.place_blueprint_resilient', { sema: 'ev.schem', parca: '1' })?.ok, false)
  assert.match(k.metin(await k.insa.handler({ file: 'ev.schem', part: 9 }, {})), /aralık dışı/)

  // Başka plana parca 1 → aktif değişir; eski plan parca 2 reddedilir
  const rb = k.metin(await k.insa.handler({ file: 'baska.schem', part: 1 }, {}))
  assert.match(rb, /Parça 1\/1: 1 blok \(1 oak_planks\)/)
  assert.match(rb, /Envanterde eksik: 1 oak_planks/)
  assert.match(k.metin(await k.insa.handler({ file: 'ev.schem', part: 2 }, {})), /önce schematic_build/)
  const gb = k.si.genislet('building.place_blueprint_resilient', { sema: 'baska.schem', parca: 1 })
  assert.ok(gb && gb.ok)
  if (gb && gb.ok) assert.deepEqual(gb.params.placements, [{ item: 'oak_planks', x: 502, y: 70, z: 500 }])
})

test('SemaInsa: okunamayan plan schematic_build\'da da ret metni; köken kurulmaz', async () => {
  const k = insaKur()
  fs.writeFileSync(path.join(k.kok, 'bozuk.schem'), Buffer.from('çöp'))
  const r = await k.insa.handler({ file: 'bozuk.schem', part: 1 }, {})
  assert.equal((r as any).isError, true)
  assert.match(k.metin(r), /Plan okunamadı/)
  assert.deepEqual(k.si.ozet(), { aktif: null, parca: 0, toplamParca: 0 })
})
