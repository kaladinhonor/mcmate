import test from 'node:test'
import assert from 'node:assert/strict'
import { oreNames, pickaxeReserve, pickaxeUsesLeft, structureMarkers, triangulate, yawToCardinal } from './exploration-skills.js'

test('mineflayer yaw maps to cardinal directions', () => {
  assert.equal(yawToCardinal(0), 'north')
  assert.equal(yawToCardinal(Math.PI / 2), 'west')
  assert.equal(yawToCardinal(Math.PI), 'south')
  assert.equal(yawToCardinal(-Math.PI / 2), 'east')
  assert.equal(yawToCardinal(Math.PI * 2 + 0.1), 'north')
})

test('two eye throws triangulate the stronghold', () => {
  const target = { x: 1500, z: -900 }
  const unit = (from: { x: number; z: number }) => {
    const dx = target.x - from.x, dz = target.z - from.z, len = Math.hypot(dx, dz)
    return { x: dx / len, z: dz / len }
  }
  const a = { from: { x: 0, y: 70, z: 0 }, dir: unit({ x: 0, z: 0 }) }
  const b = { from: { x: 200, y: 70, z: 150 }, dir: unit({ x: 200, z: 150 }) }
  const fix = triangulate(a, b)
  assert.ok(fix)
  assert.ok(Math.abs(fix.x - target.x) < 1 && Math.abs(fix.z - target.z) < 1)
  assert.equal(triangulate(a, { from: { x: 10, y: 70, z: 0 }, dir: a.dir }), undefined, 'parallel throws give no fix')
})

test('ore and structure vocab', () => {
  for (const name of ['iron_ore', 'deepslate_diamond_ore', 'nether_gold_ore', 'ancient_debris']) assert.match(name, oreNames)
  for (const name of ['stone', 'raw_iron', 'iron_block']) assert.doesNotMatch(name, oreNames)
  assert.ok(structureMarkers.village?.includes('bell'))
  assert.ok(structureMarkers.nether_fortress?.includes('nether_bricks'))
})

test('pickaxe reserve counts uses left across all pickaxes', () => {
  const state = (inventory: Array<Record<string, unknown>>) => ({ inventory }) as any
  assert.equal(pickaxeUsesLeft(state([{ name: 'iron_pickaxe', count: 1, durabilityMax: 250, durabilityUsed: 222 }, { name: 'stone_pickaxe', count: 1, durabilityMax: 131, durabilityUsed: 126 }])), 33)
  assert.ok(pickaxeUsesLeft(state([{ name: 'iron_pickaxe', count: 1, durabilityMax: 250, durabilityUsed: 222 }])) < pickaxeReserve)
  assert.equal(pickaxeUsesLeft(state([{ name: 'stone_pickaxe', count: 1 }, { name: 'cobblestone', count: 64 }])), 131)
  assert.equal(pickaxeUsesLeft(state([{ name: 'stone_axe', count: 1, durabilityMax: 131, durabilityUsed: 0 }])), 0)
})

test('pickaxe reserve grows with depth but stays reachable; known staircase keeps 40 (A03-3c)', async () => {
  const { pickaxeReserveFor } = await import('./exploration-skills.js')
  const { forgetShafts, startShaft, extendShaft } = await import('./mine-shafts.js')
  forgetShafts()
  const at = (y: number) => ({ position: { x: 1000.5, y, z: 1000.5 }, inventory: [] }) as any
  assert.equal(pickaxeReserveFor(at(70)), 40)
  assert.equal(pickaxeReserveFor(at(48)), 50)
  assert.equal(pickaxeReserveFor(at(16)), 114)
  assert.equal(pickaxeReserveFor(at(-58)), 150, 'capped: one fresh iron pickaxe (250) still mines at diamond level')
  const shaft = startShaft({ x: 1000, y: 70, z: 1000 }, 'north')
  for (let i = 1; i <= 20; i++) extendShaft(shaft, { x: 1000, y: 70 - i, z: 1000 - i }, 'north')
  assert.equal(pickaxeReserveFor(at(50)), 40, 'a remembered staircase is walked out without digging')
  forgetShafts()
})

test('underground kit: spare pickaxe, or table/planks + sticks; food is only a warning (A03-3b)', async () => {
  const { undergroundKit } = await import('./exploration-skills.js')
  const inv = (...items: Array<[string, number]>) => ({ inventory: items.map(([name, count]) => ({ name, count })) }) as any
  assert.equal(undergroundKit(inv(['stone_pickaxe', 2])).ok, true)
  assert.equal(undergroundKit(inv(['stone_pickaxe', 1], ['crafting_table', 1], ['stick', 2], ['bread', 3])).ok, true)
  assert.equal(undergroundKit(inv(['stone_pickaxe', 1], ['oak_log', 2])).ok, true, '2 logs = 8 planks: table + sticks')
  // Gorev 4 23:51: 495 cobblestone, 3 sticks, 2 planks, no table.
  const stuck = undergroundKit(inv(['iron_pickaxe', 1], ['cobblestone', 495], ['stick', 3], ['oak_planks', 2]))
  assert.equal(stuck.ok, false)
  assert.ok(stuck.missing.some((m) => /crafting_table/.test(m)) && stuck.missing.some((m) => /2 more planks/.test(m)), JSON.stringify(stuck))
  assert.deepEqual(undergroundKit(inv(['stone_pickaxe', 2])).warnings, ['no food carried'])
})
