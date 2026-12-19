// Core skill set (movement, mining, crafting, storage, survival basics). Moved from skills.ts (Gorev 16); skills.ts re-exports createCoreSkills.
import { z } from 'zod'
import type { Vec3, Observation, SkillResult } from '../contracts.js'
import { foodLegacy } from '../food-policy.js'
import { cookThenEat, nearestOwnedBlock, reclaimFinishedFurnace, reclaimPlacedBlock } from './core-helpers.js'
import { containerTransferWithPersistence } from './container-transfer.js'
import type { SkillDefinition } from '../skills.js'

export const createCoreSkills = (): SkillDefinition[] => [
  {
    id: 'movement.goto',
    version: 3,
    category: 'movement',
    description: 'Navigate to an exact world position within a tolerance using bounded non-destructive short-route recovery. Success requires the final physical distance to satisfy the same tolerance + 0.5 block margin used by the primitive and verifier; genuinely unreachable targets remain structured path failures.',
    params: z.object({ x: z.number(), y: z.number(), z: z.number(), tolerance: z.number().positive().default(1.5) }),
    execute: async ({ body }, p) => {
      const first = await body.executePrimitive({ type: 'goto', position: { x: p.x, y: p.y, z: p.z }, tolerance: p.tolerance })
      if (first.ok || !['PATH_TIMEOUT', 'PATH_NOT_FOUND'].includes(first.code)) return first
      // An exact Y that does not match the terrain (a guessed height, a
      // position inside the ground or in the air) makes the search exhaust.
      // Retry once toward X/Z only, then report the real ground height.
      const start = (await body.observe()).position
      if (Math.hypot(p.x - start.x, p.z - start.z) <= 4) return first
      const xz = await body.executePrimitive({ type: 'goto', position: { x: p.x, y: p.y, z: p.z }, tolerance: Math.max(1, p.tolerance), xzOnly: true, timeoutMs: 9000 })
      const after = (await body.observe()).position
      const d3 = Math.hypot(after.x - p.x, after.y - p.y, after.z - p.z)
      if (d3 <= p.tolerance + 0.5) return { ...xz, ok: true, code: 'OK', message: `Reached target via X/Z fallback after ${first.code}`, evidence: { ...xz.evidence, fallback: 'xz', firstCode: first.code } }
      const horizontal = Math.hypot(after.x - p.x, after.z - p.z)
      return {
        ...first,
        code: horizontal <= Math.max(1, p.tolerance) + 0.5 ? 'TARGET_Y_UNREACHABLE' : first.code,
        message: horizontal <= Math.max(1, p.tolerance) + 0.5
          ? `Reached X/Z but the walkable ground there is y=${after.y.toFixed(1)}, not ${p.y}; retarget with that y, or pillar/dig to change height`
          : `${first.message}; X/Z fallback also stopped ${horizontal.toFixed(1)} blocks away. For far targets use navigation.travel`,
        evidence: { ...first.evidence, fallback: 'xz', fallbackCode: xz.code, position: after, groundY: Math.round(after.y * 10) / 10 }
      }
    },
    verify: (_before, after, p) => {
      const dx = after.position.x - p.x
      const dy = after.position.y - p.y
      const dz = after.position.z - p.z
      // Mineflayer/GoalNear resolves against block-centered movement and the
      // body deliberately accepts a half-block physical margin. Keep the
      // verifier identical to the primitive success contract so an action
      // cannot return OK and then be turned into a false verification failure.
      return Math.sqrt(dx * dx + dy * dy + dz * dz) <= p.tolerance + 0.5
    }
  },
  {
    id: 'resource.mine_block',
    version: 2,
    category: 'resource',
    description: 'Mine one known block at an exact position. If needed, approach it non-destructively, re-read the target after movement, enforce human-equivalent visibility/reach and safe breaking, then perform bounded drop detection/pickup. Empty coordinates fail deterministically as NO_BLOCK. collectDrops:false breaks a block without the right tool (by hand, no drop), e.g. digging out of a sealed stone cell without a pickaxe (~8 s per stone block).',
    params: z.object({ x: z.number(), y: z.number(), z: z.number(), collectDrops: z.boolean().optional() }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'mine', position: { x: p.x, y: p.y, z: p.z }, ...(p.collectDrops === false ? { collectDrops: false } : {}) })
  },
  {
    id: 'building.place_block',
    version: 2,
    category: 'building',
    description: 'Place an inventory block/item at an exact position using visible in-range support faces, with player-collision and occupied-target guards plus server-side post-placement confirmation. Dedicated multi-block mechanics such as beds should use their specialized skill.',
    params: z.object({ item: z.string(), x: z.number(), y: z.number(), z: z.number(), face: z.string().optional() }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'place', item: p.item, position: { x: p.x, y: p.y, z: p.z }, face: p.face })
  },
  {
    id: 'inventory.equip',
    version: 2,
    category: 'inventory',
    description: 'Equip a named item and verify that the requested hand/equipment destination actually contains it before reporting success.',
    params: z.object({ item: z.string(), destination: z.string().optional() }),
    precondition: (state, p) => state.inventory.some((x) => x.name === p.item && x.count > 0) ? null : `Missing item: ${p.item}`,
    execute: async ({ body }, p) => body.executePrimitive({ type: 'equip', item: p.item, destination: p.destination })
  },
  {
    id: 'crafting.craft',
    version: 4,
    category: 'crafting',
    description: 'Craft a named item using an available recipe. Recipes that require a crafting table use one in reach, place a carried crafting_table next to the player when none is in reach (and pick it back up afterwards unless keepTable:true), otherwise approach a known table, and return structured CRAFTING_TABLE_UNREACHABLE/NO_CRAFTING_TABLE guidance when no table can be used.',
    params: z.object({ item: z.string(), count: z.number().int().positive().default(1), keepTable: z.boolean().default(false) }),
    execute: async ({ body, memory }, p) => {
      const state = await body.observe()
      const carriesTable = p.item !== 'crafting_table' && state.inventory.some((item) => item.name === 'crafting_table' && item.count > 0)
      // With a table in the bag, walking up to 32 blocks to a remembered one
      // (often unreachable underground) is slower and riskier than placing it.
      const first = await body.executePrimitive({ type: 'craft', item: p.item, count: p.count, approachTable: !carriesTable })
      if (first.code === 'NO_CRAFTING_TABLE' && !carriesTable) {
        const own = nearestOwnedBlock(memory, state, 'crafting_table')
        if (own) first.message = `${first.message}; your own nearest crafting table is ${Math.round(own.distance)} blocks away at ${own.x},${own.y},${own.z}`
      }
      if (first.ok || !carriesTable || !['NO_CRAFTING_TABLE', 'CRAFTING_TABLE_UNREACHABLE'].includes(first.code)) return first
      const floorX = Math.floor(state.position.x)
      const floorY = Math.floor(state.position.y + 0.05)
      const floorZ = Math.floor(state.position.z)
      const offsets = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1], [2, 0], [-2, 0], [0, 2], [0, -2]]
      const attempts: Array<{ position: Vec3; code: string }> = []
      for (const dy of [0, 1]) {
        for (const [dx, dz] of offsets) {
          const position = { x: floorX + dx!, y: floorY + dy, z: floorZ + dz! }
          const placed = await body.executePrimitive({ type: 'place', item: 'crafting_table', position })
          if (placed.ok) {
            const crafted = await body.executePrimitive({ type: 'craft', item: p.item, count: p.count, approachTable: false })
            crafted.evidence = { ...crafted.evidence, placedCraftingTable: position }
            // Gorev 4: 7 tables were left behind in 4 h and the bot was later stuck without one
            // (495 cobblestone, 3 sticks, 2 planks). A player picks the table back up.
            if (!p.keepTable) {
              const reclaimed = await reclaimPlacedBlock(body, position, 'crafting_table')
              crafted.evidence = { ...crafted.evidence, tableReclaimed: reclaimed.ok, ...(reclaimed.ok ? {} : { tableReclaimFailure: reclaimed.code }) }
              if (!reclaimed.ok) crafted.message = `${crafted.message}; the placed crafting table stays at ${position.x},${position.y},${position.z} (${reclaimed.code})`
            }
            return crafted
          }
          attempts.push({ position, code: placed.code })
          if (placed.code === 'ACTION_CANCELLED' || placed.code === 'MISSING_ITEM') return { ...first, evidence: { ...first.evidence, tablePlacementAttempts: attempts } }
        }
      }
      return { ...first, message: `${first.message}; also could not place the carried crafting_table nearby`, evidence: { ...first.evidence, tablePlacementAttempts: attempts } }
    },
    verify: (before, after, p) => {
      const count = (s: Observation) => s.inventory.filter((x) => x.name === p.item).reduce((n, x) => n + x.count, 0)
      return count(after) >= count(before) + p.count
    }
  },
  {
    id: 'combat.attack',
    version: 2,
    category: 'combat',
    description: 'Engage a tracked entity by entity id, verify hits/death or target disappearance, and always stop combat before returning.',
    params: z.object({ entityId: z.number().int(), timeoutMs: z.number().int().min(1000).max(60000).default(15000) }),
    execute: async ({ body, signal }, p) => {
      const startedAt = Date.now()
      const target = (await body.queryEntities({ radius: 128, limit: 512 })).find((entity) => entity.id === p.entityId)
      if (!target) {
        return { ok: false, code: 'MISSING_ENTITY', message: `Entity ${p.entityId} is not tracked`, startedAt, endedAt: Date.now(), evidence: {}, retryable: true }
      }

      const attack = await body.executePrimitive({ type: 'attack', entityId: p.entityId })
      if (!attack.ok) return attack
      const deadline = Date.now() + p.timeoutMs
      let hitsConfirmed = 0
      let targetDead = false
      let lastDistance = target.distance

      try {
        while (Date.now() < deadline) {
          if (signal?.aborted) {
            return {
              ok: false,
              code: 'ACTION_CANCELLED',
              message: signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Combat cancelled'),
              startedAt,
              endedAt: Date.now(),
              evidence: { hitsConfirmed, targetDead, weaponUsed: attack.evidence.weaponUsed, beforeDistance: target.distance, afterDistance: lastDistance },
              retryable: false
            }
          }

          await body.executePrimitive({ type: 'wait', ms: 200 })
          const events = await body.getEvents(startedAt)
          const targetId = String(p.entityId)
          hitsConfirmed = events.filter((event) => event.type === 'entity_hurt' && event.subject === targetId).length
          targetDead = events.some((event) => event.type === 'entity_dead' && event.subject === targetId)
          if (targetDead) {
            return {
              ok: true,
              code: 'OK',
              message: `Entity ${p.entityId} defeated`,
              startedAt,
              endedAt: Date.now(),
              evidence: { hitsConfirmed, targetDead: true, weaponUsed: attack.evidence.weaponUsed, beforeDistance: target.distance, afterDistance: lastDistance },
              retryable: false
            }
          }

          const current = (await body.queryEntities({ radius: 128, limit: 512 })).find((entity) => entity.id === p.entityId)
          if (!current) {
            return {
              ok: hitsConfirmed > 0,
              code: hitsConfirmed > 0 ? 'OK' : 'TARGET_LOST',
              message: hitsConfirmed > 0
                ? `Entity ${p.entityId} disappeared after ${hitsConfirmed} confirmed hit(s)`
                : `Entity ${p.entityId} disappeared before a hit was confirmed`,
              startedAt,
              endedAt: Date.now(),
              evidence: { hitsConfirmed, targetDead: false, weaponUsed: attack.evidence.weaponUsed, beforeDistance: target.distance, afterDistance: lastDistance },
              retryable: hitsConfirmed === 0
            }
          }
          lastDistance = current.distance

          const state = await body.observe()
          if (state.health <= 4) {
            return {
              ok: false,
              code: 'RETREAT_LOW_HEALTH',
              message: 'Combat aborted due to critical health',
              startedAt,
              endedAt: Date.now(),
              evidence: { health: state.health, hitsConfirmed, targetDead, weaponUsed: attack.evidence.weaponUsed, beforeDistance: target.distance, afterDistance: lastDistance },
              retryable: true
            }
          }
        }

        return {
          ok: false,
          code: 'COMBAT_TIMEOUT',
          message: `Entity ${p.entityId} still tracked after ${p.timeoutMs}ms`,
          startedAt,
          endedAt: Date.now(),
          evidence: { hitsConfirmed, targetDead, weaponUsed: attack.evidence.weaponUsed, beforeDistance: target.distance, afterDistance: lastDistance },
          retryable: true
        }
      } finally {
        await body.cancelCurrentAction('combat.attack-finished')
      }
    }
  },
  {
    id: 'social.chat',
    version: 1,
    category: 'social',
    description: 'Send a chat message.',
    params: z.object({ message: z.string().min(1).max(256) }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'chat', message: p.message })
  },
  {
    id: 'survival.eat',
    version: 4,
    category: 'survival',
    description: 'Consume a named food/item from inventory and verify a real item-count or food-level change with a short bounded server-update window before reporting success. Without item: the best fitting food for the hunger gap (no waste; golden apples only in an emergency, harmful food only when starving). If only raw meat is carried and a furnace (within 6 blocks, or carried with a pickaxe) and fuel are at hand, it cooks one piece first (~12 s) and eats that, unless health/food is urgent; cook:false skips cooking.',
    params: z.object({ item: z.string().optional(), cook: z.boolean().default(true) }),
    execute: async ({ body }, p) => {
      const consume = (item?: string) => body.executePrimitive({ type: 'consume', item })
      if (p.item || p.cook === false || foodLegacy() || (process.env.MCMATE_FOOD_COOK ?? process.env.MCAI_YEMEK_PISIR) === '0') return consume(p.item)
      return cookThenEat(body, consume)
    }
  },
  {
    id: 'processing.smelt',
    version: 4,
    category: 'processing',
    description: 'Load a nearby furnace/smoker/blast furnace (steps into view if a block hides it) with input and exactly enough fuel (vanilla burn table; credits fuel already burning), first collecting any finished output. Waits (up to waitMs) only when the whole job fits, i.e. ~1 item on a furnace or 2 on a smoker/blast furnace; otherwise returns at once. Result is OK (all done) or SMELT_IN_PROGRESS with readyInSec: do other nearby work and call processing.collect_smelted later. Fuel defaults to planks/sticks before coal. A furnace you placed yourself is picked back up (with a pickaxe) once everything is done, unless keepFurnace:true.',
    params: z.object({
      item: z.string(), count: z.number().int().positive().max(64).default(1), fuel: z.string().optional(),
      x: z.number().optional(), y: z.number().optional(), z: z.number().optional(),
      waitMs: z.number().int().min(0).max(15_000).default(13_000),
      keepFurnace: z.boolean().default(false)
    }),
    execute: async ({ body, memory }, p) => {
      const result = await body.executePrimitive({
        type: 'smelt', item: p.item, count: p.count, fuel: p.fuel, waitMs: p.waitMs,
        furnace: p.x !== undefined && p.y !== undefined && p.z !== undefined ? { x: p.x, y: p.y, z: p.z } : undefined
      })
      return p.keepFurnace || result.code !== 'OK' ? result : reclaimFinishedFurnace(body, memory, result)
    }
  },
  {
    id: 'processing.collect_smelted',
    version: 2,
    category: 'processing',
    description: 'Take finished output from a nearby (or given) furnace-like block. When nothing has finished yet but the next item is due within waitSec (default 10), waits for it like a player standing at the furnace. Returns collected count, what is still cooking and readyInSec; NOTHING_READY (ok) with nextReadyInSec when nothing has finished: do other work then, do not poll. When the last item is taken from a furnace you placed yourself, it is picked back up (with a pickaxe) unless keepFurnace:true.',
    params: z.object({ x: z.number().optional(), y: z.number().optional(), z: z.number().optional(), waitSec: z.number().min(0).max(14).default(10), keepFurnace: z.boolean().default(false) }),
    execute: async ({ body, memory }, p) => {
      const run = () => body.executePrimitive({
        type: 'smelt', item: '', count: 1, collectOnly: true,
        furnace: p.x !== undefined && p.y !== undefined && p.z !== undefined ? { x: p.x, y: p.y, z: p.z } : undefined
      })
      const finish = (result: SkillResult): Promise<SkillResult> | SkillResult =>
        p.keepFurnace || result.code !== 'OK' || !(Number((result.evidence as any)?.collected ?? 0) > 0) ? result : reclaimFinishedFurnace(body, memory, result)
      const first = await run()
      const next = Number((first.evidence as any)?.nextReadyInSec ?? 0)
      // Gorev 4: the planner polled NOTHING_READY every second (a turn each); wait here when it is close.
      if (first.code !== 'NOTHING_READY' || !(next > 0) || next > p.waitSec) return finish(first)
      await new Promise((resolve) => setTimeout(resolve, (next + 0.6) * 1000))
      return finish(await run())
    }
  },
  {
    id: 'processing.brew_step',
    version: 3,
    category: 'processing',
    description: 'Run one brewing-stand ingredient step on up to three potion/water bottles, fueling with blaze powder if needed, and detect completion using both progress packets and component-aware potion state changes. A brew takes ~20s: when it cannot finish within the call it returns BREW_IN_PROGRESS (ok) with readyInSec; then run processing.collect_brewed.',
    params: z.object({
      x: z.number(), y: z.number(), z: z.number(), ingredient: z.string(),
      bottles: z.number().int().min(1).max(3).default(3),
      timeoutMs: z.number().int().min(3_000).max(60_000).default(30_000)
    }),
    execute: async ({ body }, p) => body.executePrimitive({
      type: 'brew_step', stand: { x: p.x, y: p.y, z: p.z }, ingredient: p.ingredient,
      bottles: p.bottles, timeoutMs: p.timeoutMs
    })
  },
  {
    id: 'processing.collect_brewed',
    version: 1,
    category: 'processing',
    description: 'Take the bottles out of a brewing stand at exact coordinates once its brew has finished, waiting up to timeoutMs for a running brew. Returns BREW_IN_PROGRESS (ok) with readyInSec while it is still brewing, BREW_STALLED when an ingredient sits there without brewing, NOTHING_TO_COLLECT (ok) when the stand is empty.',
    params: z.object({ x: z.number(), y: z.number(), z: z.number(), timeoutMs: z.number().int().min(0).max(60_000).default(15_000) }),
    execute: async ({ body }, p) => body.executePrimitive({
      type: 'brew_step', stand: { x: p.x, y: p.y, z: p.z }, ingredient: '', collectOnly: true, timeoutMs: p.timeoutMs
    })
  },
  {
    id: 'storage.deposit',
    version: 3,
    category: 'storage',
    description: 'Deposit an item into a container at exact coordinates. If the known container is nearby but occluded/out of interaction range, boundedly approach visible local viewpoints and retry. Successful transfers refresh the persistent container-content index when memory is available.',
    params: z.object({ x: z.number(), y: z.number(), z: z.number(), item: z.string(), count: z.number().int().positive().optional() }),
    execute: async ({ body, memory }, p) => containerTransferWithPersistence(body, memory, { type: 'deposit', container: { x: p.x, y: p.y, z: p.z }, item: p.item, count: p.count })
  },
  {
    id: 'storage.withdraw',
    version: 4,
    category: 'storage',
    description: 'Withdraw an item from a container at exact coordinates. If the known container is nearby but occluded/out of interaction range, boundedly approach visible local viewpoints and retry. Successful transfers refresh the persistent container-content index when memory is available.',
    params: z.object({ x: z.number(), y: z.number(), z: z.number(), item: z.string(), count: z.number().int().positive().default(1) }),
    execute: async ({ body, memory }, p) => containerTransferWithPersistence(body, memory, { type: 'withdraw', container: { x: p.x, y: p.y, z: p.z }, item: p.item, count: p.count })
  },
  {
    id: 'survival.sleep',
    version: 1,
    category: 'survival',
    description: 'Sleep in a bed at exact coordinates.',
    params: z.object({ x: z.number(), y: z.number(), z: z.number() }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'sleep', position: { x: p.x, y: p.y, z: p.z } })
  },
  {
    id: 'vehicle.mount',
    version: 2,
    category: 'vehicle',
    description: 'Walk up to a visible rideable entity (boat, minecart, horse, pig with saddle...) and mount it; succeeds only after the server seats the player.',
    params: z.object({ entityId: z.number().int() }),
    execute: async ({ body }, p) => {
      let result = await body.executePrimitive({ type: 'mount', entityId: p.entityId })
      if (result.ok || result.code !== 'OUT_OF_RANGE') return result
      const target = (await body.queryEntities({ radius: 32, visibleOnly: true, limit: 64 })).find((entity) => entity.id === p.entityId)
      if (!target) return result
      await body.executePrimitive({ type: 'goto', position: target.position, tolerance: 2, timeoutMs: 8_000 })
      result = await body.executePrimitive({ type: 'mount', entityId: p.entityId })
      return result
    }
  },
  {
    id: 'vehicle.dismount',
    version: 1,
    category: 'vehicle',
    description: 'Dismount the current vehicle.',
    params: z.object({}),
    execute: async ({ body }) => body.executePrimitive({ type: 'dismount' })
  },
  {
    id: 'villager.trade',
    version: 1,
    category: 'villager',
    description: 'Execute a known villager trade by entity and trade index.',
    params: z.object({ entityId: z.number().int(), tradeIndex: z.number().int().nonnegative(), times: z.number().int().positive().default(1) }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'trade', entityId: p.entityId, tradeIndex: p.tradeIndex, times: p.times })
  },
  {
    id: 'enchanting.enchant',
    version: 2,
    category: 'enchanting',
    description: 'Enchant an inventory item using a nearby enchanting table and explicit option index, using authoritative open-window inventory slots and verifying the returned item state actually changed.',
    params: z.object({ x: z.number(), y: z.number(), z: z.number(), item: z.string(), choice: z.literal([0, 1, 2]) }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'enchant', table: { x: p.x, y: p.y, z: p.z }, item: p.item, choice: p.choice })
  },
  {
    id: 'anvil.combine',
    version: 2,
    category: 'anvil',
    description: 'Combine/repair or rename an item with an anvil and verify the required input was consumed and a resulting first-item type returned to inventory.',
    params: z.object({ x: z.number(), y: z.number(), z: z.number(), firstItem: z.string(), secondItem: z.string(), rename: z.string().optional() }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'anvil_combine', anvil: { x: p.x, y: p.y, z: p.z }, firstItem: p.firstItem, secondItem: p.secondItem, rename: p.rename })
  },
  {
    id: 'utility.fish',
    version: 3,
    category: 'utility',
    description: 'Fish from dry land. Aims at open water 3-12 blocks away; with none in sight (or while swimming) it first walks to the nearest shore spot within 40 blocks by itself, so do not swim out to sea. Fish using a fishing rod and verify the server reel produced a catch/drop or rod durability mutation before reporting success. A bite takes 5-30s: without one inside timeoutMs it returns FISHING_PROGRESS (ok) with the line still out, and calling again keeps waiting on the same cast; moving or switching items cancels it.',
    params: z.object({ timeoutMs: z.number().int().min(1000).max(60_000).default(15_000) }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'fish', timeoutMs: p.timeoutMs })
  },
  {
    id: 'social.whisper',
    version: 1,
    category: 'social',
    description: 'Send a private message to a player.',
    params: z.object({ username: z.string().min(1), message: z.string().min(1).max(256) }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'whisper', username: p.username, message: p.message })
  },
  {
    id: 'gui.open_block',
    version: 1,
    category: 'gui',
    description: 'Open a reachable block GUI and leave it open so structured openWindow state can be observed.',
    params: z.object({ x: z.number(), y: z.number(), z: z.number() }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'open_window_block', position: { x: p.x, y: p.y, z: p.z } })
  },
  {
    id: 'gui.click_slot',
    version: 1,
    category: 'gui',
    description: 'Perform an exact protocol window click on the currently open structured GUI. Fallback for workstation/mod GUIs without a dedicated adapter.',
    params: z.object({ slot: z.number().int(), mouseButton: z.literal([0, 1, 2]).default(0), mode: z.number().int().min(0).max(6).default(0) }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'window_click', slot: p.slot, mouseButton: p.mouseButton, mode: p.mode })
  },
  {
    id: 'gui.transfer_item',
    version: 2,
    category: 'gui',
    description: 'Transfer an exact requested count of a named inventory item into one exact slot of the currently open structured GUI. Fails before mutation when inventory count is insufficient and verifies the destination-slot delta after transfer.',
    params: z.object({ item: z.string(), destSlot: z.number().int().nonnegative(), count: z.number().int().positive().default(1) }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'window_transfer_item', item: p.item, destSlot: p.destSlot, count: p.count })
  },
  {
    id: 'gui.take_slot',
    version: 2,
    category: 'gui',
    description: 'Move the full contents of an exact open-window slot back into player inventory and verify both source-slot removal and inventory increase.',
    params: z.object({ slot: z.number().int().nonnegative() }),
    execute: async ({ body }, p) => body.executePrimitive({ type: 'window_take_slot', slot: p.slot })
  },
  {
    id: 'gui.close',
    version: 1,
    category: 'gui',
    description: 'Close the current GUI window.',
    params: z.object({}),
    execute: async ({ body }) => body.executePrimitive({ type: 'close_window' })
  }
]

