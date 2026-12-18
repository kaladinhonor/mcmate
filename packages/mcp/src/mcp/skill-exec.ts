// executeSkill (guards, deadline, failure ledger) and recovery guidance. Moved from mcp-server.ts (Gorev 16).
import { autoLocationsFor } from '../auto-locations.js'
import { ledgerShouldRemember } from '../mcp-guards.js'
import { slimRunSkill } from '../tool-output.js'
import { skillIdToolHints, canonicalizeSkillCall, clampNumericParams, schemaNumberDefault } from '../skill-compat.js'
import { resolveBareSkillId as resolveBareSkillIdIn } from '../run-skill-calls.js'
import type { McpContext } from './context.js'

export function createSkillExecutor(ctx: McpContext) {
  // A bare or mis-namespaced id ("collect_dropped_items", "mining.mine_block")
  // resolves to the unique registered skill with the same final segment.
  // The rule itself is shared with the permission locks (run-skill-calls.ts).
  const resolveBareSkillId = (requested: string): string =>
    ctx.registry.has(requested) ? requested : resolveBareSkillIdIn(requested, ctx.registry.list().map((skill) => skill.id))

  // Skills that take the bot far from base or deep underground; refused at or below this health
  // Empty animal searches in the last Minecraft day (20 min); after 3 the search is refused until one succeeds or the day passes
  const animalSearchMisses: number[] = []
  const animalSearchWindowMs = 20 * 60_000
  const lowHealthRiskySkills: Record<string, number> = {
    'exploration.explore': 10,
    'navigation.descend_stairs': 10,
    'storage.ensure_inventory_stock': 8,
    'resource.branch_mine': 8
  }
  const executeSkill = async (skillId: string, params: Record<string, unknown>, signal?: AbortSignal) => {
    const originalSkillId = skillId
    skillId = resolveBareSkillId(skillId)
    const compatibility = canonicalizeSkillCall(skillId, params)
    if (skillId !== originalSkillId) {
      compatibility.normalized = true
      compatibility.changes.unshift(`skill id ${originalSkillId} -> ${skillId}`)
    }
    const requestedSkillId = originalSkillId
    skillId = compatibility.skillId
    params = (compatibility.params && typeof compatibility.params === 'object' && !Array.isArray(compatibility.params))
      ? compatibility.params as Record<string, unknown>
      : params
    if (ctx.registry.has(skillId)) {
      params = { ...params }
      const before = compatibility.changes.length
      clampNumericParams(ctx.registry.get(skillId).params, params, compatibility.changes)
      // Internal time budgets beyond the MCP hard deadline only end in an
      // ACTION_TIMEOUT with no result; keep them inside the deadline.
      if (ctx.skillDeadlineMs >= 5_000) {
        // Schema defaults count too: a skill whose default wait is longer than
        // the deadline would otherwise always be aborted without a result.
        // Climb skills finish a started step (5-8s) after their budget check: give them a 4s margin.
        const ceiling = ctx.skillDeadlineMs - (ctx.climbSkills.has(skillId) ? 4_000 : 1_200)
        for (const key of ['timeBudgetMs', 'timeoutMs', 'portalTimeoutMs', 'timeoutPerLegMs']) {
          const value = params[key] ?? schemaNumberDefault(ctx.registry.get(skillId).params, key)
          if (typeof value === 'number' && value > ceiling) {
            params[key] = ceiling
            compatibility.changes.push(`capped ${key} ${value} -> ${ceiling} (hard deadline)`)
          }
        }
        clampNumericParams(ctx.registry.get(skillId).params, params, compatibility.changes)
      }
      if (compatibility.changes.length > before) compatibility.normalized = true
    }
    // Unknown skill ids are intentionally handled by SkillRunner as a
    // structured UNKNOWN_SKILL result. Telemetry must not turn that normal
    // planner/client mistake into an exception before the runner sees it.
    const skillVersion = ctx.registry.has(skillId) ? ctx.registry.get(skillId).version : 0
    const beforeStatus = ctx.rawBody.quickStatus()
    const beforeFailureKey = ctx.failureKey(skillId, params, beforeStatus)
    const previousFailure = ctx.failureLedger.shouldBlock(beforeFailureKey)
    let postObservation: Awaited<ReturnType<typeof ctx.body.observe>> | undefined
    if (previousFailure) {
      const at = Date.now()
      postObservation = await ctx.body.observe()
      ctx.world.ingestObservation(postObservation)
      const result = {
        ok: false,
        code: 'REPEATED_FAILED_ATTEMPT',
        message: `Blocked repeated ${skillId} call after ${previousFailure.count} unchanged-environment failures; choose a different skill/route or change the environment first`,
        startedAt: at,
        endedAt: at,
        evidence: {
          repeatedFailureCount: previousFailure.count,
          previousCode: previousFailure.lastCode,
          previousMessage: previousFailure.lastMessage,
          blockedWithoutExecution: true,
          ...(compatibility.normalized ? {
            compatibility: {
              requestedSkillId,
              canonicalSkillId: skillId,
              changes: compatibility.changes
            }
          } : {})
        },
        retryable: true
      }
      ctx.memory.recordSkillRun({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, skillId, skillVersion, params, result, at: Date.now() })
      return {
        requestedSkillId,
        skillId,
        skillVersion,
        params,
        result,
        stats: ctx.memory.skillStats(skillId, skillVersion),
        postObservation,
        failureMemory: { count: previousFailure.count, blocked: true, environmentUnchanged: true }
      }
    }

    if (skillId === 'resource.search_animals') {
      const now = Date.now()
      while (animalSearchMisses.length && now - animalSearchMisses[0]! > animalSearchWindowMs) animalSearchMisses.shift()
      if (animalSearchMisses.length >= 3) {
        const waitMin = Math.ceil((animalSearchWindowMs - (now - animalSearchMisses[0]!)) / 60_000)
        const result = {
          ok: false,
          code: 'SEARCH_EXHAUSTED',
          message: `${animalSearchMisses.length} animal searches found nothing in the last 20 min; animals are scarce here. Use utility.fish at known water (fishing has worked) or farm wheat instead. Search allowed again in ~${waitMin} min.`,
          startedAt: now,
          endedAt: now,
          evidence: { misses: animalSearchMisses.length, retryInMin: waitMin, blockedWithoutExecution: true },
          retryable: true
        }
        return { requestedSkillId, skillId, skillVersion, params, result, stats: ctx.memory.skillStats(skillId, skillVersion) }
      }
    }
    // Low health: refuse long/far skills that walked the bot to its death (explore -> ocean, stock run 40 blocks at hp 2.5, stairs at hp 6)
    const lowHealthLimit = lowHealthRiskySkills[skillId]
    if (lowHealthLimit !== undefined && typeof beforeStatus.health === 'number' && beforeStatus.health <= lowHealthLimit) {
      const at = Date.now()
      const foodHint = beforeStatus.safeFoodCount > 0
        ? 'eat now (survival.eat) and wait for regeneration (food >= 18 regenerates)'
        : 'get food close by first (allowed at low health): resource.search_animals then resource.hunt_food in daylight, utility.fish at nearby water, or storage.withdraw from a known nearby chest (see quick_status advice); then survival.eat to food >= 18'
      const result = {
        ok: false,
        code: 'LOW_HEALTH',
        message: `Health ${beforeStatus.health.toFixed(1)} <= ${lowHealthLimit}: ${skillId} is a long/far task and too risky now. Recover first: ${foodHint}. Stay near base/shelter until health > ${lowHealthLimit}.`,
        startedAt: at,
        endedAt: at,
        evidence: { health: beforeStatus.health, food: beforeStatus.food, safeFoodCount: beforeStatus.safeFoodCount, limit: lowHealthLimit, blockedWithoutExecution: true },
        retryable: true
      }
      console.error(`[mcp-reflex] low_health_block ${skillId} hp=${beforeStatus.health}`)
      return { requestedSkillId, skillId, skillVersion, params, result, stats: ctx.memory.skillStats(skillId, skillVersion) }
    }

    ctx.runningSkillIds.set(skillId, (ctx.runningSkillIds.get(skillId) ?? 0) + 1)
    let result: Awaited<ReturnType<typeof ctx.runner.run>>
    try {
      result = await ctx.runner.run(skillId, params, {
        signal,
        onAfterObservation: (observation) => { postObservation = observation }
      })
    } finally {
      const left = (ctx.runningSkillIds.get(skillId) ?? 1) - 1
      if (left > 0) ctx.runningSkillIds.set(skillId, left)
      else ctx.runningSkillIds.delete(skillId)
    }
    // Gorev 20 A9: points of interest a skill discovered (portal, village, chest) are saved after the skill, not only
    // on the next observe_summary/recent_events.
    try { for (const poi of ctx.world.drainDirtyPois()) ctx.memory.upsertPoi(poi) } catch (error) { console.error(`[mcp-poi] ${skillId}: ${error instanceof Error ? error.message : String(error)}`) }
    if (skillId === 'resource.search_animals') {
      if (result.code === 'NOT_FOUND') animalSearchMisses.push(Date.now())
      else if (result.code === 'FOUND') animalSearchMisses.length = 0
    }
    if (compatibility.normalized) {
      result.evidence = {
        ...result.evidence,
        compatibility: {
          requestedSkillId,
          canonicalSkillId: skillId,
          changes: compatibility.changes
        }
      }
    }
    const toolHint = skillIdToolHints[requestedSkillId]
    if (result.code === 'UNKNOWN_SKILL' && toolHint) {
      result.evidence = {
        ...result.evidence,
        recommendedTool: toolHint,
        note: `${requestedSkillId} is an MCP tool, not a run_skill skill id.`
      }
    }
    if (result.code === 'INVALID_SKILL_INPUT' && ctx.registry.has(skillId)) {
      result.evidence = {
        ...result.evidence,
        expectedParamsSchema: ctx.skillParamSchema(skillId, skillVersion),
        correction: skillId === 'navigation.pillar_up' && Number(params.rise) > 12
          ? 'Use rise<=12 per call; after the verified postStatus returns, call pillar_up again if more vertical progress is still required.'
          : undefined
      }
    }
    const afterStatus = ctx.rawBody.quickStatus()
    const afterFailureKey = ctx.failureKey(skillId, params, afterStatus)
    let failureMemory: { count: number; blocked: boolean; environmentUnchanged: boolean } | undefined
    if (result.ok) {
      ctx.failureLedger.delete(beforeFailureKey)
      ctx.failureLedger.delete(afterFailureKey)
    } else if (ledgerShouldRemember(result)) {
      const remembered = ctx.failureLedger.remember(afterFailureKey, result)
      result.evidence = { ...result.evidence, repeatedFailureCount: remembered.count }
      failureMemory = {
        count: remembered.count,
        blocked: false,
        environmentUnchanged: beforeFailureKey === afterFailureKey
      }
    }
    if (result.ok) {
      // A03-9: house/bed/shelter/kept table/own furnace/own chest go to the location memory automatically.
      try {
        const autoDimension = afterStatus.dimension
        // Gorev 20 A29(1a): one primary-key lookup instead of reading up to 200k owned blocks per check.
        const saved = autoLocationsFor(skillId, params, result, afterStatus.position, (name, at) =>
          ctx.memory.isOwnedBlock(autoDimension, at.x, at.y, at.z, name))
          .map((location) => ctx.memory.markLocation({ ...location, dimension: autoDimension }).name)
        if (saved.length) result.evidence = { ...result.evidence, autoLocations: saved }
      } catch (error) {
        console.error(`[mcp-auto-location] ${skillId}: ${error instanceof Error ? error.message : String(error)}`)
      }
    }
    ctx.memory.recordSkillRun({ id: `${Date.now()}-${Math.random().toString(36).slice(2)}`, skillId, skillVersion, params, result, at: Date.now() })
    return { requestedSkillId, skillId, skillVersion, params, result, stats: ctx.memory.skillStats(skillId, skillVersion), postObservation, failureMemory }
  }

  const recoveryGuidance = (
    skillId: string,
    params: Record<string, unknown>,
    result: { ok?: boolean; code?: string; message?: string },
    postStatus: ReturnType<typeof ctx.rawBody.quickStatus> | undefined,
    failureMemory?: { count: number; blocked: boolean; environmentUnchanged: boolean }
  ): Record<string, unknown> | undefined => {
    if (result.ok || !postStatus) return undefined
    const guidance: Record<string, unknown> = {}
    if (failureMemory) {
      guidance.failureMemory = {
        ...failureMemory,
        recommendation: failureMemory.blocked || failureMemory.count >= 2
          ? 'Do not repeat the same call in the same local environment. Select an alternative skill/route or deliberately change the environment.'
          : 'Retry only if the failure was plausibly transient; otherwise prefer an alternative on the next attempt.'
      }
    }
    const targetY = typeof params.y === 'number' ? params.y : undefined
    const upwardTarget = targetY != null && targetY > postStatus.position.y + 0.75
    const genericUpwardAttempt = upwardTarget && [
      'movement.goto', 'navigation.goto_adaptive', 'navigation.parkour_to', 'building.place_block'
    ].includes(skillId)
    const genericSurfaceAttempt = skillId === 'survival.escape_danger' && params.mode === 'surface'
    if (!genericUpwardAttempt && !genericSurfaceAttempt) return Object.keys(guidance).length ? guidance : undefined

    const options = postStatus.mobility?.upwardOptions ?? []
    if (!options.length) return Object.keys(guidance).length ? guidance : undefined
    guidance.upwardRecovery = {
      reason: postStatus.mobility.canPillarUp
        ? 'This upward attempt failed while a direct scaffold/pillar climb is physically available.'
        : 'This upward attempt failed; use the dedicated bounded self-rescue behavior instead of repeating generic movement/placement.',
      recommendedSkills: options,
      verticalClearanceUp: postStatus.mobility.verticalClearanceUp,
      scaffoldItems: postStatus.mobility.scaffoldItems,
      avoidRepeatingGenericAttempt: true
    }
    return guidance
  }

  // P10: run_skill result without stats/timestamps, postStatus as changes since the last status.
  const runSkillView = (value: Record<string, unknown>): Record<string, unknown> => {
    if (!ctx.slimOutput) return value
    const out = slimRunSkill(value)
    if (out.postStatus && typeof out.postStatus === 'object') out.postStatus = ctx.statusDelta.post(out.postStatus as Record<string, unknown>)
    return out
  }
  return { executeSkill, recoveryGuidance, runSkillView }
}
