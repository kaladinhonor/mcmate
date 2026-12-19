// Fishing, sleep, vehicles, taming and elytra primitives.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import type { MfBot, MfEntity } from './mf-types.js'
import { Vec3 as McVec3 } from 'vec3'
import type { PrimitiveAction, SkillResult } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { now, nodeRequire, goals, v, cellInLineOfSight } from './shared.js'
import { fairplayEnabled } from '../fairplay.js'

export async function runWorldPrimitive(body: MineflayerBody, bot: Bot, action: PrimitiveAction, startedAt: number, signal: AbortSignal): Promise<SkillResult | undefined> {
  switch (action.type) {
    case 'fish': {
      const rod = bot.inventory.items().find((item) => item.name === 'fishing_rod')
      if (!rod) return body.fail(startedAt, 'MISSING_FISHING_ROD', 'No fishing_rod in inventory', true)
      // A bite takes 5-30s in vanilla, longer than one MCP call. The cast
      // stays out between calls (FISHING_PROGRESS) and the next call keeps
      // waiting on the same line; a line that vanished (moved, item
      // switched) is dropped and cast again.
      let pending = body.pendingFish
      if (pending && (pending.settled instanceof Error || (!pending.settled && pending.bobberId !== undefined && !bot.entities[pending.bobberId]))) pending = body.pendingFish = undefined
      if (!pending) {
        // Aim at open water first: a cast in whatever direction the bot
        // happened to face landed on the shore and waited for minutes
        // without a bite (no fishing call ever caught anything live).
        const waterId = bot.registry.blocksByName.water?.id
        const canSee = bot.canSeeBlock?.bind(bot)
        const pickWater = () => {
          const eye = bot.entity.position.offset(0, bot.entity.height ?? 1.62, 0)
          return (waterId === undefined ? [] : bot.findBlocks({ matching: waterId, maxDistance: 12, count: 200 }))
            .map((pos) => bot.blockAt(pos))
            .filter((block): block is NonNullable<typeof block> => !!block && bot.blockAt(block.position.offset(0, 1, 0))?.name === 'air')
            .map((block) => ({ block, distance: block.position.offset(0.5, 1, 0.5).distanceTo(eye) }))
            .filter(({ block, distance }) => distance >= 3 && block.position.y <= eye.y && (typeof canSee !== 'function' || canSee(block)))
            // A spot 5-8 blocks out is where a cast naturally lands.
            .sort((a, b) => Math.abs(a.distance - 6.5) - Math.abs(b.distance - 6.5))[0]
        }
        // Fishing is done from dry land. The bot, told "no water in reach" on a shore, swam
        // out to sea and cast straight up from under the surface; now the skill walks to
        // a shore spot by itself when it is in water or sees no water to cast into.
        const inWater = Boolean((bot.entity as MfEntity).isInWater)
        let target = inWater ? undefined : pickWater()
        let walkedTo: McVec3 | undefined
        if (!target) {
          const spot = body.findFishingSpot(bot)
          if (spot) {
            // The pathfinder plans poorly from under water: swim straight at the shore first.
            for (let i = 0; i < 8 && (bot.entity as MfEntity).isInWater && !signal.aborted; i++) await body.swimOut(bot, spot.offset(0.5, 0, 0.5), signal)
            bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
            try { await body.pathfinderGoto(bot, new goals.GoalBlock(spot.x, spot.y, spot.z), signal, 20_000, 'fishing_spot') } catch (error) { if (signal.aborted || body.isAbortError(error)) throw error }
            walkedTo = spot
            if (!(bot.entity as MfEntity).isInWater) target = pickWater()
          }
        }
        if (!target) {
          if ((bot.entity as MfEntity).isInWater) return body.fail(startedAt, 'IN_WATER', `You are in the water; fishing needs dry land at a shore. ${walkedTo ? `Could not reach the shore spot at ${walkedTo.x},${walkedTo.y},${walkedTo.z}` : 'No shore spot found within 40 blocks'}: navigation.travel to land first.`, true)
          return body.fail(startedAt, 'NO_WATER_IN_REACH', walkedTo ? `Walked toward a shore spot at ${walkedTo.x},${walkedTo.y},${walkedTo.z} but still see no open water 3-12 blocks away; try another stretch of shore` : 'No water surface with a dry shore spot within 40 blocks: go to a lake, river or coast (walk, do not swim out) and call utility.fish again', true)
        }
        if (bot.heldItem?.name !== 'fishing_rod') await bot.equip(rod, 'hand')
        await bot.lookAt(target.block.position.offset(0.5, 1.2, 0.5), true)
        const cast: NonNullable<MineflayerBody['pendingFish']> = {
          castAt: Date.now(),
          beforeTotalItems: bot.inventory.items().reduce((sum, item) => sum + item.count, 0),
          beforeDurability: Number(bot.heldItem?.durabilityUsed ?? rod.durabilityUsed ?? 0)
        }
        pending = body.pendingFish = cast
        body.throwIfAborted(signal)
        bot.fish().then(() => { cast.settled = 'caught' }, (error: unknown) => { cast.settled = error instanceof Error ? error : new Error(String(error)) })
      }
      const line = pending
      const caughtDropIds = new Set<number>()
      const onEntitySpawn = (entity: any): void => {
        if (entity?.name !== 'fishing_bobber' || typeof entity.id !== 'number' || !entity.position) return
        line.bobberId = entity.id
        line.bobberPosition = entity.position.clone?.() ?? new McVec3(entity.position.x, entity.position.y, entity.position.z)
      }
      const onEntityMoved = (entity: any): void => {
        if (entity?.id !== line.bobberId || !entity.position) return
        line.bobberPosition = entity.position.clone?.() ?? new McVec3(entity.position.x, entity.position.y, entity.position.z)
      }
      const onItemDrop = (entity: any): void => {
        if (!entity?.position || !line.bobberPosition) return
        // A fishing catch item is spawned at/very near the bobber before
        // the server pulls it toward the player. Correlate the drop to the
        // tracked bobber so unrelated nearby mining/mob drops cannot turn
        // a failed/no-op reel into a false success.
        if (line.bobberPosition.distanceTo(entity.position) > 4) return
        if (typeof entity.id === 'number') caughtDropIds.add(entity.id)
      }
      bot.on('entitySpawn', onEntitySpawn)
      bot.on('entityMoved', onEntityMoved)
      bot.on('itemDrop', onItemDrop)
      try {
        const waitUntil = Date.now() + Math.max(1000, action.timeoutMs ?? 15_000)
        while (!line.settled && Date.now() < waitUntil) {
          body.throwIfAborted(signal)
          await bot.waitForTicks(2)
        }
        // A cancel reels the line in, which also settles it: report the cancel.
        body.throwIfAborted(signal)
        if (!line.settled) {
          const outSec = Math.round((Date.now() - line.castAt) / 1000)
          const bobberBlock = line.bobberPosition ? bot.blockAt(line.bobberPosition.floored?.() ?? line.bobberPosition) : null
          if (outSec >= 4 && bobberBlock && bobberBlock.name !== 'water' && bot.blockAt(bobberBlock.position.offset(0, -1, 0))?.name !== 'water') {
            // Landed on the shore: reel in so the next call casts again at water.
            try { bot.activateItem() } catch { /* best effort */ }
            body.pendingFish = undefined
            return body.fail(startedAt, 'BOBBER_NOT_IN_WATER', `The bobber landed on ${bobberBlock.name}, not water; reeled in. Call utility.fish again (it re-aims) or stand closer to open water`, true)
          }
          return { ok: true, code: 'FISHING_PROGRESS', message: `Line is out (${outSec}s, no bite yet; vanilla bites take 5-30s). Call utility.fish again to keep waiting; moving or switching items cancels the cast.`, startedAt, endedAt: now(), evidence: { outSec }, retryable: false }
        }
        body.pendingFish = undefined
        if (line.settled instanceof Error) {
          return body.fail(startedAt, 'FISHING_CANCELLED', `Fishing stopped before a catch: ${line.settled.message}`, true)
        }
        let afterTotalItems = line.beforeTotalItems
        let afterDurability = line.beforeDurability
        // bot.fish() resolves from the server's fishing-particle/reel cycle.
        // Give the reeled loot a short bounded window to arrive/pick up and
        // require a concrete inventory, durability or real itemDrop event.
        for (let tick = 0; tick < 40; tick++) {
          body.throwIfAborted(signal)
          await bot.waitForTicks(1)
          afterTotalItems = bot.inventory.items().reduce((sum, item) => sum + item.count, 0)
          const currentRod = bot.inventory.items().find((item) => item.name === 'fishing_rod') ?? bot.heldItem
          afterDurability = Number(currentRod?.durabilityUsed ?? line.beforeDurability)
          if (afterDurability > line.beforeDurability || caughtDropIds.size > 0) break
        }
        const inventoryDelta = afterTotalItems - line.beforeTotalItems
        const rodDurabilityDelta = afterDurability - line.beforeDurability
        const newDropIds = [...caughtDropIds]
        if (rodDurabilityDelta <= 0 && newDropIds.length === 0) {
          return body.fail(startedAt, 'FISH_NOT_CONFIRMED', 'Fishing reel completed but no catch/drop or rod-use mutation was observed', true, {
            inventoryDelta,
            rodDurabilityDelta,
            newDropIds
          })
        }
        return {
          ok: true,
          code: 'OK',
          message: 'fish executed and catch/reel confirmed',
          startedAt,
          endedAt: now(),
          evidence: { inventoryDelta, rodDurabilityDelta, newDropIds, waitedSec: Math.round((Date.now() - line.castAt) / 1000) },
          retryable: false
        }
      } finally {
        bot.removeListener('entitySpawn', onEntitySpawn)
        bot.removeListener('entityMoved', onEntityMoved)
        bot.removeListener('itemDrop', onItemDrop)
      }
    }
    case 'sleep': {
      const bed = bot.blockAt(new McVec3(action.position.x, action.position.y, action.position.z))
      if (!bed || !bot.isABed(bed)) return body.fail(startedAt, 'NO_BED', 'Target is not a bed', true)
      if (body.perceptionMode === 'human_equivalent') {
        await body.approachBlockView(bot, bed, signal)
        if (!body.blockVisible(bot, bed, v(bot.entity.position))) return body.fail(startedAt, 'TARGET_NOT_VISIBLE', 'Bed is not visible', true)
        if (bot.entity.position.distanceTo(bed.position.offset(0.5, 0.5, 0.5)) > 6) return body.fail(startedAt, 'OUT_OF_RANGE', 'Bed is out of interaction range', true)
      }
      // The server refuses in the action bar; without it the only error was
      // mineflayer's "bot is not sleeping" timeout, which hid an obstructed
      // bed (a roof patch right above it) or mobs under the floor.
      const refusals: Array<[RegExp, string, string]> = [
        [/bed\.obstructed|obstructed/i, 'BED_OBSTRUCTED', 'the block above the bed is solid: mine the block(s) directly above both bed halves'],
        [/bed\.not_safe|monsters nearby/i, 'MONSTERS_NEARBY', 'the server sees monsters within ~8 blocks (also behind walls or under the floor): kill them or light the area, then retry'],
        [/bed\.too_far_away|too far/i, 'OUT_OF_RANGE', 'step right next to the bed and retry'],
        [/bed\.no_sleep|only sleep at night|can sleep only/i, 'NOT_NIGHT', 'sleeping works only at night or in a thunderstorm'],
        [/bed\.occupied|occupied/i, 'BED_OCCUPIED', 'someone else is in this bed']
      ]
      let refusal: [string, string] | undefined
      const onServerText = (message: any): void => {
        const text = `${JSON.stringify(message?.json ?? message ?? '')} ${typeof message?.toString === 'function' ? message.toString() : ''}`
        const hit = refusals.find(([pattern]) => pattern.test(text))
        if (hit) refusal = [hit[1], hit[2]]
      }
      bot.on('actionBar', onServerText)
      bot.on('message', onServerText)
      try {
        await bot.sleep(bed)
      } catch (error) {
        await bot.waitForTicks(2).catch(() => undefined)
        if (refusal) return body.fail(startedAt, refusal[0], `Server refused to let the player sleep: ${refusal[1]}`, true)
        throw error
      } finally {
        bot.removeListener('actionBar', onServerText)
        bot.removeListener('message', onServerText)
      }
      break
    }
    case 'wake': {
      await bot.wake()
      break
    }
    case 'respawn': {
      bot.respawn()
      await bot.waitForTicks(5)
      break
    }
    case 'mount': {
      const entity = bot.entities[action.entityId]
      if (!entity) return body.fail(startedAt, 'MISSING_ENTITY', `Entity ${action.entityId} is not tracked`, true)
      if ((bot as MfBot).vehicle?.id === entity.id) break
      const eye = bot.entity.position.offset(0, 1.62, 0)
      const reach = eye.distanceTo(entity.position.offset(0, (entity.height ?? 0.5) / 2, 0))
      if (reach > 3.8) return body.fail(startedAt, 'OUT_OF_RANGE', `${entity.name ?? 'vehicle'} is ${reach.toFixed(1)} blocks away; move within 3 blocks first`, true, { distance: reach })
      await bot.lookAt(entity.position.offset(0, (entity.height ?? 0.5) / 2, 0), true)
      bot.mount(entity)
      // The server confirms with a set_passengers packet; a returned
      // mount() call proves nothing.
      const mountDeadline = Date.now() + 2_000
      while ((bot as MfBot).vehicle?.id !== entity.id && Date.now() < mountDeadline) {
        body.throwIfAborted(signal)
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      if ((bot as MfBot).vehicle?.id !== entity.id) return body.fail(startedAt, 'MOUNT_NOT_CONFIRMED', `Server did not seat the player on ${entity.name ?? 'the vehicle'}`, true, { distance: reach })
      break
    }
    case 'dismount': {
      if (!(bot as MfBot).vehicle) return body.fail(startedAt, 'NOT_MOUNTED', 'Not riding anything', false)
      if (bot.supportFeature('newPlayerInputPacket')) {
        // Since 1.21.2 a rider leaves with the sneak input; mineflayer
        // still sends jump, which a boat or minecart ignores.
        bot._client.write('player_input', { inputs: { shift: true } })
        await new Promise((resolve) => setTimeout(resolve, 150))
        bot._client.write('player_input', { inputs: {} })
      } else {
        bot.dismount()
      }
      const dismountDeadline = Date.now() + 2_000
      while ((bot as MfBot).vehicle && Date.now() < dismountDeadline) await new Promise((resolve) => setTimeout(resolve, 50))
      if ((bot as MfBot).vehicle) return body.fail(startedAt, 'DISMOUNT_NOT_CONFIRMED', 'Still riding after dismount', true)
      break
    }
    case 'move_vehicle': {
      bot.moveVehicle(action.left, action.forward)
      try { await body.abortableSleep(action.durationMs, signal) }
      finally { bot.moveVehicle(0, 0) }
      break
    }
    case 'drive_vehicle_to': {
      const vehicle = (bot as MfBot).vehicle
      if (!vehicle) return body.fail(startedAt, 'NOT_MOUNTED', 'Bot is not riding a vehicle', true)
      const tolerance = action.tolerance ?? 2
      const timeoutAt = Date.now() + (action.timeoutMs ?? 30_000)
      // Boats are simulated by the controlling client, not the server:
      // a real client moves the boat itself and reports vehicle_move.
      // Mineflayer has no boat physics, so do the same here along water.
      if (/boat|raft/.test(String(vehicle.name))) {
        const passable = (block: any): boolean => !block || block.boundingBox === 'empty'
        const floating = (block: any): boolean => Boolean(block && /water|ice|bubble_column|seagrass|kelp/.test(block.name))
        // Track the position we report ourselves: the server echoes each
        // move back as a relative entity update, which would otherwise be
        // added on top of the position we already set.
        let at = vehicle.position.clone()
        while (Date.now() < timeoutAt) {
          body.throwIfAborted(signal)
          const dx = action.position.x - at.x
          const dz = action.position.z - at.z
          const planar = Math.hypot(dx, dz)
          if (planar <= tolerance) break
          const step = Math.min(0.3, planar)
          const next = at.offset((dx / planar) * step, 0, (dz / planar) * step)
          const ahead = next.offset((dx / planar) * 0.7, 0, (dz / planar) * 0.7)
          if (!passable(bot.blockAt(ahead.offset(0, 0.3, 0))) || !floating(bot.blockAt(ahead.offset(0, -0.4, 0)))) {
            return body.fail(startedAt, 'BOAT_BLOCKED', `No open water ahead at ${Math.floor(ahead.x)},${Math.floor(ahead.z)}; route the boat around it`, true, { remaining: planar })
          }
          const yawDeg = (Math.atan2(-dx, dz) * 180) / Math.PI
          bot._client.write('vehicle_move', { x: next.x, y: at.y, z: next.z, yaw: yawDeg, pitch: 0, onGround: false })
          at = next
          vehicle.position = next.clone()
          bot.entity.position = next.offset(0, 0.3, 0)
          // One step per game tick (~6 blocks/s, below a real boat's top speed).
          await new Promise((resolve) => setTimeout(resolve, 50))
        }
        vehicle.position = at.clone()
        const left = Math.hypot(action.position.x - at.x, action.position.z - at.z)
        if (left > tolerance) return body.fail(startedAt, 'VEHICLE_ROUTE_TIMEOUT', `Boat remained ${left.toFixed(1)} blocks from target`, true)
        break
      }
      try {
        while (Date.now() < timeoutAt) {
          body.throwIfAborted(signal)
          // The rider's own position is not updated from the vehicle's
          // movement packets; the vehicle's is.
          const p = ((bot as MfBot).vehicle ?? bot.entity).position
          const dx = action.position.x - p.x
          const dz = action.position.z - p.z
          const planar = Math.hypot(dx, dz)
          if (planar <= tolerance) break
          // mineflayer's physics sends no rotation while riding, and the
          // server pushes a minecart along the rider's facing: send it.
          const yawDeg = (Math.atan2(-dx, dz) * 180) / Math.PI
          ;bot._client.write('look', { yaw: yawDeg, pitch: 0, flags: { onGround: false, hasHorizontalCollision: false } })
          bot.moveVehicle(0, 1)
          await body.abortableSleep(150, signal)
        }
      } finally {
        bot.moveVehicle(0, 0)
      }
      const riding = ((bot as MfBot).vehicle ?? bot.entity).position
      const remaining = Math.hypot(action.position.x - riding.x, action.position.z - riding.z)
      if (remaining > tolerance) return body.fail(startedAt, 'VEHICLE_ROUTE_TIMEOUT', `Vehicle remained ${remaining.toFixed(1)} blocks from target`, true)
      break
    }
    case 'tame_entity': {
      const entity = bot.entities[action.entityId]
      if (!entity) return body.fail(startedAt, 'MISSING_ENTITY', `Entity ${action.entityId} is not tracked`, true)
      const maxAttempts = Math.max(1, Math.min(64, action.maxAttempts ?? 20))
      const attemptDelayMs = Math.max(100, Math.min(5000, action.attemptDelayMs ?? 600))
      let tamed = false
      const onTamed = (tamedEntity: any): void => {
        if (tamedEntity?.id === action.entityId) tamed = true
      }
      bot.on('entityTamed', onTamed)
      try {
        for (let attempt = 1; attempt <= maxAttempts && !tamed; attempt++) {
          body.throwIfAborted(signal)
          if (!bot.entities[action.entityId]) return body.fail(startedAt, 'ENTITY_GONE', `Entity ${action.entityId} disappeared while taming`, true)
          if (action.item) {
            const item = bot.inventory.items().find((x) => x.name === action.item)
            if (!item) return body.fail(startedAt, 'MISSING_TAMING_ITEM', `Missing taming item: ${action.item}`, true)
            await bot.equip(item, 'hand')
            await bot.activateEntity(bot.entities[action.entityId]!)
          } else {
            bot.mount(bot.entities[action.entityId]!)
            await body.abortableSleep(attemptDelayMs, signal)
            if (!tamed) {
              try { bot.dismount() } catch { /* already thrown/removed */ }
            }
          }
          if (!tamed) await body.abortableSleep(attemptDelayMs, signal)
        }
      } finally {
        bot.removeListener('entityTamed', onTamed)
      }
      if (!tamed) return body.fail(startedAt, 'TAME_NOT_CONFIRMED', `No entityTamed event after ${maxAttempts} attempts`, true)
      break
    }
    case 'set_control': {
      bot.setControlState(action.control, action.state)
      break
    }
    case 'elytra_fly_to': {
      // A flight lasts minutes, far beyond one MCP call. When the call's
      // budget runs out the flight keeps going (stopping mid-air would drop
      // the player) and ELYTRA_PROGRESS is returned; calling again with the
      // same target re-attaches to it. Other movement is refused meanwhile.
      const phaseOf = (f: any): string => String(f?.phase ?? '')
      const sameTarget = body.flightTarget && Math.hypot(body.flightTarget.x - action.x, body.flightTarget.z - action.z) < 1
      let flight: any = sameTarget ? body.activeFlight : undefined
      if (flight && phaseOf(flight) === 'IDLE') {
        body.endFlight()
        return { ok: true, code: 'OK', message: 'Elytra flight already landed', startedAt, endedAt: now(), evidence: { position: v(bot.entity.position) }, retryable: false }
      }
      if (flight && phaseOf(flight) === 'FAIL') {
        try { flight.stop('failed') } catch { /* ignore */ }
        body.endFlight()
        return body.fail(startedAt, 'ELYTRA_FLIGHT_FAILED', 'flight-failed', true)
      }
      const resumed = Boolean(flight)
      if (!flight) {
        if (body.activeFlight) { try { body.activeFlight.stop('new-target') } catch { /* ignore */ } body.endFlight() }
        const { ElytraFlight } = nodeRequire('@eksses/eafe') as { ElytraFlight: new (bot: Bot, options?: Record<string, unknown>) => any }
        flight = new ElytraFlight(bot, { mode: action.mode ?? 'MED', cruiseAlt: action.cruiseAlt ?? 180, safety: true, debug: false, ownerUsername: '' })
        const check = await flight.preflight()
        if (!check?.ok) return body.fail(startedAt, 'ELYTRA_PREFLIGHT_FAILED', `Elytra preflight failed: ${JSON.stringify(check)}`, true)
        body.activeFlight = flight
        body.flightTarget = { x: action.x, z: action.z }
        const originalChat = bot.chat.bind(bot)
        ;(bot as any).chat = (_message: string): void => { /* suppress EAFE status chatter during autonomous flight */ }
        // mineflayer's elytraFly only sends the packet; EAFE fires its takeoff
        // rocket right after and skips it while elytraFlying is still false,
        // so the player glides back down and CLIMB never ends (seen on 26.1).
        // Wait for the server's flying flag before returning.
        const originalElytraFly = bot.elytraFly.bind(bot)
        ;(bot as any).elytraFly = async (): Promise<void> => {
          await originalElytraFly()
          for (let tick = 0; tick < 10 && !bot.entity.elytraFlying; tick++) await bot.waitForTicks(1)
        }
        body.flightChatRestore = () => { (bot as any).chat = originalChat; (bot as any).elytraFly = originalElytraFly }
      }
      const timeoutMs = action.timeoutMs ?? 180_000
      const outcome = await new Promise<{ ok: boolean; reason: string }>((resolve) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        // EAFE phase names: IDLE after landing, FAIL on a failed audit or
        // takeoff (it would retry on its own; the failure is returned instead).
        const onPhase = (phase: string, detail?: string): void => {
          if (phase === 'IDLE') finish({ ok: true, reason: 'landed' })
          if (phase === 'FAIL') finish({ ok: false, reason: detail ? `flight-failed: ${detail}` : 'flight-failed' })
        }
        const onError = (error: Error): void => finish({ ok: false, reason: error.message })
        const finish = (result: { ok: boolean; reason: string }): void => {
          if (settled) return
          settled = true
          if (timer) clearTimeout(timer)
          signal.removeEventListener('abort', onAbort)
          flight.removeListener?.('phase', onPhase)
          flight.removeListener?.('error', onError)
          resolve(result)
        }
        const onAbort = (): void => {
          try { flight.stop('agent-cancelled') } catch { /* ignore */ }
          finish({ ok: false, reason: 'cancelled' })
        }
        timer = setTimeout(() => finish({ ok: true, reason: 'progress' }), timeoutMs)
        flight.on('phase', onPhase)
        flight.on('error', onError)
        if (signal.aborted) onAbort()
        else signal.addEventListener('abort', onAbort, { once: true })
        if (!settled && !resumed) flight.fly(action.x, action.z, { mode: action.mode ?? 'MED', cruiseAlt: action.cruiseAlt })
      })
      if (outcome.reason === 'progress') {
        const position = v(bot.entity.position)
        const remaining = Math.round(Math.hypot(action.x - position.x, action.z - position.z))
        return { ok: true, code: 'ELYTRA_PROGRESS', message: `Flying (${phaseOf(flight)}), ${remaining} blocks to go; call navigation.elytra_fly_to again with the same x/z to keep flying (cancel_action stops it)`, startedAt, endedAt: now(), evidence: { position, remaining, phase: phaseOf(flight), resumed }, retryable: false }
      }
      if (!outcome.ok) { try { flight.stop('failed') } catch { /* ignore */ } }
      body.endFlight()
      if (signal.aborted || outcome.reason === 'cancelled') throw body.abortError(signal)
      if (!outcome.ok) return body.fail(startedAt, 'ELYTRA_FLIGHT_FAILED', outcome.reason, true)
      break
    }
  }
  return undefined
}

