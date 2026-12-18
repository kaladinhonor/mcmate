// survival.build_emergency_shelter. Moved from skill-packs.ts (Gorev 16).
import { z } from 'zod'
import type { SkillResult, Vec3 } from '../contracts.js'
import { digInShelter } from '../exploration-skills.js'
import { failed, ok } from '../skill-result.js'
import { emergencyDoorItems, emergencyShelterBlocks } from './shared.js'
import type { SkillDefinition } from '../skills.js'

export function createShelterSkills(): SkillDefinition[] {
  return [
    {
      id: 'survival.build_emergency_shelter',
      version: 3,
      category: 'survival',
      description: 'Build and verify a compact night-safe emergency shelter around the player: eight surrounding cells two blocks high plus a roof over the player (any carried stone/dirt/planks-like block counts). Keeps one entrance open until the end, uses a carried door when possible, and otherwise seals the entrance with solid blocks. Cells without a visible support are retried after their neighbours exist. mode "auto" falls back to digging in (three blocks straight down, cap overhead: needs ~1 block, dug drops suffice) when the surface shell cannot be completed or too few blocks are carried; "dig_in" does that directly. Leave a dug-in shelter by mining the roof and navigation.pillar_up.',
      params: z.object({
        preferDoor: z.boolean().default(true),
        mode: z.enum(['auto', 'surface', 'dig_in']).default('auto')
      }),
      execute: async function runShelter(ctx, p): Promise<SkillResult> {
        const { body, memory, world, signal } = ctx
        const startedAt = Date.now()
        let state = await body.observe()
        if (state.inLava || state.inWater) {
          return failed(startedAt, 'UNSAFE_SHELTER_SITE', 'Cannot build an emergency shelter while in lava or water; escape the hazard first', true, { position: state.position })
        }
        const recordShelter = (position: Vec3, entranceName: string, mode: string, entrancePosition?: Vec3): void => {
          const nowAt = Date.now()
          const shelterPoi = {
            id: `emergency_shelter:${state.dimension}:${Math.floor(position.x)},${Math.floor(position.y)},${Math.floor(position.z)}`,
            type: 'shelter',
            name: 'emergency_shelter',
            dimension: state.dimension,
            position,
            confidence: 1,
            discoveredAt: nowAt,
            lastConfirmedAt: nowAt,
            metadata: { verified: true, entrance: entranceName, entranceMode: mode }
          }
          world.upsertPoi(shelterPoi)
          memory?.upsertPoi(shelterPoi)
          if (entrancePosition) {
            const entrancePoi = {
              id: `shelter_entrance:${state.dimension}:${entrancePosition.x},${entrancePosition.y},${entrancePosition.z}`,
              type: 'shelter_entrance',
              name: 'emergency_shelter_entrance',
              dimension: state.dimension,
              position: { ...entrancePosition },
              confidence: 1,
              discoveredAt: nowAt,
              lastConfirmedAt: nowAt,
              metadata: { shelterId: shelterPoi.id, mode }
            }
            world.upsertPoi(entrancePoi)
            memory?.upsertPoi(entrancePoi)
          }
        }
        let digInTried = false
        const digIn = async (reason: string, surfaceFailure?: SkillResult): Promise<SkillResult> => {
          digInTried = true
          const result = await digInShelter(body, startedAt + 16_000, signal)
          if (!result.ok) {
            if (surfaceFailure) {
              return failed(startedAt, surfaceFailure.code, `${surfaceFailure.message}; dig-in fallback also failed (${result.code}: ${result.message})`, true, { ...surfaceFailure.evidence, digIn: { code: result.code, ...result.evidence } })
            }
            return failed(startedAt, result.code, result.message, true, { reason, ...result.evidence })
          }
          const at = result.evidence.center as Vec3
          recordShelter(at, 'roof', 'dig_in')
          return ok(startedAt, `Dug in and capped the hole (${reason})`, { entranceMode: 'dig_in', reason, ...result.evidence, surfaceFailure: surfaceFailure ? { code: surfaceFailure.code, message: surfaceFailure.message } : undefined })
        }
        if (p.mode === 'dig_in') return digIn('requested')

        const floorX = Math.floor(state.position.x)
        const floorY = Math.floor(state.position.y + 0.2) // 15/16-high blocks (dirt_path, farmland, mud) count as the floor
        const floorZ = Math.floor(state.position.z)
        const local = await body.queryBlocks({ radius: 3, visibleOnly: false, limit: 256 })
        const below = local.find((block) => block.position.x === floorX && block.position.y === floorY - 1 && block.position.z === floorZ)
        if (!below || /^(?:air|cave_air|void_air|water|lava|fire|soul_fire)$/.test(below.name)) {
          const noFloor = failed(startedAt, 'NO_SOLID_SHELTER_FLOOR', 'Emergency shelter requires a solid block directly under the player', true, { position: state.position, below: below?.name ?? 'unseen' })
          // Digging in needs no shell floor of its own and validates its own
          // footing; an unattended player must not stay out in the open.
          return p.mode === 'auto' && !state.inWater ? digIn('no solid shell floor', noFloor) : noFloor
        }

        const blockCounts = new Map<string, number>()
        for (const item of state.inventory) {
          if (emergencyShelterBlocks.includes(item.name)) blockCounts.set(item.name, (blockCounts.get(item.name) ?? 0) + item.count)
        }
        const totalBlocks = [...blockCounts.values()].reduce((sum, count) => sum + count, 0)
        // Underground or against a cliff most shell cells are already solid
        // rock. Those count as walls; only the open cells need blocks.
        const openableOrPassable = /^(?:air|cave_air|void_air|water|lava|fire|soul_fire|light)$|(?:fence_gate|trapdoor|_door|sign|banner|torch|button|pressure_plate|carpet|rail|flower|sapling|short_grass|tall_grass|fern|vine|snow|ladder|scaffolding)$/
        // Walls are blocks with a real collision box that mobs cannot open:
        // leaf litter, wildflowers etc. are passable even though their names
        // match no pattern. Fall back to names only for bodies without the flag.
        const blocksMovement = (block: { name: string, collision?: boolean }): boolean =>
          typeof block.collision === 'boolean'
            ? block.collision && !/(?:fence_gate|trapdoor|_door)$/.test(block.name)
            : !openableOrPassable.test(block.name)
        const existingSolid = new Set(local
          .filter((block) => blocksMovement(block))
          .map((block) => `${block.position.x},${block.position.y},${block.position.z}`))
        const isExistingSolid = (position: Vec3): boolean => existingSolid.has(`${position.x},${position.y},${position.z}`)

        const center = { x: floorX + 0.5, y: state.position.y, z: floorZ + 0.5 }
        const centered = await body.executePrimitive({ type: 'goto', position: center, tolerance: 0.22, timeoutMs: 1800 })
        if (!centered.ok) {
          return failed(startedAt, 'SHELTER_CENTERING_FAILED', `Could not center safely before building: ${centered.message}`, true, { position: state.position, target: center })
        }
        state = await body.observe()

        const hostiles = await body.queryEntities({ radius: 24, visibleOnly: true, hostileOnly: true, limit: 32 })
        const entranceCandidates = [
          { x: 0, z: -1, name: 'north' },
          { x: 1, z: 0, name: 'east' },
          { x: 0, z: 1, name: 'south' },
          { x: -1, z: 0, name: 'west' }
        ].map((entry) => {
          const position = { x: floorX + entry.x + 0.5, y: floorY, z: floorZ + entry.z + 0.5 }
          const clearance = hostiles.length
            ? Math.min(...hostiles.map((hostile) => Math.hypot(position.x - hostile.position.x, position.y - hostile.position.y, position.z - hostile.position.z)))
            : 999
          return { ...entry, position, clearance }
        }).sort((a, b) => b.clearance - a.clearance)
        const entrance = entranceCandidates[0]!
        const entranceKey = `${floorX + entrance.x},${floorZ + entrance.z}`

        const perimeter: Vec3[] = []
        for (const dy of [0, 1]) {
          for (let dx = -1; dx <= 1; dx++) for (let dz = -1; dz <= 1; dz++) {
            if (dx === 0 && dz === 0) continue
            if (`${floorX + dx},${floorZ + dz}` === entranceKey) continue
            perimeter.push({ x: floorX + dx, y: floorY + dy, z: floorZ + dz })
          }
        }
        const entranceBlocks: Vec3[] = [
          { x: floorX + entrance.x, y: floorY, z: floorZ + entrance.z },
          { x: floorX + entrance.x, y: floorY + 1, z: floorZ + entrance.z }
        ]
        // The centre roof cell cannot be placed directly from inside because
        // there is no adjacent support at the same Y. Put one temporary-safe
        // permanent cap above the wall opposite the entrance first; the centre
        // roof can then click that visible horizontal face without violating
        // human-equivalent placement rules.
        const roofAnchor = {
          x: floorX - entrance.x,
          y: floorY + 2,
          z: floorZ - entrance.z
        }
        const roof = { x: floorX, y: floorY + 2, z: floorZ }

        // Mobs cannot pass diagonally between two solid blocks, so a corner
        // cell is optional once both of its orthogonal neighbours are walls.
        // Corners are often hidden behind those walls underground anyway.
        const isCorner = (position: Vec3): boolean => position.x !== floorX && position.z !== floorZ
        const requiredCells = [...perimeter.filter((position) => !isCorner(position)), roof, ...entranceBlocks].filter((position) => !isExistingSolid(position))
        const needsRoofAnchor = !isExistingSolid(roof) && !isExistingSolid(roofAnchor)
        const required = requiredCells.length + (needsRoofAnchor ? 1 : 0)
        // In the open a free-standing shell costs ~17 blocks and ~11 s, close
        // to the call deadline. Digging in takes ~6 s and one block, so auto
        // mode prefers it there and keeps the shell for tunnels, pits and
        // cliffs where most walls already exist, or when a door makes the
        // shell a reusable hut.
        const carriesDoor = p.preferDoor && emergencyDoorItems.some((name) => state.inventory.some((item) => item.name === name && item.count > 0))
        const openCorners = perimeter.filter((position) => isCorner(position) && !isExistingSolid(position)).length
        if (p.mode === 'auto' && required + openCorners >= 14 && !carriesDoor) {
          const dugIn = await digIn(`open ground: surface shell needs ~${required + openCorners} blocks`)
          if (dugIn.ok || dugIn.code === 'ACTION_CANCELLED') return dugIn
          const dugCount = Array.isArray(dugIn.evidence.dug) ? dugIn.evidence.dug.length : 0
          if (dugCount > 0) {
            // Shallow hole (e.g. stone under the grass and no pickaxe): build
            // the surface shell from inside it, where the dirt walls help.
            if (dugCount <= 2 && /NEEDS_PICKAXE|DIG_IN_BLOCKED|UNBREAKABLE_OR_PROTECTED/.test(dugIn.code) && Date.now() - startedAt < 8_000) {
              const surface = await runShelter(ctx, { ...p, mode: 'surface' })
              return { ...surface, evidence: { ...surface.evidence, digInFailure: { code: dugIn.code, message: dugIn.message, dug: dugIn.evidence.dug } } }
            }
            return dugIn
          }
          state = await body.observe()
        }
        if (totalBlocks < required) {
          if (p.mode === 'auto' && !digInTried) return digIn(`only ${totalBlocks} blocks carried, surface shell needs ${required}`)
          return failed(startedAt, 'INSUFFICIENT_SHELTER_BLOCKS', `Emergency shelter needs ${required} solid blocks for the open cells here; only ${totalBlocks} supported blocks are carried`, true, {
            required,
            available: totalBlocks,
            existingSolidCells: perimeter.filter((position) => !isCorner(position)).length + 2 + 1 - requiredCells.length,
            supportedMaterials: [...blockCounts.entries()].map(([name, count]) => ({ name, count }))
          })
        }

        const materialForNextBlock = (): string | undefined => emergencyShelterBlocks.find((name) => (blockCounts.get(name) ?? 0) > 0)
        const consumeMaterial = (name: string): void => {
          blockCounts.set(name, Math.max(0, (blockCounts.get(name) ?? 0) - 1))
        }
        const placed: Array<{ name: string; position: Vec3 }> = []
        const existing: Vec3[] = []
        const skippedCorners: Array<{ position: Vec3; code: string }> = []
        const placeSolid = async (position: Vec3): Promise<SkillResult | undefined> => {
          if (isCorner(position) && !isExistingSolid(position)) {
            const failure = await placeRequired(position)
            if (failure && failure.code !== 'ACTION_CANCELLED') {
              skippedCorners.push({ position, code: String(failure.evidence.primitiveCode ?? failure.code) })
              return undefined
            }
            return failure
          }
          return placeRequired(position)
        }
        const placeRequired = async (position: Vec3): Promise<SkillResult | undefined> => {
          if (isExistingSolid(position)) {
            existing.push(position)
            return undefined
          }
          if (signal?.aborted) return failed(startedAt, 'ACTION_CANCELLED', signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Shelter build cancelled'), false, { placed })
          const material = materialForNextBlock()
          if (!material) return failed(startedAt, 'SHELTER_MATERIAL_EXHAUSTED', 'Ran out of supported shelter blocks during construction', true, { placed })
          let result = await body.executePrimitive({ type: 'place', item: material, position })
          // The player drifted off-centre (knockback, a stepped-out placement):
          // walk back to the centre and try once more.
          if (!result.ok && result.code === 'TARGET_OCCUPIED_BY_SELF') {
            await body.executePrimitive({ type: 'goto', position: center, tolerance: 0.22, timeoutMs: 1500 })
            result = await body.executePrimitive({ type: 'place', item: material, position })
          }
          // On slopes and ledges a wall cell can hang over air. Build a short
          // support column from the ground up, as a player would, then retry.
          if (!result.ok && (result.code === 'TARGET_NOT_VISIBLE' || result.code === 'NO_VALID_PLACEMENT_FACE')) {
            const supports: Vec3[] = []
            for (let depth = 1; depth <= 3; depth++) {
              const below = { x: position.x, y: position.y - depth, z: position.z }
              const supportMaterial = materialForNextBlock()
              if (!supportMaterial || signal?.aborted) break
              const support = await body.executePrimitive({ type: 'place', item: supportMaterial, position: below })
              if (support.ok) {
                consumeMaterial(supportMaterial)
                placed.push({ name: supportMaterial, position: below })
                supports.push(below)
                break
              }
              if (support.code === 'TARGET_OCCUPIED') break
              if (support.code !== 'TARGET_NOT_VISIBLE' && support.code !== 'NO_VALID_PLACEMENT_FACE') break
              supports.push(below)
            }
            // Fill the column upwards from the lowest placed support.
            for (const cell of supports.slice(0, -1).reverse()) {
              const fillMaterial = materialForNextBlock()
              if (!fillMaterial) break
              const fill = await body.executePrimitive({ type: 'place', item: fillMaterial, position: cell })
              if (fill.ok) { consumeMaterial(fillMaterial); placed.push({ name: fillMaterial, position: cell }) }
            }
            if (supports.length > 0) {
              const retryMaterial = materialForNextBlock()
              if (retryMaterial) result = await body.executePrimitive({ type: 'place', item: retryMaterial, position })
            }
          }
          // A cell hidden from the pre-scan may already hold a solid block.
          if (!result.ok && result.code === 'TARGET_OCCUPIED' && !openableOrPassable.test(result.message.replace(/^Target occupied by /, ''))) {
            existing.push(position)
            return undefined
          }
          if (!result.ok) return failed(startedAt, 'SHELTER_PLACEMENT_FAILED', `${materialForNextBlock() ?? material} could not be placed at ${position.x},${position.y},${position.z}: ${result.message}`, true, { placed, failedPosition: position, primitiveCode: result.code })
          consumeMaterial(material)
          placed.push({ name: material, position })
          return undefined
        }

        // Lower shell first, then upper shell. Keeping the entrance open until
        // the roof is complete prevents the builder from trapping itself before
        // all required click faces remain reachable.
        // Corners go last so optional blocks never consume the material the
        // required walls, roof and entrance still need.
        // A cell without a visible support face often gets one once its
        // neighbours exist (an upper wall on a new lower wall, a lower wall
        // beside a placed one), so such cells are retried later instead of
        // aborting the whole shelter.
        const unsupported = (failure: SkillResult): boolean =>
          failure.code === 'SHELTER_PLACEMENT_FAILED' && ['TARGET_NOT_VISIBLE', 'NO_VALID_PLACEMENT_FACE', 'TARGET_OCCUPIED_BY_SELF'].includes(String(failure.evidence.primitiveCode))
        const deferred: Vec3[] = []
        let lastFailure: SkillResult | undefined
        const surfaceFailed = (failure: SkillResult): Promise<SkillResult> | SkillResult =>
          p.mode === 'auto' && !digInTried && failure.code !== 'ACTION_CANCELLED' && Date.now() - startedAt < 12_000
            ? digIn('surface shell could not be completed', failure)
            : failure
        const placeOrDefer = async (position: Vec3): Promise<SkillResult | undefined> => {
          const failure = await placeSolid(position)
          if (failure && unsupported(failure)) {
            deferred.push(position)
            lastFailure = failure
            return undefined
          }
          return failure
        }
        const retryDeferred = async (): Promise<SkillResult | undefined> => {
          for (let pass = 0; pass < 2 && deferred.length > 0; pass++) {
            const pending = deferred.splice(0)
            for (const position of pending) {
              const failure = await placeOrDefer(position)
              if (failure) return failure
            }
            if (deferred.length === pending.length) break
          }
          return undefined
        }
        for (const position of perimeter.filter((position) => position.y === floorY && !isCorner(position))) {
          const failure = await placeOrDefer(position)
          if (failure) return surfaceFailed(failure)
        }
        for (const position of perimeter.filter((position) => position.y === floorY + 1 && !isCorner(position))) {
          const failure = await placeOrDefer(position)
          if (failure) return surfaceFailed(failure)
        }
        const wallRetryFailure = await retryDeferred()
        if (wallRetryFailure) return surfaceFailed(wallRetryFailure)
        if (!isExistingSolid(roof)) {
          // Any wall top works as the roof's support; start opposite the
          // entrance, then try the side walls.
          const anchors = [roofAnchor, ...[{ x: entrance.z, z: -entrance.x }, { x: -entrance.z, z: entrance.x }]
            .map((d) => ({ x: floorX + d.x, y: floorY + 2, z: floorZ + d.z }))]
          let roofDone = false
          for (const anchor of anchors) {
            const anchorFailure = await placeSolid(anchor)
            if (anchorFailure && !unsupported(anchorFailure)) return surfaceFailed(anchorFailure)
            if (anchorFailure) { lastFailure = anchorFailure; continue }
            const roofFailure = await placeSolid(roof)
            if (!roofFailure) { roofDone = true; break }
            if (!unsupported(roofFailure)) return surfaceFailed(roofFailure)
            lastFailure = roofFailure
          }
          if (!roofDone) return surfaceFailed(lastFailure ?? failed(startedAt, 'SHELTER_PLACEMENT_FAILED', 'Roof could not be placed', true, { placed }))
        } else {
          existing.push(roof)
        }

        let entranceMode: 'door' | 'sealed_blocks' = 'sealed_blocks'
        const door = p.preferDoor ? emergencyDoorItems.find((name) => state.inventory.some((item) => item.name === name && item.count > 0)) : undefined
        if (door) {
          const doorResult = await body.executePrimitive({ type: 'place', item: door, position: entranceBlocks[0]!, face: 'up' })
          if (doorResult.ok) entranceMode = 'door'
        }
        if (entranceMode !== 'door') {
          for (const position of entranceBlocks) {
            const failure = await placeOrDefer(position)
            if (failure) return surfaceFailed(failure)
          }
        }

        for (const position of perimeter.filter(isCorner)) {
          const failure = await placeSolid(position)
          if (failure) return surfaceFailed(failure)
        }
        const finalRetryFailure = await retryDeferred()
        if (finalRetryFailure) return surfaceFailed(finalRetryFailure)

        // Every solid placement above already passed the primitive's exact-cell
        // server postcondition. Do not re-query the finished shell from inside:
        // human-equivalent perception intentionally hides opaque wall blocks and
        // would turn a correct enclosed shelter into a false verification fail.
        const confirmedCells = new Set([...placed.map((entry) => entry.position), ...existing].map((position) => `${position.x},${position.y},${position.z}`))
        const shellCells = [...perimeter.filter((position) => !isCorner(position)), roof, ...(entranceMode === 'sealed_blocks' ? entranceBlocks : [])]
        const missingCells = shellCells.filter((position) => !confirmedCells.has(`${position.x},${position.y},${position.z}`))
        if (missingCells.length > 0) {
          return surfaceFailed(failed(startedAt, 'SHELTER_VERIFICATION_FAILED', `Emergency shelter left ${missingCells.length}/${shellCells.length} shell cells open`, true, {
            missingCells,
            entrance: entrance.name,
            entranceMode,
            placed,
            lastPlacementError: lastFailure?.message
          }))
        }

        const nowAt = Date.now()
        const shelterPoi = {
          id: `emergency_shelter:${state.dimension}:${floorX},${floorY},${floorZ}`,
          type: 'shelter',
          name: 'emergency_shelter',
          dimension: state.dimension,
          position: { x: floorX + 0.5, y: floorY, z: floorZ + 0.5 },
          confidence: 1,
          discoveredAt: nowAt,
          lastConfirmedAt: nowAt,
          metadata: { verified: true, entrance: entrance.name, entranceMode }
        }
        const entrancePoi = {
          id: `shelter_entrance:${state.dimension}:${entranceBlocks[0]!.x},${entranceBlocks[0]!.y},${entranceBlocks[0]!.z}`,
          type: 'shelter_entrance',
          name: 'emergency_shelter_entrance',
          dimension: state.dimension,
          position: { ...entranceBlocks[0]! },
          confidence: 1,
          discoveredAt: nowAt,
          lastConfirmedAt: nowAt,
          metadata: { shelterId: shelterPoi.id, mode: entranceMode }
        }
        world.upsertPoi(shelterPoi)
        world.upsertPoi(entrancePoi)
        memory?.upsertPoi(shelterPoi)
        memory?.upsertPoi(entrancePoi)

        return ok(startedAt, `Built and verified a sealed emergency shelter (${entranceMode})`, {
          center: shelterPoi.position,
          entrance: entrancePoi.position,
          entranceDirection: entrance.name,
          entranceMode,
          placedBlocks: placed.length,
          existingSolidCells: existing.length,
          skippedCorners,
          nearbyHostilesAtStart: hostiles.length
        })
      }
    }
  ]
}
