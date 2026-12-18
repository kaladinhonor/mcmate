import test from 'node:test'
import assert from 'node:assert/strict'
import { furnaceBurnTicks, furnaceFuelRank } from './mineflayer-body.js'
import { evaluateQuickReflex } from './reflexes.js'
import { junkPlan } from './junk-policy.js'

test('furnace burn table matches vanilla and excludes non-flammable wood', () => {
  assert.equal(furnaceBurnTicks('coal'), 1600)
  assert.equal(furnaceBurnTicks('charcoal'), 1600)
  assert.equal(furnaceBurnTicks('oak_planks'), 300)
  assert.equal(furnaceBurnTicks('pale_oak_planks'), 300)
  assert.equal(furnaceBurnTicks('stripped_birch_log'), 300)
  assert.equal(furnaceBurnTicks('stick'), 100)
  assert.equal(furnaceBurnTicks('oak_slab'), 150)
  assert.equal(furnaceBurnTicks('crimson_planks'), undefined)
  assert.equal(furnaceBurnTicks('warped_stem'), undefined)
  assert.equal(furnaceBurnTicks('cobblestone'), undefined)
  assert.equal(furnaceBurnTicks('stone_slab'), undefined)
})

test('default fuel preference keeps coal for torches and logs for planks', () => {
  const ranked = ['coal', 'oak_log', 'stick', 'birch_planks', 'charcoal']
    .sort((a, b) => (furnaceFuelRank(a) ?? 99) - (furnaceFuelRank(b) ?? 99))
  assert.deepEqual(ranked, ['birch_planks', 'stick', 'charcoal', 'coal', 'oak_log'])
  assert.equal(furnaceFuelRank('lava_bucket'), undefined, 'a lava bucket is only used when named explicitly')
  assert.equal(furnaceFuelRank('crafting_table'), undefined)
})

const baseState = {
  health: 20, food: 20, inWater: false, inLava: false, onFire: false, lifeState: 'alive',
  nearby: { visibleHostiles: [] as Array<{ name: string; distance: number; primed?: boolean }> }
}

test('eat reflex fires only when safe food is carried', () => {
  assert.equal(evaluateQuickReflex({ ...baseState, food: 3, safeFoodCount: 2 }).type, 'eat')
  assert.equal(evaluateQuickReflex({ ...baseState, food: 3, safeFoodCount: 0 }).type, 'none', 'no food: eating cannot help and must not loop')
  assert.equal(evaluateQuickReflex({ ...baseState, food: 3 }).type, 'eat', 'unknown food count keeps the old behaviour')
})

test('retreat reflex ignores unseen and unescapable mobs', () => {
  const low = { ...baseState, health: 5 }
  assert.equal(evaluateQuickReflex({ ...low, nearby: { visibleHostiles: [{ name: 'zombie', distance: 3 }] } }).type, 'retreat')
  assert.equal(evaluateQuickReflex({ ...low, nearby: { visibleHostiles: [{ name: 'phantom', distance: 3 }] } }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...low, nearby: { visibleHostiles: [{ name: 'skeleton', distance: 10 }] } }).type, 'retreat', 'ranged mobs count at longer range')
  assert.equal(evaluateQuickReflex({ ...baseState, nearby: { visibleHostiles: [{ name: 'creeper', distance: 3, primed: true }] } }).type, 'retreat')
})

test('defend reflex kills simple nearby mobs only while healthy and dry', () => {
  const armed = { ...baseState, hasMeleeWeapon: true }
  const near = (name: string, distance: number, id = 7) => ({ nearby: { visibleHostiles: [{ id, name, distance }] } })
  const zombie = evaluateQuickReflex({ ...armed, ...near('zombie', 3) })
  assert.equal(zombie.type, 'defend')
  assert.equal(zombie.type === 'defend' && zombie.targetId, 7)
  assert.equal(evaluateQuickReflex({ ...armed, ...near('skeleton', 4.5) }).type, 'defend')
  assert.equal(evaluateQuickReflex({ ...armed, ...near('zombie', 7) }).type, 'none', 'out of reach')
  assert.equal(evaluateQuickReflex({ ...armed, ...near('creeper', 3) }).type, 'none', 'creepers are never meleed')
  assert.equal(evaluateQuickReflex({ ...armed, ...near('enderman', 2) }).type, 'none', 'neutral mobs stay neutral')
  assert.equal(evaluateQuickReflex({ ...armed, ...near('zombie_villager', 2) }).type, 'none', 'cure targets are not killed')
  assert.equal(evaluateQuickReflex({ ...armed, inWater: true, ...near('drowned', 2) }).type, 'escape_water', 'no sword fights while swimming: get out of the water')
  assert.equal(evaluateQuickReflex({ ...armed, inWater: true, ...near('zombie', 2) }).type, 'none', 'healthy and dry-headed in water: no reflex')
  assert.equal(evaluateQuickReflex({ ...armed, health: 5, ...near('zombie', 2) }).type, 'retreat', 'low health still retreats')
  assert.equal(evaluateQuickReflex({ ...baseState, hasMeleeWeapon: false, ...near('zombie', 2) }).type, 'none', 'unarmed: no fist fights')
  assert.equal(evaluateQuickReflex({ ...armed, ...near('zombie', 3) }, undefined, new Set([7])).type, 'none', 'unreachable targets are skipped')
  const crowd = { nearby: { visibleHostiles: [1, 2, 3, 4, 5].map((id) => ({ id, name: 'zombie', distance: 2 + id })) } }
  assert.equal(evaluateQuickReflex({ ...armed, health: 10, ...crowd }).type, 'none', 'a crowd is not a fight at half health')
  assert.equal(evaluateQuickReflex({ ...armed, health: 20, ...crowd }).type, 'defend')
})

