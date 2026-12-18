import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import type { SkillDefinition, SkillContext } from './skills.js'
import type { SkillResult } from './contracts.js'
import { SkillRegistry, SkillRunner } from './skills.js'
import type { AgentMemory } from './memory.js'
import { GUI_LOCKED_SKILL_TAILS, pluginGuiLockActive, pluginModeFromEnv } from './plugin-mode.js'
import { resolveServerProfile } from './server-profile.js'

// ---------------------------------------------------------------- locked steps (Gorev 26)
// Under the supervisor a lock is decided on the run_skill INPUT (the permission hook reads the skill ids the call
// names). A learned composite skill hides its steps behind its own id, so a persisted composite whose step is a
// locked skill ran that step with no lock at all: `{ skillId: 'learned.buy_from_shop' }` clicked a shop slot on a
// public server in an autonomous turn. Outside plugin mode such a composite is therefore refused when it is
// proposed, validated or restored from the database. Plugin mode is not affected: there the GUI skills themselves
// carry the lock (mcp/skill-setup.ts), so the step is checked when it runs.
//   - GUI skills (the supervisor's GUI lock set): refused while that lock is on (strict server profile, or
//     MCMATE_GUI_LOCK=1; MCMATE_GUI_LOCK=0 turns it off, as for direct calls)
//   - request-locked skills: `give_item` always, `discard_junk` when the step can set `force` (the supervisor
//     allows these only for the verified friend who asked, on every profile)
// Old behaviour (no check): MCMATE_COMPOSITE_LOCKED_STEPS=1.

/** Last part of the skill ids the supervisor allows only for the verified friend who asked. */
export const REQUEST_LOCKED_SKILL_TAILS: ReadonlySet<string> = new Set(['give_item', 'discard_junk'])

export interface CompositeLockPolicy {
  /** Refuse steps that are GUI-locked skills. */
  gui: boolean
  /** Refuse steps that are request-locked skills. */
  request: boolean
}

export function compositeLockPolicyFromEnv (env: NodeJS.ProcessEnv = process.env): CompositeLockPolicy {
  if (env.MCMATE_COMPOSITE_LOCKED_STEPS === '1') return { gui: false, request: false }
  if (pluginModeFromEnv(env).enabled) return { gui: false, request: false }
  return { gui: pluginGuiLockActive(env, resolveServerProfile(env).strict), request: true }
}

const stepTail = (skillId: string): string => String(skillId ?? '').trim().toLowerCase().split('.').pop() ?? ''

/** Can this step run discard_junk with `force`? A template (`$input...`) can become anything, so it counts. */
const mayForce = (params: unknown): boolean => {
  if (typeof params === 'string') return true
  if (!params || typeof params !== 'object') return false
  const force = (params as Record<string, unknown>).force
  return force !== undefined && force !== false
}

/** The first step of `spec` that the policy refuses (its skill id), or undefined. */
export function lockedCompositeStep (spec: { steps: Array<{ skillId: string; params?: unknown }> }, policy: CompositeLockPolicy): string | undefined {
  for (const step of spec.steps) {
    const tail = stepTail(step.skillId)
    if (policy.gui && GUI_LOCKED_SKILL_TAILS.has(tail)) return step.skillId
    if (policy.request && REQUEST_LOCKED_SKILL_TAILS.has(tail) && (tail !== 'discard_junk' || mayForce(step.params))) return step.skillId
  }
  return undefined
}

export const CompositeStepSchema = z.object({
  skillId: z.string(),
  params: z.unknown().default({}),
  continueOnFailure: z.boolean().default(false)
})

export const CompositeSkillSpecSchema = z.object({
  id: z.string().regex(/^[a-z0-9_.-]+$/i),
  version: z.number().int().positive().default(1),
  category: z.string().default('learned'),
  description: z.string().min(1),
  steps: z.array(CompositeStepSchema).min(1).max(32),
  /**
   * Gorev 20 C41: measurable in-game success check, verified after the steps on every run.
   * inventoryGain: item name -> minimum count gained during the run (e.g. { oak_log: 4 }).
   */
  successCheck: z.object({
    inventoryGain: z.record(z.string().regex(/^[a-z0-9_:]+$/), z.number().int().positive()).optional()
  }).optional()
})

export type CompositeSkillSpec = z.infer<typeof CompositeSkillSpecSchema>

export type CandidateStatus = 'candidate' | 'validated' | 'promoted' | 'rejected'

export interface CompositeSkillCandidate {
  candidateId: string
  spec: CompositeSkillSpec
  status: CandidateStatus
  proposedAt: number
  validatedAt?: number
  promotedAt?: number
  rejectionReason?: string
}

