import { Socket } from 'node:net'
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js'
import { MineflayerBody } from './mineflayer-body.js'
import { WorldModel } from './world-model.js'
import { AgentMemory } from './memory.js'
import { type ReflexDecision } from './reflexes.js'
import { PolicyBody, defaultAgentPolicy } from './policy.js'
import { annotateGeneratedSkillsCapability, generatedSkillsSupport } from './generated-sandbox.js'
import { capabilityStatus } from './capabilities.js'
import { DEFAULT_MINECRAFT_VERSION, offlineIdentityWarning, parseProtectedCenters, resolveAuthSettings, resolveMinecraftVersion, resolveServerProfile } from './server-profile.js'
import { installConsoleMasking } from './secrets.js'
import { type PatchStatus } from './patch-integrity.js'
import { installFileLog, startLoopMonitor } from './mcp-log.js'
import { parseForbiddenAccounts } from './account-lock.js'
import { EventPusher } from './event-push.js'
import { GameEventNotifier } from './game-events.js'
import { type SafeQuitResult } from './safe-quit.js'
import { StatusDelta, fullToolOutputEnabled } from './tool-output.js'
import { ProtectionGuard } from './block-protection.js'
import { SelfDefenseTracker } from './self-defense.js'
import { MinecraftKnowledge } from './minecraft-knowledge.js'
import { buildMcpInstructions, MCP_SERVER_VERSION } from './mcp-instructions.js'
import { EventQueue, PluginGuard, buildPluginInstructions, pluginGuiLockActive, pluginModeFromEnv } from './plugin-mode.js'
import { hostWebTools } from './plugin-research.js'
import { HubClient } from './plugin-hub-client.js'
import { envBool, envInt, envList, type McpTextMirrorMode } from './mcp/util.js'
import { skillSearchAliases } from './mcp/search-aliases.js'
import { toolOutputSchemas } from './mcp/output-schemas.js'
import { createToolRegistrar } from './mcp/tool-registrar.js'
import { registerObserveTools } from './mcp/tools-observe.js'
import { registerCatalogTools } from './mcp/tools-catalog.js'
import { registerLibraryTools } from './mcp/tools-library.js'
import { registerLearningTools } from './mcp/tools-learning.js'
import { registerRunSkillTool } from './mcp/tools-run-skill.js'
import { registerMemoryTools } from './mcp/tools-memory.js'
import type { McpContext } from './mcp/context.js'
import type { BackgroundJob } from './mcp/job-types.js'
import { createStatusViews } from './mcp/views.js'
import { createPluginEvents, installPluginMode } from './mcp/plugin-wiring.js'
import { createSkillSetup } from './mcp/skill-setup.js'
import { createConnection } from './mcp/connection.js'
import { createReflexHelpers, createReflexSupervisor } from './mcp/reflex-supervisor.js'
import { createRuntimeHelpers } from './mcp/runtime-helpers.js'
import { createBackgroundJobs } from './mcp/jobs.js'
import { createSetbackGuard } from './mcp/setback-guard.js'
import { createSkillExecutor } from './mcp/skill-exec.js'
import { createSafeQuitAndStatus, createShutdown } from './mcp/lifecycle.js'

export { skillSearchAliases, toolOutputSchemas }

export interface McpServerRunOptions {
  transport?: Transport
  fastMode?: boolean
  mirrorMode?: McpTextMirrorMode
  compactStatus?: boolean
  metricsEnabled?: boolean
  installSignalHandlers?: boolean
  /** Mirror stderr into the MCP jsonl log (default on; MCMATE_LOG_DIR=off disables). */
  fileLog?: boolean
}