test('pillagers: fight a lone one, take cover from a patrol, never leave a closed box', () => {
  const armed = { ...baseState, hasMeleeWeapon: true }
  const one = { nearby: { visibleHostiles: [{ id: 3, name: 'pillager', distance: 9 }] } }
  const patrol = { nearby: { visibleHostiles: [1, 2, 3].map((id) => ({ id, name: 'pillager', distance: 4 + id * 3 })) } }
  const lone = evaluateQuickReflex({ ...armed, health: 18, ...one })
  assert.equal(lone.type === 'defend' && lone.targetId, 3)
  assert.equal(evaluateQuickReflex({ ...armed, health: 12, ...one }).type, 'none', 'half health: no charge into a crossbow')
  assert.equal(evaluateQuickReflex({ ...armed, health: 20, ...patrol }).type, 'none', 'a patrol is not charged')
  const low = evaluateQuickReflex({ ...armed, health: 5, ...patrol })
  assert.equal(low.type === 'retreat' && low.cover, true, 'shooters: cover instead of running')
  const mixed = evaluateQuickReflex({ ...armed, health: 5, nearby: { visibleHostiles: [{ id: 1, name: 'pillager', distance: 6 }, { id: 2, name: 'zombie', distance: 3 }] } })
  assert.equal(mixed.type === 'retreat' && mixed.cover, undefined, 'a zombie on top of us: run')
  assert.equal(evaluateQuickReflex({ ...armed, health: 5, enclosed: true, ...patrol }).type, 'none', 'stay inside the box')
})

test('junk plan drops natural clutter and trims building stock, never valuables', () => {
  const plan = junkPlan([
    { name: 'granite', count: 23 }, { name: 'cobblestone', count: 64 }, { name: 'cobblestone', count: 30 },
    { name: 'dirt', count: 20 }, { name: 'diamond', count: 3 }, { name: 'iron_pickaxe', count: 1 },
    { name: 'oak_leaves', count: 5 }, { name: 'cooked_beef', count: 4 }, { name: 'red_bed', count: 1 }
  ])
  assert.deepEqual(plan, [{ item: 'cobblestone', count: 30 }, { item: 'granite', count: 23 }, { item: 'oak_leaves', count: 5 }])
  assert.deepEqual(junkPlan([{ name: 'torch', count: 64 }, { name: 'white_bed', count: 1 }]), [])
})

