// Gorev 18 A.3-1: prismarine-chunk #349 (isik nibble bayt sirasi). Vanilya isik bolumu 2048 baytlik bir nibble
// dizisidir: indeks = (y&15)<<8 | z<<4 | x, bayt = indeks>>1, cift indeks ALT nibble (x=0 -> 0. baytin alt nibble'i).
// #349'dan once 26.3 dahil her surumde bayt dizisi buyuk-endian long olarak okunuyordu (her 8 bayt ters), deger yalniz
// tek duze bolgede (yeralti 0, acik gok 15) dogru cikiyordu. Geri donus: eski tgz (vendor-stack lock'ta #349 adimi yok).
import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { Vec3 } = require('vec3')
const VERSION = '26.3'
const registry = require('prismarine-registry')(VERSION)
const Chunk = require('prismarine-chunk')(registry)

const BASE_Y = 64 // isik bolumu indeksi (64 - (-64)) / 16 + 1 = 9
const sky = (x: number, y: number, z: number): number => (x + z * 3 + y * 5 + 1) & 15
const blk = (x: number, y: number, z: number): number => (15 - x + y * 2 + z) & 15

/** Vanilya sirasiyla elle kurulan 2048 baytlik isik bolumu. */
function vanillaNibbles(f: (x: number, y: number, z: number) => number): Uint8Array {
  const out = new Uint8Array(2048)
  for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
    const i = (y << 8) | (z << 4) | x
    const v = f(x, y, z) & 15
    out[i >> 1] = (out[i >> 1] ?? 0) | ((i & 1) ? (v << 4) : v)
  }
  return out
}

function newColumn(): any {
  return new Chunk({ minY: -64, worldHeight: 384 })
}

/** Yalniz BASE_Y bolumunde isik maskesi olan bir dumpLight cikisi (maskeleri kutuphaneye urettiriyoruz). */
function masks(): any {
  const c = newColumn()
  c.setSkyLight(new Vec3(0, BASE_Y, 0), 1)
  c.setBlockLight(new Vec3(0, BASE_Y, 0), 1)
  const d = c.dumpLight()
  assert.equal(d.skyLight.length, 1)
  assert.equal(d.blockLight.length, 1)
  return d
}

test('26.3 isik: vanilya baytlari (x=0 = 0. baytin alt nibble\'i) getSkyLight/getBlockLight ile dogru okunur', () => {
  const d = masks()
  const c = newColumn()
  c.loadParsedLight([vanillaNibbles(sky)], [vanillaNibbles(blk)], d.skyLightMask, d.blockLightMask, d.emptySkyLightMask, d.emptyBlockLightMask)
  for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
    const p = new Vec3(x, BASE_Y + y, z)
    assert.equal(c.getSkyLight(p), sky(x, y, z), `sky ${x},${y},${z}`)
    assert.equal(c.getBlockLight(p), blk(x, y, z), `block ${x},${y},${z}`)
  }
})

test('26.3 isik: tek bayt ornegi; 0. bayt 0x21 -> x=0 gok 1, x=1 gok 2, x=2..15 sifir', () => {
  const d = masks()
  const raw = new Uint8Array(2048)
  raw[0] = 0x21
  const c = newColumn()
  c.loadParsedLight([raw], [new Uint8Array(2048)], d.skyLightMask, d.blockLightMask, d.emptySkyLightMask, d.emptyBlockLightMask)
  assert.equal(c.getSkyLight(new Vec3(0, BASE_Y, 0)), 1)
  assert.equal(c.getSkyLight(new Vec3(1, BASE_Y, 0)), 2)
  // eski (ters bayt sirasi) okumada bu deger x=14/15'e (ayni long'un son baytina) dusuyordu
  assert.equal(c.getSkyLight(new Vec3(14, BASE_Y, 0)), 0)
  assert.equal(c.getSkyLight(new Vec3(15, BASE_Y, 0)), 0)
})

test('26.3 isik: setSkyLight/setBlockLight -> dumpLight vanilya baytlarini yazar, dump/load gidis-donus ayni', () => {
  const a = newColumn()
  for (let y = 0; y < 16; y++) for (let z = 0; z < 16; z++) for (let x = 0; x < 16; x++) {
    const p = new Vec3(x, BASE_Y + y, z)
    a.setSkyLight(p, sky(x, y, z))
    a.setBlockLight(p, blk(x, y, z))
  }
  const d = a.dumpLight()
  assert.deepEqual(Array.from(d.skyLight[0]), Array.from(vanillaNibbles(sky)))
  assert.deepEqual(Array.from(d.blockLight[0]), Array.from(vanillaNibbles(blk)))
  const b = newColumn()
  b.loadParsedLight(d.skyLight, d.blockLight, d.skyLightMask, d.blockLightMask, d.emptySkyLightMask, d.emptyBlockLightMask)
  for (let y = 0; y < 16; y += 3) for (let z = 0; z < 16; z += 2) for (let x = 0; x < 16; x++) {
    const p = new Vec3(x, BASE_Y + y, z)
    assert.equal(b.getSkyLight(p), sky(x, y, z))
    assert.equal(b.getBlockLight(p), blk(x, y, z))
  }
})

test('26.3 isik: tek duze bolgeler (0 ve 15) eskisi gibi', () => {
  const d = masks()
  const c = newColumn()
  c.loadParsedLight([new Uint8Array(2048).fill(0xff)], [new Uint8Array(2048)], d.skyLightMask, d.blockLightMask, d.emptySkyLightMask, d.emptyBlockLightMask)
  assert.equal(c.getSkyLight(new Vec3(7, BASE_Y + 9, 3)), 15)
  assert.equal(c.getBlockLight(new Vec3(7, BASE_Y + 9, 3)), 0)
})
