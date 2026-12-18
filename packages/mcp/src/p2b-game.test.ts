// Gorev 5 P2b: oyun zekasi becerilerinin sahte govdeyle birim testleri.
import test from 'node:test'
import assert from 'node:assert/strict'
import type { Body, PrimitiveAction, SkillResult, Vec3 } from './contracts.js'
import { createCoreSkills, type SkillDefinition } from './skills.js'
import { autoLocationsFor } from './auto-locations.js'
import { AgentMemory } from './memory.js'
import { createGameplaySkillPack } from './skill-packs.js'

export interface FakeWorld {
  position: Vec3
  inventory: Array<{ name: string; count: number }>
  skyLight?: number
  dimension?: string
  blocks?: Array<{ name: string; position: Vec3; collision?: boolean }>
  actions: PrimitiveAction[]
}

const okResult = (code = 'OK', evidence: Record<string, unknown> = {}): SkillResult => ({ ok: true, code, message: code, startedAt: 0, endedAt: 0, evidence, retryable: false })
const failResult = (code: string): SkillResult => ({ ok: false, code, message: code, startedAt: 0, endedAt: 0, evidence: {}, retryable: true })

export function fakeBody(world: FakeWorld, handle: (action: PrimitiveAction, world: FakeWorld) => SkillResult | undefined): Body {
  const add = (name: string, delta: number): void => {
    const entry = world.inventory.find((item) => item.name === name)
    if (entry) entry.count += delta
    else world.inventory.push({ name, count: delta })
    world.inventory = world.inventory.filter((item) => item.count > 0)
  }
  ;(world as any).add = add
  return {
    id: 'fake',
    connect: async () => undefined,
    disconnect: async () => undefined,
    observe: async () => ({ position: { ...world.position }, inventory: world.inventory.map((item) => ({ ...item })), skyLight: world.skyLight ?? 15, dimension: world.dimension ?? 'overworld', velocity: { x: 0, y: 0, z: 0 }, onGround: true, yaw: 0, health: 20, food: 20 }) as any,
    getEvents: async () => [],
    queryBlocks: async (query) => (world.blocks ?? [])
      .filter((block) => !query.names || query.names.includes(block.name))
      .map((block) => ({ ...block, distance: 1, visible: true, exposedFaces: [], collision: block.collision ?? true }) as any),
    queryEntities: async () => [],
    inspectContainer: async () => { throw new Error('none') },
    inspectVillager: async () => { throw new Error('none') },
    executePrimitive: async (action) => {
      world.actions.push(action)
      return handle(action, world) ?? okResult()
    },
    cancelCurrentAction: async () => undefined
  }
}

const skill = (skills: SkillDefinition[], id: string): SkillDefinition => skills.find((entry) => entry.id === id)!

function craftWorld(): FakeWorld {
  return { position: { x: 10.5, y: 64, z: 10.5 }, inventory: [{ name: 'crafting_table', count: 1 }, { name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }], actions: [] }
}
const craftHandler = (action: PrimitiveAction, world: FakeWorld): SkillResult | undefined => {
  const add = (world as any).add as (name: string, delta: number) => void
  if (action.type === 'craft') {
    if (!world.actions.some((a) => a.type === 'place')) return failResult('NO_CRAFTING_TABLE')
    add('wooden_pickaxe', 1); add('oak_planks', -3); add('stick', -2)
    return okResult()
  }
  if (action.type === 'place') { add('crafting_table', -1); return okResult() }
  if (action.type === 'mine') { add('crafting_table', 1); return okResult() }
  return undefined
}