/**
 * Gorev 26 (class 8a): the stdio client is gone when stdin ends. The SDK's stdio transport listens for `data` and
 * `error` only, so the end of stdin never reached `transport.onclose`: a server that was in the game kept running
 * after its harness closed the pipe, until it was killed (no safe quit, no session summary).
 * `watchStdinEnd` calls `onEnd` once when stdin ends or closes, but only when stdin was a real channel:
 *   - a pipe or socket (what every MCP client and the `mcmate mcp` launcher give the server), or
 *   - anything else after at least one byte was read from it (a file or here-document with requests)
 * A terminal, or a stdin that was never open (`ignore`, the null device: it reports its end at once without any
 * data), does not stop the server. Old behaviour (stdin end ignored): MCMATE_MCP_STDIN_EXIT=0.
 * Call it AFTER the transport is connected: its `data` listener must not be the one that starts the stream.
 */
export function stdinExitEnabled (env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.MCMATE_MCP_STDIN_EXIT ?? '').trim() !== '0'
}

/**
 * Is this stdin a pipe or a socket? Node gives those a net.Socket; a file or the null device is an fs.ReadStream and
 * a terminal a tty.ReadStream (a Socket subclass, excluded by isTTY). The stream class is used because fs.fstat
 * cannot tell on Windows (isFIFO() is always false there).
 */
export function stdinIsChannel (stdin: unknown = process.stdin): boolean {
  return stdin instanceof Socket && (stdin as { isTTY?: boolean }).isTTY !== true
}

export function watchStdinEnd (
  stdin: NodeJS.ReadableStream & { isTTY?: boolean; bytesRead?: number },
  onEnd: () => void,
  opts: { channel?: boolean } = {}
): () => void {
  if (stdin.isTTY) return () => undefined
  const channel = opts.channel ?? stdinIsChannel(stdin)
  let sawData = (stdin.bytesRead ?? 0) > 0
  let fired = false
  const onData = (): void => { sawData = true; stdin.off('data', onData) }
  const done = (): void => {
    if (fired || !(channel || sawData || (stdin.bytesRead ?? 0) > 0)) return
    fired = true
    onEnd()
  }
  if (!sawData) stdin.on('data', onData)
  stdin.on('end', done)
  stdin.on('close', done)
  return () => { stdin.off('data', onData); stdin.off('end', done); stdin.off('close', done) }
}

