// storage.* skills of the gameplay pack. Moved from skill-packs.ts (Gorev 16).
import { z } from 'zod'
import { protectedItem, junkPlan } from '../junk-policy.js'
import { verifiedFriendRequest } from '../friend-request.js'
import { failed, ok } from '../skill-result.js'
import { visibleUnknownContainers } from './shared.js'
import type { SkillDefinition } from '../skills.js'

export function createStorageSkills(): SkillDefinition[] {
  return [
    {
      id: 'storage.ensure_inventory_stock',
      version: 2,
      category: 'storage',
      description: 'Ensure player inventory contains at least a target count by visiting remembered (then visible unopened) same-dimension containers and withdrawing live-confirmed stock.',
      params: z.object({ item: z.string(), targetCount: z.number().int().positive(), maxContainers: z.number().int().min(1).max(20).default(8) }),
      execute: async ({ body, memory }, p) => {
        const startedAt = Date.now()
        if (!memory) return failed(startedAt, 'NO_MEMORY', 'Persistent memory is unavailable to this skill', false)
        const state = await body.observe()
        const inventoryCount = () => state.inventory.filter((x) => x.name === p.item).reduce((sum, x) => sum + x.count, 0)
        let have = inventoryCount()
        if (have >= p.targetCount) return ok(startedAt, `Already have ${have}/${p.targetCount} ${p.item}`, { have })
        const candidates = memory.listContainers(p.item, 200)
          .filter((c) => c.dimension === state.dimension)
          .sort((a, b) => {
            const da = Math.hypot(a.position.x - state.position.x, a.position.y - state.position.y, a.position.z - state.position.z)
            const db = Math.hypot(b.position.x - state.position.x, b.position.y - state.position.y, b.position.z - state.position.z)
            return da - db
          })
          .slice(0, p.maxContainers)
        // Unopened visible chests may hold the stock; inspect them last.
        const allKnown = memory.listContainers(undefined, 500).filter((c) => c.dimension === state.dimension)
        candidates.push(...await visibleUnknownContainers(body, allKnown, state.dimension) as typeof candidates)
        if (candidates.length === 0) return failed(startedAt, 'NO_KNOWN_STOCK', `No remembered or visible same-dimension container has ${p.item}`, true)
        const visited: string[] = []
        for (const candidate of candidates) {
          if (have >= p.targetCount) break
          const travel = await body.executePrimitive({ type: 'goto', position: candidate.position, tolerance: 4 })
          if (!travel.ok) continue
          try {
            const live = await body.inspectContainer(candidate.position)
            memory.upsertContainer(live)
            visited.push(candidate.id)
            const available = live.items.filter((x) => x.name === p.item).reduce((sum, x) => sum + x.count, 0)
            if (available <= 0) continue
            const needed = p.targetCount - have
            const take = Math.min(needed, available)
            const result = await body.executePrimitive({ type: 'withdraw', container: candidate.position, item: p.item, count: take })
            if (!result.ok) continue
            have += take
            try { memory.upsertContainer(await body.inspectContainer(candidate.position)) } catch { /* refresh is best effort */ }
          } catch { /* stale/unreachable container, continue */ }
        }
        return have >= p.targetCount
          ? ok(startedAt, `Restocked ${p.item} to approximately ${have}`, { have, visited })
          : failed(startedAt, 'INSUFFICIENT_KNOWN_STOCK', `Could only reach/withdraw about ${have}/${p.targetCount} ${p.item}`, true, { have, visited })
      }
    },
    {
      id: 'storage.discard_junk',
      version: 2,
      category: 'storage',
      description: 'Throw away low-value items to free inventory slots when no chest is at hand: leaves, flowers, grass, granite/diorite/andesite/tuff, spider eyes, and stock above keep quotas (cobblestone 64, cobbled_deepslate 32, dirt 32, gravel 8, sand 16, wheat_seeds 16, rotten_flesh 4, bone 16, saplings 4, stick 32). Tools, weapons, armor, ores/ingots, food, beds, torches and utility items are never dropped. items:[{item,count}] drops specific extras (protected ones need force:true plus requestedBy: a friend who asked for it in game chat within 5 min); dryRun only lists the plan.',
      params: z.object({
        items: z.array(z.object({ item: z.string(), count: z.number().int().positive().optional() })).max(16).optional(),
        dryRun: z.boolean().default(false),
        force: z.boolean().default(false),
        requestedBy: z.string().max(32).optional()
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        // A06-4: throwing protected items away needs a verified friend request (not just the model's word).
        if (p.force && !p.dryRun && (p.items ?? []).some((extra: { item: string }) => protectedItem.test(extra.item))) {
          const request = await verifiedFriendRequest(body, p.requestedBy)
          if (!request.ok) return failed(startedAt, request.code, `force:true on protected items refused: ${request.reason}`, false, { requestedBy: p.requestedBy ?? null })
        }
        const state = await body.observe()
        const have = (name: string): number => state.inventory.filter((entry) => entry.name === name).reduce((sum, entry) => sum + entry.count, 0)
        const plan = new Map(junkPlan(state.inventory).map((entry) => [entry.item, entry.count]))
        const refused: string[] = []
        for (const extra of p.items ?? []) {
          const available = have(extra.item)
          if (available <= 0) continue
          if (protectedItem.test(extra.item) && !p.force) { refused.push(extra.item); continue }
          plan.set(extra.item, Math.min(available, extra.count ?? available))
        }
        const entries = [...plan].map(([item, count]) => ({ item, count })).filter((entry) => entry.count > 0)
        if (entries.length === 0) return failed(startedAt, 'NOTHING_TO_DISCARD', 'No junk above the keep quotas; deposit into a chest (storage.deposit_excess) or name items explicitly', false, { refused, slotsUsed: state.inventory.length })
        if (p.dryRun) return ok(startedAt, `Would drop ${entries.map((entry) => `${entry.count} ${entry.item}`).join(', ')}`, { plan: entries, refused })

        // Throw toward an open side so the drops land out of pickup reach
        // instead of bouncing back onto the player.
        // Pick the direction with the longest clear run at head height: a
        // throw into a nearby wall bounces back into pickup reach.
        const here = { x: Math.floor(state.position.x), y: Math.floor(state.position.y), z: Math.floor(state.position.z) }
        const nearby = await body.queryBlocks({ radius: 4, limit: 729 })
        const solid = new Set(nearby.filter((block) => block.collision !== false && !/water|lava/.test(block.name)).map((block) => `${block.position.x},${block.position.y},${block.position.z}`))
        const clearRun = ([dx, dz]: number[]): number => {
          let run = 0
          for (let step = 1; step <= 4; step++) {
            const x = here.x + dx! * step
            const z = here.z + dz! * step
            if (solid.has(`${x},${here.y + 1},${z}`) || (step === 1 && solid.has(`${x},${here.y},${z}`))) break
            run = step
          }
          return run
        }
        const directions = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]
        const open = directions.map((direction) => ({ direction, run: clearRun(direction) })).sort((a, b) => b.run - a.run)[0]!
        if (open.run < 2) return failed(startedAt, 'NO_THROW_SPACE', 'No open line of at least 2 blocks to throw into; drops would land back in pickup reach. Move to an open spot or deposit into a chest.', true, { plan: entries })
        await body.executePrimitive({ type: 'look_at', position: { x: state.position.x + open.direction[0]! * 4, y: state.position.y + 1.62, z: state.position.z + open.direction[1]! * 4 } })

        const dropped: Array<{ item: string; count: number }> = []
        const failures: Array<{ item: string; code: string }> = []
        for (const entry of entries) {
          const tossed = await body.executePrimitive({ type: 'toss', item: entry.item, count: entry.count })
          if (tossed.ok) dropped.push(entry)
          else failures.push({ item: entry.item, code: tossed.code })
        }
        const after = await body.observe()
        const evidence = { dropped, failures, refused, slotsBefore: state.inventory.length, slotsAfter: after.inventory.length }
        if (dropped.length === 0) return failed(startedAt, 'DISCARD_FAILED', `Could not drop any item (${failures.map((entry) => `${entry.item}:${entry.code}`).join(', ')})`, true, evidence)
        return ok(startedAt, `Dropped ${dropped.map((entry) => `${entry.count} ${entry.item}`).join(', ')}; slots ${state.inventory.length} -> ${after.inventory.length}`, evidence)
      }
    },
    {
      id: 'storage.deposit_excess',
      version: 2,
      category: 'storage',
      description: 'Deposit inventory above a keep-count into the nearest remembered or visible reachable same-dimension storage container (chest/barrel).',
      params: z.object({ item: z.string(), keepCount: z.number().int().nonnegative().default(0), maxContainers: z.number().int().min(1).max(20).default(8) }),
      execute: async ({ body, memory }, p) => {
        const startedAt = Date.now()
        if (!memory) return failed(startedAt, 'NO_MEMORY', 'Persistent memory is unavailable to this skill', false)
        const state = await body.observe()
        const have = state.inventory.filter((x) => x.name === p.item).reduce((sum, x) => sum + x.count, 0)
        const excess = Math.max(0, have - p.keepCount)
        if (excess === 0) return ok(startedAt, `No excess ${p.item} to deposit`, { have })
        const remembered = memory.listContainers(undefined, 200).filter((c) => c.dimension === state.dimension)
        const candidates = [...remembered, ...await visibleUnknownContainers(body, remembered, state.dimension)]
          .sort((a, b) => Math.hypot(a.position.x - state.position.x, a.position.y - state.position.y, a.position.z - state.position.z) - Math.hypot(b.position.x - state.position.x, b.position.y - state.position.y, b.position.z - state.position.z))
          .slice(0, p.maxContainers)
        for (const candidate of candidates) {
          const travel = await body.executePrimitive({ type: 'goto', position: candidate.position, tolerance: 4 })
          if (!travel.ok) continue
          const deposited = await body.executePrimitive({ type: 'deposit', container: candidate.position, item: p.item, count: excess })
          if (!deposited.ok) continue
          try { memory.upsertContainer(await body.inspectContainer(candidate.position)) } catch { /* best effort */ }
          return ok(startedAt, `Deposited ${excess} ${p.item}`, { container: candidate.id, deposited: excess })
        }
        return failed(startedAt, 'NO_REACHABLE_STORAGE', `Could not find reachable storage for ${excess} ${p.item}`, true)
      }
    }
  ]
}
