// Craft, smelt and brew primitives; recipe book crafting.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import type { JavaRegistry } from './mf-types.js'
import { Vec3 as McVec3 } from 'vec3'
import { craftGridLegacy, craftWithRecipeBookGrid } from '../craft-grid.js'
import { fairplayEnabled, pickKnownStation } from '../fairplay.js'
import type { PrimitiveAction, SkillResult } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { furnaceBurnTicks, furnaceFuelRank, now, minecraftData, goals, v, type RecipeBookEntry } from './shared.js'

export async function runCraftingPrimitive(body: MineflayerBody, bot: Bot, action: PrimitiveAction, startedAt: number, signal: AbortSignal): Promise<SkillResult | undefined> {
  switch (action.type) {
    case 'craft': {
      const registry = bot.registry as JavaRegistry
      const item = registry.itemsByName?.[action.item]
      if (!item) return body.fail(startedAt, 'UNKNOWN_ITEM', `Unknown item: ${action.item}`, false, {
        requestedItem: action.item,
        suggestions: body.registryNameSuggestions(action.item, Object.keys(registry.itemsByName ?? {}))
      })
      const craftingTableId = registry.blocksByName?.crafting_table?.id ?? -1
      // Gorev 20 A27(3): in human_equivalent the in-range table is also only one seen now or before (not one behind a
      // wall within 6 blocks). Old: MCAI_FAIRPLAY=0.
      const knownStations = body.perceptionMode === 'human_equivalent' && fairplayEnabled()
      const findNearTable = (): ReturnType<typeof bot.findBlock> => knownStations
        ? pickKnownStation(
          bot.findBlocks({ matching: craftingTableId, maxDistance: 6, count: 8 })
            .map((position) => bot.blockAt(position))
            .filter((block): block is NonNullable<typeof block> => Boolean(block))
            .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position)),
          (block) => body.blockVisible(bot, block, v(bot.entity.position)) || body.seenRecently(block.position)
        ) ?? null
        : bot.findBlock({ matching: craftingTableId, maxDistance: 6 })
      let table = findNearTable()
      const tableUsable = (block: typeof table): boolean => Boolean(block && bot.entity.position.distanceTo(block.position.offset(0.5, 0.5, 0.5)) <= 4.5)
      const bookRecipe = [...body.recipeBook.values()].find((entry) =>
        entry.outputItem === action.item && (entry.type === 'crafting_shaped' || entry.type === 'crafting_shapeless')
      )
      const recipeRequiresTable = Boolean(bookRecipe && ((bookRecipe.width ?? 0) > 2 || (bookRecipe.height ?? 0) > 2))
      if (recipeRequiresTable && !tableUsable(table)) {
        // Crafting is a deterministic mechanic; if the table is still in
        // loaded client state but just outside interaction range, approach
        // it automatically instead of bouncing the planner through a
        // redundant movement/craft retry cycle.
        // Gorev 18 A.3-4 (fair play, mindcraft-ce stations_through_walls=false): walk only to a table seen now or
        // before, not to one found through walls. MCAI_FAIRPLAY=0: old raw findBlock.
        const nearbyTable = table ?? (body.perceptionMode === 'human_equivalent'
          ? pickKnownStation(
            bot.findBlocks({ matching: craftingTableId, maxDistance: 32, count: 16 })
              .map((position) => bot.blockAt(position))
              .filter((block): block is NonNullable<typeof block> => Boolean(block))
              .sort((a, b) => bot.entity.position.distanceTo(a.position) - bot.entity.position.distanceTo(b.position)),
            (block) => body.blockVisible(bot, block, v(bot.entity.position)) || body.seenRecently(block.position)
          ) ?? null
          : bot.findBlock({ matching: craftingTableId, maxDistance: 32 }))
        if (nearbyTable && action.approachTable !== false) {
          bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
          try {
            await body.pathfinderGoto(
              bot,
              new goals.GoalNear(nearbyTable.position.x, nearbyTable.position.y, nearbyTable.position.z, 3.5),
              signal,
              Math.min(45_000, body.navigationTimeoutMs(bot, v(nearbyTable.position))),
              'crafting_table_approach'
            )
          } catch (error) {
            if (signal.aborted || body.isAbortError(error)) throw error
            return body.fail(
              startedAt,
              'CRAFTING_TABLE_UNREACHABLE',
              `Could not approach crafting table at ${nearbyTable.position.x},${nearbyTable.position.y},${nearbyTable.position.z}: ${error instanceof Error ? error.message : String(error)}`,
              true,
              { table: v(nearbyTable.position) }
            )
          }
          table = findNearTable()
        }
        if (!tableUsable(table)) {
          return body.fail(
            startedAt,
            nearbyTable ? 'CRAFTING_TABLE_UNREACHABLE' : 'NO_CRAFTING_TABLE',
            nearbyTable
              ? `Crafting table remained outside interaction range after approach attempt`
              : `No crafting table is known within 32 blocks for ${action.item}`,
            true,
            nearbyTable ? { table: v(nearbyTable.position) } : {}
          )
        }
      }
      // Prefer the vanilla server-authoritative recipe-book path whenever
      // the recipe is known. On modern 26.x servers Mineflayer's local
      // craft bookkeeping can occasionally resolve successfully after
      // consuming inputs without the output being committed server-side.
      // The recipe-book path verifies the authoritative output slot/count.
      if (bookRecipe) {
        const outputCount = (): number => bot.inventory.items().filter((entry) => entry.name === bookRecipe.outputItem).reduce((sum, entry) => sum + entry.count, 0)
        const before = outputCount()
        // Gorev 11: stale 2x2 grid / full inventory handling lives in craft-grid.ts. Old: MCAI_CRAFT_GRID_LEGACY=1.
        const fallback = craftGridLegacy()
          ? await body.craftWithRecipeBook(bot, bookRecipe, action.count, table)
          : await craftWithRecipeBookGrid(bot as any, bookRecipe, action.count, table)
        if (!fallback.ok) {
          // The in-window count can lag the server; after the window is
          // closed the player inventory is authoritative. Do not report
          // a failure (and invite a duplicate craft) when it did land.
          await bot.waitForTicks(4)
          const gained = outputCount() - before
          if (fallback.code !== 'RECIPE_BOOK_CRAFT_NOT_CONFIRMED' || gained < action.count) {
            // INVENTORY_FULL is not retryable as is: the same craft fails until a slot is freed.
            return body.fail(startedAt, fallback.code, fallback.message, fallback.code !== 'INVENTORY_FULL', {
              ...((fallback as any).evidence ?? {}),
              gained,
              inventoryFull: bot.inventory.emptySlotCount() === 0,
              ...(fallback.code === 'INVENTORY_FULL' ? { suggest: 'storage.discard_junk' } : {})
            })
          }
        }
        break
      }
      const recipes = bot.recipesFor(item.id, null, 1, table ?? null)
      const recipe = recipes[0]
      if (recipe) {
        const resultCount = Math.max(1, Number((recipe as any).result?.count ?? 1))
        const craftIterations = Math.max(1, Math.ceil(action.count / resultCount))
        const outputName = String(item.name)
        const countOutput = (): number => bot.inventory.items().filter((entry) => entry.name === outputName).reduce((sum, entry) => sum + entry.count, 0)
        const beforeOutput = countOutput()
        await bot.craft(recipe, craftIterations, table ?? undefined)
        // 26.3: bot.craft can resolve before the server's set_slot for the
        // result reaches the player inventory; wait (bounded) so callers
        // do not observe the pre-craft inventory and craft again.
        const settleDeadline = Date.now() + 2_000
        while (Date.now() < settleDeadline && countOutput() < beforeOutput + action.count) await bot.waitForTicks(1)
        break
      }

      // Modern vanilla recipes can use item tags (e.g. #minecraft:planks).
      // Mineflayer/prismarine-recipe currently expands many of these into
      // exact-material variants, so mixed valid ingredients can make
      // recipesFor() incorrectly return no recipe. Use the server's recipe
      // book placement packet as a fallback; the vanilla server performs
      // authoritative tag matching and fills the crafting grid.
      return body.fail(startedAt, 'NO_RECIPE', `No currently craftable or learned recipe-book entry for ${action.item}`, true)
    }
    case 'smelt': {
      // Players load a furnace and walk away. Blocking until every item
      // is cooked cannot fit the MCP deadline for more than ~1 item, so
      // wait a bounded time, then report what is still cooking.
      const registry = bot.registry as JavaRegistry
      const collectOnly = action.collectOnly === true
      const invCount = (name: string): number => bot.inventory.items().filter((x) => x.name === name).reduce((sum, x) => sum + x.count, 0)
      if (!collectOnly) {
        const have = invCount(action.item)
        if (have === 0) return body.fail(startedAt, 'MISSING_ITEM', `Missing smelting input: ${action.item}`, true)
        if (have < action.count) {
          return body.fail(startedAt, 'INSUFFICIENT_INPUT', `Need ${action.count} ${action.item} to smelt; only ${have} available`, true, {
            item: action.item, requestedCount: action.count, availableCount: have
          })
        }
        if (action.count > 64) return body.fail(startedAt, 'INVALID_COUNT', 'A furnace input slot holds at most 64 items', false)
      }
      const isFood = Boolean(registry.foodsByName?.[action.item])
      const compatible = (name: string): boolean => collectOnly || name === 'furnace' ||
        (name === 'smoker' && isFood) ||
        (name === 'blast_furnace' && !isFood && /^raw_|_ore$|ancient_debris|^(iron|golden|chainmail)_/.test(action.item))
      const furnaceNames = ['furnace', 'blast_furnace', 'smoker']
      let furnaceBlock: any
      if (action.furnace) {
        furnaceBlock = bot.blockAt(new McVec3(action.furnace.x, action.furnace.y, action.furnace.z))
        if (!furnaceBlock || !furnaceNames.includes(furnaceBlock.name)) return body.fail(startedAt, 'NO_FURNACE', `No furnace-like block at ${action.furnace.x},${action.furnace.y},${action.furnace.z}`, true)
        if (!compatible(furnaceBlock.name)) return body.fail(startedAt, 'FURNACE_INCOMPATIBLE', `${furnaceBlock.name} cannot smelt ${action.item}`, false)
      } else {
        const ids = furnaceNames.map((n) => registry.blocksByName?.[n]?.id).filter((x): x is number => typeof x === 'number')
        const eye = v(bot.entity.position)
        const found = bot.findBlocks({ matching: ids, maxDistance: 6, count: 8 })
          .map((p) => bot.blockAt(p))
          .filter((b): b is NonNullable<typeof b> => Boolean(b) && compatible(b!.name))
          .map((b) => ({ block: b, visible: body.blockVisible(bot, b, eye), fast: b.name !== 'furnace', distance: bot.entity.position.distanceTo(b.position) }))
          // Gorev 20 A27(3): no furnace found through a wall (seen now or before only). Old: MCAI_FAIRPLAY=0.
          .filter((entry) => body.perceptionMode !== 'human_equivalent' || !fairplayEnabled() || entry.visible || body.seenRecently(entry.block.position))
          .sort((a, b) => Number(b.visible) - Number(a.visible) || Number(b.fast) - Number(a.fast) || a.distance - b.distance)
        furnaceBlock = found[0]?.block
      }
      if (!furnaceBlock) return body.fail(startedAt, 'NO_FURNACE', 'No usable furnace-like block within 6 blocks', true)
      const usable = (): boolean => (body.perceptionMode !== 'human_equivalent' || body.blockVisible(bot, furnaceBlock, v(bot.entity.position))) &&
        bot.entity.position.offset(0, 1.62, 0).distanceTo(furnaceBlock.position.offset(0.5, 0.5, 0.5)) <= 4.5
      if (!usable()) {
        // Step to where the furnace face is in view and reach instead of
        // failing on a torch/table in the way (a frequent production miss).
        try {
          bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
          await body.pathfinderGoto(bot, new goals.GoalLookAtBlock(furnaceBlock.position, bot.world, { reach: 4 }), signal, 4_000, 'furnace_view')
        } catch (error) {
          if (signal.aborted || body.isAbortError(error)) throw error
        }
        if (!usable()) return body.fail(startedAt, 'TARGET_NOT_VISIBLE', 'Furnace is not visible/reachable and no viewpoint was found nearby', true, { furnace: v(furnaceBlock.position) })
      }
      const furnacePos = v(furnaceBlock.position)
      // mineflayer attaches its property listener only after the window
      // opens and misses the initial sync; record every packet ourselves
      // so an already-burning furnace reports its remaining fuel.
      const propertyPackets: Array<{ windowId: number; property: number; value: number }> = []
      const onProperty = (packet: any): void => { propertyPackets.push(packet) }
      const client = bot._client
      client.on('craft_progress_bar', onProperty)
      let furnace: any
      try {
        furnace = await bot.openFurnace(furnaceBlock)
      } catch (error) {
        client.removeListener('craft_progress_bar', onProperty)
        throw error
      }
      try {
        await bot.waitForTicks(2)
        const props = new Map<number, number>()
        for (const packet of propertyPackets) if (packet.windowId === furnace.id) props.set(packet.property, packet.value)
        const recipeTicks = (props.get(3) ?? 0) > 0 ? props.get(3)! : (furnaceBlock.name === 'furnace' ? 200 : 100)
        const litRemaining = Math.max(0, props.get(0) ?? 0)
        let collected = 0
        let collectedItem: string | undefined
        const output = furnace.outputItem()
        if (output) {
          collected = output.count
          collectedItem = output.name
          await furnace.takeOutput()
        }
        const queuedBefore = furnace.inputItem()
        const readyInSec = (queued: number): number => Math.ceil((queued * recipeTicks - (props.get(2) ?? 0)) / 20)
        if (collectOnly) {
          return {
            ok: true,
            code: collected > 0 ? 'OK' : 'NOTHING_READY',
            message: collected > 0
              ? `Collected ${collected} ${collectedItem}`
              : queuedBefore
                ? `Nothing ready yet: ${queuedBefore.count} ${queuedBefore.name} cooking, next in ~${readyInSec(1)}s, all in ~${readyInSec(queuedBefore.count)}s. Do other work meanwhile; do not poll`
                : 'Nothing ready and nothing cooking in the furnace',
            startedAt, endedAt: now(), retryable: false,
            evidence: { collected, collectedItem, furnace: furnacePos, stillCooking: queuedBefore?.count ?? 0, cookingItem: queuedBefore?.name, readyInSec: queuedBefore ? readyInSec(queuedBefore.count) : 0, nextReadyInSec: queuedBefore ? Math.max(0, readyInSec(1)) : 0, outputStuck: Boolean(furnace.outputItem()) }
          }
        }
        if (queuedBefore && queuedBefore.name !== action.item) {
          return body.fail(startedAt, 'FURNACE_INPUT_BUSY', `Furnace is already cooking ${queuedBefore.count} ${queuedBefore.name}; use another furnace or collect it first`, true, { furnace: furnacePos, cooking: queuedBefore.name, count: queuedBefore.count, collected, collectedItem })
        }
        if (furnace.outputItem()) return body.fail(startedAt, 'OUTPUT_BLOCKED', 'Could not empty the furnace output (inventory full?)', true, { furnace: furnacePos })
        if ((queuedBefore?.count ?? 0) + action.count > 64) return body.fail(startedAt, 'FURNACE_INPUT_FULL', 'Furnace input slot cannot take that many more items', true, { furnace: furnacePos, queued: queuedBefore?.count })

        // Fuel from the vanilla burn-time table, crediting whatever is
        // still burning or already waiting in the fuel slot.
        const queued = (queuedBefore?.count ?? 0) + action.count
        const workTicks = queued * recipeTicks - (props.get(2) ?? 0)
        const fuelSlot = furnace.fuelItem()
        const slotTicks = fuelSlot ? (furnaceBurnTicks(fuelSlot.name) ?? 0) * fuelSlot.count : 0
        const deficit = workTicks - litRemaining - slotTicks
        let fuelPlan: { name?: string; items: number; burn: number } = { items: 0, burn: 0 }
        if (deficit > 0) {
          const names = action.fuel ? [action.fuel] : [...new Set(bot.inventory.items().map((x) => x.name))].filter((n) => furnaceFuelRank(n) !== undefined)
          const options = names
            .filter((name) => (furnaceBurnTicks(name) ?? 0) > 0)
            .filter((name) => !fuelSlot || fuelSlot.name === name)
            .map((name) => {
              const burn = furnaceBurnTicks(name)!
              const need = Math.ceil(deficit / burn)
              return { name, burn, need, have: invCount(name), rank: (furnaceFuelRank(name) ?? 20) + (need > 8 ? 10 : 0) }
            })
            .sort((a, b) => a.rank - b.rank)
          const chosen = options.find((o) => o.have >= o.need)
          if (!chosen) {
            const best = options[0]
            return body.fail(startedAt, options.length ? 'INSUFFICIENT_FUEL' : 'MISSING_FUEL',
              best ? `Need ${best.need} ${best.name} to smelt ${action.count} ${action.item}; only ${best.have} available` : `No usable furnace fuel${fuelSlot ? ` matching the ${fuelSlot.name} already in the fuel slot` : ''} in inventory`,
              true, { requiredFuelItems: best?.need, availableFuelItems: best?.have, fuel: best?.name, fuelBurnTicks: best?.burn, recipeTicks, litRemaining, requestedCount: action.count, recoveredInput: 0, furnace: furnacePos })
          }
          fuelPlan = { name: chosen.name, items: chosen.need, burn: chosen.burn }
        }
        const inputType = registry.itemsByName?.[action.item]?.id
        await furnace.putInput(inputType, null, action.count)
        if (fuelPlan.name && fuelPlan.items > 0) await furnace.putFuel(registry.itemsByName?.[fuelPlan.name]?.id, null, fuelPlan.items)

        // Only wait when the whole job fits; otherwise return at once so
        // the caller can do other work while the furnace runs.
        const waitMs = Math.min(Math.max(action.waitMs ?? 13_000, 0), 60_000)
        const expectedMs = workTicks * 50 + 1_500
        const deadline = expectedMs <= waitMs ? Date.now() + waitMs : Date.now()
        let produced = 0
        let producedItem: string | undefined
        while (Date.now() < deadline && produced < queued) {
          body.throwIfAborted(signal)
          await bot.waitForTicks(4)
          const out = furnace.outputItem()
          if (out) {
            produced += out.count
            producedItem = out.name
            await furnace.takeOutput()
          }
        }
        const stillCooking = furnace.inputItem()?.count ?? 0
        const evidence = {
          produced, producedItem, requestedCount: action.count, collectedBefore: collected, collectedItem,
          stillCooking, readyInSec: Math.ceil((stillCooking * recipeTicks) / 20), furnace: furnacePos, furnaceType: furnaceBlock.name,
          fuel: fuelPlan.name ?? fuelSlot?.name ?? (litRemaining > 0 ? 'already_burning' : undefined),
          requiredFuelItems: fuelPlan.items, fuelBurnTicks: fuelPlan.burn || undefined, recipeTicks, litRemaining
        }
        if (produced >= action.count && stillCooking === 0) {
          return { ok: true, code: 'OK', message: `Smelted ${produced} ${producedItem}`, startedAt, endedAt: now(), evidence, retryable: false }
        }
        return {
          ok: true,
          code: 'SMELT_IN_PROGRESS',
          message: `${produced} done, ${stillCooking} ${action.item} still cooking at ${furnacePos.x},${furnacePos.y},${furnacePos.z} (~${evidence.readyInSec}s). Do other nearby work, then processing.collect_smelted.`,
          startedAt, endedAt: now(), evidence, retryable: false
        }
      } finally {
        client.removeListener('craft_progress_bar', onProperty)
        furnace.close()
      }
    }
    case 'brew_step': {
      const block = bot.blockAt(new McVec3(action.stand.x, action.stand.y, action.stand.z))
      if (!block || block.name !== 'brewing_stand') return body.fail(startedAt, 'NO_BREWING_STAND', 'Brewing stand not found at target', true)
      if (body.perceptionMode === 'human_equivalent') {
        if (!body.blockVisible(bot, block, v(bot.entity.position))) return body.fail(startedAt, 'TARGET_NOT_VISIBLE', 'Brewing stand is not visible', true)
        if (bot.entity.position.distanceTo(block.position) > 6) return body.fail(startedAt, 'OUT_OF_RANGE', 'Brewing stand is out of interaction range', true)
      }
      const ingredient = bot.inventory.items().find((x) => x.name === action.ingredient)
      if (!ingredient && !action.collectOnly) return body.fail(startedAt, 'MISSING_INGREDIENT', `Missing brewing ingredient: ${action.ingredient}`, true)
      const window = await bot.openBlock(block)
      try {
        if (!String(window.type).includes('brewing_stand')) return body.fail(startedAt, 'WRONG_WINDOW', `Expected brewing_stand window, got ${window.type}`, false)
        const client = bot._client
        const standPos = { x: action.stand.x, y: action.stand.y, z: action.stand.z }
        // A brew takes 400 ticks (20s), longer than one MCP call: like the
        // furnace, a started brew is reported as BREW_IN_PROGRESS and the
        // bottles are picked up later with collectOnly.
        let sawProgress = false
        let finishedByPacket = false
        let brewTicksLeft = 0
        const onProgress = (packet: any): void => {
          if (packet.windowId !== window.id || packet.property !== 0) return
          if (packet.value > 0) { sawProgress = true; brewTicksLeft = packet.value }
          if (sawProgress && packet.value === 0) finishedByPacket = true
        }
        client.on('craft_progress_bar', onProgress)
        const collectBottles = async (): Promise<string[]> => {
          const taken: string[] = []
          for (const slot of [0, 1, 2]) {
            const item: any = window.slots[slot]
            if (!item) continue
            await bot.putAway(slot)
            taken.push(item.name)
          }
          return taken
        }
        try {
          if (action.collectOnly || window.slots[3]) {
            if (window.slots[3]) {
              const waitUntil = Date.now() + Math.max(0, action.timeoutMs ?? 0)
              await bot.waitForTicks(4)
              while (window.slots[3] && !finishedByPacket && Date.now() < waitUntil) {
                body.throwIfAborted(signal)
                await bot.waitForTicks(5)
              }
              if (window.slots[3] && !finishedByPacket) {
                if (!sawProgress) {
                  return body.fail(startedAt, 'BREW_STALLED', `The stand holds ${(window.slots[3] as any).name} but is not brewing (no blaze_powder fuel, or the ingredient does not apply to these bottles)`, true, { stand: standPos, ingredient: (window.slots[3] as any).name })
                }
                return { ok: true, code: 'BREW_IN_PROGRESS', message: `Still brewing at ${standPos.x},${standPos.y},${standPos.z} (~${Math.ceil(brewTicksLeft / 20)}s); do other nearby work, then processing.collect_brewed.`, startedAt, endedAt: now(), evidence: { stand: standPos, readyInSec: Math.ceil(brewTicksLeft / 20) }, retryable: false }
              }
              await bot.waitForTicks(2)
            }
            if (!action.collectOnly) {
              return body.fail(startedAt, 'STAND_BUSY', 'The brewing stand had an unfinished brew; its bottles were not collected. Run processing.collect_brewed, then brew again.', true, { stand: standPos })
            }
            const collected = await collectBottles()
            return { ok: true, code: collected.length ? 'OK' : 'NOTHING_TO_COLLECT', message: collected.length ? `Collected ${collected.length} bottle(s) from the brewing stand` : 'The brewing stand holds no bottles', startedAt, endedAt: now(), evidence: { stand: standPos, collected }, retryable: false }
          }

        const transferTo = async (destSlot: number, item: any, count: number): Promise<void> => {
          await bot.transfer({
            window,
            itemType: item.type,
            metadata: item.metadata,
            count,
            sourceStart: window.inventoryStart,
            sourceEnd: window.inventoryEnd,
            destStart: destSlot,
            destEnd: destSlot + 1
          })
        }

        const requestedBottles = Math.min(3, Math.max(1, action.bottles ?? 3))
        let bottleSlotsReady = [0, 1, 2].filter((slot) => Boolean(window.slots[slot])).length
        while (bottleSlotsReady < requestedBottles) {
          const potion = bot.inventory.items().find((x) => ['potion', 'splash_potion', 'lingering_potion'].includes(x.name))
          if (!potion) return body.fail(startedAt, 'MISSING_POTION_BOTTLE', `Need ${requestedBottles} potion/water bottles; only ${bottleSlotsReady} are loaded`, true)
          const emptySlot = [0, 1, 2].find((slot) => !window.slots[slot])
          if (emptySlot == null) break
          await transferTo(emptySlot, potion, 1)
          bottleSlotsReady++
        }

        if (!window.slots[4]) {
          const fuel = bot.inventory.items().find((x) => x.name === 'blaze_powder')
          if (!fuel) return body.fail(startedAt, 'MISSING_BREW_FUEL', 'Brewing stand is unfuelled and inventory has no blaze_powder', true)
          await transferTo(4, fuel, 1)
        }

        const beforePotionState = [0, 1, 2].map((slot) => {
          const item: any = window.slots[slot]
          return body.itemStateSignature(bot, item)
        })
        await transferTo(3, ingredient, 1)

        const timeoutMs = action.timeoutMs ?? 30_000
        {
          const deadline = Date.now() + timeoutMs
          while (Date.now() < deadline) {
            body.throwIfAborted(signal)
            await bot.waitForTicks(5)
            body.throwIfAborted(signal)
            const changed = [0, 1, 2].some((slot, i) => {
              const item: any = window.slots[slot]
              const state = body.itemStateSignature(bot, item)
              return state !== beforePotionState[i]
            })
            if (finishedByPacket || changed) break
          }
        }

        const changed = [0, 1, 2].some((slot, i) => {
          const item: any = window.slots[slot]
          const state = body.itemStateSignature(bot, item)
          return state !== beforePotionState[i]
        })
        if (!changed && !finishedByPacket) {
          if (sawProgress && window.slots[3]) {
            return { ok: true, code: 'BREW_IN_PROGRESS', message: `Brew started at ${standPos.x},${standPos.y},${standPos.z} (~${Math.ceil(brewTicksLeft / 20)}s left); do other nearby work, then processing.collect_brewed.`, startedAt, endedAt: now(), evidence: { stand: standPos, ingredient: action.ingredient, readyInSec: Math.ceil(brewTicksLeft / 20) }, retryable: false }
          }
          return body.fail(startedAt, 'BREW_TIMEOUT', `Brewing did not start or complete within ${timeoutMs}ms`, true, { stand: standPos, sawProgress })
        }
        await collectBottles()
        } finally {
          client.removeListener('craft_progress_bar', onProgress)
        }
      } finally {
        try { await bot.closeWindow(window) } catch { /* already closed */ }
      }
      break
    }
  }
  return undefined
}