/** Gorev 20 C41: per-skill run outcome counters (this process). */
export interface CompositeRunStats {
  runs: number
  ok: number
  failed: number
  successCheckFailed: number
  lastCode: string
}

const inventoryCounts = (items: Array<{ name: string; count: number }> | undefined): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const item of items ?? []) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count)
  return counts
}

export class CompositeSkillManager {
  private readonly candidates = new Map<string, CompositeSkillCandidate>()
  private readonly runStats = new Map<string, CompositeRunStats>()

  constructor(
    private readonly registry: SkillRegistry,
    private readonly memory?: AgentMemory,
    /** Which locked skills a composite may not contain (default: from the environment, see above). */
    private readonly lockPolicy: CompositeLockPolicy = compositeLockPolicyFromEnv()
  ) {}

  propose(rawSpec: unknown): CompositeSkillCandidate {
    const spec = CompositeSkillSpecSchema.parse(rawSpec)
    this.assertStructurallyValid(spec)
    const candidate: CompositeSkillCandidate = {
      candidateId: randomUUID(),
      spec,
      status: 'candidate',
      proposedAt: Date.now()
    }
    this.candidates.set(candidate.candidateId, candidate)
    return structuredClone(candidate)
  }

  validateWithFixtures(candidateId: string, fixtures: Array<Record<string, unknown>>): CompositeSkillCandidate {
    if (fixtures.length === 0) throw new Error('At least one validation fixture is required')
    const candidate = this.getMutable(candidateId)
    if (candidate.status !== 'candidate') throw new Error(`Candidate ${candidateId} is ${candidate.status}, expected candidate`)
    this.assertStructurallyValid(candidate.spec)
    for (const fixture of fixtures) {
      for (const step of candidate.spec.steps) {
        const child = this.registry.get(step.skillId)
        child.params.parse(resolveTemplate(step.params, fixture))
      }
    }
    candidate.status = 'validated'
    candidate.validatedAt = Date.now()
    return structuredClone(candidate)
  }

  reject(candidateId: string, reason: string): CompositeSkillCandidate {
    const candidate = this.getMutable(candidateId)
    if (candidate.status === 'promoted') throw new Error('Promoted skills cannot be rejected in place; create a new version/rollback policy')
    candidate.status = 'rejected'
    candidate.rejectionReason = reason
    return structuredClone(candidate)
  }

  promote(candidateId: string): CompositeSkillCandidate {
    const candidate = this.getMutable(candidateId)
    if (candidate.status !== 'validated') throw new Error('Composite skill must be validated before promotion')
    if (this.registry.has(candidate.spec.id)) throw new Error(`Skill already registered: ${candidate.spec.id}`)
    this.registry.register(this.asSkillDefinition(candidate.spec))
    try {
      this.memory?.upsertLearnedSkill({
        id: candidate.spec.id,
        kind: 'composite',
        version: candidate.spec.version,
        description: candidate.spec.description,
        definition: candidate.spec as unknown as Record<string, unknown>
      })
    } catch (error) {
      this.registry.unregister(candidate.spec.id)
      throw error
    }
    candidate.status = 'promoted'
    candidate.promotedAt = Date.now()
    return structuredClone(candidate)
  }

  restorePersisted(): { restored: string[]; failed: Array<{ id: string; error: string }> } {
    const restored: string[] = []
    const failed: Array<{ id: string; error: string }> = []
    if (!this.memory) return { restored, failed }
    for (const record of this.memory.listLearnedSkills('composite')) {
      try {
        const spec = CompositeSkillSpecSchema.parse(record.definition)
        this.assertStructurallyValid(spec)
        if (this.registry.has(spec.id)) continue
        this.registry.register(this.asSkillDefinition(spec))
        restored.push(spec.id)
      } catch (error) {
        failed.push({ id: record.id, error: error instanceof Error ? error.message : String(error) })
      }
    }
    return { restored, failed }
  }

  /** Run counters of a learned composite skill (undefined before its first run). */
  stats(id: string): CompositeRunStats | undefined {
    const s = this.runStats.get(id)
    return s ? { ...s } : undefined
  }

  allStats(): Record<string, CompositeRunStats> {
    return Object.fromEntries([...this.runStats].map(([id, s]) => [id, { ...s }]))
  }

