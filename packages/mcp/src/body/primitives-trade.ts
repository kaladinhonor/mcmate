// Villager trade, enchant and anvil primitives.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import type { MfBot } from './mf-types.js'
import { Vec3 as McVec3 } from 'vec3'
import type { PrimitiveAction, SkillResult, VillagerObservation } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { now, goals, v } from './shared.js'

export async function runTradePrimitive(body: MineflayerBody, bot: Bot, action: PrimitiveAction, startedAt: number, signal: AbortSignal): Promise<SkillResult | undefined> {
  switch (action.type) {
    case 'trade': {
      const entity = bot.entities[action.entityId]
      if (!entity) return body.fail(startedAt, 'MISSING_ENTITY', `Villager ${action.entityId} is not tracked`, true)
      if (body.perceptionMode === 'human_equivalent') {
        const canSeeEntity = (bot as MfBot).canSeeEntity
        if (typeof canSeeEntity === 'function' && !canSeeEntity.call(bot, entity)) return body.fail(startedAt, 'TARGET_NOT_VISIBLE', `Villager ${action.entityId} is not visible`, true)
        if (bot.entity.position.distanceTo(entity.position) > 6) return body.fail(startedAt, 'OUT_OF_RANGE', `Villager ${action.entityId} is out of interaction range`, true)
      }
      const villager = await body.openVillagerSafe(bot, entity)
      try {
        const trade = villager.trades[action.tradeIndex]
        if (!trade) return body.fail(startedAt, 'NO_TRADE', `Trade index ${action.tradeIndex} unavailable`, true)
        if ((trade as any).tradeDisabled ?? (trade as any).disabled) return body.fail(startedAt, 'TRADE_DISABLED', `Trade ${action.tradeIndex} is disabled`, true)
        await bot.trade(villager, action.tradeIndex, action.times)
      } finally {
        villager.close()
      }
      break
    }
    case 'enchant': {
      const tableBlock = bot.blockAt(new McVec3(action.table.x, action.table.y, action.table.z))
      if (!tableBlock || tableBlock.name !== 'enchanting_table') return body.fail(startedAt, 'NO_ENCHANTING_TABLE', 'Enchanting table not found', true)
      if (body.perceptionMode === 'human_equivalent') {
        if (!body.blockVisible(bot, tableBlock, v(bot.entity.position))) return body.fail(startedAt, 'TARGET_NOT_VISIBLE', 'Enchanting table is not visible', true)
        if (bot.entity.position.distanceTo(tableBlock.position.offset(0.5, 0.5, 0.5)) > 6) return body.fail(startedAt, 'OUT_OF_RANGE', 'Enchanting table is out of interaction range', true)
      }
      const targetItem = bot.inventory.items().find((x) => x.name === action.item)
      const lapis = bot.inventory.items().find((x) => x.name === 'lapis_lazuli')
      if (!targetItem) return body.fail(startedAt, 'MISSING_ITEM', `Missing enchant target: ${action.item}`, true)
      if (!lapis) return body.fail(startedAt, 'MISSING_LAPIS', 'Missing lapis_lazuli', true)
      const beforeTargetState = body.itemStateSignature(bot, targetItem)
      const beforeLapisCount = bot.inventory.items().filter((x) => x.name === 'lapis_lazuli').reduce((sum, x) => sum + x.count, 0)
      const beforeXpLevel = Number(bot.experience?.level ?? 0)
      const requiredLapis = action.choice + 1
      if (beforeLapisCount < requiredLapis) return body.fail(startedAt, 'INSUFFICIENT_LAPIS', `Enchant option ${action.choice} needs ${requiredLapis} lapis; only ${beforeLapisCount} available`, true)
      const table = await bot.openEnchantmentTable(tableBlock)
      try {
        // Once a workstation window opens, canonical bot.inventory slot
        // numbers no longer match the mirrored player-inventory slots in
        // that window. Reacquire inputs from the authoritative window range
        // before calling Mineflayer's slot-based enchanting helpers.
        let windowTarget = table.itemsRange(table.inventoryStart, table.inventoryEnd).find((x) => x.name === action.item)
        if (!windowTarget) {
          await bot.waitForTicks(1)
          windowTarget = table.itemsRange(table.inventoryStart, table.inventoryEnd).find((x) => x.name === action.item)
        }
        if (!windowTarget) return body.fail(startedAt, 'MISSING_ITEM', `Enchant target ${action.item} was not present in the open table inventory`, true)
        await table.putTargetItem(windowTarget)
        let windowLapis = table.itemsRange(table.inventoryStart, table.inventoryEnd).find((x) => x.name === 'lapis_lazuli')
        if (!windowLapis) {
          await bot.waitForTicks(1)
          windowLapis = table.itemsRange(table.inventoryStart, table.inventoryEnd).find((x) => x.name === 'lapis_lazuli')
        }
        if (!windowLapis) return body.fail(startedAt, 'MISSING_LAPIS', 'lapis_lazuli was not present in the open table inventory', true)
        await table.putLapis(windowLapis)
        await bot.waitForTicks(1)
        if (table.slots?.[0]?.name !== action.item || table.slots?.[1]?.name !== 'lapis_lazuli') {
          return body.fail(startedAt, 'ENCHANT_INPUT_NOT_CONFIRMED', 'Enchanting table did not retain the requested target/lapis inputs', true, {
            targetSlot: table.slots?.[0]?.name ?? null,
            lapisSlot: table.slots?.[1]?.name ?? null
          })
        }
        await new Promise<void>((resolve, reject) => {
          const ready = (table.enchantments ?? []).every((e) => typeof e?.level === 'number' && e.level >= 0)
          if (ready) return resolve()
          let settled = false
          let timer: ReturnType<typeof setTimeout> | undefined
          const cleanup = (): void => {
            if (timer) clearTimeout(timer)
            signal.removeEventListener('abort', onAbort)
          }
          const finish = (error?: Error): void => {
            if (settled) return
            settled = true
            cleanup()
            error ? reject(error) : resolve()
          }
          const onAbort = (): void => finish(body.abortError(signal))
          // `ready` may have fired before this listener existed; the
          // option poll below is the real check, so a quiet table is fine.
          timer = setTimeout(() => finish(), 2_500)
          table.once('ready', () => finish())
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        })
        // Mineflayer's `ready` event can fire on an intermediate all-zero
        // property snapshot before the server publishes recalculated
        // enchant levels for the newly inserted item. Wait specifically
        // for the requested option to become positive instead of treating
        // that transient zero as a permanent unavailable option.
        const optionDeadline = Date.now() + 5_000
        let requiredLevel = Number(table.enchantments?.[action.choice]?.level ?? -1)
        while (requiredLevel <= 0 && Date.now() < optionDeadline) {
          body.throwIfAborted(signal)
          await bot.waitForTicks(1)
          requiredLevel = Number(table.enchantments?.[action.choice]?.level ?? -1)
        }
        if (!Number.isFinite(requiredLevel) || requiredLevel <= 0) {
          return body.fail(startedAt, 'ENCHANT_OPTION_UNAVAILABLE', `Enchant option ${action.choice} is unavailable for ${action.item}`, true, { requiredLevel })
        }
        if (bot.game.gameMode !== 'creative' && beforeXpLevel < requiredLevel) {
          return body.fail(startedAt, 'INSUFFICIENT_XP', `Enchant option ${action.choice} requires level ${requiredLevel}; player level is ${beforeXpLevel}`, true, { requiredLevel, beforeXpLevel })
        }
        // Mineflayer's internal `ready` flag can be left false by a late
        // all-slots property refresh even though the requested option is
        // verified above; release its wait explicitly (the listener is
        // registered synchronously inside enchant()).
        const enchanting = table.enchant(action.choice)
        table.emit('ready')
        const enchantedItem = await enchanting
        const afterTargetState = body.itemStateSignature(bot, enchantedItem)
        const stateChanged = Boolean(enchantedItem) && afterTargetState !== beforeTargetState
        if (!stateChanged) {
          return body.fail(startedAt, 'ENCHANT_NOT_CONFIRMED', `Enchanting ${action.item} returned without a changed server item state`, true, {
            choice: action.choice,
            requiredLevel,
            beforeTargetState,
            afterTargetState
          })
        }
        await table.takeTargetItem().catch(() => undefined)
        await bot.waitForTicks(1)
        const playerLapis = table.itemsRange(table.inventoryStart, table.inventoryEnd)
          .filter((x) => x.name === 'lapis_lazuli')
          .reduce((sum: number, x) => sum + Number(x.count ?? 0), 0)
        const tableLapis = table.slots?.[1]?.name === 'lapis_lazuli' ? Number(table.slots[1].count ?? 0) : 0
        const afterLapisCount = playerLapis + tableLapis
        const afterXpLevel = Number(bot.experience?.level ?? beforeXpLevel)
        return {
          ok: true,
          code: 'OK',
          message: 'enchant executed and item-state change confirmed',
          startedAt,
          endedAt: now(),
          evidence: {
            item: action.item,
            choice: action.choice,
            requiredLevel,
            stateChanged,
            lapisConsumed: Math.max(0, beforeLapisCount - afterLapisCount),
            xpLevelDelta: Math.max(0, beforeXpLevel - afterXpLevel)
          },
          retryable: false
        }
      } finally {
        table.close()
      }
    }
    case 'anvil_combine': {
      const anvilBlock = bot.blockAt(new McVec3(action.anvil.x, action.anvil.y, action.anvil.z))
      if (!anvilBlock || !anvilBlock.name.includes('anvil')) return body.fail(startedAt, 'NO_ANVIL', 'Anvil not found', true)
      if (body.perceptionMode === 'human_equivalent') {
        if (!body.blockVisible(bot, anvilBlock, v(bot.entity.position))) return body.fail(startedAt, 'TARGET_NOT_VISIBLE', 'Anvil is not visible', true)
        if (bot.entity.position.distanceTo(anvilBlock.position.offset(0.5, 0.5, 0.5)) > 6) return body.fail(startedAt, 'OUT_OF_RANGE', 'Anvil is out of interaction range', true)
      }
      const first = bot.inventory.items().find((x) => x.name === action.firstItem)
      const second = bot.inventory.items().find((x) => x.name === action.secondItem)
      if (!first) return body.fail(startedAt, 'MISSING_ITEM', `Missing anvil item: ${action.firstItem}`, true)
      if (!second) return body.fail(startedAt, 'MISSING_ITEM', `Missing second anvil item: ${action.secondItem}`, true)
      const beforeFirstCount = bot.inventory.items().filter((x) => x.name === action.firstItem).reduce((sum, x) => sum + x.count, 0)
      const beforeSecondCount = bot.inventory.items().filter((x) => x.name === action.secondItem).reduce((sum, x) => sum + x.count, 0)
      if (action.firstItem === action.secondItem && beforeFirstCount < 2) {
        return body.fail(startedAt, 'INSUFFICIENT_ITEM', `Need two ${action.firstItem} items for anvil combine; only ${beforeFirstCount} available`, true, {
          item: action.firstItem,
          availableCount: beforeFirstCount
        })
      }
      const beforeXpLevel = Number(bot.experience?.level ?? 0)
      let anvil = await bot.openAnvil(anvilBlock)
      try {
        try {
          await anvil.combine(first, second, action.rename)
        } catch (error) {
          // prismarine-item's cost model has no data for component-based
          // (1.20.5+) items and calls every repair "not anvil-able". Do what
          // a player does instead: fill both slots and take the result the
          // server shows (none means not combinable or too expensive).
          if (!(error instanceof Error && /anvil-able/i.test(error.message))) throw error
          // Mineflayer closed the window when it gave up; open it again.
          await bot.waitForTicks(2)
          anvil = await bot.openAnvil(anvilBlock)
          const manual = await body.manualAnvilCombine(bot, anvil as any, first, action.secondItem, action.rename)
          if (!manual.ok) return body.fail(startedAt, manual.code, manual.message, true, manual.evidence)
        }
        await bot.waitForTicks(1)
        const anvilWindow = anvil as any
        const mirroredInventory = anvilWindow.itemsRange(anvilWindow.inventoryStart, anvilWindow.inventoryEnd)
        const afterFirstCount = mirroredInventory.filter((x: { name?: string }) => x.name === action.firstItem).reduce((sum: number, x: { count?: number }) => sum + Number(x.count ?? 0), 0)
        const afterSecondCount = mirroredInventory.filter((x: { name?: string }) => x.name === action.secondItem).reduce((sum: number, x: { count?: number }) => sum + Number(x.count ?? 0), 0)
        const sameItem = action.firstItem === action.secondItem
        const consumedInput = sameItem
          ? beforeFirstCount - afterFirstCount
          : beforeSecondCount - afterSecondCount
        const afterXpLevel = Number(bot.experience?.level ?? beforeXpLevel)
        const xpLevelDelta = Math.max(0, beforeXpLevel - afterXpLevel)
        if (consumedInput <= 0 || afterFirstCount <= 0) {
          return body.fail(startedAt, 'ANVIL_NOT_CONFIRMED', `Anvil combine returned without the expected input consumption/output`, true, {
            firstItem: action.firstItem,
            secondItem: action.secondItem,
            beforeFirstCount,
            afterFirstCount,
            beforeSecondCount,
            afterSecondCount,
            consumedInput,
            xpLevelDelta
          })
        }
        return {
          ok: true,
          code: 'OK',
          message: 'anvil_combine executed and inventory mutation confirmed',
          startedAt,
          endedAt: now(),
          evidence: {
            firstItem: action.firstItem,
            secondItem: action.secondItem,
            consumedInput,
            beforeFirstCount,
            afterFirstCount,
            beforeSecondCount,
            afterSecondCount,
            xpLevelDelta
          },
          retryable: false
        }
      } finally {
        ;(anvil as { close?: () => void }).close?.()
      }
    }
  }
  return undefined
}