test('crafting.craft picks the table it placed back up; keepTable leaves it (A03-3a)', async () => {
  const craft = skill(createCoreSkills(), 'crafting.craft')
  const world = craftWorld()
  const result = await craft.execute({ body: fakeBody(world, craftHandler), world: {} as any }, craft.params.parse({ item: 'wooden_pickaxe' }))
  assert.equal(result.ok, true)
  assert.equal(result.evidence.tableReclaimed, true)
  const placed = world.actions.find((a) => a.type === 'place') as any
  const mined = world.actions.find((a) => a.type === 'mine') as any
  assert.deepEqual(mined.position, placed.position, 'mines exactly the cell it placed')
  assert.equal(mined.collectDrops, true)
  assert.equal(world.inventory.find((i) => i.name === 'crafting_table')?.count, 1)

  const kept = craftWorld()
  const keep = await craft.execute({ body: fakeBody(kept, craftHandler), world: {} as any }, craft.params.parse({ item: 'wooden_pickaxe', keepTable: true }))
  assert.equal(keep.ok, true)
  assert.equal(kept.actions.some((a) => a.type === 'mine'), false)
})

test('crafting.craft without a table names the nearest own table from memory (A03-9c)', async () => {
  const craft = skill(createCoreSkills(), 'crafting.craft')
  const world: FakeWorld = { position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: 'oak_planks', count: 3 }, { name: 'stick', count: 2 }], actions: [] }
  const memory = { listOwnedBlocks: () => [{ dimension: 'overworld', x: 30, y: 64, z: 0, name: 'crafting_table', placedAt: 1 }, { dimension: 'overworld', x: 90, y: 64, z: 0, name: 'crafting_table', placedAt: 2 }] } as any
  const result = await craft.execute({ body: fakeBody(world, () => failResult('NO_CRAFTING_TABLE')), world: {} as any, memory }, craft.params.parse({ item: 'wooden_pickaxe' }))
  assert.match(result.message, /nearest crafting table is 30 blocks away at 30,64,0/)
})

test('processing.smelt picks up its own finished furnace only with a pickaxe (A03-3a)', async () => {
  const smelt = skill(createCoreSkills(), 'processing.smelt')
  const at = { x: 5, y: 64, z: 5 }
  const memory = { listOwnedBlocks: () => [{ dimension: 'overworld', ...at, name: 'furnace', placedAt: 1 }] } as any
  const run = async (inventory: FakeWorld['inventory'], owned = true) => {
    const world: FakeWorld = { position: { x: 3.5, y: 64, z: 5.5 }, inventory, actions: [] }
    const body = fakeBody(world, (action, w) => {
      if (action.type === 'smelt') return okResult('OK', { furnace: at, furnaceType: 'furnace', stillCooking: 0 })
      if (action.type === 'mine') { (w as any).add('furnace', 1); return okResult() }
      return undefined
    })
    const result = await smelt.execute({ body, world: {} as any, memory: owned ? memory : { listOwnedBlocks: () => [] } as any }, smelt.params.parse({ item: 'raw_iron' }))
    return { result, mined: world.actions.some((a) => a.type === 'mine') }
  }
  const withPick = await run([{ name: 'stone_pickaxe', count: 1 }])
  assert.equal(withPick.mined, true)
  assert.equal(withPick.result.evidence.furnaceReclaimed, true)
  assert.equal((await run([])).mined, false, 'a furnace mined by hand drops nothing')
  assert.equal((await run([{ name: 'stone_pickaxe', count: 1 }], false)).mined, false, 'never someone else\'s furnace')
})

