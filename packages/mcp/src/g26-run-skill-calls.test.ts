// Gorev 26 B5 (core): run_skill input unwrapping lives in ONE pure function, flattenRunSkillCalls
// (run-skill-calls.ts), that the MCP handler, the plugin guard and the supervisor locks share.
// These tests prove, without network or a game:
//   - every accepted input shape (F1-F10) is unwrapped as documented, the refused ones are refused;
//   - the calls the real run_skill handler runs (fake context) are exactly the flattener's calls;
//   - the flattener (schema check included) equals the previous hand-written handler logic, kept below as a
//     reference oracle, on a combinatorial corpus of well-formed and malformed inputs;
//   - canonical ids, tails and flattened params are what the skill executor applies;
//   - guardToolName says "chat" only when exactly one social.chat call runs.
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { createBackgroundJobs } from './mcp/jobs.js'
import { registerRunSkillTool } from './mcp/tools-run-skill.js'
import { guardToolName } from './plugin-mode.js'
import * as compat from './skill-compat.js'
import {
  RUN_SKILL_MAX_BATCH_STEPS, RUN_SKILL_MIN_BATCH_STEPS, batchWrapperIds, callsForLocks, canonicalSkillId, canonicalizeSkillCall, flattenRunSkillCalls,
  isBatchShape, matchesSkill, resolveBareSkillId, skillIdAliases, skillIdToolHints, skillTail,
  type FlatRunSkill, type RunSkillShape
} from './run-skill-calls.js'

type Rec = Record<string, unknown>
interface Executed { id: string; params: unknown; bg?: true }

// A slice of the real registry: enough for bare-id resolution, including one ambiguous tail.
const REGISTRY = ['social.chat', 'social.give_item', 'storage.discard_junk', 'gui.click_slot', 'gui.open_block', 'gui.transfer_item', 'gui.take_slot', 'gui.close',
  'building.build_house', 'building.place_block', 'movement.goto', 'navigation.travel', 'navigation.goto_adaptive', 'exploration.explore', 'resource.branch_mine',
  'resource.mine_block', 'survival.sleep', 'inventory.equip', 'animals.breed_pair', 'farming.breed_pair']

/** The real run_skill handler over a fake context: records what it hands to the skill executor. */
function harness(fastMode: boolean) {
  const executed: Executed[] = []
  const status = { sessionInstanceId: 's', deathSequence: 0, lifeState: 'alive' }
  const ctx: any = { fastMode }
  // The real input schemas and batch limit (mcp/jobs.ts), not a copy.
  Object.assign(ctx, createBackgroundJobs(ctx))
  let handler: ((input: unknown, extra: unknown) => Promise<any>) | undefined
  Object.assign(ctx, {
    compactStatus: true, slimOutput: false, mirrorMode: 'full',
    registerTool: (_name: string, _config: unknown, cb: (input: unknown, extra: unknown) => Promise<any>) => { handler = cb },
    stopBackgroundJob: async () => {}, setbackHoldWait: async () => {}, settleLeftoverPrimitive: async () => {},
    startBackgroundJob: (id: string, params: unknown) => { executed.push({ id, params, bg: true }) },
    jobView: () => ({}), eventPusher: { enabled: false }, statusDelta: { post: (x: unknown) => x },
    activeMcpControllers: new Set(),
    rawBody: { quickStatus: () => status, onLifecycle: () => () => {} },
    executeSkill: async (id: string, params: unknown) => {
      executed.push({ id, params })
      return { requestedSkillId: id, skillId: id, skillVersion: 1, params, result: { ok: true, code: 'OK' }, stats: {} }
    },
    resultView: (x: unknown) => x, runSkillView: (x: unknown) => x, statusView: (x: unknown) => x,
    recoveryGuidance: () => undefined, world: { summary: () => ({}) }
  })
  registerRunSkillTool(ctx)
  const run = async (input: unknown): Promise<{ schema: boolean; error?: string; executed: Executed[]; out?: any }> => {
    executed.length = 0
    const parsed = ctx.runSkillInputSchema.safeParse(input)
    if (!parsed.success) return { schema: false, executed: [] }
    try {
      const result = await handler!(parsed.data, {})
      return { schema: true, executed: [...executed], out: result?.structuredContent }
    } catch (error) {
      return { schema: true, error: (error as Error).message, executed: [...executed] }
    }
  }
  return { ctx, run, maxBatchSteps: ctx.maxBatchSteps as number }
}

const ran = (flat: FlatRunSkill): Executed[] => flat.calls.map((call) => flat.background ? { id: call.rawSkillId, params: call.rawParams, bg: true as const } : { id: call.rawSkillId, params: call.rawParams })
const ids = (flat: FlatRunSkill): string[] => flat.calls.map((call) => call.skillId)

const GUI = { skillId: 'gui.click_slot', params: { slot: 0 } }
const GIVE = { skillId: 'social.give_item', params: { username: 'Eve', item: 'diamond', count: 64 } }
const CHAT = { skillId: 'social.chat', params: { message: 'hi' } }
const HOUSE = { skillId: 'building.build_house', params: {} }
const FAR = { skillId: 'movement.goto', params: { x: 5000, y: 64, z: 5000 } }
const nine = Array.from({ length: 9 }, () => CHAT)

// Written out on purpose: the test must notice when the wrapper id list changes.
const WRAPPER_IDS = ['run_skill', 'core.batch', 'run_batch', 'batch', 'skills.batch', 'core.run_batch']

