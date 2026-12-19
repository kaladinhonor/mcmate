import { z } from 'zod'
import type { Vec3 } from './contracts.js'
import type { SkillDefinition } from './skills.js'
import { failed, ok } from './skill-result.js'
import { extendShaft, nearestShaft, shaftAt, startShaft, type MineShaft } from './mine-shafts.js'
import { waterAvoidEnabled, waterSkillRefusal } from './water-avoid.js'
import { cell, add, center, key, countItems, reserveFailure, kitText, clearCell, liquidNear, plugLiquid, mineVisibleOres, maybeTorch, returnTo, cardinalVec, yawToCardinal, pickaxeReserveFor, pickaxeUsesLeft, undergroundKit, waterInCells, ensureFloor, stepInto, oreNames, type Cardinal } from './exploration-helpers.js'
import { undergroundCeiling } from './exploration-shelter.js'
import { rightOf, opposite, undergroundStructures, stairState, branchState, exploreState, eyeThrows, structureMarkers, triangulate } from './exploration-structures.js'

// Underground progression and exploration, played the way a careful human
// plays: only visible ore is targeted (no x-ray), every newly opened cell is
// checked for liquids before stepping in, and long jobs report *_PROGRESS so
// they can be continued by repeated calls or a background job.

export function createExplorationSkillPack(): SkillDefinition[] {
  return [
    {
      id: 'navigation.descend_stairs',
      version: 1,
      category: 'navigation',
      description: 'Dig a safe walkable 1-wide staircase down toward targetY (ore levels: iron ~16, copper ~48, gold ~-16, redstone/diamond ~-58, lapis ~0). Checks the floor before every step, never steps into or opens next to visible lava/water (plugs it with cobblestone when carried), re-mines falling gravel and places torches. Returns DESCEND_PROGRESS while above target; call again (or run as a background job). Remembers its staircases: near an existing one (48 blocks) it first walks down it and keeps digging from its bottom instead of opening a new hole; newShaft:true starts a fresh staircase here. Needs a pickaxe.',
      params: z.object({
        targetY: z.number().int().min(-60).max(300).default(16),
        direction: z.enum(['north', 'south', 'east', 'west']).optional(),
        torchEvery: z.number().int().min(0).max(32).default(8),
        timeBudgetMs: z.number().int().min(3000).max(16500).default(15000),
        newShaft: z.boolean().default(false)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        let state = await body.observe()
        if (!countItems(state, /_pickaxe$/)) return failed(startedAt, 'NO_PICKAXE', 'A pickaxe is required to dig a staircase', false)
        if (pickaxeUsesLeft(state) < pickaxeReserveFor(state)) return reserveFailure(startedAt, pickaxeUsesLeft(state), pickaxeReserveFor(state), { position: cell(state.position) })
        const wetStart = waterSkillRefusal(state, 'navigation.descend_stairs')
        if (wetStart) return failed(startedAt, 'IN_WATER', wetStart, true, { position: cell(state.position), skyLight: state.skyLight ?? null })
        const kit = undergroundKit(state)
        if (!kit.ok && cell(state.position).y > p.targetY) {
          return failed(startedAt, 'KIT_MISSING', `Before going down carry a way back to a pickaxe: a spare pickaxe, or a crafting table + 2 sticks (cobblestone comes from the tunnel); ${kitText(kit)}. Craft/collect it first (1 log = 4 planks = table, 2 planks = 4 sticks)`, true, { position: cell(state.position), missing: kit.missing, warnings: kit.warnings })
        }
        // Standing in (or next to) a known staircase keeps extending that one, however
        // far its entrance is; otherwise the closest staircase in this area.
        let known: MineShaft | undefined = p.newShaft ? undefined : (shaftAt(state.position, 3)?.shaft ?? nearestShaft(state.position))
        if (known) {
          // Walk down the staircase already dug here (no digging while walking)
          // to the step at the target level, or to its bottom to extend it.
          const goalIndex = known.cells.findIndex((c) => c.y <= p.targetY)
          const goal = known.cells[goalIndex >= 0 ? goalIndex : known.cells.length - 1]!
          const here = cell(state.position)
          const shaftInfo = { entrance: known.cells[0], bottom: known.cells[known.cells.length - 1] }
          if (here.y > goal.y && Math.abs(here.x - goal.x) + Math.abs(here.z - goal.z) + (here.y - goal.y) > 1) {
            await body.executePrimitive({ type: 'goto', position: center(goal), tolerance: 0.8, timeoutMs: Math.max(2000, Math.min(12_000, deadline - Date.now() - 1500)) })
            state = await body.observe()
            const now = cell(state.position)
            const arrived = Math.abs(now.x - goal.x) + Math.abs(now.z - goal.z) + Math.abs(now.y - goal.y) <= 1
            if (!arrived) {
              if (now.y <= here.y - 2) return ok(startedAt, `Walking down the existing staircase (y${now.y}, its bottom y${shaftInfo.bottom!.y}); call again`, { position: now, ...shaftInfo }, 'DESCEND_PROGRESS')
              return failed(startedAt, 'SHAFT_UNREACHABLE', `This area already has a staircase (entrance ${key(shaftInfo.entrance!)}, bottom y${shaftInfo.bottom!.y}) but it is not walkable from here. Go to its entrance and call again, or pass newShaft:true to dig a fresh one`, true, { position: now, ...shaftInfo })
            }
            if (now.y <= p.targetY) return ok(startedAt, `Reached y${now.y} by walking down the existing staircase`, { position: now, ...shaftInfo, walked: true })
          }
        }
        const start = cell(state.position)
        if (start.y <= p.targetY) return ok(startedAt, `Already at y${start.y} (target ${p.targetY})`, { position: start })
        let dir: Cardinal = p.direction ?? (known?.dir as Cardinal | undefined) ?? stairState.dir ?? yawToCardinal(state.yaw)
        // Digging on from this area's staircase (its bottom, or deeper in the
        // mine below it) extends the same route; otherwise a new one starts.
        const shaft = known ?? startShaft(start, dir)
        if (known) extendShaft(known, start, dir)
        stairState.dir = dir
        let d = cardinalVec[dir]
        let at = start
        let steps = 0
        let turns = 0
        let blockedTurn = false
        let walkIns = 0
        let floorPeeks = 0
        let waterPlugs = 0
        const mined: Record<string, number> = {}
        while (Date.now() < deadline - 2000 && at.y > p.targetY) {
          if (signal?.aborted) return failed(startedAt, 'ACTION_CANCELLED', 'Staircase cancelled', false, { position: at, steps })
          const next = add(at, { x: d.x, y: -1, z: d.z })
          const cells = [add(at, { x: d.x, y: 1, z: d.z }), add(at, { x: d.x, y: 0, z: d.z }), next]
          const floor = add(next, { x: 0, y: -1, z: 0 })
          const hazard = await liquidNear(body, [...cells, floor])
          if (hazard) {
            if (hazard.name === 'lava' || hazard.name === 'water') {
              const plugged = await plugLiquid(body, hazard.position)
              if (!plugged) return failed(startedAt, 'HAZARD_LIQUID', `Visible ${hazard.name} at ${key(hazard.position)} next to the staircase; turn (direction) or plug it`, true, { position: at, hazard, steps, direction: dir })
              continue
            }
          }
          for (const target of cells) {
            const cleared = await clearCell(body, target)
            if (!cleared.ok) {
              if (cleared.code === 'HAZARD_LIQUID') { const plugged = await plugLiquid(body, target); if (plugged) continue }
              // Liquid hidden behind the block (or a protected block): turn
              // aside like a careful player instead of breaking into it.
              if ((cleared.code === 'UNSAFE_TO_BREAK' || cleared.code === 'UNBREAKABLE_OR_PROTECTED') && turns < 3) {
                turns++
                dir = rightOf[dir]; stairState.dir = dir; d = cardinalVec[dir]
                blockedTurn = true
                break
              }
              return failed(startedAt, cleared.code ?? 'DIG_FAILED', `Could not clear ${cleared.name ?? 'block'} at ${key(target)}`, true, { position: at, steps, direction: dir })
            }
          }
          if (blockedTurn) { blockedTurn = false; continue }
          const floored = await ensureFloor(body, at, d, floor)
          if (floored.peeked) floorPeeks++
          if (!floored.ok) {
            const wetFloor = waterAvoidEnabled() ? await waterInCells(body, [floor]) : undefined
            return failed(startedAt, 'FLOOR_MISSING', `No floor under the next step at ${key(floor)} (${wetFloor ? 'water below: do not walk into it, ' : 'cave, water or drop below; '}place a block or change direction)`, true, { position: at, steps, direction: dir, ...(wetFloor ? { water: true } : {}), ...(floorPeeks ? { floorPeeks } : {}) })
          }
          // Gorev 9: the opened step filled with water (unseen aquifer): plug it or stop; never step in.
          const wetStep = waterAvoidEnabled() ? await waterInCells(body, [next, add(next, { x: 0, y: 1, z: 0 })]) : undefined
          if (wetStep) {
            if (waterPlugs++ >= 2 || !await plugLiquid(body, wetStep)) return failed(startedAt, 'WATER_AHEAD', `Water flowed into the next step at ${key(wetStep)}; not stepping into it. Turn (direction) or carry cobblestone/dirt to plug it`, true, { position: at, steps, direction: dir, water: wetStep })
            continue
          }
          const stepped = await stepInto(body, next)
          if (!stepped.ok) return failed(startedAt, 'STEP_FAILED', `Could not step down into ${key(next)} (goto ${stepped.gotoCode}, walked in: no)`, true, { position: stepped.at, steps, direction: dir, gotoCode: stepped.gotoCode, fallback: stepped.fallback })
          if (stepped.fallback) walkIns++
          const prev = at
          at = next
          steps++
          extendShaft(shaft, at, dir)
          await maybeTorch(body, { ...prev, y: prev.y }, steps, p.torchEvery)
          if (steps % 3 === 0) await mineVisibleOres(body, at, deadline, mined, 3)
          if (!await returnTo(body, at)) return failed(startedAt, 'OFF_PATH', 'Could not get back onto the staircase after mining an ore', true, { position: cell((await body.observe()).position), planned: at, steps })
        }
        state = await body.observe()
        const evidence = { position: cell(state.position), steps, direction: dir, targetY: p.targetY, oresMined: mined, ...(walkIns ? { walkIns } : {}), ...(floorPeeks ? { floorPeeks } : {}) }
        if (cell(state.position).y <= p.targetY) return ok(startedAt, `Reached y${cell(state.position).y} after ${steps} step(s)`, evidence)
        if (steps > 0) return ok(startedAt, `Descended ${steps} step(s) to y${cell(state.position).y}; call again to continue to y${p.targetY}`, evidence, 'DESCEND_PROGRESS')
        return failed(startedAt, 'DESCEND_BLOCKED', 'No staircase step completed', true, evidence)
      }
    },
    {
      id: 'resource.branch_mine',
      version: 1,
      category: 'resource',
      description: 'Branch-mine at the current level: digs a 1x2 tunnel, lanes 3 blocks apart in a serpentine so every block between lanes gets exposed, mines each ore that becomes visible (whole veins), lights the tunnel with torches and stops on visible lava/water it cannot plug, full inventory or low health. State persists across calls; returns BRANCH_PROGRESS with ores mined, call again or run as a background job. Best levels: diamonds/redstone y-58, iron 16, gold -16. Needs a pickaxe.',
      params: z.object({
        direction: z.enum(['north', 'south', 'east', 'west']).optional(),
        laneLength: z.number().int().min(4).max(64).default(24),
        maxLanes: z.number().int().min(1).max(16).default(6),
        torchEvery: z.number().int().min(0).max(32).default(8),
        restart: z.boolean().default(false),
        timeBudgetMs: z.number().int().min(3000).max(16500).default(15000)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        let state = await body.observe()
        if (!countItems(state, /_pickaxe$/)) return failed(startedAt, 'NO_PICKAXE', 'A pickaxe is required for branch mining', false)
        const reserve = pickaxeReserveFor(state)
        if (pickaxeUsesLeft(state) < reserve) return reserveFailure(startedAt, pickaxeUsesLeft(state), reserve, { position: cell(state.position) })
        // Already underground: a missing kit only warns (blocking here would strand a miner with no wood).
        const kit = undergroundKit(state)
        const kitNote = kit.ok && !kit.warnings.length ? '' : ` Kit: ${kitText(kit)}.`
        let at = cell(state.position)
        const s = branchState
        const stale = !s.origin || p.restart || Date.now() - s.at > 30 * 60_000 || s.y !== at.y
          || Math.hypot(at.x - s.origin.x, at.z - s.origin.z) > p.laneLength * 2 + p.maxLanes * 3 + 8
        if (stale) {
          s.origin = at; const dir0: Cardinal = p.direction ?? yawToCardinal(state.yaw); s.dir = dir0; s.side = rightOf[dir0]; s.lane = 0; s.step = 0; s.y = at.y
        }
        s.at = Date.now()
        const mined: Record<string, number> = {}
        let dug = 0
        let walkIns = 0
        let waterPlugs = 0
        while (Date.now() < deadline - 2200) {
          if (signal?.aborted) return failed(startedAt, 'ACTION_CANCELLED', 'Branch mining cancelled', false, { position: at, oresMined: mined })
          state = await body.observe()
          if (state.health <= 8) return failed(startedAt, 'LOW_HEALTH', 'Health <= 8: stop mining, eat and recover first', true, { position: at, oresMined: mined })
          const wetHere = waterSkillRefusal(state, 'resource.branch_mine')
          if (wetHere) return failed(startedAt, 'IN_WATER', wetHere, true, { position: cell(state.position), oresMined: mined, skyLight: state.skyLight ?? null })
          if (pickaxeUsesLeft(state) < reserve) return reserveFailure(startedAt, pickaxeUsesLeft(state), reserve, { position: at, oresMined: mined, dug })
          if (state.inventory.length >= 35) return failed(startedAt, 'INVENTORY_FULL', 'Inventory full: deposit or drop cobblestone/dirt before mining on', true, { position: at, oresMined: mined })
          if (s.lane >= p.maxLanes) return ok(startedAt, `Branch mine finished: ${p.maxLanes} lanes of ${p.laneLength}`, { position: at, oresMined: mined, dug, lanes: s.lane }, 'OK')
          // Lane direction alternates; after each lane, a 3-block connector.
          const laneDir: Cardinal = s.lane % 2 === 0 ? s.dir! : opposite[s.dir!]
          const inConnector = s.step >= p.laneLength
          const moveDir: Cardinal = inConnector ? s.side! : laneDir
          const d = cardinalVec[moveDir]
          const next = add(at, d)
          const cells = [next, add(next, { x: 0, y: 1, z: 0 })]
          const hazard = await liquidNear(body, cells)
          if (hazard && !await plugLiquid(body, hazard.position)) {
            return failed(startedAt, 'HAZARD_LIQUID', `Visible ${hazard.name} at ${key(hazard.position)} next to the tunnel; restart in another direction`, true, { position: at, hazard, oresMined: mined })
          }
          let blocked: string | undefined
          for (const target of cells) {
            const cleared = await clearCell(body, target)
            if (!cleared.ok) { blocked = `${cleared.code} ${cleared.name ?? ''}`; break }
          }
          if (blocked && /UNSAFE_TO_BREAK|UNBREAKABLE/.test(blocked) && !inConnector && s.step > 0) {
            // Hidden liquid/protected block ahead: end this lane here and
            // start the connector to the next one.
            s.step = p.laneLength
            continue
          }
          if (blocked) return failed(startedAt, 'TUNNEL_BLOCKED', `Tunnel blocked: ${blocked}`, true, { position: at, oresMined: mined })
          if (!(await ensureFloor(body, at, d, add(next, { x: 0, y: -1, z: 0 }))).ok) {
            const wetFloor = waterAvoidEnabled() ? await waterInCells(body, [add(next, { x: 0, y: -1, z: 0 })]) : undefined
            // Gorev 9 (B'): after FLOOR_MISSING the same lane was retried and the bot walked into an aquifer.
            // Water under the next cell: end this lane like a hidden-liquid block (the connector turns away).
            if (wetFloor && !inConnector && s.step > 0) { s.step = p.laneLength; continue }
            return failed(startedAt, 'FLOOR_MISSING', wetFloor ? 'Water under the tunnel: do not walk into it; restart in another direction (restart:true, direction) or carry blocks to bridge' : 'Cave, water or drop under the tunnel; bridge it or restart elsewhere', true, { position: at, oresMined: mined, ...(wetFloor ? { water: true } : {}) })
          }
          const wetStep = waterAvoidEnabled() ? await waterInCells(body, cells) : undefined
          if (wetStep) {
            // Plugged: the next loop re-checks the lane (a hidden liquid behind it ends the lane there).
            if (waterPlugs++ < 2 && await plugLiquid(body, wetStep)) continue
            if (!inConnector && s.step > 0) { s.step = p.laneLength; continue }
            return failed(startedAt, 'WATER_AHEAD', `Water flowed into the tunnel at ${key(wetStep)}; not walking into it. Restart in another direction (restart:true) or carry cobblestone/dirt to plug it`, true, { position: at, oresMined: mined, water: wetStep })
          }
          const stepped = await stepInto(body, next)
          if (!stepped.ok) return failed(startedAt, 'STEP_FAILED', `Could not walk into ${key(next)} (goto ${stepped.gotoCode}, walked in: no)`, true, { position: stepped.at, oresMined: mined, gotoCode: stepped.gotoCode, fallback: stepped.fallback })
          if (stepped.fallback) walkIns++
          const prev = at
          at = next
          dug++
          s.step++
          if (s.step >= p.laneLength + 3) { s.lane++; s.step = 0 }
          else if (s.step > p.laneLength && s.step < p.laneLength + 3) { /* connector */ }
          await mineVisibleOres(body, at, deadline, mined)
          await maybeTorch(body, prev, s.lane * p.laneLength + s.step, p.torchEvery)
          if (!await returnTo(body, at)) return failed(startedAt, 'OFF_PATH', 'Could not get back into the tunnel after mining an ore', true, { position: cell((await body.observe()).position), planned: at, oresMined: mined })
        }
        const evidence = { position: at, dug, oresMined: mined, lane: s.lane, stepInLane: s.step, laneLength: p.laneLength, direction: s.dir, ...(walkIns ? { walkIns } : {}), ...(kitNote ? { kitMissing: kit.missing, kitWarnings: kit.warnings } : {}) }
        return dug > 0
          ? ok(startedAt, `Tunnelled ${dug} block(s); ores: ${Object.entries(mined).map(([n, c]) => `${n}x${c}`).join(', ') || 'none yet'}. Call again to continue.${kitNote}`, evidence, 'BRANCH_PROGRESS')
          : failed(startedAt, 'TUNNEL_BLOCKED', 'No tunnel progress this call', true, evidence)
      }
    },
    {
      id: 'exploration.explore',
      version: 1,
      category: 'exploration',
      description: 'Explore new ground (overworld or nether) in bounded legs, preferring directions and chunks not visited yet, and after every leg look for what you want: structure (village, ruined_portal, desert_pyramid, jungle_temple, mineshaft, stronghold, dungeon, trial_chambers, ancient_city, trail_ruins, pillager_outpost, nether_fortress, bastion, lava_pool, water), specific visible blocks, entities or a biome name fragment. Returns FOUND with positions, or EXPLORE_PROGRESS; call again or run as a background job. Daylight, good health.',
      params: z.object({
        structure: z.string().optional(),
        blocks: z.array(z.string()).max(16).optional(),
        entities: z.array(z.string()).max(8).optional(),
        biome: z.string().optional(),
        legLength: z.number().min(8).max(48).default(24),
        timeBudgetMs: z.number().int().min(4000).max(16500).default(15000)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        const markers = [...(p.structure ? structureMarkers[p.structure] ?? [] : []), ...(p.blocks ?? [])]
        if (p.structure && !structureMarkers[p.structure]) return failed(startedAt, 'UNKNOWN_STRUCTURE', `Known structures: ${Object.keys(structureMarkers).join(', ')}`, false)
        // Gorev 4: 14 EXPLORE_BLOCKED, all with moved 0, started from caves/tunnels/sealed shelters while
        // looking for food or wood. Surface goals cannot be explored for from underground: say so at once.
        const surfaceGoal = !(p.structure && undergroundStructures.has(p.structure)) && !(p.blocks?.length && p.blocks.every((name: string) => oreNames.test(name) || name === 'lava' || name === 'water'))
        if (surfaceGoal) {
          const here = await body.observe()
          const underground = await undergroundCeiling(body, here)
          if (underground) {
            const pickaxe = here.inventory.some((item) => /_pickaxe$/.test(item.name))
            return failed(startedAt, 'EXPLORE_UNDERGROUND', `You are underground (no sky light, ${underground}): exploring for ${p.structure ?? p.entities?.join('/') ?? p.biome ?? p.blocks?.join('/') ?? 'new ground'} must start on the surface. First ${pickaxe ? 'navigation.escape_to_surface (background:true)' : 'navigation.hand_stair_up (no pickaxe; background:true)'}, then explore.`, false, { position: here.position, skyLight: 0, underground })
          }
        }
        const look = async (): Promise<Record<string, unknown> | undefined> => {
          const state = await body.observe()
          if (p.biome && String(state.biome ?? '').includes(p.biome)) return { biome: state.biome, position: state.position }
          if (markers.length) {
            const seen = await body.queryBlocks({ names: markers, radius: 48, visibleOnly: true, limit: 16 })
            // One lone obsidian/rail is noise; a structure shows several markers.
            const needed = p.structure && !['lava_pool', 'water', 'dungeon'].includes(p.structure) && !p.blocks?.length ? 2 : 1
            if (seen.length >= needed) return { blocks: seen.slice(0, 6).map((b) => ({ name: b.name, position: b.position, distance: Math.round(b.distance) })) }
          }
          if (p.entities?.length) {
            const found = await body.queryEntities({ names: p.entities, radius: 48, visibleOnly: true, limit: 8 })
            if (found.length) return { entities: found.slice(0, 6).map((e) => ({ id: e.id, name: e.name, position: e.position, distance: Math.round(e.distance) })) }
          }
          return undefined
        }
        const wetStart = waterSkillRefusal(await body.observe(), 'exploration.explore')
        if (wetStart) return failed(startedAt, 'IN_WATER', wetStart, true)
        const first = await look()
        if (first) return ok(startedAt, 'Target already in sight', first, 'FOUND')
        const chunkKey = (pos: Vec3): string => `${Math.floor(pos.x / 16)},${Math.floor(pos.z / 16)}`
        if (Date.now() - exploreState.at > 60 * 60_000) exploreState.visited.clear()
        let pos = (await body.observe()).position
        const origin = pos
        const legs: Array<{ to: Vec3; code: string }> = []
        let stalled = 0
        while (Date.now() < deadline - 2500) {
          if (signal?.aborted) return failed(startedAt, 'ACTION_CANCELLED', 'Exploration cancelled', false, { position: pos, legs })
          exploreState.visited.set(chunkKey(pos), (exploreState.visited.get(chunkKey(pos)) ?? 0) + 1)
          exploreState.at = Date.now()
          // Score 12 headings by how unvisited the destination chunk and the
          // ring beyond it are; small random jitter breaks ties.
          let best: { angle: number; score: number } | undefined
          for (let i = 0; i < 12; i++) {
            const angle = (i / 12) * Math.PI * 2
            let score = Math.random() * 0.3
            for (const reach of [1, 2, 3]) {
              const probe = { x: pos.x + Math.cos(angle) * p.legLength * reach, y: pos.y, z: pos.z + Math.sin(angle) * p.legLength * reach }
              score -= (exploreState.visited.get(chunkKey(probe)) ?? 0) * (1 / reach)
            }
            if (!best || score > best.score) best = { angle, score }
          }
          const target = { x: pos.x + Math.cos(best!.angle) * p.legLength, y: pos.y, z: pos.z + Math.sin(best!.angle) * p.legLength }
          const result = await body.executePrimitive({ type: 'goto', position: target, xzOnly: true, tolerance: 3, timeoutMs: Math.max(1500, Math.min(8000, deadline - Date.now() - 1500)) })
          if (result.code === 'ACTION_CANCELLED') break
          const after = await body.observe()
          const next = after.position
          // Gorev 9 (A1): a leg ended in underground water (aquifer) and the kick followed. Stop there;
          // on the surface just score that heading as visited so the next leg turns away.
          if (waterAvoidEnabled() && after.inWater) {
            exploreState.visited.set(chunkKey(target), (exploreState.visited.get(chunkKey(target)) ?? 0) + 3)
            if (after.skyLight === 0) return failed(startedAt, 'WATER_UNDERGROUND', `The leg ended in underground water (aquifer): stop exploring here. ${waterSkillRefusal(after, 'exploration.explore') ?? ''}`.trim(), true, { position: next, legs: legs.slice(-4) })
          }
          if (Math.hypot(next.x - pos.x, next.z - pos.z) < 2) {
            // Mark the blocked heading's chunk as visited so the next pick differs.
            exploreState.visited.set(chunkKey(target), (exploreState.visited.get(chunkKey(target)) ?? 0) + 3)
            if (++stalled >= 3) break
          } else stalled = 0
          pos = next
          legs.push({ to: { x: Math.round(next.x), y: Math.round(next.y), z: Math.round(next.z) }, code: result.code })
          const found = await look()
          if (found) return ok(startedAt, `Found after ${legs.length} leg(s)`, { ...found, legs: legs.slice(-4) }, 'FOUND')
        }
        const moved = Math.hypot(pos.x - origin.x, pos.z - origin.z)
        const evidence = { position: pos, moved: Math.round(moved), legs: legs.slice(-6), chunksVisited: exploreState.visited.size }
        return moved >= 4
          ? ok(startedAt, `Explored ${legs.length} leg(s), nothing matching yet; call again to keep exploring new ground`, evidence, 'EXPLORE_PROGRESS')
          : failed(startedAt, 'EXPLORE_BLOCKED', 'Could not move to new ground (water, cliffs or walls on all sides)', true, evidence)
      }
    },
    {
      id: 'exploration.locate_stronghold',
      version: 1,
      category: 'exploration',
      description: 'Throw one eye of ender and read its flight direction toward the nearest stronghold (it flies ~12 blocks, then drops or shatters; the skill picks it back up when it drops). After two throws from spots at least ~100 blocks apart sideways, returns the triangulated stronghold X/Z. If the eye goes down instead of sideways you are standing above the stronghold: dig down (descend_stairs). Strongholds are 1280-2816 blocks from world origin in the first ring.',
      params: z.object({ reset: z.boolean().default(false) }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        if (p.reset) eyeThrows.length = 0
        const state = await body.observe()
        if (!state.dimension.includes('overworld')) return failed(startedAt, 'WRONG_DIMENSION', 'Eyes of ender only point to strongholds in the overworld', false)
        if (!countItems(state, /^ender_eye$/)) return failed(startedAt, 'MISSING_ITEM', 'Need an ender_eye (blaze powder + ender pearl)', false)
        const from = state.position
        const used = await body.executePrimitive({ type: 'use', item: 'ender_eye' })
        if (!used.ok) return failed(startedAt, used.code, `Throw failed: ${used.message}`, true)
        const samples: Vec3[] = []
        let eyeId: number | undefined
        for (let i = 0; i < 14; i++) {
          await body.executePrimitive({ type: 'wait', ms: 150 })
          const eyes = (await body.queryEntities({ radius: 24, limit: 64 })).filter((e) => /eye_of_ender|ender_eye/.test(e.name) && e.kind !== 'item')
          const eye = eyeId != null ? eyes.find((e) => e.id === eyeId) : eyes.sort((a, b) => a.distance - b.distance)[0]
          if (!eye) { if (samples.length) break; continue }
          eyeId = eye.id
          samples.push(eye.position)
        }
        if (samples.length < 2) return failed(startedAt, 'EYE_NOT_TRACKED', 'The thrown eye was not seen long enough to read a direction; try again in the open', true, { samples: samples.length })
        const a = samples[0]!
        const b = samples[samples.length - 1]!
        const dx = b.x - a.x
        const dz = b.z - a.z
        const horizontal = Math.hypot(dx, dz)
        // Pick the eye back up if it survived (80% chance).
        // The eye hovers ~4s (80 ticks), then drops as an item (80%) or
        // shatters. Keep watching where it hovers, then walk there like a
        // player who saw it fall and verify the pickup by inventory count.
        const eyesBefore = countItems(await body.observe(), /^ender_eye$/)
        let lastEye = b
        for (let i = 0; i < 12; i++) {
          await body.executePrimitive({ type: 'wait', ms: 250 })
          const eye = (await body.queryEntities({ radius: 40, limit: 64 })).find((e) => e.id === eyeId)
          if (!eye) break
          lastEye = eye.position
        }
        await body.executePrimitive({ type: 'wait', ms: 600 })
        const dropSeen = (await body.queryEntities({ kinds: ['item'], radius: 40, limit: 32 })).find((e) => /ender_eye/.test(e.name) && Math.hypot(e.position.x - lastEye.x, e.position.z - lastEye.z) < 4)
        await body.executePrimitive({ type: 'approach_item', position: dropSeen?.position ?? { x: lastEye.x, y: Math.floor(lastEye.y) - 1, z: lastEye.z }, timeoutMs: 6000 })
        await body.executePrimitive({ type: 'wait', ms: 300 })
        const pickedUp = countItems(await body.observe(), /^ender_eye$/) > eyesBefore
        if (horizontal < 0.6 && b.y < a.y) {
          return ok(startedAt, 'The eye went down: the stronghold is right below; dig down with navigation.descend_stairs and look for stone bricks', { position: from, pickedUp }, 'STRONGHOLD_BELOW')
        }
        const dir = { x: dx / horizontal, z: dz / horizontal }
        eyeThrows.push({ from, dir, at: Date.now() })
        const bearing = Math.round(((Math.atan2(dir.x, -dir.z) * 180 / Math.PI) + 360) % 360)
        const evidence: Record<string, unknown> = { from: { x: Math.round(from.x), z: Math.round(from.z) }, direction: { x: Math.round(dir.x * 100) / 100, z: Math.round(dir.z * 100) / 100 }, bearingDeg: bearing, throws: eyeThrows.length, pickedUp }
        for (let i = eyeThrows.length - 2; i >= 0; i--) {
          const fix = triangulate(eyeThrows[i]!, eyeThrows[eyeThrows.length - 1]!)
          if (fix) {
            const distance = Math.hypot(fix.x - from.x, fix.z - from.z)
            return ok(startedAt, `Stronghold estimated near X ${Math.round(fix.x)} Z ${Math.round(fix.z)} (~${Math.round(distance)} blocks); travel there, throw again when close, then dig down`, { ...evidence, estimate: { x: Math.round(fix.x), z: Math.round(fix.z) }, distance: Math.round(distance), crossingAngleDeg: Math.round(fix.angleDeg) }, 'STRONGHOLD_ESTIMATED')
          }
        }
        const side = { x: -dir.z, z: dir.x }
        return ok(startedAt, `Eye flew toward bearing ${bearing}°. For a position fix, walk ~150 blocks sideways (e.g. to X ${Math.round(from.x + side.x * 150)} Z ${Math.round(from.z + side.z * 150)}) and throw again`, evidence, 'STRONGHOLD_DIRECTION')
      }
    }
  ]
}

// The helpers live in exploration-helpers.ts, exploration-shelter.ts and exploration-structures.ts; this file keeps the
// old import path and re-exports every name it used to export.
export { cardinalVec, yawToCardinal, oreNames, pickaxeReserve, pickaxeUsesLeft, pickaxeReserveFor, undergroundKit, waterInCells, ensureFloor, stepInto } from './exploration-helpers.js'
export type { Cardinal } from './exploration-helpers.js'
export { shelterFillers, digInShelter } from './exploration-shelter.js'
export { structureMarkers, triangulate } from './exploration-structures.js'