test('explore refuses surface goals underground at once; underground goals and house roofs still explore (A03-6)', async () => {
  const { createExplorationSkillPack } = await import('./exploration-skills.js')
  const explore = skill(createExplorationSkillPack(), 'exploration.explore')
  const column = (n: number, name: string) => Array.from({ length: n }, (_, i) => ({ name, position: { x: 10, y: 66 + i, z: 10 } }))
  const run = async (params: Record<string, unknown>, skyLight: number, overhead: number, ceiling = 'stone', y = 64) => {
    const world: FakeWorld = { position: { x: 10.5, y, z: 10.5 }, inventory: [], skyLight, blocks: column(overhead, ceiling), actions: [] }
    const result = await explore.execute({ body: fakeBody(world, (a) => a.type === 'goto' ? failResult('PATH_NOT_FOUND') : undefined), world: {} as any }, explore.params.parse({ ...params, timeBudgetMs: 4000 }))
    return { result, gotos: world.actions.filter((a) => a.type === 'goto').length }
  }
  const cave = await run({ structure: 'village' }, 0, 6)
  assert.equal(cave.result.code, 'EXPLORE_UNDERGROUND')
  assert.equal(cave.gotos, 0, 'no walking at all')
  assert.equal(cave.result.retryable, false)
  assert.match(cave.result.message, /hand_stair_up/, 'no pickaxe: the hand stair is suggested')
  assert.equal((await run({ entities: ['cow'] }, 0, 6)).result.code, 'EXPLORE_UNDERGROUND')
  assert.notEqual((await run({ structure: 'mineshaft' }, 0, 6)).result.code, 'EXPLORE_UNDERGROUND', 'mineshafts are underground')
  assert.notEqual((await run({ blocks: ['iron_ore'] }, 0, 6)).result.code, 'EXPLORE_UNDERGROUND', 'ores are underground')
  assert.notEqual((await run({ structure: 'village' }, 0, 1, 'oak_planks')).result.code, 'EXPLORE_UNDERGROUND', 'a house roof is not underground')
  assert.equal((await run({ structure: 'village' }, 0, 0, 'stone', 20)).result.code, 'EXPLORE_UNDERGROUND', 'deep: underground without a visible ceiling')
  assert.notEqual((await run({ structure: 'village' }, 15, 0)).result.code, 'EXPLORE_UNDERGROUND')
})

test('stepInto walks into the cell when pathfinder stops short, and reports the goto code (A03-7)', async () => {
  const { stepInto } = await import('./exploration-skills.js')
  // Pathfinder stops 1 block short; holding forward moves the player into the cell.
  const world: FakeWorld = { position: { x: 4.5, y: 20, z: 5.5 }, inventory: [], actions: [] }
  let forward = false
  const body = fakeBody(world, (action, w) => {
    if (action.type === 'goto') return failResult('PATH_GOAL_NOT_REACHED')
    if (action.type === 'set_control' && action.control === 'forward') forward = action.state
    if (action.type === 'wait' && forward) w.position = { x: 5.5, y: 20, z: 5.5 }
    return undefined
  })
  const stepped = await stepInto(body, { x: 5, y: 20, z: 5 })
  assert.equal(stepped.ok, true)
  assert.equal(stepped.fallback, 'walk')
  assert.equal(stepped.gotoCode, 'PATH_GOAL_NOT_REACHED')
  assert.equal(world.actions.some((a) => a.type === 'set_control' && (a as any).control === 'jump'), false, 'no jump')
  // Far off: no blind walking, a second goto is tried and both codes are reported.
  const far: FakeWorld = { position: { x: 0.5, y: 20, z: 0.5 }, inventory: [], actions: [] }
  const missed = await stepInto(fakeBody(far, (a) => a.type === 'goto' ? failResult('PATH_NOT_FOUND') : undefined), { x: 5, y: 20, z: 5 })
  assert.equal(missed.ok, false)
  assert.equal(missed.gotoCode, 'PATH_NOT_FOUND/PATH_NOT_FOUND')
  assert.equal(far.actions.some((a) => a.type === 'set_control'), false)
})

