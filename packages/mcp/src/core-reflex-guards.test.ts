// Reflexes, failure ledger, lifecycle abort and respawn threat (split from core.test.ts, Gorev 16).
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import type { PrimitiveAction, SkillResult, Body } from './contracts.js'
import { evaluateQuickReflex, evaluateReflex, evaluateRespawnThreat } from './reflexes.js'
import { classifyPathError, FailureLedger, bindLifecycleAbort, nextReflexBackoff, inventoryKeptAfterDeath } from './mcp-guards.js'
import { MineflayerBody } from './mineflayer-body.js'
import { createAdvancedSkillPack } from './advanced-skills.js'
import { SkillRegistry, SkillRunner } from './skills.js'
import { WorldModel } from './world-model.js'
import { MockBody, baseObservation } from './core-fixtures.js'

test('quick reflex supervisor prioritizes immediate survival hazards', () => {
  const base = {
    health: 20, food: 20, air: 20, inWater: false, inLava: false, onFire: false,
    nearby: { visibleHostiles: [] as Array<{ name: string; distance: number; primed?: boolean }> }
  }
  assert.deepEqual(evaluateQuickReflex({ ...base, health: 5, nearby: { visibleHostiles: [{ name: 'zombie', distance: 3 }] } }), {
    priority: 90, type: 'retreat', reason: 'Low health (5) with zombie at 3.0m'
  })
  assert.equal(evaluateQuickReflex({ ...base, nearby: { visibleHostiles: [{ name: 'creeper', distance: 5, primed: true }] } }).priority, 98)
  assert.deepEqual(evaluateQuickReflex({ ...base, food: 3 }), {
    priority: 70, type: 'eat', reason: 'Food critically low (3)'
  })
})

test('quick reflex ignores distant, self-generated and non-actionable hazard signals', () => {
  const base = {
    health: 20, food: 20, air: 20, inWater: false, inLava: false, onFire: false,
    position: { x: 25.5, y: 90, z: -0.5 },
    nearby: { visibleHostiles: [] as Array<{ name: string; distance: number; primed?: boolean }> }
  }
  // Fire 20 blocks away and the supervisor's own cancel bookkeeping are not hazards.
  assert.equal(evaluateQuickReflex({ ...base, recentEvents: ['block_update:air->fire@45.0,90.0,3.0'] }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...base, recentEvents: ['action_cancelled:reflex:block_update:fire->air'] }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...base, recentEvents: ['block_update:fire->air@25.0,90.0,-1.0'] }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...base, recentEvents: ['block_update:air->fire@25.0,90.0,-1.0'] }).priority, 95)
  // Stale low air with the eyes above water must not trigger a drowning escape.
  assert.equal(evaluateQuickReflex({ ...base, inWater: true, air: 2, eyeInWater: false }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...base, inWater: true, air: 2, eyeInWater: true }).priority, 100)
  // Dead players get no reflex actions.
  assert.equal(evaluateQuickReflex({ ...base, health: 0, nearby: { visibleHostiles: [{ name: 'zombie', distance: 2 }] } }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...base, health: 4, lifeState: 'respawning', nearby: { visibleHostiles: [{ name: 'zombie', distance: 2 }] } }).type, 'none')
  // Ranged mobs count at range; flying mobs cannot be outrun on foot.
  assert.equal(evaluateQuickReflex({ ...base, health: 5, nearby: { visibleHostiles: [{ name: 'skeleton', distance: 10 }] } }).type, 'retreat')
  assert.equal(evaluateQuickReflex({ ...base, health: 5, nearby: { visibleHostiles: [{ name: 'zombie', distance: 10 }] } }).type, 'none')
  assert.equal(evaluateQuickReflex({ ...base, health: 5, nearby: { visibleHostiles: [{ name: 'phantom', distance: 2 }] } }).type, 'none')
})

test('reflex layer prioritizes low air over hunger', () => {
  const state = baseObservation()
  state.inWater = true
  state.air = 2
  state.food = 0
  const decision = evaluateReflex(state)
  assert.equal(decision.type, 'escape_water')
  assert.equal(decision.priority, 100)
})

test('dry player ignores corrupted low-air metadata', () => {
  const state = baseObservation()
  state.inWater = false
  state.air = 0
  state.food = 20
  const decision = evaluateReflex(state)
  assert.equal(decision.type, 'none')
})

test('normal Mineflayer oxygen level does not trigger a drowning reflex', () => {
  const decision = evaluateReflex(baseObservation())
  assert.equal(decision.type, 'none')
})

