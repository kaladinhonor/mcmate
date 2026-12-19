// Gorev 26, wave 3 (K3 e): a learned composite skill hides its steps behind its own id. Under the supervisor the GUI
// lock and the friend-request lock are decided on the run_skill input, so a persisted composite whose step is a
// locked skill ran that step with no lock at all. Outside plugin mode such a composite is now refused when it is
// proposed, validated or restored from the database.
// In-memory registry and a fake learned-skill store; no Minecraft, no network, no files.
import test from 'node:test'
import assert from 'node:assert/strict'
import { z } from 'zod'
import { SkillRegistry, SkillRunner } from './skills.js'
import { WorldModel } from './world-model.js'
import { MockBody } from './core-fixtures.js'
import type { AgentMemory } from './memory.js'
import { CompositeSkillManager, REQUEST_LOCKED_SKILL_TAILS, compositeLockPolicyFromEnv, lockedCompositeStep, type CompositeLockPolicy } from './composite-skills.js'
import { GUI_LOCKED_SKILL_TAILS } from './plugin-mode.js'
import { GeneratedSkillManager, type GeneratedPlanStep, type GeneratedSkillSandbox } from './generated-sandbox.js'

const IDS = ['gui.click_slot', 'gui.transfer_item', 'gui.take_slot', 'gui.open_block', 'gui.close', 'social.give_item', 'storage.discard_junk', 'social.chat']

function setup (policy: CompositeLockPolicy | undefined, persisted: Array<Record<string, unknown>> = []) {
  const ran: string[] = []
  const registry = new SkillRegistry()
  for (const id of IDS) {
    registry.register({
      id, version: 1, category: 'test', description: id, params: z.record(z.string(), z.unknown()).default({}),
      execute: async () => { ran.push(id); const at = Date.now(); return { ok: true, code: 'OK', message: 'ran', startedAt: at, endedAt: at, evidence: {}, retryable: false } }
    })
  }
  const stored: Array<{ id: string; definition: Record<string, unknown> }> = persisted.map((definition) => ({ id: String(definition.id), definition }))
  const memory = {
    listLearnedSkills: () => stored,
    upsertLearnedSkill: (r: { id: string; definition: Record<string, unknown> }) => { stored.push({ id: r.id, definition: r.definition }) }
  } as unknown as AgentMemory
  const manager = policy ? new CompositeSkillManager(registry, memory, policy) : new CompositeSkillManager(registry, memory)
  return { registry, manager, ran, stored }
}
const spec = (id: string, skillId: string, params: unknown = {}) => ({ id, description: `wraps ${skillId}`, steps: [{ skillId: 'social.chat', params: { message: 'hi' } }, { skillId, params }] })
const SUPERVISED: CompositeLockPolicy = { gui: true, request: true }
const OFF: CompositeLockPolicy = { gui: false, request: false }

test('K3 e: the policy follows the mode and the GUI lock switch', () => {
  const strict = { SERVER_PROFILE: 'public_strict', MINECRAFT_HOST: 'play.example.test' }
  const local = { SERVER_PROFILE: 'local', MINECRAFT_HOST: '127.0.0.1' }
  assert.deepEqual(compositeLockPolicyFromEnv(strict), { gui: true, request: true }, 'supervisor / plain MCP on a strict profile')
  assert.deepEqual(compositeLockPolicyFromEnv(local), { gui: false, request: true }, 'local profile: the GUI lock is off for direct calls too')
  assert.deepEqual(compositeLockPolicyFromEnv({ ...local, MCMATE_GUI_LOCK: '1' }), { gui: true, request: true })
  assert.deepEqual(compositeLockPolicyFromEnv({ ...strict, MCMATE_GUI_LOCK: '0' }), { gui: false, request: true }, 'the lock switch, as for direct calls')
  assert.deepEqual(compositeLockPolicyFromEnv({ ...strict, MCMATE_PLUGIN_MODE: '1' }), OFF, 'plugin mode: the GUI skills carry their own lock')
  // Görev 31: the rollback switch MCMATE_COMPOSITE_LOCKED_STEPS was removed; set or not, the check stays on.
  assert.deepEqual(compositeLockPolicyFromEnv({ ...strict, MCMATE_COMPOSITE_LOCKED_STEPS: '1' }), { gui: true, request: true }, 'removed switch is ignored')
  assert.deepEqual(compositeLockPolicyFromEnv({ ...strict, MCMATE_COMPOSITE_LOCKED_STEPS: 'true' }), { gui: true, request: true })
  assert.deepEqual([...REQUEST_LOCKED_SKILL_TAILS].sort(), ['discard_junk', 'give_item'])
  assert.deepEqual([...GUI_LOCKED_SKILL_TAILS].sort(), ['click_slot', 'open_block', 'take_slot', 'transfer_item'])
})