export async function craftWithRecipeBook(
  body: MineflayerBody,
  bot: Bot,
  recipe: RecipeBookEntry,
  requestedOutput: number,
  craftingTable: ReturnType<Bot['blockAt']>
): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
  const requiresTable = (recipe.width ?? 0) > 2 || (recipe.height ?? 0) > 2
  if (requiresTable && !craftingTable) return { ok: false, code: 'NO_CRAFTING_TABLE', message: `Recipe ${recipe.displayId} requires a crafting table within 6 blocks` }
  const iterations = Math.max(1, Math.ceil(requestedOutput / Math.max(1, recipe.outputCount)))
  let window: any = bot.inventory
  let opened = false
  try {
    if (requiresTable) {
      window = await bot.openBlock(craftingTable!)
      opened = true
      if (!String(window.type).includes('crafting')) return { ok: false, code: 'WRONG_WINDOW', message: `Recipe-book fallback opened ${window.type}, expected crafting window` }
    }
    for (let i = 0; i < iterations; i++) {
      const inventoryCount = (): number => {
        if (!opened) return bot.inventory.items().filter((entry) => entry.name === recipe.outputItem).reduce((sum, entry) => sum + entry.count, 0)
        return (window.slots ?? [])
          .slice(window.inventoryStart, window.inventoryEnd)
          .filter((entry: { name?: string; count?: number }) => entry?.name === recipe.outputItem)
          .reduce((sum: number, entry: { name?: string; count?: number }) => sum + Number(entry.count ?? 0), 0)
      }
      const beforeCount = inventoryCount()
      for (let placementAttempt = 0; placementAttempt < 2 && !window.slots?.[0]; placementAttempt++) {
        ;bot._client.write('craft_recipe_request', {
          windowId: Number(window.id ?? 0),
          recipeId: recipe.displayId,
          makeAll: false
        })
        const deadline = Date.now() + (placementAttempt === 0 ? 1_500 : 2_000)
        while (Date.now() < deadline && !window.slots?.[0]) await bot.waitForTicks(1)
      }
      if (!window.slots?.[0]) return { ok: false, code: 'RECIPE_BOOK_FILL_FAILED', message: `Server did not fill recipe ${recipe.displayId} (${recipe.outputItem}): almost always a missing ingredient; check the full recipe with knowledge_obtain and craft the parts first (e.g. sticks from planks)` }
      // Shift-click the authoritative server result. Mineflayer's putAway(0)
      // invokes local recipe bookkeeping, which does not understand mixed
      // tag ingredients and can undo the server-populated recipe state.
      await bot.clickWindow(0, 0, 1)
      const verifyDeadline = Date.now() + 3_000
      let afterCount = beforeCount
      while (Date.now() < verifyDeadline) {
        afterCount = inventoryCount()
        if (afterCount >= beforeCount + recipe.outputCount) break
        await bot.waitForTicks(1)
      }
      if (afterCount < beforeCount + recipe.outputCount) {
        return { ok: false, code: 'RECIPE_BOOK_CRAFT_NOT_CONFIRMED', message: `Recipe ${recipe.displayId} did not add expected ${recipe.outputItem}` }
      }
    }
    return { ok: true }
  } finally {
    if (opened) {
      try { await bot.closeWindow(window) } catch { /* already closed */ }
    }
  }
}

