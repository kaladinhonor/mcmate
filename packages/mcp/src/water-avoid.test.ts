// Gorev 9 (madde 5): A* derin/akan suya pahali; kazi/kesif becerileri sudan baslamaz, suya adim atmaz.
import test from 'node:test'
import assert from 'node:assert/strict'
import { installWaterAvoidance, waterAvoidDefaults, waterRisk, waterSkillRefusal, waterStateKinds, type WaterKind } from './water-avoid.js'
import { createExplorationSkillPack, waterInCells } from './exploration-skills.js'

const registry = { blocksByName: { water: { minStateId: 100, maxStateId: 115, defaultState: 100 }, bubble_column: { minStateId: 200, maxStateId: 201, defaultState: 200 } } }

test('su durum kimlikleri: level 0 kaynak, 1-15 akan, kabarcik sutunu akan', () => {
  const kinds = waterStateKinds(registry)
  assert.equal(kinds.get(100), 'source')
  assert.equal(kinds.get(101), 'flowing')
  assert.equal(kinds.get(115), 'flowing')
  assert.equal(kinds.get(200), 'flowing')
  assert.equal(kinds.get(99), undefined)
})

test('su riski: sig durgun su 0, derin +deepCost, akan +flowCost, derin+akan ikisi', () => {
  const map = new Map<string, WaterKind>()
  const at = (x: number, y: number, z: number): WaterKind => map.get(`${x},${y},${z}`)
  assert.equal(waterRisk(at, 0, 64, 0), 0)
  map.set('0,64,0', 'source')
  assert.equal(waterRisk(at, 0, 64, 0), 0, 'ayak hizasinda sig durgun su: yalniz liquidCost (pathfinder)')
  map.set('0,65,0', 'source')
  assert.equal(waterRisk(at, 0, 64, 0), waterAvoidDefaults.deepCost)
  map.set('0,65,0', 'flowing')
  assert.equal(waterRisk(at, 0, 64, 0), waterAvoidDefaults.deepCost + waterAvoidDefaults.flowCost)
  map.delete('0,65,0'); map.set('0,64,0', 'flowing')
  assert.equal(waterRisk(at, 0, 64, 0), waterAvoidDefaults.flowCost)
})

test('installWaterAvoidance: komsu maliyeti eklenir, hucre yasaklanmaz; MCAI_WATER_AVOID=0 kurmaz', () => {
  // x=1 hucresi derin akan su (ayak 64 + bas 65), x=-1 kuru
  const states = new Map<string, number>([['1,64,0', 101], ['1,65,0', 101]])
  const world = { getColumnAt: () => ({ getBlockStateId: (l: { x: number; y: number; z: number }) => states.get(`${l.x},${l.y},${l.z}`) ?? 0 }) }
  const bot: any = { world, registry, on: () => undefined }
  const movements: any = { getNeighbors: () => [{ x: 1, y: 64, z: 0, cost: 1 }, { x: 15, y: 64, z: 0, cost: 1 }] }
  // x=15 -> yerel 15: kuru
  assert.equal(installWaterAvoidance(bot, movements), true)
  const out = movements.getNeighbors({ x: 0, y: 64, z: 0 })
  assert.equal(out.length, 2, 'yasak yok: yalniz pahali')
  assert.equal(out[0].cost, 1 + waterAvoidDefaults.deepCost + waterAvoidDefaults.flowCost)
  assert.equal(out[1].cost, 1)
  assert.equal(installWaterAvoidance(bot, movements), false, 'ikinci kurulum yok')
  const prev = process.env.MCAI_WATER_AVOID
  process.env.MCAI_WATER_AVOID = '0'
  try { assert.equal(installWaterAvoidance(bot, { getNeighbors: () => [] }), false) } finally {
    if (prev === undefined) delete process.env.MCAI_WATER_AVOID; else process.env.MCAI_WATER_AVOID = prev
  }
})

test('waterSkillRefusal: suda ret (yeralti notu), kuru ya da bayrak kapaliyken yok', () => {
  assert.equal(waterSkillRefusal({ inWater: false, skyLight: 0 }, 'x', {}), undefined)
  assert.match(waterSkillRefusal({ inWater: true, skyLight: 0 }, 'resource.branch_mine', {})!, /underground \(aquifer\).*resource\.branch_mine/)
  assert.doesNotMatch(waterSkillRefusal({ inWater: true, skyLight: 15 }, 'x', {})!, /aquifer/)
  assert.equal(waterSkillRefusal({ inWater: true }, 'x', { MCAI_WATER_AVOID: '0' }), undefined)
})

function fakeBody(observation: Record<string, unknown>, blocks: Array<{ name: string; position: { x: number; y: number; z: number } }> = []) {
  const calls: string[] = []
  return {
    calls,
    observe: async () => ({ position: { x: 0.5, y: 47, z: 0.5 }, yaw: 0, health: 20, food: 20, inventory: [{ name: 'iron_pickaxe', count: 1 }], skyLight: 0, ...observation }),
    queryBlocks: async (q: { center: { x: number; y: number; z: number } }) => blocks.filter((b) => Math.abs(b.position.x - q.center.x) <= 1 && Math.abs(b.position.y - q.center.y) <= 1 && Math.abs(b.position.z - q.center.z) <= 1),
    queryEntities: async () => [],
    executePrimitive: async (a: { type: string }) => { calls.push(a.type); return { ok: true, code: 'OK', message: '', evidence: {} } }
  } as any
}

test('branch_mine / descend_stairs / explore suda baslamaz (IN_WATER), hic hareket primitifi yok', async () => {
  const pack = createExplorationSkillPack()
  const run = async (id: string, params: Record<string, unknown>) => {
    const body = fakeBody({ inWater: true })
    const skill = pack.find((s) => s.id === id)!
    const result = await skill.execute({ body, signal: new AbortController().signal } as any, skill.params.parse(params))
    return { result, body }
  }
  for (const [id, params] of [['resource.branch_mine', { restart: true }], ['navigation.descend_stairs', { targetY: 16, newShaft: true }], ['exploration.explore', { blocks: ['diamond_ore'] }]] as const) {
    const { result, body } = await run(id, params)
    assert.equal(result.ok, false, id)
    assert.equal(result.code, 'IN_WATER', id)
    assert.match(result.message, /aquifer/, id)
    assert.deepEqual(body.calls.filter((t: string) => t === 'goto' || t === 'set_control'), [], `${id}: hareket yok`)
  }
})

test('waterInCells: komsu hucrede su/kabarcik sutunu bulunur', async () => {
  const body = fakeBody({}, [{ name: 'stone', position: { x: 1, y: 47, z: 0 } }, { name: 'water', position: { x: 1, y: 48, z: 0 } }])
  assert.deepEqual(await waterInCells(body, [{ x: 1, y: 47, z: 0 }, { x: 1, y: 48, z: 0 }]), { x: 1, y: 48, z: 0 })
  assert.equal(await waterInCells(body, [{ x: 1, y: 47, z: 0 }]), undefined)
})
