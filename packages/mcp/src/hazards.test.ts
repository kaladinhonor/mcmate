import test from 'node:test'
import assert from 'node:assert/strict'
import { hazardRisk, stalagmiteFallDamage, supportsStalactite, type DripDir, type HazardWorld } from './hazards.js'
import { evaluateQuickReflex, type QuickReflexState } from './reflexes.js'
import { fireWaterTargets } from './skill-packs.js'
import { lavaExitCells } from './lava-avoid.js'

function world(cells: Record<string, string>): HazardWorld {
  return {
    dripstone: (x, y, z) => {
      const name = cells[`${x},${y},${z}`] ?? ''
      return name.startsWith('pointed_dripstone') ? (name.endsWith(':down') ? 'down' : 'up') as DripDir : undefined
    },
    cobweb: (x, y, z) => cells[`${x},${y},${z}`] === 'cobweb',
    hollow: (x, y, z) => /^(composter|cauldron|water_cauldron|lava_cauldron|powder_snow_cauldron|hopper)$/.test(cells[`${x},${y},${z}`] ?? '')
  }
}

test('hollow blocks (Gorev 16): no A* node on or inside a composter/cauldron/hopper; neighbours free; MCAI_HOLLOW_AVOID=0 restores', () => {
  const w = world({ '0,63,0': 'composter', '2,64,0': 'water_cauldron', '4,63,0': 'hopper' })
  assert.equal(hazardRisk(w, 0, 64, 0), Number.POSITIVE_INFINITY, 'standing on a composter')
  assert.equal(hazardRisk(w, 2, 64, 0), Number.POSITIVE_INFINITY, 'feet inside a cauldron')
  assert.equal(hazardRisk(w, 4, 64, 0), Number.POSITIVE_INFINITY, 'standing on a hopper')
  assert.equal(hazardRisk(w, 1, 64, 0), 0, 'next to it is fine')
  assert.equal(hazardRisk(w, 2, 66, 0), 0, 'two blocks above is fine')
  const prev = process.env.MCAI_HOLLOW_AVOID
  process.env.MCAI_HOLLOW_AVOID = '0'
  try {
    assert.equal(hazardRisk(w, 0, 64, 0), 0)
  } finally {
    if (prev === undefined) delete process.env.MCAI_HOLLOW_AVOID
    else process.env.MCAI_HOLLOW_AVOID = prev
  }
  const { hollow: _h, ...old } = w
  assert.equal(hazardRisk(old, 0, 64, 0), 0, 'worlds without hollow() never forbid for it')
})

test('dripstone: no A* node on, in or landing onto pointed dripstone', () => {
  const w = world({ '0,63,0': 'pointed_dripstone:up', '2,64,0': 'pointed_dripstone:down', '4,65,0': 'pointed_dripstone:down' })
  assert.equal(hazardRisk(w, 0, 64, 0), Number.POSITIVE_INFINITY, 'standing on a stalagmite')
  assert.equal(hazardRisk(w, 2, 64, 0), Number.POSITIVE_INFINITY, 'feet in a dripstone cell')
  assert.equal(hazardRisk(w, 4, 64, 0), Number.POSITIVE_INFINITY, 'head in a stalactite')
  assert.equal(hazardRisk(w, 1, 64, 0), 0, 'beside it is fine')
})

test('cobweb and spawner cost', () => {
  const w = world({ '1,64,0': 'cobweb' })
  assert.equal(hazardRisk(w, 0, 64, 0), 4)
  assert.equal(hazardRisk(w, 5, 64, 5, [{ x: 7, y: 64, z: 7 }]), 12)
  assert.equal(hazardRisk(w, 20, 64, 20, [{ x: 7, y: 64, z: 7 }]), 0)
})

test('stalactite support is unsafe to break; stalagmite landing is lethal-scale damage', () => {
  const w = world({ '0,69,0': 'pointed_dripstone:down', '3,69,0': 'pointed_dripstone:up' })
  assert.equal(supportsStalactite(w, 0, 70, 0), true)
  assert.equal(supportsStalactite(w, 3, 70, 0), false, 'a stalagmite below does not fall')
  assert.equal(supportsStalactite(w, 1, 70, 0), false)
  assert.equal(stalagmiteFallDamage(1), 1)
  assert.equal(stalagmiteFallDamage(3), 5)
  assert.equal(stalagmiteFallDamage(10), 19)
})