export function recipeDisplayOutput(body: MineflayerBody, bot: Bot, display: any): { item: string; count: number } | undefined {
  const slotDisplay = display?.data?.result
  if (!slotDisplay) return undefined
  const registry = bot.registry as JavaRegistry
  if (slotDisplay.type === 'item' && typeof slotDisplay.data === 'number') {
    const item = registry.items?.[slotDisplay.data]
    return item ? { item: String(item.name), count: 1 } : undefined
  }
  if (slotDisplay.type === 'item_stack' && slotDisplay.data) {
    // minecraft-data 26.1 currently names the first Slot field itemCount,
    // though it carries the registry item id; the second field carries count.
    // minecraft-data 26.3 (vendored port) names the fields correctly
    // (itemId = registry id, itemCount = count); only 26.1 is swapped.
    const swapped = /^26\.1(?:\.|$)/.test(String(bot.version))
    const first = Number(swapped ? slotDisplay.data.itemCount : slotDisplay.data.itemId)
    const second = Number(swapped ? slotDisplay.data.itemId : slotDisplay.data.itemCount)
    const firstItem = Number.isInteger(first) ? registry.items?.[first] : undefined
    const secondItem = Number.isInteger(second) ? registry.items?.[second] : undefined
    if (firstItem) return { item: String(firstItem.name), count: Number.isFinite(second) && second > 0 ? second : 1 }
    if (secondItem) return { item: String(secondItem.name), count: Number.isFinite(first) && first > 0 ? first : 1 }
  }
  return undefined
}

