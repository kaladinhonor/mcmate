import { sharedDebugTrace } from './debug-trace.js'
// Installs the strict-profile limits directly on a Mineflayer bot instance.
// Every path that reaches the server (our primitives, mineflayer plugins,
// mineflayer-pathfinder digging/placing/door opening) goes through these bot
// methods, so the limits hold no matter which skill or library triggered the
// action. The decisions themselves live in pure modules (human-limits.ts,
// block-protection.ts) and are unit tested there.

import { Vec3 } from 'vec3'
import type { ServerProfile } from './server-profile.js'
import type { ProtectionGuard } from './block-protection.js'
import { classifyBlock, classifyInteraction } from './block-protection.js'
import { chatSafetyDenial } from './chat-safety.js'
import { placeAimLegacy, sentRotation } from './place-aim.js'
import {
  AttackLimiter, ChatLimiter, PacketPacer, SprintWindow, cellAabb, distanceToAabb, entityAabb, isCellVisible,
  lookDirection, lookSpeedForTick, rayAabbDistance, rayReachesCell, type ChatSubmitResult, type Vec3Like
} from './human-limits.js'

export class GuardError extends Error {
  constructor(readonly code: string, message: string) {
    super(`${code}: ${message}`)
    this.name = 'GuardError'
  }
}

export interface StrictGuardHooks {
  protection: ProtectionGuard
  sprint: SprintWindow
  /** True when a reflex granted self-defense against this player. */
  selfDefenseAllows(username: string): boolean
  canSeeEntity(entity: any): boolean
  onDenied?(code: string, message: string): void
  /** Epoch ms until which the login silence holds (no movement/chat/commands). */
  quietUntil?(): number
}

export interface StrictGuardHandle {
  readonly chat: ChatLimiter
  readonly pacer: PacketPacer
  readonly attacks: AttackLimiter
  lastChatResult?: ChatSubmitResult
  lastAttackDrop?: { at: number; reason: string }
  /** Rotation actually sent to the server: largest yaw step per packet (degrees). */
  lookStats(): { packets: number; maxYawStepDeg: number; stepsOverLimit: number }
  pendingLooks(): number
  uninstall(): void
}

const EYE_HEIGHT = 1.62

/**
 * Mineflayer injects its internal plugins (chat, digging, place_block, physics,
 * ...) on a setTimeout(0) after createBot() returns, which overwrites any
 * method patched synchronously. Install the guards right after that
 * injection: this listener is registered after the plugin loader's own
 * `inject_allowed` listener, so it runs once every plugin method exists.
 */
export function installStrictGuardsWhenReady(bot: any, profile: ServerProfile, hooks: StrictGuardHooks, onInstalled: (handle: StrictGuardHandle) => void): void {
  let done = false
  const install = (): void => {
    if (done) return
    done = true
    onInstalled(installStrictGuards(bot, profile, hooks))
  }
  if (typeof bot.chat === 'function' && typeof bot.dig === 'function') { install(); return }
  bot.once('inject_allowed', install)
}

