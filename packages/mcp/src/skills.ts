import { z } from 'zod'
import type { Body, Observation, SkillResult, Vec3 } from './contracts.js'
import type { WorldModel } from './world-model.js'
import type { AgentMemory } from './memory.js'
import { canonicalizeSkillCall } from './skill-compat.js'

export { createCoreSkills } from './skills/core-skills.js'

export interface SkillContext {
  body: Body
  world: WorldModel
  memory?: AgentMemory
  signal?: AbortSignal
}

// zod 4: z.infer<z.ZodTypeAny> is unknown (zod 3: any); z.ZodType<any, any> keeps the untyped SkillDefinition[] packs as before.
export interface SkillDefinition<T extends z.ZodType<any, any> = z.ZodType<any, any>> {
  id: string
  version: number
  category: string
  description: string
  params: T
  precondition?: (state: Observation, input: z.infer<T>) => string | null
  execute: (ctx: SkillContext, input: z.infer<T>) => Promise<SkillResult>
  verify?: (before: Observation, after: Observation, input: z.infer<T>, result: SkillResult) => Promise<boolean> | boolean
}

export interface SkillRunHooks {
  onBeforeObservation?: (observation: Observation) => void
  onAfterObservation?: (observation: Observation) => void
  signal?: AbortSignal
}

export class SkillRegistry {
  private readonly skills = new Map<string, SkillDefinition>()

  register(skill: SkillDefinition): void {
    if (this.skills.has(skill.id)) throw new Error(`Skill already registered: ${skill.id}`)
    this.skills.set(skill.id, skill)
  }

  has(id: string): boolean {
    return this.skills.has(id)
  }

  unregister(id: string): boolean {
    return this.skills.delete(id)
  }

  get(id: string): SkillDefinition {
    const skill = this.skills.get(id)
    if (!skill) throw new Error(`Unknown skill: ${id}`)
    return skill
  }

  list(): Array<Pick<SkillDefinition, 'id' | 'version' | 'category' | 'description'>> {
    return [...this.skills.values()].map(({ id, version, category, description }) => ({ id, version, category, description }))
  }
}

export class SkillRunner {
  constructor(private readonly registry: SkillRegistry, private readonly context: SkillContext) {}

  async run(skillId: string, rawInput: unknown, hooks: SkillRunHooks = {}): Promise<SkillResult> {
    const startedAt = Date.now()
    const canonical = canonicalizeSkillCall(skillId, rawInput)
    skillId = canonical.skillId
    rawInput = canonical.params
    const signal = hooks.signal ?? this.context.signal
    if (signal?.aborted) return this.abortFailure(startedAt, signal.reason)
    let skill: SkillDefinition
    try {
      skill = this.registry.get(skillId)
    } catch (error) {
      return this.failure(startedAt, 'UNKNOWN_SKILL', error)
    }

    let input: unknown
    try {
      input = skill.params.parse(rawInput)
    } catch (error) {
      return this.failure(startedAt, 'INVALID_SKILL_INPUT', error)
    }

    let before: Observation
    try {
      before = await this.context.body.observe()
      this.context.world.ingestObservation(before)
      hooks.onBeforeObservation?.(before)
    } catch (error) {
      return this.failure(startedAt, 'OBSERVATION_FAILED', error, true)
    }

    let failedPrecondition: string | null | undefined
    try {
      failedPrecondition = skill.precondition?.(before, input)
    } catch (error) {
      return this.failure(startedAt, 'PRECONDITION_ERROR', error)
    }
    if (failedPrecondition) {
      const now = Date.now()
      return { ok: false, code: 'PRECONDITION_FAILED', message: failedPrecondition, startedAt: now, endedAt: now, evidence: {}, retryable: true }
    }

    let result: SkillResult
    const scopedContext: SkillContext = signal
      ? { ...this.context, body: this.signalScopedBody(signal), signal }
      : this.context
    try {
      if (!signal) {
        result = await skill.execute(scopedContext, input)
      } else {
        let abortListener: (() => void) | undefined
        const execution = skill.execute(scopedContext, input)
        execution.catch(() => undefined)
        const aborted = new Promise<SkillResult>((resolve) => {
          abortListener = () => {
            // Do not return the timeout/cancel response merely because the
            // AbortSignal fired. First synchronously cancel the underlying
            // controller and give the skill/primitive a short grace window to
            // unwind its finally blocks. Otherwise the caller can receive
            // ACTION_TIMEOUT while Pathfinder is still physically walking.
            void (async () => {
              try { await this.context.body.cancelCurrentAction(this.abortReason(signal.reason)) } catch { /* best effort */ }
              await Promise.race([
                execution.then(() => undefined, () => undefined),
                new Promise<void>((graceResolve) => setTimeout(graceResolve, 1_000))
              ])
              resolve(this.abortFailure(startedAt, signal.reason))
            })()
          }
          if (signal.aborted) abortListener()
          else signal.addEventListener('abort', abortListener, { once: true })
        })
        try {
          result = await Promise.race([execution, aborted])
        } finally {
          if (abortListener) signal.removeEventListener('abort', abortListener)
        }
      }
    } catch (error) {
      if (signal?.aborted) return this.abortFailure(startedAt, signal.reason)
      return this.failure(startedAt, 'SKILL_EXECUTION_ERROR', error, true)
    }

    if (signal?.aborted) return this.abortFailure(startedAt, signal.reason)

    let after: Observation
    try {
      after = await this.context.body.observe()
      this.context.world.ingestObservation(after)
      hooks.onAfterObservation?.(after)
    } catch (error) {
      return this.failure(startedAt, 'POST_OBSERVATION_FAILED', error, true)
    }

    if (result.ok && skill.verify) {
      let verified: boolean
      try {
        verified = await skill.verify(before, after, input, result)
      } catch (error) {
        return this.failure(startedAt, 'VERIFICATION_ERROR', error, true)
      }
      if (!verified) {
        return { ...result, ok: false, code: 'VERIFICATION_FAILED', message: `Skill ${skill.id} returned success but post-state verification failed`, retryable: true }
      }
    }

    return canonical.normalized
      ? {
          ...result,
          evidence: {
            ...result.evidence,
            compatibility: {
              requestedSkillId: canonical.requestedSkillId,
              canonicalSkillId: canonical.skillId,
              changes: canonical.changes
            }
          }
        }
      : result
  }

