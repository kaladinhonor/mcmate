// Workstation recipes, blueprint placement, farming and animal skills. Moved from skill-packs.ts (Gorev 16).
import { z } from 'zod'
import { failed, ok } from '../skill-result.js'
import { blockAge, matureCropRules, replantCrop } from './shared.js'
import type { SkillDefinition } from '../skills.js'

export function createWorkstationFarmingSkills(): SkillDefinition[] {
  return [
    {
      id: 'processing.workstation_recipe',
      version: 1,
      category: 'processing',
      description: 'Run a structured workstation recipe whose output appears automatically after placing inputs in known slots (e.g. smithing/grindstone/cartography-style UIs).',
      params: z.object({
        x: z.number(), y: z.number(), z: z.number(),
        inputs: z.array(z.object({ item: z.string(), slot: z.number().int().nonnegative(), count: z.number().int().positive().default(1) })).min(1).max(8),
        outputSlot: z.number().int().nonnegative(),
        waitMs: z.number().int().min(0).max(10_000).default(500)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const opened = await body.executePrimitive({ type: 'open_window_block', position: { x: p.x, y: p.y, z: p.z } })
        if (!opened.ok) return opened
        try {
          for (const input of p.inputs) {
            const transfer = await body.executePrimitive({ type: 'window_transfer_item', item: input.item, destSlot: input.slot, count: input.count })
            if (!transfer.ok) return transfer
          }
          if (p.waitMs) await body.executePrimitive({ type: 'wait', ms: p.waitMs })
          const state = await body.observe()
          const output = state.openWindow?.slots[p.outputSlot]
          if (!output) return failed(startedAt, 'NO_WORKSTATION_OUTPUT', `No output appeared in slot ${p.outputSlot}`, true, { openWindow: state.openWindow })
          const taken = await body.executePrimitive({ type: 'window_take_slot', slot: p.outputSlot })
          if (!taken.ok) return taken
          return ok(startedAt, `Collected workstation output ${output.name} x${output.count}`, { output: { name: output.name, count: output.count } })
        } finally {
          await body.executePrimitive({ type: 'close_window' })
        }
      }
    },
    {
      id: 'processing.workstation_button_recipe',
      version: 1,
      category: 'processing',
      description: 'Run a workstation recipe that requires a container button selection (stonecutter/loom-style): place inputs, select server-side button id, verify output slot, then collect it.',
      params: z.object({
        x: z.number(), y: z.number(), z: z.number(),
        inputs: z.array(z.object({ item: z.string(), slot: z.number().int().nonnegative(), count: z.number().int().positive().default(1) })).min(1).max(8),
        button: z.number().int().min(0).max(255),
        outputSlot: z.number().int().nonnegative(),
        waitMs: z.number().int().min(0).max(10_000).default(350)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const opened = await body.executePrimitive({ type: 'open_window_block', position: { x: p.x, y: p.y, z: p.z } })
        if (!opened.ok) return opened
        try {
          for (const input of p.inputs) {
            const transfer = await body.executePrimitive({ type: 'window_transfer_item', item: input.item, destSlot: input.slot, count: input.count })
            if (!transfer.ok) return transfer
          }
          const selected = await body.executePrimitive({ type: 'window_button', button: p.button })
          if (!selected.ok) return selected
          if (p.waitMs) await body.executePrimitive({ type: 'wait', ms: p.waitMs })
          const state = await body.observe()
          const output = state.openWindow?.slots[p.outputSlot]
          if (!output) return failed(startedAt, 'NO_WORKSTATION_OUTPUT', `No output appeared in slot ${p.outputSlot} after button ${p.button}`, true, { openWindow: state.openWindow })
          const taken = await body.executePrimitive({ type: 'window_take_slot', slot: p.outputSlot })
          if (!taken.ok) return taken
          return ok(startedAt, `Selected workstation button ${p.button} and collected ${output.name} x${output.count}`, { output: { name: output.name, count: output.count }, button: p.button })
        } finally {
          await body.executePrimitive({ type: 'close_window' })
        }
      }
    },
    {
      id: 'building.place_blueprint',
      version: 2,
      category: 'building',
      description: 'Place an ordered nearby blueprint of exact blocks using the same server-confirmed visible-face placement contract as building.place_block v2. Stops on the first failure by default or returns structured partial evidence when stopOnFailure=false. Use building.place_blueprint_resilient for larger builds that need approach/scaffolding recovery.',
      params: z.object({
        placements: z.array(z.object({ item: z.string(), x: z.number(), y: z.number(), z: z.number(), face: z.string().optional() })).min(1).max(2048),
        stopOnFailure: z.boolean().default(true)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        let placed = 0
        const failures: Array<{ index: number; code: string; message: string }> = []
        for (let i = 0; i < p.placements.length; i++) {
          const placement = p.placements[i]!
          const position = { x: placement.x, y: placement.y, z: placement.z }
          const place = () => body.executePrimitive({ type: 'place', item: placement.item, position, face: placement.face })
          let result = await place()
          // A player walks closer when the support face is out of reach or
          // hidden from where they stand, then tries the same block again.
          if (!result.ok && /TARGET_NOT_VISIBLE|NO_VALID_PLACEMENT_FACE|OUT_OF_RANGE|TOO_FAR/.test(result.code)) {
            const here = (await body.observe()).position
            const center = { x: position.x + 0.5, y: position.y, z: position.z + 0.5 }
            if (Math.hypot(here.x - center.x, here.z - center.z) > 1.6 || Math.abs(here.y - position.y) > 1.5) {
              await body.executePrimitive({ type: 'goto', position: center, tolerance: 2.2, timeoutMs: 6_000 })
              result = await place()
            }
          }
          // The cell already holding the wanted block counts as placed.
          if (!result.ok && result.code === 'TARGET_OCCUPIED' && result.message.endsWith(` ${placement.item.replace(/^minecraft:/, '')}`)) {
            result = { ...result, ok: true }
          }
          // Leaves, vines, snow or plants in the cell: break them, then build.
          const occupant = !result.ok && result.code === 'TARGET_OCCUPIED' ? /Target occupied by (\S+)/.exec(result.message)?.[1] : undefined
          if (occupant && /_leaves$|^(?:short_grass|tall_grass|fern|large_fern|dead_bush|vine|snow|leaf_litter|wildflowers|pink_petals|glow_lichen|cobweb)$/.test(occupant)) {
            const cleared = await body.executePrimitive({ type: 'mine', position, collectDrops: false })
            if (cleared.ok || cleared.code === 'NO_BLOCK') result = await place()
          }
          if (result.ok) placed++
          else {
            const hint = result.code === 'TARGET_OCCUPIED'
              ? 'mine that block first or move the blueprint (y is the cell the new block fills, not the ground under it)'
              : /TARGET_NOT_VISIBLE|NO_VALID_PLACEMENT_FACE/.test(result.code)
                ? 'no support face is visible from reachable ground (e.g. tall column above eye level): use building.place_blueprint_resilient or climb with navigation.pillar_up first'
                : undefined
            failures.push({ index: i, code: result.code, message: result.message })
            if (p.stopOnFailure) return failed(startedAt, 'BLUEPRINT_STEP_FAILED', `Blueprint failed at placement ${i}: ${result.message}${hint ? `; ${hint}` : ''}`, true, { placed, failures, hint })
          }
        }
        return failures.length
          ? failed(startedAt, 'BLUEPRINT_PARTIAL', `Placed ${placed}/${p.placements.length}`, true, { placed, failures })
          : ok(startedAt, `Placed ${placed} blueprint blocks`, { placed })
      }
    },
    {
      id: 'farming.harvest_replant',
      version: 1,
      category: 'farming',
      description: 'Harvest one mature crop block and replant a supplied seed/crop item at the same position.',
      params: z.object({ x: z.number(), y: z.number(), z: z.number(), seedItem: z.string() }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const position = { x: p.x, y: p.y, z: p.z }
        const mined = await body.executePrimitive({ type: 'mine', position })
        if (!mined.ok) return mined
        await body.executePrimitive({ type: 'wait', ms: 400 })
        const replanted = await replantCrop(body, p.seedItem, position)
        if (!replanted.ok) return failed(startedAt, 'REPLANT_FAILED', `${replanted.message}. Crops only take root with light level 8+ or open sky (add a torch) on farmland/soul sand`, true, { harvest: mined })
        return ok(startedAt, 'Crop harvested and replanted')
      }
    },
    {
      id: 'farming.harvest_mature_area',
      version: 2,
      category: 'farming',
      description: 'Find mature age-based crops from structured block properties, harvest them, and replant/activate according to crop-specific rules.',
      params: z.object({
        radius: z.number().min(1).max(64).default(24),
        crops: z.array(z.enum(['wheat', 'carrots', 'potatoes', 'beetroots', 'nether_wart', 'cocoa', 'sweet_berry_bush'])).optional(),
        maxHarvests: z.number().int().min(1).max(512).default(128)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const names = p.crops ?? Object.keys(matureCropRules)
        const blocks = await body.queryBlocks({ names, radius: p.radius, visibleOnly: true, limit: Math.min(2048, p.maxHarvests * 4) })
        const mature = blocks.filter((block) => {
          const rule = matureCropRules[block.name]
          const age = blockAge(block.properties)
          return rule && age !== undefined && age >= rule.age
        }).slice(0, p.maxHarvests)
        if (mature.length === 0) return ok(startedAt, 'No mature configured crops visible', { harvested: 0 })
        let harvested = 0
        let replanted = 0
        const failures: Array<{ block: string; position: unknown; code: string }> = []
        for (const block of mature) {
          const rule = matureCropRules[block.name]!
          if (rule.mode === 'interact') {
            const result = await body.executePrimitive({ type: 'interact_block', position: block.position })
            if (result.ok) harvested++
            else failures.push({ block: block.name, position: block.position, code: result.code })
            continue
          }
          // Collect the drops: they hold the seeds for replanting.
          const mined = await body.executePrimitive({ type: 'mine', position: block.position, collectDrops: true })
          if (!mined.ok) {
            failures.push({ block: block.name, position: block.position, code: mined.code })
            continue
          }
          harvested++
          await body.executePrimitive({ type: 'wait', ms: 150 })
          const placed = await replantCrop(body, rule.seed!, block.position)
          if (placed.ok) replanted++
          else failures.push({ block: block.name, position: block.position, code: `REPLANT:${placed.code}` })
        }
        return failures.length && harvested === 0
          ? failed(startedAt, 'HARVEST_FAILED', 'All mature crop harvest attempts failed', true, { failures: failures.slice(0, 6) })
          : ok(startedAt, `Harvested ${harvested}/${mature.length} mature crops, replanted ${replanted}`, { harvested, replanted, failures: failures.slice(0, 6) })
      }
    },
    {
      id: 'farming.harvest_vertical_plants',
      version: 1,
      category: 'farming',
      description: 'Harvest upper segments of sugar cane, cactus, bamboo or kelp while deliberately leaving each column base intact for regrowth.',
      params: z.object({
        block: z.enum(['sugar_cane', 'cactus', 'bamboo', 'kelp', 'kelp_plant']),
        radius: z.number().min(1).max(64).default(24),
        maxBreaks: z.number().int().min(1).max(512).default(128)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const aliases = p.block === 'kelp' || p.block === 'kelp_plant' ? ['kelp', 'kelp_plant'] : [p.block]
        const blocks = await body.queryBlocks({ names: aliases, radius: p.radius, visibleOnly: true, limit: 2048 })
        const columns = new Map<string, typeof blocks>()
        for (const block of blocks) {
          const key = `${Math.floor(block.position.x)},${Math.floor(block.position.z)}`
          const column = columns.get(key) ?? []
          column.push(block)
          columns.set(key, column)
        }
        const targets = [...columns.values()].flatMap((column) => {
          const sorted = [...column].sort((a, b) => a.position.y - b.position.y)
          return sorted.slice(1)
        }).sort((a, b) => b.position.y - a.position.y).slice(0, p.maxBreaks)
        let broken = 0
        const failures: string[] = []
        for (const target of targets) {
          const result = await body.executePrimitive({ type: 'mine', position: target.position })
          if (result.ok) broken++
          else failures.push(result.code)
        }
        return ok(startedAt, `Harvested ${broken} upper ${p.block} segments while preserving bases`, { broken, columns: columns.size, failures })
      }
    },
    {
      id: 'animals.interact_with_item',
      version: 1,
      category: 'animals',
      description: 'Equip an item and interact with an entity, covering feeding/taming/breeding interactions.',
      params: z.object({ entityId: z.number().int(), item: z.string() }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const equipped = await body.executePrimitive({ type: 'equip', item: p.item })
        if (!equipped.ok) return equipped
        const interacted = await body.executePrimitive({ type: 'interact_entity', entityId: p.entityId })
        return interacted.ok ? ok(startedAt, `Interacted with entity ${p.entityId} using ${p.item}`) : interacted
      }
    },
    {
      id: 'animals.breed_pair',
      version: 2,
      category: 'animals',
      description: 'Feed the same breeding item to two tracked animals and verify that each interaction really consumes one item before reporting success.',
      params: z.object({ firstEntityId: z.number().int(), secondEntityId: z.number().int(), item: z.string() }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const feeds: Array<{ entityId: number; beforeCount: number; afterCount: number; consumed: number }> = []
        for (const entityId of [p.firstEntityId, p.secondEntityId]) {
          const before = await body.observe()
          const beforeCount = before.inventory.filter((item) => item.name === p.item).reduce((sum, item) => sum + item.count, 0)
          if (beforeCount <= 0) return failed(startedAt, 'MISSING_BREEDING_ITEM', `Missing ${p.item} before feeding entity ${entityId}`, true, { entityId, feeds })
          const equipped = await body.executePrimitive({ type: 'equip', item: p.item })
          if (!equipped.ok) return equipped
          const interacted = await body.executePrimitive({ type: 'interact_entity', entityId })
          if (!interacted.ok) return interacted
          await body.executePrimitive({ type: 'wait', ms: 350 })
          const after = await body.observe()
          const afterCount = after.inventory.filter((item) => item.name === p.item).reduce((sum, item) => sum + item.count, 0)
          const consumed = beforeCount - afterCount
          feeds.push({ entityId, beforeCount, afterCount, consumed })
          if (consumed < 1) return failed(startedAt, 'BREEDING_FEED_NOT_CONFIRMED', `Entity ${entityId} did not consume ${p.item}`, true, { entityId, feeds })
        }
        return ok(startedAt, 'Breeding item consumption confirmed for both animals', { feeds, consumed: feeds.reduce((sum, feed) => sum + feed.consumed, 0) })
      }
    }
  ]
}
