// Mining, equip and attack primitives.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import { Vec3 as McVec3 } from 'vec3'
import type { PrimitiveAction, SkillResult } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { normalizeEquipDestination, now, goals, isAirName } from './shared.js'
import { isNoPathError } from './navigation.js'

export async function runMiningPrimitive(body: MineflayerBody, bot: Bot, action: PrimitiveAction, startedAt: number, signal: AbortSignal): Promise<SkillResult | undefined> {
  switch (action.type) {
    case 'mine': {
      const collectDrops = action.collectDrops !== false
      let approachMs = 0
      let equipMs = 0
      let digMs = 0
      let dropDetectMs = 0
      let pickupMs = 0
      let block = bot.blockAt(new McVec3(action.position.x, action.position.y, action.position.z))
      if (!block || isAirName(block.name)) return body.fail(startedAt, 'NO_BLOCK', `No mineable block at target (found ${block ? block.name : 'unloaded chunk'}; it may already be mined)`, false)
      if (body.options.protection?.enabled) {
        // Refuse before walking there: a friend's build is not a mining target.
        const decision = body.options.protection.canBreak(String((bot.game as any)?.dimension ?? 'overworld'), block.position, block.name)
        if (!decision.allowed) return body.fail(startedAt, decision.code ?? 'PROTECTED_BLOCK', decision.reason, false)
      }
      const strictReach = body.options.profile?.strict === true
      const blockCenter = block.position.offset(0.5, 0.5, 0.5)
      // A block with no open face cannot be seen from anywhere; say so
      // before walking or searching for a viewpoint.
      const openFaces = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]
        .filter(([dx, dy, dz]) => (bot.blockAt(block!.position.offset(dx!, dy!, dz!))?.boundingBox ?? 'block') === 'empty').length
      if (body.perceptionMode === 'human_equivalent' && openFaces === 0) {
        return body.fail(startedAt, 'TARGET_NOT_VISIBLE', `Mining target ${block.name} is buried (no open face); mine an adjacent exposed block first`, true, { buried: true })
      }
      if (bot.entity.position.distanceTo(blockCenter) > (strictReach ? 3.6 : 4.5)) {
        const movements = body.nonDestructiveMovements(bot)
        bot.pathfinder.setMovements(movements)
        const approachStarted = Date.now()
        try {
          await body.pathfinderGoto(
            bot,
            new goals.GoalNear(block.position.x, block.position.y, block.position.z, strictReach ? 3 : 3.75),
            signal,
            Math.min(30_000, body.navigationTimeoutMs(bot, action.position)),
            'mine_approach'
          )
        } catch (error) {
          // #375: an unreachable approach goal now rejects (it used to resolve in place); the reach
          // check below still decides, so a target already within dig reach is mined as before.
          if (signal.aborted || !isNoPathError(error)) throw error
        }
        approachMs += Date.now() - approachStarted
        const remainingReach = bot.entity.position.distanceTo(blockCenter)
        if (remainingReach > 4.75) {
          return body.fail(startedAt, 'MINE_TARGET_OUT_OF_REACH', `Mining approach stopped ${remainingReach.toFixed(2)} blocks from target`, true)
        }
      }
      // Re-read after movement so we never dig a stale/replaced block object.
      block = bot.blockAt(new McVec3(action.position.x, action.position.y, action.position.z))
      if (!block || block.name === 'air') return body.fail(startedAt, 'TARGET_CHANGED', 'Mining target changed before digging', true)
      if (body.perceptionMode === 'human_equivalent' && !body.blockSurfaceVisible(bot, block as any, 4.75)) {
        // A remembered block behind a corner: step to a spot that sees it.
        // A coordinate the player never saw is not a lead to walk to.
        if (!body.seenRecently(block.position)) {
          return body.fail(startedAt, 'TARGET_NOT_VISIBLE', `Mining target ${block.name} is not visible from here and was never seen; look at it (query_blocks visibleOnly) or open a line of sight first`, true, { openFaces, neverSeen: true })
        }
        const viewStarted = Date.now()
        try {
          bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
          await body.pathfinderGoto(bot, new goals.GoalLookAtBlock(block.position, bot.world, { reach: 4.25 }), signal, 3_500, 'mine_view')
        } catch (error) {
          if (signal.aborted || body.isAbortError(error)) throw error
        }
        approachMs += Date.now() - viewStarted
        block = bot.blockAt(new McVec3(action.position.x, action.position.y, action.position.z))
        if (!block || block.name === 'air') return body.fail(startedAt, 'TARGET_CHANGED', 'Mining target changed before digging', true)
        if (!body.blockSurfaceVisible(bot, block as any, 4.75)) {
          return body.fail(startedAt, 'TARGET_NOT_VISIBLE', `Mining target ${block.name} is not visible from the current position or any nearby viewpoint`, true, { openFaces })
        }
      }
      const visibleReach = bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5))
      if (body.perceptionMode === 'human_equivalent' && visibleReach > 4.75) {
        return body.fail(startedAt, 'MINE_TARGET_OUT_OF_REACH', `Mining target is ${visibleReach.toFixed(2)} blocks away after approach`, true)
      }
      const breakSafety = body.breakSafetyMovements(bot)
      if (!(breakSafety as any).safeToBreak(block)) return body.fail(startedAt, 'UNSAFE_TO_BREAK', `Pathfinder considers ${block.name} unsafe to break`, true)
      const supportFall = body.supportFallDamage(bot, block.position)
      if (supportFall && supportFall.damage > 0 && (supportFall.damage >= (bot.health ?? 20) - 1 || (bot.health ?? 20) <= 6)) {
        return body.fail(startedAt, 'UNSAFE_TO_BREAK', `${block.name} is the only block under the player: a ${supportFall.drop}-block fall (${supportFall.damage} damage at ${Math.round(bot.health ?? 20)} hp); step onto solid ground or mine it from the side`, true, { supportFall })
      }
      const equipStarted = Date.now()
      try {
        await bot.tool.equipForBlock(block, { requireHarvest: action.collectDrops !== false, getFromChest: false })
      } catch (error) {
        if (/harvestable tool/i.test(String((error as Error)?.message ?? error))) {
          return body.fail(startedAt, 'NO_HARVEST_TOOL', `No tool that harvests ${block.name}; it can still be broken by hand without a drop (resource.mine_block with collectDrops:false, slow for stone)`, true)
        }
        throw error
      }
      equipMs += Date.now() - equipStarted

      const droppedIds = new Set<number>()
      const droppedNames = new Set<string>()
      const rememberDrop = (entity: any): void => {
        if (!entity?.position || typeof entity.id !== 'number') return
        if (typeof entity.getDroppedItem !== 'function') return
        const item = entity.getDroppedItem()
        if (!item) return
        if (entity.position.distanceTo(block!.position.offset(0.5, 0.5, 0.5)) > 4) return
        droppedIds.add(entity.id)
        if (item.name) droppedNames.add(String(item.name))
      }
      const scanNearbyDrops = (): void => {
        for (const entity of Object.values(bot.entities) as any[]) {
          rememberDrop(entity)
        }
      }
      const onDrop = (entity: any): void => {
        rememberDrop(entity)
      }
      if (collectDrops) bot.on('itemDrop', onDrop)
      try {
        const digStarted = Date.now()
        // Digging while airborne is 5x slower: a stair step began every third block mid-fall
        // (0.4 s -> 2.5 s). Land first. The look is instant too: the default smooth turn
        // (3 rad/s) spent up to 1 s swinging from the floor to a head-high block.
        for (let tick = 0; tick < 10 && !bot.entity.onGround && !(bot.entity as any).isInWater && !(bot.entity as any).isOnLadder; tick++) await bot.waitForTicks(1)
        await bot.dig(block, true)
        // Do not rely on Mineflayer emitting blockUpdate synchronously for
        // self-originated mutations. Any exact dig changes generic/non-air
        // candidate membership and named-query results immediately.
        body.invalidateBlockCandidateCache()
        digMs += Date.now() - digStarted
        // Most vanilla drops are observable within one or two ticks. Poll
        // adaptively instead of unconditionally stalling every mined block
        // for ten ticks; retain a bounded fallback for slower servers.
        const detectStarted = Date.now()
        if (collectDrops) {
          for (let tick = 0; tick < 6 && droppedIds.size === 0; tick++) {
            scanNearbyDrops()
            if (droppedIds.size > 0) break
            await bot.waitForTicks(1)
          }
        }
        dropDetectMs += Date.now() - detectStarted
      } finally {
        if (collectDrops) bot.removeListener('itemDrop', onDrop)
      }

      // Some protocol versions can emit the item metadata update before the
      // high-level itemDrop listener is attached/fully populated. Re-scan
      // tracked entities near the mined block so pickup does not depend on a
      // single event ordering.
      if (collectDrops) scanNearbyDrops()

      // Best-effort pickup without allowing Pathfinder to alter the world.
      // Drops are normally only a few blocks from the mined block, so try
      // a bounded direct walk first. Falling back immediately to A* made a
      // simple log pickup cost 8-12 seconds on uneven forest terrain.
      let collectedDrops = 0
      const pickupStarted = Date.now()
      if (!collectDrops) {
        return {
          ok: true,
          code: 'OK',
          message: 'mine executed',
          startedAt,
          endedAt: now(),
          evidence: { collectDrops: false, observedDrops: 0, collectedDrops: 0, approachMs, equipMs, digMs, dropDetectMs, pickupMs: 0 },
          retryable: false
        }
      }
      const attemptedIds = new Set<number>()
      const pickupDrop = async (id: number): Promise<void> => {
        attemptedIds.add(id)
        let drop = bot.entities[id]
        if (!drop?.position) return
        try {
          // Let a newly spawned item begin falling. On uneven terrain the
          // player's current Y can differ from the item's landing Y by a
          // full block, so do not force Pathfinder toward the player's Y.
          for (let tick = 0; tick < 4 && bot.entities[id]; tick++) {
            await bot.waitForTicks(1)
            const current = bot.entities[id] as any
            if (!current?.position) break
            if (Math.abs(Number(current.velocity?.y ?? 0)) < 0.04) break
          }
          drop = bot.entities[id]
          if (!drop?.position) { collectedDrops++; return }
          let walkTarget = new McVec3(drop.position.x, bot.entity.position.y, drop.position.z)
          let horizontalDistance = Math.hypot(walkTarget.x - bot.entity.position.x, walkTarget.z - bot.entity.position.z)
          if (horizontalDistance > 0.7 && horizontalDistance <= 4.5 && body.directWalkRouteSafe(bot, walkTarget)) {
            await body.directWalkToward(bot, walkTarget, 0.65, signal, 1_250)
          }

          // Most pickups complete immediately once the player intersects
          // the item. Give the server a short bounded window before A*.
          for (let tick = 0; tick < 8 && bot.entities[id]; tick++) await bot.waitForTicks(1)
          drop = bot.entities[id]
          if (drop?.position) {
            bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
            horizontalDistance = Math.hypot(drop.position.x - bot.entity.position.x, drop.position.z - bot.entity.position.z)
            if (horizontalDistance > 0.8) {
              await body.pathfinderGoto(bot, new goals.GoalNearXZ(drop.position.x, drop.position.z, 1), signal, 3_000, 'drop_pickup_xz')
            }
            for (let tick = 0; tick < 8 && bot.entities[id]; tick++) await bot.waitForTicks(1)
            drop = bot.entities[id]
            if (drop?.position && bot.entity.position.distanceTo(drop.position) > 1.6) {
              bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
              await body.pathfinderGoto(bot, new goals.GoalNear(drop.position.x, drop.position.y, drop.position.z, 1.25), signal, 2_500, 'drop_pickup_xyz')
              for (let tick = 0; tick < 6 && bot.entities[id]; tick++) await bot.waitForTicks(1)
            }
          }
          if (!bot.entities[id]) collectedDrops++
        } catch (error) {
          if (signal.aborted || body.isAbortError(error)) throw error
          // Drop may already be picked up, move, or become unreachable.
        }
      }
      for (const id of droppedIds) await pickupDrop(id)

      // Minecraft can merge a freshly mined item entity into another stack,
      // which removes the original entity id without actually putting the
      // item in inventory. Sweep matching nearby item stacks after the first
      // pass so "entity disappeared" is not mistaken for "pickup complete".
      for (let pass = 0; pass < 2 && droppedNames.size > 0; pass++) {
        const leftovers = (Object.values(bot.entities) as any[]).filter((entity) => {
          if (!entity?.position || typeof entity.id !== 'number') return false
          if (typeof entity.getDroppedItem !== 'function') return false
          const item = entity.getDroppedItem()
          if (!item || !droppedNames.has(String(item.name ?? ''))) return false
          return entity.position.distanceTo(block!.position.offset(0.5, 0.5, 0.5)) <= 4
        })
        if (leftovers.length === 0) break
        for (const entity of leftovers) await pickupDrop(entity.id)
      }
      pickupMs += Date.now() - pickupStarted
      return {
        ok: true,
        code: 'OK',
        message: 'mine executed',
        startedAt,
        endedAt: now(),
        evidence: { observedDrops: droppedIds.size, observedDropNames: [...droppedNames], collectedDrops, approachMs, equipMs, digMs, dropDetectMs, pickupMs },
        retryable: false
      }
    }
    case 'equip': {
      const item = bot.inventory.items().find((x) => x.name === action.item)
      if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing item: ${action.item}`, true)
      const destination = normalizeEquipDestination(action.destination) as any
      await bot.equip(item, destination)
      await bot.waitForTicks(1)
      let equippedName: string | null = null
      if (destination === 'hand') {
        equippedName = bot.heldItem?.name ?? null
      } else {
        try {
          const slot = bot.getEquipmentDestSlot(destination)
          equippedName = bot.inventory.slots[slot]?.name ?? null
        } catch {
          equippedName = null
        }
      }
      if (equippedName !== action.item) {
        return body.fail(startedAt, 'EQUIP_NOT_CONFIRMED', `Equip completed but ${action.item} was not present in ${destination}`, true, {
          item: action.item,
          destination,
          equippedName
        })
      }
      return {
        ok: true,
        code: 'OK',
        message: 'equip executed',
        startedAt,
        endedAt: now(),
        evidence: { item: action.item, destination, equippedName },
        retryable: false
      }
    }
    case 'equip_match': {
      const needle = action.nbtContains?.toLowerCase()
      const item = bot.inventory.items().find((x) => x.name === action.item && (!needle || body.itemMetadataSearchText(bot, x).includes(needle)))
      if (!item) return body.fail(startedAt, 'MISSING_MATCHING_ITEM', `Missing matching item: ${action.item}${needle ? ` nbt~${needle}` : ''}`, true)
      const destination = normalizeEquipDestination(action.destination) as any
      await bot.equip(item, destination)
      await bot.waitForTicks(1)
      let equipped: any = null
      if (destination === 'hand') {
        equipped = bot.heldItem
      } else {
        try {
          const slot = bot.getEquipmentDestSlot(destination)
          equipped = bot.inventory.slots[slot]
        } catch {
          equipped = null
        }
      }
      const metadataStillMatches = !needle || (equipped && body.itemMetadataSearchText(bot, equipped).includes(needle))
      if (!equipped || equipped.name !== action.item || !metadataStillMatches) {
        return body.fail(startedAt, 'EQUIP_MATCH_NOT_CONFIRMED', `Matching ${action.item} was not confirmed in ${destination}`, true, {
          item: action.item,
          destination,
          needle,
          equippedName: equipped?.name ?? null,
          metadataStillMatches
        })
      }
      return {
        ok: true,
        code: 'OK',
        message: 'equip_match executed',
        startedAt,
        endedAt: now(),
        evidence: { item: action.item, destination, needle, equippedName: equipped.name, metadataMatched: true },
        retryable: false
      }
    }
    case 'attack': {
      const entity = bot.entities[action.entityId]
      if (!entity) return body.fail(startedAt, 'MISSING_ENTITY', `Entity ${action.entityId} is not tracked`, true)
      const canSeeEntity = (bot as any).canSeeEntity?.bind(bot)
      if (body.perceptionMode === 'human_equivalent' && typeof canSeeEntity === 'function' && !canSeeEntity(entity)) {
        return body.fail(startedAt, 'TARGET_NOT_VISIBLE', `Entity ${action.entityId} is not visible`, true)
      }
      const materialScore = (name: string): number => {
        if (name.startsWith('netherite_')) return 60
        if (name.startsWith('diamond_')) return 50
        if (name.startsWith('iron_')) return 40
        if (name.startsWith('stone_')) return 30
        if (name.startsWith('golden_')) return 20
        if (name.startsWith('wooden_')) return 10
        return 0
      }
      const meleeWeapon = bot.inventory.items()
        .filter((item) => /_(?:sword|axe)$/.test(item.name))
        .sort((a, b) => {
          const score = (item: typeof a): number => (/_sword$/.test(item.name) ? 100 : 50) + materialScore(item.name)
          return score(b) - score(a)
        })[0]
      if (meleeWeapon) {
        await bot.equip(meleeWeapon, 'hand')
      } else if (bot.heldItem && !/_(?:sword|axe)$/.test(bot.heldItem.name)) {
        // Avoid punching with an arbitrary building block/tool just because
        // it happened to be selected when combat began.
        try { await bot.unequip('hand') } catch { /* best effort */ }
      }
      const weaponUsed = bot.heldItem?.name ?? 'empty_hand'
      const started = body.melee?.start(entity.id) ?? false
      if (!started) return body.fail(startedAt, 'MISSING_ENTITY', `Entity ${action.entityId} is no longer tracked`, true)
      return {
        ok: true,
        code: 'OK',
        message: `Melee engagement started with ${weaponUsed}`,
        startedAt,
        endedAt: now(),
        evidence: { weaponUsed, targetId: entity.id, initialDistance: bot.entity.position.distanceTo(entity.position) },
        retryable: false
      }
    }
    case 'ranged_attack': {
      const entity = bot.entities[action.entityId]
      if (!entity) return body.fail(startedAt, 'MISSING_ENTITY', `Entity ${action.entityId} is not tracked`, true)
      const weapon = bot.inventory.items().find((x) => x.name === action.weapon)
      if (!weapon) return body.fail(startedAt, 'MISSING_WEAPON', `Missing ranged weapon: ${action.weapon}`, true)
      const ammoNames = action.weapon === 'bow' ? ['arrow', 'spectral_arrow', 'tipped_arrow']
        : action.weapon === 'crossbow' ? ['arrow', 'spectral_arrow', 'tipped_arrow', 'firework_rocket']
          : ['trident']
      if (action.weapon !== 'trident' && !bot.inventory.items().some((x) => ammoNames.includes(x.name))) {
        return body.fail(startedAt, 'MISSING_AMMO', `No ammunition for ${action.weapon}`, true)
      }
      if (!(bot as any).hawkEye) return body.fail(startedAt, 'STRICT_PROFILE_DENIED', 'Hawkeye aim assistance is not loaded on this server profile', false)
      await bot.equip(weapon, 'hand')
      ;(bot as any).hawkEye.oneShot(entity, action.weapon)
      await body.abortableSleep(action.weapon === 'crossbow' ? 1800 : 1400, signal)
      break
    }
  }
  return undefined
}