test('hand stair: digs above the head first, then the next feet and head cells, then steps up; never places under itself (A03-4)', async () => {
  const { createNavigationSkillPack, handStairCells } = await import('./navigation-skills.js')
  const cells = handStairCells({ x: 0, z: 0 }, 100, { x: 1, z: 0 })
  assert.deepEqual(cells.jumpArc, { x: 0, y: 102, z: 0 })
  assert.deepEqual(cells.nextFeet, { x: 1, y: 101, z: 0 })
  assert.deepEqual(cells.nextHead, { x: 1, y: 102, z: 0 })
  assert.deepEqual(cells.support, { x: 1, y: 100, z: 0 })

  // Sealed 1x2 stone cell at y100-101 inside solid stone up to y104; open above: 3 steps reach it.
  const solid = new Map<string, string>()
  const key = (p: Vec3) => `${p.x},${p.y},${p.z}`
  for (let x = -3; x <= 3; x++) for (let z = -3; z <= 3; z++) for (let y = 99; y <= 104; y++) solid.set(`${x},${y},${z}`, 'stone')
  solid.delete('0,100,0'); solid.delete('0,101,0')
  const world: FakeWorld = { position: { x: 0.5, y: 100, z: 0.5 }, inventory: [{ name: 'cobblestone', count: 8 }], skyLight: 0, actions: [] }
  const body = fakeBody(world, (action, w) => {
    if (action.type === 'mine') { solid.delete(key(action.position)); return okResult() }
    if (action.type === 'goto') {
      const t = { x: Math.floor(action.position.x), y: Math.floor(action.position.y), z: Math.floor(action.position.z) }
      const feet = Math.floor(w.position.y)
      const open = !solid.has(key(t)) && !solid.has(`${t.x},${t.y + 1},${t.z}`) && solid.has(`${t.x},${t.y - 1},${t.z}`) && !solid.has(`${Math.floor(w.position.x)},${feet + 2},${Math.floor(w.position.z)}`)
      if (open && t.y - feet <= 1) { w.position = { x: t.x + 0.5, y: t.y, z: t.z + 0.5 }; w.skyLight = t.y >= 105 ? 15 : 0; return okResult() }
      return failResult('PATH_NOT_FOUND')
    }
    return undefined
  })
  // blockInCell reads queryBlocks: serve the solid map around the query center.
  body.queryBlocks = async (query) => {
    const c = query.center ?? world.position
    const r = Math.ceil(query.radius ?? 2)
    const out: any[] = []
    for (const [k, name] of solid) {
      const [x, y, z] = k.split(',').map(Number) as [number, number, number]
      if (Math.abs(x - c.x) <= r + 1 && Math.abs(y - c.y) <= r + 1 && Math.abs(z - c.z) <= r + 1 && (!query.names || query.names.includes(name))) out.push({ name, position: { x, y, z }, hardness: 1.5, harvestTools: ['wooden_pickaxe'], collision: true, distance: 1, visible: true, exposedFaces: [] })
    }
    return out
  }
  ;(body as any).observe = async () => ({ position: { ...world.position }, inventory: world.inventory, skyLight: world.skyLight, velocity: { x: 0, y: 0, z: 0 }, onGround: true, yaw: 0, dimension: 'overworld' })
  const stair = createNavigationSkillPack().find((s) => s.id === 'navigation.hand_stair_up')!
  // Fake digs are instant, so one call climbs several steps.
  const result = await stair.execute({ body, world: {} as any }, stair.params.parse({ restart: true, maxSteps: 3 }))
  assert.equal(result.code, 'OK', JSON.stringify(result).slice(0, 300))
  assert.ok(Number(result.evidence.verticalGain) >= 2.9, `gain ${result.evidence.verticalGain}`)
  const mines = world.actions.filter((a) => a.type === 'mine').map((a: any) => a.position)
  assert.deepEqual(mines.slice(0, 3), [{ x: 0, y: 102, z: 0 }, { x: 1, y: 101, z: 0 }, { x: 1, y: 102, z: 0 }].map((p) => {
    const d = result.evidence.direction as { x: number; z: number }
    return p.x === 0 ? p : { x: d.x, y: p.y, z: d.z }
  }), 'order: above own head, next feet, next head')
  assert.equal(world.actions.some((a) => a.type === 'place'), false, 'no block placed (no tower)')
  assert.ok(world.actions.every((a) => a.type !== 'mine' || (a as any).collectDrops === false), 'hand digs: collectDrops false')
})

