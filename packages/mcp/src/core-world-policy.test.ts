// World model, Minecraft knowledge and the policy body (split from core.test.ts, Gorev 16).
import test from 'node:test'
import assert from 'node:assert/strict'
import type { PrimitiveAction, WorldEvent, Observation } from './contracts.js'
import { WorldModel } from './world-model.js'
import { MinecraftKnowledge } from './minecraft-knowledge.js'
import { PolicyBody, defaultAgentPolicy } from './policy.js'
import { MockBody, baseObservation } from './core-fixtures.js'

test('world model filters stale entities', () => {
  const world = new WorldModel()
  const state = baseObservation()
  state.nearbyEntities.push({
    id: 1, name: 'zombie', kind: 'mob', position: { x: 1, y: 64, z: 1 }, distance: 1.4,
    hostile: true, visible: true, metadata: {}, lastSeenAt: 1000
  })
  world.ingestObservation(state)
  assert.equal(world.liveEntities(1000, 5000).length, 0)
})

test('world model bounds transient block and entity caches for long-running exploration', () => {
  const world = new WorldModel({ maxKnownBlocks: 2, maxKnownEntities: 2, entityRetentionMs: 60_000 })
  const state = baseObservation()
  state.nearbyBlocks = [0, 1, 2].map((x) => ({
    name: 'stone', position: { x, y: 64, z: 0 }, distance: x, properties: {}, harvestTools: [], exposedFaces: ['up'] as const,
    visible: true, discovered: true, lastSeenAt: state.observedAt
  }))
  state.nearbyEntities = [1, 2, 3].map((id) => ({
    id, name: 'zombie', kind: 'mob' as const, position: { x: id, y: 64, z: 1 }, distance: id,
    hostile: true, visible: true, metadata: {}, lastSeenAt: state.observedAt
  }))
  world.ingestObservation(state)
  assert.equal(world.knownBlocks().length, 2)
  assert.equal(world.liveEntities(60_000, state.observedAt).length, 2)
})

test('minecraft knowledge expands a crafting dependency tree', () => {
  const knowledge = new MinecraftKnowledge('1.21.11')
  const plan = knowledge.planObtain('wooden_pickaxe', 1, { oak_planks: 3, stick: 2 })
  assert.equal(plan.method, 'craft')
  assert.equal(plan.item, 'wooden_pickaxe')
  assert.ok(plan.children.every((child) => child.method === 'already_have'))
})

test('policy blocks player attacks while allowing mob attacks', async () => {
  const body = new MockBody()
  body.queryEntities = async () => [
    { id: 1, name: 'Steve', kind: 'player', position: { x: 1, y: 64, z: 0 }, distance: 1, hostile: false, visible: true, metadata: {}, lastSeenAt: Date.now() },
    { id: 2, name: 'zombie', kind: 'mob', position: { x: 2, y: 64, z: 0 }, distance: 2, hostile: true, visible: true, metadata: {}, lastSeenAt: Date.now() }
  ] as any
  const protectedBody = new PolicyBody(body)
  const pvp = await protectedBody.executePrimitive({ type: 'attack', entityId: 1 })
  const rangedPvp = await protectedBody.executePrimitive({ type: 'ranged_attack', entityId: 1, weapon: 'bow' })
  const mob = await protectedBody.executePrimitive({ type: 'attack', entityId: 2 })
  assert.equal(pvp.code, 'POLICY_DENIED')
  assert.equal(rangedPvp.code, 'POLICY_DENIED')
  assert.equal(mob.ok, true)
})

