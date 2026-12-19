// Reflex supervisor: housekeeping (idle guard, junk, armor), defend, respawn shelter, player threat and the
// reflex tick. Moved from mcp-server.ts (Gorev 16).
import { evaluateQuickReflex, stalemateIgnoreBeyond, evaluateRespawnThreat, caveSpiderAbortHealth, defaultReflexPolicy, defendableHostiles } from '../reflexes.js'
import { junkPlan } from '../junk-policy.js'
import { type ReflexBackoffEntry, nextReflexBackoff } from '../mcp-guards.js'
import { logEvent } from '../mcp-log.js'
import { armorSafeNow, planArmorUpgrades } from '../armor-auto.js'
import { loginQuietWaterBreak } from '../login-quiet.js'
import { envInt, envBool } from './util.js'
import { reportReflex } from '../reflex-reports.js'
import { fairReflexView } from '../fairplay.js'
import type { McpContext } from './context.js'

/** Gorev 20 C18: a player threat counts as priority 95; air (100), lava (99), a primed creeper (98) and fire (96) come first. */
export const PLAYER_THREAT_PRIORITY = 95
/** Gorev 20 C18: a running player flee/defend is cut for lava (99) or critical air (100). */
export const VITAL_HAZARD_PRIORITY = 99
/** Gorev 20 C18: old order (player threat first, flee/defend not cut by lava/air): MCAI_REFLEX_ORDER_LEGACY=1. */
export function reflexOrderLegacy(): boolean {
  return process.env.MCAI_REFLEX_ORDER_LEGACY === '1'
}
/** Gorev 20 A26(2): old busy check (only the current primitive): MCAI_REFLEX_BUSY_LEGACY=1. */
export function reflexBusyLegacy(): boolean {
  return process.env.MCAI_REFLEX_BUSY_LEGACY === '1'
}
/** Gorev 20 C18: the vital hazard (lava, critical air) in the live state, if any. */
function vitalHazard(ctx: McpContext): string | undefined {
  try {
    const decision = evaluateQuickReflex(ctx.rawBody.quickStatus())
    return decision.priority >= VITAL_HAZARD_PRIORITY ? decision.reason : undefined
  } catch {
    return undefined
  }
}

