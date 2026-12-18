// Gorev 10 SU devam 2: block_place giderken koyulan blok istemci dunyasina yazilir (vanilya BlockItem.place istemci
// tahmini; Grim CheckManagerListener.java:711 handleQueuedPlaces -> BlockPlace.java:611 updateBlock, o tikin hareketinden
// once). Gorev 11: tam kup disi bloklar (slab/stairs/door/trapdoor/torch/ladder/carpet) vanilya getStateForPlacement
// durumuyla; eski (yalniz tam kup): MCAI_PLACE_PREDICT_SHAPES_LEGACY=1. Gercek (yamali) mineflayer physics + blocks eklentileri sahte bot uzerinde. Eski: MCAI_PLACE_PREDICT_LEGACY=1.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { Vec3 } = require('vec3')
const VERSION = '26.3'
const DEST = new Vec3(5, 64, 4)

interface FakeOpts { shapesLegacy?: boolean; item?: string; yaw?: number; setup?: (chunk: any, state: (name: string) => number, registry: any) => void }

function fakeBot(legacy: boolean, botPos = new Vec3(4.6, 64, 4.7), opts: FakeOpts = {}): { bot: any; sent: string[]; state: (name: string) => number } {
  const old = process.env.MCAI_PLACE_PREDICT_LEGACY
  const oldShapes = process.env.MCAI_PLACE_PREDICT_SHAPES_LEGACY
  if (legacy) process.env.MCAI_PLACE_PREDICT_LEGACY = '1'
  else delete process.env.MCAI_PLACE_PREDICT_LEGACY
  if (opts.shapesLegacy) process.env.MCAI_PLACE_PREDICT_SHAPES_LEGACY = '1'
  else delete process.env.MCAI_PLACE_PREDICT_SHAPES_LEGACY
  try {
    const registry = require('prismarine-registry')(VERSION)
    const state = (name: string): number => registry.blocksByName[name].defaultState
    const bot: any = new EventEmitter()
    Object.assign(bot, { registry, version: VERSION, majorVersion: VERSION, supportFeature: registry.supportFeature })
    const sent: string[] = []
    bot._client = new EventEmitter()
    bot._client.write = (name: string) => { sent.push(name) }
    bot._client.state = 'play'
    bot.game = { minY: -64, height: 384, dimension: 'overworld' }
    require('mineflayer/lib/plugins/blocks.js')(bot, { version: VERSION, hideErrors: true })
    bot._client.emit('login', { worldState: { dimension: 'minecraft:overworld', name: 'minecraft:overworld' }, dimension: 'minecraft:overworld', worldName: 'minecraft:overworld' })
    const Chunk = require('prismarine-chunk')(registry)
    const chunk = new Chunk({ minY: -64, worldHeight: 384 })
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) chunk.setBlockStateId(new Vec3(x, 63, z), state('dirt'))
    chunk.setBlockStateId(DEST, state('water') + 1) // akan su (seviye 1), selaledeki (41,60,-118) gibi
    opts.setup?.(chunk, state, registry)
    bot.world.setColumn(0, 0, chunk)
    bot.entity = { position: botPos, velocity: new Vec3(0, 0, 0), width: 0.6, height: 1.8, effects: {}, yaw: opts.yaw ?? 0, pitch: 0 }
    require('mineflayer/lib/plugins/physics.js')(bot, { physicsEnabled: false })
    const Item = require('prismarine-item')(registry)
    bot.heldItem = new Item(registry.itemsByName[opts.item ?? 'cobblestone'].id, 64)
    bot.inventory = { slots: [] }
    return { bot, sent, state }
  } finally {
    if (old === undefined) delete process.env.MCAI_PLACE_PREDICT_LEGACY
    else process.env.MCAI_PLACE_PREDICT_LEGACY = old
    if (oldShapes === undefined) delete process.env.MCAI_PLACE_PREDICT_SHAPES_LEGACY
    else process.env.MCAI_PLACE_PREDICT_SHAPES_LEGACY = oldShapes
  }
}

const place = (bot: any): void => bot._client.write('block_place', { location: { x: 5, y: 63, z: 4 }, direction: 1, hand: 0, cursorX: 0.5, cursorY: 1, cursorZ: 0.5 })

