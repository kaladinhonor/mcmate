// Gorev 5 P10: lean tool results. Pure functions; no Minecraft server.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  JOB_STARTED_NOTE, StatusDelta, fullToolOutputEnabled, groupBlocks, inventoryChanges, newEvents, slimActiveAction,
  slimCatalogResult, slimGuidance, slimQueryBlocks, slimRunSkill, slimSkillResult, trimEvidence
} from './tool-output.js'
import { leftoverAction, statusActivity } from './status-server.js'
import { toolOutputSchemas } from './mcp-server.js'

const status = (patch: Record<string, unknown> = {}): Record<string, unknown> => ({
  dim: 'overworld', pos: [10.5, 64, -3.2], hp: 20, food: 18, safeFood: 4, time: 'day 6000 nightIn=300s',
  biome: 'plains', light: 'block 0 sky 15', held: 'stone_pickaxe', slots: '6/36',
  inv: { cobblestone: 20, oak_log: 4, bread: 4 }, tools: ['stone_pickaxe 120/131'], equip: {},
  blocks: 'below=grass_block feet=air head=air up2=air', up: '8 clear', nearby: {},
  events: ['spawn', 'server_login ok'], advice: ['no bed: get wool'],
  ...patch
})

test('MCAI_FULL_TOOL_OUTPUT=1 is the only switch back to the old output', () => {
  assert.equal(fullToolOutputEnabled({}), false)
  assert.equal(fullToolOutputEnabled({ MCAI_FULL_TOOL_OUTPUT: '1' }), true)
  assert.equal(fullToolOutputEnabled({ MCAI_FULL_TOOL_OUTPUT: '0' }), false)
})

test('events: only the part of the sliding window not shown yet; a repeated event still counts', () => {
  assert.deepEqual(newEvents(undefined, ['a', 'b']), ['a', 'b'])
  assert.deepEqual(newEvents(['a', 'b'], ['a', 'b']), [])
  assert.deepEqual(newEvents(['a', 'b', 'c'], ['b', 'c', 'd']), ['d'])
  assert.deepEqual(newEvents(['a', 'hurt'], ['a', 'hurt', 'hurt x2'].slice(1)), ['hurt x2'])
  assert.deepEqual(newEvents(['x', 'y'], ['p', 'q']), ['p', 'q'], 'no overlap: all new')
  assert.deepEqual(newEvents(['a', 'hurt'], ['a', 'hurt x2']), ['a', 'hurt x2'], 'counter grew: the changed tail is shown again')
})

test('inventory changes are old->new, 0 means gone', () => {
  assert.deepEqual(inventoryChanges({ a: 1, b: 2 }, { a: 1, b: 5, c: 3 }), { b: '2->5', c: '0->3' })
  assert.deepEqual(inventoryChanges({ a: 1 }, {}), { a: '1->0' })
})

test('status delta: quick_status is full; run_skill postStatus drops unchanged fields and names them', () => {
  const delta = new StatusDelta()
  const first = delta.full(status(), 1_000)
  assert.deepEqual(first.inv, { cobblestone: 20, oak_log: 4, bread: 4 })
  assert.deepEqual(first.events, ['spawn', 'server_login ok'])

  const post = delta.post(status({ pos: [12, 64, -3], inv: { cobblestone: 23, oak_log: 4, bread: 4 }, tools: ['stone_pickaxe 117/131'] }), 5_000)
  assert.equal(post.inv, undefined)
  assert.deepEqual(post.invChanged, { cobblestone: '20->23' })
  assert.deepEqual(post.tools, ['stone_pickaxe 117/131'], 'changed tool durability is sent')
  assert.deepEqual(post.unchanged, ['equip', 'blocks', 'up', 'light', 'biome', 'dim', 'held', 'slots'])
  // Always kept: position, vitals, time, advice, nearby.
  for (const key of ['pos', 'hp', 'food', 'safeFood', 'time', 'advice', 'nearby']) assert.ok(key in post, key)
  assert.equal(post.events, undefined, 'already shown events are not repeated')

  // The next delta is against what the model saw last (23), not the first full status.
  const second = delta.post(status({ inv: { cobblestone: 25, oak_log: 4, bread: 4 }, tools: ['stone_pickaxe 117/131'], events: ['spawn', 'server_login ok', 'hurt'] }), 9_000)
  assert.deepEqual(second.invChanged, { cobblestone: '23->25' })
  assert.deepEqual(second.events, ['hurt'])
  assert.ok((second.unchanged as string[]).includes('tools'))
})