test('A03-9: house/bed/shelter/kept table/own furnace/own chest are written to location memory', () => {
  const none = () => false
  const here = { x: 10.4, y: 64, z: -3.6 }
  assert.deepEqual(autoLocationsFor('building.build_house', {}, okResult('OK', { origin: { x: 5, y: 64, z: 5 }, size: 5 }), here, none).map((l) => [l.name, l.kind, l.x]), [['üs', 'base', 5]])
  assert.deepEqual(autoLocationsFor('building.build_house', {}, okResult('HOUSE_PROGRESS', { origin: { x: 5, y: 64, z: 5 } }), here, none), [])
  assert.equal(autoLocationsFor('survival.place_bed', {}, okResult('OK', { foot: { x: 1, y: 64, z: 2 } }), here, none)[0]?.name, 'yatak')
  assert.deepEqual(autoLocationsFor('survival.build_emergency_shelter', {}, okResult('OK', { entranceMode: 'dig_in' }), here, none).map((l) => [l.name, l.x, l.z]), [['sığınak', 10, -4]])
  assert.equal(autoLocationsFor('crafting.craft', {}, okResult('OK', { placedCraftingTable: { x: 1, y: 64, z: 1 }, tableReclaimed: true }), here, none).length, 0)
  assert.equal(autoLocationsFor('crafting.craft', { keepTable: true }, okResult('OK', { placedCraftingTable: { x: 1, y: 64, z: 1 } }), here, none)[0]?.name, 'masa')
  const furnace = okResult('OK', { furnace: { x: 3, y: 64, z: 3 }, furnaceType: 'furnace' })
  assert.equal(autoLocationsFor('processing.smelt', {}, furnace, here, none).length, 0, 'someone else\'s furnace is not recorded')
  assert.equal(autoLocationsFor('processing.smelt', {}, furnace, here, (name) => name === 'furnace')[0]?.name, 'fırın')
  assert.equal(autoLocationsFor('storage.deposit', { x: 7, y: 63, z: 7, item: 'dirt' }, okResult(), here, (name) => name === 'chest')[0]?.name, 'sandık 7,63,7')
  assert.equal(autoLocationsFor('storage.deposit', { x: 7, y: 63, z: 7, item: 'dirt' }, okResult(), here, none).length, 0)
  assert.equal(autoLocationsFor('survival.place_bed', {}, failResult('BED_NOT_VERIFIED'), here, none).length, 0)
  // Same name updates the same record: a second bed moves "yatak".
  const memory = new AgentMemory(':memory:')
  for (const foot of [{ x: 1, y: 64, z: 2 }, { x: 9, y: 70, z: 9 }]) {
    for (const location of autoLocationsFor('survival.place_bed', {}, okResult('OK', { foot }), here, none)) memory.markLocation({ ...location, dimension: 'overworld' })
  }
  const beds = memory.listLocations('base')
  assert.equal(beds.length, 1)
  assert.deepEqual([beds[0]!.x, beds[0]!.note], [9, 'oto: survival.place_bed (yatağın ayak ucu)'])
  assert.equal(memory.findLocations('yatak')[0]?.name, 'yatak')
  memory.close()
})

