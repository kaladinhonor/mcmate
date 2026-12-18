// run_skill (single, batch, background job). Moved from mcp-server.ts (Gorev 16).
import { evaluateReflex } from '../reflexes.js'
import { bindLifecycleAbort } from '../mcp-guards.js'
import { JOB_STARTED_NOTE, JOB_STARTED_NOTE_POLL } from '../tool-output.js'
import { flattenRunSkillCalls, isBatchShape, type RunSkillShape } from '../run-skill-calls.js'
import { jsonResult, stableJson } from './util.js'
import type { McpContext } from './context.js'

/** The wrapperKind reported in `compatibility` for each unwrapped input shape (none for the direct shapes). */
const wrapperKinds: Record<RunSkillShape, 'single' | 'batch' | 'legacy-batch' | undefined> = {
  single: undefined,
  steps: undefined,
  wrapper: 'legacy-batch',
  'nested-single': 'single',
  'nested-steps': 'batch',
  'first-step-match': 'legacy-batch'
}

export function registerRunSkillTool(ctx: McpContext) {
  // Gorev 20 A38(2): latest call wins also while calls wait (job stop, setback hold): an older call that is still
  // waiting when a newer one arrives does not start anything.
  let runSkillGeneration = 0
  ctx.registerTool('run_skill', {
    description: `Run one deterministic skill or a batch of up to ${ctx.maxBatchSteps} deterministic steps. Pass skillId/params or steps directly; one accidentally nested params wrapper is accepted for compatibility. Each step is verified; batches stop on the first failure by default and always stop across death, respawn, or session replacement. Mutating work is bounded by a ${ctx.skillDeadlineMs / 1000}s MCP-side hard deadline (configurable below 30s) and client cancellation; after either abort, the current primitive is cancelled and no new mutation may start. Fast-profile batches also yield at step boundaries around ${ctx.fastBatchBudgetMs / 1000}s. Returns verified postState plus fresh postStatus; postStatus leaves out fields unchanged since the previous status (named in postStatus.unchanged; inventory changes as invChanged old->new), quick_status always returns the full state. Prefer dedicated high-level skills discovered through quick_status mobility hints/catalog_search over manually composing generic goto/place/mine sequences.`,
    inputSchema: ctx.runSkillInputSchema
  }, async ({ skillId, params, steps, stopOnFailure, background, maxJobSec }, extra) => {
    // Latest command wins: a new call supersedes any background job.
    const generation = ++runSkillGeneration
    const superseded = () => generation !== runSkillGeneration
      ? jsonResult({ ok: false, code: 'SUPERSEDED', message: 'A newer run_skill call arrived while this one was waiting; this one did not start.' }, ctx.mirrorMode)
      : undefined
    await ctx.stopBackgroundJob('superseded by a new run_skill call')
    // Input unwrapping (nested params wrapper, batch wrapper ids, first-step match) is shared with the permission
    // locks: run-skill-calls.ts is the single source of truth for which calls an input runs.
    const flat = flattenRunSkillCalls({ skillId, params, steps, stopOnFailure, background, maxJobSec }, { maxBatchSteps: ctx.maxBatchSteps })
    // "background + batch" is reported after the waits below, as before.
    if (flat.rejected && flat.rejectCode !== 'background-batch') throw new Error(flat.rejected)
    const batch = isBatchShape(flat.shape)
    const effectiveSkillId = batch ? undefined : flat.calls[0]?.rawSkillId
    const effectiveParams = (batch ? undefined : flat.calls[0]?.rawParams) ?? params
    const effectiveSteps = batch ? flat.calls.map((call) => ({ skillId: call.rawSkillId, params: call.rawParams })) : undefined
    const effectiveStopOnFailure = flat.stopOnFailure
    const nestedWrapperKind = wrapperKinds[flat.shape]
    // Setback storm hold (Gorev 7): a new skill waits out the 1.5-8 s stand-still instead of moving into it.
    await ctx.setbackHoldWait()
    const replaced = superseded()
    if (replaced) return replaced
    if (background) {
      if (!effectiveSkillId) throw new Error('background jobs take a single skillId, not steps')
      ctx.startBackgroundJob(effectiveSkillId, effectiveParams, (maxJobSec ?? 180) * 1000)
      await new Promise((resolve) => setTimeout(resolve, 150))
      if (ctx.slimOutput) return jsonResult({ job: ctx.jobView(), note: ctx.eventPusher.enabled ? JOB_STARTED_NOTE : JOB_STARTED_NOTE_POLL, postStatus: ctx.statusDelta.post(ctx.statusView(ctx.rawBody.quickStatus()) as Record<string, unknown>) }, ctx.mirrorMode)
      return jsonResult({
        job: ctx.jobView(),
        note: 'Job started. Wait with quick_status({waitJobSec:25}) (returns early when the job ends or danger appears); any other run_skill or cancel_action stops it.',
        hardDeadlineMs: ctx.skillDeadlineMs,
        postStatus: ctx.statusView(ctx.rawBody.quickStatus())
      }, ctx.mirrorMode)
    }
    await ctx.settleLeftoverPrimitive(10_000, () => Boolean(extra?.signal?.aborted))
    const replacedAfterSettle = superseded()
    if (replacedAfterSettle) return replacedAfterSettle
    const controller = new AbortController()
    const externalSignal = extra?.signal
    const onExternalAbort = (): void => controller.abort(externalSignal?.reason ?? new Error('MCP request cancelled by client'))
    if (externalSignal?.aborted) onExternalAbort()
    else externalSignal?.addEventListener('abort', onExternalAbort, { once: true })
    const hardDeadline = setTimeout(
      () => controller.abort(new Error(`MCP_ACTION_TIMEOUT after ${ctx.skillDeadlineMs}ms`)),
      ctx.skillDeadlineMs
    )
    ctx.activeMcpControllers.add(controller)
    // Death/disconnect must stop the whole call at once, not only the current
    // primitive: otherwise a multi-primitive skill can resume after respawn.
    const offLifecycle = bindLifecycleAbort(ctx.rawBody, controller)
    const lifecycleStart = ctx.rawBody.quickStatus()
    const lifecycleInterruption = (current: ReturnType<typeof ctx.rawBody.quickStatus>) => {
      if (current.sessionInstanceId === lifecycleStart.sessionInstanceId
        && current.deathSequence === lifecycleStart.deathSequence
        && current.lifeState === 'alive') return undefined
      return {
        reason: current.sessionInstanceId !== lifecycleStart.sessionInstanceId
          ? 'session-replaced'
          : current.deathSequence !== lifecycleStart.deathSequence
            ? 'death-sequence-changed'
            : `life-state-${current.lifeState}`,
        from: { sessionInstanceId: lifecycleStart.sessionInstanceId, deathSequence: lifecycleStart.deathSequence, lifeState: lifecycleStart.lifeState },
        to: { sessionInstanceId: current.sessionInstanceId, deathSequence: current.deathSequence, lifeState: current.lifeState }
      }
    }

    try {
      if (effectiveSkillId) {
        const executed = await ctx.executeSkill(effectiveSkillId, effectiveParams, controller.signal)
        const stormReason = String((controller.signal.reason as Error | undefined)?.message ?? '')
        if (controller.signal.aborted && /^MCP_SETBACK_STORM: /.test(stormReason)) {
          executed.result = { ...executed.result, ok: false, code: 'SETBACK_STORM', message: stormReason.replace(/^MCP_SETBACK_STORM: /, '').slice(0, 600), retryable: true }
        }
        const postStatus = ctx.rawBody.quickStatus()
        const interruptedByLifecycle = lifecycleInterruption(postStatus)
        return jsonResult(ctx.runSkillView({
          result: ctx.resultView(executed.result),
          skillResolution: (() => {
            const normalized = executed.requestedSkillId !== executed.skillId || stableJson(effectiveParams) !== stableJson(executed.params)
            if (ctx.compactStatus && !normalized) return undefined
            return { requestedSkillId: executed.requestedSkillId, canonicalSkillId: executed.skillId, normalized }
          })(),
          compatibility: nestedWrapperKind
            ? { nestedWrapperNormalized: true, wrapperKind: nestedWrapperKind, note: 'Nested params wrapper was normalized; prefer direct run_skill fields.' }
            : undefined,
          skillVersion: executed.skillVersion,
          stats: executed.stats,
          hardDeadlineMs: ctx.skillDeadlineMs,
          postState: executed.postObservation && !ctx.compactStatus ? { summary: ctx.world.summary(), reflex: evaluateReflex(executed.postObservation) } : undefined,
          postStatus: ctx.statusView(postStatus),
          interruptedByLifecycle,
          guidance: ctx.recoveryGuidance(executed.skillId, executed.params, executed.result, postStatus, executed.failureMemory)
        }), ctx.mirrorMode)
      }

      const executedSteps: Array<{ requestedSkillId: string; skillId: string; skillVersion: number; result: unknown; stats: unknown }> = []
      const batchStartedAt = Date.now()
      let budgetExhausted = false
      let interruptedByLifecycle: ReturnType<typeof lifecycleInterruption>
      let finalObservation: Awaited<ReturnType<typeof ctx.body.observe>> | undefined
      let finalExecuted: Awaited<ReturnType<typeof ctx.executeSkill>> | undefined
      for (const [index, step] of (effectiveSteps ?? []).entries()) {
        interruptedByLifecycle = lifecycleInterruption(ctx.rawBody.quickStatus())
        if (interruptedByLifecycle) break
        const executed = await ctx.executeSkill(step.skillId, step.params, controller.signal)
        finalExecuted = executed
        executedSteps.push({ requestedSkillId: step.skillId, skillId: executed.skillId, skillVersion: executed.skillVersion, result: executed.result, stats: executed.stats })
        if (executed.postObservation) finalObservation = executed.postObservation
        interruptedByLifecycle = lifecycleInterruption(ctx.rawBody.quickStatus())
        if (interruptedByLifecycle) break
        if (!executed.result.ok && effectiveStopOnFailure) break
        if (controller.signal.aborted) break
        if (ctx.fastMode && index + 1 < (effectiveSteps?.length ?? 0) && Date.now() - batchStartedAt >= ctx.fastBatchBudgetMs) {
          budgetExhausted = true
          break
        }
      }
      const postStatus = ctx.rawBody.quickStatus()
      return jsonResult(ctx.runSkillView({
        steps: ctx.resultView(executedSteps),
        completed: executedSteps.length,
        requested: effectiveSteps?.length ?? 0,
        ok: executedSteps.length === (effectiveSteps?.length ?? 0) && executedSteps.every((step: any) => step.result?.ok === true),
        budgetExhausted,
        compatibility: nestedWrapperKind
          ? {
              nestedWrapperNormalized: true,
              nestedBatchNormalized: nestedWrapperKind !== 'single',
              wrapperKind: nestedWrapperKind,
              note: 'Nested params wrapper was normalized; prefer direct run_skill fields.'
            }
          : undefined,
        hardDeadlineMs: ctx.skillDeadlineMs,
        remaining: Math.max(0, (effectiveSteps?.length ?? 0) - executedSteps.length),
        postState: finalObservation && !ctx.compactStatus ? { summary: ctx.world.summary(), reflex: evaluateReflex(finalObservation) } : undefined,
        postStatus: ctx.statusView(postStatus),
        interruptedByLifecycle,
        guidance: finalExecuted ? ctx.recoveryGuidance(finalExecuted.skillId, finalExecuted.params, finalExecuted.result, postStatus, finalExecuted.failureMemory) : undefined
      }), ctx.mirrorMode)
    } finally {
      clearTimeout(hardDeadline)
      ctx.activeMcpControllers.delete(controller)
      offLifecycle()
      externalSignal?.removeEventListener('abort', onExternalAbort)
    }
  })
}