test('status delta: full again after 60 s, after 4 partial statuses, and on a dimension/life change', () => {
  const delta = new StatusDelta()
  delta.full(status(), 0)
  assert.ok(delta.post(status(), 30_000).unchanged)
  assert.equal(delta.post(status(), 60_000).unchanged, undefined, '60 s since the last full status')
  for (let i = 1; i <= 4; i++) assert.ok(delta.post(status(), 60_000 + i * 1000).unchanged, `partial ${i}`)
  assert.equal(delta.post(status(), 65_000).unchanged, undefined, 'fifth in a row is full')
  assert.ok(delta.post(status(), 66_000).unchanged)
  assert.deepEqual(delta.post(status({ dim: 'the_nether' }), 67_000).inv, { cobblestone: 20, oak_log: 4, bread: 4 })
  assert.equal(delta.post(status({ dim: 'the_nether', lifeState: 'dead' }), 68_000).unchanged, undefined)
  const fresh = new StatusDelta()
  assert.equal(fresh.post(status(), 1).unchanged, undefined, 'no baseline yet: full')
})

test('status delta: inventory as a list of changes only when that is shorter', () => {
  const delta = new StatusDelta()
  delta.full(status({ inv: { a: 1 } }), 0)
  const post = delta.post(status({ inv: { b: 2 } }), 1000)
  assert.deepEqual(post.inv, { b: 2 }, 'whole new inventory is shorter than a change list')
  assert.equal(post.invChanged, undefined)
})

test('activeAction: skill and age instead of id/startedAt', () => {
  assert.equal(slimActiveAction({ id: '1797-abc', skillId: 'mine', startedAt: 10_000 }, 22_400), 'mine 12s')
  assert.equal(slimActiveAction(null, 1), null)
  const delta = new StatusDelta()
  assert.equal(delta.full(status({ activeAction: { id: 'x', skillId: 'goto', startedAt: 0 } }), 3_000).activeAction, 'goto 3s')
})

test('run_skill: stats, skillVersion, hard deadline and timestamps go; code, message, evidence, guidance stay', () => {
  const out = slimRunSkill({
    result: { ok: false, code: 'NO_FURNACE', message: 'No furnace nearby; craft one (8 cobblestone)', retryable: true, startedAt: 1_000, endedAt: 4_250, evidence: { startedAt: 1, furnace: null, failures: [1, 2, 3, 4, 5, 6, 7, 8] } },
    skillVersion: 3, stats: { successRate: 0.5, runs: 40 }, hardDeadlineMs: 25_000,
    postStatus: { hp: 20 },
    guidance: { failureMemory: { count: 2, blocked: false, environmentUnchanged: true, recommendation: 'Do not repeat the same call in the same local environment. Select an alternative skill/route or deliberately change the environment.' } }
  })
  assert.deepEqual(Object.keys(out).sort(), ['guidance', 'postStatus', 'result'])
  const result = out.result as Record<string, unknown>
  assert.equal(result.code, 'NO_FURNACE')
  assert.equal(result.message, 'No furnace nearby; craft one (8 cobblestone)')
  assert.equal(result.retryable, true)
  assert.equal(result.sec, 3.3)
  assert.deepEqual(result.evidence, { furnace: null, failures: [1, 2, 3, 4, 5, 6, '+2 more'] })
  assert.match(String((out.guidance as any).failureMemory), /^2x failed here: do not repeat; pick another skill\/route/)
})

