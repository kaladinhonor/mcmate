// Core/gameplay skills and the skill runner (split from core.test.ts, Gorev 16).
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import type { PrimitiveAction, SkillResult } from './contracts.js'
import { SkillRegistry, createCoreSkills, SkillRunner } from './skills.js'
import { WorldModel } from './world-model.js'
import { AgentMemory } from './memory.js'
import { createGameplaySkillPack } from './skill-packs.js'
import { canonicalizeSkillCall } from './skill-compat.js'
import { createTreeSkillPack } from './tree-skills.js'
import { createNavigationSkillPack } from './navigation-skills.js'
import { createVillagerSkillPack } from './villager-skills.js'
import { MockBody } from './core-fixtures.js'

test('verified movement skill succeeds only after state reaches target', async () => {
  const body = new MockBody()
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const result = await runner.run('movement.goto', { x: 10, y: 64, z: -3, tolerance: 1 })
  assert.equal(result.ok, true)
  assert.deepEqual(body.state.position, { x: 10, y: 64, z: -3 })
})

test('zombie villager cure verifies potion and apple consumption before waiting for conversion', async () => {
  class CureBody extends MockBody {
    cured = false
    consumePotion = true
    override async queryEntities(options?: any): Promise<any[]> {
      if (options?.names?.includes('zombie_villager')) {
        return this.cured ? [] : [{ id: 7, name: 'zombie_villager', position: { x: 2, y: 64, z: 0 } }]
      }
      if (options?.names?.includes('villager')) {
        return this.cured ? [{ id: 8, name: 'villager', position: { x: 2.5, y: 64, z: 0 } }] : []
      }
      return []
    }
    override async executePrimitive(action: PrimitiveAction): Promise<SkillResult> {
      this.actions.push(action)
      const at = Date.now()
      if (action.type === 'goto') this.state.position = { ...action.position }
      if (action.type === 'use' && this.consumePotion) {
        const potion = this.state.inventory.find((item) => item.name === 'splash_potion')
        if (potion) potion.count -= 1
        this.state.inventory = this.state.inventory.filter((item) => item.count > 0)
      }
      if (action.type === 'interact_entity') {
        const apple = this.state.inventory.find((item) => item.name === 'golden_apple')
        if (apple) apple.count -= 1
        this.state.inventory = this.state.inventory.filter((item) => item.count > 0)
        this.cured = true
      }
      return { ok: true, code: 'OK', message: 'mock', startedAt: at, endedAt: at, evidence: {}, retryable: false }
    }
  }

  const runWith = async (body: CureBody) => {
    const registry = new SkillRegistry()
    for (const skill of createVillagerSkillPack()) registry.register(skill)
    const runner = new SkillRunner(registry, { body, world: new WorldModel() })
    return runner.run('villager.cure_zombie', { entityId: 7, timeoutMs: 30000 })
  }

  const body = new CureBody()
  body.state.inventory = [
    { name: 'splash_potion', count: 1, slot: 9, nbt: { potion: 'weakness' } } as any,
    { name: 'golden_apple', count: 1, slot: 10 } as any
  ]
  const cured = await runWith(body)
  assert.equal(cured.ok, true, `${cured.code}: ${cured.message}`)
  assert.equal(cured.evidence.potionConsumed, 1)
  assert.equal(cured.evidence.goldenAppleConsumed, 1)

  const noPotionUse = new CureBody()
  noPotionUse.consumePotion = false
  noPotionUse.state.inventory = [
    { name: 'splash_potion', count: 1, slot: 9, nbt: { potion: 'weakness' } } as any,
    { name: 'golden_apple', count: 1, slot: 10 } as any
  ]
  const failedCure = await runWith(noPotionUse)
  assert.equal(failedCure.ok, false)
  assert.equal(failedCure.code, 'WEAKNESS_POTION_NOT_CONSUMED')
  assert.equal(noPotionUse.actions.some((action) => action.type === 'interact_entity'), false, 'cure proceeded to golden apple after unconfirmed potion throw')
})