export function createReflexHelpers(ctx: McpContext) {
  const nightShelterIntervalMs = envInt('MCP_NIGHT_SHELTER_INTERVAL_MS', 180_000, 10_000, 3_600_000)
  // Per-reflex-type backoff: a reflex whose action keeps failing, or keeps
  // "succeeding" while its trigger persists (e.g. a stale air reading), must
  // not fire every 2s for hours or starve the planner's own actions.
  const reflexBackoff = new Map<string, ReflexBackoffEntry>()
  // Defend-reflex targets that could not be killed (unreachable behind a
  // wall, across water) are left alone for a minute instead of re-chased.
  const defendSkip = new Map<number, number>()
  // Low-health retreat stalemate: a hurt bot without food cannot heal, so
  // hiding from the same mob again and again only starves the planner (a
  // witch near the base preempted every food search for over an hour). After
  // a few retreats from one mob that mob is ignored for a while unless it is
  // right on top of the player, and the planner gets its turn.
  const retreatLog = new Map<number, number[]>()
  const retreatSkip = new Map<number, number>()
  const retreatStalemateCount = 3
  const retreatStalemateWindowMs = 5 * 60_000
  const retreatSkipMs = 5 * 60_000
  const retreatSkipIds = (): Set<number> => {
    const at = Date.now()
    for (const [id, until] of retreatSkip) if (until <= at) retreatSkip.delete(id)
    return new Set(retreatSkip.keys())
  }
  const defendSkipIds = (): Set<number> => {
    const at = Date.now()
    for (const [id, until] of defendSkip) if (until <= at) defendSkip.delete(id)
    return new Set(defendSkip.keys())
  }
  // Skills currently executing through run_skill/jobs; the defend reflex must
  // not interrupt deliberate fights, flights or a zombie cure.
  const runningSkillIds = new Map<string, number>()
  const defendSuppressedBy = (): string | undefined => {
    for (const id of runningSkillIds.keys()) {
      if (/^combat\.|elytra|villager\.cure_zombie|survival\.escape_danger|survival\.build_emergency_shelter/.test(id)) return id
    }
    return undefined
  }
  // Housekeeping while no client drives the bot. The AI session can stop for
  // good (network drop, quota, crash); a player left standing outside at
  // night is phantom/zombie food, so after a quiet period it digs in once.
  const idleGuardMs = envInt('MCP_IDLE_GUARD_MS', 300_000, 0, 3_600_000)
  let idleGuardKey: string | undefined
  let idleGuardRetryAt = 0
  let lastDiscard: { at: number; position: { x: number; y: number; z: number } } | undefined
  const autoArmor = envBool('AUTO_ARMOR', true)
  // Pause between two armor pieces (strict: never faster than 1.5 s).
  const armorStepMs = Math.max(ctx.serverProfile.strict ? 1_500 : 600, envInt('AUTO_ARMOR_STEP_MS', ctx.serverProfile.strict ? 2_000 : 800, 300, 60_000))
  let nextArmorCheckAt = 0
  const cellKey = (status: ReturnType<typeof ctx.rawBody.quickStatus>): string =>
    `${status.deathSequence}:${Math.floor(status.position.x)},${Math.floor(status.position.y)},${Math.floor(status.position.z)}`
  const housekeeping = async (status: ReturnType<typeof ctx.rawBody.quickStatus>): Promise<void> => {
    if (runningSkillIds.size > 0 || status.activeAction || ctx.backgroundJob?.state === 'running' || status.lifeState !== 'alive') return
    const at = Date.now()
    const exposed = status.skyLight > 0 || status.nearby.visibleHostiles.some((entity) => entity.distance <= 16)
    if (idleGuardMs > 0 && at - ctx.lastClientActivityAt >= idleGuardMs && status.nightPrepRecommended && exposed
      && !status.inWater && !status.inLava && status.dimension.includes('overworld')
      && idleGuardKey !== cellKey(status) && at >= idleGuardRetryAt) {
      const idleSec = Math.round((at - ctx.lastClientActivityAt) / 1000)
      ctx.reflexSupervisorRunning = true
      try {
        const result = await ctx.runner.run('survival.build_emergency_shelter', { mode: 'auto', preferDoor: true })
        const after = ctx.rawBody.quickStatus()
        if (result.ok) idleGuardKey = cellKey(after)
        else idleGuardRetryAt = Date.now() + 120_000
        ctx.reflexSupervisorState = { ...ctx.reflexSupervisorState, lastActionAt: at, lastResult: { ok: result.ok, code: result.code, message: `idle guard: ${result.message}` } }
        console.error(`[mcp-reflex] idle_guard idleSec=${idleSec} result=${result.code}${result.ok ? '' : ` ${JSON.stringify({ pos: after.position, below: after.localBlocks.below, ev: result.evidence }).slice(0, 300)}`}`)
        reportReflex({ type: 'idle_guard', reason: `idle ${idleSec}s at night`, ok: result.ok, code: result.code, skillId: 'survival.build_emergency_shelter' })
      } catch (error) {
        idleGuardRetryAt = Date.now() + 120_000
        console.error(`[mcp-reflex] ERROR idle_guard ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        ctx.reflexSupervisorRunning = false
      }
      return
    }
    // A full inventory silently loses every pickup (meat, ore, the bed); drop
    // plain junk before that happens.
    // Walking back over the drops picks them up again; never throw twice at
    // the same spot within ten minutes (that is a pickup loop, not progress).
    const discardAllowed = !lastDiscard || (at - lastDiscard.at >= 60_000
      && (at - lastDiscard.at >= 600_000 || Math.hypot(status.position.x - lastDiscard.position.x, status.position.y - lastDiscard.position.y, status.position.z - lastDiscard.position.z) >= 8))
    if (status.inventorySlotsUsed >= 35 && discardAllowed && junkPlan(status.inventory).length > 0) {
      lastDiscard = { at, position: { ...status.position } }
      ctx.reflexSupervisorRunning = true
      try {
        const result = await ctx.runner.run('storage.discard_junk', {})
        ctx.reflexSupervisorState = { ...ctx.reflexSupervisorState, lastActionAt: at, lastResult: { ok: result.ok, code: result.code, message: `auto discard: ${result.message}` } }
        console.error(`[mcp-reflex] discard_junk slots=${status.inventorySlotsUsed} result=${result.code} ${result.message.slice(0, 160)}`)
      } catch (error) {
        console.error(`[mcp-reflex] ERROR discard_junk ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        ctx.reflexSupervisorRunning = false
      }
      return
    }
    // A9: wear better armor, one piece per pass with a pause between pieces,
    // only out of combat (no burst of inventory clicks next to a fight).
    if (autoArmor && at >= nextArmorCheckAt) {
      nextArmorCheckAt = at + armorStepMs
      const hostiles = [...status.nearby.visibleHostiles, ...status.nearby.trackedHostiles]
      const safe = armorSafeNow({
        lifeState: status.lifeState, activeAction: status.activeAction, inWater: status.inWater, inLava: status.inLava,
        hostilesWithin: (radius) => hostiles.filter((entity) => entity.distance <= radius).length,
        msSinceDamage: ctx.rawBody.lastDamageAt() ? at - ctx.rawBody.lastDamageAt() : Number.POSITIVE_INFINITY,
        playerThreat: Boolean(ctx.selfDefense.recentAttacker()),
        loginQuiet: ctx.rawBody.loginQuietRemainingMs() > 0
      })
      const step = safe ? planArmorUpgrades(ctx.rawBody.armorInventory(), ctx.rawBody.wornArmor())[0] : undefined
      if (!step) return
      ctx.reflexSupervisorRunning = true
      try {
        const result = await ctx.body.executePrimitive({ type: 'equip', item: step.item, destination: step.destination })
        if (!result.ok) nextArmorCheckAt = Date.now() + 60_000
        ctx.rawBody.emitSystemEvent('auto_armor', step.item, { destination: step.destination, ok: result.ok, code: result.code })
        console.error(`[mcp-reflex] auto_armor ${step.item}->${step.destination} result=${result.code}`)
      } catch (error) {
        nextArmorCheckAt = Date.now() + 60_000
        console.error(`[mcp-reflex] ERROR auto_armor ${error instanceof Error ? error.message : String(error)}`)
      } finally {
        ctx.reflexSupervisorRunning = false
      }
    }
  }
  const runDefend = async (targetId: number, abortBelowHealth?: number, maxChaseDistance?: number) => {
    const controller = new AbortController()
    // The reflex only starts on dry ground, but combat.attack chases the target:
    // a drowned standing in the shallows pulled the player into the water and
    // drowned it. Stop the chase at the water line and leave that target alone.
    const startedDry = !ctx.rawBody.quickStatus().inWater
    let enteredWater = false
    const watch = setInterval(() => {
      try {
        const now = ctx.rawBody.quickStatus()
        if (abortBelowHealth !== undefined && now.health <= abortBelowHealth) controller.abort(new Error('DEFEND_LOW_HEALTH'))
        // Gorev 20 C18: lava or critical air beats the fight; the next tick runs the escape. Old: MCAI_REFLEX_ORDER_LEGACY=1.
        else if (!reflexOrderLegacy() && vitalHazard(ctx)) controller.abort(new Error(`DEFEND_VITAL_HAZARD: ${vitalHazard(ctx)}`))
        else if (startedDry && now.inWater) { enteredWater = true; controller.abort(new Error('DEFEND_ENTERED_WATER')) }
        else if (maxChaseDistance !== undefined) {
          // Self-defense never turns into a chase: stop once the attacker leaves.
          const target = [...now.nearby.visiblePlayers, ...now.nearby.visibleHostiles].find((entity) => entity.id === targetId)
          if (!target || target.distance > maxChaseDistance) controller.abort(new Error('DEFEND_TARGET_LEFT'))
        }
      } catch { /* best effort */ }
    }, 200)
    try {
      const result = await ctx.runner.run('combat.attack', { entityId: targetId, timeoutMs: 10_000 }, { signal: controller.signal })
      if (enteredWater) {
        defendSkip.set(targetId, Date.now() + 60_000)
        try { await ctx.body.cancelCurrentAction('reflex:defend-water') } catch { /* best effort */ }
        const back = await ctx.runner.run('survival.escape_danger', { mode: 'surface' })
        console.error(`[mcp-reflex] defend stopped at water; back to dry ground: ${back.code}`)
        return { ...result, ok: false, code: 'DEFEND_ENTERED_WATER', message: 'Stopped chasing the target into water' }
      }
      return result
    } finally {
      clearInterval(watch)
      try { await ctx.body.cancelCurrentAction('reflex:defend-finished') } catch { /* best effort */ }
    }
  }
  const recordReflexOutcome = (type: string, ok: boolean, at: number): ReflexBackoffEntry => {
    const next = nextReflexBackoff(reflexBackoff.get(type), ok, at)
    reflexBackoff.set(type, next)
    return next
  }
  return { defendSkip, defendSkipIds, defendSuppressedBy, housekeeping, nightShelterIntervalMs, recordReflexOutcome, reflexBackoff, retreatLog, retreatSkip, retreatSkipIds, retreatSkipMs, retreatStalemateCount, retreatStalemateWindowMs, runDefend, runningSkillIds }
}

export function createReflexSupervisor(ctx: McpContext) {
  const reflexSupervisorView = () => ({
    enabled: ctx.reflexSupervisorEnabled,
    active: ctx.reflexSupervisorRunning,
    pollMs: ctx.reflexSupervisorPollMs,
    ...ctx.reflexSupervisorState
  })

  // Spawn camping: hostiles waiting at the respawn point killed the bot again
  // ~10s after each respawn while the planner was still deciding. Wall the
  // player in once per death; fall back to a retreat without blocks.
  const respawnShelterReflex = async (deathSequence: number, threat: { name: string; distance: number }): Promise<void> => {
    ctx.respawnShelterHandledSequence = deathSequence
    ctx.reflexSupervisorRunning = true
    ctx.lastReflexActionAt = Date.now()
    try {
      for (const controller of ctx.activeMcpControllers) {
        controller.abort(new Error(`MCP_REFLEX_PREEMPTED: respawn threat ${threat.name} at ${threat.distance.toFixed(1)}m`))
      }
      await ctx.body.cancelCurrentAction(`reflex:respawn_threat:${threat.name}`)
      const record = (skillId: string, params: Record<string, unknown>, result: Awaited<ReturnType<typeof ctx.runner.run>>) => ctx.memory.recordSkillRun({
        id: `reflex-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        skillId,
        skillVersion: ctx.registry.get(skillId).version,
        params,
        result,
        at: Date.now()
      })
      const shelterParams = { preferDoor: false }
      const shelter = await ctx.runner.run('survival.build_emergency_shelter', shelterParams)
      record('survival.build_emergency_shelter', shelterParams, shelter)
      let fallback: string | undefined
      if (!shelter.ok) {
        const retreatParams = { mode: 'retreat' }
        const retreat = await ctx.runner.run('survival.escape_danger', retreatParams)
        record('survival.escape_danger', retreatParams, retreat)
        fallback = retreat.code
      }
      ctx.reflexSupervisorState = {
        ...ctx.reflexSupervisorState,
        lastActionAt: ctx.lastReflexActionAt,
        lastResult: { ok: shelter.ok, code: shelter.code, message: shelter.message },
        respawnShelter: { deathSequence, threat: `${threat.name}@${threat.distance.toFixed(1)}`, code: shelter.code, fallback, at: Date.now() }
      }
      console.error(`[mcp-reflex] respawn_shelter death=${deathSequence} threat=${threat.name}@${threat.distance.toFixed(1)} result=${shelter.code}${fallback ? ` fallback=${fallback}` : ''}`)
      reportReflex({ type: 'respawn_shelter', reason: `${threat.name} at the respawn point`, ok: shelter.ok, code: fallback ? `${shelter.code}->${fallback}` : shelter.code, priority: 95 })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.reflexSupervisorState = { ...ctx.reflexSupervisorState, lastResult: { ok: false, code: 'SUPERVISOR_ERROR', message } }
      console.error(`[mcp-reflex] ERROR respawn_shelter ${message}`)
    } finally {
      ctx.reflexSupervisorRunning = false
    }
  }

  // PvP server: a player who hits us is answered by running away. Fighting
  // back is a short permit granted only when the escape failed and the
  // attacker (never a friend) is still in melee range.
  let lastPlayerReflexAt = 0
  const playerThreatReflex = async (status: ReturnType<typeof ctx.rawBody.quickStatus>): Promise<boolean | 'cut'> => {
    const hit = ctx.selfDefense.recentAttacker()
    if (!hit || Date.now() - lastPlayerReflexAt < 1_500) return false
    const attacker = status.nearby.visiblePlayers.find((player) => player.name.toLowerCase() === hit.username.toLowerCase())
    const response = ctx.selfDefense.decide(attacker?.distance)
    if (response.action === 'none' || !attacker) return false
    lastPlayerReflexAt = Date.now()
    ctx.reflexSupervisorRunning = true
    // Gorev 20 C18: lava or critical air during the flee/fight cuts it; the same tick then runs the escape.
    let cutByHazard: string | undefined
    const hazardWatch = reflexOrderLegacy() ? undefined : setInterval(() => {
      if (cutByHazard) return
      const hazard = vitalHazard(ctx)
      if (!hazard) return
      cutByHazard = hazard
      void ctx.body.cancelCurrentAction(`reflex:hazard:${hazard}`).catch(() => undefined)
    }, 100)
    try {
      for (const controller of ctx.activeMcpControllers) controller.abort(new Error(`MCP_REFLEX_PREEMPTED: attacked by player ${hit.username}; ${response.action}`))
      await ctx.body.cancelCurrentAction(`reflex:player_${response.action}:${hit.username}`)
      let result: Awaited<ReturnType<typeof ctx.runner.run>>
      if (response.action === 'flee') {
        ctx.rawBody.openSprintWindow(15_000)
        result = await ctx.body.executePrimitive({ type: 'flee', from: [attacker.position], distance: 24, timeoutMs: 12_000 })
        const after = ctx.rawBody.quickStatus().nearby.visiblePlayers.find((player) => player.name.toLowerCase() === hit.username.toLowerCase())
        ctx.selfDefense.recordFleeResult(hit.username, result.ok, after !== undefined && after.distance <= 3.5)
      } else {
        ctx.selfDefense.grantFight(hit.username)
        try {
          result = await ctx.runDefend(attacker.id, undefined, 4.5)
        } finally {
          ctx.selfDefense.revoke(hit.username)
        }
      }
      ctx.rawBody.emitSystemEvent('player_threat_response', hit.username, { action: response.action, reason: response.reason, code: result.code, health: ctx.rawBody.quickStatus().health })
      ctx.reflexSupervisorState = { ...ctx.reflexSupervisorState, lastActionAt: Date.now(), lastResult: { ok: result.ok, code: result.code, message: `player ${response.action}: ${response.reason}` } }
      console.error(`[mcp-reflex] player_${response.action} attacker=${hit.username} result=${result.code}`)
      reportReflex({ type: `player_${response.action}`, reason: `attacked by ${hit.username}`, ok: result.ok, code: result.code, priority: 95 })
    } catch (error) {
      console.error(`[mcp-reflex] ERROR player threat ${error instanceof Error ? error.message : String(error)}`)
    } finally {
      if (hazardWatch) clearInterval(hazardWatch)
      ctx.reflexSupervisorRunning = false
    }
    if (cutByHazard) {
      console.error(`[mcp-reflex] player threat response cut by a vital hazard: ${cutByHazard}`)
      return 'cut'
    }
    return true
  }

  const reflexSupervisorTick = async (): Promise<void> => {
    if (!ctx.reflexSupervisorEnabled || ctx.reflexSupervisorRunning || ctx.stopping) return
    let status: ReturnType<typeof ctx.rawBody.quickStatus>
    try {
      status = ctx.rawBody.quickStatus()
    } catch {
      return
    }
    // Gorev 10: spawned underwater during the login silence -> end the silence so escape_water can run (G7 A2 drowned).
    if (loginQuietWaterBreak({ quietLeftMs: ctx.rawBody.loginQuietRemainingMs(), inWater: status.inWater, air: status.air, lifeState: status.lifeState }) && ctx.rawBody.breakLoginQuiet('in water, low air')) {
      console.error(`[mcp-reflex] login silence ended early: in water, air ${status.air}`)
      logEvent('login_quiet_broken', { air: status.air ?? null }, 'warn')
    }
    // Gorev 20 C18: one order for deciding and running: a vital hazard above the player threat's priority (air, lava,
    // primed creeper, fire) runs first; the player flee/fight used to run first and block the lava escape for 12 s.
    // Old: MCAI_REFLEX_ORDER_LEGACY=1.
    const vitalFirst = !reflexOrderLegacy()
      && evaluateQuickReflex({ ...status, recentPlayerAttack: Boolean(ctx.selfDefense.recentAttacker()) }, undefined, ctx.defendSkipIds(), ctx.retreatSkipIds()).priority > PLAYER_THREAT_PRIORITY
    if (status.lifeState === 'alive' && !vitalFirst) {
      const handled = await playerThreatReflex(status)
      if (handled === true) return
      // Cut by a vital hazard: decide again on the live state.
      if (handled === 'cut') { try { status = ctx.rawBody.quickStatus() } catch { return } }
    }
    const reflexState = { ...status, recentPlayerAttack: Boolean(ctx.selfDefense.recentAttacker()) }
    let decision = evaluateQuickReflex(reflexState, undefined, ctx.defendSkipIds(), ctx.retreatSkipIds())
    if (decision.type === 'defend' && (ctx.defendSuppressedBy() || ['attack', 'ranged_attack', 'elytra_fly_to'].includes(status.activeAction?.skillId ?? ''))) {
      decision = evaluateQuickReflex(status, undefined, new Set(status.nearby.visibleHostiles.map((entity) => entity.id)), ctx.retreatSkipIds())
    }
    if (decision.type === 'retreat' && decision.priority >= 90 && decision.threatId != null && status.food < 18 && status.safeFoodCount === 0 &&
      Date.now() - ctx.lastReflexActionAt >= 2_000 && !(ctx.reflexBackoff.get('retreat') && Date.now() < (ctx.reflexBackoff.get('retreat')?.until ?? 0))) {
      const at = Date.now()
      const recent = (ctx.retreatLog.get(decision.threatId) ?? []).filter((t) => at - t < ctx.retreatStalemateWindowMs)
      if (recent.length >= ctx.retreatStalemateCount) {
        ctx.retreatSkip.set(decision.threatId, at + ctx.retreatSkipMs)
        ctx.retreatLog.delete(decision.threatId)
        console.error(`[mcp-reflex] retreat_stalemate ${decision.reason}; ignoring it beyond ${stalemateIgnoreBeyond}m for ${ctx.retreatSkipMs / 1000}s`)
        decision = evaluateQuickReflex(status, undefined, ctx.defendSkipIds(), ctx.retreatSkipIds())
      } else if (!recent.length || at - (recent[recent.length - 1] ?? 0) >= 15_000) {
        // One chase is one episode; only separate returns of the mob count.
        recent.push(at)
        ctx.retreatLog.set(decision.threatId, recent)
      }
    }
    ctx.reflexSupervisorState = { ...ctx.reflexSupervisorState, lastDecision: decision }
    const respawnThreat = decision.priority < 90 ? evaluateRespawnThreat(status, ctx.respawnShelterHandledSequence) : undefined
    if (respawnThreat) {
      await respawnShelterReflex(status.deathSequence, respawnThreat)
      return
    }
    if (decision.type === 'none') {
      await ctx.housekeeping(status)
      return
    }
    // Gorev 20 A26(2): between two primitives of a running skill/job activeAction is null; a calm reflex (eat, night
    // shelter) must still wait for the skill, not run beside it. Old: MCAI_REFLEX_BUSY_LEGACY=1.
    const bodyBusy = Boolean(status.activeAction)
      || (!reflexBusyLegacy() && (ctx.runningSkillIds.size > 0 || ctx.backgroundJob?.state === 'running'))
    // The no-threat night shelter is advice-level: once per few minutes, so a
    // planner that deliberately leaves the box is not walled in again at once.
    if (decision.type === 'retreat' && decision.priority < 90) {
      if (bodyBusy || Date.now() - ctx.lastNightShelterAt < ctx.nightShelterIntervalMs) {
        await ctx.housekeeping(status)
        return
      }
      ctx.lastNightShelterAt = Date.now()
    }
    const emergency = decision.priority >= 90
    // Defend preempts the current work like an emergency: a zombie hitting
    // the player costs more than a restarted dig.
    const preempt = emergency || decision.type === 'defend'
    if (!preempt && bodyBusy) return
    const cooldownMs = decision.type === 'defend' ? 1_000 : emergency ? 2_000 : 10_000
    if (Date.now() - ctx.lastReflexActionAt < cooldownMs) return
    // P12: in lava (priority 99) has its own backoff key: a failed block-update/fire escape (same type) set a 4 s
    // escape_hazard backoff and the bot then stood in lava with no reflex. Old behaviour: MCAI_LAVA_ESCAPE_LEGACY=1.
    const backoffKey = decision.type === 'escape_hazard' && decision.priority >= 99 && process.env.MCAI_LAVA_ESCAPE_LEGACY !== '1'
      ? 'escape_hazard_lava' : decision.type
    const backoff = ctx.reflexBackoff.get(backoffKey)
    if (backoff && Date.now() < backoff.until) return

    ctx.reflexSupervisorRunning = true
    ctx.lastReflexActionAt = Date.now()
    ctx.reflexSupervisorState = {
      ...ctx.reflexSupervisorState,
      lastDecision: decision,
      lastActionAt: ctx.lastReflexActionAt
    }
    // Görev 31 (7d, A27(4)): the text that reaches the model (the MCP_REFLEX_PREEMPTED abort reason, the reflex report
    // that plugin mode queues) goes through the fair-play view: a hidden threat's distance is rounded (~7m) and its id
    // dropped. The decision itself and the log line keep the raw state.
    const modelReason = fairReflexView(decision, status).reason
    try {
      if (preempt) {
        // "Repeat" alone made models restart a food search at 1 hp with the zombie still there.
        const next = decision.type === 'defend'
          ? 'repeat the interrupted action once the fight is over'
          : status.food < 18 && status.safeFoodCount === 0 && status.health <= 8
            ? 'the danger comes first (quick_status). You cannot heal without food (food < 18, none carried): hiding again will not fix this, get food next (utility.fish at water, resource.search_animals) or kill the mob with your best sword'
            : 'the danger comes first (quick_status); repeat the interrupted action only once it is gone'
        for (const controller of ctx.activeMcpControllers) {
          controller.abort(new Error(`MCP_REFLEX_PREEMPTED: ${decision.type}: ${modelReason}; ${next}`))
        }
        await ctx.body.cancelCurrentAction(`reflex:${decision.reason}`)
      }
      let skillId: string
      let params: Record<string, unknown>
      let result: Awaited<ReturnType<typeof ctx.runner.run>>
      if (decision.type === 'defend') {
        skillId = 'combat.attack'
        params = { entityId: decision.targetId, timeoutMs: 10_000 }
        result = await ctx.runDefend(decision.targetId, decision.targetName === 'cave_spider' ? caveSpiderAbortHealth() : defaultReflexPolicy.criticalHealth)
        if (!result.ok && result.code !== 'ACTION_CANCELLED') ctx.defendSkip.set(decision.targetId, Date.now() + 60_000)
      } else if (decision.type === 'retreat' && decision.cover) {
        // Out of a shooter's line: a two-high box with a roof (or a capped hole).
        skillId = 'survival.build_emergency_shelter'
        params = { mode: 'auto', preferDoor: false }
        result = await ctx.runner.run(skillId, params)
        if (!result.ok) {
          const shelterCode = result.code
          skillId = 'survival.escape_danger'
          params = { mode: 'retreat' }
          result = await ctx.runner.run(skillId, params)
          result = { ...result, evidence: { ...result.evidence, coverFailed: shelterCode } }
        }
      } else {
        skillId = decision.type === 'eat' ? 'survival.eat' : 'survival.escape_danger'
        // Gorev 20 A26(2): a reflex eat never walks to a furnace to cook first. Old: MCAI_REFLEX_BUSY_LEGACY=1.
        params = decision.type === 'eat'
          ? (reflexBusyLegacy() ? {} : { cook: false })
          : { mode: decision.type === 'escape_water' ? 'surface' : decision.type === 'retreat' ? 'retreat' : 'hazard' }
        result = await ctx.runner.run(skillId, params)
        // Cornered: no retreat path with a simple mob in reach. Fighting back
        // is the only move left; standing still just takes the hits.
        // Checked on the live state, not only on a failed result: a "successful"
        // retreat inside a pit can end with the mob still in reach.
        if (decision.type === 'retreat') {
          const cornering = ctx.rawBody.quickStatus().nearby.visibleHostiles
            .filter((entity) => entity.id != null && defendableHostiles.has(entity.name) && entity.distance <= (result.ok ? 2.5 : 3.5))
            .sort((a, b) => a.distance - b.distance)[0]
          if (cornering?.id != null) {
            const fought = await ctx.runDefend(cornering.id)
            console.error(`[mcp-reflex] cornered_fight target=${cornering.name} result=${fought.code} after retreat=${result.code}`)
            result = { ...fought, code: fought.ok ? 'CORNERED_FOUGHT' : fought.code, evidence: { ...fought.evidence, retreatCode: result.code } }
          }
        }
      }
      const actedAt = Date.now()
      const { until } = ctx.recordReflexOutcome(backoffKey, result.ok, actedAt)
      ctx.memory.recordSkillRun({
        id: `reflex-${Date.now()}-${Math.random().toString(36).slice(2)}`,
        skillId,
        skillVersion: ctx.registry.get(skillId).version,
        params,
        result,
        at: Date.now()
      })
      ctx.reflexSupervisorState = {
        ...ctx.reflexSupervisorState,
        lastResult: { ok: result.ok, code: result.code, message: result.message },
        backoffUntil: until || undefined
      }
      console.error(`[mcp-reflex] ${decision.type} priority=${decision.priority} result=${result.code} reason=${decision.reason}`)
      reportReflex({ type: decision.type, reason: modelReason, ok: result.ok, code: result.code, priority: decision.priority, skillId })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      ctx.reflexSupervisorState = {
        ...ctx.reflexSupervisorState,
        lastResult: { ok: false, code: 'SUPERVISOR_ERROR', message }
      }
      console.error(`[mcp-reflex] ERROR ${message}`)
    } finally {
      ctx.reflexSupervisorRunning = false
    }
  }
  return { reflexSupervisorTick, reflexSupervisorView }
}
