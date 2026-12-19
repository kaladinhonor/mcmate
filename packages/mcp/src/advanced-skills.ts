import { z } from 'zod'
import type { SkillDefinition } from './skills.js'
import type { Vec3, WorldEvent } from './contracts.js'
import { inventoryKeptAfterDeath } from './mcp-guards.js'
import { failed, ok } from './skill-result.js'
import { dimensionClass } from './dimension.js'
import { DEATH_POINT_FAR_BLOCKS, deathCauseGate, dropsRecovered, horizontalDistance, matchDeathInventory, recoverDropsAround, recoverFarLegacy } from './death-recovery.js'
import { botunAltindaMi, korumaAcik, tabanZemindeMi, ZEMIN_DERINLIK, zeminsizTaban, zeminYok } from './blueprint-guard.js'

// vehicles.follow_route: legs finished per route, so a later call resumes.
const routeProgress = new Map<string, number>()


const pointKey = (p: Vec3): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`

export function createAdvancedSkillPack(): SkillDefinition[] {
  return [
    {
      id: 'building.place_blueprint_resilient',
      version: 2,
      category: 'building',
      description: 'Place a blueprint while allowing Pathfinder to create temporary 1x1 scaffold/support blocks, then remove only supports observed being placed by this run.',
      params: z.object({
        placements: z.array(z.object({ item: z.string(), x: z.number(), y: z.number(), z: z.number(), face: z.string().optional() })).min(1).max(4096),
        scaffoldItems: z.array(z.string()).min(1).max(8).default(['scaffolding', 'dirt', 'cobblestone', 'netherrack']),
        cleanup: z.boolean().default(true),
        stopOnFailure: z.boolean().default(true)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const intended = new Set(p.placements.map((entry: { x: number; y: number; z: number }) => pointKey({ x: entry.x, y: entry.y, z: entry.z })))
        const temporary = new Map<string, { x: number; y: number; z: number; name: string }>()
        const failures: Array<{ index: number; code: string; message: string }> = []
        let placed = 0
        const guard = korumaAcik()
        // Gorev 11 (blueprint-guard.ts): taban katmani bosluga tasiyorsa iskele/sutunla ugrasmadan dur.
        if (guard) {
          const botPos = (await body.observe()).position
          const cells = p.placements.map((entry: { x: number; y: number; z: number }) => ({ x: Math.floor(entry.x), y: Math.floor(entry.y), z: Math.floor(entry.z) }))
          if (botPos && tabanZemindeMi(cells, botPos.y)) {
            const minY = Math.min(...cells.map((c: { y: number }) => c.y))
            const xs = cells.map((c: { x: number }) => c.x), zs = cells.map((c: { z: number }) => c.z)
            const center = { x: (Math.min(...xs) + Math.max(...xs)) / 2, y: minY - 2, z: (Math.min(...zs) + Math.max(...zs)) / 2 }
            const radius = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...zs) - Math.min(...zs)) / 2 + 3
            // Strict profilde queryBlocks yalniz gorunen bloklari dondurur (gomulu zemin "bos" gorunur); korumada
            // istemci dunyasi okunur (solidAt). Yuklenmemis hucre zemin sayilir (yanlis alarm yerine eski davranis).
            const solidAt = body.solidAt?.bind(body)
            const solid = solidAt ? undefined : new Set((await body.queryBlocks({ center, radius, visibleOnly: false, limit: 4096 }))
              .filter((b) => b.collision !== false && !/^(?:water|lava|bubble_column)$/.test(b.name))
              .map((b) => pointKey(b.position)))
            const { taban, zeminsiz } = zeminsizTaban(cells, (x, y, z) => solidAt ? solidAt({ x, y, z }) !== false : solid!.has(pointKey({ x, y, z })))
            if (zeminYok(taban.length, zeminsiz.length)) {
              return failed(startedAt, 'BLUEPRINT_NO_GROUND', `${zeminsiz.length}/${taban.length} floor cells of this part have no solid ground within ${ZEMIN_DERINLIK} blocks below (the build would hang over a drop). Do not retry here: cancel this plan origin (schematic_cancel), stand in the middle of flat open ground and fix the origin again (schematic_build part 1).`, false, { placed: 0, total: p.placements.length, floorCells: taban.length, noGround: zeminsiz.length, sample: zeminsiz.slice(0, 4) })
            }
          }
        }

        for (let index = 0; index < p.placements.length; index++) {
          const entry = p.placements[index]!
          const target = { x: entry.x, y: entry.y, z: entry.z }
          let result = await body.executePrimitive({ type: 'place', item: entry.item, position: target, face: entry.face })
          if (!result.ok) {
            const approach = await body.executePrimitive({ type: 'goto_with_scaffold', position: target, tolerance: 4.25, scaffoldItems: p.scaffoldItems })
            const created = Array.isArray(approach.evidence.placedScaffolds) ? approach.evidence.placedScaffolds : []
            for (const raw of created as Array<{ x: number; y: number; z: number; name: string }>) {
              if (!intended.has(pointKey(raw))) temporary.set(pointKey(raw), raw)
            }
            if (approach.ok) result = await body.executePrimitive({ type: 'place', item: entry.item, position: target, face: entry.face })
          }
          // Floating blocks (a roof edge, a bridge deck) have no neighbour to
          // click. Build a temporary column up from the ground, place the
          // block on top of it, and let cleanup remove the column again.
          if (!result.ok && (result.code === 'TARGET_NOT_VISIBLE' || result.code === 'NO_VALID_PLACEMENT_FACE')) {
            const inventory = (await body.observe()).inventory
            const scaffold = p.scaffoldItems.find((name: string) => name !== 'scaffolding' && inventory.some((item) => item.name === name && item.count > 0))
            if (scaffold) {
              const pending: Array<{ x: number; y: number; z: number }> = []
              let grounded = false
              for (let depth = 1; depth <= 6 && !grounded; depth++) {
                const cell = { x: target.x, y: target.y - depth, z: target.z }
                const support = await body.executePrimitive({ type: 'place', item: scaffold, position: cell })
                if (support.ok) {
                  if (!intended.has(pointKey(cell))) temporary.set(pointKey(cell), { ...cell, name: scaffold })
                  grounded = true
                } else if (support.code === 'TARGET_OCCUPIED') {
                  grounded = true
                } else {
                  pending.push(cell)
                }
              }
              // Fill the column back up towards the target.
              for (const cell of grounded ? pending.reverse() : []) {
                const fill = await body.executePrimitive({ type: 'place', item: scaffold, position: cell })
                if (!fill.ok) break
                if (!intended.has(pointKey(cell))) temporary.set(pointKey(cell), { ...cell, name: scaffold })
              }
              if (grounded) result = await body.executePrimitive({ type: 'place', item: entry.item, position: target, face: entry.face })
            }
          }
          if (result.ok) placed++
          else {
            failures.push({ index, code: result.code, message: result.message })
            if (p.stopOnFailure) break
          }
        }

        const cleanupFailures: string[] = []
        if (p.cleanup) {
          const supports = [...temporary.values()].sort((a, b) => b.y - a.y)
          for (const support of supports) {
            // Gorev 11: botun durdugu sutunu kazma (demo: destek kazilinca bot 30 blok dustu).
            if (guard) {
              const at = (await body.observe()).position
              if (at && botunAltindaMi(support, at)) { cleanupFailures.push(`${pointKey(support)}:UNDER_PLAYER_KEPT`); continue }
            }
            const nearby = await body.queryBlocks({ center: support, names: [support.name], radius: 1.5, visibleOnly: true, limit: 16 })
            if (!nearby.some((block) => pointKey(block.position) === pointKey(support))) continue
            const mined = await body.executePrimitive({ type: 'mine', position: support })
            if (!mined.ok) cleanupFailures.push(`${pointKey(support)}:${mined.code}`)
          }
        }

        const evidence = { placed, total: p.placements.length, temporarySupports: temporary.size, cleanupFailures, failures }
        return failures.length === 0
          ? ok(startedAt, `Placed ${placed} blueprint blocks with recoverable scaffolding`, evidence)
          : failed(startedAt, 'RESILIENT_BLUEPRINT_PARTIAL', `Placed ${placed}/${p.placements.length} blueprint blocks`, true, evidence)
      }
    },
    {
      id: 'survival.recover_last_death',
      version: 2,
      category: 'survival',
      description: 'Recover the last persisted death even across Overworld/Nether/End when known portal POIs provide a route, then dynamically reacquire dropped entities by id and verify real inventory pickup instead of assuming that reaching a stale drop coordinate recovered it.',
      params: z.object({
        portalTimeoutMs: z.number().int().min(2000).max(60000).default(20000),
        searchRadius: z.number().min(4).max(64).default(24),
        acceptRepeatedDeathRisk: z.boolean().default(false),
        acceptLavaRisk: z.boolean().default(false)
      }),
      execute: async ({ body, memory }, p) => {
        const startedAt = Date.now()
        if (!memory) return failed(startedAt, 'NO_MEMORY', 'Persistent memory is unavailable', false)
        const death = memory.get<WorldEvent>('survival', 'last_death')
        if (!death?.position) return failed(startedAt, 'NO_DEATH_RECORD', 'No recorded death position is available', false)
        const targetDimension = String(death.dimension ?? death.payload?.dimension ?? '')
        if (!targetDimension) return failed(startedAt, 'NO_DEATH_DIMENSION', 'Last death record has no dimension', false)

        // With keepInventory the carried items survive death: walking back to
        // the (often still dangerous) death point gains nothing.
        const deathInventory = Array.isArray(death.payload?.inventory) ? death.payload.inventory as Array<{ name: string; count: number }> : []
        const kept = inventoryKeptAfterDeath(deathInventory, (await body.observe()).inventory)
        if (kept === true) {
          return { ...ok(startedAt, 'Inventory was kept through death (keepInventory); no drops to recover, stay safe instead of returning to the death point', {
            inventoryKept: true,
            deathPosition: death.position,
            deathItems: deathInventory.length
          }), code: 'INVENTORY_KEPT' }
        }
        // Gorev 20 A29(2c): void destroys the drops, lava burns them; do not walk back (MCAI_DEATH_CAUSE_GATE=0: old).
        const gate = deathCauseGate(death.payload?.cause, p.acceptLavaRisk, startedAt, { deathPosition: death.position })
        if (gate) return gate

        // Gorev 18 A.3-2: recovery ignores the death-zone filter, but warns about the 5 minute
        // despawn and gives up on a death loop (same place 3+ times) unless explicitly accepted.
        const deathAdvice = body.deathZones?.advice(death.position, { deathAt: death.at, dimension: targetDimension })
        if (deathAdvice?.abandon && !p.acceptRepeatedDeathRisk) {
          return failed(startedAt, 'DEATH_LOOP_ABANDONED', `Died ${deathAdvice.deathsHere} times near this point recently; not walking back into it. Fix the cause first (armor, light, block the hazard) or pass acceptRepeatedDeathRisk=true`, false, { deathPosition: death.position, deathAdvice })
        }
        const adviceNote = deathAdvice && deathAdvice.warnings.length > 0 ? ` (${deathAdvice.warnings.join('; ')})` : ''

        const traversed: string[] = []
        for (let transition = 0; transition < 4; transition++) {
          const state = await body.observe()
          if (state.dimension === targetDimension || dimensionClass(state.dimension) === dimensionClass(targetDimension)) break
          const currentClass = dimensionClass(state.dimension)
          const targetClass = dimensionClass(targetDimension)
          let portalType: 'nether_portal' | 'end_portal'
          if (currentClass === 'end') portalType = 'end_portal'
          else if (currentClass === 'nether') portalType = 'nether_portal'
          else if (targetClass === 'nether') portalType = 'nether_portal'
          else portalType = 'end_portal'

          const portals = memory.listPois(portalType, 200)
            .filter((poi) => poi.dimension === state.dimension || dimensionClass(poi.dimension) === currentClass)
            .sort((a, b) => Math.hypot(a.position.x - state.position.x, a.position.y - state.position.y, a.position.z - state.position.z) - Math.hypot(b.position.x - state.position.x, b.position.y - state.position.y, b.position.z - state.position.z))
          const portal = portals[0]
          if (!portal) return failed(startedAt, 'NO_KNOWN_PORTAL', `No remembered ${portalType} in ${state.dimension}`, true, { traversed })
          const move = await body.executePrimitive({ type: 'goto', position: portal.position, tolerance: 0.5 })
          if (!move.ok) return failed(startedAt, 'PORTAL_UNREACHABLE', move.message, true, { portal, traversed })
          const before = state.dimension
          const deadline = Date.now() + p.portalTimeoutMs
          let changed = false
          while (Date.now() < deadline) {
            await body.executePrimitive({ type: 'wait', ms: 250 })
            const after = await body.observe()
            if (after.dimension !== before) {
              traversed.push(`${before}->${after.dimension}`)
              changed = true
              break
            }
          }
          if (!changed) return failed(startedAt, 'PORTAL_TIMEOUT', `Portal ${portal.id} did not change dimension`, true, { portal, traversed })
        }

        const finalState = await body.observe()
        if (dimensionClass(finalState.dimension) !== dimensionClass(targetDimension) && finalState.dimension !== targetDimension) {
          return failed(startedAt, 'DIMENSION_ROUTE_INCOMPLETE', `Could not reach death dimension ${targetDimension}`, true, { current: finalState.dimension, traversed })
        }

        // Gorev 20 A29(2d): after the portal route the death point can still be hundreds of blocks away; one
        // pathfinder goto cannot cover that (MCAI_RECOVER_FAR_LEGACY=1: old, walk anyway).
        const far = horizontalDistance(finalState.position, death.position)
        if (!recoverFarLegacy() && far > DEATH_POINT_FAR_BLOCKS) {
          return failed(startedAt, 'DEATH_POINT_FAR', `Death point is ${Math.round(far)} blocks away; navigation.travel to x=${Math.round(death.position.x)} z=${Math.round(death.position.z)} (background job) first, then call this again. Drops despawn 5 minutes after death.`, true, { distance: Math.round(far), traversed, deathPosition: death.position })
        }

        const moved = await body.executePrimitive({ type: 'goto', position: death.position, tolerance: 3 })
        if (!moved.ok) return moved
        const sweep = await recoverDropsAround(body, { searchRadius: p.searchRadius, maxItems: 128 })
        const afterRecovery = await body.observe()
        // C31: only items the bot had at death count; a block picked up on the way is not a recovery.
        const match = matchDeathInventory(deathInventory, finalState, afterRecovery)
        const recovered = dropsRecovered(sweep, match)
        const evidence = {
          traversed,
          visitedDrops: sweep.collectedTargets,
          death,
          seenDropTargets: sweep.seenDropIds.size,
          reacquires: sweep.reacquires,
          inventoryDelta: match.gain,
          matchedDeathItems: match.matched,
          unattributedGain: match.unattributedGain,
          failures: sweep.failures,
          unconfirmedDisappearances: sweep.unconfirmedDisappearances,
          ...(deathAdvice ? { deathAdvice } : {})
        }
        if (recovered > 0) {
          return ok(startedAt, `Recovered last-death area across ${traversed.length} portal transition(s) and confirmed ${recovered} recovered inventory item(s)${adviceNote}`, evidence)
        }
        if (sweep.seenDropIds.size > 0) {
          return failed(startedAt, 'DEATH_DROP_PICKUP_FAILED', `Reached the last-death area and saw ${sweep.seenDropIds.size} dropped target(s), but no inventory pickup was confirmed${adviceNote}`, true, evidence)
        }
        return failed(startedAt, 'NO_VISIBLE_DEATH_DROPS', `Reached the last-death area but no dropped items were visible and no recovery of the lost items was confirmed${match.unattributedGain > 0 ? ` (${match.unattributedGain} unrelated item(s) picked up on the way)` : ''}${adviceNote}`, !deathAdvice?.despawnLikely, evidence)
      }
    },
    {
      id: 'animals.tame',
      version: 1,
      category: 'animals',
      description: 'Tame a tracked animal using Mineflayer entityTamed confirmation rather than guessing from a fixed interaction count.',
      params: z.object({ entityId: z.number().int(), item: z.string().optional(), maxAttempts: z.number().int().min(1).max(64).default(20) }),
      execute: async ({ body }, p) => body.executePrimitive({ type: 'tame_entity', entityId: p.entityId, item: p.item, maxAttempts: p.maxAttempts })
    },
    {
      id: 'animals.utility_interaction',
      version: 2,
      category: 'animals',
      description: 'Perform a verifiable inventory-changing utility interaction such as shearing sheep (walks up, shears, picks up the dropped wool of any colour) or milking cow/goat/mooshroom (bucket).',
      params: z.object({ entityId: z.number().int(), item: z.string(), expectedItem: z.string().optional(), attempts: z.number().int().min(1).max(8).default(1) }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        // Sheep colour is random: asking for white_wool accepts any wool.
        const matches = (name: string): boolean => name === p.expectedItem || Boolean(p.expectedItem?.endsWith('_wool') && name.endsWith('_wool'))
        const count = async (): Promise<number> => (await body.observe()).inventory.filter((entry) => matches(entry.name)).reduce((sum, entry) => sum + entry.count, 0)
        const before = p.expectedItem ? await count() : undefined
        const trace: Array<Record<string, unknown>> = []
        for (let i = 0; i < p.attempts; i++) {
          const target = (await body.queryEntities({ radius: 24, visibleOnly: true, limit: 64 })).find((entity) => entity.id === p.entityId)
          trace.push({ targetDistance: target?.distance, targetWool: target?.metadata?.wool })
          if (target && target.distance > 2.6) await body.executePrimitive({ type: 'goto', position: target.position, tolerance: 1.8, timeoutMs: 6_000 })
          const equip = await body.executePrimitive({ type: 'equip', item: p.item })
          if (!equip.ok) return equip
          const interaction = await body.executePrimitive({ type: 'interact_entity', entityId: p.entityId })
          if (!interaction.ok) return interaction
          // Dropped items can only be picked up after a 10-tick delay.
          await body.executePrimitive({ type: 'wait', ms: 650 })
          if (p.expectedItem && before !== undefined && await count() > before) return ok(startedAt, `Obtained ${p.expectedItem} from entity interaction`)
          // Shearing drops the wool on the ground next to the animal.
          if (p.expectedItem && before !== undefined) {
            const at = target?.position ?? (await body.observe()).position
            const drops = (await body.queryEntities({ kinds: ['item'], radius: 8, limit: 16 }))
              .filter((drop) => matches(drop.name) && Math.hypot(drop.position.x - at.x, drop.position.z - at.z) <= 4)
              .sort((a, b) => a.distance - b.distance)
            trace.push({ interaction: interaction.code, drops: drops.map((drop) => `${drop.name}@${drop.distance.toFixed(1)}`) })
            for (const drop of drops.slice(0, 4)) {
              // A popped drop can still be bouncing (or sliding off the mob)
              // on the first try; look again where it settled and retry once.
              let position = drop.position
              for (let tryNo = 0; tryNo < 2; tryNo++) {
                const approached = await body.executePrimitive({ type: 'approach_item', position, timeoutMs: 2_500 })
                await body.executePrimitive({ type: 'wait', ms: 250 })
                trace.push({ approach: approached.code, ms: approached.endedAt - approached.startedAt, drop: position, me: (await body.observe()).position })
                if (await count() > before) return ok(startedAt, `Obtained ${p.expectedItem} from entity interaction (picked up the drop)`)
                await body.executePrimitive({ type: 'wait', ms: 400 })
                const settled = (await body.queryEntities({ kinds: ['item'], radius: 8, limit: 16 })).find((entry) => entry.id === drop.id)
                if (!settled) break
                position = settled.position
              }
            }
          }
        }
        if (p.expectedItem && before !== undefined) return failed(startedAt, 'UTILITY_NOT_CONFIRMED', `Interaction did not increase ${p.expectedItem}`, true, { trace })
        return ok(startedAt, `Completed ${p.attempts} utility interaction(s)`)
      }
    },
    {
      id: 'vehicles.follow_route',
      version: 2,
      category: 'vehicles',
      description: 'Drive an already mounted controllable vehicle through ordered waypoints with per-leg verification. Long routes are driven in bounded calls: when timeBudgetMs runs out it returns ROUTE_PROGRESS (ok) and calling again with the same waypoints (or background:true) resumes at the next unfinished leg.',
      params: z.object({
        waypoints: z.array(z.object({ x: z.number(), y: z.number(), z: z.number() })).min(1).max(256),
        tolerance: z.number().min(1).max(8).default(2.5),
        timeoutPerLegMs: z.number().int().min(1000).max(120000).default(30000),
        timeBudgetMs: z.number().int().min(3000).max(120000).default(16000)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        const key = JSON.stringify(p.waypoints)
        let completed = routeProgress.get(key) ?? 0
        if (completed >= p.waypoints.length) completed = 0
        const resumedAt = completed
        while (completed < p.waypoints.length) {
          const left = deadline - Date.now()
          if (left < 1500) {
            routeProgress.set(key, completed)
            return { ...ok(startedAt, `Drove ${completed}/${p.waypoints.length} legs; call again with the same waypoints to continue`, { completed, total: p.waypoints.length, resumedAt }), code: 'ROUTE_PROGRESS' }
          }
          const leg = await body.executePrimitive({ type: 'drive_vehicle_to', position: p.waypoints[completed], tolerance: p.tolerance, timeoutMs: Math.min(p.timeoutPerLegMs, left - 500) })
          if (!leg.ok) {
            // Out of budget mid-leg is progress, not a failure: resume this leg.
            if (/TIMEOUT/.test(leg.code) && deadline - Date.now() < 2000 && p.timeoutPerLegMs > left - 500) {
              routeProgress.set(key, completed)
              return { ...ok(startedAt, `Drove ${completed}/${p.waypoints.length} legs (leg ${completed + 1} under way); call again with the same waypoints to continue`, { completed, total: p.waypoints.length, resumedAt }), code: 'ROUTE_PROGRESS' }
            }
            routeProgress.delete(key)
            return failed(startedAt, 'VEHICLE_ROUTE_PARTIAL', `Vehicle route stopped at leg ${completed + 1}: ${leg.message}`, true, { completed, total: p.waypoints.length })
          }
          completed++
        }
        routeProgress.delete(key)
        return ok(startedAt, `Vehicle completed ${completed} route legs`, { completed, resumedAt })
      }
    }
  ]
}
