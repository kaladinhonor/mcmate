// Safe quit (Gorev 7 E1), status endpoint and shutdown. Moved from mcp-server.ts (Gorev 16).
import { closeLibrary } from './tools-library.js'
import { progressionAdvice } from '../status-compact.js'
import { logEvent } from '../mcp-log.js'
import { startStatusServer, resolveStatusPort, type StatusBody, leftoverAction, statusActivity } from '../status-server.js'
import { type SafeQuitResult, singleFlight, safeQuitOptions, runSafeQuit, clampWaitSec, shutdownWaitSec } from '../safe-quit.js'
import type { McpContext } from './context.js'

/**
 * Görev 31 M2: what every stop path does first (supervisor POST /cancel, a friend's stop in plugin mode,
 * cancel_action): stop the background job, then abort the AbortController of every skill still running in the
 * foreground. Skills such as building.build_house only end their loop on signal.aborted; before Görev 31 the stop
 * paths cancelled only the job and the current primitive, so a foreground build loop could go on placing blocks.
 * The current primitive is cancelled by the caller afterwards (each path reports "not connected" its own way).
 * Returns how many foreground skills were aborted.
 */
export async function stopJobAndSkills(ctx: Pick<McpContext, 'stopBackgroundJob' | 'activeMcpControllers'>, reason: string): Promise<number> {
  // The job's state is set synchronously inside stopBackgroundJob, so its loop cannot start a new leg meanwhile.
  const job = ctx.stopBackgroundJob(reason)
  let aborted = 0
  for (const controller of [...ctx.activeMcpControllers]) {
    if (controller.signal.aborted) continue
    controller.abort(new Error(`MCP_STOPPED: ${reason}`))
    aborted++
  }
  await job
  return aborted
}

/**
 * Görev 44 D4: the join queue shown in /status. Priority: a kick / stopped state > the real spawn (connected) > queued.
 * The tracker is cleared by the real `spawn` and by the end of the connection, so it is empty then; a stopped state is
 * checked here too, so an old tracker can never hide it. Silence does not end the queue: `ageSec` says how old the last
 * queue line is.
 */
export function activeServerQueue(ctx: Pick<McpContext, 'connectionState' | 'rawBody'>): { position: number; total?: number; etaSec?: number; text: string; ageSec: number } | undefined {
  const state = String(ctx.connectionState ?? '')
  if (state.startsWith('stopped') || state === 'connected') return undefined
  const q = (ctx.rawBody as any)?.serverQueue?.current?.()
  if (!q) return undefined
  return { position: q.position, total: q.total, etaSec: q.etaSec, text: String(q.text).slice(0, 160), ageSec: q.ageSec ?? 0 }
}