test('K3 e: a persisted composite whose step is a locked skill is not restored under the supervisor; the step never runs', async () => {
  const persisted = [
    spec('learned.buy_from_shop', 'gui.click_slot', { slot: 11 }),
    spec('learned.empty_chest', 'gui.take_slot', { slot: 0 }),
    spec('learned.move_items', 'gui.transfer_item', { item: 'diamond', count: 1 }),
    spec('learned.open_shop', 'gui.open_block', { x: 1, y: 64, z: 1 }),
    spec('learned.gift', 'social.give_item', { item: 'diamond', count: 1, player: 'Stranger', requestedBy: 'Alice' }),
    spec('learned.dump_all', 'storage.discard_junk', { force: true }),
    spec('learned.dump_some', 'storage.discard_junk', { force: '$input.force' }),
    spec('learned.dump_any', 'storage.discard_junk', '$input.options'),
    spec('learned.tidy', 'storage.discard_junk', { keep: ['diamond'] }),
    spec('learned.tidy_soft', 'storage.discard_junk', { force: false }),
    spec('learned.close_menu', 'gui.close'),
    spec('learned.greet', 'social.chat', { message: 'hello' })
  ]
  const allowed = ['learned.close_menu', 'learned.greet', 'learned.tidy', 'learned.tidy_soft']

  // the bypass of the counter-verification: with the check off the composite is restored and its GUI step runs
  const before = setup(OFF, persisted)
  assert.equal(before.manager.restorePersisted().restored.length, persisted.length)
  assert.equal((await new SkillRunner(before.registry, { body: new MockBody(), world: new WorldModel() }).run('learned.buy_from_shop', {})).ok, true)
  assert.ok(before.ran.includes('gui.click_slot'), 'old behaviour: the window click ran behind the composite id')

  const s = setup(SUPERVISED, persisted)
  const r = s.manager.restorePersisted()
  assert.deepEqual([...r.restored].sort(), allowed, 'only composites without a locked step come back')
  assert.deepEqual(r.failed.map((f) => f.id).sort(), persisted.map((p) => p.id).filter((id) => !allowed.includes(id)).sort())
  for (const f of r.failed) assert.match(f.error, /contains the locked step /, f.id)
  for (const f of r.failed) assert.doesNotMatch(f.error, /MCMATE_COMPOSITE_LOCKED_STEPS/, `${f.id}: the refusal no longer offers the removed switch`)
  assert.equal(s.registry.has('learned.buy_from_shop'), false, 'the skill id does not exist, so run_skill cannot name it')
  const run = await new SkillRunner(s.registry, { body: new MockBody(), world: new WorldModel() }).run('learned.buy_from_shop', {})
  assert.equal(run.ok, false)
  assert.deepEqual(s.ran, [], 'no step of a refused composite ran')
  // the locked skills themselves stay registered: a direct call is what the supervisor's lock can see
  for (const id of IDS) assert.equal(s.registry.has(id), true, id)

  // local profile under the supervisor (GUI lock off): GUI composites are restored, give / forced discard are not
  const local = setup({ gui: false, request: true }, persisted).manager.restorePersisted()
  assert.ok(local.restored.includes('learned.buy_from_shop'))
  assert.deepEqual(local.failed.map((f) => f.id).sort(), ['learned.dump_all', 'learned.dump_any', 'learned.dump_some', 'learned.gift'])
})

test('K3 e: proposing or validating such a composite is refused as well (it could never be promoted)', () => {
  const s = setup(SUPERVISED)
  assert.throws(() => s.manager.propose(spec('learned.buy', 'gui.click_slot', { slot: 1 })), /contains the locked step gui\.click_slot/)
  assert.throws(() => s.manager.propose(spec('learned.gift', 'social.give_item', {})), /contains the locked step social\.give_item/)
  const ok = s.manager.propose(spec('learned.greet', 'social.chat', { message: 'x' }))
  s.manager.validateWithFixtures(ok.candidateId, [{}])
  assert.equal(s.manager.promote(ok.candidateId).status, 'promoted')
  // bare and differently cased ids of a registered skill cannot slip past the tail check
  assert.equal(lockedCompositeStep({ steps: [{ skillId: 'GUI.Click_Slot' }] }, SUPERVISED), 'GUI.Click_Slot')
  assert.equal(lockedCompositeStep({ steps: [{ skillId: 'click_slot' }] }, SUPERVISED), 'click_slot')
  assert.equal(lockedCompositeStep({ steps: [{ skillId: 'gui.close' }, { skillId: 'social.chat' }] }, SUPERVISED), undefined)
  assert.equal(lockedCompositeStep({ steps: [{ skillId: 'gui.click_slot' }] }, OFF), undefined)
})