test('Gorev 13: strict profile never uses griefing items (lava, fire, explosives); water bucket and loose profile unaffected; MCAI_GRIEF_ESYA=0 old', async () => {
  const body = new MockBody()
  const strict = new PolicyBody(body, { ...defaultAgentPolicy, strict: true } as any)
  for (const action of [
    { type: 'place', item: 'tnt', position: { x: 1, y: 64, z: 0 } },
    { type: 'use_item_on_block', item: 'minecraft:flint_and_steel', position: { x: 1, y: 64, z: 0 } },
    { type: 'hold_use_at_block', item: 'lava_bucket', position: { x: 1, y: 63, z: 0 }, durationMs: 50 },
    { type: 'use', item: 'fire_charge' },
    { type: 'equip', item: 'flint_and_steel' }
  ] as PrimitiveAction[]) {
    const r = await strict.executePrimitive(action)
    assert.equal(r.code, 'GRIEF_ITEM_DENIED', JSON.stringify(action))
  }
  assert.equal(body.actions.length, 0)
  const water = await strict.executePrimitive({ type: 'hold_use_at_block', item: 'water_bucket', position: { x: 1, y: 63, z: 0 }, durationMs: 50 })
  assert.notEqual(water.code, 'GRIEF_ITEM_DENIED')
  const loose = new PolicyBody(body, { ...defaultAgentPolicy, strict: false } as any)
  assert.notEqual((await loose.executePrimitive({ type: 'place', item: 'tnt', position: { x: 1, y: 64, z: 0 } })).code, 'GRIEF_ITEM_DENIED')
  process.env.MCAI_GRIEF_ESYA = '0'
  try { assert.notEqual((await strict.executePrimitive({ type: 'place', item: 'tnt', position: { x: 1, y: 64, z: 0 } })).code, 'GRIEF_ITEM_DENIED') }
  finally { delete process.env.MCAI_GRIEF_ESYA }
})

test('policy blocks scaffold routing when placement is disabled', async () => {
  const body = new MockBody()
  const protectedBody = new PolicyBody(body, { ...defaultAgentPolicy, allowBlockPlacement: false })
  const result = await protectedBody.executePrimitive({
    type: 'goto_with_scaffold', position: { x: 4, y: 70, z: 2 }, scaffoldItems: ['cobblestone']
  })
  assert.equal(result.code, 'POLICY_DENIED')
  assert.equal(body.actions.length, 0)
})

test('policy forwards protected regions as scaffold placement exclusions', async () => {
  const body = new MockBody()
  const protectedBody = new PolicyBody(body, {
    ...defaultAgentPolicy,
    protectedCenters: [{ center: { x: 5, y: 64, z: 0 }, radius: 2, dimension: 'overworld' }]
  })
  const result = await protectedBody.executePrimitive({
    type: 'goto_with_scaffold', position: { x: 10, y: 70, z: 0 }, scaffoldItems: ['cobblestone']
  })
  assert.equal(result.ok, true)
  const forwarded = body.actions[0]
  assert.equal(forwarded?.type, 'goto_with_scaffold')
  if (forwarded?.type !== 'goto_with_scaffold') throw new Error('Expected scaffold action')
  assert.deepEqual(forwarded.placementExclusions, [{ center: { x: 5, y: 64, z: 0 }, radius: 2 }])
})

test('custom payload policy enforces channel allowlist and byte limit', async () => {
  const body = new MockBody()
  const protectedBody = new PolicyBody(body, {
    ...defaultAgentPolicy,
    allowCustomPayload: true,
    allowedCustomPayloadChannels: ['example:known'],
    maxCustomPayloadBytes: 2
  })
  const wrongChannel = await protectedBody.executePrimitive({ type: 'custom_payload', channel: 'example:other', dataBase64: Buffer.from('ok').toString('base64') })
  const tooLarge = await protectedBody.executePrimitive({ type: 'custom_payload', channel: 'example:known', dataBase64: Buffer.from('big').toString('base64') })
  const allowed = await protectedBody.executePrimitive({ type: 'custom_payload', channel: 'example:known', dataBase64: Buffer.from('ok').toString('base64') })
  assert.equal(wrongChannel.code, 'POLICY_DENIED')
  assert.equal(tooLarge.code, 'POLICY_DENIED')
  assert.equal(allowed.ok, true)
  assert.equal(body.actions.length, 1)
})

