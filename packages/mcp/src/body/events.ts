// World event buffer and mineflayer event listeners (attachEvents).
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import type { RawPacket, MfBot, MfEntity, JavaRegistry } from './mf-types.js'
import { maskSecrets } from '../secrets.js'
import { logEvent } from '../mcp-log.js'
import type { Observation, Vec3, WorldEvent } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import type { PlayerAttackInfo } from './types.js'
import { hostileNames, now, v, distance, verifiedSenderName, entityInLineOfSight, cellInLineOfSight } from './shared.js'
import { installRespawnReset } from '../respawn-reset.js'
import { whisperSenderUuid } from './whisper-sender.js'
import { resetBotState } from './connection.js'
import { FAIRPLAY_HEARING_RADIUS, UNSEEN_EVENT_MARK, compassDirection, fairplayEnabled } from '../fairplay.js'

/** C33: how long a heard sound keeps a hidden mob "heard", and how close to the mob it must have been. */
export const HEARD_SOUND_MS = 10_000
export const HEARD_SOUND_RADIUS = 3
const HEARD_SOUND_MAX = 64

/** C33: remember a sound the client heard (position, or the entity it belongs to). */
export function recordHeardSound(body: MineflayerBody, sound: { x?: number; y?: number; z?: number; entityId?: number }): void {
  body.heardSounds.push({ at: now(), ...sound })
  if (body.heardSounds.length > HEARD_SOUND_MAX) body.heardSounds.splice(0, body.heardSounds.length - HEARD_SOUND_MAX)
}

/** C33: ids (of the given entities) that made a sound in the last HEARD_SOUND_MS near their current position. */
export function heardEntityIds(body: MineflayerBody, bot: Bot, ids: readonly number[], at = now()): number[] {
  const recent = body.heardSounds.filter((sound) => at - sound.at <= HEARD_SOUND_MS)
  if (!recent.length) return []
  return ids.filter((id) => {
    const entity = (bot.entities as any)?.[id]
    if (!entity?.position) return false
    return recent.some((sound) => sound.entityId === id || (sound.x != null && Math.hypot(sound.x - entity.position.x, sound.y! - entity.position.y, sound.z! - entity.position.z) <= HEARD_SOUND_RADIUS))
  })
}

/**
 * A27(1): fair-play mark for an event the player could not see when it happened (computed at event time, not later):
 * visible:false plus the heard direction when within hearing range. Undefined when the event is visible or the
 * check does not apply (omniscient perception, MCAI_FAIRPLAY=0).
 */
function unseenPayload(body: MineflayerBody, bot: Bot, position: Vec3 | undefined, visible: () => boolean): Record<string, unknown> | undefined {
  if (!position || body.perceptionMode !== 'human_equivalent' || !fairplayEnabled() || !bot.entity?.position) return undefined
  try { if (visible()) return undefined } catch { return undefined }
  const me = v(bot.entity.position)
  return distance(me, position) <= FAIRPLAY_HEARING_RADIUS ? { visible: false, heard: compassDirection(me, position) } : { visible: false }
}

export async function getEvents(body: MineflayerBody, after = 0): Promise<WorldEvent[]> {
  let low = body.eventBufferStart
  let high = body.eventBuffer.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (body.eventBuffer[mid]!.at <= after) low = mid + 1
    else high = mid
  }
  return body.eventBuffer.slice(low)
}