export function createSafeQuitAndStatus(ctx: McpContext) {
  const safeQuit = singleFlight(async (maxWaitSec: number, origin: string): Promise<SafeQuitResult> => {
    if (ctx.safeQuitResult) return { ...ctx.safeQuitResult, bekledMs: 0 }
    const options = safeQuitOptions(process.env, maxWaitSec)
    const result = await runSafeQuit({
      now: Date.now,
      sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
      connected: () => { try { ctx.rawBody.quickStatus(); return true } catch { return false } },
      cancelWork: async () => {
        await ctx.stopBackgroundJob(`safe quit (${origin})`)
        for (const controller of ctx.activeMcpControllers) controller.abort(new Error('MCP_SAFE_QUIT: logging out'))
        // A running reflex (flee, defend) keeps its body: that is how the combat tag ends.
        if (!ctx.reflexSupervisorRunning) { try { await ctx.body.cancelCurrentAction('safe-quit') } catch { /* not connected */ } }
      },
      combat: () => {
        const hit = ctx.rawBody.lastAttacker()
        const decision = String(ctx.reflexSupervisorState.lastDecision?.type ?? '')
        let hazard = false
        try { const s = ctx.rawBody.quickStatus(); hazard = s.inLava || s.onFire } catch { /* not connected */ }
        return {
          ...(hit ? { lastHit: { at: hit.at, player: hit.player } } : {}),
          fighting: Boolean(ctx.selfDefense.recentAttacker()) || (ctx.reflexSupervisorRunning && /^(defend|retreat|escape_hazard)$/.test(decision)),
          hazard
        }
      },
      closeWindows: () => ctx.rawBody.closeOpenWindow(),
      quit: async () => {
        ctx.stopping = true
        if (ctx.reconnectTimer) { clearTimeout(ctx.reconnectTimer); ctx.reconnectTimer = undefined }
        await ctx.body.disconnect()
      },
      log: (line) => { console.error(`[safe_quit] ${JSON.stringify({ origin, ...line })}`); logEvent('safe_quit', { origin, ...line }, 'info') }
    }, options)
    if (result.neden !== 'bagli_degil') ctx.safeQuitResult = result
    return result
  })

  // A6 read-only status endpoint for model-free voice answers (loopback only).
  // Görev 18: the same body feeds the plugin-mode state report to the event hub (idle nudge).
  const statusBody = (): StatusBody => {
    const at = Date.now()
    // Görev 43 C / 44 D4: in a proxy queue (also before the first spawn) the bot has a world but is not in the game yet.
    const q = activeServerQueue(ctx)
    if (q) return { connected: false, username: ctx.rawBody.username() ?? null, health: null, food: null, position: null, dimension: null, activity: null, inventorySummary: [], nearbyPlayers: [], time: { epochMs: at, timeOfDay: null, dayPhase: null }, connectionState: 'queued', queue: q }
    let status: ReturnType<typeof ctx.rawBody.quickStatus> | undefined
    try { status = ctx.rawBody.quickStatus() } catch { status = undefined }
    if (!status) {
      return { connected: false, username: ctx.rawBody.username() ?? null, health: null, food: null, position: null, dimension: null, activity: null, inventorySummary: [], nearbyPlayers: [], time: { epochMs: at, timeOfDay: null, dayPhase: null }, connectionState: ctx.connectionState }
    }
    // G�rev 45 item 4: a readable world is not enough (the bot is reachable before the spawn, and stays readable while
    // `reconnecting`): connected = the real spawn of this connection AND connectionState 'connected'.
    const spawned = (ctx.rawBody as { hasSpawned?: boolean }).hasSpawned === true
    const connected = spawned && ctx.connectionState === 'connected'
    const counts = new Map<string, number>()
    for (const item of status.inventory) counts.set(item.name, (counts.get(item.name) ?? 0) + item.count)
    const job = ctx.backgroundJob?.state === 'running' ? ctx.backgroundJob : undefined
    const ended = ctx.backgroundJob && ctx.backgroundJob.state !== 'running' ? ctx.backgroundJob : undefined
    const round = (value: number): number => Math.round(value * 10) / 10
    let advice: string[] = []
    try { advice = progressionAdvice(status).slice(0, 2) } catch { advice = [] }
    // P10: the ended job's leftover primitive is not shown as work (job end == idle, same moment as the push).
    const settling = leftoverAction({ jobRunning: Boolean(job), lastJobEndedAt: ended?.endedAt, activeAction: status.activeAction as any })
    return {
      connected,
      username: ctx.rawBody.username() ?? null,
      health: round(status.health),
      food: status.food,
      position: { x: round(status.position.x), y: round(status.position.y), z: round(status.position.z) },
      dimension: status.dimension,
      // Job first (Gorev 5 A02-4): a job's leg sets activeAction to the skill id, which hid the job.
      activity: statusActivity({ jobRunning: Boolean(job), jobSkillId: job?.skillId, activeSkillId: settling ? undefined : status.activeAction?.skillId, reflex: ctx.reflexSupervisorRunning, loginQuiet: ctx.rawBody.loginQuietRemainingMs() > 0 }),
      ...(settling ? { settling } : {}),
      inventorySummary: [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 36).map(([name, count]) => ({ name, count })),
      nearbyPlayers: status.nearby.visiblePlayers.map((player) => ({ name: player.name, distance: round(player.distance) })),
      time: { epochMs: at, timeOfDay: status.timeOfDay, dayPhase: status.dayPhase },
      connectionState: ctx.connectionState,
      skyLight: status.skyLight,
      ...(advice.length ? { advice } : {}),
      job: job ? { id: job.id, skillId: job.skillId, state: job.state } : null,
      lastJob: ended ? { id: ended.id, skillId: ended.skillId, ok: ended.state === 'done', code: ended.state === 'timeout' ? 'JOB_TIMEOUT' : ended.last?.code ?? ended.state, endedAt: ended.endedAt, state: ended.state } : null
    }
  }
  const statusServer = startStatusServer(resolveStatusPort(process.env.STATUS_PORT), statusBody, (message) => console.error(message), {
    // A02-9: model-free "stop" from the supervisor (keyed POST /cancel). Same as cancel_action;
    // it only stops, never starts anything. Görev 31 M2: the foreground skill is aborted too.
    cancel: async () => {
      const running = ctx.backgroundJob?.state === 'running' ? ctx.backgroundJob.id : null
      const skills = await stopJobAndSkills(ctx, 'supervisor /cancel (friend said stop)')
      let action = 'cancelled'
      // Not connected: nothing moves, so there is nothing to stop (requireBot throws).
      try { await ctx.body.cancelCurrentAction('supervisor /cancel') } catch { action = 'not_connected' }
      console.error(`[status] /cancel: job=${running ?? '-'} action=${action} skills=${skills}`)
      return { cancelledJob: running, cancelledSkills: skills, action }
    },
    // Gorev 7 E1: the supervisor's stop() calls this before closing the MCP.
    safeQuit: async (input) => {
      const result = await safeQuit(clampWaitSec(input.maxBekleSn), 'status')
      return { ok: result.ok, bekledMs: result.bekledMs, neden: result.neden }
    }
  })
  return { safeQuit, statusServer, statusBody }
}