export function installStrictGuards(bot: any, profile: ServerProfile, hooks: StrictGuardHooks): StrictGuardHandle {
  const limits = profile.limits
  const originals: Array<[any, string, unknown]> = []
  const patch = (target: any, key: string, value: unknown): void => {
    if (!target) return
    originals.push([target, key, target[key]])
    target[key] = value
  }
  const deny = (code: string, message: string): never => {
    try { hooks.onDenied?.(code, message) } catch { /* reporting must not mask the denial */ }
    throw new GuardError(code, message)
  }
  const dimension = (): string => String(bot.game?.dimension ?? 'overworld')
  const eye = (): Vec3Like => {
    const p = bot.entity.position
    return { x: p.x, y: p.y + Number(bot.entity?.eyeHeight ?? EYE_HEIGHT), z: p.z }
  }
  const isBlocking = (cell: Vec3Like): boolean => {
    const block = bot.blockAt?.(new Vec3(cell.x, cell.y, cell.z))
    return block?.boundingBox === 'block'
  }
  const at = (p: Vec3Like): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
  const quietLeft = (): number => Math.max(0, (hooks.quietUntil?.() ?? 0) - Date.now())
  const denyIfQuiet = (what: string): void => {
    const left = quietLeft()
    if (left > 0) deny('LOGIN_QUIET', `${what} is held back for ${Math.ceil(left / 1000)} s after joining (login silence: anti-bot checks watch the first seconds); observe only`)
  }

  // ---------------------------------------------------------------- look --
  let pendingLooks = 0
  const originalLook = bot.look?.bind(bot)
  if (originalLook) {
    patch(bot, 'look', (yaw: number, pitch: number, _force?: boolean): Promise<void> => {
      if (quietLeft() > 0) return Promise.resolve()
      // Debug only (P8): who asks for a look, next to the packet trace.
      if (process.env.MCAI_LOOK_DEBUG && process.env.MCAI_LOOK_CALLS === '1') {
        try {
          const where = String(new Error().stack ?? '').split('\n').slice(2, 16).map((l) => l.trim().replace(/^at /, '').replace(/\(.*[\\/]/, '(')).join(' < ')
          sharedDebugTrace(process.env.MCAI_LOOK_DEBUG).line(`${Date.now()} LOOKCALL ${(180 - yaw * 180 / Math.PI).toFixed(1)} ${(-pitch * 180 / Math.PI).toFixed(1)} ${where}\n`)
        } catch { /* debug only */ }
      }
      pendingLooks++
      // Never snap: the physics plugin turns the sent rotation step by step.
      const looking = Promise.resolve(originalLook(yaw, pitch, false))
      let timer: ReturnType<typeof setTimeout> | undefined
      const timeout = new Promise<void>((resolve) => { timer = setTimeout(resolve, 1_500) })
      return Promise.race([looking, timeout]).finally(() => {
        if (timer) clearTimeout(timer)
        pendingLooks = Math.max(0, pendingLooks - 1)
      })
    })
  }
  const onPhysicsTick = (): void => {
    if (!bot.physics) return
    bot.physics.yawSpeed = lookSpeedForTick(limits.maxLookDegPerTick)
    bot.physics.pitchSpeed = lookSpeedForTick(limits.maxLookDegPerTick)
  }
  bot.on?.('physicsTick', onPhysicsTick)
  onPhysicsTick()

  // -------------------------------------------------------------- sprint --
  const originalSetControlState = bot.setControlState?.bind(bot)
  if (originalSetControlState && (limits.sprintOnlyWhenEscaping || limits.loginQuietMs > 0)) {
    patch(bot, 'setControlState', (control: string, state: boolean) => {
      if (state && quietLeft() > 0) return originalSetControlState(control, false)
      if (control === 'sprint' && state && limits.sprintOnlyWhenEscaping && !hooks.sprint.active()) return originalSetControlState('sprint', false)
      return originalSetControlState(control, state)
    })
  }

  // ----------------------------------------------------------------- dig --
  const originalDig = bot.dig?.bind(bot)
  if (originalDig) {
    patch(bot, 'dig', async (block: any, _forceLook?: boolean | 'ignore', digFace?: unknown) => {
      denyIfQuiet('Digging')
      if (!block?.position) return originalDig(block, false, digFace)
      const position = block.position
      const decision = hooks.protection.canBreak(dimension(), position, String(block.name))
      if (!decision.allowed) deny(decision.code ?? 'PROTECTED_BLOCK', decision.reason)
      const reach = distanceToAabb(eye(), cellAabb(position))
      if (reach > limits.maxBlockReach) deny('OUT_OF_REACH', `Block ${block.name} at ${at(position)} is ${reach.toFixed(2)} blocks from the eye (strict limit ${limits.maxBlockReach}); move closer first`)
      if (!isCellVisible(eye(), position, isBlocking)) deny('TARGET_NOT_VISIBLE', `Block ${block.name} at ${at(position)} is hidden behind other blocks; mine what is in front first or move to see it`)
      const result = await originalDig(block, false, digFace)
      hooks.protection.recordBroken(dimension(), position)
      return result
    })
  }

  // --------------------------------------------------------------- place --
  // A28(2): a caller that already aimed passes forceLook 'ignore' (no second lookAt in generic_place); everything
  // else becomes a smooth turn (false), never a snap. Old (always false): MCAI_PLACE_AIM_LEGACY=1.
  const placeForceLook = (options: any): boolean | 'ignore' => options?.forceLook === 'ignore' && !placeAimLegacy() ? 'ignore' : false
  const originalGenericPlace = bot._genericPlace?.bind(bot)
  if (originalGenericPlace) {
    patch(bot, '_genericPlace', async (referenceBlock: any, faceVector: any, options: any = {}) => {
      denyIfQuiet('Placing blocks')
      const ref = referenceBlock?.position
      if (!ref || !faceVector) return originalGenericPlace(referenceBlock, faceVector, { ...options, forceLook: placeForceLook(options) })
      const dest = ref.plus(faceVector)
      const decision = hooks.protection.canPlace(dimension(), dest)
      if (!decision.allowed) deny(decision.code ?? 'PROTECTED_AREA', decision.reason)
      const reach = distanceToAabb(eye(), cellAabb(ref))
      if (reach > limits.maxBlockReach) deny('OUT_OF_REACH', `Placement face at ${at(ref)} is ${reach.toFixed(2)} blocks away (strict limit ${limits.maxBlockReach}); move closer first`)
      const center = { x: ref.x + 0.5, y: ref.y + 0.5, z: ref.z + 0.5 }
      const facePoints = [0, 0.3, -0.3].flatMap((a) => [0, 0.3, -0.3].map((b) => {
        const point = { x: center.x + faceVector.x * 0.49, y: center.y + faceVector.y * 0.49, z: center.z + faceVector.z * 0.49 }
        if (faceVector.x !== 0) { point.y += a; point.z += b } else if (faceVector.y !== 0) { point.x += a; point.z += b } else { point.x += a; point.y += b }
        return point
      }))
      if (!facePoints.some((point) => rayReachesCell(eye(), point, ref, isBlocking))) {
        deny('TARGET_NOT_VISIBLE', `The clicked face of ${referenceBlock.name} at ${at(ref)} is not visible from the eye; stand where you can see it`)
      }
      const feet = bot.entity.position
      if (!bot.entity.onGround && Math.floor(feet.x) === dest.x && Math.floor(feet.z) === dest.z && feet.y - dest.y >= -0.5 && feet.y - dest.y <= 1.6) {
        deny('STRICT_NO_PILLAR', 'Jump-placing a block under yourself (1x1 pillar) is disabled on this server; use stairs or ladders')
      }
      const neighbourOffsets = [[0, 0, 0], [0, 1, 0], [0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1]]
      // A28(1): clicks still queued in the pacer (equip from the inventory) would let block_place leave after a later
      // rotation; place only once they went out. Old: MCAI_PACER_FLUSH_LEGACY=1.
      if (handle.pacer && process.env.MCAI_PACER_FLUSH_LEGACY !== '1') await handle.pacer.idle()
      const before = neighbourOffsets.map(([dx, dy, dz]) => bot.blockAt(dest.offset(dx, dy, dz))?.name as string | undefined)
      const result = await originalGenericPlace(referenceBlock, faceVector, { ...options, forceLook: placeForceLook(options) })
      const recordIfPlaced = (): boolean => {
        try {
          const placed = bot.blockAt(dest)
          if (!placed || placed.name === before[0] || placed.boundingBox === undefined || /air$/.test(placed.name)) return false
          hooks.protection.recordPlaced(dimension(), dest, placed.name)
          // Second halves (doors, beds, tall plants) appear next to the placed cell.
          const family = String(placed.name).replace(/^(?:.*_)?(door|bed)$/, '$1')
          neighbourOffsets.slice(1).forEach(([dx, dy, dz], index) => {
            const neighbour = bot.blockAt(dest.offset(dx, dy, dz))
            if (neighbour && neighbour.name === placed.name && before[index + 1] !== neighbour.name && /door|bed|tall|large|peony|lilac|sunflower|rose_bush/.test(family + placed.name)) {
              hooks.protection.recordPlaced(dimension(), neighbour.position, neighbour.name)
            }
          })
          return true
        } catch { return false /* ownership bookkeeping is best effort */ }
      }
      // _genericPlace only sends the packet; the server's block update arrives
      // later (placeBlock awaits it after this returns). Record ownership on
      // that update: this listener is registered before placeBlock's own, so
      // the block is owned before the caller continues (open/deposit).
      if (!recordIfPlaced() && typeof bot.once === 'function') {
        const event = `blockUpdate:${dest}`
        let timer: ReturnType<typeof setTimeout> | undefined
        const onUpdate = (): void => { if (timer) clearTimeout(timer); recordIfPlaced() }
        bot.once(event, onUpdate)
        timer = setTimeout(() => { bot.removeListener?.(event, onUpdate); recordIfPlaced() }, 2_000)
        ;(timer as any).unref?.()
      }
      return result
    })
  }

  // ------------------------------------------------------- use / containers --
  const checkActivate = (block: any): void => {
    denyIfQuiet('Using blocks')
    if (!block?.position) return
    const position = block.position
    const decision = hooks.protection.canOpen(dimension(), position, String(block.name))
    if (!decision.allowed) deny(decision.code ?? 'PROTECTED_BLOCK', decision.reason)
    const reach = distanceToAabb(eye(), cellAabb(position))
    if (reach > limits.maxInteractReach) deny('OUT_OF_REACH', `${block.name} at ${at(position)} is ${reach.toFixed(2)} blocks away (strict limit ${limits.maxInteractReach}); move closer first`)
    if (classifyInteraction(block.name) !== 'passable' && !isCellVisible(eye(), position, isBlocking)) {
      deny('TARGET_NOT_VISIBLE', `${block.name} at ${at(position)} is not visible; stand where you can see it`)
    }
  }
  const originalActivateBlock = bot.activateBlock?.bind(bot)
  if (originalActivateBlock) {
    patch(bot, 'activateBlock', async (block: any, direction?: any, cursorPos?: unknown) => {
      checkActivate(block)
      const position = block?.position
      const face = direction && typeof direction.x === 'number' ? direction : { x: 0, y: 1, z: 0 }
      const cells = position ? [position, position.offset(face.x, face.y, face.z)] : []
      const before = cells.map((cell: any) => String(bot.blockAt(cell)?.name ?? 'air'))
      const result = await originalActivateBlock(block, direction, cursorPos)
      if (cells.length) {
        // Using an item can turn a natural block into a player-made one (hoe ->
        // farmland, seeds -> wheat, bucket -> water source next to it). Those
        // are the bot's own work, so record them once the server confirmed.
        const timer = setTimeout(() => {
          try {
            cells.forEach((cell: any, index: number) => {
              const now = bot.blockAt?.(cell)
              if (!now?.name || now.name === before[index]) return
              const was = classifyBlock(before[index])
              const is = classifyBlock(now.name)
              if ((is === 'man_made' || is === 'container') && (was === 'air' || was === 'natural')) hooks.protection.recordPlaced(dimension(), cell, now.name)
            })
          } catch { /* best effort bookkeeping */ }
        }, 300)
        ;(timer as any).unref?.()
      }
      return result
    })
  }
  const originalOpenBlock = bot.openBlock?.bind(bot)
  if (originalOpenBlock) {
    // openBlock fires activateBlock without awaiting it; check first so a
    // refusal is a clear error instead of a windowOpen timeout.
    patch(bot, 'openBlock', async (block: any, direction?: unknown, cursorPos?: unknown) => {
      checkActivate(block)
      return originalOpenBlock(block, direction, cursorPos)
    })
  }
  for (const key of ['activateEntity', 'activateEntityAt']) {
    const original = bot[key]?.bind(bot)
    if (!original) continue
    patch(bot, key, async (entity: any, ...rest: unknown[]) => {
      // A28(5): like dig/place/attack: nothing during the login silence, and no use through walls.
      // Old: MCAI_ACTIVATE_GUARD_LEGACY=1.
      const guarded = process.env.MCAI_ACTIVATE_GUARD_LEGACY !== '1'
      if (guarded) denyIfQuiet('Using an entity')
      if (entity?.position) {
        if (guarded && !hooks.canSeeEntity(entity)) deny('TARGET_NOT_VISIBLE', `Entity ${entity.name ?? entity.id} is not visible; stand where you can see it`)
        const reach = distanceToAabb(eye(), entityAabb(entity.position, Number(entity.width ?? 0.6), Number(entity.height ?? 1.8)))
        if (reach > limits.maxEntityReach + 0.5) deny('OUT_OF_REACH', `Entity ${entity.name ?? entity.id} is ${reach.toFixed(2)} blocks away; move closer first`)
        await bot.lookAt(entity.position.offset(0, Number(entity.height ?? 1.8) * 0.6, 0), false)
      }
      return original(entity, ...rest)
    })
  }

  let lastSentYaw: number | undefined
  let maxYawStep = 0
  let stepsOverLimit = 0
  let lookPackets = 0

  // -------------------------------------------------------------- attack --
  const attacks = new AttackLimiter(limits.maxCps)
  const handle: StrictGuardHandle = {
    chat: undefined as unknown as ChatLimiter,
    pacer: undefined as unknown as PacketPacer,
    attacks,
    lookStats: () => ({ packets: lookPackets, maxYawStepDeg: Math.round(maxYawStep * 10) / 10, stepsOverLimit }),
    pendingLooks: () => pendingLooks,
    uninstall: () => undefined
  }
  // A28(3): the drop is also visible on the bot so MeleeController can retry soon instead of burning the cooldown.
  const dropAttack = (reason: string): void => {
    handle.lastAttackDrop = { at: Date.now(), reason }
    try { bot.__mcaiLastAttackDrop = handle.lastAttackDrop } catch { /* frozen test double */ }
  }
  const originalAttack = bot.attack?.bind(bot)
  if (originalAttack) {
    patch(bot, 'attack', (target: any, swing?: boolean) => {
      if (!target?.position) return undefined
      if (quietLeft() > 0) return dropAttack('login silence')
      const isPlayer = target.type === 'player' || Boolean(target.username)
      if (isPlayer) {
        const username = String(target.username ?? target.name ?? '')
        if (hooks.protection.isFriend(username)) deny('PROTECTED_ENTITY', `${username} is a friend; never attack friends`)
        if (!hooks.selfDefenseAllows(username)) deny('PVP_DENIED', `Attacking ${username} is not allowed: PvP is off; only the escape reflex may fight back after ${username} hit us and escape failed`)
      } else {
        // Metadata index 2 is the optional custom name of every entity (1.13+).
        const named = Boolean(target.metadata?.[2])
        const decision = hooks.protection.canAttackEntity(dimension(), { name: String(target.name ?? ''), kind: /hostile|mob/.test(String(target.type)) ? 'mob' : 'animal', position: target.position, named })
        if (!decision.allowed) deny(decision.code ?? 'PROTECTED_ENTITY', decision.reason)
      }
      const box = entityAabb(target.position, Number(target.width ?? 0.6), Number(target.height ?? 1.8))
      const origin = eye()
      const reach = distanceToAabb(origin, box)
      if (reach > limits.maxEntityReach) return dropAttack(`out of reach ${reach.toFixed(2)}`)
      if (!hooks.canSeeEntity(target)) return dropAttack('target not visible')
      // A28(3): the server judges the hit by the rotation it received, not by the look target (bot.entity.yaw in the
      // patched physics); after the 1.5 s look timeout they can differ. Old: MCAI_MELEE_LEGACY=1.
      const rotation = process.env.MCAI_MELEE_LEGACY === '1' ? { yaw: bot.entity.yaw, pitch: bot.entity.pitch } : sentRotation(bot)
      const facing = rayAabbDistance(origin, lookDirection(rotation.yaw, rotation.pitch), {
        minX: box.minX - 0.1, minY: box.minY - 0.1, minZ: box.minZ - 0.1, maxX: box.maxX + 0.1, maxY: box.maxY + 0.1, maxZ: box.maxZ + 0.1
      }, limits.maxEntityReach + 1)
      if (facing === undefined || pendingLooks > 0) {
        void bot.lookAt?.(target.position.offset(0, Number(target.height ?? 1.8) * 0.65, 0), false)?.catch?.(() => undefined)
        return dropAttack('not facing the target yet')
      }
      if (!attacks.tryAttack(bot.heldItem?.name)) return dropAttack('attack cooldown / CPS limit')
      return originalAttack(target, swing)
    })
  }

  // ---------------------------------------------------------------- chat --
  const chat = new ChatLimiter({
    minIntervalMs: limits.chatMinIntervalMs,
    maxLength: limits.chatMaxLength,
    duplicateWindowMs: limits.chatDuplicateWindowMs,
    commandMinIntervalMs: limits.commandMinIntervalMs,
    commandsPerMinute: limits.commandsPerMinute
  })
  ;(handle as { chat: ChatLimiter }).chat = chat
  const originalChat = bot.chat?.bind(bot)
  // Raw sender for code-only commands (server-login.ts); never exposed to the model.
  if (originalChat) Object.defineProperty(bot, '__mcaiRawChat', { value: originalChat, enumerable: false, configurable: true })
  if (originalChat) {
    patch(bot, 'chat', (message: string) => {
      const left = quietLeft()
      if (left > 0) {
        handle.lastChatResult = { accepted: false, code: 'LOGIN_QUIET', text: '', delayMs: left }
        try { hooks.onDenied?.('LOGIN_QUIET', `chat held back for ${Math.ceil(left / 1000)} s after joining`) } catch { /* best effort */ }
        return
      }
      const safety = chatSafetyDenial(String(message ?? ''), { strict: profile.strict })
      if (safety) {
        handle.lastChatResult = { accepted: false, code: safety.code, text: '', delayMs: 0 }
        try { hooks.onDenied?.(safety.code, safety.message) } catch { /* best effort */ }
        return
      }
      handle.lastChatResult = chat.submit(message, (text) => {
        try { originalChat(text) } catch { /* disconnected */ }
      })
    })
    patch(bot, 'whisper', (username: string, message: string) => {
      const safeName = String(username ?? '').replace(/[^A-Za-z0-9_]/g, '').slice(0, 16)
      if (!safeName) { handle.lastChatResult = { accepted: false, code: 'CHAT_EMPTY', text: '', delayMs: 0 }; return }
      bot.chat(`/tell ${safeName} ${message}`)
    })
  }

  // ------------------------------------------------------ packet pacing --
  const pacer = new PacketPacer(limits.clickDelayMinMs, limits.clickDelayMaxMs)
  ;(handle as { pacer: PacketPacer }).pacer = pacer
  const client = bot._client
  if (client && typeof client.write === 'function' && limits.clickDelayMaxMs > 0) {
    const originalWrite = client.write.bind(client)
    const lookDebugFile = process.env.MCAI_LOOK_DEBUG
    // Gorev 7 E13: buffered async writer with a size cap (ring mode MCMATE_LOOK_DEBUG_RING; old: MCMATE_LOOK_DEBUG_SYNC=1).
    const lookDebug = lookDebugFile ? sharedDebugTrace(lookDebugFile) : undefined
    if (lookDebug && typeof (client as any).on === 'function') {
      // Incoming server teleports (Grim setbacks) next to outgoing movement, for timer/simulation forensics.
      ;(client as any).on('position', (pp: any) => {
        try {
          lookDebug.line(`${Date.now()} IN_position ${pp?.teleportId ?? ''} ${pp?.x ?? ''},${pp?.y ?? ''},${pp?.z ?? ''}`)
          lookDebug.trigger('setback')
        } catch { /* debug only */ }
      })
      bot.once?.('end', () => { try { lookDebug.trigger('end') } catch { /* debug only */ } })
    }
    patch(client, 'write', (name: string, params: unknown) => {
      if (lookDebug && /look|position|flying|input|teleport|entity_action|tick_end|block_dig|block_place|use_item|attack|punch|window_click|close_window|held_item_slot/.test(name)) {
        try {
          const pp = params as any
          lookDebug.line(`${Date.now()} ${name} ${pp?.inputs ? Object.entries(pp.inputs).filter(([, v]) => v).map(([k]) => k).join("+") || "-" : ""}${pp?.actionId ?? ""}${pp?.yaw ?? ''} ${pp?.pitch ?? ''} ${pp?.x != null ? `${pp.x.toFixed(3)},${pp.y.toFixed(3)},${pp.z.toFixed(3)}` : ''} ${pp?.flags?.onGround ?? ''}${pp?.location ? ` @${pp.location.x},${pp.location.y},${pp.location.z} s${pp.status ?? ''} f${pp.face ?? pp.direction ?? ''}` : ''}${pp?.rotation ? ` r${pp.rotation.x},${pp.rotation.y}` : ''}\n`)
        } catch { /* debug only */ }
      }
      const yaw = (params as { yaw?: unknown } | null)?.yaw
      if (typeof yaw === 'number' && /look|position/.test(name)) {
        if (lastSentYaw !== undefined) {
          let step = Math.abs(yaw - lastSentYaw) % 360
          step = Math.min(step, 360 - step)
          maxYawStep = Math.max(maxYawStep, step)
          if (step > limits.maxLookDegPerTick + limits.lookJitterDeg + 0.5) stepsOverLimit++
        }
        lastSentYaw = yaw
        lookPackets++
      }
      pacer.write(name, () => originalWrite(name, params))
    })
    bot.once?.('end', () => pacer.clear())
  }

  handle.uninstall = () => {
    bot.removeListener?.('physicsTick', onPhysicsTick)
    for (const [target, key, value] of originals.reverse()) target[key] = value
    originals.length = 0
  }
  return handle
}