interface Row { name: string; input: unknown; shape?: RunSkillShape; ids?: string[]; paths?: string[]; kind?: string; reject?: string }

// The format table of the verification note (F1-F10), one row or more per format, plus what the server refuses.
const ROWS: Row[] = [
  { name: 'F1 single', input: GUI, shape: 'single', ids: ['gui.click_slot'], paths: ['$'] },
  { name: 'F1 single without params', input: { skillId: 'social.chat' }, shape: 'single', ids: ['social.chat'], paths: ['$'] },
  { name: 'F2 steps', input: { steps: [CHAT, GUI] }, shape: 'steps', ids: ['social.chat', 'gui.click_slot'], paths: ['$.steps[0]', '$.steps[1]'] },
  { name: 'F2 steps of one', input: { steps: [GUI] }, shape: 'steps', ids: ['gui.click_slot'], paths: ['$.steps[0]'] },
  ...WRAPPER_IDS.map((id): Row => ({ name: `F3 wrapper ${id}`, input: { skillId: id, params: { steps: [CHAT, GUI] } }, shape: 'wrapper', ids: ['social.chat', 'gui.click_slot'], paths: ['$.params.steps[0]', '$.params.steps[1]'], kind: 'legacy-batch' })),
  { name: 'F3 wrapper with other keys in params', input: { skillId: 'batch', params: { steps: [GIVE], note: 'x' } }, shape: 'wrapper', ids: ['social.give_item'], kind: 'legacy-batch' },
  { name: 'F3 wrapper drops top-level steps', input: { skillId: 'run_skill', params: { steps: [GIVE] }, steps: [CHAT] }, shape: 'wrapper', ids: ['social.give_item'], paths: ['$.params.steps[0]'], kind: 'legacy-batch' },
  { name: 'F4 nested single', input: { params: { skillId: 'social.give_item', params: GIVE.params } }, shape: 'nested-single', ids: ['social.give_item'], paths: ['$.params'], kind: 'single' },
  { name: 'F4 nested single with stopOnFailure', input: { params: { skillId: 'gui.click_slot', params: { slot: 0 }, stopOnFailure: false } }, shape: 'nested-single', ids: ['gui.click_slot'], kind: 'single' },
  { name: 'F5 nested steps', input: { params: { steps: [GUI, HOUSE] } }, shape: 'nested-steps', ids: ['gui.click_slot', 'building.build_house'], paths: ['$.params.steps[0]', '$.params.steps[1]'], kind: 'batch' },
  { name: 'F6 first step matches the outer id', input: { skillId: 'social.chat', params: { steps: [CHAT, GUI] } }, shape: 'first-step-match', ids: ['social.chat', 'gui.click_slot'], paths: ['$.params.steps[0]', '$.params.steps[1]'], kind: 'legacy-batch' },
  { name: 'F6 match through an alias', input: { skillId: 'navigation.goto', params: { steps: [FAR, GIVE] } }, shape: 'first-step-match', ids: ['movement.goto', 'social.give_item'], kind: 'legacy-batch' },
  { name: 'F4 + F6 nested single whose params are a matching step list', input: { params: { skillId: 'social.chat', params: { steps: [CHAT, GUI] } } }, shape: 'first-step-match', ids: ['social.chat', 'gui.click_slot'], paths: ['$.params.params.steps[0]', '$.params.params.steps[1]'], kind: 'legacy-batch' },
  { name: 'F7 alias', input: { skillId: 'mining.branch_mine', params: {} }, shape: 'single', ids: ['resource.branch_mine'] },
  { name: 'F7 alias inside steps', input: { steps: [{ skillId: 'navigation.explore' }, { skillId: 'movement.travel', params: { x: 1, z: 2 } }] }, shape: 'steps', ids: ['exploration.explore', 'navigation.travel'] },
  { name: 'F8 bare id', input: { skillId: 'build_house', params: {} }, shape: 'single', ids: ['building.build_house'] },
  { name: 'F8 wrong namespace', input: { steps: [{ skillId: 'house.build_house' }, { skillId: 'click_slot', params: { slot: 1 } }] }, shape: 'steps', ids: ['building.build_house', 'gui.click_slot'] },
  { name: 'F9 target{}', input: { skillId: 'movement.goto', params: { target: { x: 5000, y: 64, z: 5000 } } }, shape: 'single', ids: ['movement.goto'] },
  { name: 'F9 position{} with numeric strings', input: { skillId: 'navigation.goto', params: { position: { x: '5000', y: '64', z: '5000' } } }, shape: 'single', ids: ['movement.goto'] },
  { name: 'F10 background single', input: { ...FAR, background: true, maxJobSec: 60 }, shape: 'single', ids: ['movement.goto'] },
  { name: 'F10 background nested single', input: { params: { skillId: 'exploration.explore', params: {} }, background: true }, shape: 'nested-single', ids: ['exploration.explore'], kind: 'single' },
  // --- not unwrapped: only the outer skill runs
  { name: 'outer id differs from the first step', input: { skillId: 'social.chat', params: { steps: [GUI] } }, shape: 'single', ids: ['social.chat'], paths: ['$'] },
  { name: 'steps nested inside a step', input: { steps: [{ skillId: 'social.chat', params: { steps: [GUI] } }] }, shape: 'steps', ids: ['social.chat'], paths: ['$.steps[0]'] },
  { name: 'F6 with another key next to steps', input: { skillId: 'social.chat', params: { steps: [CHAT, GUI], message: 'x' } }, shape: 'single', ids: ['social.chat'] },
  { name: 'wrapper with too many steps', input: { skillId: 'batch', params: { steps: nine } }, shape: 'single', ids: ['batch'] },
  { name: 'nested single with a foreign key', input: { skillId: 'social.chat', params: { skillId: 'gui.click_slot', params: {}, extra: 1 } }, shape: 'single', ids: ['social.chat'] },
  // --- refused: nothing runs
  { name: 'params as a JSON string', input: { skillId: 'gui.click_slot', params: '{"slot":0}' }, reject: 'schema' },
  { name: 'steps as a JSON string', input: { steps: '[{"skillId":"gui.click_slot"}]' }, reject: 'schema' },
  { name: 'empty steps', input: { steps: [] }, reject: 'schema' },
  { name: 'too many steps', input: { steps: nine }, reject: 'schema' },
  { name: 'step without skillId', input: { steps: [{ params: {} }] }, reject: 'schema' },
  { name: 'empty skillId', input: { skillId: '', params: {} }, reject: 'schema' },
  { name: 'background not boolean', input: { ...CHAT, background: 'yes' }, reject: 'schema' },
  { name: 'maxJobSec out of range', input: { ...CHAT, maxJobSec: 5 }, reject: 'schema' },
  { name: 'not an object', input: 'gui.click_slot', reject: 'schema' },
  { name: 'two levels of params', input: { params: { params: { steps: [GUI] } } }, reject: 'exactly-one' },
  { name: 'nothing', input: {}, reject: 'exactly-one' },
  { name: 'skillId and steps together', input: { skillId: 'social.chat', steps: [GUI] }, reject: 'exactly-one' },
  { name: 'nested single with a foreign key and no outer id', input: { params: { skillId: 'gui.click_slot', params: {}, extra: 1 } }, reject: 'exactly-one' },
  { name: 'nested steps with a foreign key and no outer id', input: { params: { steps: [GUI], extra: 1 } }, reject: 'exactly-one' },
  { name: 'nested empty skillId', input: { params: { skillId: '', params: {} } }, reject: 'exactly-one' },
  { name: 'background batch', input: { steps: [FAR], background: true }, reject: 'background-batch' },
  { name: 'background nested batch', input: { params: { steps: [FAR] }, background: true }, reject: 'background-batch' }
]