test('run_skill batch: steps keep skill id and slim result; the requested id only when normalized', () => {
  const out = slimRunSkill({
    steps: [
      { requestedSkillId: 'a.b', skillId: 'a.b', skillVersion: 1, result: { ok: true, code: 'OK', message: 'm', startedAt: 0, endedAt: 10 }, stats: {} },
      { requestedSkillId: 'mine_block', skillId: 'resource.mine_block', skillVersion: 2, result: { ok: false, code: 'NO_TOOL', message: 'n', startedAt: 0, endedAt: 2_000 }, stats: {} }
    ],
    completed: 2, requested: 2, ok: false, budgetExhausted: false, remaining: 0, hardDeadlineMs: 25_000, postStatus: {}
  })
  assert.deepEqual(out.steps, [
    { skillId: 'a.b', result: { ok: true, code: 'OK', message: 'm' } },
    { requestedSkillId: 'mine_block', skillId: 'resource.mine_block', result: { ok: false, code: 'NO_TOOL', message: 'n', sec: 2 } }
  ])
  assert.equal(out.ok, false)
  assert.equal('budgetExhausted' in out, false)
  assert.equal('remaining' in out, false)
  assert.equal(slimRunSkill({ budgetExhausted: true, remaining: 2, postStatus: {} }).budgetExhausted, true, 'a cut batch says so')
})

test('evidence trimming: long strings cut, deep values summarized, compatibility as its change list', () => {
  const long = 'x'.repeat(400)
  const out = trimEvidence({ note: long, a: { b: { c: { d: { e: 'y'.repeat(300) } } } }, compatibility: { requestedSkillId: 'q', changes: ['capped timeBudgetMs 30000 -> 23800 (hard deadline)'] } }) as any
  assert.equal(out.note.length, 301)
  assert.equal(typeof out.a.b.c.d, 'string')
  assert.ok(out.a.b.c.d.length <= 161)
  assert.deepEqual(out.compatibility, ['capped timeBudgetMs 30000 -> 23800 (hard deadline)'])
  assert.deepEqual(slimSkillResult({ ok: true, code: 'OK', message: '', evidence: { startedAt: 5 } }), { ok: true, code: 'OK', message: '' }, 'empty evidence dropped')
})

test('guidance: upwardRecovery (next step) is kept as is', () => {
  const upward = { reason: 'r', recommendedSkills: ['navigation.escape_to_surface'] }
  assert.deepEqual((slimGuidance({ upwardRecovery: upward }) as any).upwardRecovery, upward)
  assert.match(String((slimGuidance({ failureMemory: { count: 1, blocked: false } }) as any).failureMemory), /retry only if transient/)
  assert.match(String((slimGuidance({ failureMemory: { count: 3, blocked: true } }) as any).failureMemory), /repeat blocked/)
})

test('catalog_search: description and parameters stay, schema boilerplate and version/category go', () => {
  const out = slimCatalogResult({
    domain: 'skills', id: 'resource.hunt_food', version: 3, category: 'resource', description: 'Hunt passive animals for food.',
    paramsSchema: { $schema: 'http://json-schema.org/draft-07/schema#', type: 'object', additionalProperties: false, required: ['radius'], properties: { radius: { type: 'number', default: 24, minimum: 4 }, opts: { type: 'object', additionalProperties: false, properties: { x: { type: 'string' } } } } }
  }) as any
  assert.deepEqual(out, {
    id: 'resource.hunt_food', description: 'Hunt passive animals for food.',
    paramsSchema: { required: ['radius'], properties: { radius: { type: 'number', default: 24, minimum: 4 }, opts: { type: 'object', properties: { x: { type: 'string' } } } } }
  })
  assert.equal((slimCatalogResult({ domain: 'registry', id: 'oak_log' }) as any).domain, 'registry')
})