export function attachEvents(body: MineflayerBody, bot: Bot): void {
  // Connection diagnostics: the server once dropped the agent with "Timed out"
  // (no keep-alive reply for ~15s) right after a death, cause unknown. Log
  // enough on every disconnect to tell a blocked event loop, a stalled socket
  // and a server-side stop apart.
  const client = bot._client
  const connectedAt = Date.now()
  const conn = { packetAt: connectedAt, packetName: '', keepAliveInAt: 0, keepAliveOutAt: 0, deathAt: 0, maxLagMs: 0, maxLagAt: 0 }
  client.on('packet', (_data: unknown, meta: { name?: string }) => {
    conn.packetAt = Date.now()
    conn.packetName = String(meta?.name ?? '')
    if (meta?.name === 'keep_alive') conn.keepAliveInAt = conn.packetAt
  })
  const rawWrite = client.write.bind(client)
  client.write = (name: string, params: unknown) => {
    if (name === 'keep_alive') conn.keepAliveOutAt = Date.now()
    return rawWrite(name, params)
  }
  let lagExpected = Date.now() + 500
  const lagTimer = setInterval(() => {
    const at = Date.now()
    const lag = at - lagExpected
    lagExpected = at + 500
    if (lag > conn.maxLagMs || at - conn.maxLagAt > 60_000) { conn.maxLagMs = Math.max(0, lag); conn.maxLagAt = at }
    // A01-2: every stall over 150 ms goes to the file log with the running
    // primitive (the log context adds the skill/job); > 2 s also to stderr.
    if (lag > 150) logEvent('loop_stall', { lagMs: lag, primitive: body.activeAction?.skillId ?? null, hp: bot.health ?? null }, lag > 1_000 ? 'warn' : 'info')
    if (lag > 2_000) console.error(`[mcp-conn] event loop blocked ${lag}ms action=${body.activeAction?.skillId ?? 'none'}`)
  }, 500)
  lagTimer.unref()
  bot.on('death', () => { conn.deathAt = Date.now() })
  const ago = (t: number): string => (t ? `${Date.now() - t}ms` : 'never')
  const report = (kind: string, reason: unknown): void => {
    const socket = client?.socket
    console.error(`[mcp-conn] ${kind} reason=${typeof reason === 'string' ? reason : JSON.stringify(reason ?? null)?.slice(0, 200)}`
      + ` up=${ago(connectedAt)} lastPacket=${conn.packetName}@${ago(conn.packetAt)} keepAliveIn=${ago(conn.keepAliveInAt)} keepAliveOut=${ago(conn.keepAliveOutAt)}`
      + ` death=${ago(conn.deathAt)} hp=${bot.health ?? '?'} action=${body.activeAction?.skillId ?? 'none'}`
      + ` maxLag60s=${conn.maxLagMs}ms socket=${socket ? `destroyed:${socket.destroyed} writable:${socket.writable} buffered:${socket.writableLength}` : 'none'} state=${client?.state ?? '?'}`)
  }
  bot.on('error', (error) => report('error', error instanceof Error ? error.message : String(error)))
  bot.on('kicked', (reason) => report('kicked', reason))
  bot.on('end', (reason) => { clearInterval(lagTimer); report('end', reason) })
  // Mineflayer 4.39 currently assigns bot.oxygenLevel from *any* entity's
  // air_supply metadata. Internal plugins are injected on `inject_allowed`, so
  // install our guard after that injection: our raw packet listener must run
  // after entities.js, otherwise entities.js simply overwrites our correction.
  bot.once('inject_allowed', () => {
    let selfOxygenLevel = typeof bot.oxygenLevel === 'number' ? bot.oxygenLevel : 20
    ;bot._client.on('entity_metadata', (packet: RawPacket) => {
      const entity = bot.entities[packet?.entityId]
      if (entity && packet?.entityId === bot.entity?.id) {
        const entityName = typeof entity.name === 'string' ? entity.name : 'player'
        const metadataKeys = (bot.registry as JavaRegistry).entitiesByName?.[entityName]?.metadataKeys as string[] | undefined
        if (metadataKeys) {
          const airEntry = (packet.metadata ?? []).find((entry: { key?: number }) => typeof entry?.key === 'number' && metadataKeys[entry.key] === 'air_supply')
          if (typeof airEntry?.value === 'number') selfOxygenLevel = Math.max(0, Math.min(20, Math.round(airEntry.value / 15)))
        }
      }
      bot.oxygenLevel = selfOxygenLevel
    })
    // Gorev 18 U2: air and effects reset on respawn/login (the server does not resend defaults).
    installRespawnReset(bot._client, bot as any, (air) => { selfOxygenLevel = air })
  })
  // mineflayer only clears bot.vehicle when the bot's own id is listed in a
  // set_passengers packet; leaving a vehicle sends the vehicle's new
  // (empty) passenger list instead, so the client would believe it still rides.
  ;bot._client.on('set_passengers', ({ entityId, passengers }: { entityId: number; passengers: number[] }) => {
    const vehicle = (bot as MfBot).vehicle
    if (!vehicle || vehicle.id !== entityId || passengers.includes(bot.entity.id)) return
    ;(bot as MfBot).vehicle = null
    bot.entity.vehicle = null as any
    bot.emit('dismount' as any, vehicle)
  })
  ;bot._client.on('recipe_book_add', (packet: RawPacket) => body.trackRecipeBookAdd(bot, packet))
  ;bot._client.on('recipe_book_remove', (packet: RawPacket) => {
    for (const id of packet?.recipeIds ?? []) body.recipeBook.delete(Number(id))
  })
  bot.on('path_update' as any, (results: any) => body.lowerDoorwayNodes(bot, results?.path))
  bot.on('blockUpdate', (oldBlock, newBlock) => {
    body.trackOpenedDoor(bot, oldBlock, newBlock)
    body.invalidateBlockCandidateCacheForUpdate(oldBlock?.name, newBlock?.name)
    const oldName = String(oldBlock?.name ?? 'unknown')
    const newName = String(newBlock?.name ?? 'unknown')
    const naturalGrassCycle = (oldName === 'grass_block' && newName === 'dirt') || (oldName === 'dirt' && newName === 'grass_block')
    const position = newBlock?.position ? v(newBlock.position) : oldBlock?.position ? v(oldBlock.position) : undefined
    const nearby = position && body.bot ? distance(v(body.bot.entity.position), position) <= 24 : false
    if (oldName !== newName && !naturalGrassCycle && nearby) {
      body.pushEvent('block_update', `${oldName}->${newName}`, position, unseenPayload(body, bot, position, () => cellInLineOfSight(bot, position!)) ?? {})
    }
  })
  bot.on('chunkColumnLoad', () => body.invalidateBlockCandidateCache())
  bot.on('chunkColumnUnload', () => body.invalidateBlockCandidateCache())
  bot.on('physicsTick', () => {
    body.stateRevision++
    if (body.stateRevision % 5 === 0) body.captureAliveInventory(bot)
    if (body.stateRevision % 4 === 0) body.closeDoorsBehind(bot)
  })
  const recordEntityLifecycle = (type: 'entity_spawn' | 'entity_gone', entity: any): void => {
    const name = String(entity?.name ?? entity?.type ?? entity?.id ?? 'unknown')
    const position = entity?.position ? v(entity.position) : undefined
    const entityType = String(entity?.type ?? '')
    const isPlayer = entityType === 'player' || Boolean(entity?.username)
    const isHostile = hostileNames.has(name)
    const isItem = name === 'item' || entityType === 'object' && typeof entity?.getDroppedItem === 'function'
    const eventDistance = position && body.bot ? distance(v(body.bot.entity.position), position) : Number.POSITIVE_INFINITY
    // Persistent/brain-facing lifecycle events should describe locally
    // actionable changes, not every salmon/squid/passive mob entering chunks.
    if (isPlayer || isHostile && eventDistance <= 32 || isItem && eventDistance <= 10) {
      body.pushEvent(type, name, position, { entityId: typeof entity?.id === 'number' ? entity.id : undefined, ...unseenPayload(body, bot, position, () => entityInLineOfSight(bot, entity)) })
    }
  }
  bot.on('entitySpawn', (entity) => recordEntityLifecycle('entity_spawn', entity))
  bot.on('entityGone', (entity) => recordEntityLifecycle('entity_gone', entity))
  bot.on('entityHurt', (entity, source) => body.pushEvent(
    'entity_hurt',
    String(entity?.id ?? 'unknown'),
    entity?.position ? v(entity.position) : undefined,
    {
      name: String(entity?.name ?? entity?.type ?? 'unknown'),
      sourceId: source?.id != null ? Number(source.id) : undefined,
      sourceName: source ? String(source.name ?? source.type ?? 'unknown') : undefined,
      ...(entity === bot.entity ? {} : unseenPayload(body, bot, entity?.position ? v(entity.position) : undefined, () => entityInLineOfSight(bot, entity)))
    }
  ))
  bot.on('entityDead', (entity) => { if (entity?.id != null) body.dyingEntityIds.add(Number(entity.id)) })
  bot.on('entityGone', (entity) => { if (entity?.id != null) body.dyingEntityIds.delete(Number(entity.id)) })
  bot.on('entityDead', (entity) => body.pushEvent(
    'entity_dead',
    String(entity?.id ?? 'unknown'),
    entity?.position ? v(entity.position) : undefined,
    { name: String(entity?.name ?? entity?.type ?? 'unknown'), ...unseenPayload(body, bot, entity?.position ? v(entity.position) : undefined, () => entityInLineOfSight(bot, entity)) }
  ))
  // C33: sounds the client hears (mob steps, groans, block sounds); quick_status hearing uses them (fairplay.ts).
  bot.on('soundEffectHeard' as any, (_name: unknown, position: any) => {
    if (position && Number.isFinite(position.x)) recordHeardSound(body, { x: position.x, y: position.y, z: position.z })
  })
  bot.on('hardcodedSoundEffectHeard' as any, (_id: unknown, _category: unknown, position: any) => {
    if (position && Number.isFinite(position.x)) recordHeardSound(body, { x: position.x, y: position.y, z: position.z })
  })
  // Entity-attached sounds (no position in the packet); mineflayer has no event for them.
  ;bot._client?.on?.('entity_sound_effect', (packet: RawPacket) => {
    if (typeof packet?.entityId === 'number') recordHeardSound(body, { entityId: packet.entityId })
  })
  bot.on('health', () => {
    body.captureAliveInventory(bot)
    body.pushEvent('health', `hp=${bot.health};food=${bot.food}`)
    const active = (bot.pathfinder as any)?.movements
    if (active) body.applyMovementSafety(bot, active)
  })
  bot.on('spawn', () => {
    const wasRespawning = body.lifeState === 'respawning'
    body.lifeState = 'alive'
    if (!body.hasSpawned) {
      body.hasSpawned = true
      body.pushEvent('spawn', 'self', v(bot.entity.position), { initial: true })
      return
    }
    if (wasRespawning) {
      // A29(2e): the previous life's attacker must not tag the new life (death cause window, safe_quit combat tag).
      body.lastHurtBy = undefined
      body.justRespawnedUntil = now() + 15_000
      body.pushEvent('respawn', 'self', v(bot.entity.position), {
        deathSequence: body.deathSequence,
        lastDeathAt: body.lastDeathAt,
        lastDeathPosition: body.lastDeathPosition
      })
      body.emitLifecycle('respawn')
    }
    body.captureAliveInventory(bot)
  })
  bot.on('death', () => {
    const deathPosition = v(bot.entity.position)
    const entityState = bot.entity as MfEntity
    const recentHit = body.lastHurtBy && Date.now() - body.lastHurtBy.at <= 6_000 ? body.lastHurtBy : undefined
    // A29(2c): below the world floor the drops are destroyed whatever hit last (recover_* must not walk there).
    // Old: MCAI_DEATH_CAUSE_GATE=0.
    const minY = Number((bot as MfBot).game?.minY ?? -64)
    const inVoid = process.env.MCAI_DEATH_CAUSE_GATE !== '0' && Number.isFinite(deathPosition.y) && deathPosition.y < minY
    const cause = inVoid ? 'void' : recentHit
      ? (recentHit.player ? `player:${recentHit.name}` : recentHit.name)
      : entityState?.isInLava ? 'lava'
        : entityState?.isInWater && Number(bot.oxygenLevel ?? 20) <= 0 ? 'drowning'
          : Number(bot.food ?? 20) <= 0 ? 'starvation'
            : 'unknown'
    body.deathSequence++
    body.lastDeathAt = now()
    body.lastDeathPosition = deathPosition
    body.deathZones.recordDeath(deathPosition, String(bot.game.dimension ?? '') || undefined)
    body.lifeState = 'respawning'
    body.justRespawnedUntil = 0
    body.lastDeathInventory = body.lastAliveInventorySnapshot.map((item) => ({ name: item.name, count: item.count }))
    body.deathInventoryKeptCache = undefined
    body.pushEvent(
      'death',
      'self',
      deathPosition,
      {
        dimension: String(bot.game.dimension ?? 'unknown'),
        deathSequence: body.deathSequence,
        cause,
        inventory: body.lastAliveInventorySnapshot.map((item) => ({ ...item })),
        equipment: {
          mainhand: body.lastAliveMainhand ? { ...body.lastAliveMainhand } : null,
          worn: body.lastAliveWorn.map((item) => ({ ...item }))
        }
      }
    )
    // Death invalidates every mutation controller. Abort immediately so a
    // stale pathfinder/melee/use-item loop cannot continue after respawn.
    body.emitLifecycle('death')
    void body.cancelCurrentAction(`death:${body.deathSequence}`)
    body.activeAction = null
  })
  bot.on('playerJoined', (player) => {
    const name = String(player?.username ?? '')
    if (name && name !== bot.username) body.pushEvent('player_joined', name)
  })
  bot.on('playerLeft', (player) => {
    const name = String(player?.username ?? '')
    if (name && name !== bot.username) body.pushEvent('player_left', name)
  })
  bot.on('entityHurt', (entity, source) => {
    if (entity !== bot.entity) return
    body.lastHurtAt = Date.now()
    if (!source) return
    const player = source.type === 'player' || Boolean(source.username)
    body.lastHurtBy = { name: String(player ? (source.username ?? source.name) : (source.name ?? source.displayName ?? source.type ?? 'unknown')), player, at: Date.now() }
  })
  // A06-7: mineflayer derives chat/whisper senders from the rendered text with
  // a loose regex ("~Alice: hi", a clan tag or a /tellraw line all parse as
  // Alice). The `message` event fires just before the patterns run and
  // carries the player_chat sender UUID; only a sender resolved from that
  // UUID through the tab list counts as verified. System-message chat
  // (plugin formats) stays identityVerified:false and must not act as a friend.
  let lastChatMeta: { at: number; sender?: string; whisperSender?: string } | undefined
  // Görev 37 B3: an incoming whisper on an offline server is a profileless_chat packet; minecraft-protocol passes it
  // on with no sender UUID. The UUID is read from the server-written sender name (body/whisper-sender.ts) before
  // minecraft-protocol's own listener runs (prepend), and is handed only to the 'message' event of that same packet
  // and from there only to a 'whisper' (never to a public chat line).
  let profilelessSender: { at: number; uuid?: string } | undefined
  ;(bot as any)._client?.prependListener?.('profileless_chat', (packet: unknown) => {
    let uuid: string | undefined
    try { uuid = whisperSenderUuid((bot as any).registry, packet) } catch { uuid = undefined }
    profilelessSender = { at: Date.now(), uuid }
  })
  ;(bot as any).on('message', (_message: unknown, position: unknown, sender: unknown) => {
    const p = profilelessSender
    profilelessSender = undefined
    const hasSender = typeof sender === 'string' && !!sender
    const whisperSender = position === 'chat' && !hasSender && p && Date.now() - p.at < 2_000 ? p.uuid : undefined
    lastChatMeta = { at: Date.now(), sender: position === 'chat' && hasSender ? sender as string : undefined, ...(whisperSender ? { whisperSender } : {}) }
  })
  const chatIdentity = (username: string, whisper = false): { user: string; identityVerified: boolean; displayName?: string } => {
    const meta = lastChatMeta
    lastChatMeta = undefined
    const uuid = meta && Date.now() - meta.at < 2_000 ? (meta.sender ?? (whisper ? meta.whisperSender : undefined)) : undefined
    const account = uuid ? verifiedSenderName(bot, uuid) : undefined
    if (!account) return { user: username, identityVerified: false }
    return account.toLowerCase() === username.toLowerCase()
      ? { user: account, identityVerified: true }
      : { user: account, identityVerified: true, displayName: username }
  }
  bot.on('chat', (username, message) => {
    const identity = chatIdentity(username)
    body.pushEvent('chat', identity.user, undefined, { message, identityVerified: identity.identityVerified, ...(identity.displayName ? { displayName: identity.displayName } : {}) })
  })
  bot.on('whisper', (username, message) => {
    const identity = chatIdentity(username, true)
    body.pushEvent('whisper', identity.user, undefined, { message, identityVerified: identity.identityVerified, ...(identity.displayName ? { displayName: identity.displayName } : {}) })
  })
  bot.on('windowOpen', (window) => body.pushEvent('window_open', String(window?.type ?? 'unknown'), undefined, { title: String(window?.title ?? ''), id: window?.id }))
  bot.on('windowClose', (window) => body.pushEvent('window_close', String(window?.type ?? 'unknown'), undefined, { title: String(window?.title ?? ''), id: window?.id }))
  ;bot._client.on('custom_payload', (packet: RawPacket) => {
    const data = Buffer.isBuffer(packet?.data) ? packet.data : Buffer.from(packet?.data ?? [])
    body.pushEvent('custom_payload', String(packet?.channel ?? 'unknown'), undefined, {
      size: data.length,
      dataBase64: data.subarray(0, 4096).toString('base64'),
      truncated: data.length > 4096
    })
  })
  bot.on('error', (error) => {
    const message = maskSecrets(error instanceof Error ? error.message : String(error))
    if (body.bot === bot) body.lastDisconnect = { ...(body.lastDisconnect ?? { at: Date.now() }), at: Date.now(), error: message }
    body.pushEvent('connection_error', message)
  })
  bot.on('kicked', (reason) => {
    body.lastDisconnect = { ...(body.lastDisconnect ?? {}), at: Date.now(), kickReason: reason }
    body.pushEvent('kicked', maskSecrets(typeof reason === 'string' ? reason : JSON.stringify(reason)))
  })
  bot.on('entityHurt', (entity, source) => {
    if (entity !== bot.entity || !source) return
    const attacker = source.type === 'player' || source.username ? source : undefined
    if (!attacker) return
    const username = String(attacker.username ?? attacker.name ?? 'unknown')
    const info: PlayerAttackInfo = {
      username,
      attackerId: Number(attacker.id),
      health: Math.round(Number(bot.health ?? 0) * 10) / 10,
      distance: attacker.position ? Math.round(bot.entity.position.distanceTo(attacker.position) * 10) / 10 : -1,
      at: Date.now()
    }
    body.pushEvent('attacked_by_player', username, attacker.position ? v(attacker.position) : undefined, { attackerId: info.attackerId, health: info.health, distance: info.distance })
    for (const listener of [...body.playerAttackListeners]) {
      try { listener(info) } catch { /* listeners must not break event handling */ }
    }
  })
  bot.on('end', (reason) => {
    if (body.bot === bot) body.lastDisconnect = { ...(body.lastDisconnect ?? {}), at: Date.now(), endReason: maskSecrets(typeof reason === 'string' ? reason : String(reason ?? 'unknown')) }
    try { body.strictGuards?.pacer.clear() } catch { /* best effort */ }
    body.pushEvent('connection_end', maskSecrets(typeof reason === 'string' ? reason : String(reason ?? 'unknown')))
    if (body.bot !== bot) return
    if (body.connectionState === 'connected') body.connectionState = 'disconnected'
    body.emitLifecycle('disconnect')
    body.actionController?.abort(new Error(`Minecraft connection ended: ${typeof reason === 'string' ? reason : String(reason ?? 'unknown')}`))
    try { body.activeFlight?.stop('connection-ended') } catch { /* best effort */ }
    try { bot.deactivateItem() } catch { /* best effort */ }
    try { bot.moveVehicle(0, 0) } catch { /* best effort */ }
    body.activeAction = null
    try { body.melee?.stop(false) } catch { /* best effort */ }
    try { bot.clearControlStates() } catch { /* best effort */ }
    body.recipeBook.clear()
    body.invalidateBlockCandidateCache()
    body.actionController = undefined
    body.endFlight()
    body.bot = undefined
    // Gorev 20 A38(3): strict guards, density cache and the door-close state of this bot end with the connection.
    resetBotState(body)
    body.melee = undefined
    body.dyingEntityIds.clear()
    body.nonDestructiveMovementProfile = undefined
    body.breakSafetyMovementProfile = undefined
    body.cachedRegistrySnapshot = undefined
    body.lastAliveInventorySnapshot = []
    body.lastAliveMainhand = null
    body.lastAliveWorn = []
    body.lifeState = 'connecting'
    body.hasSpawned = false
    body.justRespawnedUntil = 0
  })
}