  private record(id: string, result: SkillResult): SkillResult {
    const s = this.runStats.get(id) ?? { runs: 0, ok: 0, failed: 0, successCheckFailed: 0, lastCode: '' }
    s.runs++
    if (result.ok) s.ok++
    else s.failed++
    if (result.code === 'COMPOSITE_SUCCESS_CHECK_FAILED') s.successCheckFailed++
    s.lastCode = result.code
    this.runStats.set(id, s)
    return result
  }

  get(candidateId: string): CompositeSkillCandidate {
    return structuredClone(this.getMutable(candidateId))
  }

  list(): CompositeSkillCandidate[] {
    return [...this.candidates.values()].map((x) => structuredClone(x))
  }

  private getMutable(candidateId: string): CompositeSkillCandidate {
    const candidate = this.candidates.get(candidateId)
    if (!candidate) throw new Error(`Unknown composite skill candidate: ${candidateId}`)
    return candidate
  }

  private assertStructurallyValid(spec: CompositeSkillSpec): void {
    if (spec.steps.some((step) => step.skillId === spec.id)) throw new Error('Composite skill cannot directly call itself')
    for (const step of spec.steps) this.registry.get(step.skillId)
    const locked = lockedCompositeStep(spec, this.lockPolicy)
    if (locked) {
      throw new Error(`Composite skill ${spec.id} contains the locked step ${locked}: under the supervisor a composite skill cannot wrap a GUI or give/force-discard skill, because the lock for that step is decided on the run_skill call that names it. Call ${locked} directly instead (MCMATE_COMPOSITE_LOCKED_STEPS=1 restores the old behaviour)`)
    }
  }

  private asSkillDefinition(spec: CompositeSkillSpec): SkillDefinition {
    return {
      id: spec.id,
      version: spec.version,
      category: spec.category,
      description: spec.description,
      params: z.record(z.string(), z.unknown()).default({}),
      execute: async (ctx: SkillContext, input: Record<string, unknown>) => this.record(spec.id, await this.runSteps(spec, ctx, input))
    }
  }

  private async runSteps(spec: CompositeSkillSpec, ctx: SkillContext, input: Record<string, unknown>): Promise<SkillResult> {
    const runner = new SkillRunner(this.registry, ctx)
    const startedAt = Date.now()
    const gain = spec.successCheck?.inventoryGain
    const before = gain ? inventoryCounts((await ctx.body.observe()).inventory) : undefined
    const evidence: Array<{ skillId: string; ok: boolean; code: string }> = []
    for (const step of spec.steps) {
      const params = resolveTemplate(step.params, input)
      const result = await runner.run(step.skillId, params)
      evidence.push({ skillId: step.skillId, ok: result.ok, code: result.code })
      if (!result.ok && !step.continueOnFailure) {
        return {
          ok: false,
          code: 'COMPOSITE_STEP_FAILED',
          message: `${step.skillId} failed: ${result.message}`,
          startedAt,
          endedAt: Date.now(),
          evidence: { steps: evidence },
          retryable: result.retryable
        }
      }
    }
    if (gain && before) {
      const after = inventoryCounts((await ctx.body.observe()).inventory)
      const missing = Object.entries(gain)
        .map(([item, min]) => ({ item, min, got: (after.get(item) ?? 0) - (before.get(item) ?? 0) }))
        .filter((x) => x.got < x.min)
      if (missing.length > 0) {
        return {
          ok: false,
          code: 'COMPOSITE_SUCCESS_CHECK_FAILED',
          message: `Composite skill ${spec.id} ran its steps but the success check failed: ${missing.map((x) => `${x.item} +${x.got}/${x.min}`).join(', ')}`,
          startedAt,
          endedAt: Date.now(),
          evidence: { steps: evidence, successCheck: { inventoryGain: gain, missing } },
          retryable: true
        }
      }
    }
    return {
      ok: true,
      code: 'OK',
      message: `Composite skill ${spec.id} completed`,
      startedAt,
      endedAt: Date.now(),
      evidence: { steps: evidence, ...(gain ? { successCheck: { inventoryGain: gain, passed: true } } : {}) },
      retryable: false
    }
  }
}

function resolveTemplate(value: unknown, input: Record<string, unknown>): unknown {
  if (typeof value === 'string' && value.startsWith('$input.')) {
    const path = value.slice('$input.'.length).split('.').filter(Boolean)
    let current: unknown = input
    for (const key of path) {
      if (!current || typeof current !== 'object' || !(key in current)) throw new Error(`Missing template input path: ${value}`)
      current = (current as Record<string, unknown>)[key]
    }
    return current
  }
  if (Array.isArray(value)) return value.map((x) => resolveTemplate(x, input))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, resolveTemplate(v, input)]))
  }
  return value
}