export function findFishingSpot(body: MineflayerBody, bot: Bot): McVec3 | undefined {
  const waterId = bot.registry.blocksByName.water?.id
  if (waterId === undefined) return undefined
  const me = bot.entity.position
  const surfaces = bot.findBlocks({ matching: waterId, maxDistance: 40, count: 1500 })
    .filter((p) => bot.blockAt(p.offset(0, 1, 0))?.name === 'air')
  const keys = new Set(surfaces.map((p) => `${p.x},${p.y},${p.z}`))
  const open = (w: McVec3): boolean => {
    let n = 0
    for (let dx = -3; dx <= 3; dx++) for (let dz = -3; dz <= 3; dz++) if (keys.has(`${w.x + dx},${w.y},${w.z + dz}`)) n++
    return n >= 12
  }
  const air = (p: McVec3): boolean => { const b = bot.blockAt(p); return !!b && b.boundingBox === 'empty' && !/water|lava|fire/.test(b.name) }
  const floor = (p: McVec3): boolean => { const b = bot.blockAt(p); return !!b && b.boundingBox === 'block' && !/magma|campfire|leaves/.test(b.name) }
  let best: McVec3 | undefined
  let bestScore = Infinity
  const tried = new Set<string>()
  // Gorev 20 A27(3): only water the player can see now (a ray to the air cell above the surface) or saw before; no
  // lake found through a hill. Old: MCAI_FAIRPLAY=0.
  const fair = body.perceptionMode === 'human_equivalent' && fairplayEnabled()
  const nearest = surfaces.sort((a, b) => a.distanceTo(me) - b.distanceTo(me)).slice(0, 120)
    .filter((w) => !fair || body.seenRecently(w) || cellInLineOfSight(bot, w.offset(0, 1, 0)))
  for (const w of nearest) {
    if (!open(w)) continue
    for (let dx = -4; dx <= 4; dx++) for (let dz = -4; dz <= 4; dz++) {
      if (Math.max(Math.abs(dx), Math.abs(dz)) < 2) continue
      for (const dy of [1, 2]) {
        const feet = new McVec3(w.x + dx, w.y + dy, w.z + dz)
        const key = `${feet.x},${feet.y},${feet.z}`
        if (tried.has(key)) continue
        tried.add(key)
        if (!air(feet) || !air(feet.offset(0, 1, 0)) || !floor(feet.offset(0, -1, 0))) continue
        const score = feet.distanceTo(me) + (dy - 1) * 2
        if (score < bestScore) { bestScore = score; best = feet }
      }
    }
  }
  return best
}
