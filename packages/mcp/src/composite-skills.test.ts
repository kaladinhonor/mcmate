// Gorev 20 C41: a learned composite skill can carry a measurable success check (inventory gain)
// that is verified in game after its steps, and every run is counted per skill.
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { SkillRegistry, SkillRunner, createCoreSkills } from './skills.js'
import { WorldModel } from './world-model.js'
import { CompositeSkillManager } from './composite-skills.js'
import { MockBody } from './core-fixtures.js'

function setup () {
  const registry = new SkillRegistry()
  for (const skill of createCoreSkills()) registry.register(skill)
  registry.register({
    id: 'test.give_logs', version: 1, category: 'test', description: 'adds logs to the mock inventory',
    params: z.object({ count: z.number().int().default(3) }),
    execute: async (ctx, input) => {
      (ctx.body as MockBody).state.inventory.push({ name: 'oak_log', count: input.count, slot: 9 })
      const at = Date.now()
      return { ok: true, code: 'OK', message: 'given', startedAt: at, endedAt: at, evidence: {}, retryable: false }
    }
  })
  return { registry, manager: new CompositeSkillManager(registry) }
}

test('C41: a promoted composite whose success check is not met in game fails and is counted', async () => {
  const { registry, manager } = setup()
  const c = manager.propose({
    id: 'learned.get_logs', description: 'Get logs.',
    steps: [{ skillId: 'test.give_logs', params: { count: '$input.count' } }],
    successCheck: { inventoryGain: { oak_log: 4 } }
  })
  assert.deepEqual((c.spec as any).successCheck, { inventoryGain: { oak_log: 4 } })
  manager.validateWithFixtures(c.candidateId, [{ count: 2 }])
  manager.promote(c.candidateId)
  const body = new MockBody()
  const runner = new SkillRunner(registry, { body, world: new WorldModel() })
  const failed = await runner.run('learned.get_logs', { count: 2 })
  assert.equal(failed.ok, false)
  assert.equal(failed.code, 'COMPOSITE_SUCCESS_CHECK_FAILED')
  const passed = await runner.run('learned.get_logs', { count: 5 })
  assert.equal(passed.ok, true, passed.message)
  assert.deepEqual(manager.stats('learned.get_logs'), { runs: 2, ok: 1, failed: 1, successCheckFailed: 1, lastCode: 'OK' })
})