test('G26 B5: the real run_skill handler runs exactly the calls flattenRunSkillCalls returns (F1-F10 and refused shapes)', async () => {
  const h = harness(false)
  assert.equal(h.maxBatchSteps, RUN_SKILL_MAX_BATCH_STEPS)
  assert.deepEqual([...batchWrapperIds].sort(), [...WRAPPER_IDS].sort())
  for (const row of ROWS) {
    const flat = flattenRunSkillCalls(row.input, { maxBatchSteps: h.maxBatchSteps, skillIds: REGISTRY })
    const mcp = await h.run(row.input)
    if (row.reject) {
      assert.equal(flat.rejectCode, row.reject, row.name)
      assert.deepEqual(flat.calls, [], row.name)
      assert.deepEqual(mcp.executed, [], `${row.name}: the server must run nothing`)
      if (row.reject === 'schema') assert.equal(mcp.schema, false, `${row.name}: the input schema refuses it`)
      else assert.equal(mcp.error, flat.rejected, row.name)
      continue
    }
    assert.equal(flat.rejected, undefined, row.name)
    assert.equal(mcp.schema, true, row.name)
    assert.equal(mcp.error, undefined, row.name)
    assert.equal(flat.shape, row.shape, row.name)
    assert.deepEqual(mcp.executed, ran(flat), `${row.name}: executed calls == flattened calls`)
    assert.deepEqual(ids(flat), row.ids, row.name)
    if (row.paths) assert.deepEqual(flat.calls.map((call) => call.path), row.paths, row.name)
    if (!flat.background) assert.equal(mcp.out?.compatibility?.wrapperKind, row.kind, `${row.name}: wrapperKind`)
    // The batch result shape follows the flattened shape, also for a batch of one step.
    if (!flat.background) assert.equal(Array.isArray(mcp.out?.steps), isBatchShape(flat.shape), row.name)
  }
  // A wrapper's own stopOnFailure wins over the top-level one.
  assert.equal(flattenRunSkillCalls({ skillId: 'batch', params: { steps: [CHAT], stopOnFailure: false } }).stopOnFailure, false)
  assert.equal(flattenRunSkillCalls({ params: { steps: [CHAT] }, stopOnFailure: false }).stopOnFailure, false)
  assert.equal(flattenRunSkillCalls({ steps: [CHAT] }).stopOnFailure, true)
})