export async function approachEntityForUse(body: MineflayerBody, bot: Bot, entity: any, signal?: AbortSignal): Promise<void> {
  if (bot.entity.position.distanceTo(entity.position) <= 3) return
  try {
    bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
    await body.pathfinderGoto(bot, new goals.GoalNear(entity.position.x, entity.position.y, entity.position.z, 2), signal ?? new AbortController().signal, 5_000, 'entity_use_approach')
  } catch (error) {
    if (signal?.aborted || body.isAbortError(error)) throw error
  }
}

export async function openVillagerSafe(body: MineflayerBody, bot: Bot, entity: any, timeoutMs = 6_000): Promise<any> {
  await body.approachEntityForUse(bot, entity)
  const client = bot._client
  const names = ['trade_list', 'minecraft:trader_list', 'MC|TrList']
  const before = new Map(names.map((name) => [name, new Set(client.listeners(name))]))
  const cleanup = (): void => {
    for (const name of names) {
      for (const listener of client.listeners(name)) if (!before.get(name)!.has(listener)) client.removeListener(name, listener as (...args: unknown[]) => void)
    }
  }
  let timedOut = false
  const opening: Promise<any> = bot.openVillager(entity)
  opening.then((window) => { if (timedOut) window?.close?.() }, () => cleanup())
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      opening,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true
          reject(new Error('Villager trade window did not open: unemployed, nitwit or baby villagers have no trades (give it a job-site block first)'))
        }, timeoutMs)
      })
    ])
  } catch (error) {
    cleanup()
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

export async function manualAnvilCombine(body: MineflayerBody, bot: Bot, window: any, first: any, secondName: string, rename?: string): Promise<{ ok: boolean; code: string; message: string; evidence: Record<string, unknown> }> {
  // Plain cursor clicks in the open anvil window (window slot numbers):
  // pick up a stack, drop it into slot 0 / 1, take the result from slot 2.
  const inInventory = (name: string, except = -1) => window.slots.find((item: any, slot: number) => item && slot >= window.inventoryStart && slot !== except && item.name === name)
  const firstStack = inInventory(first.name)
  const secondStack = firstStack ? inInventory(secondName, firstStack.slot) : undefined
  if (!firstStack || !secondStack) return { ok: false, code: 'INSUFFICIENT_ITEM', message: `Need ${first.name} and a separate ${secondName} stack in the anvil view`, evidence: {} }
  const moveTo = async (from: number, to: number): Promise<void> => {
    await bot.clickWindow(from, 0, 0)
    await bot.waitForTicks(1)
    await bot.clickWindow(to, 0, 0)
    await bot.waitForTicks(1)
  }
  await moveTo(firstStack.slot, 0)
  await moveTo(secondStack.slot, 1)
  if (rename) bot._client.write('name_item', { name: rename })
  let output: any
  for (let tick = 0; tick < 20 && !output; tick++) {
    await bot.waitForTicks(1)
    output = window.slots[2]
  }
  const freeSlot = (): number | undefined => {
    for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) if (!window.slots[slot]) return slot
    return undefined
  }
  const returnInputs = async (): Promise<void> => {
    for (const slot of [0, 1]) {
      const free = freeSlot()
      if (window.slots[slot] && free !== undefined) await moveTo(slot, free)
    }
  }
  if (!output) {
    await returnInputs()
    return { ok: false, code: 'ANVIL_NOT_APPLICABLE', message: `The anvil shows no result for ${first.name} + ${secondName} (not combinable, or too expensive for your XP levels: ${bot.experience?.level ?? 0})`, evidence: { xpLevel: bot.experience?.level } }
  }
  const free = freeSlot()
  if (free === undefined) {
    await returnInputs()
    return { ok: false, code: 'INVENTORY_FULL', message: 'No free inventory slot for the anvil result', evidence: {} }
  }
  await moveTo(2, free)
  await bot.waitForTicks(2)
  return { ok: true, code: 'OK', message: 'Anvil result taken', evidence: { output: output.name } }
}