export async function runMcpServer(options: McpServerRunOptions = {}): Promise<{ shutdown: () => Promise<void> }> {
  const ctx: McpContext = {
    get fastMode() { return fastMode },
    get compactStatus() { return compactStatus },
    get compactWithStore() { return compactWithStore },
    get resultView() { return resultView },
    get statusView() { return statusView },
    get slimOutput() { return slimOutput },
    get statusDelta() { return statusDelta },
    get mirrorMode() { return mirrorMode },
    get metricsEnabled() { return metricsEnabled },
    get serverProfile() { return serverProfile },
    get protectedCenters() { return protectedCenters },
    get memory() { return memory },
    get protection() { return protection },
    get selfDefense() { return selfDefense },
    get onBotCreatedHook() { return onBotCreatedHook }, set onBotCreatedHook(value) { onBotCreatedHook = value },
    get rawBody() { return rawBody },
    get eventPusher() { return eventPusher },
    get plugin() { return plugin },
    get pluginQueue() { return pluginQueue },
    get pluginGuard() { return pluginGuard },
    get pluginHalt() { return pluginHalt }, set pluginHalt(value) { pluginHalt = value },
    get pluginFriendMessage() { return pluginFriendMessage },
    get notifier() { return notifier },
    get body() { return body },
    get runtimeVersion() { return runtimeVersion }, set runtimeVersion(value) { runtimeVersion = value },
    get knowledge() { return knowledge }, set knowledge(value) { knowledge = value },
    get world() { return world },
    get lastEventAt() { return lastEventAt }, set lastEventAt(value) { lastEventAt = value },
    get lastEventIdsAt() { return lastEventIdsAt }, set lastEventIdsAt(value) { lastEventIdsAt = value },
    get refreshInFlight() { return refreshInFlight }, set refreshInFlight(value) { refreshInFlight = value },
    get compositeSkills() { return compositeSkills },
    get generatedSkills() { return generatedSkills },
    get registry() { return registry },
    get runner() { return runner },
    get activeMcpControllers() { return activeMcpControllers },
    get reflexSupervisorEnabled() { return reflexSupervisorEnabled },
    get reflexSupervisorPollMs() { return reflexSupervisorPollMs },
    get reflexSupervisorRunning() { return reflexSupervisorRunning }, set reflexSupervisorRunning(value) { reflexSupervisorRunning = value },
    get reflexSupervisorTimer() { return reflexSupervisorTimer }, set reflexSupervisorTimer(value) { reflexSupervisorTimer = value },
    get stopping() { return stopping }, set stopping(value) { stopping = value },
    get reconnectTimer() { return reconnectTimer }, set reconnectTimer(value) { reconnectTimer = value },
    get reconnecting() { return reconnecting }, set reconnecting(value) { reconnecting = value },
    get connectPromise() { return connectPromise }, set connectPromise(value) { connectPromise = value },
    get patchStatus() { return patchStatus }, set patchStatus(value) { patchStatus = value },
    get connectionState() { return connectionState }, set connectionState(value) { connectionState = value },
    get nextReconnectAt() { return nextReconnectAt }, set nextReconnectAt(value) { nextReconnectAt = value },
    get lastConnectionIssue() { return lastConnectionIssue }, set lastConnectionIssue(value) { lastConnectionIssue = value },
    get enforceStateFile() { return enforceStateFile },
    get loginsPerHour() { return loginsPerHour },
    get reconnectPolicy() { return reconnectPolicy },
    get stateFile() { return stateFile },
    get stateStore() { return stateStore },
    get stopReconnecting() { return stopReconnecting },
    get lastReflexActionAt() { return lastReflexActionAt }, set lastReflexActionAt(value) { lastReflexActionAt = value },
    get lastNightShelterAt() { return lastNightShelterAt }, set lastNightShelterAt(value) { lastNightShelterAt = value },
    get lastClientActivityAt() { return lastClientActivityAt }, set lastClientActivityAt(value) { lastClientActivityAt = value },
    get reflexSupervisorState() { return reflexSupervisorState }, set reflexSupervisorState(value) { reflexSupervisorState = value },
    get respawnShelterHandledSequence() { return respawnShelterHandledSequence }, set respawnShelterHandledSequence(value) { respawnShelterHandledSequence = value },
    get defendSkip() { return defendSkip },
    get defendSkipIds() { return defendSkipIds },
    get defendSuppressedBy() { return defendSuppressedBy },
    get housekeeping() { return housekeeping },
    get nightShelterIntervalMs() { return nightShelterIntervalMs },
    get recordReflexOutcome() { return recordReflexOutcome },
    get reflexBackoff() { return reflexBackoff },
    get retreatLog() { return retreatLog },
    get retreatSkip() { return retreatSkip },
    get retreatSkipIds() { return retreatSkipIds },
    get retreatSkipMs() { return retreatSkipMs },
    get retreatStalemateCount() { return retreatStalemateCount },
    get retreatStalemateWindowMs() { return retreatStalemateWindowMs },
    get runDefend() { return runDefend },
    get runningSkillIds() { return runningSkillIds },
    get failureKey() { return failureKey },
    get failureLedger() { return failureLedger },
    get refresh() { return refresh },
    get skillParamSchema() { return skillParamSchema },
    get reflexSupervisorView() { return reflexSupervisorView },
    get server() { return server },
    get registerTool() { return registerTool },
    get backgroundJob() { return backgroundJob }, set backgroundJob(value) { backgroundJob = value },
    get climbSkills() { return climbSkills },
    get fastBatchBudgetMs() { return fastBatchBudgetMs },
    get jobView() { return jobView },
    get maxBatchSteps() { return maxBatchSteps },
    get runSkillInputSchema() { return runSkillInputSchema },
    get settleLeftoverPrimitive() { return settleLeftoverPrimitive },
    get skillCallSchema() { return skillCallSchema },
    get skillDeadlineMs() { return skillDeadlineMs },
    get startBackgroundJob() { return startBackgroundJob },
    get stopBackgroundJob() { return stopBackgroundJob },
    get detachSetbackGuard() { return detachSetbackGuard }, set detachSetbackGuard(value) { detachSetbackGuard = value },
    get setbackAttachTimer() { return setbackAttachTimer },
    get setbackHoldWait() { return setbackHoldWait },
    get executeSkill() { return executeSkill },
    get recoveryGuidance() { return recoveryGuidance },
    get runSkillView() { return runSkillView },
    get pluginHub() { return pluginHub }, set pluginHub(value) { pluginHub = value },
    get pluginSessionTimer() { return pluginSessionTimer }, set pluginSessionTimer(value) { pluginSessionTimer = value },
    get pluginStateTimer() { return pluginStateTimer }, set pluginStateTimer(value) { pluginStateTimer = value },
    get pluginSessionEnd() { return pluginSessionEnd }, set pluginSessionEnd(value) { pluginSessionEnd = value },
    get notifierTimer() { return notifierTimer },
    get safeQuitResult() { return safeQuitResult }, set safeQuitResult(value) { safeQuitResult = value },
    get safeQuit() { return safeQuit },
    get statusServer() { return statusServer },
    get statusBody() { return statusBody },
    get stopLoopMonitor() { return stopLoopMonitor }
  }
  const fastMode = options.fastMode ?? (process.argv.includes('--fast') || process.env.MCP_TOOL_PROFILE?.toLowerCase() === 'fast')
  const compactStatus = options.compactStatus ?? (process.env.MCP_COMPACT_STATUS ? process.env.MCP_COMPACT_STATUS !== '0' : fastMode)
  const { compactWithStore, resultView, statusView } = createStatusViews(ctx)
  // P10: lean tool results (changed status fields only in run_skill, grouped blocks,
  // no timestamps/stats); MCAI_FULL_TOOL_OUTPUT=1 restores the previous output.
  const slimOutput = compactStatus && !fullToolOutputEnabled()
  const statusDelta = new StatusDelta()
  // MCP_TEXT_MIRROR=full overrides the fast profile's summary text (Görev 17: clients that read only the text content,
  // e.g. OpenCode, otherwise see "status{...}" and nothing else).
  const mirrorEnv = process.env.MCP_TEXT_MIRROR?.toLowerCase()
  const mirrorMode: McpTextMirrorMode = options.mirrorMode ?? (mirrorEnv === 'full' ? 'full' : (mirrorEnv === 'summary' || fastMode) ? 'summary' : 'full')
  const metricsEnabled = options.metricsEnabled ?? (process.argv.includes('--metrics') || envBool('MCP_METRICS', false))
  // Tokens/passwords must never reach stderr logs, even from library errors.
  installConsoleMasking()
  // A05-6/A08-1: stderr lines (masked) + structured events to loglar/mcp/mcp-YYYY-MM-DD.jsonl.
  const fileLog = options.fileLog === false ? undefined : installFileLog()
  // Profile, auth and version come only from the environment the supervisor
  // sets; no MCP tool can change them.
  const serverProfile = resolveServerProfile()
  const authSettings = resolveAuthSettings()
  const minecraftVersion = resolveMinecraftVersion()
  const protectedCenters = parseProtectedCenters(process.env.PROTECTED_CENTERS)
  const memory = new AgentMemory(process.env.AGENT_DB ?? './data/agent.sqlite')
  const protection = new ProtectionGuard({
    enabled: serverProfile.protection,
    friends: serverProfile.friends,
    protectedCenters,
    densityRadius: serverProfile.limits.densityRadius,
    densityThreshold: serverProfile.limits.densityThreshold
  }, memory)
  const selfDefense = new SelfDefenseTracker({ windowMs: serverProfile.limits.selfDefenseWindowMs, friends: serverProfile.friends })
  // Set once the setback guard below exists; MineflayerBody calls it for every created bot.
  let onBotCreatedHook: ((bot: unknown) => void) | undefined
  const rawBody = new MineflayerBody({
    onBotCreated: (bot) => onBotCreatedHook?.(bot),
    host: process.env.MINECRAFT_HOST ?? '127.0.0.1',
    port: process.env.MINECRAFT_PORT ? Number(process.env.MINECRAFT_PORT) : undefined,
    username: process.env.MINECRAFT_USERNAME ?? 'Agent',
    auth: authSettings.auth,
    version: minecraftVersion,
    profilesFolder: authSettings.profilesFolder,
    authInteractive: authSettings.interactive,
    profile: serverProfile,
    protection,
    selfDefense,
    forbiddenAccounts: parseForbiddenAccounts(process.env.FORBIDDEN_ACCOUNTS),
    serverLoginPasswordFile: process.env.SERVER_LOGIN_PASSWORD_FILE?.trim() || undefined,
    perceptionMode: process.env.PERCEPTION_MODE === 'omniscient_client' && !serverProfile.strict ? 'omniscient_client' : 'human_equivalent'
  })
  // A1: push selected game events to the supervisor (EVENT_PUSH_URL, off when empty).
  const eventPusher = new EventPusher({ url: process.env.EVENT_PUSH_URL })
  // Gorev 15 plugin mode (MCMATE_PLUGIN_MODE=1, plugin-mode.ts): no supervisor; events go to a local queue
  // (wait_for_events, optional Claude Code channel push), guards refuse action tools. Off = unchanged.
  const plugin = pluginModeFromEnv()
  const pluginQueue = plugin.enabled ? new EventQueue(plugin.queueSize) : undefined
  // Gorev 26: the GUI lock follows the server profile (public_strict = on) unless MCMATE_GUI_LOCK says otherwise.
  const pluginGuard = plugin.enabled ? new PluginGuard({ ...plugin, guiLock: pluginGuiLockActive(process.env, serverProfile.strict) }) : undefined
  // Bound further down, once the job/body helpers exist.
  let pluginHalt: (reason: string) => Promise<void> = async () => undefined
  const { pluginFriendMessage, pluginGameEvent } = createPluginEvents(ctx)
  const notifier = new GameEventNotifier({
    friends: serverProfile.friends,
    botName: () => rawBody.username() ?? (authSettings.auth === 'offline' ? process.env.MINECRAFT_USERNAME : undefined),
    push: (event) => { eventPusher.push(event); pluginGameEvent(event) }
  })
  if (eventPusher.enabled || plugin.enabled) rawBody.onEvent((event) => notifier.handleEvent(event))
  const body = new PolicyBody(rawBody, {
    ...defaultAgentPolicy,
    // The strict profile pins PvP and custom payloads off; env cannot loosen it.
    allowPvp: serverProfile.strict ? false : envBool('ALLOW_PVP', defaultAgentPolicy.allowPvp),
    allowCommands: envBool('ALLOW_COMMANDS', defaultAgentPolicy.allowCommands),
    allowChat: envBool('ALLOW_CHAT', defaultAgentPolicy.allowChat),
    allowBlockBreaking: envBool('ALLOW_BLOCK_BREAKING', defaultAgentPolicy.allowBlockBreaking),
    allowBlockPlacement: envBool('ALLOW_BLOCK_PLACEMENT', defaultAgentPolicy.allowBlockPlacement),
    allowContainerTransfers: envBool('ALLOW_CONTAINER_TRANSFERS', defaultAgentPolicy.allowContainerTransfers),
    allowTrading: envBool('ALLOW_TRADING', defaultAgentPolicy.allowTrading),
    allowGenericGui: envBool('ALLOW_GENERIC_GUI', defaultAgentPolicy.allowGenericGui),
    allowCustomPayload: serverProfile.strict ? false : envBool('ALLOW_CUSTOM_PAYLOAD', defaultAgentPolicy.allowCustomPayload),
    allowedCustomPayloadChannels: envList('CUSTOM_PAYLOAD_CHANNELS'),
    maxCustomPayloadBytes: envInt('CUSTOM_PAYLOAD_MAX_BYTES', defaultAgentPolicy.maxCustomPayloadBytes, 1, 64 * 1024),
    protectedCenters,
    strict: serverProfile.strict,
    friends: serverProfile.friends,
    protection,
    selfDefense
  })
  console.error(`[mcp] profile=${serverProfile.name} auth=${authSettings.auth} version=${minecraftVersion ?? 'auto'} protection=${protection.enabled ? 'on' : 'off'}`)
  // Görev 31 (F2-7): offline login = names in game are not verified by the server; said once at start (both modes).
  const offlineWarning = offlineIdentityWarning(authSettings.auth)
  if (offlineWarning) console.error(offlineWarning)
  // A05-1: the MCP handshake and the status endpoint no longer wait for the
  // Minecraft login (a slow login used to fail the CLI's 30 s MCP start and
  // left the whole session without tools; a failed first login exited the
  // process). The login runs in the background after server.connect() through
  // the same classification/back-off path as reconnects; until it is done
  // tools answer NOT_CONNECTED. Knowledge starts with the configured version.
  let runtimeVersion = minecraftVersion || DEFAULT_MINECRAFT_VERSION
  let knowledge = new MinecraftKnowledge(runtimeVersion)

  const world = new WorldModel()
  for (const poi of memory.listPois(undefined, 500)) world.upsertPoi(poi, false)
  let lastEventAt = 0
  let lastEventIdsAt = new Set<string>()
  let refreshInFlight: Promise<Awaited<ReturnType<typeof body.observe>>> | undefined
  const { compositeSkills, generatedSkills, registry, runner } = createSkillSetup(ctx)
  const activeMcpControllers = new Set<AbortController>()
  const reflexSupervisorEnabled = envBool('MCP_REFLEX_SUPERVISOR', true)
  const reflexSupervisorPollMs = envInt('MCP_REFLEX_POLL_MS', 250, 100, 5_000)
  let reflexSupervisorRunning = false
  let reflexSupervisorTimer: ReturnType<typeof setInterval> | undefined
  let stopping = false
  // A dropped connection (keepalive timeout, server restart) used to leave the
  // MCP answering "body is not connected" until the service was restarted.
  // Kicks are classified first: a duplicate login (shared account), a ban or
  // an anti-cheat kick stops reconnecting for good (reconnecting would kick
  // the other player or deepen the ban); other drops back off. Throttle,
  // idle and Sonar "verification passed" kicks have their own slower budget.
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let reconnecting = false
  let connectPromise: Promise<void> | undefined
  // A08-3/A09-5: the Grim patches must be in node_modules; public_strict refuses without them.
  let patchStatus: PatchStatus | undefined
  let connectionState = 'connecting'
  let nextReconnectAt: number | undefined
  let lastConnectionIssue: { category: string; text: string; at: number; reconnect: boolean } | undefined
  const { enforceStateFile, loginsPerHour, reconnectPolicy, startConnection, stateFile, stateStore, stopReconnecting } = createConnection(ctx)
  // Player hits feed the self-defense tracker (the reflex decides flee/fight).
  rawBody.onPlayerAttack((info) => selfDefense.recordHit({ username: info.username, health: info.health, distance: info.distance, at: info.at }))
  let lastReflexActionAt = 0
  let lastNightShelterAt = 0
  let lastClientActivityAt = Date.now()
  let reflexSupervisorState: {
    lastDecision?: ReflexDecision
    lastActionAt?: number
    lastResult?: { ok: boolean; code: string; message: string }
    backoffUntil?: number
    respawnShelter?: { deathSequence: number; threat: string; code: string; fallback?: string; at: number }
  } = {}
  let respawnShelterHandledSequence: number | undefined
  const { defendSkip, defendSkipIds, defendSuppressedBy, housekeeping, nightShelterIntervalMs, recordReflexOutcome, reflexBackoff, retreatLog, retreatSkip, retreatSkipIds, retreatSkipMs, retreatStalemateCount, retreatStalemateWindowMs, runDefend, runningSkillIds } = createReflexHelpers(ctx)
  const { failureKey, failureLedger, refresh, skillParamSchema } = createRuntimeHelpers(ctx)

  const { reflexSupervisorTick, reflexSupervisorView } = createReflexSupervisor(ctx)

  const server = new McpServer(
    { name: 'minecraft-autonomous-agent', version: MCP_SERVER_VERSION },
    // Strict rules first so a client-side cut (4096 chars) never drops them (Gorev 5 A02-2).
    // Gorev 15: plugin mode adds identity/loop/memory notes and, opt-in, the Claude Code channel capability.
    {
      instructions: plugin.enabled
        ? buildPluginInstructions({ fastMode, strict: serverProfile.strict, ...plugin, hostWebTools: hostWebTools().tools, friends: plugin.friends.length ? plugin.friends : serverProfile.friends })
        : buildMcpInstructions({ fastMode, strict: serverProfile.strict }),
      ...(plugin.enabled && plugin.channels ? { capabilities: { experimental: { 'claude/channel': {} } } } : {})
    }
  )

  const { registerTool, registeredTools } = createToolRegistrar(ctx)

  registerObserveTools(ctx)

  registerCatalogTools(ctx)
  registerLibraryTools(ctx)

  registerLearningTools(ctx)

  // ---- Background jobs -------------------------------------------------
  // One job at a time: the body has a single pair of hands. A job repeats a
  // skill in ordinary bounded legs (each under the normal hard deadline and
  // failure ledger) while it reports progress, so the planner can wait
  // cheaply instead of re-issuing the same call every 15s.
  let backgroundJob: BackgroundJob | undefined
  const { climbSkills, fastBatchBudgetMs, jobView, maxBatchSteps, runSkillInputSchema, settleLeftoverPrimitive, skillCallSchema, skillDeadlineMs, startBackgroundJob, stopBackgroundJob } = createBackgroundJobs(ctx)

  let detachSetbackGuard: () => void = () => undefined
  const { setbackAttachTimer, setbackHoldWait } = createSetbackGuard(ctx)

  const { executeSkill, recoveryGuidance, runSkillView } = createSkillExecutor(ctx)

  registerRunSkillTool(ctx)

  registerMemoryTools(ctx)

  // ---- Gorev 15 plugin mode: memory, events, guide, stop/budget tools; prompts; channel push; event hub ----
  let pluginHub: HubClient | undefined
  let pluginSessionTimer: ReturnType<typeof setInterval> | undefined
  let pluginStateTimer: ReturnType<typeof setInterval> | undefined
  let pluginSessionEnd: (reason: string) => Promise<void> = async () => undefined
  installPluginMode(ctx)

  if (fastMode) {
    const fullOnlyTools = [
      'registry_snapshot', 'send_custom_payload', 'list_skills',
      'learning_status', 'learning_propose_composite', 'learning_validate_composite', 'learning_promote_composite',
      'learning_propose_generated', 'learning_validate_generated', 'learning_promote_generated',
      'capability_status', 'last_death', 'save_project_checkpoint', 'list_projects',
      'semantic_upsert', 'redstone_synthesize',
      'coordination_create_task', 'coordination_claim_task', 'coordination_list_tasks'
    ]
    for (const name of fullOnlyTools) registeredTools.get(name)?.disable()
  }

  const generatedSupport = generatedSkillsSupport()
  annotateGeneratedSkillsCapability(capabilityStatus, generatedSupport)
  if (!generatedSupport.supported) {
    for (const name of ['learning_propose_generated', 'learning_validate_generated', 'learning_promote_generated', 'learning_create_generated_skill']) registeredTools.get(name)?.disable()
    console.error(`[mcp] ${generatedSupport.reason}`)
  }

  if (reflexSupervisorEnabled) {
    reflexSupervisorTimer = setInterval(() => { void reflexSupervisorTick() }, reflexSupervisorPollMs)
    reflexSupervisorTimer.unref()
  }
  // A1 status-driven notifications (low health, durability, strangers): 1 Hz.
  const notifierTimer = eventPusher.enabled || plugin.enabled ? setInterval(() => {
    try {
      const status = rawBody.quickStatus()
      notifier.handleStatus({
        health: status.health, lifeState: status.lifeState, dimension: status.dimension, position: status.position,
        heldItem: status.heldItem, inventory: status.inventory, equipment: status.equipment as any,
        visiblePlayers: status.nearby.visiblePlayers.map((player) => ({ name: player.name, distance: player.distance }))
      })
    } catch { /* not connected */ }
  }, 1_000) : undefined
  notifierTimer?.unref()
  // ---- Safe quit (Gorev 7 E1) ----------------------------------------------
  // KARARLAR: no logout under a combat tag. Reflexes keep running while it waits (stopping stays false
  // until the quit itself, which also turns reconnecting off for this process).
  let safeQuitResult: SafeQuitResult | undefined
  const { safeQuit, statusServer, statusBody } = createSafeQuitAndStatus(ctx)

  // Log context: the running background job/skill on every file-log line.
  if (fileLog) {
    fileLog.context = () => {
      const job = backgroundJob?.state === 'running' ? backgroundJob : undefined
      return { skill: (job as any)?.skillId ?? rawBody.currentPrimitive(), job: job?.id }
    }
  }
  // A01-2: event-loop delay p50/p99/max once a minute (file log only).
  const stopLoopMonitor = fileLog ? startLoopMonitor(60_000) : undefined

  const transport = options.transport ?? new StdioServerTransport()
  const { shutdown } = createShutdown(ctx)
  transport.onclose = () => { void shutdown() }
  if (options.installSignalHandlers ?? true) {
    process.once('SIGINT', () => { void shutdown().finally(() => process.exit(0)) })
    process.once('SIGTERM', () => { void shutdown().finally(() => process.exit(0)) })
    // A stray rejection inside a Mineflayer plugin listener (e.g. a failed
    // window open awaited by a leftover packet handler) must not take the
    // bot offline; log it and keep serving.
    process.on('unhandledRejection', (reason) => {
      console.error('[mcp] unhandled rejection kept alive:', reason instanceof Error ? reason.stack ?? reason.message : reason)
    })
  }

  await server.connect(transport)
  console.error('Minecraft autonomous agent MCP server connected')
  // Gorev 26 (class 8a): only for the server's own stdio transport (an injected transport reports its own close).
  if (!options.transport && (options.installSignalHandlers ?? true) && stdinExitEnabled()) {
    watchStdinEnd(process.stdin, () => {
      console.error('[mcp] stdin closed (the client is gone): shutting down')
      const exit = (): never => process.exit(0)
      // Answers that are still on their way out are flushed first; a stuck or broken stdout cannot hold the exit.
      void shutdown().finally(() => {
        setTimeout(exit, 2_000).unref()
        process.stdout.once('error', exit)
        try { process.stdout.write('', exit) } catch { exit() }
      })
    })
  }
  pluginHub?.start()
  // A05-1: log in only now, in the background (status endpoint and tools are up).
  // Gorev 15: MCMATE_MCP_NO_CONNECT=1 never logs in (tools/list checks, plugin install checks).
  if (envBool('MCMATE_MCP_NO_CONNECT', false)) {
    connectionState = 'no_connect'
    rawBody.setConnectionState(connectionState)
    console.error('[mcp] MCMATE_MCP_NO_CONNECT=1: not logging in to Minecraft')
  } else startConnection()
  return { shutdown }
}

if (process.argv[1]?.endsWith('mcp-server.js')) {
  runMcpServer().catch((error) => {
    console.error(error)
    process.exit(1)
  })
}