test('protected policy regions are dimension-aware', async () => {
  const body = new MockBody()
  const protectedBody = new PolicyBody(body, {
    ...defaultAgentPolicy,
    protectedCenters: [{ center: { x: 10, y: 64, z: 10 }, radius: 4, dimension: 'the_nether' }]
  })
  const overworld = await protectedBody.executePrimitive({ type: 'mine', position: { x: 10, y: 64, z: 10 } })
  assert.equal(overworld.ok, true)
  body.state.dimension = 'the_nether'
  const nether = await protectedBody.executePrimitive({ type: 'mine', position: { x: 10, y: 64, z: 10 } })
  assert.equal(nether.code, 'POLICY_DENIED')
})

test('world model deduplicates replayed event ids', () => {
  const world = new WorldModel()
  const event: WorldEvent = { id: 'session:1', type: 'health', at: 1000, payload: {} }
  world.ingestEvents([event])
  world.ingestEvents([event])
  assert.equal(world.recentEvents(10).length, 1)
})

test('world model exposes only changed POIs for persistence', () => {
  const world = new WorldModel()
  const persisted = {
    id: 'storage:overworld:1,64,1', type: 'storage', name: 'chest', dimension: 'overworld',
    position: { x: 1, y: 64, z: 1 }, confidence: 1, discoveredAt: 1000, lastConfirmedAt: 1000, metadata: {}
  }
  world.upsertPoi(persisted, false)
  assert.equal(world.drainDirtyPois().length, 0)
  world.upsertPoi({ ...persisted, lastConfirmedAt: 2000 })
  const dirty = world.drainDirtyPois()
  assert.equal(dirty.length, 1)
  assert.equal(dirty[0]?.lastConfirmedAt, 2000)
  assert.equal(world.drainDirtyPois().length, 0)
})

test('world model returns most recently confirmed POIs first', () => {
  const world = new WorldModel()
  const base = { type: 'storage', name: 'chest', dimension: 'overworld', confidence: 1, metadata: {} }
  world.upsertPoi({ ...base, id: 'old', position: { x: 0, y: 64, z: 0 }, discoveredAt: 1, lastConfirmedAt: 10 })
  world.upsertPoi({ ...base, id: 'new', position: { x: 1, y: 64, z: 0 }, discoveredAt: 2, lastConfirmedAt: 20 })
  assert.deepEqual(world.pointsOfInterest().map((poi) => poi.id), ['new', 'old'])
  assert.deepEqual(world.pointsOfInterest(undefined, 1).map((poi) => poi.id), ['new'])
})

test('world model infers home only from a complete local base signature', () => {
  const world = new WorldModel()
  const state = baseObservation()
  const seen = state.observedAt
  const block = (name: string, x: number, y: number, z: number): Observation['nearbyBlocks'][number] => ({
    name,
    position: { x, y, z },
    distance: Math.hypot(x, y - 64, z),
    properties: {},
    harvestTools: [],
    exposedFaces: ['up'],
    visible: true,
    discovered: true,
    lastSeenAt: seen
  })
  state.nearbyBlocks = [
    block('red_bed', 0, 64, 0),
    block('chest', 2, 64, 0),
    block('crafting_table', -2, 64, 0),
    block('furnace', 0, 64, 2),
    block('oak_door', 0, 64, -3)
  ]
  world.ingestObservation(state)
  assert.equal(world.pointsOfInterest('home').length, 1)
  assert.deepEqual(world.pointsOfInterest('home')[0]?.position, { x: 0, y: 64, z: 0 })
  assert.equal(world.pointsOfInterest('home_entrance').length, 1)
  assert.deepEqual(world.pointsOfInterest('home_entrance')[0]?.position, { x: 0, y: 64, z: -3 })

  const incomplete = new WorldModel()
  state.nearbyBlocks = [block('red_bed', 0, 64, 0), block('chest', 2, 64, 0)]
  incomplete.ingestObservation(state)
  assert.equal(incomplete.pointsOfInterest('home').length, 0)
})