test('yerlestirme tahmini: su hucresine koyulan tas block_place aninda dunyada (eski bayrakla su kalir)', () => {
  const yeni = fakeBot(false)
  place(yeni.bot)
  assert.deepEqual(yeni.sent, ['block_place'])
  assert.equal(yeni.bot.blockAt(DEST).name, 'cobblestone')
  const eski = fakeBot(true)
  place(eski.bot)
  assert.equal(eski.bot.blockAt(DEST).name, 'water', 'eski davranis: sunucu cevabina kadar su (Grim ise tasi o tikte uygular)')
})

test('yerlestirme tahmini: sunucu cevabi eski -> yeni olarak gorulur (place_block dogrulamasi bozulmaz), ret geri alinir', () => {
  const { bot, state } = fakeBot(false)
  place(bot)
  let seen: [string, string] | undefined
  bot.once(`blockUpdate:${DEST}`, (oldBlock: any, newBlock: any) => { seen = [oldBlock.name, newBlock.name] })
  bot._client.emit('block_change', { location: { x: 5, y: 64, z: 4 }, type: state('cobblestone') })
  assert.deepEqual(seen, ['water', 'cobblestone'])
  // Ret: sunucu hucrenin gercek halini (su) gonderir -> tahmin silinir.
  const r = fakeBot(false)
  place(r.bot)
  r.bot._client.emit('block_change', { location: { x: 5, y: 64, z: 4 }, type: r.state('water') + 1 })
  assert.equal(r.bot.blockAt(DEST).name, 'water')
})

test('yerlestirme tahmini: hucre botun kutusuyla kesisiyorsa tahmin yok (vanilya isUnobstructed)', () => {
  const { bot } = fakeBot(false, new Vec3(5.5, 64, 4.5))
  place(bot)
  assert.equal(bot.blockAt(DEST).name, 'water')
})

// ---- Gorev 11: tam kup disi bloklar ----
// Yuz indeksleri (Direction): 0 down, 1 up, 2 north, 3 south, 4 west, 5 east. Mineflayer yaw 0 = kuzey (-Z),
// PI/2 = bati, PI = guney, 3PI/2 = dogu (bakis vektoru (-sin yaw, -cos yaw)).
const YAW_EAST = 3 * Math.PI / 2
const YAW_SOUTH = Math.PI
type Cell = [number, number, number]
const STONE_EAST = (c: any, st: (n: string) => number): void => { c.setBlockStateId(new Vec3(6, 64, 4), st('stone')) } // yan yuz referansi
const STONE_ABOVE = (c: any, st: (n: string) => number): void => { c.setBlockStateId(new Vec3(5, 65, 4), st('stone')) } // DOWN yuz referansi
const waterSource = (c: any, st: (n: string) => number): void => { c.setBlockStateId(DEST, st('water')) }
const both = (...fs: Array<(c: any, st: (n: string) => number) => void>) => (c: any, st: (n: string) => number): void => { for (const f of fs) f(c, st) }

function koy(item: string, opts: FakeOpts & { face?: number; cursorY?: number; ref?: Cell; pos?: any; legacy?: boolean } = {}): any {
  const face = opts.face ?? 1
  const ref: Cell = opts.ref ?? (face === 1 ? [5, 63, 4] : face === 0 ? [5, 65, 4] : [6, 64, 4])
  const f = fakeBot(opts.legacy ?? false, opts.pos, { ...opts, item })
  f.bot._client.write('block_place', { location: { x: ref[0], y: ref[1], z: ref[2] }, direction: face, hand: 0, cursorX: 0.5, cursorY: opts.cursorY ?? (face === 1 ? 1 : face === 0 ? 0 : 0.5), cursorZ: 0.5 })
  return f
}
const props = (bot: any, pos: any = DEST): Record<string, unknown> => ({ name: bot.blockAt(pos).name, ...bot.blockAt(pos).getProperties() })