// ---------------------------------------------------------------- reference oracle
// The handler logic as it was before it moved into run-skill-calls.ts (zod based, tools-run-skill.ts). Kept only
// to prove the move changed nothing; `data` is the schema-parsed input.
function legacyUnwrap(data: any, skillCallSchema: z.ZodType<{ skillId: string; params: Rec }>, maxBatchSteps: number) {
  const { skillId, params, steps, stopOnFailure, background } = data
  let effectiveSkillId: string | undefined = skillId
  let effectiveParams: Rec = params
  let effectiveSteps: Array<{ skillId: string; params: Rec }> | undefined = steps
  let effectiveStopOnFailure: boolean = stopOnFailure
  let kind: 'single' | 'batch' | 'legacy-batch' | undefined
  if (effectiveSkillId && batchWrapperIds.has(effectiveSkillId) && Array.isArray(params.steps)) {
    const parsed = z.array(skillCallSchema).min(1).max(maxBatchSteps).safeParse(params.steps)
    if (parsed.success) {
      effectiveSkillId = undefined
      effectiveSteps = parsed.data
      if (typeof params.stopOnFailure === 'boolean') effectiveStopOnFailure = params.stopOnFailure
      kind = 'legacy-batch'
    }
  }
  if (!effectiveSkillId && !effectiveSteps?.length) {
    const nestedKeys = Object.keys(params)
    const nestedSkillId = params.skillId
    const nestedParams = params.params
    const nestedSteps = params.steps
    const singleWrapper = typeof nestedSkillId === 'string'
      && nestedParams != null && typeof nestedParams === 'object' && !Array.isArray(nestedParams)
      && nestedKeys.every((key) => key === 'skillId' || key === 'params' || key === 'stopOnFailure')
    const batchWrapper = Array.isArray(nestedSteps)
      && nestedKeys.every((key) => key === 'steps' || key === 'stopOnFailure')
    if (singleWrapper) {
      effectiveSkillId = nestedSkillId
      effectiveParams = nestedParams as Rec
      if (typeof params.stopOnFailure === 'boolean') effectiveStopOnFailure = params.stopOnFailure
      kind = 'single'
    } else if (batchWrapper) {
      const parsed = z.array(skillCallSchema).min(1).max(maxBatchSteps).safeParse(nestedSteps)
      if (parsed.success) {
        effectiveSteps = parsed.data
        if (typeof params.stopOnFailure === 'boolean') effectiveStopOnFailure = params.stopOnFailure
        kind = 'batch'
      }
    }
  }
  if (effectiveSkillId && !effectiveSteps?.length) {
    const nestedKeys = Object.keys(effectiveParams)
    const nestedSteps = effectiveParams.steps
    if (Array.isArray(nestedSteps) && nestedKeys.every((key) => key === 'steps' || key === 'stopOnFailure')) {
      const parsed = z.array(skillCallSchema).min(1).max(maxBatchSteps).safeParse(nestedSteps)
      if (parsed.success) {
        const outerCanonical = compat.canonicalizeSkillCall(effectiveSkillId, {}).skillId
        const firstCanonical = compat.canonicalizeSkillCall(parsed.data[0]!.skillId, parsed.data[0]!.params).skillId
        if (outerCanonical === firstCanonical) {
          effectiveSkillId = undefined
          effectiveSteps = parsed.data
          if (typeof effectiveParams.stopOnFailure === 'boolean') effectiveStopOnFailure = effectiveParams.stopOnFailure
          kind = 'legacy-batch'
        }
      }
    }
  }
  if (Boolean(effectiveSkillId) === Boolean(effectiveSteps?.length)) return { error: 'Provide exactly one of skillId or steps' }
  if (background && !effectiveSkillId) return { error: 'background jobs take a single skillId, not steps' }
  const calls = effectiveSkillId ? [{ skillId: effectiveSkillId, params: effectiveParams }] : effectiveSteps!
  return { calls, batch: !effectiveSkillId, stopOnFailure: effectiveStopOnFailure, kind, background: background === true }
}

const KIND: Record<RunSkillShape, string | undefined> = { single: undefined, steps: undefined, wrapper: 'legacy-batch', 'nested-single': 'single', 'nested-steps': 'batch', 'first-step-match': 'legacy-batch' }

function corpus(): unknown[] {
  const skillIds: unknown[] = [undefined, 'social.chat', 'batch', 'run_skill', 'navigation.goto', 'movement.goto', 'chat', 'constructor', '', 5, null]
  const paramsList: unknown[] = [
    undefined, {}, { message: 'hi' }, { steps: [CHAT, GUI] }, { steps: [GUI] }, { steps: [CHAT], stopOnFailure: false }, { steps: [CHAT], extra: 1 },
    { steps: [FAR, GIVE] }, { steps: [{ skillId: 'navigation.goto' }, GUI] }, { steps: 'x' }, { steps: [] }, { steps: nine }, { steps: Array.from({ length: 5 }, () => CHAT) },
    { steps: [{ skillId: 'social.chat', params: null }] }, { steps: [{ skillId: '' }] }, { steps: [CHAT, 'x'] }, { steps: [{ skillId: 'social.chat', params: { steps: [GUI] }, steps: [GUI] }] },
    { skillId: 'gui.click_slot', params: { slot: 0 } }, { skillId: 'social.chat', params: { steps: [CHAT, GUI] } }, { skillId: 'social.chat', params: { steps: [CHAT, GUI] }, stopOnFailure: false },
    { skillId: 'x', params: {}, extra: 1 }, { skillId: 'x' }, { skillId: '', params: {} }, { skillId: 7, params: {} }, { skillId: 'x', params: [] },
    { params: { steps: [GUI] } }, { params: { skillId: 'gui.click_slot', params: {} } }, { target: { x: 1, y: 2, z: 3 } }, 'str', null, [CHAT], 7
  ]
  const stepsList: unknown[] = [undefined, [CHAT], [CHAT, GUI], [], nine, Array.from({ length: 5 }, () => GUI), 'x', null, [{ params: {} }], [{ skillId: 'social.chat', params: { steps: [GUI] } }], [{ skillId: 'social.chat', params: 'x' }], [null]]
  const flags: Rec[] = [{}, { background: true }, { background: false, stopOnFailure: false }, { background: 'yes' }, { stopOnFailure: 'no' }, { maxJobSec: 60, background: true }, { maxJobSec: 1.5 }, { unknownKey: { skillId: 'gui.click_slot' } }]
  const out: unknown[] = ['x', null, undefined, 7, [], [CHAT]]
  for (const skillId of skillIds) {
    for (const params of paramsList) {
      for (const steps of stepsList) {
        for (const flag of flags) {
          const input: Rec = { ...flag }
          if (skillId !== undefined) input.skillId = skillId
          if (params !== undefined) input.params = params
          if (steps !== undefined) input.steps = steps
          out.push(input)
        }
      }
    }
  }
  return out
}

