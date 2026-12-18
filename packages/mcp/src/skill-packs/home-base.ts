// building.validate_home_base and survival.recover_death_drops. Moved from skill-packs.ts (Gorev 16).
import { z } from 'zod'
import type { Vec3, BlockObservation } from '../contracts.js'
import { failed, ok } from '../skill-result.js'
import type { WorldEvent } from '../contracts.js'
import { sameDimension } from '../dimension.js'
import { DEATH_POINT_FAR_BLOCKS, deathCauseGate, dropsRecovered, horizontalDistance, matchDeathInventory, recoverDropsAround } from '../death-recovery.js'
import type { SkillDefinition } from '../skills.js'

export function createHomeBaseSkills(): SkillDefinition[] {
  return [
    {
      id: 'building.validate_home_base',
      version: 1,
      category: 'building',
      description: 'Operationally validate a remembered or explicit home base: required bed/storage/crafting/furnace components, a pathable entrance, reachable workstations, two-high wall coverage in four cardinal directions, a local roof, real interior block-light, and absence of visible hostiles inside the checked radius. Updates the home POI with the validation report on success.',
      params: z.object({
        x: z.number().optional(),
        y: z.number().optional(),
        z: z.number().optional(),
        radius: z.number().min(5).max(16).default(10)
      }),
      execute: async ({ body, memory, world }, p) => {
        const startedAt = Date.now()
        const coordinateCount = [p.x, p.y, p.z].filter((value) => typeof value === 'number').length
        if (coordinateCount !== 0 && coordinateCount !== 3) {
          return failed(startedAt, 'INVALID_HOME_COORDINATES', 'Provide either all of x/y/z or none of them', false)
        }

        const initial = await body.observe()
        const rememberedHomes = memory
          ? memory.listPois('home', 100)
            .filter((poi) => poi.dimension === initial.dimension)
            .sort((a, b) => Math.hypot(a.position.x - initial.position.x, a.position.y - initial.position.y, a.position.z - initial.position.z) - Math.hypot(b.position.x - initial.position.x, b.position.y - initial.position.y, b.position.z - initial.position.z))
          : []
        const rememberedHome = rememberedHomes[0]
        const inferredFrom = rememberedHome?.metadata?.inferredFrom as Record<string, Vec3> | undefined
        const inferredPoints = inferredFrom
          ? ['bed', 'storage', 'crafting', 'furnace'].map((key) => inferredFrom[key]).filter((point): point is Vec3 => Boolean(point && Number.isFinite(point.x) && Number.isFinite(point.y) && Number.isFinite(point.z)))
          : []
        const rememberedInteriorAnchor = inferredPoints.length >= 3
          ? {
              x: inferredPoints.reduce((sum, point) => sum + point.x + 0.5, 0) / inferredPoints.length,
              y: Math.max(...inferredPoints.map((point) => point.y)),
              z: inferredPoints.reduce((sum, point) => sum + point.z + 0.5, 0) / inferredPoints.length
            }
          : rememberedHome?.position
        const anchor: Vec3 | undefined = coordinateCount === 3
          ? { x: p.x!, y: p.y!, z: p.z! }
          : rememberedInteriorAnchor
        if (!anchor) {
          return failed(startedAt, 'NO_HOME_POI', 'No remembered home is available; provide explicit x/y/z or establish a base signature first', true)
        }

        const approach = await body.executePrimitive({ type: 'goto', position: anchor, tolerance: 1.25, timeoutMs: 7000 })
        if (!approach.ok) return failed(startedAt, 'HOME_UNREACHABLE', `Could not reach the home interior: ${approach.message}`, true, { anchor, primitiveCode: approach.code })

        let interior = await body.observe()
        const discoveredFeatures = new Map<string, BlockObservation>()
        const scanVisibleFeatures = async (): Promise<void> => {
          for (const block of await body.queryBlocks({ radius: p.radius, visibleOnly: true, limit: 1024 })) {
            discoveredFeatures.set(`${block.position.x},${block.position.y},${block.position.z}`, block)
          }
        }
        await scanVisibleFeatures()
        // A workstation can be occluded by another block from one interior
        // viewpoint. Inspect from a few small, pathable offsets rather than
        // treating "not visible from here" as "does not exist" or querying
        // through walls.
        for (const offset of [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }]) {
          const viewpoint = { x: anchor.x + offset.x, y: anchor.y, z: anchor.z + offset.z }
          const moved = await body.executePrimitive({ type: 'goto', position: viewpoint, tolerance: 0.65, timeoutMs: 1800 })
          if (!moved.ok) continue
          await scanVisibleFeatures()
        }
        const recenteredAfterScan = await body.executePrimitive({ type: 'goto', position: anchor, tolerance: 0.75, timeoutMs: 3500 })
        if (!recenteredAfterScan.ok) {
          return failed(startedAt, 'HOME_SCAN_RETURN_FAILED', `Interior scan completed but could not return to the validation anchor: ${recenteredAfterScan.message}`, true, { anchor })
        }
        interior = await body.observe()
        const featureBlocks = [...discoveredFeatures.values()]
        const horizontalDistance = (position: Vec3): number => Math.hypot(position.x + 0.5 - interior.position.x, position.z + 0.5 - interior.position.z)
        const nearest = (predicate: (name: string) => boolean) => featureBlocks
          .filter((block) => predicate(block.name) && horizontalDistance(block.position) <= p.radius)
          .sort((a, b) => a.distance - b.distance)[0]

        const bed = nearest((name) => /_bed$/.test(name))
        const storage = nearest((name) => ['chest', 'trapped_chest', 'barrel', 'ender_chest'].includes(name))
        const crafting = nearest((name) => name === 'crafting_table')
        const furnace = nearest((name) => ['furnace', 'blast_furnace', 'smoker'].includes(name))
        const visibleDoor = nearest((name) => /_door$/.test(name))
        const missingComponents = [
          !bed ? 'bed' : undefined,
          !storage ? 'storage' : undefined,
          !crafting ? 'crafting' : undefined,
          !furnace ? 'furnace' : undefined
        ].filter((name): name is string => Boolean(name))

        const rememberedEntrance = memory?.listPois('home_entrance', 100)
          .filter((poi) => poi.dimension === interior.dimension)
          .sort((a, b) => Math.hypot(a.position.x - anchor.x, a.position.y - anchor.y, a.position.z - anchor.z) - Math.hypot(b.position.x - anchor.x, b.position.y - anchor.y, b.position.z - anchor.z))[0]
        const entrancePosition = rememberedEntrance?.position ?? visibleDoor?.position

        const accessibility: Record<string, boolean> = { storage: false, crafting: false, furnace: false }
        for (const [name, block] of [['storage', storage], ['crafting', crafting], ['furnace', furnace]] as const) {
          if (!block) continue
          const moved = await body.executePrimitive({
            type: 'goto',
            position: { x: block.position.x + 0.5, y: block.position.y + 1, z: block.position.z + 0.5 },
            tolerance: 3.25,
            timeoutMs: 4000
          })
          accessibility[name] = moved.ok
        }

        let entranceReachable = false
        if (entrancePosition) {
          const moved = await body.executePrimitive({
            type: 'goto',
            position: { x: entrancePosition.x + 0.5, y: entrancePosition.y, z: entrancePosition.z + 0.5 },
            tolerance: 1.8,
            timeoutMs: 5000
          })
          entranceReachable = moved.ok
        }

        const returned = await body.executePrimitive({ type: 'goto', position: anchor, tolerance: 0.75, timeoutMs: 6000 })
        if (!returned.ok) {
          return failed(startedAt, 'HOME_RETURN_FAILED', `Base components were inspected but the agent could not return to the interior anchor: ${returned.message}`, true, {
            anchor,
            accessibility,
            entranceReachable
          })
        }

        interior = await body.observe()
        const structuralBlocks = await body.queryBlocks({ radius: p.radius, visibleOnly: true, limit: 1024 })
        // Structural geometry is evaluated around the declared/derived home
        // anchor, not the exact sub-block position Pathfinder happened to stop
        // at within its physical goal tolerance.
        const interiorY = Math.floor(anchor.y + 0.05)
        const px = anchor.x
        const pz = anchor.z
        const insignificant = /(?:torch|lantern|carpet|pressure_plate|button|lever|rail|redstone|flower|grass|sapling|sign|banner)$/
        const barriers = structuralBlocks.filter((block) => !insignificant.test(block.name))
        const wallLayer = (dx: number, dz: number, y: number): boolean => barriers.some((block) => {
          if (block.position.y !== y) return false
          const bx = block.position.x + 0.5 - px
          const bz = block.position.z + 0.5 - pz
          const forward = bx * dx + bz * dz
          const lateral = Math.abs(bx * dz - bz * dx)
          return forward >= 0.8 && forward <= p.radius && lateral <= 1.35
        })
        const wallCoverage = {
          north: wallLayer(0, -1, interiorY) && wallLayer(0, -1, interiorY + 1),
          south: wallLayer(0, 1, interiorY) && wallLayer(0, 1, interiorY + 1),
          east: wallLayer(1, 0, interiorY) && wallLayer(1, 0, interiorY + 1),
          west: wallLayer(-1, 0, interiorY) && wallLayer(-1, 0, interiorY + 1)
        }
        const roof = barriers
          .filter((block) => block.position.y >= interiorY + 2 && block.position.y <= interiorY + 5)
          .map((block) => ({ block, horizontal: Math.hypot(block.position.x + 0.5 - px, block.position.z + 0.5 - pz) }))
          .filter((entry) => entry.horizontal <= 0.65)
          .sort((a, b) => a.block.position.y - b.block.position.y)[0]?.block
        const visibleHostiles = await body.queryEntities({ radius: Math.min(16, p.radius), visibleOnly: true, hostileOnly: true, limit: 32 })
        const lightingSafe = Number(interior.blockLight ?? 0) > 0
        const wallsClosed = Object.values(wallCoverage).every(Boolean)
        const workstationsAccessible = Object.values(accessibility).every(Boolean)
        const report = {
          anchor,
          components: {
            bed: bed?.position,
            storage: storage?.position,
            crafting: crafting?.position,
            furnace: furnace?.position
          },
          missingComponents,
          accessibility,
          workstationsAccessible,
          entrance: entrancePosition,
          entranceReachable,
          wallCoverage,
          wallsClosed,
          roof: roof?.position,
          roofed: Boolean(roof),
          blockLight: interior.blockLight ?? 0,
          skyLight: interior.skyLight ?? 0,
          lightingSafe,
          visibleHostilesInside: visibleHostiles.map((entity) => ({ id: entity.id, name: entity.name, distance: entity.distance })),
          hostileFree: visibleHostiles.length === 0
        }
        const safe = missingComponents.length === 0 && workstationsAccessible && entranceReachable && wallsClosed && Boolean(roof) && lightingSafe && visibleHostiles.length === 0
        if (!safe) {
          return failed(startedAt, 'BASE_VALIDATION_FAILED', 'Home base failed one or more operational/safety checks', true, report)
        }

        const at = Date.now()
        // Reuse the home the world model already inferred for this base
        // instead of adding a second POI for the same place.
        const existingHome = rememberedHome ?? world.pointsOfInterest('home')
          .filter((poi) => poi.dimension === interior.dimension && Math.hypot(poi.position.x - anchor.x, poi.position.y - anchor.y, poi.position.z - anchor.z) <= p.radius)
          .sort((a, b) => Math.hypot(a.position.x - anchor.x, a.position.z - anchor.z) - Math.hypot(b.position.x - anchor.x, b.position.z - anchor.z))[0]
        const homeId = existingHome?.id ?? `home:validated:${interior.dimension}:${Math.floor(anchor.x)},${Math.floor(anchor.y)},${Math.floor(anchor.z)}`
        const validatedHome = {
          id: homeId,
          type: 'home',
          name: existingHome?.name ?? 'validated_home_base',
          dimension: interior.dimension,
          position: anchor,
          confidence: 1,
          discoveredAt: existingHome?.discoveredAt ?? at,
          lastConfirmedAt: at,
          metadata: {
            ...(existingHome?.metadata ?? {}),
            validatedAt: at,
            validation: report
          }
        }
        world.upsertPoi(validatedHome)
        memory?.upsertPoi(validatedHome)
        if (entrancePosition && !rememberedEntrance) {
          const entrancePoi = {
            id: `home_entrance:${interior.dimension}:${Math.floor(entrancePosition.x)},${Math.floor(entrancePosition.y)},${Math.floor(entrancePosition.z)}`,
            type: 'home_entrance',
            name: visibleDoor?.name ?? 'validated_home_entrance',
            dimension: interior.dimension,
            position: entrancePosition,
            confidence: 1,
            discoveredAt: at,
            lastConfirmedAt: at,
            metadata: { homeId }
          }
          world.upsertPoi(entrancePoi)
          memory?.upsertPoi(entrancePoi)
        }
        return ok(startedAt, 'Home base passed component, access, enclosure, roof, lighting and hostile-safety checks', { safe: true, ...report })
      }
    },
    {
      id: 'survival.recover_death_drops',
      version: 2,
      category: 'survival',
      description: 'Return to a recorded death position in the current dimension, dynamically reacquire visible dropped entities by id while chasing them, and verify actual inventory pickup instead of assuming that reaching an old drop coordinate recovered it.',
      params: z.object({
        x: z.number(), y: z.number(), z: z.number(),
        dimension: z.string(),
        searchRadius: z.number().min(4).max(64).default(24),
        maxItems: z.number().int().min(1).max(256).default(128),
        acceptRepeatedDeathRisk: z.boolean().default(false),
        acceptLavaRisk: z.boolean().default(false)
      }),
      execute: async ({ body, memory }, p) => {
        const startedAt = Date.now()
        const state = await body.observe()
        // Gorev 20 A29(2a): mineflayer reports "overworld", a saved record may say "minecraft:overworld".
        if (!sameDimension(state.dimension, p.dimension)) {
          return failed(startedAt, 'WRONG_DIMENSION', `Death was in ${p.dimension}, currently in ${state.dimension}; portal/dimension planning is required`, true)
        }
        // Gorev 20 A29(2c) + C31: the persisted death at this point (if any) gives the cause and the lost items.
        const lastDeath = memory?.get<WorldEvent>('survival', 'last_death')
        const death = lastDeath?.position && horizontalDistance(lastDeath.position, p) <= 16
          && sameDimension(String(lastDeath.dimension ?? lastDeath.payload?.dimension ?? p.dimension), p.dimension) ? lastDeath : undefined
        const gate = deathCauseGate(death?.payload?.cause, p.acceptLavaRisk, startedAt, { deathPosition: { x: p.x, y: p.y, z: p.z } })
        if (gate) return gate
        const deathInventory = Array.isArray(death?.payload?.inventory) ? death!.payload.inventory as Array<{ name: string; count: number }> : undefined
        // Respawn is usually far from the death point; one pathfinder call
        // cannot cover that. Say so and how to get there instead of PATH_*.
        const far = Math.hypot(state.position.x - p.x, state.position.z - p.z)
        if (far > DEATH_POINT_FAR_BLOCKS) {
          return failed(startedAt, 'DEATH_POINT_FAR', `Death point is ${Math.round(far)} blocks away; navigation.travel to x=${Math.round(p.x)} z=${Math.round(p.z)} (background job) first, then call this again. Drops despawn 5 minutes after death.`, true, { distance: Math.round(far) })
        }
        // Gorev 18 A.3-2: no death-zone filter here, only the despawn/death-loop advice.
        const deathAdvice = body.deathZones?.advice({ x: p.x, y: p.y, z: p.z }, { dimension: p.dimension })
        if (deathAdvice?.abandon && !p.acceptRepeatedDeathRisk) {
          return failed(startedAt, 'DEATH_LOOP_ABANDONED', `Died ${deathAdvice.deathsHere} times near this point recently; not walking back into it. Fix the cause first (armor, light, block the hazard) or pass acceptRepeatedDeathRisk=true`, false, { deathAdvice })
        }
        const adviceNote = deathAdvice && deathAdvice.warnings.length > 0 ? ` (${deathAdvice.warnings.join('; ')})` : ''
        const moved = await body.executePrimitive({ type: 'goto', position: { x: p.x, y: p.y, z: p.z }, tolerance: 3 })
        if (!moved.ok) return moved
        const sweep = await recoverDropsAround(body, { searchRadius: p.searchRadius, maxItems: p.maxItems })
        const afterRecovery = await body.observe()
        const match = matchDeathInventory(deathInventory, state, afterRecovery)
        const recovered = dropsRecovered(sweep, match)
        const evidence = {
          collectedTargets: sweep.collectedTargets,
          seenDropTargets: sweep.seenDropIds.size,
          reacquires: sweep.reacquires,
          inventoryDelta: match.gain,
          matchedDeathItems: match.matched,
          unattributedGain: match.unattributedGain,
          failures: sweep.failures,
          unconfirmedDisappearances: sweep.unconfirmedDisappearances,
          ...(deathAdvice ? { deathAdvice } : {})
        }
        if (recovered > 0) return ok(startedAt, `Death-area sweep confirmed ${recovered} recovered inventory item(s)${adviceNote}`, evidence)
        if (sweep.seenDropIds.size > 0) return failed(startedAt, 'DEATH_DROP_PICKUP_FAILED', `Saw ${sweep.seenDropIds.size} dropped target(s) at the death area but no inventory pickup was confirmed${adviceNote}`, true, evidence)
        return failed(startedAt, 'NO_VISIBLE_DEATH_DROPS', `Reached the death area but no dropped items were visible and no recovery of the lost items was confirmed${match.unattributedGain > 0 ? ` (${match.unattributedGain} unrelated item(s) picked up on the way)` : ''}${adviceNote}`, !deathAdvice?.despawnLikely, evidence)
      }
    }
  ]
}
