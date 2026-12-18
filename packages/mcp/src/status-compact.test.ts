import test from 'node:test'
import assert from 'node:assert/strict'
import { compactQuickStatus, compactSupervisor, progressionAdvice, roundDeep, undergroundPickaxeReserve } from './status-compact.js'
import type { QuickStatus } from './mineflayer-body.js'

const base = (patch: Partial<QuickStatus> = {}): QuickStatus => ({
  sampledAt: 1, sessionInstanceId: 's', stateRevision: 9, dimension: 'overworld',
  position: { x: -27.615136630213026, y: 95, z: 21.54353405533522 }, velocity: { x: 0, y: -0.0784, z: 0 },
  health: 20, food: 20, air: 20, onGround: true, onFire: false, inWater: false, eyeInWater: false, inLava: false, inWeb: false,
  biome: 'forest', weather: 'clear', timeOfDay: 6000, blockLight: 0, skyLight: 15,
  dayPhase: 'day', isNight: false, canSleepNow: false, nightPrepRecommended: false, ticksUntilNight: 7000, realSecondsUntilNight: 350, ticksUntilDawn: 17000,
  lifeState: 'alive', justRespawned: false, deathSequence: 0, safeFoodCount: 10, heldItem: 'iron_pickaxe',
  inventorySlotsUsed: 4,
  inventory: [
    { name: 'iron_pickaxe', count: 1, slot: 36, durabilityUsed: 101, durabilityMax: 250, durabilityRemaining: 149 },
    { name: 'cobblestone', count: 64, slot: 9 }, { name: 'cobblestone', count: 12, slot: 10 },
    { name: 'cooked_beef', count: 10, slot: 11 }
  ],
  equipment: { head: null, torso: { name: 'leather_chestplate', count: 1, slot: 6, durabilityUsed: 0, durabilityMax: 80, durabilityRemaining: 80 }, legs: null, feet: null, 'off-hand': null },
  activeAction: null as any,
  localBlocks: { below: 'grass_block', feet: 'air', head: 'air', above2: 'air', above3: 'air', above4: 'air' },
  mobility: { verticalClearanceUp: 8, scaffoldItems: ['cobblestone'], canPillarUp: true, upwardOptions: ['navigation.pillar_up'] },
  nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [], visibleItems: [] },
  alerts: [],
  recentEvents: ['a', 'hurt', 'hurt', 'hurt'],
  ...patch
})

test('compact status aggregates inventory, rounds numbers and drops noise', () => {
  const compact = compactQuickStatus(base())
  assert.deepEqual(compact.pos, [-27.6, 95, 21.5])
  assert.deepEqual(compact.inv, { cobblestone: 76, cooked_beef: 10 })
  assert.deepEqual(compact.tools, ['iron_pickaxe 149/250'])
  assert.deepEqual(compact.equip, { torso: 'leather_chestplate 80/80' })
  assert.deepEqual(compact.events, ['a', 'hurt x3'])
  assert.equal('velocity' in compact, false)
  assert.equal('flags' in compact, false)
  assert.ok(JSON.stringify(compact).length < JSON.stringify(base()).length * 0.6)
})

test('compact status keeps threat detail with ids', () => {
  const zombie = { id: 7, name: 'zombie', kind: 'mob' as const, distance: 4.23, position: { x: 1, y: 2, z: 3 } }
  const compact = compactQuickStatus(base({ nearby: { visiblePlayers: [], visibleHostiles: [zombie], trackedHostiles: [zombie, zombie], visibleItems: [] }, alerts: ['hostile_nearby'] }))
  assert.deepEqual((compact.nearby as any).hostiles, ['zombie#7@4.2'])
  assert.equal((compact.nearby as any).tracked, '2 (nearest zombie@4.2)')
  assert.deepEqual(compact.alerts, ['hostile_nearby'])
  assert.equal(compact.advice, undefined, 'no progression advice while a hostile is close')
})