test('query_blocks: grouped by name, every position kept in order, kind facts once', () => {
  const block = (x: number, name = 'iron_ore', extra: Record<string, unknown> = {}) => ({
    name, position: { x, y: 12, z: -4 }, distance: x + 0.04, harvestTools: ['stone_pickaxe', 'iron_pickaxe'], hardness: 3,
    exposedFaces: ['up'], reachable: true, visible: true, lastSeenAt: 123, discovered: 1, collision: true, stateId: 99, properties: {}, ...extra
  })
  const grouped = groupBlocks([block(1), block(2, 'coal_ore', { reachable: false }), block(3, 'iron_ore', { exposedFaces: [], visible: false, properties: { age: 7 } })]) as any[]
  assert.deepEqual(grouped, [
    { name: 'iron_ore', hardness: 3, tool: 'stone_pickaxe+', at: ['1,12,-4 d1 up', '3,12,-4 d3 hidden age=7'], count: 2 },
    { name: 'coal_ore', hardness: 3, tool: 'stone_pickaxe+', at: ['2,12,-4 d2 up far'], count: 1 }
  ])
  const env = slimQueryBlocks({ sampledAt: 1, origin: { x: 0, y: 0, z: 0 }, sessionInstanceId: 's', stateRevision: 3, stateChangedDuringQuery: false, blocks: [] })
  assert.deepEqual(env, { origin: { x: 0, y: 0, z: 0 }, blocks: [] })
  assert.equal(slimQueryBlocks({ stateChangedDuringQuery: true, blocks: [] }).stateChangedDuringQuery, true)
})

test('slim results pass the MCP output schemas (the SDK validates structuredContent)', () => {
  const delta = new StatusDelta()
  delta.full(status(), 0)
  const runSkill = slimRunSkill({ result: { ok: true, code: 'OK', message: 'ok', startedAt: 0, endedAt: 1 }, skillVersion: 1, stats: {}, hardDeadlineMs: 25_000, postStatus: delta.post(status(), 1) })
  assert.equal(toolOutputSchemas.run_skill!.safeParse(runSkill).success, true)
  assert.equal(toolOutputSchemas.run_skill!.safeParse({ job: { id: 'j' }, note: JOB_STARTED_NOTE, postStatus: delta.post(status(), 2) }).success, true)
  assert.equal(toolOutputSchemas.query_blocks!.safeParse(slimQueryBlocks({ sampledAt: 1, origin: { x: 0, y: 0, z: 0 }, sessionInstanceId: 's', stateRevision: 1, stateChangedDuringQuery: false, blocks: [] })).success, true)
  assert.equal(toolOutputSchemas.catalog_search!.safeParse({ query: 'q', results: [slimCatalogResult({ id: 'a', domain: 'skills', version: 1 })] }).success, true)
  assert.equal(toolOutputSchemas.quick_status!.safeParse({ status: delta.full(status(), 3), reflex: { type: 'none' }, reflexSupervisor: { active: false } }).success, true)
})

test('/status: the ended job leftover primitive is not shown as work (loop 1: 16 s "running" after job_failed)', () => {
  const endedAt = 1_000_000
  // job-mxoaqw69: job_failed pushed, a dig of an aborted leg (started earlier) still active.
  const settling = leftoverAction({ jobRunning: false, lastJobEndedAt: endedAt, activeAction: { skillId: 'mine', startedAt: endedAt - 5_000 } })
  assert.equal(settling, 'mine')
  assert.equal(statusActivity({ jobRunning: false, activeSkillId: settling ? undefined : 'mine', reflex: false, loginQuiet: false }), 'idle')
  // A primitive started after the job ended (new foreground skill) is real work.
  assert.equal(leftoverAction({ jobRunning: false, lastJobEndedAt: endedAt, activeAction: { skillId: 'goto', startedAt: endedAt + 10 } }), undefined)
  // While a job runs, the job label wins anyway.
  assert.equal(leftoverAction({ jobRunning: true, lastJobEndedAt: endedAt, activeAction: { skillId: 'mine', startedAt: 0 } }), undefined)
  assert.equal(leftoverAction({ jobRunning: false, lastJobEndedAt: undefined, activeAction: { skillId: 'mine', startedAt: 0 } }), undefined)
  assert.equal(leftoverAction({ jobRunning: false, lastJobEndedAt: endedAt, activeAction: null }), undefined)
})