test('lava exit and escape never pick a dripstone floor', () => {
  const blocks: Record<string, { name: string; boundingBox: string }> = {}
  const at = (x: number, y: number, z: number) => blocks[`${x},${y},${z}`] ?? { name: 'air', boundingBox: 'empty' }
  for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) blocks[`${x},63,${z}`] = { name: 'stone', boundingBox: 'block' }
  blocks['0,64,0'] = { name: 'lava', boundingBox: 'empty' }
  blocks['1,63,0'] = { name: 'pointed_dripstone', boundingBox: 'block' }
  const cells = lavaExitCells(at, { x: 0.5, y: 64, z: 0.5 })
  assert.ok(cells.length > 0)
  assert.ok(!cells.some((c) => c.x === 1 && c.z === 0), 'no exit onto a dripstone floor')
})

const base: QuickReflexState = { health: 20, food: 20, inWater: false, inLava: false, onFire: false, lifeState: 'alive', safeFoodCount: 0, hasMeleeWeapon: false, nearby: { visibleHostiles: [], trackedHostiles: [] } }

test('cave spider: fight back (even unarmed) instead of a futile retreat; crowds and low health excluded', () => {
  const near = { ...base, health: 7.5, nearby: { visibleHostiles: [{ id: 9, name: 'cave_spider', distance: 0.8 }] } }
  const d = evaluateQuickReflex(near)
  assert.equal(d.type, 'defend')
  assert.equal(d.priority, 91)
  assert.equal(evaluateQuickReflex({ ...near, health: 5 }).type, 'defend', 'Gorev 7 M1: the spider defend lasts down to 3 hp')
  assert.equal(evaluateQuickReflex({ ...near, health: 3 }).type, 'retreat', 'at <= 3 the defend would abort: retreat / cornered fight')
  process.env.MCMATE_SPIDER_THRESHOLD_LEGACY = '1'
  try { assert.equal(evaluateQuickReflex({ ...near, health: 5 }).type, 'retreat', 'old threshold 6') } finally { delete process.env.MCMATE_SPIDER_THRESHOLD_LEGACY }
  assert.equal(evaluateQuickReflex(near, undefined, new Set([9])).type, 'retreat', 'skipped (unreachable) target')
  const crowd = { ...near, nearby: { visibleHostiles: [{ id: 9, name: 'cave_spider', distance: 0.8 }, { id: 10, name: 'cave_spider', distance: 2 }, { id: 11, name: 'zombie', distance: 5 }] } }
  assert.notEqual(evaluateQuickReflex(crowd).type, 'defend')
  assert.equal(evaluateQuickReflex({ ...near, health: 20, nearby: { visibleHostiles: [{ id: 9, name: 'cave_spider', distance: 2.5 }] } }).type, 'defend', 'unarmed at full health too')
  process.env.MCAI_CAVE_SPIDER_LEGACY = '1'
  try { assert.equal(evaluateQuickReflex(near).type, 'retreat') } finally { delete process.env.MCAI_CAVE_SPIDER_LEGACY }
})

test('fire: nearest standable water surface within the radius', () => {
  const blocks = [
    { name: 'water', position: { x: 8, y: 63, z: 0 }, exposedFaces: ['up'] },
    { name: 'water', position: { x: 3, y: 62, z: 0 }, exposedFaces: ['north'] },
    { name: 'water', position: { x: 4, y: 64, z: 1 }, exposedFaces: ['up'] },
    { name: 'water', position: { x: 30, y: 64, z: 0 }, exposedFaces: ['up'] }
  ]
  const t = fireWaterTargets(blocks, { x: 0.5, y: 64, z: 0.5 }, 10)
  assert.deepEqual(t.map((x) => [x.x, x.z]), [[4.5, 1.5], [8.5, 0.5]])
  assert.equal(evaluateQuickReflex({ ...base, onFire: true }).type, 'escape_hazard', 'burning still triggers the hazard reflex (priority 96)')
})