test('reflex thresholds from the replayed bot moments', () => {
  const tracked = (name: string, distance: number) => ({ nearby: { visibleHostiles: [], trackedHostiles: [{ id: 9, name, distance }] } })
  // Unseen mobs count: the bot died repeatedly to mobs behind it or in the dark.
  assert.equal(evaluateQuickReflex({ ...baseState, health: 7, ...tracked('zombie', 6) }).type, 'retreat')
  const shooter = evaluateQuickReflex({ ...baseState, health: 5, nearby: { visibleHostiles: [{ id: 9, name: 'pillager', distance: 15 }] } })
  assert.equal(shooter.type === 'retreat' && shooter.cover, true, 'visible shooter within 16m: take cover')
  assert.equal(evaluateQuickReflex({ ...baseState, health: 6.8, ...tracked('pillager', 15.8) }).type, 'none', 'a patrol heard behind terrain cannot shoot: no cover loop')
  const corner = evaluateQuickReflex({ ...baseState, health: 5, ...tracked('pillager', 7) })
  assert.equal(corner.type === 'retreat' && corner.cover, true, 'hidden shooter about to round the corner')
  assert.equal(evaluateQuickReflex({ ...baseState, health: 5, ...tracked('skeleton', 20) }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...baseState, health: 12, ...tracked('zombie', 3) }).type, 'none', 'healthy: no retreat')
  assert.equal(evaluateQuickReflex({ ...baseState, health: 3, ...tracked('creeper', 7) }).type, 'retreat')
  assert.equal(evaluateQuickReflex({ ...baseState, health: 7, enclosed: true, ...tracked('zombie', 2) }).type, 'none', 'stay in the box')
  // Water comes first.
  const swim = { ...baseState, inWater: true, air: 20, eyeInWater: false }
  assert.equal(evaluateQuickReflex({ ...swim, health: 5 }).type, 'escape_water')
  assert.equal(evaluateQuickReflex({ ...swim, health: 8, eyeInWater: true }).type, 'escape_water')
  assert.equal(evaluateQuickReflex({ ...swim, health: 20, eyeInWater: true, air: 9 }).type, 'escape_water')
  assert.equal(evaluateQuickReflex({ ...swim, health: 20, air: 3 }).type, 'none', 'a stale low air reading with the head above water is ignored')
  assert.equal(evaluateQuickReflex({ ...swim, health: 5, ...tracked('pillager', 8) }).type, 'escape_water', 'no shelter while swimming')
  assert.equal(evaluateQuickReflex({ ...swim, health: 20, ...tracked('drowned', 9) }).priority, 92)
  // Critical health outdoors at night: shelter, as a low-priority (between actions) reflex.
  const night = { ...baseState, health: 3, dayPhase: 'night' as const, skyLight: 15, localBlocks: { below: 'grass_block' } }
  const shelter = evaluateQuickReflex(night)
  assert.equal(shelter.type === 'retreat' && shelter.cover && shelter.priority, 80)
  assert.equal(evaluateQuickReflex({ ...night, skyLight: 0, localBlocks: { below: 'stone' } }).type, 'none', 'underground at night is fine')
  assert.equal(evaluateQuickReflex({ ...night, dayPhase: 'day' }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...night, enclosed: true }).type, 'none')
  // Eat early enough to keep regenerating.
  assert.equal(evaluateQuickReflex({ ...baseState, food: 13, safeFoodCount: 1 }).type, 'eat')
  assert.equal(evaluateQuickReflex({ ...baseState, health: 15, food: 17, safeFoodCount: 1 }).type, 'eat')
  assert.equal(evaluateQuickReflex({ ...baseState, health: 20, food: 17, safeFoodCount: 1 }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...baseState, food: 10, safeFoodCount: 0 }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...baseState, food: 10, safeFoodCount: 2, nearby: { visibleHostiles: [{ name: 'creeper', distance: 4 }] } }).type, 'none', 'not while a mob is on top of us')
})

test('low-health retreat stalemate: skipped mobs only count up close; witch range 10', () => {
  const hurt = { ...baseState, health: 6.8, food: 14 }
  const witch = (distance: number) => ({ nearby: { visibleHostiles: [{ id: 7, name: 'witch', distance }] } })
  assert.equal(evaluateQuickReflex({ ...hurt, ...witch(8) }).type, 'retreat')
  assert.equal(evaluateQuickReflex({ ...hurt, ...witch(12) }).type, 'none', 'a witch 12m away cannot reach us')
  const first = evaluateQuickReflex({ ...hurt, ...witch(8) })
  assert.equal(first.type === 'retreat' && first.threatId, 7)
  assert.equal(evaluateQuickReflex({ ...hurt, ...witch(8) }, undefined, undefined, new Set([7])).type, 'none', 'stalemate mob ignored at 8m')
  assert.equal(evaluateQuickReflex({ ...hurt, ...witch(2.5) }, undefined, undefined, new Set([7])).type, 'retreat', 'but not when on top of us')
  assert.equal(evaluateQuickReflex({ ...hurt, nearby: { visibleHostiles: [{ id: 7, name: 'witch', distance: 8 }, { id: 9, name: 'zombie', distance: 5 }] } }, undefined, undefined, new Set([7])).type, 'retreat', 'other mobs still count')
})

test('stored food advice points at the nearest chest with food', async () => {
  const { storedFoodAdvice } = await import('./status-compact.js')
  const me = { safeFoodCount: 0, food: 13, health: 1.5, dimension: 'overworld', position: { x: 30, y: 87, z: 4 } }
  const chests = [
    { dimension: 'overworld', position: { x: 28, y: 88, z: 7 }, items: [{ name: 'dirt', count: 11 }, { name: 'egg', count: 1 }] },
    { dimension: 'overworld', position: { x: 29, y: 88, z: 13 }, items: [{ name: 'rotten_flesh', count: 9 }] },
    { dimension: 'overworld', position: { x: 162, y: 63, z: 250 }, items: [{ name: 'bread', count: 3 }] }
  ]
  const tip = storedFoodAdvice(me, chests)
  assert.match(tip ?? '', /29,88,13 has rotten_flesh x9/)
  assert.equal(storedFoodAdvice({ ...me, health: 15 }, chests), undefined, 'rotten flesh only when desperate')
  assert.equal(storedFoodAdvice({ ...me, safeFoodCount: 2 }, chests), undefined)
  assert.match(storedFoodAdvice(me, [...chests, { dimension: 'overworld', position: { x: 40, y: 87, z: 4 }, items: [{ name: 'bread', count: 2 }] }]) ?? '', /40,87,4 has bread x2/, 'real food wins over rotten flesh')
})