test('direct lava physics state triggers hazard escape before planner reasoning', () => {
  const state = baseObservation()
  state.inLava = true
  const decision = evaluateReflex(state)
  assert.equal(decision.type, 'escape_hazard')
  assert.equal(decision.priority, 99)
})

test('direct on-fire metadata state triggers hazard escape', () => {
  const state = baseObservation()
  state.onFire = true
  const decision = evaluateReflex(state)
  assert.equal(decision.type, 'escape_hazard')
  assert.equal(decision.priority, 96)
})

test('primed creeper metadata triggers immediate retreat without waiting for low health', () => {
  const state = baseObservation()
  state.health = 20
  state.nearbyEntities.push({
    id: 2,
    name: 'creeper',
    kind: 'mob',
    position: { x: 3, y: 64, z: 0 },
    distance: 3,
    hostile: true,
    visible: true,
    metadata: { swell_dir: 1, is_ignited: true },
    lastSeenAt: Date.now()
  })
  const decision = evaluateReflex(state)
  assert.equal(decision.type, 'retreat')
  assert.equal(decision.priority, 98)
})

test('pathfinder "No path to the goal" maps to PATH_NOT_FOUND and the third identical attempt is blocked', () => {
  const noPath = classifyPathError(new Error('No path to the goal!'))
  assert.equal(noPath?.code, 'PATH_NOT_FOUND')
  assert.equal(noPath?.retryable, true)
  assert.equal(classifyPathError(new Error('Took to long to decide path to goal!'))?.code, 'PATH_TIMEOUT')
  const timeout = new Error('path timed out'); timeout.name = 'PathfinderTimeoutError'
  assert.equal(classifyPathError(timeout)?.code, 'PATH_TIMEOUT')
  assert.equal(classifyPathError(new Error('something else')), undefined)
  assert.equal(classifyPathError('No path to the goal!'), undefined)

  const ledger = new FailureLedger()
  const key = 'movement.goto|{"x":1}|env-A'
  assert.equal(ledger.shouldBlock(key), undefined, 'first attempt runs')
  ledger.remember(key, noPath!)
  assert.equal(ledger.shouldBlock(key), undefined, 'second attempt still runs')
  ledger.remember(key, noPath!)
  assert.equal(ledger.shouldBlock(key)?.lastCode, 'PATH_NOT_FOUND', 'third identical attempt is refused')
  assert.equal(ledger.shouldBlock('movement.goto|{"x":1}|env-B'), undefined, 'a changed environment is not blocked')
  ledger.delete(key)
  assert.equal(ledger.shouldBlock(key), undefined, 'success clears the ledger entry')

  const small = new FailureLedger(2, 2)
  for (const k of ['a', 'b', 'c']) small.remember(k, noPath!)
  assert.equal(small.get('a'), undefined, 'ledger is bounded')
})

test('death or disconnect aborts the whole run_skill call, respawn does not', async () => {
  const lifecycle = new MineflayerBody({ host: '127.0.0.1', username: 'lifecycle-test', auth: 'offline' })
  class SlowBody extends MockBody {
    override async executePrimitive(action: PrimitiveAction): Promise<SkillResult> {
      await new Promise((resolve) => setTimeout(resolve, 30))
      return super.executePrimitive(action)
    }
  }
  const body = new SlowBody()
  const registry = new SkillRegistry()
  registry.register({
    id: 'test.long_chain',
    version: 1,
    category: 'test',
    description: 'ten sequential primitives',
    params: z.object({}),
    execute: async ({ body: scoped }: { body: Body }) => {
      const startedAt = Date.now()
      for (let i = 0; i < 10; i++) {
        const step = await scoped.executePrimitive({ type: 'wait', ms: 1 })
        if (!step.ok) return step
      }
      return { ok: true, code: 'OK', message: 'done', startedAt, endedAt: Date.now(), evidence: {}, retryable: false }
    }
  } as any)
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })

  const controller = new AbortController()
  const off = bindLifecycleAbort(lifecycle, controller)
  ;(lifecycle as any).emitLifecycle('respawn')
  assert.equal(controller.signal.aborted, false, 'respawn must not abort')
  const running = runner.run('test.long_chain', {}, { signal: controller.signal })
  setTimeout(() => (lifecycle as any).emitLifecycle('death'), 75)
  const result = await running
  off()
  assert.equal(result.ok, false)
  assert.equal(result.code, 'ACTION_CANCELLED')
  assert.match(result.message, /MCP_LIFECYCLE_ABORT: death/)
  const executed = body.actions.length
  assert.ok(executed < 10, `skill kept running after death (${executed} primitives)`)
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(body.actions.length, executed, 'no primitive may start after the abort')

  const second = new AbortController()
  const offSecond = bindLifecycleAbort(lifecycle, second)
  ;(lifecycle as any).emitLifecycle('disconnect')
  assert.match(String((second.signal.reason as Error).message), /MCP_LIFECYCLE_ABORT: disconnect/)
  offSecond()
  const third = new AbortController()
  bindLifecycleAbort(lifecycle, third)()
  ;(lifecycle as any).emitLifecycle('death')
  assert.equal(third.signal.aborted, false, 'unsubscribed calls are not aborted')
})

