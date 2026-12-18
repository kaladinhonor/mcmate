// Gorev 20 A27(3): craft/smelt stations and fishing water are only used when seen now or before (no lookups through
// walls). Old: MCAI_FAIRPLAY=0.
import test from 'node:test'
import assert from 'node:assert/strict'
import { Vec3 } from 'vec3'
import { runCraftingPrimitive } from './body/primitives-crafting.js'
import { findFishingSpot } from './body/primitives-world.js'

function world(blocks: Map<string, string>) {
  return {
    raycast(from: Vec3, dir: Vec3, range: number, matcher?: (block: any) => boolean) {
      for (let t = 0; t <= range; t += 0.05) {
        const p = from.plus(dir.scaled(t)).floored()
        const name = blocks.get(`${p.x},${p.y},${p.z}`)
        if (!name) continue
        const block = { name, boundingBox: 'block', position: p }
        if (!matcher || matcher(block)) return block
      }
      return null
    }
  }
}

function withFairplay<T>(value: string | undefined, run: () => Promise<T>): Promise<T> {
  const old = process.env.MCAI_FAIRPLAY
  if (value === undefined) delete process.env.MCAI_FAIRPLAY; else process.env.MCAI_FAIRPLAY = value
  return run().finally(() => { if (old === undefined) delete process.env.MCAI_FAIRPLAY; else process.env.MCAI_FAIRPLAY = old })
}

function craftSetup() {
  const tablePos = new Vec3(3, 64, 0) // 2.5 blocks away, behind a stone wall at x=2
  const blocks = new Map<string, string>([['3,64,0', 'crafting_table']])
  for (let y = 63; y <= 67; y++) for (let z = -3; z <= 3; z++) blocks.set(`2,${y},${z}`, 'stone')
  const table = { name: 'crafting_table', position: tablePos, boundingBox: 'block' }
  const bot: any = {
    registry: { itemsByName: { oak_door: { id: 1, name: 'oak_door' } }, blocksByName: { crafting_table: { id: 7 } } },
    entity: { position: new Vec3(0.5, 64, 0.5) },
    world: world(blocks),
    findBlock: ({ maxDistance }: any) => (maxDistance >= 3 ? table : null),
    findBlocks: () => [tablePos],
    blockAt: (p: any) => (p.equals(tablePos) ? table : null),
    inventory: { items: () => [] }
  }
  const body: any = {
    perceptionMode: 'human_equivalent',
    recipeBook: new Map([[1, { displayId: 1, outputItem: 'oak_door', outputCount: 3, width: 2, height: 3, type: 'crafting_shaped' }]]),
    fail: (_s: number, code: string, message: string) => ({ ok: false, code, message }),
    registryNameSuggestions: () => [],
    blockVisible: () => false,
    seenRecently: () => false
  }
  return { body, bot }
}

test('A27(3): 6 blok icindeki duvar arkasi (gorulmemis) tezgah kullanilmaz -> NO_CRAFTING_TABLE', () => withFairplay(undefined, async () => {
  const { body, bot } = craftSetup()
  const result: any = await runCraftingPrimitive(body, bot, { type: 'craft', item: 'oak_door', count: 1 } as any, Date.now(), new AbortController().signal)
  assert.equal(result?.code, 'NO_CRAFTING_TABLE', JSON.stringify(result))
}))

function fishSetup(wall: boolean) {
  const blocks = new Map<string, string>()
  const water: Vec3[] = []
  // a 9x9 lake at y=62, x 10..18 (surface y=62, air above)
  for (let x = 10; x <= 18; x++) for (let z = -4; z <= 4; z++) { blocks.set(`${x},62,${z}`, 'water'); water.push(new Vec3(x, 62, z)) }
  // shore floor around
  for (let x = 4; x <= 22; x++) for (let z = -8; z <= 8; z++) if (!blocks.has(`${x},62,${z}`)) blocks.set(`${x},62,${z}`, 'grass_block')
  if (wall) for (let y = 60; y <= 75; y++) for (let z = -20; z <= 20; z++) blocks.set(`3,${y},${z}`, 'stone')
  const bot: any = {
    registry: { blocksByName: { water: { id: 9 } } },
    entity: { position: new Vec3(0.5, 63, 0.5) },
    world: world(blocks),
    findBlocks: () => water,
    blockAt: (p: any) => {
      const name = blocks.get(`${p.x},${p.y},${p.z}`) ?? 'air'
      return { name, position: p, boundingBox: name === 'air' || name === 'water' ? 'empty' : 'block' }
    }
  }
  const body: any = { perceptionMode: 'human_equivalent', seenRecently: () => false, blockVisible: () => false }
  return { body, bot }
}

test('A27(3): duvar arkasindaki (gorulmemis) gol balik yeri olarak secilmez; acikta secilir', () => withFairplay(undefined, async () => {
  const open = fishSetup(false)
  assert.ok(findFishingSpot(open.body, open.bot), 'acik gol bulunmali')
  const hidden = fishSetup(true)
  assert.equal(findFishingSpot(hidden.body, hidden.bot), undefined)
}))

test('A27(3): MCAI_FAIRPLAY=0 eski davranis (duvar arkasi gol de secilir)', () => withFairplay('0', async () => {
  const hidden = fishSetup(true)
  assert.ok(findFishingSpot(hidden.body, hidden.bot))
}))