export async function inspectVillager(body: MineflayerBody, entityId: number): Promise<VillagerObservation> {
  const bot = body.requireBot()
  const entity = bot.entities[entityId]
  if (!entity) throw new Error(`Villager entity ${entityId} is not tracked`)
  if (body.perceptionMode === 'human_equivalent') {
    const canSeeEntity = (bot as MfBot).canSeeEntity
    if (typeof canSeeEntity === 'function' && !canSeeEntity.call(bot, entity)) throw new Error('Villager is not visible in human-equivalent mode')
    if (bot.entity.position.distanceTo(entity.position) > 6) throw new Error('Villager is out of interaction range')
  }
  const villager = await body.openVillagerSafe(bot, entity)
  try {
    // Mineflayer 4.x names: inputItem1/inputItem2/outputItem, nbTradeUses,
    // maximumNbTradeUses, tradeDisabled (older builds used other names).
    const stack = (item: any) => item && item.name && item.count ? { name: item.name, count: item.count } : undefined
    const trades = (villager.trades ?? []).map((trade: any, index: number) => {
      const uses = trade.nbTradeUses ?? trade.tooluses
      const maxUses = trade.maximumNbTradeUses ?? trade.maxTradeuses
      return {
        index,
        firstInput: stack(trade.inputItem1 ?? trade.firstInput),
        secondInput: trade.hasItem2 === false ? undefined : stack(trade.inputItem2 ?? trade.secondaryInput),
        output: stack(trade.outputItem ?? trade.output),
        price: typeof trade.realPrice === 'number' ? trade.realPrice : undefined,
        disabled: Boolean(trade.tradeDisabled ?? trade.disabled),
        uses: typeof uses === 'number' ? uses : undefined,
        maxUses: typeof maxUses === 'number' ? maxUses : undefined
      }
    })
    return { entityId, trades, observedAt: now() }
  } finally {
    villager.close()
  }
}