export function createShutdown(ctx: McpContext) {
  let shutdownPromise: Promise<void> | undefined
  const shutdown = (): Promise<void> => {
    shutdownPromise ??= (async () => {
      // Gorev 7 E1: the same gate, shorter (MCMATE_SAFE_QUIT_CLOSE_SEC, default 20; 0 = off), before
      // anything stops. A client that kills the process sooner (SDK: ~2 s after stdin) still cuts it.
      const gateSec = shutdownWaitSec(process.env)
      if (gateSec > 0 && (process.env.MCMATE_SAFE_QUIT ?? process.env.MCAI_GUVENLI_CIKIS) !== '0') {
        try { await ctx.safeQuit(gateSec, 'shutdown') } catch { /* the plain shutdown below still runs */ }
      }
      ctx.stopping = true
      if (ctx.reconnectTimer) clearTimeout(ctx.reconnectTimer)
      if (ctx.reflexSupervisorTimer) clearInterval(ctx.reflexSupervisorTimer)
      if (ctx.notifierTimer) clearInterval(ctx.notifierTimer)
      if (ctx.pluginSessionTimer) clearInterval(ctx.pluginSessionTimer)
      if (ctx.pluginStateTimer) clearInterval(ctx.pluginStateTimer)
      // Görev 18: plugin-mode session summary (notes + hub) before the hub client stops; bounded wait.
      try { await Promise.race([ctx.pluginSessionEnd('shutdown'), new Promise((resolveWait) => setTimeout(resolveWait, 3_000).unref())]) } catch { /* best effort */ }
      ctx.pluginHub?.stop()
      if (ctx.setbackAttachTimer) clearInterval(ctx.setbackAttachTimer)
      try { ctx.detachSetbackGuard() } catch { /* best effort */ }
      try { ctx.statusServer?.close() } catch { /* best effort */ }
      for (const controller of ctx.activeMcpControllers) controller.abort(new Error('MCP server shutting down'))
      try { await ctx.body.cancelCurrentAction('mcp-shutdown') } catch { /* best effort */ }
      try { await ctx.body.disconnect() } catch { /* best effort */ }
      try { ctx.memory.close() } catch { /* best effort */ }
      try { closeLibrary(ctx) } catch (error) { console.error(`[mcp] closing the knowledge library: ${(error as Error).message}`) }
      try { ctx.stopLoopMonitor?.() } catch { /* best effort */ }
    })()
    return shutdownPromise
  }
  return { shutdown }
}