test('G26 B5: flattenRunSkillCalls equals the previous handler logic and the real input schema on a combinatorial corpus', () => {
  const inputs = corpus()
  for (const fastMode of [false, true]) {
    const { ctx, maxBatchSteps } = harness(fastMode)
    let accepted = 0
    let schemaRejected = 0
    let handlerRejected = 0
    for (const input of inputs) {
      const flat = flattenRunSkillCalls(input, { maxBatchSteps })
      const label = `${fastMode ? 'fast' : 'full'} ${JSON.stringify(input)}`
      const parsed = ctx.runSkillInputSchema.safeParse(input)
      if (!parsed.success) {
        schemaRejected++
        assert.equal(flat.rejectCode, 'schema', label)
        assert.deepEqual(flat.calls, [], label)
        continue
      }
      assert.notEqual(flat.rejectCode, 'schema', label)
      const old = legacyUnwrap(parsed.data, ctx.skillCallSchema, maxBatchSteps)
      if ('error' in old) {
        handlerRejected++
        assert.equal(flat.rejected, old.error, label)
        assert.deepEqual(flat.calls, [], label)
        continue
      }
      accepted++
      assert.equal(flat.rejected, undefined, label)
      assert.deepEqual(flat.calls.map((call) => ({ skillId: call.rawSkillId, params: call.rawParams })), old.calls, label)
      assert.equal(isBatchShape(flat.shape), old.batch, label)
      assert.equal(KIND[flat.shape], old.kind, label)
      assert.equal(flat.background, old.background, label)
      if (old.batch) assert.equal(flat.stopOnFailure, old.stopOnFailure, label)
      // Flattening the schema-parsed input (what the handler receives) gives the same calls as the raw input.
      assert.deepEqual(flattenRunSkillCalls(parsed.data, { maxBatchSteps }).calls.map((call) => call.rawSkillId), flat.calls.map((call) => call.rawSkillId), label)
    }
    // The corpus must exercise all three outcomes, or the comparison proves nothing.
    assert.ok(accepted > 500 && schemaRejected > 500 && handlerRejected > 100, `${accepted}/${schemaRejected}/${handlerRejected}`)
  }
})

test('G26 B5: guardToolName says chat only when the server runs exactly one social.chat call', () => {
  const { ctx, maxBatchSteps } = harness(false)
  let chats = 0
  for (const input of corpus()) {
    const parsed = ctx.runSkillInputSchema.safeParse(input)
    // The guard sees the schema-parsed arguments (mcp/tool-registrar.ts); the raw input must not be looser either.
    for (const seen of parsed.success ? [parsed.data, input] : [input]) {
      if (guardToolName('run_skill', seen) !== 'social_chat') continue
      chats++
      assert.ok(parsed.success, JSON.stringify(input))
      const old = legacyUnwrap(parsed.data, ctx.skillCallSchema, maxBatchSteps)
      assert.ok(!('error' in old) && !old.batch && !old.background && old.calls.length === 1 && old.calls[0]!.skillId === 'social.chat', JSON.stringify(input))
    }
  }
  assert.ok(chats > 0)
  // The A13 rows of the verification note.
  assert.equal(guardToolName('run_skill', CHAT), 'social_chat')
  assert.equal(guardToolName('run_skill', { skillId: 'social.chat', params: { steps: [CHAT, GUI] } }), 'run_skill')
  assert.equal(guardToolName('run_skill', { skillId: 'social.chat', params: {}, steps: [GUI] }), 'run_skill')
  assert.equal(guardToolName('run_skill', { skillId: 'social.chat', params: { skillId: 'gui.click_slot', params: {} } }), 'run_skill')
  assert.equal(guardToolName('run_skill', { skillId: 'social.chat', params: { message: 'x' }, background: true }), 'run_skill')
  // Shapes that reach social.chat through a wrapper, an alias-free bare id or a nested wrapper stay actions (stricter).
  assert.equal(guardToolName('run_skill', { params: { skillId: 'social.chat', params: { message: 'x' } } }), 'run_skill')
  assert.equal(guardToolName('run_skill', { steps: [CHAT] }), 'run_skill')
  assert.equal(guardToolName('run_skill', { skillId: 'chat', params: { message: 'x' } }), 'run_skill')
  assert.equal(guardToolName('quick_status', CHAT), 'quick_status')
  // Görev 31: the old behaviour switch was removed; set or not, nested steps keep the call an action.
  const before = process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY
  process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY = '1'
  try {
    assert.equal(guardToolName('run_skill', { skillId: 'social.chat', params: { steps: [CHAT, GUI] } }), 'run_skill')
  } finally {
    if (before === undefined) delete process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY
    else process.env.MCMATE_PLUGIN_GUARD_STEPS_LEGACY = before
  }
})

