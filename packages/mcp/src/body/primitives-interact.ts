// Place, container transfer, toss and generic window primitives.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import { Vec3 as McVec3 } from 'vec3'
import { aimAtFace, LEGACY_PLACE_REACH, placeAimLegacy, placeReach, trackSentRotation } from '../place-aim.js'
import type { PrimitiveAction, SkillResult } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { naturalGroundCover, now, raceAbort, v } from './shared.js'

export async function runInteractPrimitive(body: MineflayerBody, bot: Bot, action: PrimitiveAction, startedAt: number, signal: AbortSignal): Promise<SkillResult | undefined> {
  switch (action.type) {
    case 'place': {
      const item = bot.inventory.items().find((x) => x.name === action.item)
      if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing item: ${action.item}`, true)
      const target = new McVec3(action.position.x, action.position.y, action.position.z)
      const self = bot.entity.position
      const playerMinX = self.x - 0.3
      const playerMaxX = self.x + 0.3
      const playerMinY = self.y
      const playerMaxY = self.y + 1.8
      const playerMinZ = self.z - 0.3
      const playerMaxZ = self.z + 0.3
      const intersectsSelf =
        target.x < playerMaxX && target.x + 1 > playerMinX &&
        target.y < playerMaxY && target.y + 1 > playerMinY &&
        target.z < playerMaxZ && target.z + 1 > playerMinZ
      if (intersectsSelf && !(await body.stepOutOfCell(bot, target, signal))) {
        return body.fail(startedAt, 'TARGET_OCCUPIED_BY_SELF', `Cannot place ${action.item} inside the player's collision box and no free neighbouring cell to step into`, true)
      }
      let existing = bot.blockAt(target)
      // Flowers, leaf litter and similar ground cover have no collision
      // but the server refuses to place into them. A player just breaks
      // them first (instantly, by hand).
      if (existing && existing.boundingBox === 'empty' && naturalGroundCover.test(existing.name)) {
        try {
          await bot.dig(existing, true)
          await bot.waitForTicks(1)
          body.invalidateBlockCandidateCache()
        } catch { /* fall through: placement reports the real outcome */ }
        existing = bot.blockAt(target)
      }
      if (existing && existing.boundingBox !== 'empty' && existing.name !== 'air') {
        return body.fail(startedAt, 'TARGET_OCCUPIED', `Target occupied by ${existing.name}`, true)
      }
      const offsetsByFace: Record<string, McVec3> = {
        up: new McVec3(0, -1, 0), down: new McVec3(0, 1, 0),
        east: new McVec3(-1, 0, 0), west: new McVec3(1, 0, 0),
        south: new McVec3(0, 0, -1), north: new McVec3(0, 0, 1)
      }
      const defaultOffsets = [
        new McVec3(0, -1, 0), new McVec3(0, 1, 0), new McVec3(-1, 0, 0),
        new McVec3(1, 0, 0), new McVec3(0, 0, -1), new McVec3(0, 0, 1)
      ]
      const preferredOffset = action.face ? offsetsByFace[action.face] : undefined
      const offsets = preferredOffset
        ? [preferredOffset, ...defaultOffsets.filter((x) => !x.equals(preferredOffset))]
        : defaultOffsets
      await bot.equip(item, 'hand')
      const errors: string[] = []
      let placed = false
      let usableSupport = false
      // Gorev 10 (Grim RotationPlace, place-aim.ts): vanilla reach (block_interaction_range 4.5) and the click
      // goes to what the crosshair of the sent rotation hits. Old: MCAI_PLACE_AIM_LEGACY=1 (5.0, pre-chosen face).
      const crosshairAim = body.perceptionMode === 'human_equivalent' && !placeAimLegacy()
      const placeReachBlocks = crosshairAim ? placeReach(bot) : LEGACY_PLACE_REACH
      if (crosshairAim) trackSentRotation(bot)
      for (const targetToReference of offsets) {
        const reference = bot.blockAt(target.plus(targetToReference))
        if (!reference || reference.boundingBox === 'empty' || reference.name === 'air') continue
        const face = target.minus(reference.position)
        let visibleDelta: McVec3 | undefined
        if (body.perceptionMode === 'human_equivalent') {
          visibleDelta = body.visibleBlockFaceDelta(bot, reference as any, face, placeReachBlocks)
          if (!visibleDelta) continue
        }
        usableSupport = true
        try {
          if (crosshairAim && visibleDelta) {
            const firstDelta: McVec3 = visibleDelta
            let first = true
            const aim = await aimAtFace(bot, reference.position, face, placeReachBlocks, {
              pickDelta: () => {
                if (first) { first = false; return firstDelta }
                return body.visibleBlockFaceDelta(bot, reference as any, face, placeReachBlocks)
              },
              lookAt: (point) => bot.lookAt(new McVec3(point.x, point.y, point.z), false),
              waitTick: () => bot.waitForTicks(1),
              throwIfAborted: () => body.throwIfAborted(signal)
            })
            if (!aim.cursor) {
              const seen = aim.lastHit ? `${aim.lastHit.name ?? 'block'} at ${aim.lastHit.position.x},${aim.lastHit.position.y},${aim.lastHit.position.z} (${aim.lastHit.distance.toFixed(2)})` : `nothing within ${placeReachBlocks.toFixed(2)}`
              errors.push(`crosshair not on the support face of ${reference.name} after ${aim.aims} aim(s); it is on ${seen}`)
              continue
            }
            // The look already ended on this point; _genericPlace's own lookAt is a no-op turn.
            await (bot as any)._placeBlockWithOptions(reference, face, { swingArm: 'right', delta: new McVec3(aim.cursor.x, aim.cursor.y, aim.cursor.z), forceLook: 'ignore' })
          } else if (visibleDelta) {
            await (bot as any)._placeBlockWithOptions(reference, face, { swingArm: 'right', delta: visibleDelta })
          } else {
            await bot.placeBlock(reference, face)
          }
          placed = true
          // Self placements are not guaranteed to reach blockUpdate before
          // the next verification query. Invalidate eagerly so a freshly
          // built structure cannot be hidden behind a stale findBlocks()
          // candidate list.
          body.invalidateBlockCandidateCache()
          break
        } catch (error) {
          if (crosshairAim && signal.aborted) throw error
          errors.push(error instanceof Error ? error.message : String(error))
        }
      }
      if (!placed && body.perceptionMode === 'human_equivalent' && !usableSupport) {
        return body.fail(startedAt, 'TARGET_NOT_VISIBLE', `No visible in-range support face is available for ${action.item} at the target`, true)
      }
      if (!placed) return body.fail(startedAt, 'NO_VALID_PLACEMENT_FACE', `No adjacent support accepted ${action.item}: ${errors.slice(0, 3).join('; ')}`, true)
      // `placeBlock()` resolving only proves that the interaction packet was
      // accepted locally. Verify the exact target cell after the server
      // update before reporting success so higher-level builders can use a
      // successful primitive as a real placement postcondition.
      let confirmed = bot.blockAt(target)
      if (!confirmed || confirmed.name === 'air') {
        await bot.waitForTicks(1)
        confirmed = bot.blockAt(target)
      }
      if (!confirmed || confirmed.name === 'air') {
        return body.fail(startedAt, 'PLACEMENT_NOT_CONFIRMED', `${action.item} interaction completed but target remained air at ${target.x},${target.y},${target.z}`, true)
      }
      return {
        ok: true,
        code: 'OK',
        message: `Placed ${action.item} as ${confirmed.name}`,
        startedAt,
        endedAt: now(),
        evidence: {
          item: action.item,
          blockName: confirmed.name,
          position: v(confirmed.position)
        },
        retryable: false
      }
    }
    case 'deposit':
    case 'withdraw': {
      const block = bot.blockAt(new McVec3(action.container.x, action.container.y, action.container.z))
      if (!block) return body.fail(startedAt, 'NO_CONTAINER', 'Container block is not loaded', true)
      if (body.perceptionMode === 'human_equivalent') {
        await body.approachBlockView(bot, block, signal)
        if (!body.blockVisible(bot, block as any, v(bot.entity.position))) return body.fail(startedAt, 'TARGET_NOT_VISIBLE', 'Container is not visible; no walkable spot that sees it was found (walled in? open a way or use the door)', true)
        if (bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 6) return body.fail(startedAt, 'OUT_OF_RANGE', 'Container is out of interaction range', true)
      }
      const registry = bot.registry as any
      const itemType = registry.itemsByName?.[action.item]?.id
      if (typeof itemType !== 'number') return body.fail(startedAt, 'UNKNOWN_ITEM', `Unknown item: ${action.item}`, false, {
        requestedItem: action.item,
        suggestions: body.registryNameSuggestions(action.item, Object.keys(registry.itemsByName ?? {}))
      })
      if (!/chest|barrel|shulker_box|hopper|dispenser|dropper|crafter/.test(block.name)) {
        return body.fail(startedAt, 'NOT_A_CONTAINER', `${block.name} at ${action.container.x},${action.container.y},${action.container.z} is not a storage container; check query_containers for the real chest position`, false, { found: block.name })
      }
      const carried = (): number => bot.inventory.items().filter((x) => x.name === action.item).reduce((n, x) => n + x.count, 0)
      const before = carried()
      if (action.type === 'deposit' && before <= 0) return body.fail(startedAt, 'MISSING_ITEM', `No ${action.item} to deposit`, true)
      // Gorev 20 A26(1): a cancel does not wait for the server window; one that opens later is closed again.
      const container = await raceAbort(bot.openContainer(block), signal, () => body.abortError(signal), (late) => { try { bot.closeWindow(late as any) } catch { /* best effort */ } })
      try {
        if (action.type === 'deposit') {
          await container.deposit(itemType, null, Math.min(action.count ?? before, before))
        } else {
          const stored = container.containerItems().filter((x) => x.name === action.item).reduce((n, x) => n + x.count, 0)
          if (stored <= 0) return body.fail(startedAt, 'ITEM_NOT_IN_CONTAINER', `No ${action.item} in this container`, false, { containerItems: [...new Set(container.containerItems().map((x) => x.name))].slice(0, 12) })
          await container.withdraw(itemType, null, Math.min(action.count, stored))
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        await bot.waitForTicks(2)
        const moved = Math.abs(carried() - before)
        if (/destination full|full/i.test(message)) {
          return body.fail(startedAt, action.type === 'deposit' ? 'CONTAINER_FULL' : 'INVENTORY_FULL', `${action.type === 'deposit' ? 'Container' : 'Inventory'} is full after moving ${moved} ${action.item}`, false, { moved })
        }
        throw error
      } finally {
        container.close()
      }
      break
    }
    case 'interact_block': {
      const block = bot.blockAt(new McVec3(action.position.x, action.position.y, action.position.z))
      if (!block) return body.fail(startedAt, 'NO_BLOCK', 'Interaction target not loaded', true)
      if (body.perceptionMode === 'human_equivalent') {
        if (!body.blockVisible(bot, block as any, v(bot.entity.position))) return body.fail(startedAt, 'TARGET_NOT_VISIBLE', 'Interaction target is not visible', true)
        if (bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) > 6) return body.fail(startedAt, 'OUT_OF_RANGE', 'Interaction target is out of range', true)
      }
      await bot.activateBlock(block)
      break
    }
    case 'interact_entity': {
      const entity = bot.entities[action.entityId]
      if (!entity) return body.fail(startedAt, 'MISSING_ENTITY', `Entity ${action.entityId} is not tracked`, true)
      if (body.perceptionMode === 'human_equivalent') {
        const canSeeEntity = (bot as any).canSeeEntity
        if (typeof canSeeEntity === 'function' && !canSeeEntity.call(bot, entity)) return body.fail(startedAt, 'TARGET_NOT_VISIBLE', `Entity ${action.entityId} is not visible`, true)
        if (bot.entity.position.distanceTo(entity.position) > 6) return body.fail(startedAt, 'OUT_OF_RANGE', `Entity ${action.entityId} is out of interaction range`, true)
      }
      await body.approachEntityForUse(bot, entity, signal)
      await bot.activateEntity(entity)
      break
    }
    case 'toss': {
      const item = bot.inventory.items().find((x) => x.name === action.item)
      if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing item: ${action.item}`, true)
      const available = bot.inventory.items().filter((entry) => entry.name === action.item).reduce((sum, entry) => sum + entry.count, 0)
      if (available < action.count) {
        return body.fail(startedAt, 'INSUFFICIENT_ITEM', `Need ${action.count} ${action.item} to toss; only ${available} available`, true, {
          item: action.item,
          requestedCount: action.count,
          availableCount: available
        })
      }
      const beforeCount = available
      await bot.toss(item.type, item.metadata, action.count)
      await bot.waitForTicks(1)
      const afterCount = bot.inventory.items().filter((entry) => entry.name === action.item).reduce((sum, entry) => sum + entry.count, 0)
      const tossedCount = beforeCount - afterCount
      if (tossedCount < action.count) {
        return body.fail(startedAt, 'TOSS_NOT_CONFIRMED', `Toss removed ${tossedCount}/${action.count} ${action.item} from inventory`, true, {
          item: action.item,
          requestedCount: action.count,
          beforeCount,
          afterCount,
          tossedCount
        })
      }
      return {
        ok: true,
        code: 'OK',
        message: 'toss executed',
        startedAt,
        endedAt: now(),
        evidence: { item: action.item, requestedCount: action.count, tossedCount, beforeCount, afterCount },
        retryable: false
      }
    }
    case 'look_at': {
      await bot.lookAt(new McVec3(action.position.x, action.position.y, action.position.z), true)
      break
    }
    case 'whisper': {
      bot.whisper(action.username, action.message)
      // A46(6): the guarded chat path reports why a whisper was not sent (login quiet period, duplicate, full queue, safety rule).
      const whisperResult = body.strictGuards?.lastChatResult
      if (whisperResult && !whisperResult.accepted) return body.fail(startedAt, whisperResult.code, `Whisper not sent (${whisperResult.code}): rate limit, duplicate, safety rule or empty after removing formatting codes`, whisperResult.code === 'CHAT_QUEUE_FULL')
      break
    }
    case 'open_window_block': {
      const block = bot.blockAt(new McVec3(action.position.x, action.position.y, action.position.z))
      if (!block) return body.fail(startedAt, 'NO_BLOCK', 'Window target block is not loaded', true)
      if (body.perceptionMode === 'human_equivalent') {
        const canSeeBlock = (bot as any).canSeeBlock?.bind(bot)
        if (typeof canSeeBlock === 'function' && !canSeeBlock(block)) return body.fail(startedAt, 'NOT_VISIBLE', 'Window target is not visible', true)
        if (bot.entity.position.distanceTo(block.position) > 6) return body.fail(startedAt, 'OUT_OF_RANGE', 'Window target is out of interaction range', true)
      }
      await bot.openBlock(block)
      break
    }
    case 'window_transfer_item': {
      const window = bot.currentWindow
      if (!window) return body.fail(startedAt, 'NO_OPEN_WINDOW', 'No non-player window is currently open', true)
      if (action.destSlot < 0 || action.destSlot >= window.slots.length) return body.fail(startedAt, 'INVALID_SLOT', `Destination slot ${action.destSlot} is outside current window`, false)
      if (action.destSlot >= window.inventoryStart) {
        return body.fail(startedAt, 'INVALID_DESTINATION_SLOT', `Destination slot ${action.destSlot} is in the mirrored player inventory; use a container/workstation slot`, false)
      }
      const inventoryRangeItems = () => window.itemsRange(window.inventoryStart, window.inventoryEnd)
      const sourceItems = inventoryRangeItems().filter((entry: any) => entry.name === action.item)
      const item = sourceItems[0]
      if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing GUI input item: ${action.item}`, true)
      const availableCount = sourceItems.reduce((sum: number, entry: any) => sum + Number(entry.count ?? 0), 0)
      if (availableCount < action.count) {
        return body.fail(startedAt, 'INSUFFICIENT_ITEM', `Need ${action.count} ${action.item} for GUI transfer; only ${availableCount} available`, true, {
          item: action.item,
          requestedCount: action.count,
          availableCount,
          destSlot: action.destSlot
        })
      }
      const sourceCount = (): number => inventoryRangeItems()
        .filter((entry: any) => entry.name === action.item)
        .reduce((sum: number, entry: any) => sum + Number(entry.count ?? 0), 0)
      const beforeSourceCount = sourceCount()
      const beforeDest = window.slots[action.destSlot]
      const beforeDestCount = beforeDest?.count ?? 0
      await bot.transfer({
        window,
        itemType: item.type,
        metadata: null,
        count: action.count,
        sourceStart: window.inventoryStart,
        sourceEnd: window.inventoryEnd,
        destStart: action.destSlot,
        destEnd: action.destSlot + 1
      })
      await bot.waitForTicks(1)
      const afterDest = window.slots[action.destSlot]
      const destDelta = (afterDest?.count ?? 0) - beforeDestCount
      const afterSourceCount = sourceCount()
      const sourceDelta = beforeSourceCount - afterSourceCount
      if (!afterDest || afterDest.type !== item.type || destDelta < action.count || sourceDelta < action.count) {
        return body.fail(startedAt, 'GUI_TRANSFER_NOT_CONFIRMED', `GUI transfer did not place ${action.count} ${action.item} into slot ${action.destSlot}`, true, {
          item: action.item,
          requestedCount: action.count,
          destSlot: action.destSlot,
          beforeDest: beforeDest ? { name: beforeDest.name, count: beforeDest.count } : null,
          afterDest: afterDest ? { name: afterDest.name, count: afterDest.count } : null,
          destDelta,
          beforeSourceCount,
          afterSourceCount,
          sourceDelta
        })
      }
      return {
        ok: true,
        code: 'OK',
        message: 'window_transfer_item executed',
        startedAt,
        endedAt: now(),
        evidence: { item: action.item, count: action.count, destSlot: action.destSlot, destDelta, sourceDelta },
        retryable: false
      }
    }
    case 'window_take_slot': {
      const window = bot.currentWindow
      if (!window) return body.fail(startedAt, 'NO_OPEN_WINDOW', 'No non-player window is currently open', true)
      if (action.slot < 0 || action.slot >= window.slots.length) return body.fail(startedAt, 'INVALID_SLOT', `Slot ${action.slot} is outside current window`, false)
      const beforeSlot = window.slots[action.slot]
      if (!beforeSlot) return body.fail(startedAt, 'EMPTY_SLOT', `Slot ${action.slot} is empty`, true)
      const inventoryCount = (name: string): number => window.itemsRange(window.inventoryStart, window.inventoryEnd)
        .filter((entry: any) => entry.name === name)
        .reduce((sum: number, entry: any) => sum + Number(entry.count ?? 0), 0)
      const beforeInventory = inventoryCount(beforeSlot.name)
      const expectedCount = beforeSlot.count
      await bot.putAway(action.slot)
      await bot.waitForTicks(1)
      const afterSlot = window.slots[action.slot]
      const afterInventory = inventoryCount(beforeSlot.name)
      const removedFromSlot = expectedCount - (afterSlot?.name === beforeSlot.name ? afterSlot.count : 0)
      const inventoryDelta = afterInventory - beforeInventory
      if (removedFromSlot < expectedCount || inventoryDelta < expectedCount) {
        return body.fail(startedAt, 'GUI_TAKE_NOT_CONFIRMED', `GUI slot ${action.slot} was not fully moved into inventory`, true, {
          slot: action.slot,
          item: beforeSlot.name,
          expectedCount,
          removedFromSlot,
          inventoryDelta,
          afterSlot: afterSlot ? { name: afterSlot.name, count: afterSlot.count } : null
        })
      }
      return {
        ok: true,
        code: 'OK',
        message: 'window_take_slot executed',
        startedAt,
        endedAt: now(),
        evidence: { slot: action.slot, item: beforeSlot.name, count: expectedCount, inventoryDelta },
        retryable: false
      }
    }
    case 'window_button': {
      const window = bot.currentWindow
      if (!window) return body.fail(startedAt, 'NO_OPEN_WINDOW', 'No non-player window is currently open', true)
      if (!Number.isInteger(action.button) || action.button < 0 || action.button > 255) return body.fail(startedAt, 'INVALID_BUTTON', `Container button ${action.button} is invalid`, false)
      // Prismarine keeps the historical packet name `enchant_item`, while modern
      // protocol schemas identify it as ServerboundContainerButtonClickPacket.
      ;(bot as any)._client.write('enchant_item', { windowId: window.id, enchantment: action.button })
      await bot.waitForTicks(1)
      break
    }
    case 'window_click': {
      if (!bot.currentWindow) return body.fail(startedAt, 'NO_OPEN_WINDOW', 'No non-player window is currently open', true)
      if (action.slot < -999 || action.slot >= bot.currentWindow.slots.length) return body.fail(startedAt, 'INVALID_SLOT', `Slot ${action.slot} is outside the current window`, false)
      if (!Number.isInteger(action.mode) || action.mode < 0 || action.mode > 6) return body.fail(startedAt, 'INVALID_CLICK_MODE', `Window click mode ${action.mode} is outside protocol range 0..6`, false)
      await bot.clickWindow(action.slot, action.mouseButton, action.mode)
      break
    }
    case 'close_window': {
      if (bot.currentWindow) await bot.closeWindow(bot.currentWindow)
      break
    }
  }
  return undefined
}