test('progression advice follows vanilla priorities', () => {
  const night = progressionAdvice(base({ nightPrepRecommended: true, isNight: true, food: 12 }))
  assert.equal(night[0], 'hungry: survival.eat')
  assert.match(night[1] ?? '', /night without bed/)
  const bed = progressionAdvice(base({ inventory: [...base().inventory, { name: 'white_wool', count: 3, slot: 12 }, { name: 'oak_planks', count: 4, slot: 13 }] }))
  assert.ok(bed.includes('craft a bed now (3 wool + 3 planks)'))
  const iron = progressionAdvice(base({ inventory: [{ name: 'stone_pickaxe', count: 1, slot: 36, durabilityMax: 131, durabilityRemaining: 50 }, { name: 'iron_ingot', count: 3, slot: 9 }] }))
  assert.ok(iron.some((line) => line.startsWith('craft iron_pickaxe')))
  assert.ok(progressionAdvice(base({ inventory: [] })).some((line) => line.startsWith('no pickaxe')))
  const swimming = progressionAdvice(base({ inWater: true, food: 0, safeFoodCount: 0, inventory: [] }))
  assert.equal(swimming.length, 1)
  assert.match(swimming[0] ?? "", /^in water/)
  const worn = progressionAdvice(base({ inventory: [{ name: 'stone_pickaxe', count: 1, slot: 36, durabilityMax: 131, durabilityRemaining: 20 }] }))
  assert.ok(worn.some((line) => line.startsWith('pickaxes nearly worn out (20 uses)')), JSON.stringify(worn))
  const deepNight = progressionAdvice(base({ nightPrepRecommended: true, isNight: true, skyLight: 0 }))
  assert.ok(deepNight.some((line) => line.startsWith('night underground changes nothing')), JSON.stringify(deepNight))
  const deepNightNoPick = progressionAdvice(base({ nightPrepRecommended: true, isNight: true, skyLight: 0, inventory: [{ name: 'oak_planks', count: 4, slot: 9 }] }))
  assert.ok(!deepNightNoPick.some((line) => /keep mining/.test(line)), 'no "keep mining" without a pickaxe: ' + JSON.stringify(deepNightNoPick))
  assert.ok(deepNightNoPick.some((line) => line.startsWith('night underground without a pickaxe')), JSON.stringify(deepNightNoPick))
  const openNight = progressionAdvice(base({ nightPrepRecommended: true, isNight: true, skyLight: 15 }))
  assert.ok(openNight.some((line) => line.startsWith('night without bed: go underground')), JSON.stringify(openNight))
})

test('progression advice: depth pickaxe reserve and underground kit (Gorev 5 A03-3d)', () => {
  assert.equal(undergroundPickaxeReserve(100), 40)
  assert.equal(undergroundPickaxeReserve(16), 114)
  assert.equal(undergroundPickaxeReserve(-58), 150)
  // y16 underground with 100 uses: below the 114 reserve -> stop mining, not "nearly worn out" (<60) silence.
  const deep = progressionAdvice(base({ skyLight: 0, position: { x: 0, y: 16, z: 0 }, inventory: [{ name: 'iron_pickaxe', count: 1, slot: 36, durabilityMax: 250, durabilityRemaining: 100 }] }))
  assert.ok(deep.some((line) => line.startsWith('pickaxe uses 100 < reserve 114')), JSON.stringify(deep))
  const shallow = progressionAdvice(base({ skyLight: 0, position: { x: 0, y: 60, z: 0 }, inventory: [{ name: 'iron_pickaxe', count: 1, slot: 36, durabilityMax: 250, durabilityRemaining: 100 }] }))
  assert.ok(!shallow.some((line) => /reserve/.test(line)), JSON.stringify(shallow))
  // Surface, one pickaxe, no table/sticks material: kit hint; with a spare pickaxe or table+sticks: none.
  assert.ok(progressionAdvice(base()).some((line) => /KIT_MISSING/.test(line)))
  const kit = progressionAdvice(base({ inventory: [...base().inventory, { name: 'crafting_table', count: 1, slot: 20 }, { name: 'stick', count: 2, slot: 21 }] }))
  assert.ok(!kit.some((line) => /KIT_MISSING/.test(line)), JSON.stringify(kit))
  const spare = progressionAdvice(base({ inventory: [...base().inventory, { name: 'stone_pickaxe', count: 1, slot: 22 }] }))
  assert.ok(!spare.some((line) => /KIT_MISSING/.test(line)), JSON.stringify(spare))
})

test('roundDeep and supervisor view stay small', () => {
  assert.deepEqual(roundDeep({ a: 1.23456, b: [2.5001], c: undefined, d: 'x' }), { a: 1.23, b: [2.5], d: 'x' })
  assert.deepEqual(compactSupervisor({ enabled: true, active: false, lastActionAt: 0 }), { active: false })
  const view = compactSupervisor({ enabled: true, active: false, lastActionAt: 1000, lastResult: { code: 'OK', message: 'Retreated' } }, 11_000)
  assert.equal(view.last, '10s ago OK: Retreated')
})
