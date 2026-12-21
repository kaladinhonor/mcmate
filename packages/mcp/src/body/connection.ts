// Connect / disconnect lifecycle of MineflayerBody.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import { Vec3 as McVec3 } from 'vec3'
import { randomUUID } from 'node:crypto'
import { installOwnVelocityFix } from '../own-velocity-fix.js'
import { applyVanillaProtocolFixes, installSignClaimWhenReady, installVanillaSignEditor, QueueTracker, trackServerQueue } from './vanilla-client.js'
import { installResourcePack } from './resource-pack.js'
import { createRequire } from 'node:module'
import { MeleeController } from '../melee-controller.js'
import { countsForDensity, manMadeBlockIds } from '../block-protection.js'
import { installStrictGuardsWhenReady, type StrictGuardHandle } from '../strict-guards.js'
import { attackCooldownMs } from '../human-limits.js'
import { maskSecrets } from '../secrets.js'
import { applyMsTitleToClient, msTitleOptions } from '../ms-title.js'
import { installAccountLock } from '../account-lock.js'
import { forbiddenUsernameDenial } from '../real-server-lock.js'
import { customClickPacketId, encodeCustomClick, installDialogLogin, installServerLogin } from '../server-login.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import type { DisconnectInfo } from './types.js'
import { entityInLineOfSight, nodeRequire, mineflayer, pathfinder, goals, toolPlugin, hawkEyePlugin, viewDistanceChunks } from './shared.js'

/** A18(2): messagestr carries the chat position ('chat' | 'system' | 'game_info') so player chat never drives the login. */
export function serverLoginText(bot: Pick<Bot, 'on' | 'removeListener'>, listener: (text: string, position?: string) => void): () => void {
  const h = (message: string, position?: string): void => listener(message, position)
  bot.on('messagestr', h as any)
  return () => bot.removeListener('messagestr', h as any)
}

/** Görev 44 D1: default wait in a server join queue, minutes. */
export const DEFAULT_QUEUE_WAIT_MIN = 120

/**
 * Görev 43 C / 44 D1: the hard limit of a login in a server join queue, whole minutes (MCMATE_QUEUE_WAIT_MIN, default 120,
 * at most 1440). A fraction is rounded to a whole minute, at least 1: the Colab CLI sends the same whole number to the VM,
 * so 0.4 can no longer become 0 there and fall back to the default. tools/mcmate/colab-remote.mjs queueWaitMin is the twin.
 */
export function queueWaitMin(env: NodeJS.ProcessEnv = process.env): number {
  const raw = Number(env.MCMATE_QUEUE_WAIT_MIN)
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_QUEUE_WAIT_MIN
  return Math.min(24 * 60, Math.max(1, Math.round(raw)))
}

export function queueWaitMs(env: NodeJS.ProcessEnv = process.env): number {
  return queueWaitMin(env) * 60_000
}

interface SpawnWaitBot {
  once(event: string, listener: (...args: any[]) => void): unknown
  removeListener(event: string, listener: (...args: any[]) => void): unknown
}

/**
 * Görev 43 C / 44 D1: resolves at the first real `spawn`, and only then. Rejects when the connection errors, ends or is
 * kicked; when no spawn and no queue line came within `initialMs`; and when the hard limit `queueWaitMs` is over while the
 * bot is still in the server queue (`QUEUE_TIMEOUT:`, classified as stopped_queue_timeout, never an automatic re-login:
 * a new login would start at the back of the queue). While queue lines have been seen the bot stays connected: a proxy
 * waiting world sends no spawn, so a login that is not stuck must not be dropped, or its place in the queue is lost. The
 * limit is fixed at the start (it does not move with the queue's progress) and the check is exact, not rounded to 20 s.
 */
