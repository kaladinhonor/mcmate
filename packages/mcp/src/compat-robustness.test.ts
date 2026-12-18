import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { batchWrapperIds, canonicalizeSkillCall, clampNumericParams } from './skill-compat.js'

test('numeric params are clamped into the schema instead of rejected', () => {
  const schema = z.object({ tolerance: z.number().min(0.5).max(4).default(1.25), timeBudgetMs: z.number().int().min(3000).max(16500).optional(), x: z.number() })
  const params: Record<string, unknown> = { tolerance: 0.1, timeBudgetMs: 25000.4, x: 3.2 }
  const changes: string[] = []
  clampNumericParams(schema, params, changes)
  assert.deepEqual(params, { tolerance: 0.5, timeBudgetMs: 16500, x: 3.2 })
  assert.equal(changes.length, 2)
  assert.equal(schema.safeParse(params).success, true)
})

test('equip destinations and observed wrong skill ids are normalized', () => {
  assert.equal((canonicalizeSkillCall('inventory.equip', { item: 'shield', destination: 'offhand' }).params as any).destination, 'off-hand')
  assert.equal((canonicalizeSkillCall('inventory.equip', { item: 'iron_helmet', destination: 'helmet' }).params as any).destination, 'head')
  for (const id of ['mining.mine_block', 'mining.break_block', 'survival.mine_block']) assert.equal(canonicalizeSkillCall(id, {}).skillId, 'resource.mine_block')
  for (const id of ['world.place_block', 'build.place_block']) assert.equal(canonicalizeSkillCall(id, {}).skillId, 'building.place_block')
  assert.ok(batchWrapperIds.has('core.batch') && batchWrapperIds.has('run_skill'))
})
