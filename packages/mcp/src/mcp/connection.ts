// Minecraft login, kick classification, reconnect ladder and persisted stop state. Moved from mcp-server.ts (Gorev 16).
import { maskSecrets } from '../secrets.js'
import { ReconnectPolicy, KickRetryBudget, type KickClassification, isPermanentStop, classifyKick } from '../kick-policy.js'
import { resolveStateFile, readConnectionState, ConnectionStateStore, STRICT_LOGINS_PER_HOUR, decideBoot } from '../connection-state.js'
import { checkPatches, patchFixCommand, patchSummary, safeCheckPatches, type PatchStatus } from '../patch-integrity.js'
import { isLoopbackHost, realServerLockDenial, forbiddenUsernameDenial } from '../real-server-lock.js'
import { logEvent } from '../mcp-log.js'
import { parseForbiddenAccounts } from '../account-lock.js'
import { MinecraftKnowledge } from '../minecraft-knowledge.js'
import { envBool, envInt } from './util.js'
import type { McpContext } from './context.js'

export function createConnection(ctx: McpContext, deps: { checkPatches?: () => PatchStatus } = {}) {
  // A05-2: the stop decision and the login budget live in a small state file
  // (MCMATE_STATE_FILE or ${AGENT_DB}.baglanti.json) so a restarted MCP/CLI
  // cannot log in again after "someone else logged in" or bypass the ladder.
  // Enforced on a real (non-loopback) public_strict server; on the local test
  // server it only reports, unless MCMATE_CONNECTION_LOCK=1 (older name MCAI_BAGLANTI_KILIDI) forces it.
  const stateFile = resolveStateFile()
  const persisted = readConnectionState(stateFile)
  if (persisted.problem) console.error(`[mcp-state] ignoring ${stateFile}: ${persisted.problem}`)
  const loopbackHost = isLoopbackHost(process.env.MINECRAFT_HOST)
  const enforceStateFile = ctx.serverProfile.strict && (!loopbackHost || envBool('MCMATE_CONNECTION_LOCK', envBool('MCAI_BAGLANTI_KILIDI', false)))
  const stateStore = new ConnectionStateStore(stateFile, persisted.value, (line) => console.error(line))
  // public_strict: fixed ladder 10 s, 30 s, 2 min, 10 min and at most 3
  // consecutive attempts, then stop (anti-bot filters blacklist IPs that
  // retry fast); at most 4 logins per rolling hour. local: exponential
  // backoff from MCP_RECONNECT_BASE_MS.
  const strictSchedule = process.env.MCP_RECONNECT_SCHEDULE_MS
    ? process.env.MCP_RECONNECT_SCHEDULE_MS.split(',').map(Number).filter((ms) => Number.isFinite(ms) && ms > 0)
      .map((ms, index) => Math.max(ms, ctx.serverProfile.limits.reconnectScheduleMs[index] ?? ctx.serverProfile.limits.reconnectScheduleMs.at(-1)!))
    : ctx.serverProfile.limits.reconnectScheduleMs
  const loginsPerHour = ctx.serverProfile.strict
    ? Math.min(STRICT_LOGINS_PER_HOUR, envInt('MCP_RECONNECT_MAX_PER_HOUR', STRICT_LOGINS_PER_HOUR, 1, 30))
    : envInt('MCP_RECONNECT_MAX_PER_HOUR', 5, 1, 30)
  const reconnectPolicy = new ReconnectPolicy({
    baseDelayMs: envInt('MCP_RECONNECT_BASE_MS', 30_000, 1_000, 600_000),
    maxAttemptsPerWindow: loginsPerHour,
    ...(enforceStateFile ? { initialAttempts: stateStore.loginAttempts() } : {}),
    ...(ctx.serverProfile.strict ? {
      schedule: strictSchedule,
      maxConsecutiveAttempts: ctx.serverProfile.limits.reconnectMaxConsecutive
    } : {})
  })
  const retryBudget = new KickRetryBudget()
  // Gorev 20 A30+C19(1): a check that throws counts as failed (unreadable list), never as "unchecked".
  ctx.patchStatus = safeCheckPatches(deps.checkPatches ?? (() => checkPatches()), (message) => console.error(`[mcp-patch] check failed: ${maskSecrets(message)}`))
  const fixCommand = patchFixCommand()
  if (!ctx.patchStatus.ok) console.error(`[mcp-patch] Grim patches ${patchSummary(ctx.patchStatus)}${ctx.serverProfile.strict ? ' -> public_strict refuses to log in' : ` (local profile: warning only; run npm install / ${fixCommand})`}`)
  let lastConnectedAt: number | undefined
  const fileState = (state: string): string => state === 'connected' ? 'online' : state
  const stopReconnecting = (classification: KickClassification): void => {
    ctx.connectionState = classification.stopState ?? 'stopped'
    ctx.nextReconnectAt = undefined
    ctx.rawBody.setConnectionState(ctx.connectionState)
    stateStore.setState(ctx.connectionState, `${classification.category}: ${maskSecrets(classification.text)}`)
    ctx.rawBody.emitSystemEvent('connection_stopped', ctx.connectionState, { category: classification.category, reason: maskSecrets(classification.text).slice(0, 300) })
    console.error(`[mcp] not reconnecting: ${ctx.connectionState} (${classification.category}) ${maskSecrets(classification.text).slice(0, 200)}`)
    logEvent('conn_stop', { state: ctx.connectionState, category: classification.category, permanent: isPermanentStop(ctx.connectionState), reason: maskSecrets(classification.text).slice(0, 300) }, 'warn')
  }
  const noteIssue = (classification: KickClassification): void => {
    ctx.lastConnectionIssue = { category: classification.category, text: maskSecrets(classification.text).slice(0, 300), at: Date.now(), reconnect: classification.reconnect }
  }
  // Checked before every login: real-server lock, the owner's account, patches.
  const preflight = (): KickClassification | undefined => {
    const lock = realServerLockDenial()
    if (lock) return { category: 'config', reconnect: false, stopState: 'stopped_real_server_locked', text: lock.message }
    const forbidden = forbiddenUsernameDenial(process.env.MINECRAFT_USERNAME ?? 'Agent', parseForbiddenAccounts(process.env.FORBIDDEN_ACCOUNTS))
    if (forbidden) return { category: 'forbidden_account', reconnect: false, stopState: 'stopped_forbidden_account', text: forbidden.message }
    if (ctx.serverProfile.strict && !ctx.patchStatus?.ok) return { category: 'config', reconnect: false, stopState: 'stopped_patches_missing', text: `PATCHES_MISSING: Grim patches ${ctx.patchStatus ? patchSummary(ctx.patchStatus) : 'unchecked'}; run ${fixCommand}` }
    return undefined
  }
  const onConnected = (kind: 'login' | 'reconnect'): void => {
    ctx.reconnecting = false
    ctx.connectionState = 'connected'
    ctx.nextReconnectAt = undefined
    lastConnectedAt = Date.now()
    // Gorev 20 A30(2): a failing step here (registry snapshot, notifier) is logged instead of becoming an
    // unhandled rejection that skips the rest of the bookkeeping.
    const step = (name: string, fn: () => void): void => {
      try { fn() } catch (error) {
        console.error(`[mcp] ${name} after ${kind} failed: ${maskSecrets(error)}`)
        logEvent('connected_step_failed', { kind, step: name, error: maskSecrets(error).slice(0, 200) }, 'warn')
      }
    }
    step('setConnectionState', () => ctx.rawBody.setConnectionState(ctx.connectionState))
    step('stateFile', () => stateStore.setState(fileState(ctx.connectionState), kind))
    step('registrySnapshot', () => {
      const serverVersion = ctx.rawBody.registrySnapshot().version
      if (serverVersion && serverVersion !== ctx.runtimeVersion) { ctx.runtimeVersion = serverVersion; ctx.knowledge = new MinecraftKnowledge(serverVersion) }
    })
    if (kind === 'reconnect') step('connection_restored', () => ctx.rawBody.emitSystemEvent('connection_restored', 'connected'))
    step('notifier', () => ctx.notifier.markConnected())
    console.error(kind === 'reconnect' ? '[mcp] reconnected to Minecraft' : `[mcp] logged in to Minecraft (version ${ctx.runtimeVersion})`)
  }
  // Every drop and failed login goes through the same decision.
  const handleDrop = (classification: KickClassification): void => {
    const decision = retryBudget.decide(classification, Date.now())
    if (!decision.reconnect) {
      stopReconnecting(decision.stopState && decision.stopState !== classification.stopState ? { ...classification, reconnect: false, stopState: decision.stopState } : classification)
      return
    }
    retryBudget.record(classification.category, Date.now())
    scheduleReconnect(decision.minDelayMs)
  }
  const attemptLogin = (kind: 'login' | 'reconnect'): void => {
    if (ctx.stopping || ctx.connectPromise || ctx.connectionState.startsWith('stopped')) return
    const refused = preflight()
    if (refused) { noteIssue(refused); stopReconnecting(refused); return }
    ctx.reconnecting = true
    const at = Date.now()
    if (kind === 'login') reconnectPolicy.recordWindowAttempt(at)
    else reconnectPolicy.recordAttempt(at)
    stateStore.recordLogin(at, `${kind} attempt`)
    logEvent('login_attempt', { kind, attemptsLastHour: reconnectPolicy.attemptsInWindow(at), consecutive: reconnectPolicy.consecutiveAttempts() })
    ctx.connectPromise = ctx.body.connect().then(
      () => onConnected(kind),
      (error) => {
        ctx.reconnecting = false
        const classification = classifyKick(ctx.rawBody.lastDisconnectInfo()?.kickReason ?? error)
        noteIssue(classification)
        console.error(`[mcp] ${kind === 'login' ? 'login' : 'reconnect'} attempt failed (${classification.category}): ${maskSecrets(error)}`)
        handleDrop(classification)
      }
    ).finally(() => { ctx.connectPromise = undefined })
  }
  const scheduleReconnect = (minDelayMs = 0, kind: 'login' | 'reconnect' = 'reconnect'): void => {
    if (ctx.stopping || ctx.reconnectTimer || ctx.connectionState.startsWith('stopped')) return
    if (kind === 'reconnect' && reconnectPolicy.exhausted()) {
      stopReconnecting({ category: 'transient', reconnect: false, stopState: 'stopped_reconnect_limit', text: `${reconnectPolicy.consecutiveAttempts()} consecutive reconnect attempts failed; waiting for a human` })
      return
    }
    const delayMs = Math.max(kind === 'reconnect' ? reconnectPolicy.nextDelay(Date.now()) : 0, minDelayMs)
    ctx.nextReconnectAt = Date.now() + delayMs
    ctx.connectionState = 'reconnecting'
    ctx.rawBody.setConnectionState(ctx.connectionState)
    stateStore.setState('reconnecting', `next ${kind} in ${Math.round(delayMs / 1000)}s`)
    ctx.rawBody.emitSystemEvent('connection_reconnect_scheduled', 'reconnecting', { delayMs, attemptsInLastHour: reconnectPolicy.attemptsInWindow(Date.now()) })
    console.error(`[mcp] ${kind === 'login' ? 'logging in' : 'reconnecting'} in ${Math.round(delayMs / 1000)}s`)
    logEvent('reconnect_scheduled', { kind, delayMs, attemptsLastHour: reconnectPolicy.attemptsInWindow(Date.now()), consecutive: reconnectPolicy.consecutiveAttempts() })
    ctx.reconnectTimer = setTimeout(() => {
      ctx.reconnectTimer = undefined
      if (ctx.stopping) return
      attemptLogin(kind)
    }, delayMs)
    ;(ctx.reconnectTimer as any).unref?.()
  }
  // First login of this process (called after the MCP handshake).
  const startConnection = (): void => {
    const now = Date.now()
    const boot = decideBoot(persisted.value, now, { enforce: enforceStateFile, schedule: ctx.serverProfile.strict ? strictSchedule : [], maxPerHour: loginsPerHour })
    for (const warning of boot.warnings) console.error(`[mcp-state] ${enforceStateFile ? '' : 'not enforced on this profile/host: '}${warning}`)
    if (boot.blocked) {
      ctx.connectionState = boot.state ?? 'stopped'
      ctx.rawBody.setConnectionState(ctx.connectionState)
      ctx.lastConnectionIssue = { category: 'persisted', text: boot.reason ?? '', at: now, reconnect: false }
      ctx.rawBody.emitSystemEvent('connection_stopped', ctx.connectionState, { category: 'persisted', reason: boot.reason ?? '' })
      console.error(`[mcp] not logging in: ${ctx.connectionState} is persisted in ${stateFile}; after a human checked why, delete that file (or run: mcmate start --reset-connection) to allow logins again`)
      logEvent('conn_stop', { state: ctx.connectionState, category: 'persisted', permanent: true, reason: boot.reason }, 'warn')
      return
    }
    if (boot.delayMs > 0) scheduleReconnect(boot.delayMs, 'login')
    else attemptLogin('login')
  }
  ctx.rawBody.onLifecycle((event) => {
    if (event.type !== 'disconnect' || ctx.stopping || ctx.reconnecting) return
    const info = ctx.rawBody.lastDisconnectInfo()
    const classification = classifyKick(info?.kickReason ?? info?.error ?? info?.endReason ?? '')
    noteIssue(classification)
    reconnectPolicy.recordConnectionEnded(lastConnectedAt, Date.now())
    ctx.rawBody.emitSystemEvent('connection_lost', classification.category, { reason: maskSecrets(classification.text).slice(0, 300), reconnect: classification.reconnect })
    logEvent('conn_lost', { category: classification.category, reconnect: classification.reconnect, upMs: lastConnectedAt ? Date.now() - lastConnectedAt : null, reason: maskSecrets(classification.text).slice(0, 300) }, 'warn')
    if (!classification.reconnect) { stopReconnecting(classification); return }
    console.error(`[mcp] Minecraft connection lost (${classification.category}); backing off`)
    handleDrop(classification)
  })
  return { enforceStateFile, loginsPerHour, reconnectPolicy, startConnection, stateFile, stateStore, stopReconnecting }
}