test('skill compatibility canonicalizes observed planner aliases and spatial parameter shapes', async () => {
  const body = new MockBody()
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  for (const skill of createGameplaySkillPack()) if (!registry.has(skill.id)) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })

  const moved = await runner.run('navigation.goto', { target: { x: 3, y: 64, z: -2 }, tolerance: 1 })
  assert.equal(moved.ok, true)
  assert.deepEqual(body.state.position, { x: 3, y: 64, z: -2 })
  assert.equal((moved.evidence.compatibility as any)?.canonicalSkillId, 'movement.goto')

  const mined = await runner.run('world.mine_block', { position: { x: 4, y: 63, z: -2 } })
  assert.equal(mined.ok, true)
  assert.equal(body.actions.at(-1)?.type, 'mine')

  const placed = await runner.run('block.place', { name: 'cobblestone', x: 4, y: 64, z: -2 })
  assert.equal(placed.ok, true)
  const place = body.actions.at(-1) as any
  assert.equal(place.type, 'place')
  assert.equal(place.item, 'cobblestone')

  const exactWithNestedTarget = await runner.run('movement.goto', { position: { x: 5, y: 64, z: -2 } })
  assert.equal(exactWithNestedTarget.ok, true)
  assert.deepEqual(body.state.position, { x: 5, y: 64, z: -2 })

  const toolMisuse = await runner.run('query_blocks', { radius: 8 })
  assert.equal(toolMisuse.code, 'UNKNOWN_SKILL')

  const canonical = canonicalizeSkillCall('navigation.goto', { target: { x: 3, y: 64, z: -2 }, tolerance: 1 })
  assert.deepEqual(canonical.params, { x: 3, y: 64, z: -2, tolerance: 1 })
})

test('safe skill defaults cover observed omitted planner fields', async () => {
  const body = new MockBody()
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  for (const skill of createGameplaySkillPack()) if (!registry.has(skill.id)) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })

  const withdraw = await runner.run('storage.withdraw', { x: 1, y: 64, z: 1, item: 'stone' })
  assert.equal(withdraw.ok, true)
  const withdrawal = body.actions.at(-1) as any
  assert.equal(withdrawal.type, 'withdraw')
  assert.equal(withdrawal.count, 1)

  const escape = await runner.run('survival.escape_danger', {})
  assert.notEqual(escape.code, 'INVALID_SKILL_INPUT')
})

test('storage transfer boundedly approaches a visible viewpoint after occlusion', async () => {
  const body = new MockBody()
  body.state.inventory = [{ name: 'stone', count: 4, slot: 9 }]
  body.inspectContainer = async () => ({
    position: { x: 2, y: 64, z: 0 }, dimension: 'overworld', kind: 'chest', observedAt: Date.now(),
    items: [{ name: 'stone', count: 3, slot: 0 }]
  }) as any
  body.queryBlocks = async () => [{
    name: 'stone',
    position: { x: 1, y: 63, z: 0 },
    distance: 1,
    stateId: 1,
    properties: {},
    harvestTools: [],
    exposedFaces: ['up'],
    visible: true,
    discovered: true,
    reachable: true,
    lastSeenAt: Date.now()
  }] as any
  let transfers = 0
  body.executePrimitive = async (action: PrimitiveAction): Promise<SkillResult> => {
    body.actions.push(action)
    const at = Date.now()
    if (action.type === 'deposit') {
      transfers++
      if (transfers === 1) return { ok: false, code: 'TARGET_NOT_VISIBLE', message: 'occluded', startedAt: at, endedAt: at, evidence: {}, retryable: true }
    }
    if (action.type === 'goto') body.state.position = { ...action.position }
    return { ok: true, code: 'OK', message: 'mock', startedAt: at, endedAt: at, evidence: {}, retryable: false }
  }
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  const memory = new AgentMemory(':memory:')
  try {
    const runner = new SkillRunner(registry, { body, world: new WorldModel(), memory })
    const result = await runner.run('storage.deposit', { x: 2, y: 64, z: 0, item: 'stone', count: 1 })
    assert.equal(result.ok, true)
    assert.equal(result.evidence.approachedContainer, true)
    assert.equal(result.evidence.containerSnapshotPersisted, true)
    assert.equal(transfers, 2)
    assert.deepEqual(body.actions.map((action) => action.type), ['deposit', 'goto', 'deposit'])
    const remembered = memory.listContainers('stone')
    assert.equal(remembered.length, 1)
    assert.equal(remembered[0]?.items[0]?.count, 3)
  } finally {
    memory.close()
  }
})

