// Gorev 5 P12: A* lav komsusu hucrelere dugum koymaz; lav kacisi en yakin sağlam hucreyi secer;
// A01-4 sablon onbellegi her lav seviyesinde orijinal getBlock ile ayni bayraklari verir.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { Vec3 } from 'vec3'
import { installLavaAvoidance, lavaExitCells, lavaRisk, lavaStateIds } from './lava-avoid.js'
import { installBlockTemplateCache } from './movement-block-cache.js'

const require = createRequire(import.meta.url)
const VERSION = '26.3'
const { Movements, goals } = require('mineflayer-pathfinder')
const AStar = require('mineflayer-pathfinder/lib/astar')
const Move = require('mineflayer-pathfinder/lib/move')

/** Flat stone floor at y63 (feet y64) over chunks -2..1; `paint` sets extra blocks. */
function world(paint: (set: (x: number, y: number, z: number, name: string, props?: Record<string, string>) => void) => void): any {
  const registry = require('prismarine-registry')(VERSION)
  const bot: any = new EventEmitter()
  Object.assign(bot, { registry, version: VERSION, majorVersion: VERSION, supportFeature: registry.supportFeature })
  bot._client = new EventEmitter()
  bot._client.write = () => undefined
  bot._client.state = 'play'
  bot.game = { minY: -64, height: 384, dimension: 'overworld' }
  require('mineflayer/lib/plugins/blocks.js')(bot, { version: VERSION, hideErrors: true })
  bot._client.emit('login', { worldState: { dimension: 'minecraft:overworld', name: 'minecraft:overworld' }, dimension: 'minecraft:overworld', worldName: 'minecraft:overworld' })
  const Chunk = require('prismarine-chunk')(registry)
  const B = require('prismarine-block')(registry)
  const chunks = new Map<string, any>()
  for (let cx = -2; cx <= 1; cx++) for (let cz = -2; cz <= 1; cz++) {
    const chunk = new Chunk({ minY: -64, worldHeight: 384 })
    const p = new Vec3(0, 0, 0)
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) { p.x = x; p.z = z; for (let y = 58; y <= 63; y++) { p.y = y; chunk.setBlockStateId(p, registry.blocksByName.stone.defaultState) } }
    chunks.set(`${cx},${cz}`, chunk)
  }
  paint((x, y, z, name, props) => {
    const chunk = chunks.get(`${Math.floor(x / 16)},${Math.floor(z / 16)}`)
    const id = props ? B.fromProperties(name, props, 0).stateId : registry.blocksByName[name].defaultState
    chunk.setBlockStateId(new Vec3(x & 15, y, z & 15), id)
  })
  for (const [k, chunk] of chunks) { const [cx, cz] = k.split(',').map(Number); bot.world.setColumn(cx, cz, chunk) }
  bot.entity = { position: new Vec3(-10.5, 64, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, yaw: 0, pitch: 0, height: 1.8, width: 0.6, effects: {} }
  bot.entities = {}
  bot.inventory = { slots: new Array(46).fill(null), items: () => [] }
  bot.pathfinder = { bestHarvestTool: () => null }
  return bot
}

function movements(bot: any, avoid: boolean): any {
  const m = new Movements(bot)
  m.canDig = false
  m.allowEntityDetection = false
  m.allow1by1towers = false
  m.allowParkour = false
  m.scafoldingBlocks = []
  installBlockTemplateCache(bot, m)
  if (avoid) assert.equal(installLavaAvoidance(bot, m), true)
  return m
}

const path = (bot: any, m: any, from: [number, number, number], goal: any): any => new AStar(new Move(from[0], from[1], from[2], 0, 0), m, goal, 20000, 1e9, -1).compute()
const lavaAt = (bot: any) => (x: number, y: number, z: number): boolean => /lava/.test(bot.blockAt(new Vec3(x, y, z))?.name ?? '')

test('lavaRisk: lava beside feet/head forbids, diagonal and floor-level lava cost', () => {
  const cells = new Set<string>()
  const isLava = (x: number, y: number, z: number): boolean => cells.has(`${x},${y},${z}`)
  assert.equal(lavaRisk(isLava, 0, 64, 0), 0)
  cells.add('1,64,0'); assert.equal(lavaRisk(isLava, 0, 64, 0), Infinity); cells.clear()
  cells.add('0,65,-1'); assert.equal(lavaRisk(isLava, 0, 64, 0), Infinity); cells.clear()
  cells.add('0,63,0'); assert.equal(lavaRisk(isLava, 0, 64, 0), Infinity); cells.clear()
  cells.add('1,64,1'); assert.equal(lavaRisk(isLava, 0, 64, 0), 10); cells.clear()
  cells.add('-1,63,0'); assert.equal(lavaRisk(isLava, 0, 64, 0), 6); cells.clear()
  cells.add('0,66,0'); assert.equal(lavaRisk(isLava, 0, 64, 0), 0)
})