export function containerTitleText(body: MineflayerBody, bot: Bot, rawTitle: unknown): string {
  const language = (() => {
    try { return (minecraftData(String(bot.version)) as any)?.language as Record<string, string> | undefined } catch { return undefined }
  })()
  const unwrap = (value: unknown, depth = 0): unknown => {
    if (depth > 8 || value == null || typeof value !== 'object') return value
    if (Array.isArray(value)) return value.slice(0, 32).map((entry) => unwrap(entry, depth + 1))
    const record = value as Record<string, unknown>
    if (typeof record.type === 'string' && 'value' in record) {
      const inner = record.value
      if (record.type === 'compound' && inner && typeof inner === 'object' && !Array.isArray(inner)) {
        return Object.fromEntries(Object.entries(inner as Record<string, unknown>).slice(0, 32).map(([key, entry]) => [key, unwrap(entry, depth + 1)]))
      }
      if (record.type === 'list' && inner && typeof inner === 'object' && !Array.isArray(inner) && 'value' in (inner as Record<string, unknown>)) {
        return unwrap((inner as Record<string, unknown>).value, depth + 1)
      }
      return unwrap(inner, depth + 1)
    }
    return Object.fromEntries(Object.entries(record).slice(0, 32).map(([key, entry]) => [key, unwrap(entry, depth + 1)]))
  }
  const render = (value: unknown, depth = 0): string => {
    if (depth > 8 || value == null) return ''
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
    if (Array.isArray(value)) return value.slice(0, 32).map((entry) => render(entry, depth + 1)).join('')
    if (typeof value !== 'object') return ''
    const component = value as Record<string, unknown>
    let base = ''
    if (component.text != null) base = render(component.text, depth + 1)
    else if (typeof component.translate === 'string') {
      const template = language?.[component.translate] ?? component.translate
      const replacements = Array.isArray(component.with) ? component.with.map((entry) => render(entry, depth + 1)) : []
      let sequential = 0
      base = template.replace(/%(?:(\d+)\$)?s/g, (_match, index: string | undefined) => {
        const replacementIndex = index ? Math.max(0, Number(index) - 1) : sequential++
        return replacements[replacementIndex] ?? ''
      })
    } else if (component.keybind != null) base = render(component.keybind, depth + 1)
    else if (component.selector != null) base = render(component.selector, depth + 1)
    else if (component.name != null) base = render(component.name, depth + 1)
    const extra = Array.isArray(component.extra) ? component.extra.map((entry) => render(entry, depth + 1)).join('') : ''
    return `${base}${extra}`
  }
  const text = render(unwrap(rawTitle)).trim()
  return text.length > 0 ? text.slice(0, 512) : ''
}

export function trackRecipeBookAdd(body: MineflayerBody, bot: Bot, packet: any): void {
  if (packet?.replace) body.recipeBook.clear()
  for (const raw of packet?.entries ?? []) {
    const recipe = raw?.recipe
    const display = recipe?.display
    const output = body.recipeDisplayOutput(bot, display)
    if (!output || !Number.isInteger(recipe?.displayId)) continue
    body.recipeBook.set(Number(recipe.displayId), {
      displayId: Number(recipe.displayId),
      outputItem: output.item,
      outputCount: output.count,
      width: typeof display?.data?.width === 'number' ? display.data.width : undefined,
      height: typeof display?.data?.height === 'number' ? display.data.height : undefined,
      type: String(display?.type ?? '')
    })
  }
}