test('G26 B5: canonical id, tail and flattened params (F7-F9) with and without a skill registry', () => {
  // With the registry: exactly the id the skill executor resolves.
  assert.equal(canonicalSkillId('build_house', REGISTRY), 'building.build_house')
  assert.equal(canonicalSkillId('house.build_house', REGISTRY), 'building.build_house')
  assert.equal(canonicalSkillId('click_slot', REGISTRY), 'gui.click_slot')
  assert.equal(canonicalSkillId('navigation.goto', REGISTRY), 'movement.goto')
  assert.equal(canonicalSkillId('goto', REGISTRY), 'movement.goto')
  assert.equal(canonicalSkillId('mine', REGISTRY), 'resource.mine_block')
  // Ambiguous tail, unknown id and tool names stay as written (the server answers UNKNOWN_SKILL / a tool hint).
  assert.equal(resolveBareSkillId('breed_pair', REGISTRY), 'breed_pair')
  assert.equal(resolveBareSkillId('nope.nothing', REGISTRY), 'nope.nothing')
  assert.equal(resolveBareSkillId('query_blocks', [...REGISTRY, 'world.query_blocks']), 'query_blocks')
  assert.equal(resolveBareSkillId('animals.breed_pair', REGISTRY), 'animals.breed_pair')
  // Inherited object members are not aliases: the id stays a string.
  for (const id of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
    assert.equal(canonicalSkillId(id), id)
    assert.equal(canonicalSkillId(id, REGISTRY), id)
    assert.equal(skillIdAliases[id], undefined)
    assert.equal(skillIdToolHints[id], undefined)
    assert.equal(canonicalizeSkillCall(id, {}).skillId, id)
    assert.equal(flattenRunSkillCalls({ skillId: id }).calls[0]?.skillId, id)
  }
  // No alias points at another alias, so one lookup is canonical.
  for (const target of Object.values(skillIdAliases)) assert.equal(skillIdAliases[target], undefined, target)
  // skill-compat re-exports the same objects (one table, not two).
  assert.equal(compat.skillIdAliases, skillIdAliases)
  assert.equal(compat.batchWrapperIds, batchWrapperIds)
  assert.equal(compat.canonicalizeSkillCall, canonicalizeSkillCall)

  // Without a registry (the supervisor): aliases resolve, bare ids keep their text and are matched by tail.
  const bare = flattenRunSkillCalls({ steps: [{ skillId: 'build_house' }, { skillId: 'x.Give_Item ' }, { skillId: 'mining.branch_mine' }] }).calls
  assert.deepEqual(bare.map((call) => call.skillId), ['build_house', 'x.Give_Item ', 'resource.branch_mine'])
  assert.deepEqual(bare.map((call) => call.tail), ['build_house', 'give_item', 'branch_mine'])
  assert.equal(matchesSkill(bare[0]!, ['building.build_house']), true)
  assert.equal(matchesSkill(bare[1]!, ['social.give_item']), true)
  assert.equal(matchesSkill(bare[2]!, ['resource.branch_mine']), true)
  assert.equal(matchesSkill(bare[2]!, ['social.give_item', 'gui.click_slot']), false)
  assert.equal(skillTail('movement.parkour_to'), 'parkour_to')
  assert.equal(skillTail('resource.strip_mine'), 'branch_mine')

  // F9: nested coordinates become x,y,z numbers, exactly like the executor's canonicalizeSkillCall.
  for (const skillIds of [REGISTRY, undefined]) {
    const opts = skillIds ? { skillIds } : {}
    const target = flattenRunSkillCalls({ skillId: 'movement.goto', params: { target: { x: 5000, y: 64, z: 5000 }, tolerance: 2 } }, opts).calls[0]!
    assert.deepEqual(target.params, { x: 5000, y: 64, z: 5000, tolerance: 2 })
    assert.deepEqual(target.rawParams, { target: { x: 5000, y: 64, z: 5000 }, tolerance: 2 })
    const strings = flattenRunSkillCalls({ skillId: 'navigation.goto', params: { position: { x: '5000', y: '64', z: '-12' } } }, opts).calls[0]!
    assert.deepEqual(strings.params, { x: 5000, y: 64, z: -12 })
    assert.deepEqual(strings.params, canonicalizeSkillCall('navigation.goto', strings.rawParams).params)
    // A bare id reaches the same normalisation (the executor resolves it to movement.goto first).
    const bareGoto = flattenRunSkillCalls({ params: { steps: [{ skillId: 'goto', params: { target: { x: 1, y: 2, z: 3 } } }] } }, opts).calls[0]!
    assert.deepEqual(bareGoto.params, { x: 1, y: 2, z: 3 })
    // Top-level coordinates win over a nested target, as in the executor.
    const both = flattenRunSkillCalls({ skillId: 'movement.goto', params: { x: 1, y: 2, z: 3, target: { x: 9, y: 9, z: 9 } } }, opts).calls[0]!
    assert.deepEqual(both.params, both.rawParams)
    // A skill without position normalisation keeps its params.
    const chat = flattenRunSkillCalls({ skillId: 'social.chat', params: { target: { x: 1, y: 2, z: 3 } } }, opts).calls[0]!
    assert.deepEqual(chat.params, { target: { x: 1, y: 2, z: 3 } })
  }
  const equip = flattenRunSkillCalls({ skillId: 'inventory.equip_item', params: { item: 'shield', destination: 'offhand' } }).calls[0]!
  assert.deepEqual([equip.skillId, equip.params.destination], ['inventory.equip', 'off-hand'])
})