  private failure(startedAt: number, code: string, error: unknown, retryable = false): SkillResult {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, code, message, startedAt, endedAt: Date.now(), evidence: {}, retryable }
  }

  private abortFailure(startedAt: number, reason: unknown): SkillResult {
    const message = this.abortReason(reason)
    const timeout = /MCP_ACTION_TIMEOUT/i.test(message)
    return {
      ok: false,
      code: timeout ? 'ACTION_TIMEOUT' : 'ACTION_CANCELLED',
      message,
      startedAt,
      endedAt: Date.now(),
      evidence: { aborted: true, timeout },
      retryable: timeout
    }
  }

  private abortReason(reason: unknown): string {
    return reason instanceof Error ? reason.message : String(reason ?? 'Skill execution cancelled')
  }

  private signalScopedBody(signal: AbortSignal): Body {
    const body = this.context.body
    const assertLive = (): void => {
      if (signal.aborted) throw new Error(this.abortReason(signal.reason))
    }
    return {
      id: body.id,
      connect: async () => { assertLive(); await body.connect() },
      disconnect: async () => { assertLive(); await body.disconnect() },
      observe: async () => { assertLive(); return body.observe() },
      getEvents: async (after) => { assertLive(); return body.getEvents(after) },
      queryBlocks: async (query) => { assertLive(); return body.queryBlocks(query) },
      queryEntities: async (query) => { assertLive(); return body.queryEntities(query) },
      inspectContainer: async (position) => { assertLive(); return body.inspectContainer(position) },
      inspectVillager: async (entityId) => { assertLive(); return body.inspectVillager(entityId) },
      executePrimitive: async (action) => {
        if (signal.aborted) return this.abortFailure(Date.now(), signal.reason)
        return body.executePrimitive(action)
      },
      // Gorev 20 A8: once this skill's signal fired, the runner already cancelled the action it owned (raw body,
      // above). A late cancel from the interrupted skill's finally would otherwise kill whatever started since (the
      // reflex's escape). Old: MCAI_SCOPED_CANCEL_LEGACY=1.
      cancelCurrentAction: async (reason) => {
        if (signal.aborted && process.env.MCAI_SCOPED_CANCEL_LEGACY !== '1') return
        await body.cancelCurrentAction(reason)
      },
      ...(body.solidAt ? { solidAt: (position: Vec3) => body.solidAt!(position) } : {}),
      // Gorev 20 A7: run_skill always passes a signal; without this the death-zone memory (skip a fresh death spot,
      // death-loop guard, despawn warning) never reached a skill in production. Off switch: deathZonesEnabled().
      ...(body.deathZones ? { get deathZones() { return body.deathZones } } : {})
    }
  }
}
