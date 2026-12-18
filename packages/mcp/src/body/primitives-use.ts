// Use / consume / chat / sign / book primitives.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import { Vec3 as McVec3 } from 'vec3'
import { chooseFood, foodLegacy, foodModeOf, FOODS } from '../food-policy.js'
import type { PrimitiveAction, SkillResult } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { autoEatAvoided, cancelWaitLegacy, now, raceAbort, v } from './shared.js'

export async function runUsePrimitive(body: MineflayerBody, bot: Bot, action: PrimitiveAction, startedAt: number, signal: AbortSignal): Promise<SkillResult | undefined> {
  switch (action.type) {
    case 'chat': {
      bot.chat(action.message)
      const chatResult = body.strictGuards?.lastChatResult
      if (chatResult && !chatResult.accepted) return body.fail(startedAt, chatResult.code, `Chat message not sent (${chatResult.code}): rate limit, duplicate or empty after removing formatting codes`, chatResult.code === 'CHAT_QUEUE_FULL')
      if (chatResult) return { ok: true, code: 'OK', message: chatResult.code === 'QUEUED' ? `chat queued (sent in ~${Math.ceil(chatResult.delayMs / 100) / 10}s)` : 'chat sent', startedAt, endedAt: now(), evidence: { text: chatResult.text }, retryable: false }
      break
    }
    case 'custom_payload': {
      if (!/^[A-Za-z0-9_.:-]{1,256}$/.test(action.channel)) return body.fail(startedAt, 'INVALID_CHANNEL', `Invalid custom payload channel: ${action.channel}`, false)
      const encoded = action.dataBase64.replace(/\s+/g, '')
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(encoded) || encoded.length % 4 === 1) return body.fail(startedAt, 'INVALID_PAYLOAD_ENCODING', 'Custom payload data must be valid base64', false)
      const data = Buffer.from(encoded, 'base64')
      if (data.length > 64 * 1024) return body.fail(startedAt, 'PAYLOAD_TOO_LARGE', `Custom payload is ${data.length} bytes; max is 65536`, false)
      ;(bot as any)._client.write('custom_payload', { channel: action.channel, data })
      break
    }
    case 'wait': {
      await body.abortableSleep(action.ms, signal)
      break
    }
    case 'use': {
      if (action.item) {
        const item = bot.inventory.items().find((x) => x.name === action.item)
        if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing item: ${action.item}`, true)
        await bot.equip(item, 'hand')
      }
      const heldBefore = bot.heldItem
      if (!heldBefore) return body.fail(startedAt, 'NO_HELD_ITEM', 'Cannot use an item with an empty hand', true)
      const usedItem = heldBefore.name
      const beforeCount = bot.inventory.items().filter((x) => x.name === usedItem).reduce((sum, x) => sum + x.count, 0)
      const beforeState = body.itemStateSignature(bot, heldBefore)
      bot.activateItem()
      let afterCount = beforeCount
      let afterState = beforeState
      // Instant-use items (splash potions, pearls, eggs, etc.) normally
      // mutate the held stack within a couple of server ticks, while
      // continuous-use items (bow/shield/spyglass) remain in the active-use
      // state. Accept either observable contract, but do not report OK for
      // an empty/no-op activation that the server immediately rejects.
      for (let tick = 0; tick < 4; tick++) {
        body.throwIfAborted(signal)
        await bot.waitForTicks(1)
        afterCount = bot.inventory.items().filter((x) => x.name === usedItem).reduce((sum, x) => sum + x.count, 0)
        afterState = body.itemStateSignature(bot, bot.heldItem)
        if (afterCount !== beforeCount || afterState !== beforeState) break
      }
      const usingHeldItem = Boolean((bot as any).usingHeldItem)
      const countDelta = beforeCount - afterCount
      const stateChanged = afterState !== beforeState
      if (!usingHeldItem && countDelta === 0 && !stateChanged) {
        return body.fail(startedAt, 'USE_NOT_CONFIRMED', `Use of ${usedItem} produced no held-use state or item mutation`, true, {
          item: usedItem,
          beforeCount,
          afterCount,
          countDelta,
          stateChanged,
          usingHeldItem
        })
      }
      return {
        ok: true,
        code: 'OK',
        message: 'use executed',
        startedAt,
        endedAt: now(),
        evidence: { item: usedItem, beforeCount, afterCount, countDelta, stateChanged, usingHeldItem },
        retryable: false
      }
    }
    case 'use_item_on_block': {
      const block = bot.blockAt(new McVec3(action.position.x, action.position.y, action.position.z))
      if (!block) return body.fail(startedAt, 'NO_BLOCK', 'Use target block is not loaded', true)
      if (action.item) {
        const item = bot.inventory.items().find((x) => x.name === action.item)
        if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing interaction item: ${action.item}`, true)
        await bot.equip(item, 'hand')
      }
      // Filling a bucket/bottle is not a block click: the player uses the
      // item while looking at a source block and the server ray-traces
      // the fluid. activateBlock on water does nothing (changed:false).
      if (action.item && /^(bucket|glass_bottle)$/.test(action.item) && /^(water|lava)$/.test(block.name)) {
        const resultName = action.item === 'glass_bottle' ? 'potion' : `${block.name}_bucket`
        const countOf = (name: string): number => bot.inventory.items().filter((x) => x.name === name).reduce((sum, x) => sum + x.count, 0)
        const eye = bot.entity.position.offset(0, 1.62, 0)
        const aim = block.position.offset(0.5, 0.8, 0.5)
        const distance = eye.distanceTo(aim)
        const source = (block as any).metadata === 0
        if (distance > 4.5) return body.fail(startedAt, 'OUT_OF_RANGE', `${block.name} at ${block.position} is ${distance.toFixed(1)} blocks from your eyes; stand within ~4 blocks of a source block`, true)
        const before = countOf(resultName)
        await bot.lookAt(aim, true)
        bot.activateItem()
        await new Promise((resolve) => setTimeout(resolve, 150))
        bot.deactivateItem()
        let filled = false
        for (let waited = 0; waited < 1000 && !filled; waited += 50) {
          await new Promise((resolve) => setTimeout(resolve, 50))
          filled = countOf(resultName) > before
        }
        const evidence = { item: action.item, result: resultName, target: block.name, source, distance: Number(distance.toFixed(2)) }
        if (!filled) return body.fail(startedAt, 'FILL_NOT_CONFIRMED', `Used ${action.item} on ${block.name} but got no ${resultName}${source ? '' : ' (that block is flowing, not a source: aim at a still source block)'}; check the view to the fluid is clear`, true, evidence)
        body.invalidateBlockCandidateCache()
        return { ok: true, code: 'OK', message: `Filled ${action.item} -> ${resultName}`, startedAt, endedAt: now(), evidence, retryable: false }
      }
      const direction = action.face ? new McVec3(action.face.x, action.face.y, action.face.z) : undefined
      const cursor = action.cursor ? new McVec3(action.cursor.x, action.cursor.y, action.cursor.z) : undefined
      // Report what the interaction changed (tilled soil, planted seed,
      // lit fire): low shapes such as a fresh crop are not "visible" to
      // later perception queries, so callers verify from this evidence.
      const adjacentPos = direction ? block.position.plus(direction) : block.position.offset(0, 1, 0)
      const targetBefore = block.name
      const adjacentBefore = bot.blockAt(adjacentPos)?.name
      await bot.activateBlock(block, direction, cursor)
      let targetAfter = targetBefore
      let adjacentAfter = adjacentBefore
      for (let waited = 0; waited < 500; waited += 50) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        targetAfter = bot.blockAt(block.position)?.name ?? targetAfter
        adjacentAfter = bot.blockAt(adjacentPos)?.name ?? adjacentAfter
        if (targetAfter !== targetBefore || adjacentAfter !== adjacentBefore) break
      }
      const changed = targetAfter !== targetBefore || adjacentAfter !== adjacentBefore
      if (changed) body.invalidateBlockCandidateCache()
      return {
        ok: true,
        code: 'OK',
        message: changed ? `use_item_on_block changed ${targetBefore}->${targetAfter}, adjacent ${adjacentBefore}->${adjacentAfter}` : 'use_item_on_block executed (no block change seen)',
        startedAt,
        endedAt: now(),
        evidence: { changed, targetBefore, targetAfter, adjacentBefore, adjacentAfter, adjacent: v(adjacentPos) },
        retryable: false
      }
    }
    case 'hold_use_at_block': {
      const block = bot.blockAt(new McVec3(action.position.x, action.position.y, action.position.z))
      if (!block) return body.fail(startedAt, 'NO_BLOCK', 'Held-use target block is not loaded', true)
      const item = bot.inventory.items().find((x) => x.name === action.item)
      if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing held-use item: ${action.item}`, true)
      await bot.equip(item, 'hand')
      await bot.lookAt(block.position.offset(0.5, 0.5, 0.5), true)
      bot.activateItem()
      try { await body.abortableSleep(Math.max(50, Math.min(action.durationMs, 30_000)), signal) }
      finally { bot.deactivateItem() }
      await new Promise((resolve) => setTimeout(resolve, 150))
      body.invalidateBlockCandidateCache()
      break
    }
    case 'use_item_on_entity_at': {
      const entity = bot.entities[action.entityId]
      if (!entity) return body.fail(startedAt, 'MISSING_ENTITY', `Entity ${action.entityId} is not tracked`, true)
      if (action.item) {
        const item = bot.inventory.items().find((x) => x.name === action.item)
        if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing interaction item: ${action.item}`, true)
        await bot.equip(item, 'hand')
      }
      await bot.activateEntityAt(entity, new McVec3(action.position.x, action.position.y, action.position.z))
      break
    }
    case 'place_entity': {
      const item = bot.inventory.items().find((x) => x.name === action.item)
      if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing entity-placement item: ${action.item}`, true)
      const reference = bot.blockAt(new McVec3(action.reference.x, action.reference.y, action.reference.z))
      if (!reference) return body.fail(startedAt, 'NO_REFERENCE_BLOCK', 'Entity placement reference block is not loaded', true)
      const face = new McVec3(action.face.x, action.face.y, action.face.z)
      if (bot.entity.position.offset(0, 1.62, 0).distanceTo(reference.position.offset(0.5, 0.5, 0.5)) > 4.8) {
        return body.fail(startedAt, 'OUT_OF_RANGE', `Reference block for ${action.item} is out of reach; walk closer first`, true)
      }
      await bot.equip(item, 'hand')
      // Mineflayer only implements boats, armor stands, end crystals and
      // spawn eggs. Hanging entities (item frames, paintings) and carts are
      // a plain use-on-block click; confirm by the entity spawning there.
      if (/(?:_boat|_raft|^armor_stand|^end_crystal|_spawn_egg)$/.test(item.name)) {
        await bot.placeEntity(reference, face)
        break
      }
      const before = bot.inventory.items().filter((x) => x.name === item.name).reduce((sum, x) => sum + x.count, 0)
      const spot = reference.position.plus(face).offset(0.5, 0.5, 0.5)
      const known = new Set(Object.keys(bot.entities))
      await (bot as any)._genericPlace(reference, face, { swingArm: 'right' })
      const expected = item.name.replace(/^(?:\w+_)?minecart$|^\w+_minecart$/, 'minecart')
      let spawned: any
      for (let tick = 0; tick < 30 && !spawned; tick++) {
        await bot.waitForTicks(1)
        spawned = Object.entries(bot.entities).find(([id, entity]) => !known.has(id) && entity !== bot.entity && entity.position.distanceTo(spot) <= 1.6)?.[1]
      }
      const held = (): number => bot.inventory.items().filter((x) => x.name === item.name).reduce((sum, x) => sum + x.count, 0)
      // The slot update lands a few ticks after the entity spawn packet.
      for (let tick = 0; tick < 10 && spawned && held() >= before && bot.game.gameMode !== 'creative'; tick++) await bot.waitForTicks(1)
      const after = held()
      if (!spawned && after >= before && bot.game.gameMode !== 'creative') {
        return body.fail(startedAt, 'ENTITY_NOT_PLACED', `${item.name} did not appear on the ${JSON.stringify(action.face)} face of ${reference.name}; the face must be solid, visible and free`, true, { expected })
      }
      return {
        ok: true, code: 'OK', message: `Placed ${item.name}${spawned ? ` (${spawned.name ?? 'entity'} ${spawned.id})` : ''}`,
        startedAt, endedAt: now(), retryable: false,
        evidence: { entityId: spawned?.id, entityName: spawned?.name, consumed: before - after }
      }
    }
    case 'update_sign': {
      const block = bot.blockAt(new McVec3(action.position.x, action.position.y, action.position.z))
      if (!block || !/sign/.test(block.name)) return body.fail(startedAt, 'NO_SIGN', 'Target is not a loaded sign block', true)
      bot.updateSign(block, action.text, action.back ?? false)
      await bot.waitForTicks(2)
      break
    }
    case 'write_book': {
      const item = bot.inventory.items().find((x) => x.name === action.item)
      if (!item) return body.fail(startedAt, 'MISSING_BOOK', `Missing writable book item: ${action.item}`, true)
      if (action.pages.length === 0 || action.pages.length > 100) return body.fail(startedAt, 'INVALID_BOOK_PAGES', 'Book must contain 1..100 pages', false)
      await bot.writeBook(item.slot, action.pages.map((page) => page.slice(0, 8192)))
      break
    }
    case 'consume': {
      let consumedItemName: string
      const consumeRegistry = bot.registry as any
      const drinkable = /^(?:potion|milk_bucket|honey_bottle|ominous_bottle)$/
      // minecraft-data keeps food values in `foods`, not `items`: reading
      // items[..].foodPoints made every automatic eat report NO_FOOD.
      const foodPoints = (entry: { type: number; name: string }): number =>
        Number(consumeRegistry.foodsByName?.[entry.name]?.foodPoints ?? consumeRegistry.foods?.[entry.type]?.foodPoints ?? consumeRegistry.items?.[entry.type]?.foodPoints ?? 0)
      const edible = (entry: { type: number; name: string }): boolean => foodPoints(entry) > 0 || drinkable.test(entry.name)
      // Automatic choice skips harmful or precious food; naming it explicitly still works.
      const avoidAuto = autoEatAvoided
      if (action.item) {
        const item = bot.inventory.items().find((x) => x.name === action.item)
        if (!item) return body.fail(startedAt, 'MISSING_ITEM', `Missing item: ${action.item}`, true)
        // Consuming a non-food (e.g. leather) never starts: it would only
        // hang until mineflayer's generic "Promise timed out".
        if (!edible(item)) {
          const foods = [...new Set(bot.inventory.items().filter(edible).map((x) => x.name))]
          return body.fail(startedAt, 'NOT_EDIBLE', `${item.name} cannot be eaten or drunk${foods.length ? `; edible items carried: ${foods.join(', ')}` : '; no edible item is carried'}`, false, { item: item.name, edibleItems: foods })
        }
        await bot.equip(item, 'hand')
        consumedItemName = item.name
      } else if (!foodLegacy()) {
        // Gorev 7 food policy: the best fitting food for the deficit; harmful only when starving,
        // golden apple only in an emergency (health <= 6 or poisoned at <= 10).
        const foods = bot.inventory.items().filter((x) => foodPoints(x) > 0 || x.name === 'milk_bucket')
        const inventory = foods.map((x) => ({ name: x.name, count: x.count }))
        const ctx = { food: bot.food, health: bot.health, poisoned: body.hasEffect(bot, Object.values((bot.entity as any).effects ?? {}), 'poison') }
        const lookup = (name: string) => {
          const entry = consumeRegistry.foodsByName?.[name]
          return entry ? { points: Number(entry.foodPoints ?? 0), saturation: Number(entry.saturation ?? FOODS[name]?.saturation ?? 0) } : FOODS[name]
        }
        const mode = foodModeOf(ctx)
        // Cooking first is survival.eat's job (it knows about furnaces); here canCook is off.
        const pick = chooseFood(inventory, ctx, mode, { lookup })?.item
        const food = pick ? bot.inventory.items().find((x) => x.name === pick) : undefined
        if (!food) return body.fail(startedAt, 'NO_FOOD', foods.length ? `Nothing safe to eat now (${[...new Set(foods.map((x) => x.name))].join(', ')}); harmful food is only eaten automatically when starving (food <= 3): name it explicitly if needed` : 'No edible item found in inventory', true)
        await bot.equip(food, 'hand')
        consumedItemName = food.name
      } else {
        const foods = bot.inventory.items().filter((x) => foodPoints(x) > 0)
        const byValue = (a: { type: number; name: string }, b: { type: number; name: string }) => foodPoints(b) - foodPoints(a)
        const food = foods.filter((x) => !avoidAuto.test(x.name)).sort(byValue)[0] ?? foods.filter((x) => !/^(?:rotten_flesh|spider_eye|poisonous_potato|pufferfish)$/.test(x.name)).sort(byValue)[0]
        if (!food) return body.fail(startedAt, 'NO_FOOD', foods.length ? `Only harmful food is carried (${[...new Set(foods.map((x) => x.name))].join(', ')}); eat it explicitly by name if needed` : 'No edible item found in inventory', true)
        await bot.equip(food, 'hand')
        consumedItemName = food.name
      }
      const beforeCount = bot.inventory.items().filter((x) => x.name === consumedItemName).reduce((sum, x) => sum + x.count, 0)
      const beforeFood = bot.food
      let afterCount = beforeCount
      let foodDelta = 0
      // An eat can be interrupted (damage knockback, a slot change or a
      // dropped use packet); a player just starts eating again once.
      // Gorev 20 A26(1): a cancel (reflex, timeout) ends the eat at once: mineflayer's consume ignores deactivateItem
      // and timed out 2.5 s later, and the retry below then equipped the food and started eating AGAIN after the
      // cancel. Old: MCAI_CANCEL_WAIT_LEGACY=1.
      const legacyCancel = cancelWaitLegacy()
      for (let attempt = 0; attempt < 2; attempt++) {
        if (attempt > 0) {
          if (!legacyCancel) body.throwIfAborted(signal)
          const again = bot.inventory.items().find((x) => x.name === consumedItemName)
          if (!again) break
          await bot.equip(again, 'hand')
          if (!legacyCancel) body.throwIfAborted(signal)
        }
        try {
          await raceAbort(bot.consume(), signal, () => body.abortError(signal))
        } catch (error) {
          if (!legacyCancel) body.throwIfAborted(signal)
          if (error instanceof Error && /food is full/i.test(error.message)) {
            return body.fail(startedAt, 'FOOD_FULL', `Food is already full (${bot.food}/20); ${consumedItemName} can only be eaten when hungry`, false, { item: consumedItemName, food: bot.food })
          }
          if (attempt === 0 && error instanceof Error && /timed out|interrupt|cancel/i.test(error.message)) continue
          throw error
        }
        // `bot.consume()` resolves from the use-item lifecycle, but on modern
        // protocol versions the inventory/food packet can land a few ticks
        // later. Poll a short bounded window so verification remains strict
        // without producing false negatives from packet ordering.
        for (let tick = 0; tick < 12; tick++) {
          body.throwIfAborted(signal)
          await bot.waitForTicks(1)
          afterCount = bot.inventory.items().filter((x) => x.name === consumedItemName).reduce((sum, x) => sum + x.count, 0)
          foodDelta = bot.food - beforeFood
          if (afterCount < beforeCount || foodDelta > 0 || bot.game.gameMode === 'creative') break
        }
        if (afterCount < beforeCount || foodDelta > 0 || bot.game.gameMode === 'creative') break
      }
      const consumedCount = beforeCount - afterCount
      if (consumedCount > 0 || foodDelta > 0) body.lastEatAt = now()
      if (bot.game.gameMode !== 'creative' && consumedCount <= 0 && foodDelta <= 0) {
        return body.fail(startedAt, 'CONSUME_NOT_CONFIRMED', `Consume completed but ${consumedItemName} count/food did not change`, true, {
          item: consumedItemName,
          beforeCount,
          afterCount,
          beforeFood,
          afterFood: bot.food,
          consumedCount,
          foodDelta
        })
      }
      return {
        ok: true,
        code: 'OK',
        message: 'consume executed',
        startedAt,
        endedAt: now(),
        evidence: {
          item: consumedItemName,
          consumedCount,
          foodDelta,
          beforeFood,
          afterFood: bot.food,
          creativeMode: bot.game.gameMode === 'creative'
        },
        retryable: false
      }
    }
  }
  return undefined
}