test('A* keeps off cells beside a floor-level lava pool (old pathfinder walks along its rim)', () => {
  // Pool x -2..2, z -1..1 at the floor (y63); straight line (-10,0) -> (10,0) crosses it.
  const bot = world((set) => { for (let x = -2; x <= 2; x++) for (let z = -1; z <= 1; z++) set(x, 63, z, 'lava') })
  const goal = new goals.GoalBlock(10, 64, 0)
  const old = path(bot, movements(bot, false), [-11, 64, 0], goal)
  const neu = path(bot, movements(bot, true), [-11, 64, 0], goal)
  assert.equal(old.status, 'success')
  assert.equal(neu.status, 'success')
  const risky = (p: any[]) => p.filter((n) => lavaRisk(lavaAt(bot), n.x, n.y, n.z) > 0).length
  assert.ok(risky(old.path) > 0, 'old path touches the rim')
  assert.equal(risky(neu.path), 0, `new path: ${neu.path.map((n: any) => `${n.x},${n.z}`).join(' ')}`)
  assert.ok(neu.path.every((n: any) => !lavaAt(bot)(n.x, n.y - 1, n.z) && !lavaAt(bot)(n.x, n.y, n.z)))
})

test('A* passes a feet-level lava wall only through a gap with no lava beside it', () => {
  // Lava wall at x=0 (feet and head level) except z 4..6; also a flowing-lava level in the wall.
  const bot = world((set) => {
    for (let z = -30; z <= 30; z++) {
      if (z >= 4 && z <= 6) continue
      for (const y of [64, 65]) set(0, y, z, 'lava', z === 3 ? { level: '3' } : undefined)
    }
  })
  const neu = path(bot, movements(bot, true), [-8, 64, 5], new goals.GoalBlock(8, 64, 5))
  assert.equal(neu.status, 'success')
  for (const n of neu.path) assert.notEqual(lavaRisk(lavaAt(bot), n.x, n.y, n.z), Infinity, `${n.x},${n.y},${n.z}`)
  assert.ok(neu.path.some((n: any) => n.x === 0 && n.z === 5))
  // Moved diagonally past the wall end, the old search may cut the lava corner; the new one never stands at z 4 or 6 on x=0.
  assert.ok(!neu.path.some((n: any) => n.x === 0 && (n.z === 4 || n.z === 6)))
})

test('MCAI_LAVA_AVOID=0 leaves Movements untouched; a lava change clears the memo', () => {
  const bot = world(() => undefined)
  process.env.MCAI_LAVA_AVOID = '0'
  try {
    const m = new Movements(bot)
    assert.equal(installLavaAvoidance(bot, m), false)
    assert.equal(m.lavaAvoidance, undefined)
  } finally { delete process.env.MCAI_LAVA_AVOID }
  const m = movements(bot, true)
  assert.equal(m.lavaAvoidance.risk({ x: 0, y: 64, z: 0 }), 0)
  assert.equal(m.lavaAvoidance.memo.size, 1)
  bot.emit('blockUpdate', { name: 'air' }, { name: 'lava' })
  assert.equal(m.lavaAvoidance.memo.size, 0)
})

test('A01-4 template cache gives the original flags for every lava level (lava stays unsafe, liquid)', () => {
  const levels = Array.from({ length: 16 }, (_, i) => i)
  const bot = world((set) => { levels.forEach((level, i) => set(-20 + i * 2, 64, -20, 'lava', { level: String(level) })) })
  const plain = new Movements(bot)
  const fast = new Movements(bot)
  installBlockTemplateCache(bot, fast)
  for (const [i] of levels.entries()) {
    const pos = new Vec3(-20 + i * 2, 64, -20)
    const a = plain.getBlock(pos, 0, 0, 0)
    const b = fast.getBlock(pos, 0, 0, 0)
    for (const f of ['safe', 'liquid', 'physical', 'replaceable', 'height', 'stateId', 'type']) assert.deepEqual(b[f], a[f], `${f} level ${i}`)
    assert.equal(b.safe, false)
    assert.equal(b.liquid, true)
  }
  assert.equal(lavaStateIds(bot.registry).size, 16)
})

test('lavaExitCells: nearest standable non-lava cell, ledge one up allowed, lava-side cells last', () => {
  // Bot in a 1-deep lava pool x -1..1, z -1..1 (floor y62, lava y63); shore at y64 feet (ledge one up).
  const bot = world((set) => {
    for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) { set(x, 63, z, 'lava'); set(x, 62, z, 'stone') }
    set(2, 64, 0, 'stone'); set(2, 65, 0, 'stone') // wall east at feet+head
  })
  const at = (x: number, y: number, z: number): any => bot.blockAt(new Vec3(x, y, z))
  const cells = lavaExitCells(at, { x: 0.5, y: 63.2, z: 0.5 })
  assert.ok(cells.length > 0)
  const best = cells[0]!
  assert.equal(best.y, 64)
  assert.equal(Math.max(Math.abs(best.x), Math.abs(best.z)), 2)
  assert.ok(!(best.x === 2 && best.z === 0), 'wall cell is not standable')
  assert.ok(cells.every((c) => !/lava/.test(at(c.x, c.y, c.z)?.name ?? '') && at(c.x, c.y - 1, c.z)?.boundingBox === 'block'))
})
