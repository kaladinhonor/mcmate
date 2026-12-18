// run_skill limits and background jobs. Moved from mcp-server.ts (Gorev 16).
import { z } from 'zod'
import { NetProgress, bindLifecycleAbort } from '../mcp-guards.js'
import { describeGameEvent } from '../plugin-mode.js'
import { envInt } from './util.js'
import type { BackgroundJob, JobState } from './job-types.js'
import type { McpContext } from './context.js'

export function createBackgroundJobs(ctx: McpContext) {
  const maxBatchSteps = ctx.fastMode ? 4 : 8
  const fastBatchBudgetMs = 20_000
  const skillDeadlineMs = envInt('MCP_ACTION_DEADLINE_MS', ctx.fastMode ? 18_000 : 25_000, 250, 29_000)
  const skillCallSchema = z.object({ skillId: z.string().min(1), params: z.record(z.string(), z.unknown()).default({}) })
  const runSkillInputSchema = z.object({
    skillId: z.string().min(1).optional(),
    params: z.record(z.string(), z.unknown()).default({}),
    steps: z.array(skillCallSchema).min(1).max(maxBatchSteps).optional(),
    stopOnFailure: z.boolean().default(true),
    background: z.boolean().optional().describe('Run a single skill as a background job: returns at once, then repeats bounded legs while the skill reports *_PROGRESS (travel, search, branch mining, exploration, escape_to_surface, pillar_up). Watch quick_status.job; any new run_skill, cancel_action, a reflex or death stops it.'),
    maxJobSec: z.number().int().min(10).max(600).optional().describe('Background job wall-clock budget, default 180s.')
  })

  const jobView = (): Record<string, unknown> | undefined => {
    const job = ctx.backgroundJob
    if (!job) return undefined
    if (job.state !== 'running' && job.endedAt && Date.now() - job.endedAt > 10 * 60_000) return undefined
    return {
      id: job.id, skill: job.skillId, state: job.state, legs: job.legs,
      elapsedSec: Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000),
      ...(job.last ? { last: `${job.last.code}: ${job.last.message.slice(0, 160)}` } : {}),
      ...(job.stopReason ? { stopReason: job.stopReason } : {})
    }
  }
  // Climbing skills: legs are capped inside the action deadline and the job needs net height gain.
  const climbSkills = new Set(['navigation.escape_to_surface', 'navigation.pillar_up', 'navigation.hand_stair_up'])
  const jobContinues = (skillId: string, result: { ok: boolean; code: string }, legs: number): boolean =>
    (result.ok && /_PROGRESS$/.test(result.code) && result.code !== 'SMELT_IN_PROGRESS' && result.code !== 'BREW_IN_PROGRESS')
    // Climb skills report partial vertical gain as ok:false *_PROGRESS; keep climbing in the background.
    || result.code === 'ESCAPE_PROGRESS' || result.code === 'PILLAR_PROGRESS'
    // escape_to_surface returns OK on any higher ledge; in the background keep going until open sky.
    || (skillId === 'navigation.escape_to_surface' && result.ok && legs < 12 && Number((ctx.rawBody.quickStatus() as any).skyLight ?? 15) < 10)
    || (skillId === 'resource.search_animals' && result.code === 'NOT_FOUND' && legs < 8)
  const stopBackgroundJob = async (reason: string, state: JobState = 'cancelled'): Promise<void> => {
    const job = ctx.backgroundJob
    if (!job || job.state !== 'running') return
    job.state = state
    job.stopReason = reason
    job.controller?.abort(new Error(`MCP_JOB_STOPPED: ${reason}`))
    // Gorev 20 A26(3): a job that died with an error must not make the next run_skill throw.
    await Promise.race([job.finished.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 4_000))])
  }
  // Gorev 5 (P1 devir): tell the supervisor when a job ends so it wakes the model without
  // polling (it also polls /status every 5 s and drops a duplicate wake within 15 s).
  // A superseded/cancelled job (new run_skill, cancel_action, /cancel) or a death/reconnect
  // (own events) is not pushed.
  const pushJobEnd = (job: BackgroundJob): void => {
    const failedStates: JobState[] = ['failed', 'timeout', 'preempted']
    if (job.state !== 'done' && !failedStates.includes(job.state)) return
    const ok = job.state === 'done'
    const code = job.state === 'timeout' ? 'JOB_TIMEOUT' : job.last?.code ?? (ok ? 'OK' : 'JOB_FAILED')
    const seconds = Math.round(((job.endedAt ?? Date.now()) - job.startedAt) / 1000)
    ctx.eventPusher.push({
      kind: ok ? 'job_done' : 'job_failed',
      user: ctx.rawBody.username() ?? 'bot',
      text: `İş bitti: ${job.skillId} (~${seconds} sn) sonuç: ${ok ? 'ok' : 'BAŞARISIZ'} ${code}`,
      priority: 'next',
      data: { jobId: job.id, skillId: job.skillId, ok, code, state: job.state, legs: job.legs, seconds, ...(job.last && !ok ? { message: job.last.message.slice(0, 200) } : {}) }
    }, { rateKey: job.id })
    if (ctx.pluginQueue) {
      const data = { jobId: job.id, skillId: job.skillId, ok, code, state: job.state, legs: job.legs, seconds, ...(job.last && !ok ? { message: job.last.message.slice(0, 200) } : {}) }
      ctx.pluginQueue.push({ source: 'game', kind: ok ? 'job_done' : 'job_failed', user: ctx.rawBody.username() ?? 'bot', text: describeGameEvent(ok ? 'job_done' : 'job_failed', '', data), priority: 'next', verifiedFriend: false, data })
    }
  }
  // P10: cancelCurrentAction does not interrupt a dig in progress, so a primitive of an aborted leg
  // can outlive its job by ~20 s; a skill started meanwhile fails ACTION_IN_PROGRESS (loop 1: both
  // hand_stair_up jobs after a timed-out escape_to_surface failed STAIR_STEP_FAILED this way). Wait for
  // such a leftover, bounded. Not while a skill or a reflex owns the body.
  const settleLeftoverPrimitive = async (maxMs: number, stop: () => boolean = () => false): Promise<number> => {
    if (!ctx.rawBody.currentPrimitive() || ctx.runningSkillIds.size > 0 || ctx.reflexSupervisorRunning) return 0
    const started = Date.now()
    try { await ctx.body.cancelCurrentAction('leftover primitive before a new skill') } catch { /* not connected */ }
    while (ctx.rawBody.currentPrimitive() && Date.now() - started < maxMs && !stop() && ctx.runningSkillIds.size === 0 && !ctx.reflexSupervisorRunning) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const waited = Date.now() - started
    console.error(`[mcp-job] leftover primitive wait ${waited}ms ${ctx.rawBody.currentPrimitive() ? 'still active' : 'settled'}`)
    return waited
  }
  const startBackgroundJob = (skillId: string, params: Record<string, unknown>, maxMs: number): BackgroundJob => {
    // Gorev 20 A38(2): one job at a time. Two run_skill calls that both waited (stop, setback hold) used to start two
    // jobs; the first was overwritten here and kept opening legs until maxMs, out of reach of cancel_action.
    const previous = ctx.backgroundJob
    if (previous?.state === 'running') {
      previous.state = 'cancelled'
      previous.stopReason = 'superseded by a new background job'
      previous.controller?.abort(new Error('MCP_JOB_STOPPED: superseded by a new background job'))
    }
    const job = { id: `job-${Date.now().toString(36)}`, skillId, params, state: 'running', startedAt: Date.now(), maxMs, legs: 0 } as BackgroundJob
    // Climb legs (one stair step or hand dig can take 5-8s) must end inside the action deadline with
    // *_PROGRESS, not ACTION_TIMEOUT: an explicit timeBudgetMs from the planner (22000/28000) is cut too,
    // not only the default (Gorev 4: 13 ACTION_TIMEOUT legs at the 16.8s cap).
    const budgetKey = skillId === 'navigation.pillar_up' ? 'timeoutMs' : 'timeBudgetMs'
    const legParams = climbSkills.has(skillId)
      ? { ...params, [budgetKey]: Math.max(5_000, Math.min(Number(params[budgetKey] ?? Infinity), skillDeadlineMs - 8_000)) }
      : params
    job.finished = (async () => {
      // Gorev 20 A26(3): quickStatus throws while disconnected (between legs); the job used to stay 'running' forever
      // with an unhandled rejection, which also stopped housekeeping and made the next stop throw.
      try {
        const startLife = ctx.rawBody.quickStatus()
        const netProgress = climbSkills.has(skillId) ? new NetProgress(startLife.position.y) : undefined
        while (job.state === 'running') {
          if (ctx.stopping) { job.state = 'cancelled'; job.stopReason = 'server shutting down'; break }
          if (Date.now() - job.startedAt >= maxMs) { job.state = 'timeout'; break }
          // Let a running reflex (eating, retreat) finish before the next leg.
          while (ctx.reflexSupervisorRunning && job.state === 'running') await new Promise((resolve) => setTimeout(resolve, 250))
          if (job.state !== 'running') break
          await settleLeftoverPrimitive(20_000, () => job.state !== 'running' || ctx.stopping)
          if (job.state !== 'running') break
          const life = ctx.rawBody.quickStatus()
          if (life.deathSequence !== startLife.deathSequence || life.sessionInstanceId !== startLife.sessionInstanceId || life.lifeState !== 'alive') {
            job.state = 'interrupted'; job.stopReason = 'death, respawn or reconnect'; break
          }
          const controller = new AbortController()
          job.controller = controller
          ctx.activeMcpControllers.add(controller)
          const offLifecycle = bindLifecycleAbort(ctx.rawBody, controller)
          const timer = setTimeout(() => controller.abort(new Error(`MCP_ACTION_TIMEOUT after ${skillDeadlineMs}ms`)), skillDeadlineMs)
          try {
            const executed = await ctx.executeSkill(skillId, legParams, controller.signal)
            job.legs++
            job.last = { ok: executed.result.ok, code: executed.result.code, message: executed.result.message }
            const reason = String((controller.signal.reason as Error | undefined)?.message ?? '')
            // Gorev 7 (SONRAYA §0): setback storm guard ended the job; report it through the normal job-end path.
            if (controller.signal.aborted && /^MCP_SETBACK_STORM: /.test(reason)) {
              job.state = 'failed'
              job.last = { ok: false, code: 'SETBACK_STORM', message: reason.replace(/^MCP_SETBACK_STORM: /, '').slice(0, 600) }
              job.stopReason = 'setback storm'
              break
            }
            if (job.state !== 'running' || ctx.stopping) break
            // A defend kill is short: resume the job after it instead of dropping it.
            if (controller.signal.aborted && /REFLEX_PREEMPTED: defend:/.test(reason) && (job.defendResumes = (job.defendResumes ?? 0) + 1) <= 6) continue
            if (controller.signal.aborted && /REFLEX/.test(reason)) { job.state = 'preempted'; job.stopReason = reason.slice(0, 160); break }
            if (controller.signal.aborted && /LIFECYCLE/.test(reason)) { job.state = 'interrupted'; job.stopReason = reason.slice(0, 160); break }
            if (netProgress) {
              const advanced = (executed.result.evidence as Record<string, unknown> | undefined)?.advanced === true
              const keepGoing = netProgress.record(ctx.rawBody.quickStatus().position.y, advanced)
              if (!keepGoing && jobContinues(skillId, executed.result, job.legs)) {
                job.state = 'failed'
                job.last = { ok: false, code: 'ESCAPE_NO_NET_PROGRESS', message: `${netProgress.idleLegs} legs without net height gain (best y ${netProgress.best.toFixed(1)}); last leg ${executed.result.code}. Change the method: another direction, navigation.hand_stair_up, or a different exit.` }
                job.stopReason = 'no net vertical progress'
                break
              }
              // A failed stair step after real gains in this job is replanned by the next leg from the new spot.
              if (keepGoing && !executed.result.ok && executed.result.retryable && /^STAIR_/.test(executed.result.code) && netProgress.best > startLife.position.y + 0.5) continue
            }
            if (!jobContinues(skillId, executed.result, job.legs)) { job.state = executed.result.ok ? 'done' : 'failed'; break }
          } catch (error) {
            job.last = { ok: false, code: 'JOB_ERROR', message: error instanceof Error ? error.message : String(error) }
            job.state = 'failed'
          } finally {
            clearTimeout(timer)
            ctx.activeMcpControllers.delete(controller)
            offLifecycle()
            job.controller = undefined
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (job.state === 'running') { job.state = 'interrupted'; job.stopReason = `job error: ${message}`.slice(0, 160) }
        job.last ??= { ok: false, code: 'JOB_ERROR', message: message.slice(0, 600) }
      } finally {
        job.endedAt = Date.now()
        console.error(`[mcp-job] ${job.id} ${skillId} ${job.state} legs=${job.legs} last=${job.last?.code ?? '-'}`)
        try { pushJobEnd(job) } catch (error) { console.error(`[mcp-job] ${job.id} end push failed: ${error instanceof Error ? error.message : String(error)}`) }
      }
    })()
    ctx.backgroundJob = job
    return job
  }
  return { climbSkills, fastBatchBudgetMs, jobView, maxBatchSteps, runSkillInputSchema, settleLeftoverPrimitive, skillCallSchema, skillDeadlineMs, startBackgroundJob, stopBackgroundJob }
}