test('sekil tahmini: yarim blok yuz/cursorY kurali, su kaynaginda waterlogged, eski bayrakta tahmin yok', () => {
  assert.deepEqual(props(koy('oak_slab').bot), { name: 'oak_slab', type: 'bottom', waterlogged: false }, 'UP -> bottom (akan suda waterlogged degil)')
  assert.equal(props(koy('oak_slab', { face: 0, setup: STONE_ABOVE }).bot).type, 'top', 'DOWN -> top')
  assert.equal(props(koy('oak_slab', { face: 4, cursorY: 0.7, setup: STONE_EAST }).bot).type, 'top', 'yan yuz ust yari -> top')
  assert.equal(props(koy('oak_slab', { face: 4, cursorY: 0.5, setup: STONE_EAST }).bot).type, 'bottom', 'yan yuz 0,5 -> bottom (<= 0,5)')
  assert.deepEqual(props(koy('stone_slab', { setup: waterSource }).bot), { name: 'stone_slab', type: 'bottom', waterlogged: true }, 'su kaynagi -> waterlogged')
  assert.equal(koy('oak_slab', { shapesLegacy: true }).bot.blockAt(DEST).name, 'water', 'MCAI_PLACE_PREDICT_SHAPES_LEGACY=1: yalniz tam kup')
  assert.equal(koy('oak_slab', { legacy: true }).bot.blockAt(DEST).name, 'water', 'MCAI_PLACE_PREDICT_LEGACY=1: hic tahmin yok')
  // Tam kup Gorev 10 davranisi sekil bayragindan bagimsiz.
  assert.equal(koy('cobblestone', { shapesLegacy: true }).bot.blockAt(DEST).name, 'cobblestone')
})

test('sekil tahmini: merdiven yatay bakis yonu + yarim, komsu merdivende tahmin yok', () => {
  assert.deepEqual(props(koy('oak_stairs', { yaw: YAW_EAST }).bot), { name: 'oak_stairs', facing: 'east', half: 'bottom', shape: 'straight', waterlogged: false })
  assert.deepEqual(props(koy('stone_stairs', { yaw: YAW_SOUTH, face: 0, setup: STONE_ABOVE }).bot), { name: 'stone_stairs', facing: 'south', half: 'top', shape: 'straight', waterlogged: false })
  assert.equal(props(koy('oak_stairs', { yaw: Math.PI / 2 + 0.6 }).bot).facing, 'west', 'yaw 124 derece notch 56 -> bati')
  const komsu = koy('oak_stairs', { setup: (c: any, st: any) => { c.setBlockStateId(new Vec3(5, 64, 5), st('oak_stairs')) } })
  assert.equal(komsu.bot.blockAt(DEST).name, 'water', 'komsu merdiven: sekil (inner/outer) hesaplanmaz, tahmin yok')
  assert.equal(koy('oak_stairs', { shapesLegacy: true }).bot.blockAt(DEST).name, 'water')
})

test('sekil tahmini: kapi iki hucre birlikte (lower+upper), sunucu cevabi ikisini de bitirir, kiziltasta tahmin yok', () => {
  const { bot, state } = koy('oak_door', { yaw: YAW_EAST })
  const UP = DEST.offset(0, 1, 0)
  assert.deepEqual(props(bot), { name: 'oak_door', facing: 'east', half: 'lower', hinge: 'left', open: false, powered: false })
  assert.deepEqual(props(bot, UP), { name: 'oak_door', facing: 'east', half: 'upper', hinge: 'left', open: false, powered: false })
  // Ret: sunucu yalniz tiklanan + alt hucreyi yeniden gonderir; ust hucre de geri alinir.
  bot._client.emit('block_change', { location: { x: 5, y: 64, z: 4 }, type: state('water') + 1 })
  assert.equal(bot.blockAt(DEST).name, 'water')
  assert.equal(bot.blockAt(UP).name, 'air')
  // Basari: ust hucrenin guncellemesi once gelse de alt hucre eski -> yeni olarak gorulur.
  const k = koy('iron_door', { yaw: YAW_SOUTH })
  const ironUpper = k.bot.registry.blocksByName.iron_door
  assert.equal(k.bot.blockAt(UP).name, 'iron_door')
  let seen: [string, string] | undefined
  k.bot.once(`blockUpdate:${DEST}`, (o: any, n: any) => { seen = [o.name, n.name] })
  k.bot._client.emit('block_change', { location: { x: 5, y: 65, z: 4 }, type: ironUpper.minStateId })
  k.bot._client.emit('block_change', { location: { x: 5, y: 64, z: 4 }, type: ironUpper.defaultState })
  assert.deepEqual(seen, ['water', 'iron_door'])
  const lever = koy('oak_door', { setup: (c: any, st: any) => { c.setBlockStateId(new Vec3(7, 64, 4), st('lever')) } })
  assert.equal(lever.bot.blockAt(DEST).name, 'water', 'kaldirac 2 blok icinde: kapi acik konabilir, tahmin yok')
  const tavan = koy('oak_door', { setup: (c: any, st: any) => { c.setBlockStateId(UP, st('stone')) } })
  assert.equal(tavan.bot.blockAt(DEST).name, 'water', 'ust hucre dolu: kapi konmaz')
  assert.equal(koy('oak_door', { shapesLegacy: true }).bot.blockAt(UP).name, 'air')
})

