import test from 'node:test'
import assert from 'node:assert/strict'
import { Vec3 } from 'vec3'
import { entityInLineOfSight } from './mineflayer-body.js'

// Minimal ray marcher over a sparse block map, mirroring worldsync.raycast's
// contract: return the first block the matcher accepts along the ray, else null.
function fakeBot(blocks: Map<string, string>, at: Vec3): any {
  return {
    entity: { position: at, eyeHeight: 1.62 },
    world: {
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
}

const mob = (x: number, y: number, z: number): any => ({ position: new Vec3(x, y, z), height: 1.95 })

test('entity line of sight: open ground is visible', () => {
  const bot = fakeBot(new Map(), new Vec3(0.5, 64, 0.5))
  assert.equal(entityInLineOfSight(bot, mob(10.5, 64, 0.5)), true)
})

test('entity line of sight: sealed shelter hides outside and underground mobs', () => {
  const blocks = new Map<string, string>()
  for (let x = -1; x <= 1; x++) for (let z = -1; z <= 1; z++) {
    blocks.set(`${x},63,${z}`, 'stone')
    blocks.set(`${x},66,${z}`, 'cobblestone')
    if (x !== 0 || z !== 0) { blocks.set(`${x},64,${z}`, 'cobblestone'); blocks.set(`${x},65,${z}`, 'cobblestone') }
  }
  for (let x = -30; x <= 30; x++) for (let z = -30; z <= 30; z++) for (let y = 40; y < 63; y++) blocks.set(`${x},${y},${z}`, 'stone')
  const bot = fakeBot(blocks, new Vec3(0.5, 64, 0.5))
  assert.equal(entityInLineOfSight(bot, mob(10.5, 64, 0.5)), false, 'zombie outside the wall')
  assert.equal(entityInLineOfSight(bot, mob(6.5, 44, 3.5)), false, 'spider 20 blocks underground')
})

test('entity line of sight: glass and leaves do not block sight but stone does', () => {
  const glass = new Map([['3,64,0', 'glass'], ['3,65,0', 'glass'], ['3,66,0', 'glass']])
  assert.equal(entityInLineOfSight(fakeBot(glass, new Vec3(0.5, 64, 0.5)), mob(6.5, 64, 0.5)), true)
  const leaves = new Map([['3,64,0', 'oak_leaves'], ['3,65,0', 'oak_leaves'], ['3,66,0', 'oak_leaves']])
  assert.equal(entityInLineOfSight(fakeBot(leaves, new Vec3(0.5, 64, 0.5)), mob(6.5, 64, 0.5)), true)
  const wall = new Map([['3,64,0', 'stone'], ['3,65,0', 'stone'], ['3,66,0', 'stone']])
  assert.equal(entityInLineOfSight(fakeBot(wall, new Vec3(0.5, 64, 0.5)), mob(6.5, 64, 0.5)), false)
})

test('entity line of sight: a mob half behind a low wall is still visible by its head', () => {
  const lowWall = new Map([['3,64,0', 'stone']])
  assert.equal(entityInLineOfSight(fakeBot(lowWall, new Vec3(0.5, 64, 0.5)), mob(6.5, 64, 0.5)), true)
})

test('equip destination aliases map to mineflayer slots', async () => {
  const { normalizeEquipDestination } = await import('./mineflayer-body.js')
  assert.equal(normalizeEquipDestination('mainhand'), 'hand')
  assert.equal(normalizeEquipDestination(undefined), 'hand')
  assert.equal(normalizeEquipDestination('off_hand'), 'off-hand')
  assert.equal(normalizeEquipDestination('chest'), 'torso')
  assert.equal(normalizeEquipDestination('feet'), 'feet')
})
