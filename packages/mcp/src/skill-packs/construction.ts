// farming.create_field, building.light_area and building.nether_portal. Moved from skill-packs.ts (Gorev 16).
import { z } from 'zod'
import type { Vec3 } from '../contracts.js'
import { failed, ok } from '../skill-result.js'
import { replantCrop } from './shared.js'
import type { SkillDefinition } from '../skills.js'

/**
 * Gorev 20 A29(2b): POI of a portal the agent built. Type 'nether_portal' like the world model's discovery (same id),
 * so recover_last_death (listPois('nether_portal')) finds it before the portal is observed again.
 */
export function builtPortalPoi(dimension: string, position: Vec3, axis: string, at: number) {
  return { id: `nether_portal:${dimension}:${position.x},${position.y},${position.z}`, type: 'nether_portal', name: 'nether_portal', dimension, position, confidence: 1, discoveredAt: at, lastConfirmedAt: at, metadata: { builtBy: 'agent', axis } }
}

export function createConstructionSkills(): SkillDefinition[] {
  return [
    {
      id: 'farming.create_field',
      version: 1,
      category: 'farming',
      description: 'Start a crop field the survival way: find visible water (or pour a carried water_bucket into a dug hole), till grass/dirt within 4 blocks of it with a hoe and plant seeds (wheat_seeds, carrot, potato, beetroot_seeds). Verifies farmland and the planted crop per cell. Crops need light 9+ to grow: add torches if it is dark.',
      params: z.object({
        seed: z.enum(['wheat_seeds', 'carrot', 'potato', 'beetroot_seeds']).default('wheat_seeds'),
        maxPlots: z.number().int().min(1).max(48).default(12),
        radius: z.number().min(4).max(16).default(10)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + 16_000
        let state = await body.observe()
        const hoe = state.inventory.find((item) => /_hoe$/.test(item.name))?.name
        if (!hoe) return failed(startedAt, 'NO_HOE', 'A hoe is needed to till: craft wooden_hoe (2 planks + 2 sticks on a crafting table)', true)
        const seedCount = () => state.inventory.filter((item) => item.name === p.seed).reduce((sum, item) => sum + item.count, 0)
        if (seedCount() === 0) return failed(startedAt, 'NO_SEEDS', `No ${p.seed} carried${p.seed === 'wheat_seeds' ? ': break short_grass to get wheat_seeds' : ''}`, true)
        const cellKey = (v: Vec3) => `${v.x},${v.y},${v.z}`
        const blockAtCell = async (cell: Vec3) => (await body.queryBlocks({ center: cell, radius: 1, visibleOnly: false, limit: 32 }))
          .find((block) => block.position.x === cell.x && block.position.y === cell.y && block.position.z === cell.z)
        let water = (await body.queryBlocks({ names: ['water'], radius: p.radius, visibleOnly: true, limit: 64 }))
          .filter((block) => Math.abs(block.position.y - Math.floor(state.position.y) + 1) <= 2)
        let pond: Vec3 | undefined
        const pondTries: string[] = []
        if (water.length === 0 && state.inventory.some((item) => item.name === 'water_bucket')) {
          // Dig one block of the ground two blocks ahead and pour the bucket in.
          const here = { x: Math.floor(state.position.x), y: Math.floor(state.position.y + 0.2) - 1, z: Math.floor(state.position.z) }
          for (const [dx, dz] of [[2, 0], [-2, 0], [0, 2], [0, -2]]) {
            const cell = { x: here.x + dx!, y: here.y, z: here.z + dz! }
            const block = await blockAtCell(cell)
            if (!block || !/^(?:grass_block|dirt|coarse_dirt|podzol|rooted_dirt)$/.test(block.name)) { pondTries.push(`${cell.x},${cell.z}:${block?.name}`); continue }
            const dug = await body.executePrimitive({ type: 'mine', position: cell, collectDrops: false })
            if (!dug.ok) { pondTries.push(`${cell.x},${cell.z}:dig ${dug.code}`); continue }
            // Buckets are used by aiming, not by clicking a block face.
            const poured = await body.executePrimitive({ type: 'hold_use_at_block', item: 'water_bucket', position: { x: cell.x, y: cell.y - 1, z: cell.z }, durationMs: 100 })
            await body.executePrimitive({ type: 'wait', ms: 300 })
            const now = (await body.queryBlocks({ names: ['water'], center: cell, radius: 1, visibleOnly: false, limit: 8 }))
              .find((block) => block.position.x === cell.x && block.position.y === cell.y && block.position.z === cell.z)
            // An emptied bucket proves the water went down even when the
            // fresh source is not yet reported by perception.
            const emptied = (await body.observe()).inventory.some((item) => item.name === 'bucket')
            if (poured.ok && (now || emptied)) {
              pond = cell
              water = [now ?? { name: 'water', position: cell, distance: 2, visible: true } as unknown as typeof water[number]]
              break
            }
            pondTries.push(`${cell.x},${cell.z}:pour ${poured.code}`)
          }
        }
        if (water.length === 0) return failed(startedAt, 'NO_WATER_NEARBY', 'No visible water within range: stand near a river/lake or carry a water_bucket', true, { pondTries })
        // Farmland stays hydrated within 4 blocks horizontally of water at
        // the same level (or one above).
        const soil = (await body.queryBlocks({ names: ['grass_block', 'dirt', 'dirt_path'], radius: p.radius, visibleOnly: true, limit: 1024 }))
          .filter((block) => water.some((w) => Math.abs(w.position.x - block.position.x) <= 4 && Math.abs(w.position.z - block.position.z) <= 4 && (w.position.y === block.position.y || w.position.y === block.position.y + 1)))
        const occupied = new Set((await body.queryBlocks({ radius: p.radius + 1, visibleOnly: false, limit: 2048 }))
          .filter((block) => !/^(?:air|cave_air|short_grass|tall_grass|fern|large_fern|dandelion|poppy|leaf_litter|wildflowers|bush|short_dry_grass)$/.test(block.name))
          .map((block) => cellKey(block.position)))
        const plots = soil.filter((block) => !occupied.has(cellKey({ ...block.position, y: block.position.y + 1 })))
          .sort((a, b) => a.distance - b.distance)
          .slice(0, p.maxPlots)
        if (plots.length === 0) return failed(startedAt, 'NO_TILLABLE_SOIL', 'No grass/dirt with open sky above within 4 blocks of the water', true, { water: water[0]!.position })
        let tilled = 0
        let planted = 0
        const failures: Array<{ at: Vec3; code: string }> = []
        for (const plot of plots) {
          if (signal?.aborted || Date.now() > deadline) break
          state = await body.observe()
          if (seedCount() === 0) break
          const above = { x: plot.position.x, y: plot.position.y + 1, z: plot.position.z }
          if (Math.hypot(plot.position.x + 0.5 - state.position.x, plot.position.z + 0.5 - state.position.z) > 3.5) {
            await body.executePrimitive({ type: 'goto', position: above, tolerance: 2.5, timeoutMs: 4_000 })
          }
          const cover = await blockAtCell(above)
          if (cover && cover.name !== 'air') await body.executePrimitive({ type: 'mine', position: above, collectDrops: true })
          const till = await body.executePrimitive({ type: 'use_item_on_block', item: hoe, position: plot.position, face: { x: 0, y: 1, z: 0 } })
          if (!till.ok || till.evidence.targetAfter !== 'farmland') { failures.push({ at: plot.position, code: till.ok ? `NOT_TILLED:${String(till.evidence.targetAfter)}` : till.code }); continue }
          tilled++
          const sown = await replantCrop(body, p.seed, above)
          if (sown.ok) planted++
          else failures.push({ at: above, code: `PLANT:${sown.code}` })
        }
        if (planted === 0) {
          const dark = (state.skyLight ?? 15) < 8 && (state.blockLight ?? 0) < 8
          return failed(startedAt, 'FIELD_NOT_PLANTED', `Tilled ${tilled} plots but planted none${tilled > 0 ? ': crops only take with light 8+ or open sky, place torches next to the farmland' : ''}`, true, { tilled, dark, failures: failures.slice(0, 5) })
        }
        return ok(startedAt, `Tilled ${tilled} and planted ${planted} ${p.seed} next to water`, { tilled, planted, water: water[0]!.position, pond, failures: failures.slice(0, 5) })
      }
    },
    {
      id: 'building.light_area',
      version: 1,
      category: 'building',
      description: 'Light up the visible ground around the player so hostile mobs cannot spawn there (they need block light 0): places torches on the ground until every visible walkable block within radius is within maxGap blocks (walking distance) of a light source. Use around a base, farm or mine entrance. Needs torches.',
      params: z.object({
        radius: z.number().min(4).max(24).default(12),
        maxTorches: z.number().int().min(1).max(32).default(10),
        maxGap: z.number().int().min(4).max(12).default(10)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + 16_000
        let state = await body.observe()
        const torches = () => state.inventory.filter((item) => item.name === 'torch').reduce((sum, item) => sum + item.count, 0)
        if (torches() === 0) return failed(startedAt, 'NO_TORCHES', 'No torches carried: craft torch from coal/charcoal + stick', true)
        const cellKey = (v: Vec3) => `${v.x},${v.y},${v.z}`
        const origin = { x: Math.floor(state.position.x), y: Math.floor(state.position.y + 0.2), z: Math.floor(state.position.z) }
        const blocks = await body.queryBlocks({ center: origin, radius: p.radius, visibleOnly: true, limit: 2048 })
        const solid = new Set(blocks.filter((block) => !/^(?:air|cave_air|water|lava)$/.test(block.name) && !/torch|lantern|flower|grass$|fern|sapling|carpet|rail|leaf_litter|wildflowers|snow$|bush/.test(block.name)).map((block) => cellKey(block.position)))
        const lights: Vec3[] = blocks.filter((block) => /torch|lantern|glowstone|sea_lantern|shroomlight|jack_o_lantern|campfire|froglight|lava|end_rod|redstone_lamp/.test(block.name)).map((block) => block.position)
        // Walkable ground: a solid block with two free cells above it.
        const ground = blocks.filter((block) => solid.has(cellKey(block.position))
          && !solid.has(cellKey({ ...block.position, y: block.position.y + 1 }))
          && !solid.has(cellKey({ ...block.position, y: block.position.y + 2 }))
          && !/leaves|glass|slab|stairs|fence|wall|farmland|water|lava|ice|bed$|chest|furnace|table/.test(block.name)
          && Math.abs(block.position.y - origin.y) <= 6)
          .map((block) => ({ x: block.position.x, y: block.position.y + 1, z: block.position.z }))
        const gap = (cell: Vec3): number => lights.reduce((best, light) => Math.min(best, Math.abs(light.x - cell.x) + Math.abs(light.y - cell.y) + Math.abs(light.z - cell.z)), 99)
        const placed: Vec3[] = []
        const failures: Array<{ at: Vec3; code: string }> = []
        const skip = new Set<string>()
        while (placed.length < p.maxTorches && Date.now() < deadline && !signal?.aborted) {
          state = await body.observe()
          if (torches() === 0) break
          const here = state.position
          const dark = ground.filter((cell) => !skip.has(cellKey(cell)) && gap(cell) > p.maxGap)
            .sort((a, b) => Math.hypot(a.x - here.x, a.z - here.z) - Math.hypot(b.x - here.x, b.z - here.z))
          const target = dark[0]
          if (!target) break
          skip.add(cellKey(target))
          if (Math.hypot(target.x + 0.5 - here.x, target.z + 0.5 - here.z) > 3.5) {
            await body.executePrimitive({ type: 'goto', position: target, tolerance: 2.5, timeoutMs: 5_000 })
          }
          const torch = await body.executePrimitive({ type: 'place', item: 'torch', position: target, face: 'up' })
          if (!torch.ok) { failures.push({ at: target, code: torch.code }); continue }
          placed.push(target)
          lights.push(target)
        }
        const stillDark = ground.filter((cell) => gap(cell) > p.maxGap).length
        if (placed.length === 0 && stillDark > 0) return failed(startedAt, 'LIGHTING_FAILED', `No torch could be placed; ${stillDark} visible ground cells stay dark`, true, { failures: failures.slice(0, 5) })
        const result = ok(startedAt, stillDark === 0 ? `Area lit: placed ${placed.length} torches` : `Placed ${placed.length} torches; ${stillDark} visible ground cells still dark (call again or bring more torches)`, { placed, stillDark, groundCells: ground.length, failures: failures.slice(0, 5) })
        return stillDark === 0 ? result : { ...result, code: 'LIGHTING_PROGRESS' }
      }
    },
    {
      id: 'building.nether_portal',
      version: 1,
      category: 'building',
      description: 'Build and light a Nether portal on flat open ground in front of the player: 10 obsidian (4 corners may be any solid block such as cobblestone) and flint_and_steel (or fire_charge). Verifies the portal blocks appeared and records a nether_portal POI. Then use navigation.enter_portal.',
      params: z.object({}),
      execute: async ({ body, world, memory, signal }) => {
        const startedAt = Date.now()
        const state = await body.observe()
        const countOf = (name: string) => state.inventory.filter((item) => item.name === name).reduce((sum, item) => sum + item.count, 0)
        const obsidian = countOf('obsidian')
        const igniter = ['flint_and_steel', 'fire_charge'].find((name) => countOf(name) > 0)
        const fillers = ['cobblestone', 'cobbled_deepslate', 'stone', 'dirt', 'netherrack', 'blackstone', 'deepslate', 'andesite', 'diorite', 'granite', 'oak_planks', 'spruce_planks', 'birch_planks']
        const filler = fillers.find((name) => countOf(name) >= 4)
        const cornerItem = obsidian >= 14 ? 'obsidian' : filler
        if (obsidian < 10) return failed(startedAt, 'NOT_ENOUGH_OBSIDIAN', `Portal frame needs 10 obsidian, have ${obsidian} (mine it with a diamond pickaxe; water on lava makes obsidian)`, true, { obsidian })
        if (!cornerItem) return failed(startedAt, 'NO_CORNER_BLOCKS', 'Need 4 more obsidian or 4 solid filler blocks (cobblestone...) for the frame corners', true)
        if (!igniter) return failed(startedAt, 'NO_IGNITER', 'Need flint_and_steel (iron_ingot + flint) or a fire_charge to light the portal', true)
        const feet = { x: Math.floor(state.position.x), y: Math.floor(state.position.y + 0.2), z: Math.floor(state.position.z) }
        const yaw = typeof state.yaw === 'number' ? state.yaw : 0
        const forwardDirs = [
          { x: Math.round(-Math.sin(yaw)), z: Math.round(-Math.cos(yaw)) },
          { x: 0, z: -1 }, { x: 1, z: 0 }, { x: 0, z: 1 }, { x: -1, z: 0 }
        ].filter((d) => Math.abs(d.x) + Math.abs(d.z) === 1)
        const passable = (name?: string) => !name || /^(?:air|cave_air|short_grass|tall_grass|fern|leaf_litter|wildflowers|dandelion|poppy|snow)$/.test(name)
        const blockAtCell = async (cell: Vec3) => (await body.queryBlocks({ center: cell, radius: 1, visibleOnly: false, limit: 32 }))
          .find((block) => block.position.x === cell.x && block.position.y === cell.y && block.position.z === cell.z)
        let layout: { cells: Array<{ at: Vec3; item: string }>; interior: Vec3[]; axis: 'x' | 'z'; base: Vec3; dir: { x: number; z: number } } | undefined
        const blockers: string[] = []
        for (const dir of forwardDirs) {
          const side = { x: -dir.z, z: dir.x }
          const base = { x: feet.x + dir.x * 3, y: feet.y, z: feet.z + dir.z * 3 }
          const at = (c: number, r: number): Vec3 => ({ x: base.x + side.x * c, y: base.y + r, z: base.z + side.z * c })
          const cells: Array<{ at: Vec3; item: string }> = []
          for (const c of [-1, 0, 1, 2]) cells.push({ at: at(c, 0), item: c === -1 || c === 2 ? cornerItem : 'obsidian' })
          for (const r of [1, 2, 3]) for (const c of [-1, 2]) cells.push({ at: at(c, r), item: 'obsidian' })
          for (const c of [-1, 2]) cells.push({ at: at(c, 4), item: cornerItem })
          for (const c of [0, 1]) cells.push({ at: at(c, 4), item: 'obsidian' })
          const interior = [0, 1].flatMap((c) => [1, 2, 3].map((r) => at(c, r)))
          let clear = true
          for (const cell of [...cells.map((entry) => entry.at), ...interior]) {
            const name = (await blockAtCell(cell))?.name
            if (!passable(name)) { clear = false; blockers.push(`${name}@${cell.x},${cell.y},${cell.z}`); break }
          }
          for (const c of [-1, 0, 1, 2]) {
            if (!clear) break
            const under = await blockAtCell({ ...at(c, 0), y: base.y - 1 })
            if (!under || passable(under.name)) { clear = false; blockers.push(`no ground under ${at(c, 0).x},${at(c, 0).z}`); break }
          }
          if (clear) { layout = { cells, interior, axis: side.x !== 0 ? 'x' : 'z', base, dir }; break }
        }
        if (!layout) return failed(startedAt, 'PORTAL_SITE_BLOCKED', 'No clear flat 4x5 spot three blocks in front of the player in any direction; move to open flat ground', true, { blockers })
        const placed: Vec3[] = []
        for (const cell of layout.cells) {
          if (signal?.aborted) return failed(startedAt, 'ACTION_CANCELLED', 'Portal build cancelled', false, { placed })
          let result = await body.executePrimitive({ type: 'place', item: cell.item, position: cell.at })
          if (!result.ok && ['TARGET_NOT_VISIBLE', 'NO_VALID_PLACEMENT_FACE', 'TARGET_OCCUPIED_BY_SELF'].includes(result.code)) {
            // Step in front of this frame column (two blocks out) and retry.
            const stand = { x: cell.at.x - layout.dir.x * 2 + 0.5, y: feet.y, z: cell.at.z - layout.dir.z * 2 + 0.5 }
            await body.executePrimitive({ type: 'goto', position: stand, tolerance: 0.4, timeoutMs: 3_000 })
            result = await body.executePrimitive({ type: 'place', item: cell.item, position: cell.at })
          }
          if (!result.ok && result.code !== 'TARGET_OCCUPIED') return failed(startedAt, 'PORTAL_FRAME_FAILED', `${cell.item} could not be placed at ${cell.at.x},${cell.at.y},${cell.at.z}: ${result.message}`, true, { placed, primitiveCode: result.code })
          placed.push(cell.at)
        }
        const bottom = layout.cells[1]!.at
        const lit = await body.executePrimitive({ type: 'use_item_on_block', item: igniter, position: bottom, face: { x: 0, y: 1, z: 0 } })
        await body.executePrimitive({ type: 'wait', ms: 600 })
        const inside = await blockAtCell(layout.interior[0]!)
        if (!lit.ok || inside?.name !== 'nether_portal') return failed(startedAt, 'PORTAL_NOT_LIT', `Frame built but the portal did not light (${lit.ok ? `inside is ${inside?.name}` : lit.message})`, true, { placed: placed.length, frameBase: layout.base })
        const nowAt = Date.now()
        const poi = builtPortalPoi(state.dimension, layout.interior[0]!, layout.axis, nowAt)
        world.upsertPoi(poi)
        memory?.upsertPoi(poi)
        return ok(startedAt, 'Built and lit a Nether portal', { portal: layout.interior[0], frameBlocks: placed.length, axis: layout.axis })
      }
    }
  ]
}