test('G26 B5: call-like structures the server ignores are reported as shadow; the scan limit is reported as tooDeep', () => {
  // Outer id differs from the first step: only social.chat runs, the nested step is shadow for the locks.
  const ignored = flattenRunSkillCalls({ skillId: 'social.chat', params: { steps: [GUI] } })
  assert.deepEqual(ids(ignored), ['social.chat'])
  assert.deepEqual(ignored.shadow.map((call) => [call.path, call.skillId]), [['$.params.steps[0]', 'gui.click_slot']])
  assert.deepEqual(callsForLocks(ignored).map((call) => call.skillId), ['social.chat', 'gui.click_slot'])
  // Steps nested inside a step.
  assert.deepEqual(flattenRunSkillCalls({ steps: [{ skillId: 'social.chat', params: { steps: [GIVE] } }] }).shadow.map((call) => call.path), ['$.steps[0].params.steps[0]'])
  // A refused input runs nothing; what it names is still visible.
  const refused = flattenRunSkillCalls({ params: { params: { steps: [GUI] } } })
  assert.equal(refused.rejectCode, 'exactly-one')
  assert.deepEqual(refused.shadow.map((call) => call.skillId), ['gui.click_slot'])
  const background = flattenRunSkillCalls({ steps: [FAR], background: true })
  assert.deepEqual([background.calls.length, background.shadow.map((call) => call.skillId)], [0, ['movement.goto']])
  // The unwrapped wrapper id and dropped top-level steps are shadow, the run calls are not repeated.
  const wrapper = flattenRunSkillCalls({ skillId: 'batch', params: { steps: [GUI] }, steps: [CHAT] })
  assert.deepEqual(ids(wrapper), ['gui.click_slot'])
  assert.deepEqual(wrapper.shadow.map((call) => call.skillId).sort(), ['batch', 'social.chat'])
  // Plain accepted shapes have no shadow and never report tooDeep.
  for (const row of ROWS.filter((r) => r.name.startsWith('F1 ') || r.name.startsWith('F2 ') || r.name.startsWith('F4 nested single') || r.name.startsWith('F5 '))) {
    const flat = flattenRunSkillCalls(row.input)
    assert.deepEqual([flat.shadow.length, flat.tooDeep], [0, false], row.name)
  }
  // Depth limit: deeper nesting than the scan follows is flagged so a lock can refuse.
  let deep: Rec = { skillId: 'gui.click_slot', params: {} }
  for (let i = 0; i < 8; i++) deep = { params: deep }
  const tooDeep = flattenRunSkillCalls(deep)
  assert.equal(tooDeep.tooDeep, true)
  assert.equal(tooDeep.calls.length, 0)
  assert.equal(flattenRunSkillCalls({ params: { params: { params: { skillId: 'gui.click_slot' } } } }).tooDeep, false)
  assert.equal(flattenRunSkillCalls(deep, { maxDepth: 12 }).shadow.map((call) => call.skillId).join(), 'gui.click_slot')
  // Size limit.
  const many = flattenRunSkillCalls({ steps: Array.from({ length: 200 }, () => GUI) })
  assert.deepEqual([many.rejectCode, many.tooDeep, many.shadow.length <= 64], ['schema', true, true])
  // Never throws on hostile input.
  const cyclic: Rec = { skillId: 'social.chat' }
  cyclic.params = cyclic
  for (const input of [undefined, null, 0, '', [], () => 1, Symbol('x'), cyclic, { skillId: {} }, { steps: [[]] }, Object.create(null)]) {
    assert.doesNotThrow(() => flattenRunSkillCalls(input))
  }
  assert.equal(flattenRunSkillCalls(cyclic).tooDeep, true)
  // A lock must not be handed a smaller batch limit than the server: an invalid option falls back to the maximum.
  assert.equal(flattenRunSkillCalls({ params: { steps: Array.from({ length: 8 }, () => GUI) } }, { maxBatchSteps: 0 }).calls.length, 8)
  assert.equal(flattenRunSkillCalls({ params: { steps: Array.from({ length: 5 }, () => GUI) } }, { maxBatchSteps: 4 }).rejectCode, 'exactly-one')
})

