// A01-4: the stateId template cache must give exactly what Movements.getBlock gives,
// and A* must find the identical path (also with the door wrapper on top).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { Vec3 } from 'vec3'
import { installBlockTemplateCache } from './movement-block-cache.js'

const require = createRequire(import.meta.url)
const VERSION = '26.3'
const { Movements, goals } = require('mineflayer-pathfinder')
const AStar = require('mineflayer-pathfinder/lib/astar')
const Move = require('mineflayer-pathfinder/lib/move')

function world(): any {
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
  const state = (name: string, props?: Record<string, string>): number => {
    const block = registry.blocksByName[name]
    if (!props) return block.defaultState
    const B = require('prismarine-block')(registry)
    return B.fromProperties(name, props, 0).stateId
  }
  const ids = {
    stone: state('stone'), dirt: state('dirt'), grass: state('grass_block'), gravel: state('gravel'), water: state('water'),
    cave: state('cave_air'), fence: state('oak_fence'), ladder: state('ladder'), slab: state('stone_slab'), carpet: state('white_carpet'),
    lava: state('lava'), short: state('short_grass'), doorLow: state('oak_door', { half: 'lower', open: 'false', facing: 'north', hinge: 'left', powered: 'false' }),
    doorUp: state('oak_door', { half: 'upper', open: 'false', facing: 'north', hinge: 'left', powered: 'false' }),
    gateOpen: state('oak_fence_gate', { open: 'true', facing: 'north', in_wall: 'false', powered: 'false' })
  }
  let seed = 99
  const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  for (let cx = -2; cx <= 2; cx++) for (let cz = -2; cz <= 2; cz++) {
    const chunk = new Chunk({ minY: -64, worldHeight: 384 })
    const p = new Vec3(0, 0, 0)
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
      const wx = cx * 16 + x
      const wz = cz * 16 + z
      const h = 64 + Math.floor(3 * Math.sin(wx / 8) + 2 * Math.cos(wz / 6))
      p.x = x; p.z = z
      for (let y = 50; y <= h; y++) { p.y = y; chunk.setBlockStateId(p, y < h - 2 ? ids.stone : y < h ? ids.dirt : ids.grass) }
      const r = rnd()
      p.y = h + 1
      if (r < 0.04) chunk.setBlockStateId(p, ids.fence)
      else if (r < 0.06) chunk.setBlockStateId(p, ids.slab)
      else if (r < 0.08) chunk.setBlockStateId(p, ids.carpet)
      else if (r < 0.12) chunk.setBlockStateId(p, ids.short)
      else if (r < 0.13) chunk.setBlockStateId(p, ids.gravel)
      else if (r < 0.14) { p.y = h; chunk.setBlockStateId(p, ids.water) }
      else if (r < 0.145) { p.y = h; chunk.setBlockStateId(p, ids.lava) }
      else if (r < 0.15) { chunk.setBlockStateId(p, ids.ladder); p.y = h + 2; chunk.setBlockStateId(p, ids.ladder) }
      else if (r < 0.16) { p.y = h - 1; chunk.setBlockStateId(p, ids.cave) }
    }
    // A wall with a door and an open gate across the middle of chunk (0,0).
    if (cx === 0 && cz === 0) {
      for (let x = 0; x < 16; x++) {
        const wx = x
        const h = 64 + Math.floor(3 * Math.sin(wx / 8) + 2 * Math.cos(8 / 6))
        for (const dy of [1, 2, 3]) { p.x = x; p.z = 8; p.y = h + dy; chunk.setBlockStateId(p, ids.stone) }
        if (x === 5) { p.y = h + 1; chunk.setBlockStateId(p, ids.doorLow); p.y = h + 2; chunk.setBlockStateId(p, ids.doorUp) }
        if (x === 11) { p.y = h + 1; chunk.setBlockStateId(p, ids.gateOpen); p.y = h + 2; chunk.setBlockStateId(p, ids.cave) }
      }
    }
    bot.world.setColumn(cx, cz, chunk)
  }
  const ground = (x: number, z: number): number => { for (let y = 80; y > 50; y--) { const b = bot.blockAt(new Vec3(x, y, z)); if (b && b.boundingBox === 'block') return y } return 50 }
  bot.entity = { position: new Vec3(0.5, ground(0, 0) + 1, 0.5), velocity: new Vec3(0, 0, 0), onGround: true, yaw: 0, pitch: 0, height: 1.8, width: 0.6, effects: {} }
  bot.entities = {}
  bot.inventory = { slots: new Array(46).fill(null), items: () => [] }
  bot.pathfinder = { bestHarvestTool: () => null }
  bot.food = 20
  bot.health = 20
  return { bot, ground }
}