export function waitForSpawn(
  bot: SpawnWaitBot,
  queue: Pick<QueueTracker, 'current'>,
  opts: { queueWaitMs: number; initialMs?: number; now?: () => number; timers?: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void } }
): Promise<void> {
  const now = opts.now ?? Date.now
  const timers = opts.timers ?? { set: (fn, ms) => setTimeout(fn, ms), clear: (h) => clearTimeout(h as any) }
  const initialMs = opts.initialMs ?? 20_000
  const deadline = now() + opts.queueWaitMs
  return new Promise<void>((resolve, reject) => {
    let timer: unknown
    const onSpawn = (): void => { cleanup(); resolve() }
    const onError = (error: Error): void => { cleanup(); reject(new Error(maskSecrets(error?.message ?? error))) }
    const onEnd = (reason: string): void => { cleanup(); reject(new Error(maskSecrets(`Connection ended before spawn: ${reason || 'unknown reason'}`))) }
    const onKicked = (reason: unknown): void => { cleanup(); reject(new Error(maskSecrets(`Kicked before spawn: ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`))) }
    const arm = (ms: number): void => {
      timer = timers.set(() => {
        if (!queue.current()) { cleanup(); reject(new Error('Timed out waiting for initial spawn')); return }
        const left = deadline - now()
        if (left > 0) { arm(Math.min(initialMs, left)); return }
        cleanup()
        reject(new Error(`QUEUE_TIMEOUT: still in the server queue after ${Math.round(opts.queueWaitMs / 60_000)} min (MCMATE_QUEUE_WAIT_MIN); not logging in again, a new login would start at the back of the queue`))
      }, ms)
    }
    const cleanup = (): void => {
      timers.clear(timer)
      bot.removeListener('spawn', onSpawn)
      bot.removeListener('error', onError)
      bot.removeListener('end', onEnd)
      bot.removeListener('kicked', onKicked)
    }
    arm(initialMs)
    bot.once('spawn', onSpawn)
    bot.once('error', onError)
    bot.once('end', onEnd)
    bot.once('kicked', onKicked)
  })
}