export function captureAliveInventory(body: MineflayerBody, bot: Bot): void {
  if (body.lifeState !== 'alive' || bot.health <= 0) return
  body.lastAliveInventorySnapshot = bot.inventory.items().map((item) => ({
    name: item.name,
    count: item.count,
    slot: item.slot
  }))
  body.lastAliveMainhand = bot.heldItem ? { name: bot.heldItem.name, count: bot.heldItem.count } : null
  // Armor (5-8) and offhand (45) are not part of inventory.items() but drop too.
  body.lastAliveWorn = [5, 6, 7, 8, 45].flatMap((slot) => {
    const item = bot.inventory.slots[slot]
    return item ? [{ name: item.name, count: item.count, slot }] : []
  })
}

export function windowObservation(body: MineflayerBody, window: any): Observation['openWindow'] {
  const bot = body.requireBot()
  const item = (entry: any, slot: number) => entry ? {
    name: String(entry.name),
    count: Number(entry.count ?? 0),
    slot: typeof entry.slot === 'number' ? entry.slot : slot,
    durabilityUsed: typeof entry.durabilityUsed === 'number' ? entry.durabilityUsed : undefined,
    durabilityMax: typeof entry.maxDurability === 'number' ? entry.maxDurability : undefined,
    nbt: entry.nbt,
    componentSummary: body.itemComponentSummary(bot, entry)
  } : null
  return {
    id: Number(window.id),
    type: typeof window.type === 'number' ? window.type : String(window.type),
    title: String(window.title ?? ''),
    inventoryStart: Number(window.inventoryStart ?? -1),
    inventoryEnd: Number(window.inventoryEnd ?? -1),
    hotbarStart: Number(window.hotbarStart ?? -1),
    craftingResultSlot: Number(window.craftingResultSlot ?? -1),
    selectedItem: item(window.selectedItem, -1),
    slots: (window.slots ?? []).map((entry: any, slot: number) => item(entry, slot))
  }
}

