import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { Vec3 } from 'vec3'
import { fastFindBlocks, nonAirStateSet, stateIdSet } from './block-scan.js'

const require = createRequire(import.meta.url)
const VERSION = '26.3'

// Synthetic world on the real vendored stack (same shape as the A01 benchmark harness):
// hills, stone/deepslate, ~6% cave_air holes, coal/iron ores, a few trees.
function syntheticBot(radiusChunks = 2): any {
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
  const state = (name: string): number => registry.blocksByName[name].defaultState
  const ids = { stone: state('stone'), dirt: state('dirt'), grass: state('grass_block'), deepslate: state('deepslate'), coal: state('coal_ore'), iron: state('iron_ore'), oak: state('oak_log'), bedrock: state('bedrock'), cave: state('cave_air') }
  let seed = 4242
  const rnd = (): number => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff
  for (let cx = -radiusChunks; cx <= radiusChunks; cx++) for (let cz = -radiusChunks; cz <= radiusChunks; cz++) {
    const chunk = new Chunk({ minY: -64, worldHeight: 384 })
    const p = new Vec3(0, 0, 0)
    for (let x = 0; x < 16; x++) for (let z = 0; z < 16; z++) {
      const wx = cx * 16 + x
      const wz = cz * 16 + z
      const h = 64 + Math.floor(4 * Math.sin(wx / 9) + 3 * Math.cos(wz / 7))
      p.x = x; p.z = z
      for (let y = -64; y <= h; y++) {
        p.y = y
        let s = y === -64 ? ids.bedrock : y < 0 ? ids.deepslate : y < h - 3 ? ids.stone : y < h ? ids.dirt : ids.grass
        if (y > -60 && y < h - 6) { const r = rnd(); if (r < 0.06) s = ids.cave; else if (r < 0.068) s = ids.coal; else if (r < 0.0705) s = ids.iron }
        chunk.setBlockStateId(p, s)
      }
      if (rnd() < 0.02) for (let t = 1; t <= 5; t++) { p.y = h + t; chunk.setBlockStateId(p, ids.oak) }
    }
    bot.world.setColumn(cx, cz, chunk)
  }
  return bot
}

const same = (a: Vec3[], b: Vec3[]): boolean => a.length === b.length && a.every((p, i) => p.x === b[i]!.x && p.y === b[i]!.y && p.z === b[i]!.z)

test('fastFindBlocks returns exactly what bot.findBlocks returns (named and non-air, several radii/counts)', () => {
  const bot = syntheticBot()
  const registry = bot.registry
  const isAir = (name: string): boolean => name === 'air' || name === 'cave_air' || name === 'void_air'
  const iron = registry.blocksByName.iron_ore.id
  const coal = registry.blocksByName.coal_ore.id
  const oak = registry.blocksByName.oak_log.id
  const points = [new Vec3(0.5, 66, 0.5), new Vec3(7.3, 20.9, -4.2), new Vec3(-12.5, -10, 11.5)]
  let compared = 0
  for (const point of points) {
    for (const [ids, radius, count] of [[[iron], 32, 512], [[coal, iron], 20, 64], [[oak], 28, 16], [[iron], 3, 8]] as Array<[number[], number, number]>) {
      const expected = bot.findBlocks({ point, matching: ids, maxDistance: radius, count })
      const actual = fastFindBlocks(bot, point, radius, count, stateIdSet(registry, ids))
      assert.ok(same(expected, actual), `named ${ids} r${radius} c${count} at ${point}`)
      compared += expected.length
    }
    for (const [radius, count] of [[3, 343], [5, 1331], [8, 256]] as Array<[number, number]>) {
      const expected = bot.findBlocks({ point, matching: (block: any) => !isAir(block.name), maxDistance: radius, count })
      const actual = fastFindBlocks(bot, point, radius, count, nonAirStateSet(registry))
      assert.ok(same(expected, actual), `non-air r${radius} c${count} at ${point}`)
      compared += expected.length
    }
  }
  assert.ok(compared > 1000, `compared ${compared} positions`)
})

test('non-air state set excludes air, cave_air and void_air only', () => {
  const registry = require('prismarine-registry')(VERSION)
  const set = nonAirStateSet(registry)
  for (const name of ['air', 'cave_air', 'void_air']) assert.equal(set.has(registry.blocksByName[name].defaultState), false, name)
  for (const name of ['stone', 'water', 'light', 'oak_log']) assert.equal(set.has(registry.blocksByName[name].defaultState), true, name)
  assert.equal(nonAirStateSet(registry), set, 'cached per registry')
})