test('sekil tahmini: tuzak kapi yan yuz / ust-alt yuz kurallari', () => {
  assert.deepEqual(props(koy('oak_trapdoor', { face: 4, cursorY: 0.8, setup: STONE_EAST }).bot), { name: 'oak_trapdoor', facing: 'west', half: 'top', open: false, powered: false, waterlogged: false })
  assert.deepEqual(props(koy('oak_trapdoor', { yaw: YAW_EAST }).bot), { name: 'oak_trapdoor', facing: 'west', half: 'bottom', open: false, powered: false, waterlogged: false }, 'UP: yon ters, bottom')
  assert.deepEqual(props(koy('iron_trapdoor', { yaw: YAW_SOUTH, face: 0, setup: both(STONE_ABOVE, waterSource) }).bot), { name: 'iron_trapdoor', facing: 'north', half: 'top', open: false, powered: false, waterlogged: true })
})

test('sekil tahmini: mesale (duvar/ayakta, varyantlar), su ve DOWN yuzunde tahmin yok; merdiven ve hali', () => {
  const air = (c: any): void => { c.setBlockStateId(DEST, 0) }
  assert.equal(props(koy('torch', { setup: air }).bot).name, 'torch')
  assert.deepEqual(props(koy('soul_torch', { face: 4, setup: both(air, STONE_EAST) }).bot), { name: 'soul_wall_torch', facing: 'west' })
  assert.deepEqual(props(koy('copper_torch', { face: 4, setup: both(air, STONE_EAST) }).bot), { name: 'copper_wall_torch', facing: 'west' })
  assert.deepEqual(props(koy('redstone_torch', { face: 4, setup: both(air, STONE_EAST) }).bot), { name: 'redstone_wall_torch', facing: 'west', lit: true })
  assert.equal(koy('torch', { face: 0, setup: both(air, STONE_ABOVE) }).bot.blockAt(DEST).name, 'air', 'DOWN: tahmin yok')
  assert.equal(koy('torch').bot.blockAt(DEST).name, 'water', 'suya mesale konmaz')
  assert.deepEqual(props(koy('ladder', { face: 4, setup: both(waterSource, STONE_EAST) }).bot), { name: 'ladder', facing: 'west', waterlogged: true })
  assert.equal(koy('ladder').bot.blockAt(DEST).name, 'water', 'merdiven (ladder) ust yuze konmaz')
  assert.equal(props(koy('red_carpet', { setup: air }).bot).name, 'red_carpet')
})

test('sekil tahmini: komsuya baglanan bloklar (cit, duvar, cam panel, demir parmaklik) tahmin edilmez; kutu kesisimi gercek sekille', () => {
  for (const item of ['oak_fence', 'cobblestone_wall', 'glass_pane', 'iron_bars', 'oak_fence_gate']) {
    assert.equal(koy(item).bot.blockAt(DEST).name, 'water', item)
  }
  // Bot hucrenin ust yarisinda (y 64,5): alt yarim blok kesismez ama ust yarim blok kesisir.
  const pos = new Vec3(5.5, 64.5, 4.5)
  assert.equal(koy('oak_slab', { pos }).bot.blockAt(DEST).name, 'oak_slab')
  assert.equal(koy('oak_slab', { pos, face: 0, setup: STONE_ABOVE }).bot.blockAt(DEST).name, 'water')
})