export function pushEvent(body: MineflayerBody, type: string, subject?: string, position?: Vec3, payload: Record<string, unknown> = {}): void {
  const dimension = body.bot ? String(body.bot.game?.dimension ?? 'unknown') : undefined
  const previousAt = body.eventBuffer.length > body.eventBufferStart ? body.eventBuffer[body.eventBuffer.length - 1]!.at : 0
  body.stateRevision++
  const enrichedPayload = { ...payload }
  if (position && body.bot && enrichedPayload.distanceAtEvent == null) {
    enrichedPayload.distanceAtEvent = Math.round(distance(v(body.bot.entity.position), position) * 10) / 10
  }
  const event: WorldEvent = { id: `${body.eventSessionId}:${++body.eventCounter}`, type, at: Math.max(now(), previousAt), dimension, subject, position, payload: enrichedPayload }
  body.eventBuffer.push(event)
  for (const listener of body.eventListeners) {
    try { listener(event) } catch { /* listeners (event push) must never break the game loop */ }
  }
  if (body.eventBuffer.length - body.eventBufferStart > 5_000) body.eventBufferStart++
  // Compact in batches instead of shifting ~5k array entries for every new
  // event after capacity is reached. Logical capacity remains exactly 5,000.
  if (body.eventBufferStart >= 1_024) {
    body.eventBuffer.splice(0, body.eventBufferStart)
    body.eventBufferStart = 0
  }
}

export function compactRecentEvents(body: MineflayerBody, limit: number): string[] {
  const start = Math.max(body.eventBufferStart, body.eventBuffer.length - Math.max(limit * 5, 40))
  return body.eventBuffer
    .slice(start)
    .filter((event) => {
      if (event.type !== 'entity_spawn' && event.type !== 'entity_gone') return true
      if (event.subject && hostileNames.has(event.subject)) return true
      const distanceAtEvent = Number(event.payload.distanceAtEvent)
      return Number.isFinite(distanceAtEvent) && distanceAtEvent <= 10
    })
    .slice(-limit)
    .map((event) => {
      const subject = event.subject ? `:${event.subject}` : ''
      const position = event.position
        ? `@${event.position.x.toFixed(1)},${event.position.y.toFixed(1)},${event.position.z.toFixed(1)}`
        : ''
      // A27(1): unseen at event time -> internal mark; fairStatusView turns it into a direction or drops it for the
      // model, reflexes (nearbyHazardEvent) still read the raw position.
      const unseen = position && event.payload?.visible === false && fairplayEnabled() ? UNSEEN_EVENT_MARK : ''
      return `${event.type}${subject}${position}${unseen}`
    })
}
