// Setback storm guard (Gorev 7) and self quit before an anti-cheat kick (Gorev 10). Moved from mcp-server.ts (Gorev 16).
import { maskSecrets } from '../secrets.js'
import { logEvent } from '../mcp-log.js'
import type { SafeQuitResult } from '../safe-quit.js'
import { selfQuitOptionsFromEnv, type SelfQuitReason, SELF_QUIT_STATE, selfQuitFriendText, selfQuitDecision } from '../self-quit.js'
import { setbackStormOptionsFromEnv, SetbackStormDetector, emergencyMoveAllowed, type SetbackStormInfo, setbackStormPushEnabled, setbackStormPushEvent, setbackStormMessage, attachSetbackGuard } from '../setback-storm.js'
import type { McpContext } from './context.js'

export function createSetbackGuard(ctx: McpContext) {
  // ---- Setback storm guard (Gorev 7, SONRAYA §0) ---------------------------
  // D5: 158 Simulation in 9 s, then a Grim VL 150 kick while the bot kept the same move. Many server
  // position corrections in a short window (default 5 in 1 s, or 8 in 5 s) stop all movement, end the
  // running job with SETBACK_STORM (normal job_failed push to the supervisor) and hold still for 1.5 s
  // (doubled on a repeat within 30 s) so only teleport confirmations go out. Login/spawn/respawn grace
  // and big teleports (> 8 blocks) are not counted. Off: MCMATE_SETBACK_GUARD=0.
  const setbackConfig = setbackStormOptionsFromEnv()
  const setbackDetector = new SetbackStormDetector(setbackConfig.options, Date.now, setbackConfig.enabled)
  let setbackBot: unknown
  // Gorev 9: escape_water keeps its body through a hold only when the air is critical (< 4 bubbles);
  // otherwise the guard's shore exit / hold wins (B': the breathe jump started the third storm).
  const emergencyReflexMoving = (): boolean => {
    if (!ctx.reflexSupervisorRunning) return false
    const air = (ctx.rawBody as unknown as { bot?: { oxygenLevel?: unknown } }).bot?.oxygenLevel
    return emergencyMoveAllowed(String(ctx.reflexSupervisorState.lastDecision?.type ?? ''), typeof air === 'number' ? air : undefined)
  }
  const setbackActiveSkill = (): string | undefined => {
    if (ctx.reflexSupervisorRunning && ctx.reflexSupervisorState.lastDecision) return `reflex:${ctx.reflexSupervisorState.lastDecision.type}`
    if (ctx.backgroundJob?.state === 'running') return ctx.backgroundJob.skillId
    return ctx.runningSkillIds.keys().next().value
  }
  // ---- Self quit before an anti-cheat kick (Gorev 10, owner decision; minimal safety, self-quit.ts) ----
  // A critical storm (second storm within 5 s) or >= 100 server setbacks in 300 s (Grim's violation window) logs the
  // bot out through the safe-quit gate (short combat-tag wait) and stops with stopped_selfquit (permanent, no rejoin).
  const selfQuitConfig = selfQuitOptionsFromEnv()
  let selfQuitStarted = false
  const runSelfQuit = async (reason: SelfQuitReason, detail: string): Promise<void> => {
    console.error(`[self_quit] ${reason}: ${detail}`)
    logEvent('self_quit', { faz: 'basla', reason, detail }, 'warn')
    let result: SafeQuitResult | undefined
    try { result = await ctx.safeQuit(selfQuitConfig.maxWaitSec, 'selfquit') } catch (error) { logEvent('self_quit', { faz: 'hata', error: maskSecrets(error).slice(0, 200) }, 'warn') }
    ctx.stopReconnecting({ category: 'selfquit', reconnect: false, stopState: SELF_QUIT_STATE, text: `${selfQuitFriendText(reason)} (${detail})` })
    logEvent('self_quit', { faz: 'bitti', reason, safeQuit: result ?? null }, 'warn')
  }
  const checkSelfQuit = (storm?: SetbackStormInfo): void => {
    if (selfQuitStarted || !selfQuitConfig.enabled) return
    const decision = selfQuitDecision({ storm, recentCorrections: setbackDetector.recentCorrections(selfQuitConfig.budgetWindowMs) }, selfQuitConfig)
    if (!decision.quit) return
    selfQuitStarted = true
    void runSelfQuit(decision.reason, decision.detail)
  }
  const handleSetbackStorm = async (info: SetbackStormInfo): Promise<void> => {
    const line = { rule: info.rule, count: info.count, spanMs: info.spanMs, windowMs: info.windowMs, holdMs: info.holdMs, repeat: info.repeat, skill: info.skill ?? null, meanDist: info.meanDist, maxDist: info.maxDist, recent: info.recent, emergencyReflex: emergencyReflexMoving(), budget: info.budget ?? null, water: info.water ?? null }
    console.error(`[setback_storm] ${JSON.stringify(line)}`)
    logEvent('setback_storm', line, 'warn')
    if (setbackStormPushEnabled()) ctx.eventPusher.push(setbackStormPushEvent(info, ctx.rawBody.username() ?? 'bot'))
    const message = setbackStormMessage(info)
    const job = ctx.backgroundJob
    if (job?.state === 'running') {
      job.state = 'failed'
      job.last = { ok: false, code: 'SETBACK_STORM', message }
      job.stopReason = 'setback storm'
    }
    // An emergency escape (lava, drowning) keeps its body; everything else stops now.
    if (emergencyReflexMoving()) return
    for (const controller of ctx.activeMcpControllers) controller.abort(new Error(`MCP_SETBACK_STORM: ${message}`))
    try { await ctx.rawBody.cancelCurrentAction('setback_storm') } catch { /* not connected */ }
  }
  const handleSetbackStormAndQuit = async (info: SetbackStormInfo): Promise<void> => {
    await handleSetbackStorm(info)
    checkSelfQuit(info)
  }
  const attachSetbackToBot = (bot: unknown): void => {
    if (!setbackDetector.enabled) return
    if (!bot || bot === setbackBot) return
    ctx.detachSetbackGuard()
    setbackBot = bot
    ctx.detachSetbackGuard = attachSetbackGuard(bot, setbackDetector, {
      onStorm: (info) => { void handleSetbackStormAndQuit(info) },
      activeSkill: setbackActiveSkill,
      movementAllowed: emergencyReflexMoving,
      // Gorev 10: slow setback series below the storm rules still fill the VL budget.
      onCorrection: (outcome) => { if (!(outcome.counted && outcome.storm)) checkSelfQuit() }
    })
  }
  // Gorev 7 D devri: attach when MineflayerBody creates the bot (first packets included, every reconnect).
  // A bot created before this point (none in practice) is picked up once here. Old 200 ms polling of the
  // private field: MCMATE_SETBACK_POLL=1 (older name MCAI_SETBACK_YOKLAMA).
  const currentRawBot = (): unknown => (ctx.rawBody as unknown as { bot?: unknown }).bot
  ctx.onBotCreatedHook = attachSetbackToBot
  attachSetbackToBot(currentRawBot())
  const setbackAttachTimer = (process.env.MCMATE_SETBACK_POLL ?? process.env.MCAI_SETBACK_YOKLAMA) === '1' ? setInterval(() => attachSetbackToBot(currentRawBot()), 200) : undefined
  setbackAttachTimer?.unref()
  const setbackHoldWait = async (): Promise<void> => {
    const left = setbackDetector.holdRemainingMs()
    if (left > 0) await new Promise((resolve) => setTimeout(resolve, left))
  }
  return { setbackAttachTimer, setbackHoldWait }
}