// The door wrapper of mineflayer-body (enableDoorPassing), reproduced: writes flags on the returned object.
function withDoors(bot: any, m: any): any {
  const blocks = bot.registry.blocksArray as Array<{ id: number; name: string }>
  const doors = new Set(blocks.filter((b) => b.name.endsWith('_door') && b.name !== 'iron_door').map((b) => b.id))
  const gates = new Set(blocks.filter((b) => b.name.endsWith('_fence_gate')).map((b) => b.id))
  for (const id of doors) m.openable.add(id)
  m.canOpenDoors = true
  const base = m.getBlock.bind(m)
  m.getBlock = (pos: any, dx: number, dy: number, dz: number) => {
    const b = base(pos, dx, dy, dz)
    if (b?.type === undefined || (!doors.has(b.type) && !gates.has(b.type))) return b
    const props = typeof b.getProperties === 'function' ? b.getProperties() : {}
    if (props.open === true || props.open === 'true') { b.safe = true; b.physical = false; b.openable = false } else if (doors.has(b.type) && props.half === 'upper') b.safe = true
    return b
  }
  return m
}

const fields = ['replaceable', 'canFall', 'safe', 'physical', 'liquid', 'climbable', 'height', 'openable', 'type', 'name', 'stateId', 'boundingBox', 'hardness', 'diggable', 'transparent']

test('cached Movements.getBlock equals the original block by block (flags, height, position)', () => {
  const { bot } = world()
  const plain = new Movements(bot)
  const fast = new Movements(bot)
  assert.equal(installBlockTemplateCache(bot, fast), true)
  let compared = 0
  for (let x = -30; x <= 30; x += 3) for (let z = -30; z <= 30; z += 3) for (let y = 55; y <= 72; y++) {
    const pos = new Vec3(x, y, z)
    for (const [dx, dy, dz] of [[0, 0, 0], [1, -1, 0], [0, 2, -1]] as const) {
      const a = plain.getBlock(pos, dx, dy, dz)
      const b = fast.getBlock(pos, dx, dy, dz)
      for (const f of fields) assert.deepEqual(b[f], a[f], `${f} at ${x + dx},${y + dy},${z + dz}`)
      assert.deepEqual(b.position, a.position)
      assert.deepEqual(b.shapes, a.shapes)
      compared++
    }
  }
  // Outside loaded chunks and null pos: the same "missing" record.
  assert.deepEqual(fast.getBlock(new Vec3(500, 64, 500), 0, 1, 0), plain.getBlock(new Vec3(500, 64, 500), 0, 1, 0))
  assert.deepEqual(fast.getBlock(null, 0, 2, 0), plain.getBlock(null, 0, 2, 0))
  assert.ok(compared > 7000, `compared ${compared}`)
})

test('A* finds the identical path with the cache, also through the door wrapper; templates stay untouched', () => {
  const { bot, ground } = world()
  const make = (cached: boolean): any => {
    const m = new Movements(bot)
    m.canDig = false
    m.allowEntityDetection = false
    m.allow1by1towers = false
    if (cached) installBlockTemplateCache(bot, m)
    return withDoors(bot, m)
  }
  const start = bot.entity.position.floored()
  const targets = [[30, 25], [-28, 20], [5, 20], [11, 22], [-20, -25], [25, -10]]
  for (const [tx, tz] of targets) {
    const goal = new goals.GoalNear(tx, ground(tx!, tz!) + 1, tz, 1)
    const run = (cached: boolean) => new AStar(new Move(start.x, start.y, start.z, 0, 0), make(cached), goal, 5000, 1e9, -1).compute()
    const a = run(false)
    const b = run(true)
    assert.equal(b.status, a.status, `status to ${tx},${tz}`)
    assert.deepEqual(b.path.map((p: any) => [p.x, p.y, p.z]), a.path.map((p: any) => [p.x, p.y, p.z]), `path to ${tx},${tz}`)
    assert.equal(b.cost, a.cost)
    assert.equal(b.visitedNodes, a.visitedNodes)
  }
  // The door wrapper wrote flags only on the per-call objects.
  const m = make(true)
  const doorLow = bot.registry.blocksByName.oak_door.id
  m.getBlock(new Vec3(5, ground(5, 8), 8), 0, 2, 0)
  for (const t of (m.blockTemplateCache as Map<number, any>).values()) {
    if (t.type === doorLow && t.getProperties().half === 'upper') assert.equal(t.safe, false)
  }
})