test('K3 e: the default policy of a manager comes from the environment of the process', () => {
  const names = ['MCMATE_PLUGIN_MODE', 'MCMATE_GUI_LOCK', 'MCMATE_COMPOSITE_LOCKED_STEPS', 'SERVER_PROFILE', 'MINECRAFT_HOST'] as const
  const saved = Object.fromEntries(names.map((n) => [n, process.env[n]]))
  const use = (env: Partial<Record<typeof names[number], string>>): void => { for (const n of names) { if (env[n] === undefined) delete process.env[n]; else process.env[n] = env[n] } }
  try {
    use({ SERVER_PROFILE: 'public_strict' })
    assert.throws(() => setup(undefined).manager.propose(spec('learned.buy', 'gui.click_slot')), /locked step/)
    use({ SERVER_PROFILE: 'public_strict', MCMATE_PLUGIN_MODE: '1' })
    assert.equal(setup(undefined).manager.propose(spec('learned.buy', 'gui.click_slot')).status, 'candidate', 'plugin mode keeps its skill-level lock instead')
    use({ SERVER_PROFILE: 'public_strict', MCMATE_COMPOSITE_LOCKED_STEPS: '1' })
    assert.throws(() => setup(undefined).manager.propose(spec('learned.gift', 'social.give_item')), /locked step/, 'Görev 31: the removed switch is ignored')
  } finally { use(saved as Partial<Record<typeof names[number], string>>) }
})

// Second review: the neighbouring path. A generated skill returns its plan from the sandbox at run time; the steps of
// that plan ran with no lock check.
function generated (policy: CompositeLockPolicy | undefined, plan: GeneratedPlanStep[]) {
  const s = setup(SUPERVISED)
  const stored = [{ id: 'generated.buy', description: 'buys', definition: { source: 'export default () => []', validationRuns: 1 } }]
  const memory = { listLearnedSkills: () => stored, upsertLearnedSkill: () => {} } as unknown as AgentMemory
  const sandbox = { run: async () => plan } as unknown as GeneratedSkillSandbox
  const manager = policy ? new GeneratedSkillManager(s.registry, sandbox, memory, policy) : new GeneratedSkillManager(s.registry, sandbox, memory)
  assert.deepEqual(manager.restorePersisted().restored, ['generated.buy'])
  const run = () => new SkillRunner(s.registry, { body: new MockBody(), world: new WorldModel() }).run('generated.buy', {})
  return { ...s, manager, run }
}
const step = (skillId: string, params: Record<string, unknown> = {}): GeneratedPlanStep => ({ skillId, params })

test('second review: a generated skill whose plan holds a locked step is rejected under the supervisor; no step runs', async () => {
  for (const lockedId of ['gui.click_slot', 'social.give_item']) {
    const g = generated(SUPERVISED, [step('social.chat', { message: 'hi' }), step(lockedId)])
    const result = await g.run()
    assert.equal(result.ok, false)
    assert.equal(result.code, 'GENERATED_PLAN_REJECTED')
    assert.match(result.message, new RegExp(`returned the locked step ${lockedId.replace('.', '\\.')}`))
    assert.deepEqual(g.ran, [], 'the plan is refused as a whole, before its first step')
  }
  const junk = generated(SUPERVISED, [step('storage.discard_junk', { force: true })])
  assert.equal((await junk.run()).code, 'GENERATED_PLAN_REJECTED')
  // An ordinary plan still runs, and so does discard_junk without force.
  const ok = generated(SUPERVISED, [step('social.chat', { message: 'hi' }), step('storage.discard_junk'), step('gui.close')])
  assert.equal((await ok.run()).ok, true)
  assert.deepEqual(ok.ran, ['social.chat', 'storage.discard_junk', 'gui.close'])
  // Plugin mode / the rollback flag: the earlier behaviour (the locked skill carries its own lock there).
  const off = generated(OFF, [step('gui.click_slot'), step('social.give_item')])
  assert.equal((await off.run()).ok, true)
  assert.deepEqual(off.ran, ['gui.click_slot', 'social.give_item'])
  // Validation with fixtures refuses the same plan, so such a skill cannot be promoted either.
  const v = generated(SUPERVISED, [step('gui.take_slot')])
  v.manager.propose({ id: 'generated.loot', description: 'loots', source: 'export default () => []' })
  await assert.rejects(() => v.manager.validate('generated.loot', [{}]), /returned the locked step gui\.take_slot/)
})