test('A06-4/A03-11: give_item, forced discard and follow only for friends with a heard, verified request', async () => {
  const previous = process.env.FRIENDS
  process.env.FRIENDS = 'Dost,Ikinci'
  try {
    const skills = createGameplaySkillPack()
    const world: FakeWorld = { position: { x: 0.5, y: 64, z: 0.5 }, inventory: [{ name: 'bread', count: 5 }, { name: 'diamond', count: 2 }], actions: [] }
    const events: any[] = []
    const body = fakeBody(world, (action, w) => {
      if (action.type === 'toss') { (w as any).add(action.item, -action.count); return okResult() }
      return undefined
    })
    body.getEvents = async (after = 0) => events.filter((event) => event.at > after)
    body.queryEntities = async () => [{ id: 7, name: 'Dost', kind: 'player', position: { x: 1.5, y: 64, z: 0.5 }, distance: 1 } as any]
    const run = async (id: string, params: Record<string, unknown>) => { const s = skill(skills, id); return s.execute({ body, world: {} as any }, s.params.parse(params)) }
    const say = (subject: string, message: string, verified = true, ago = 0) => events.push({ id: String(events.length), type: 'chat', at: Date.now() - ago, subject, payload: { message, identityVerified: verified } })

    assert.equal((await run('social.give_item', { username: 'Yabanci', item: 'bread', count: 1, requestedBy: 'Yabanci' })).code, 'NOT_A_FRIEND')
    assert.equal((await run('social.give_item', { username: 'Dost', item: 'bread', count: 2 })).code, 'REQUEST_REQUIRED')
    assert.equal((await run('social.give_item', { username: 'Dost', item: 'bread', count: 2, requestedBy: 'Dost' })).code, 'REQUEST_NOT_HEARD')
    say('Dost', 'ekmek ver', false)
    assert.equal((await run('social.give_item', { username: 'Dost', item: 'bread', count: 2, requestedBy: 'Dost' })).code, 'REQUEST_NOT_HEARD', 'unverified sender does not count')
    say('Dost', 'eski istek', true, 6 * 60_000)
    assert.equal((await run('social.give_item', { username: 'Dost', item: 'bread', count: 2, requestedBy: 'Dost' })).code, 'REQUEST_NOT_HEARD', 'outside the 5 min window')
    say('Dost', 'bana 2 ekmek ver')
    const bread = await run('social.give_item', { username: 'Dost', item: 'bread', count: 2, requestedBy: 'Dost' })
    assert.equal(bread.code, 'OK')
    assert.equal(world.inventory.find((item) => item.name === 'bread')?.count, 3)
    // Valuable: only the recipient themself, confirmed.
    assert.equal((await run('social.give_item', { username: 'Dost', item: 'diamond', count: 1, requestedBy: 'Ikinci', valuableConfirmed: true })).code, 'VALUABLE_NEEDS_OWN_REQUEST')
    assert.equal((await run('social.give_item', { username: 'Dost', item: 'diamond', count: 1, requestedBy: 'Dost' })).code, 'VALUABLE_CONFIRM_REQUIRED')
    assert.equal((await run('social.give_item', { username: 'Dost', item: 'diamond', count: 1, requestedBy: 'Dost', valuableConfirmed: true })).code, 'OK')
    events.length = 0
    say('Dost', 'elmas ver', true, 3 * 60_000)
    assert.equal((await run('social.give_item', { username: 'Dost', item: 'diamond', count: 1, requestedBy: 'Dost', valuableConfirmed: true })).code, 'REQUEST_NOT_HEARD', 'valuable window is 2 min')
    // Forced discard of protected items.
    assert.equal((await run('storage.discard_junk', { items: [{ item: 'diamond', count: 1 }], force: true })).code, 'REQUEST_REQUIRED')
    assert.equal((await run('storage.discard_junk', { items: [{ item: 'diamond', count: 1 }], force: true, requestedBy: 'Yabanci' })).code, 'NOT_A_FRIEND')
    assert.equal(world.inventory.find((item) => item.name === 'diamond')?.count, 1)
    // Follow.
    assert.equal((await run('navigation.follow_player_once', { username: 'Yabanci' })).code, 'NOT_A_FRIEND')
    assert.equal((await run('navigation.follow_player', { username: 'Yabanci' })).code, 'NOT_A_FRIEND')
    assert.equal((await run('navigation.follow_player_once', { username: 'Dost' })).ok, true)
  } finally {
    if (previous === undefined) delete process.env.FRIENDS
    else process.env.FRIENDS = previous
  }
})