test('reflex supervisor backoff silences a reflex that keeps failing or keeps re-triggering', () => {
  let t = 1_000_000
  let entry = nextReflexBackoff(undefined, false, t)
  assert.deepEqual([entry.streak, entry.until - t], [1, 4_000], 'first failure backs off 4s')
  const gaps: number[] = []
  for (let i = 0; i < 6; i++) {
    t = Math.max(t + 2_000, entry.until)
    entry = nextReflexBackoff(entry, false, t)
    gaps.push(entry.until - t)
  }
  assert.deepEqual(gaps, [8_000, 16_000, 32_000, 60_000, 60_000, 60_000], 'repeated failures grow exponentially and cap at 60s')

  let ok = nextReflexBackoff(undefined, true, 0)
  assert.equal(ok.until, 0, 'a single success does not back off')
  ok = nextReflexBackoff(ok, true, 2_000)
  assert.equal(ok.until, 0)
  ok = nextReflexBackoff(ok, true, 4_000)
  assert.ok(ok.until > 4_000, 'a trigger that persists after three successes is silenced')

  const reset = nextReflexBackoff({ streak: 5, lastAt: 0, until: 60_000 }, true, 85_000)
  assert.deepEqual([reset.streak, reset.until], [1, 0], '20s of quiet after the backoff ended resets the streak')
})

test('respawn threat triggers once per death and keepInventory is detected', async () => {
  const state = {
    health: 20, food: 20, inWater: false, inLava: false, onFire: false, lifeState: 'alive',
    justRespawned: true, deathSequence: 7,
    nearby: { visibleHostiles: [{ name: 'zombie', distance: 9 }, { name: 'bat', distance: 2 }] }
  }
  assert.equal(evaluateRespawnThreat(state)?.name, 'zombie')
  assert.equal(evaluateRespawnThreat(state, 7), undefined, 'already sheltered for this death')
  assert.equal(evaluateRespawnThreat({ ...state, justRespawned: false }), undefined)
  assert.equal(evaluateRespawnThreat({ ...state, lifeState: 'respawning' }), undefined)
  assert.equal(evaluateRespawnThreat({ ...state, nearby: { visibleHostiles: [{ name: 'zombie', distance: 20 }] } }), undefined)
  assert.equal(evaluateRespawnThreat({ ...state, nearby: { visibleHostiles: [{ name: 'phantom', distance: 12 }] } })?.name, 'phantom', 'a roof protects from phantoms')

  const atDeath = [{ name: 'diamond', count: 3 }, { name: 'cobblestone', count: 40 }]
  assert.equal(inventoryKeptAfterDeath(atDeath, [{ name: 'cobblestone', count: 40 }, { name: 'diamond', count: 3 }]), true)
  assert.equal(inventoryKeptAfterDeath(atDeath, []), false)
  assert.equal(inventoryKeptAfterDeath([], []), undefined)

  const registry = new SkillRegistry()
  for (const skill of createAdvancedSkillPack()) registry.register(skill)
  const body = new MockBody()
  body.state.inventory = [{ name: 'diamond', count: 3 }, { name: 'cobblestone', count: 40 }] as any
  const memory = { get: (_ns: string, key: string) => key === 'last_death' ? { position: { x: 500, y: 64, z: 500 }, dimension: 'overworld', payload: { inventory: atDeath } } : undefined } as any
  const runner = new SkillRunner(registry, { body, world: new WorldModel(), memory })
  const result = await runner.run('survival.recover_last_death', {})
  assert.equal(result.ok, true, `${result.code}: ${result.message}`)
  assert.equal(result.code, 'INVENTORY_KEPT')
  assert.equal(body.actions.some((action) => action.type === 'goto'), false, 'must not walk back to the death point')
})