test('tree harvest can deterministically select the nearest visible root when coordinates are omitted', async () => {
  const body = new MockBody()
  body.queryBlocks = async (query?: any) => {
    if (query?.names) return []
    return [{
      name: 'oak_log',
      position: { x: 2, y: 64, z: 0 },
      distance: 2,
      stateId: 1,
      properties: {},
      harvestTools: [],
      exposedFaces: ['up', 'north'],
      visible: true,
      discovered: true,
      reachable: true,
      lastSeenAt: Date.now()
    }]
  }
  const registry = new SkillRegistry()
  for (const skill of createTreeSkillPack()) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })

  const automatic = await runner.run('resource.harvest_connected_tree', { maxLogs: 1, replant: false })
  assert.equal(automatic.ok, true)
  assert.equal(automatic.evidence.rootSelection, 'nearest_visible')
  assert.deepEqual(automatic.evidence.root, { x: 2, y: 64, z: 0 })

  const incomplete = await runner.run('resource.harvest_connected_tree', { x: 2, maxLogs: 1 })
  assert.equal(incomplete.code, 'INCOMPLETE_TREE_ROOT')
})

test('surface escape does not count horizontal goto success as staircase elevation', async () => {
  const body = new MockBody()
  body.state.position = { x: 0.5, y: 64, z: 0.5 }
  body.state.onGround = true
  body.state.velocity = { x: 0, y: 0, z: 0 }
  // The carved (pickaxe) staircase is under test; without a pickaxe escape hands over to navigation.hand_stair_up.
  body.state.inventory = [{ name: 'stone_pickaxe', count: 1, slot: 36 }]
  body.queryBlocks = async () => []
  body.executePrimitive = async (action: PrimitiveAction): Promise<SkillResult> => {
    body.actions.push(action)
    const at = Date.now()
    // Simulate the historical false-positive primitive: Pathfinder reports OK
    // for the horizontal target radius but physics never gains elevation.
    return { ok: true, code: 'OK', message: 'mock horizontal success', startedAt: at, endedAt: at, evidence: {}, retryable: false }
  }
  const registry = new SkillRegistry()
  for (const skill of createNavigationSkillPack()) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const result = await runner.run('navigation.escape_to_surface', { radius: 4, maxSteps: 1, timeBudgetMs: 5000 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'STAIR_NO_VERTICAL_PROGRESS')
  assert.equal(result.evidence.stairSteps, 0)
  assert.equal((result.evidence.stairVerticalGains as number[]).length, 0)
  assert.equal(body.state.position.y, 64)
})

test('Gorev 13: surface escape puts a scaffold floor under a step over water (flooded pit); old flag and dry floor do not', async () => {
  const run = async (opts: { inWater: boolean; floorName: string; legacy: boolean }) => {
    const body = new MockBody()
    body.state.position = { x: 0.5, y: 140, z: 0.5 }
    body.state.onGround = true
    body.state.inWater = opts.inWater
    body.state.velocity = { x: 0, y: 0, z: 0 }
    body.state.inventory = [{ name: 'stone_pickaxe', count: 1, slot: 36 }, { name: 'cobblestone', count: 8, slot: 37 }]
    ;(body as any).queryBlocks = async (q: any) => {
      const c = q.center
      if (!c) return []
      const cell = { x: Math.floor(c.x), y: Math.floor(c.y), z: Math.floor(c.z) }
      // every neighbouring floor at y140 is the probed fluid/solid
      if (cell.y !== 140 || (cell.x === 0 && cell.z === 0)) return []
      return [{ name: opts.floorName, position: cell, distance: 1, stateId: 1, properties: {}, harvestTools: [], exposedFaces: ['up'], visible: true, discovered: true, reachable: true, lastSeenAt: Date.now() }] as any
    }
    body.executePrimitive = async (action: PrimitiveAction): Promise<SkillResult> => {
      body.actions.push(action)
      const at = Date.now()
      return { ok: action.type !== 'goto', code: action.type === 'goto' ? 'PATH_NOT_FOUND' : 'OK', message: 'mock', startedAt: at, endedAt: at, evidence: {}, retryable: true }
    }
    const before = process.env.MCAI_ESCAPE_STEP_SUPPORT_LEGACY
    if (opts.legacy) process.env.MCAI_ESCAPE_STEP_SUPPORT_LEGACY = '1'; else delete process.env.MCAI_ESCAPE_STEP_SUPPORT_LEGACY
    try {
      const registry = new SkillRegistry()
      for (const skill of createNavigationSkillPack()) registry.register(skill)
      const runner = new SkillRunner(registry, { body, world: new WorldModel() })
      await runner.run('navigation.escape_to_surface', { radius: 4, maxSteps: 1, timeBudgetMs: 6000 })
    } finally {
      if (before === undefined) delete process.env.MCAI_ESCAPE_STEP_SUPPORT_LEGACY; else process.env.MCAI_ESCAPE_STEP_SUPPORT_LEGACY = before
    }
    return body.actions.filter((a: any) => a.type === 'place' && a.position.y === 140)
  }
  const water = await run({ inWater: true, floorName: 'water', legacy: false })
  assert.equal(water.length, 1, 'one support block beside the feet')
  assert.equal((water[0] as any).item, 'cobblestone')
  assert.ok(!((water[0] as any).position.x === 0 && (water[0] as any).position.z === 0), 'never under the player')
  assert.equal((await run({ inWater: true, floorName: 'water', legacy: true })).length, 0)
  assert.equal((await run({ inWater: false, floorName: 'stone', legacy: false })).length, 0)
})

test('movement verification matches the body half-block GoalNear margin', async () => {
  const body = new MockBody()
  body.executePrimitive = async (action: PrimitiveAction): Promise<SkillResult> => {
    body.actions.push(action)
    const at = Date.now()
    if (action.type === 'goto') body.state.position = { x: action.position.x + 1.35, y: action.position.y, z: action.position.z }
    return { ok: true, code: 'OK', message: 'mock-with-goal-margin', startedAt: at, endedAt: at, evidence: {}, retryable: false }
  }
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const result = await runner.run('movement.goto', { x: 10, y: 64, z: -3, tolerance: 1 })
  assert.equal(result.ok, true)
})

test('skill runner converts planner mistakes into structured failures instead of throwing', async () => {
  const body = new MockBody()
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const unknown = await runner.run('not.a.real.skill', {})
  const invalid = await runner.run('movement.goto', { x: 'wrong', y: 64, z: 0 })
  assert.equal(unknown.code, 'UNKNOWN_SKILL')
  assert.equal(invalid.code, 'INVALID_SKILL_INPUT')
  assert.equal(unknown.ok, false)
  assert.equal(invalid.ok, false)
})

test('skill runner abort cancels active primitive and blocks follow-up mutation', async () => {
  const body = new MockBody()
  let releaseWait: ((result: SkillResult) => void) | undefined
  let cancelCalls = 0
  body.executePrimitive = async (action: PrimitiveAction): Promise<SkillResult> => {
    body.actions.push(action)
    const at = Date.now()
    if (action.type === 'wait') {
      return new Promise<SkillResult>((resolve) => { releaseWait = resolve })
    }
    return { ok: true, code: 'OK', message: 'unexpected-follow-up', startedAt: at, endedAt: at, evidence: {}, retryable: false }
  }
  body.cancelCurrentAction = async (): Promise<void> => {
    cancelCalls++
    const at = Date.now()
    releaseWait?.({ ok: false, code: 'ACTION_CANCELLED', message: 'cancelled', startedAt: at, endedAt: at, evidence: {}, retryable: false })
  }

  const registry = new SkillRegistry()
  registry.register({
    id: 'test.abort_scope',
    version: 1,
    category: 'test',
    description: 'fixture',
    params: z.object({}),
    execute: async ({ body: scopedBody }) => {
      await scopedBody.executePrimitive({ type: 'wait', ms: 30_000 })
      const second = await scopedBody.executePrimitive({ type: 'chat', message: 'must-not-send' })
      return second
    }
  })
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const controller = new AbortController()
  const running = runner.run('test.abort_scope', {}, { signal: controller.signal })
  setTimeout(() => controller.abort(new Error('MCP_ACTION_TIMEOUT after 25ms')), 25)
  const result = await running
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ACTION_TIMEOUT')
  assert.ok(cancelCalls >= 1)
  assert.equal(body.actions.filter((action) => action.type === 'chat').length, 0)
})

test('generic GUI skill rejects out-of-range protocol click modes before execution', async () => {
  const body = new MockBody()
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const result = await runner.run('gui.click_slot', { slot: 0, mouseButton: 0, mode: 99 })
  assert.equal(result.ok, false)
  assert.equal(result.code, 'INVALID_SKILL_INPUT')
  assert.equal(body.actions.length, 0)
})

test('mature crop skill uses block age and replants after harvest', async () => {
  const body = new MockBody()
  body.queryBlocks = async () => [{
    name: 'wheat', position: { x: 2, y: 64, z: 2 }, distance: 3, stateId: 1,
    properties: { age: 7 }, harvestTools: [], exposedFaces: ['up'], visible: true,
    discovered: true, reachable: true, lastSeenAt: Date.now()
  }] as any
  const registry = new SkillRegistry()
  for (const skill of createGameplaySkillPack()) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const result = await runner.run('farming.harvest_mature_area', { crops: ['wheat'], radius: 8, maxHarvests: 4 })
  assert.equal(result.ok, true)
  // Seeds are used on the soil top face, like a player plants them.
  assert.deepEqual(body.actions.filter((a) => a.type === 'mine' || a.type === 'place' || a.type === 'use_item_on_block').map((a) => a.type), ['mine', 'use_item_on_block'])
  const planted = body.actions.find((a) => a.type === 'use_item_on_block') as Extract<PrimitiveAction, { type: 'use_item_on_block' }> | undefined
  assert.equal(planted?.item, 'wheat_seeds')
  assert.deepEqual(planted?.position, { x: 2, y: 63, z: 2 })
  assert.deepEqual(planted?.face, { x: 0, y: 1, z: 0 })
})

test('vertical plant harvest preserves the lowest block in each column', async () => {
  const body = new MockBody()
  body.queryBlocks = async () => [
    { name: 'sugar_cane', position: { x: 1, y: 64, z: 1 }, distance: 2, properties: {}, harvestTools: [], exposedFaces: [], visible: true, discovered: true, lastSeenAt: Date.now() },
    { name: 'sugar_cane', position: { x: 1, y: 65, z: 1 }, distance: 2, properties: {}, harvestTools: [], exposedFaces: [], visible: true, discovered: true, lastSeenAt: Date.now() },
    { name: 'sugar_cane', position: { x: 1, y: 66, z: 1 }, distance: 2, properties: {}, harvestTools: [], exposedFaces: [], visible: true, discovered: true, lastSeenAt: Date.now() }
  ] as any
  const registry = new SkillRegistry()
  for (const skill of createGameplaySkillPack()) registry.register(skill)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const result = await runner.run('farming.harvest_vertical_plants', { block: 'sugar_cane', radius: 8, maxBreaks: 8 })
  assert.equal(result.ok, true)
  const minedYs = body.actions.filter((a): a is Extract<PrimitiveAction, { type: 'mine' }> => a.type === 'mine').map((a) => a.position.y).sort()
  assert.deepEqual(minedYs, [65, 66])
})