export async function connect(body: MineflayerBody): Promise<void> {
  if (body.bot) return
  // Defense in depth (A05-2): once the MCP stopped reconnecting (shared
  // account in use, ban, captcha...) no code path may log in again.
  if (body.connectionState.startsWith('stopped')) throw new Error(`CONNECTION_STOPPED: ${body.connectionState}; a human has to clear it before the bot logs in again`)
  // A06-8: the owner's account is refused in every auth mode, before any socket.
  const forbiddenName = forbiddenUsernameDenial(body.options.username, body.options.forbiddenAccounts ?? [])
  if (forbiddenName) {
    body.pushEvent('forbidden_account', body.options.username)
    throw new Error(forbiddenName.message)
  }
  body.connectionSessionId = randomUUID()
  body.stateRevision = 0
  body.lastAliveInventorySnapshot = []
  body.lastAliveMainhand = null
  body.lastDisconnect = undefined
  let createdBot: Bot | undefined
  let authFailure: Error | undefined
  // Gorev 13: same Microsoft title as tools/ms-login.cjs (Java, no title auth); see ms-title.ts.
  const msTitle = (body.options.auth ?? 'offline') === 'microsoft' ? msTitleOptions() : undefined
  // Görev 43 A: the 26.3 SpawnInfo fields as vanilla writes them (varint), on the minecraft-data copy minecraft-protocol compiles.
  try {
    const protocolRequire = createRequire(nodeRequire.resolve('minecraft-protocol'))
    applyVanillaProtocolFixes(body.options.version, (v) => protocolRequire('minecraft-data')(v)?.protocol)
  } catch (error) { console.error(`[mcp-conn] protocol fix not applied: ${maskSecrets(error)}`) }
  const bot = mineflayer.createBot({
    ...(msTitle ? { authTitle: msTitle.authTitle, deviceType: msTitle.deviceType, flow: msTitle.flow } : {}),
    host: body.options.host,
    port: body.options.port,
    username: body.options.username,
    auth: body.options.auth ?? 'offline',
    version: body.options.version,
    profilesFolder: body.options.profilesFolder,
    // A01-5: ask for a small view distance (mineflayer's default 'far' = 12
    // chunks). The server sends min(server, client); perception queries use
    // at most 128 blocks, so 8 chunks keeps them covered. MCAI_VIEW_DISTANCE overrides.
    viewDistance: viewDistanceChunks(),
    logErrors: false,
    // Never let prismarine-auth print a device code to stdout (it would
    // corrupt the stdio MCP stream). Without interactive login the cached
    // profile must be valid; otherwise fail with AUTH_REQUIRED.
    onMsaCode: (data: any) => {
      if (body.options.authInteractive) {
        console.error(`[auth] Microsoft girisi gerekli: ${String(data?.verification_uri ?? 'https://www.microsoft.com/link')} adresinde kodu girin: ${String(data?.user_code ?? '?')}`)
        return
      }
      authFailure = new Error('AUTH_REQUIRED: Microsoft oturum onbellegi gecersiz ya da yok; MINECRAFT_PROFILES_FOLDER icin elle giris (MINECRAFT_AUTH_INTERACTIVE=1) gerekli')
      body.pushEvent('auth_required', 'microsoft')
      try { createdBot?.emit('error', authFailure) } catch { /* connect() reports it */ }
      try { createdBot?.end('auth required') } catch { /* best effort */ }
    }
  } as any)
  createdBot = bot
  void authFailure
  if (msTitle && !applyMsTitleToClient((bot as any)._client, msTitle)) console.error('[auth] uyari: Microsoft authflow bulunamadi; title ayari uygulanamadi')
  // P12: own velocity from 26.x lpVec3 motion packets (mineflayer divides it by 8000 again).
  installOwnVelocityFix(bot)
  // Görev 43 B: answer the sign editor like a vanilla client (text unchanged). Görev 44 B2: a sign the bot writes itself
  // (bot.updateSign) is its own answer: the pending automatic close of that sign is cancelled.
  let signsAnswered = 0
  const signEditor = installVanillaSignEditor((bot as any)._client, { onSent: () => { if (++signsAnswered === 1) console.error('[mcp-conn] sign editor closed unchanged (vanilla behaviour)') } })
  // G�rev 45: bot.updateSign does not exist yet (mineflayer loads its plugins on the next tick): wrapped once they are ready.
  installSignClaimWhenReady(bot as any, signEditor)
  // Gorev 48: a server resource pack is accepted, downloaded and discarded like a vanilla client does (mineflayer's own
  // configuration-state auto-answer is replaced). Unanswered, a verification plugin kicks after ~5 s ("Kaynak paketi dogrulanamadi").
  const resourcePacks = installResourcePack(bot as any, (bot as any)._client, {
    version: body.options.version ?? '26.3',
    // Gorev 50: pack downloads go to public addresses only, checked at connect time. A game server on a private or
    // loopback address may serve its own pack: only the address of this Minecraft connection is allowed as well.
    allowAddresses: () => [(bot as any)._client?.socket?.remoteAddress],
    // Explicit user allowlist (host names whose addresses may be private), comma separated.
    allowHosts: String(process.env.MCMATE_RESOURCE_PACK_ALLOW_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean),
    log: (line) => console.error(`[mcp-conn] ${line}`)
  })
  bot.once('end', () => resourcePacks())
  // Görev 43 C: a proxy join queue in a waiting world is not the game yet. Görev 44 D4: it ends only with the real `spawn`
  // or with the end of the connection (end / kick), which also drops body.serverQueue; never by a respawn or by silence.
  const queue = new QueueTracker()
  body.serverQueue = queue
  trackServerQueue(bot as any, queue, {
    log: (line) => console.error(`[mcp-conn] ${line}`),
    onEnd: () => { if (body.serverQueue === queue) body.serverQueue = undefined }
  })
  // Gorev 7 D devri: hooks that must see the very first packets (setback storm guard) attach here.
  try { body.options.onBotCreated?.(bot) } catch { /* a guard must not break the login */ }
  // Dialogs (show_dialog) arrive during configuration, before spawn: hook the raw client now.
  installDialogLogin({
    client: (bot as any)._client,
    sendClick: (id, value) => {
      const client = (bot as any)._client
      const protocol = (bot as any).registry?.protocol ?? nodeRequire('minecraft-data')(body.options.version ?? '26.3').protocol
      const packetId = customClickPacketId(protocol, client.state)
      if (packetId === undefined) throw new Error(`custom_click_action unknown in state ${client.state}`)
      client.writeRaw(encodeCustomClick(packetId, id, value))
    },
    passwordFile: body.options.serverLoginPasswordFile,
    event: (status, payload = {}) => body.pushEvent(status === 'dialog_shown' ? 'dialog_shown' : 'server_login', status, undefined, payload)
  })
  if ((body.options.auth ?? 'offline') === 'microsoft') {
    // Checked between the Microsoft token and the TCP connect: a forbidden
    // profile (the owner's own account) never reaches the server.
    installAccountLock((bot as any)._client, body.options.forbiddenAccounts ?? [], (name) => {
      body.pushEvent('forbidden_account', name)
      console.error(`[auth] FORBIDDEN_ACCOUNT: oturum acilan profil yasakli (${name}); sunucuya baglanilmiyor`)
    })
  }
  const profile = body.options.profile
  bot.loadPlugin(pathfinder)
  bot.loadPlugin(toolPlugin)
  if (!profile || profile.allowHawkeye) bot.loadPlugin(hawkEyePlugin)
  if (profile && (profile.strict || profile.protection) && body.options.protection) {
    const protection = body.options.protection
    protection.setScanner((_dimension, center, radius, limit) => {
      if (body.bot !== bot) return []
      if (body.densityIds?.bot !== bot) {
        const blocks = ((bot.registry as any)?.blocksArray ?? []) as Array<{ id: number; name: string }>
        body.densityIds = { bot, ids: manMadeBlockIds(blocks.filter((block) => countsForDensity(block.name))) }
      }
      if (body.densityIds.ids.length === 0) return []
      return bot.findBlocks({ point: new McVec3(center.x, center.y, center.z), matching: body.densityIds.ids, maxDistance: radius, count: limit })
        .map((p) => ({ x: p.x, y: p.y, z: p.z }))
    })
    body.strictGuards = undefined
    installStrictGuardsWhenReady(bot, profile, {
      protection,
      sprint: body.sprintWindow,
      selfDefenseAllows: (username) => body.options.selfDefense?.allows(username) ?? false,
      canSeeEntity: (entity) => body.perceptionMode === 'omniscient_client' || entityInLineOfSight(bot, entity),
      onDenied: (code, message) => body.pushEvent('policy_denied', code, undefined, { message: message.slice(0, 300) }),
      quietUntil: () => body.quietUntil
    }, (handle) => { if (createdBot === bot) body.strictGuards = handle })
  } else {
    body.strictGuards = undefined
  }
  ;(bot as any).canSeeEntity = (entity: any): boolean => entityInLineOfSight(bot, entity)
  body.nonDestructiveMovementProfile = undefined
  body.breakSafetyMovementProfile = undefined
  body.configurePluginMovements(bot)
  body.melee = new MeleeController(bot, () => body.nonDestructiveMovements(bot), (entity, range) => new goals.GoalFollow(entity, range),
    profile?.strict
      ? { cooldownFor: () => Math.max(attackCooldownMs(bot.heldItem?.name), Math.ceil(1000 / profile.limits.maxCps)), attackRange: 3.0, forceLook: false }
      : {})
  body.bot = bot
  body.attachEvents(bot)
  if (body.options.serverLoginPasswordFile) {
    installServerLogin({
      passwordFile: body.options.serverLoginPasswordFile,
      send: (command) => {
        const raw = (bot as any).__mcaiRawChat ?? bot.chat.bind(bot)
        raw(command)
      },
      onText: (listener) => serverLoginText(bot, listener),
      event: (status, payload = {}) => body.pushEvent('server_login', status, undefined, payload)
    })
  }
  try {
    // Görev 43 C / 44 D1: a proxy waiting world sends no spawn; while queue lines have been seen the login is not stuck
    // and the connection is kept (a reconnect would start again at the back). Hard limit: waitForSpawn.
    await waitForSpawn(bot as any, queue, { queueWaitMs: queueWaitMs() })
    body.connectedAt = Date.now()
    body.connectionState = 'connected'
    const quietMs = body.options.profile?.strict ? body.options.profile.limits.loginQuietMs : 0
    body.quietUntil = quietMs > 0 ? Date.now() + quietMs : 0
    if (quietMs > 0) body.pushEvent('login_quiet', 'self', undefined, { ms: quietMs })
    body.captureAliveInventory(bot)
    // `spawn` can fire before the surrounding chunk data has reached Mineflayer.
    // Waiting here prevents the first structured observation from being an empty world.
    // Slow chunk delivery (26.3 reconnects, a busy server) is not a failed
    // login: dropping the fresh connection here would mean a quick
    // join/leave/rejoin cycle that anti-bot filters punish. Wait a bounded
    // time and carry on; observations simply see fewer blocks at first.
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => { console.error('[mcp-conn] initial chunks still loading after 20s; continuing'); resolve() }, 20_000)
      bot.waitForChunksToLoad().then(
        () => { clearTimeout(timer); resolve() },
        (error) => {
          clearTimeout(timer)
          console.error(`[mcp-conn] initial chunk wait: ${maskSecrets(error)}; continuing`)
          resolve()
        }
      )
    })
    if (body.bot !== bot) throw new Error(maskSecrets(`Connection ended while loading chunks: ${(body.lastDisconnect as DisconnectInfo | undefined)?.endReason ?? 'unknown'}`))
  } catch (error) {
    body.bot = undefined
    resetBotState(body)
    body.lastDisconnect = { ...(body.lastDisconnect ?? {}), at: Date.now(), error: maskSecrets(error) }
    try { bot.end('Agent connection failed') } catch { /* best effort */ }
    // client.end() arms a 30 s force-close timer that nobody clears when the
    // socket is already gone (refused/ended); the login failed anyway.
    try { (bot as any)._client?.socket?.destroy() } catch { /* best effort */ }
    clearTimeout((bot as any)._client?.closeTimer)
    throw new Error(maskSecrets(error))
  }
}