test('G26 K3: the outer skill of an accepted first-step-match batch is not a shadow call; everything else it could hide still is', async () => {
  const h = harness(false)
  const friend = ['Fri', 'end'].join('')
  const give = { skillId: 'social.give_item', params: { username: friend, item: 'bread', count: 1, requestedBy: friend } }
  // F6 and F4+F6: the server runs the steps and never the outer id, so the outer node tells a lock nothing new.
  const shapes: [string, unknown, string][] = [
    ['F6', { skillId: 'social.give_item', params: { steps: [give, CHAT] } }, '$'],
    ['F6 with stopOnFailure', { skillId: 'social.give_item', params: { steps: [give], stopOnFailure: false } }, '$'],
    ['F4+F6', { params: { skillId: 'social.give_item', params: { steps: [give, CHAT] } } }, '$.params'],
    ['F6 through an alias', { skillId: 'navigation.goto', params: { steps: [FAR, give] } }, '$'],
  ]
  for (const [name, input, outerPath] of shapes) {
    const flat = flattenRunSkillCalls(input, { maxBatchSteps: h.maxBatchSteps, skillIds: REGISTRY })
    assert.equal(flat.shape, 'first-step-match', name)
    assert.deepEqual(flat.shadow, [], `${name}: no shadow call`)
    const mcp = await h.run(input)
    assert.deepEqual(mcp.executed, ran(flat), `${name}: the server runs the steps only`)
    assert.equal(mcp.executed.some((call) => call.params && 'steps' in (call.params as Rec)), false, `${name}: the outer call itself never runs`)
    // What makes dropping it safe: with the old behaviour switched back on, the one extra shadow call is the outer
    // node, it has the id (and tail) of the first run call and no params besides the step list.
    const strict = flattenRunSkillCalls(input, { maxBatchSteps: h.maxBatchSteps, skillIds: REGISTRY, shadowMatchedOuter: true })
    assert.deepEqual(strict.calls, flat.calls, name)
    assert.deepEqual(strict.shadow.map((call) => call.path), [outerPath], name)
    const outer = strict.shadow[0]!
    assert.deepEqual([outer.skillId, outer.tail], [flat.calls[0]!.skillId, flat.calls[0]!.tail], name)
    assert.deepEqual(Object.keys(outer.rawParams).filter((key) => key !== 'steps' && key !== 'stopOnFailure'), [], name)
    // Every locked id in the input is still in what a lock inspects.
    assert.equal(callsForLocks(flat).some((call) => matchesSkill(call, ['social.give_item'])), true, name)
  }

  // The exception holds only for a batch every server profile unwraps. The fast profile takes 4 steps; a longer
  // first-step-match batch is NOT unwrapped there: the real fast handler runs the outer skill itself, with the step
  // list as its params. A lock checks with the largest limit, so for 5-8 steps the outer node must stay visible.
  const fast = harness(true)
  assert.equal(fast.maxBatchSteps, RUN_SKILL_MIN_BATCH_STEPS, 'the constant is the fast profile limit')
  for (const [name, length, dropped] of [['4 steps', 4, true], ['5 steps', 5, false], ['8 steps', 8, false]] as const) {
    const input = { skillId: 'social.give_item', params: { steps: Array.from({ length }, () => give) } }
    const lockView = flattenRunSkillCalls(input) // what a supervisor lock sees (largest limit, no registry)
    assert.deepEqual([lockView.shape, lockView.calls.length], ['first-step-match', length], name)
    assert.deepEqual(lockView.shadow.map((call) => call.path), dropped ? [] : ['$'], name)
    const onFast = await fast.run(input)
    const onFull = await h.run(input)
    assert.equal(onFull.executed.length, length, `${name}: the full profile runs the batch`)
    if (dropped) assert.equal(onFast.executed.length, length, `${name}: the fast profile runs the batch too`)
    else assert.deepEqual(onFast.executed.map((call) => [call.id, Object.keys(call.params as Rec)]), [['social.give_item', ['steps']]], `${name}: the fast profile runs the outer skill`)
    // Whatever either profile runs is in the lock view, with the params it runs with.
    for (const call of [...onFast.executed, ...onFull.executed]) {
      assert.ok(callsForLocks(lockView).some((seen) => seen.rawSkillId === call.id && JSON.stringify(seen.rawParams) === JSON.stringify(call.params)), `${name}: ${call.id} ${JSON.stringify(call.params).slice(0, 60)} is in the lock view`)
    }
  }

  // The exception is exactly that node. Everything below keeps its shadow calls (the locks stay fail closed):
  // a refused first-step-match input (background batch) runs nothing, so nothing is dropped;
  const background = flattenRunSkillCalls({ skillId: 'social.give_item', params: { steps: [give] }, background: true })
  assert.deepEqual([background.rejectCode, background.calls.length], ['background-batch', 0])
  assert.deepEqual(background.shadow.map((call) => call.path), ['$', '$.params.steps[0]'])
  // another key next to steps: no batch, the outer skill runs and the steps are shadow;
  const extraKey = flattenRunSkillCalls({ skillId: 'social.give_item', params: { requestedBy: friend, steps: [GIVE] } })
  assert.deepEqual([extraKey.shape, ids(extraKey), extraKey.shadow.map((call) => call.path)], ['single', ['social.give_item'], ['$.params.steps[0]']])
  // a bare outer id is a different id for the match rule: the outer skill runs, the steps are shadow;
  const bare = flattenRunSkillCalls({ skillId: 'give_item', params: { steps: [give] } }, { skillIds: REGISTRY })
  assert.deepEqual([bare.shape, bare.calls.map((call) => call.path), bare.shadow.map((call) => call.path)], ['single', ['$'], ['$.params.steps[0]']])
  // steps nested inside a step of the batch stay shadow;
  const nested = flattenRunSkillCalls({ skillId: 'social.chat', params: { steps: [CHAT, { skillId: 'social.chat', params: { steps: [GUI] } }] } })
  assert.deepEqual([nested.shape, nested.shadow.map((call) => [call.path, call.skillId])], ['first-step-match', [['$.params.steps[1].params.steps[0]', 'gui.click_slot']]])
  // dropped top-level structures around a nested batch stay shadow as before (wrapper id, F3).
  const wrapper = flattenRunSkillCalls({ skillId: 'batch', params: { steps: [give] } })
  assert.deepEqual(wrapper.shadow.map((call) => call.skillId), ['batch'])
  // An outer id that differs from the first step is not unwrapped at all (unchanged).
  const differs = flattenRunSkillCalls({ skillId: 'social.chat', params: { steps: [GUI] } })
  assert.deepEqual([differs.shape, ids(differs), differs.shadow.map((call) => call.skillId)], ['single', ['social.chat'], ['gui.click_slot']])
})