/**
 * Gorev 20 A38(3): per-bot state that must not outlive a connection. The strict guards were only
 * uninstalled on a failed connect, the density id cache held the old Bot, and a door-close started just
 * before the drop left closingDoor=true forever (its lookAt never settles without physics ticks), so the
 * next session never closed a door again. Called on disconnect and on a failed connect; the `end` event
 * handler (body/events.ts) may call it too.
 */
export function resetBotState(body: MineflayerBody): void {
  try { (body.strictGuards as StrictGuardHandle | undefined)?.uninstall() } catch { /* best effort */ }
  body.strictGuards = undefined
  // G�rev 45: the real-spawn signal of the connection that is being reset (/status connected needs it).
  body.hasSpawned = false
  body.densityIds = undefined
  body.closingDoor = false
  body.doorsToClose.clear()
}

export async function disconnect(body: MineflayerBody): Promise<void> {
  const bot = body.bot
  if (!bot) return
  body.actionController?.abort(new Error('Body disconnected'))
  try { body.activeFlight?.stop('body-disconnect') } catch { /* best effort */ }
  try { bot.deactivateItem() } catch { /* best effort */ }
  try { bot.moveVehicle(0, 0) } catch { /* best effort */ }
  body.activeAction = null
  try { bot.pathfinder?.stop() } catch { /* best effort */ }
  try { body.melee?.stop() } catch { /* best effort */ }
  try { (bot as any).hawkEye?.stop?.() } catch { /* best effort */ }
  try { (bot as any).hawkEye?.stopRadar?.() } catch { /* best effort */ }
  try { bot.clearControlStates() } catch { /* best effort */ }

  await new Promise<void>((resolve) => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(forceTimer)
      clearTimeout(giveUpTimer)
      bot.removeListener('end', finish)
      resolve()
    }
    bot.once('end', finish)
    const forceTimer = setTimeout(() => {
      try { bot.end('Agent shutdown timeout') } catch { /* ignore */ }
    }, 1_500)
    const giveUpTimer = setTimeout(finish, 3_000)
    try { bot.quit('Agent shutdown') } catch { finish() }
  })
  // minecraft-protocol can leave a destroyed TCP handle referenced until the
  // socket's close bookkeeping finishes. The connection is already ended at
  // this point, so unref it to avoid keeping one-shot CLI/MCP processes alive.
  try {
    const socket = (bot as any)._client?.socket
    socket?.destroy?.()
    socket?.unref?.()
  } catch { /* best effort */ }
  body.bot = undefined
  resetBotState(body)
  body.melee = undefined
  body.dyingEntityIds.clear()
  body.nonDestructiveMovementProfile = undefined
  body.breakSafetyMovementProfile = undefined
  body.cachedRegistrySnapshot = undefined
}
