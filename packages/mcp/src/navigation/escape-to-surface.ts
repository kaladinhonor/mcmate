// navigation.escape_to_surface. Moved from navigation-skills.ts (Gorev 16).
import { z } from 'zod'
import type { Vec3, SkillResult } from '../contracts.js'
import { shaftAt } from '../mine-shafts.js'
import { ok, failed, blockInCell } from '../skill-result.js'
import { disposableScaffoldNames, escapeStepSupportLegacy, k, nearestCardinal, outUnderSky, verifySettledElevation } from './shared.js'
import type { SkillDefinition } from '../skills.js'

// skills: the whole navigation pack (escape_to_surface hands over to navigation.hand_stair_up).
export function createEscapeToSurfaceSkills(skills: () => SkillDefinition[]): SkillDefinition[] {
  return [
    {
      id: 'navigation.escape_to_surface',
      version: 4,
      category: 'navigation',
      description: 'Rescue a stuck/trapped player by climbing upward from a cave, tunnel, pit or open vertical shaft using human-equivalent jump/pillar/tower/staircase actions. Prefer an already visible walkable surface; if the shaft is already open, scaffold/pillar up directly; if a visible one-block surface cap remains, open it and pillar through using carried dirt/cobblestone/scaffolding; otherwise carve a bounded 1x2 ascending staircase from only currently visible blocks. Without any pickaxe it digs a hand staircase (navigation.hand_stair_up: never a tower, so also on strict servers), ~8 s per stone block; ESCAPE_PROGRESS: call again. Staircase steps count only after settled vertical elevation is verified, so horizontal movement cannot be misreported as escape progress. Re-run if a deep escape needs more progress. Inside a mine dug by navigation.descend_stairs it first walks back up that staircase to its entrance (no digging).',
      params: z.object({
        radius: z.number().min(4).max(20).default(10),
        maxSteps: z.number().int().min(1).max(16).default(8),
        timeBudgetMs: z.number().int().min(5000).max(28000).default(22000)
      }),
      execute: async (ctx, p) => {
        const { body } = ctx
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        const initial = await body.observe()
        const initialY = initial.position.y
        const scaffoldItems = disposableScaffoldNames.filter((name) => initial.inventory.some((item) => item.name === name && item.count > 0))
        const evidence: Record<string, unknown> = { startedAt: initial.position, strategy: 'search', mined: [], stairSteps: 0, stairVerticalGains: [], scaffoldItems }
        const minedEvidence = evidence.mined as Array<{ name: string; position: Vec3 }>
        const stairVerticalGains = evidence.stairVerticalGains as number[]

        // In a mine with a known staircase a player walks back out the way
        // they came (along the tunnel to the stairs, then up them) instead of
        // carving a new exit (and a new hole) upward.
        const route = (initial.skyLight ?? 0) < 14 ? shaftAt(initial.position, 96) : undefined
        if (route && route.shaft.cells.length > 1) {
          const entrance = route.shaft.cells[0]!
          const joint = route.shaft.cells[route.index]!
          const flat = (a: Vec3, b: Vec3): number => Math.hypot(a.x + 0.5 - b.x, a.z + 0.5 - b.z)
          // Leave ~4s of the budget: the call must return before the MCP action deadline.
          const remaining = (): number => Math.max(2000, Math.min(14_000, deadline - Date.now() - 4000))
          if (entrance.y > initialY + 1) {
            let here = initial.position
            if (flat(joint, here) > 2.5) {
              await body.executePrimitive({ type: 'goto', position: { x: joint.x + 0.5, y: joint.y, z: joint.z + 0.5 }, tolerance: 1.5, timeoutMs: remaining() })
              here = (await body.observe()).position
            }
            const atJoint = flat(joint, here) <= 2.5 && Math.abs(here.y - joint.y) <= 2
            if (atJoint && deadline - Date.now() > 3500) {
              await body.executePrimitive({ type: 'goto', position: { x: entrance.x + 0.5, y: entrance.y, z: entrance.z + 0.5 }, tolerance: 1, timeoutMs: remaining() })
              here = (await body.observe()).position
            }
            const shaftEvidence = { ...evidence, strategy: 'known_staircase', entrance, joint, settledAt: here }
            if (flat(entrance, here) <= 1.6 && Math.abs(here.y - entrance.y) <= 1.2) {
              return ok(startedAt, 'Walked back up the existing staircase to its entrance', shaftEvidence)
            }
            const closer = flat(joint, initial.position) - flat(joint, here)
            if (here.y - initialY >= 2 || closer >= 4) {
              const where = here.y - initialY >= 2 ? `climbing the existing staircase (y${Math.floor(here.y)} of ${entrance.y})` : `walking back through the tunnel to the staircase (${Math.round(flat(joint, here))} blocks left)`
              return { ok: true, code: 'ESCAPE_PROGRESS', retryable: true, message: `${where}; call again`, startedAt, endedAt: Date.now(), evidence: { ...shaftEvidence, advanced: true } }
            }
            evidence.knownStaircase = { entrance, joint, walked: false }
          }
        }

        // A higher ledge that is still inside the pit/cave is progress, not an escape: the job keeps climbing.
        const surfaceOr = async (state: { position: Vec3; skyLight?: number }, message: string, extra: Record<string, unknown>): Promise<SkillResult> => {
          if (await outUnderSky(body, state)) return ok(startedAt, message, extra)
          return { ok: true, code: 'ESCAPE_PROGRESS', retryable: true, message: `${message}, but still below the sky (y${Math.floor(state.position.y)}); call again`, startedAt, endedAt: Date.now(), evidence: { ...extra, advanced: true } }
        }
        const visibleSurfaceCandidates = async () => {
          const state = await body.observe()
          const blocks = await body.queryBlocks({ radius: p.radius, visibleOnly: true, limit: 768 })
          return { state, candidates: blocks
            .filter((block) => block.exposedFaces.includes('up') && block.position.y + 1 > state.position.y + 0.45)
            .filter((block) => !/lava|fire|magma_block|cactus|campfire|powder_snow|sweet_berry_bush|pointed_dripstone/.test(block.name))
            .map((block) => ({
              block,
              target: { x: block.position.x + 0.5, y: block.position.y + 1, z: block.position.z + 0.5 },
              horizontal: Math.hypot(block.position.x + 0.5 - state.position.x, block.position.z + 0.5 - state.position.z),
              rise: block.position.y + 1 - state.position.y
            }))
            .sort((a, b) => a.rise - b.rise || a.horizontal - b.horizontal) }
        }

        // First use normal movement for any genuinely exposed higher surface.
        let scan = await visibleSurfaceCandidates()
        // Only surfaces that are really higher than where the escape started count: a "higher" target taken
        // from a lower intermediate position (after a failed staircase walk) reported success at the same
        // height forever (Görev 4 döngü 5: y21 -> y21 "escapes" in a loop).
        const left = (): number => deadline - Date.now()
        for (const candidate of scan.candidates.filter((x) => !x.block.exposedFaces.includes('down') && x.target.y >= initialY + 0.9).slice(0, 4)) {
          // Keep time for at least one carved stair step after the route attempts.
          if (left() < 6000) break
          const moved = await body.executePrimitive({ type: 'goto', position: candidate.target, tolerance: 0.7, timeoutMs: Math.min(3000, left() - 4500) })
          if (moved.ok) {
            const settled = await verifySettledElevation(body, Math.max(candidate.target.y - 0.7, initialY + 0.9))
            if (settled.ok) return await surfaceOr(settled.state, 'Reached a visible higher surface without digging', { ...evidence, strategy: 'visible_surface', target: candidate.target, settledAt: settled.state.position })
          }
        }

        // If the ceiling/cap has already been opened, normal Pathfinder may
        // still reject a short vertical shaft even though the player can tower
        // straight up with dirt/cobblestone. Try that explicitly before
        // looking for a block to mine or inventing a horizontal tunnel.
        if (scaffoldItems.length > 0) {
          const openShaftTargets = scan.candidates
            .filter((candidate) => candidate.horizontal <= 2.75 && candidate.rise >= 1.25 && candidate.rise <= 12)
            .slice(0, 6)
          for (const candidate of openShaftTargets) {
            if (left() < 3000) break
            const climbed = await body.executePrimitive({
              type: 'goto_with_scaffold',
              position: candidate.target,
              tolerance: 0.7,
              timeoutMs: Math.min(7000, Math.max(1200, left() - 1500)),
              scaffoldItems
            })
            if (climbed.ok) {
              const settled = await verifySettledElevation(body, candidate.target.y - 0.75)
              if (settled.ok) {
                return ok(startedAt, 'Escaped an open vertical shaft using a short pillar climb', {
                  ...evidence,
                  strategy: 'open_shaft_pillar',
                  target: candidate.target,
                  settledAt: settled.state.position,
                  climb: climbed.evidence
                })
              }
            }
          }
        }

        // A block with both top and underside exposed is a visible cap between
        // the agent and open space. Opening that cap and using a bounded 1x1
        // scaffold climb is both faster and less destructive than a long tunnel.
        if (scaffoldItems.length > 0) {
          const caps = scan.candidates
            .filter((candidate) => candidate.block.exposedFaces.includes('down') && candidate.horizontal <= 2.75 && candidate.rise <= 10)
            .slice(0, 4)
          for (const candidate of caps) {
            if (left() < 4000) break
            const opened = await body.executePrimitive({ type: 'mine', position: candidate.block.position, collectDrops: false })
            if (!opened.ok) continue
            minedEvidence.push({ name: candidate.block.name, position: candidate.block.position })
            const climbed = await body.executePrimitive({
              type: 'goto_with_scaffold', position: candidate.target, tolerance: 0.9,
              timeoutMs: Math.min(7000, Math.max(1000, left() - 1500)), scaffoldItems
            })
            if (climbed.ok) {
              const settled = await verifySettledElevation(body, candidate.target.y - 0.75)
              if (settled.ok) return ok(startedAt, 'Escaped through a visible surface cap using a short scaffold climb', { ...evidence, strategy: 'surface_cap_pillar', target: candidate.target, settledAt: settled.state.position, climb: climbed.evidence })
            }
          }
        }

        // Fall back to a normal Minecraft staircase: one block horizontally and
        // one block upward per step, clearing feet then head. Every break still
        // passes the body-level line-of-sight guard, so this cannot tunnel
        // through blocks the agent cannot currently see.
        scan = await visibleSurfaceCandidates()
        const guide = scan.candidates[0]
        const direction = guide
          ? nearestCardinal(guide.target.x - scan.state.position.x, guide.target.z - scan.state.position.z)
          : nearestCardinal(-Math.sin(scan.state.yaw), -Math.cos(scan.state.yaw))
        evidence.strategy = 'ascending_staircase'
        evidence.direction = direction

        // Without a pickaxe a carved step (three cells) is dug by hand one block at a time: the hand staircase
        // (navigation.hand_stair_up) keeps its plan across calls and never places a block under the player, so
        // it is the same on strict servers (no 1x1 tower) and elsewhere (Gorev 4: 11 NO_PICKAXE_CLIMB_FAILED,
        // the old hand tower was refused on public_strict every time).
        if (!initial.inventory.some((item) => /_pickaxe$/.test(item.name)) && left() > 2_500) {
          const stair = skills().find((skill) => skill.id === 'navigation.hand_stair_up')!
          const climbed = await stair.execute(ctx, { maxSteps: 4, timeBudgetMs: Math.max(3_000, left() - 300), restart: false })
          const code = climbed.code === 'OK' ? 'OK' : climbed.code === 'STAIR_PROGRESS' ? 'ESCAPE_PROGRESS' : climbed.code
          return { ...climbed, code, evidence: { ...evidence, ...climbed.evidence, strategy: 'hand_stair' } }
        }

        // A step needs something to stand on: the block ahead at the current
        // foot level must be solid. Along a mining tunnel that cell is air, so
        // prefer the guide direction but turn into solid rock when needed.
        const cardinals = [direction, { x: direction.z, z: -direction.x }, { x: -direction.z, z: direction.x }, { x: -direction.x, z: -direction.z }]
        let stepDirection = direction
        // Columns whose blocks pathfinder refuses to break (next to water/lava, under gravel): turn instead of giving up.
        const unsafeDirections = new Set<string>()
        // The cell the last verified step landed in. A player standing on a step's edge can have
        // floor(position) in the pit column below; every later step must be planned from the step cell.
        let stepCell: { x: number; z: number } | undefined
        let sidesteps = 0
        let sidestepped = false
        const sidestepLog: string[] = []
        const cellOfState = (state: Awaited<ReturnType<typeof body.observe>>) => {
          if (stepCell && Math.abs(state.position.x - (stepCell.x + 0.5)) <= 1.05 && Math.abs(state.position.z - (stepCell.z + 0.5)) <= 1.05) return stepCell
          return { x: Math.floor(state.position.x), z: Math.floor(state.position.z) }
        }
        const chooseStepDirection = async (state: Awaited<ReturnType<typeof body.observe>>) => {
          const here = cellOfState(state)
          const fx = here.x
          const fy = Math.floor(state.position.y + 0.05)
          const fz = here.z
          const around = await body.queryBlocks({ center: { x: fx + 0.5, y: fy + 0.5, z: fz + 0.5 }, radius: 1.8, visibleOnly: true, limit: 64 })
          const solidAt = (x: number, y: number, z: number) => around.some((block) => block.position.x === x && block.position.y === y && block.position.z === z
            && !/^(?:air|cave_air|water|lava|fire|soul_fire)$|(?:torch|sign|flower|short_grass|tall_grass|fern|vine|snow|carpet|rail|button|pressure_plate)$/.test(block.name))
          const ordered = [stepDirection, ...cardinals.filter((entry) => entry.x !== stepDirection.x || entry.z !== stepDirection.z)]
            .filter((entry) => !unsafeDirections.has(`${entry.x},${entry.z}`))
          return ordered.find((entry) => solidAt(fx + entry.x, fy, fz + entry.z)) ?? ordered[0] ?? stepDirection
        }

        // A step that fails after earlier steps already gained verified height
        // is progress, not failure: report ESCAPE_PROGRESS so the planner
        // simply calls again instead of abandoning a working staircase.
        // ok:true: partial height is success, so the repeated-failure ledger never blocks the next leg.
        const progressOr = async (failure: ReturnType<typeof failed>) => {
          const now = await body.observe()
          const gained = now.position.y - initialY
          if (gained < 1) return failure
          return { ...ok(startedAt, `Surface escape made ${gained.toFixed(1)} blocks of vertical progress; call again to continue (last step: ${failure.code})`, {
            ...evidence, final: now.position, verticalGain: gained, lastStepFailure: { code: failure.code, message: failure.message }
          }), code: 'ESCAPE_PROGRESS', retryable: true }
        }

        // Budget used up (or maxSteps done): height gained, or cells cleared for the next call, is progress (ok so
        // the repeated-failure ledger never blocks it); a call that did neither says so plainly.
        const outOfTime = async (where: string): Promise<SkillResult> => {
          const now = await body.observe()
          const gained = now.position.y - initialY
          const done = { ...evidence, final: now.position, verticalGain: gained }
          if (gained >= 0.9) return { ...ok(startedAt, `Surface escape made ${gained.toFixed(1)} blocks of vertical progress${where ? ` (time ran out ${where})` : ''}; call again to continue`, done), code: 'ESCAPE_PROGRESS', retryable: true }
          if (minedEvidence.length > 0) return { ...ok(startedAt, `Cleared ${minedEvidence.length} stair cell(s) but no step up yet${where ? ` (time ran out ${where})` : ''}; call again to continue`, { ...done, advanced: true }), code: 'ESCAPE_PROGRESS', retryable: true }
          return failed(startedAt, 'ESCAPE_NO_PROGRESS', `No height gained and nothing dug in this call (${where || 'time used by route attempts'}); try another direction or navigation.hand_stair_up`, true, done)
        }

        // A new call has no stepCell: a player left on a step's edge has floor(position) over the pit
        // below, and planning from there aimed the next step diagonally (live: 2nd leg PATH_NOT_FOUND).
        // Stand on the cell that actually holds the player up.
        {
          const now = await body.observe()
          const fy = Math.floor(now.position.y + 0.05)
          const center = { x: Math.floor(now.position.x), z: Math.floor(now.position.z) }
          const solidFloor = async (c: { x: number; z: number }): Promise<boolean> => {
            const floor = await blockInCell(body, { x: c.x, y: fy - 1, z: c.z })
            return !!floor && floor.collision !== false && !/water|lava/.test(floor.name)
          }
          if (!await solidFloor(center)) {
            for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) {
              const c = { x: Math.floor(now.position.x + dx), z: Math.floor(now.position.z + dz) }
              if (!stepCell && (c.x !== center.x || c.z !== center.z) && await solidFloor(c)) stepCell = c
            }
          }
        }

        // A step (goto, up to three digs, retry goto, walk-in jump) can take ~5 s: never start one the budget cannot finish,
        // or the MCP action timeout aborts mid-step and the planner sees ACTION_TIMEOUT instead of the progress made.
        for (let step = 0; step < p.maxSteps && Date.now() < deadline - 4500; step++) {
          const state = await body.observe()
          const stepStartY = state.position.y
          stepDirection = await chooseStepDirection(state)
          const here = cellOfState(state)
          const baseX = here.x + stepDirection.x
          const baseZ = here.z + stepDirection.z
          const feetY = Math.floor(state.position.y) + 1
          const target = { x: baseX + 0.5, y: feetY, z: baseZ + 0.5 }
          const minimumStepY = Math.floor(stepStartY) + 0.7

          // Gorev 13: a step needs a floor. In a flooded pit (one layer of water over stone, live-grim-su) every
          // neighbouring floor at the current level is water, so the step had nothing to stand on: the only "progress"
          // was a jump apex counted as settled (vy ~0), and since goto waits for the landing (Gorev 11) the bot fell
          // back every time. A player puts a block into the water beside them and steps onto it (not a tower: the
          // block goes beside the feet, never under the player). Old behaviour: MCAI_ESCAPE_STEP_SUPPORT_LEGACY=1.
          if (!escapeStepSupportLegacy() && scaffoldItems.length > 0 && left() > 3000) {
            const floorCell = { x: baseX, y: feetY - 1, z: baseZ }
            const floor = await blockInCell(body, floorCell)
            const fluidFloor = !!floor && /^(?:water|bubble_column)$/.test(floor.name)
            const openFloor = !floor && (state.inWater === true)
            if (fluidFloor || openFloor) {
              const item = disposableScaffoldNames.find((name) => (state.inventory ?? []).some((entry) => entry.name === name && entry.count > 0))
              if (item) {
                const placed = await body.executePrimitive({ type: 'place', item, position: floorCell })
                const supports = (evidence.stepSupports as unknown[] | undefined) ?? []
                supports.push({ position: floorCell, item, code: placed.code })
                evidence.stepSupports = supports
              }
            }
          }

          let moved = await body.executePrimitive({ type: 'goto', position: target, tolerance: 0.6, timeoutMs: 1800 })
          let settled = moved.ok ? await verifySettledElevation(body, minimumStepY, 550) : undefined
          if (!moved.ok || !settled?.ok) {
            // Stepping up needs three clear cells: the block above the
            // player's own head (the jump arc) plus feet and head space in the
            // next column. Without the first, a low tunnel ceiling stops the
            // jump and the step fails ~1.4 blocks short of its target.
            const headroom = { x: here.x, y: feetY + 1, z: here.z }
            let turnAway = false
            for (const position of [headroom, { x: baseX, y: feetY, z: baseZ }, { x: baseX, y: feetY + 1, z: baseZ }]) {
              if (left() < 1500) break
              const visible = await body.queryBlocks({ center: position, radius: 2.25, visibleOnly: true, limit: 64 })
              const block = visible.find((entry) => k(entry.position) === k(position))
              if (!block) continue
              const mined = await body.executePrimitive({ type: 'mine', position, collectDrops: false })
              if (!mined.ok && mined.code === 'UNSAFE_TO_BREAK' && position === headroom && sidesteps < 3) {
                // Gravel/sand or liquid over the block above the head: a player moves one cell aside (digging the
                // two cells at the current level) and climbs from there (Görev 4 döngü 10: y48 loop).
                const fy = Math.floor(state.position.y + 0.05)
                const airy = (name?: string) => !name || /^(?:air|cave_air|void_air)$/.test(name)
                for (const side of cardinals) {
                  if (unsafeDirections.has(`${side.x},${side.z}`) || Date.now() >= deadline - 6000) continue
                  const sx = here.x + side.x
                  const sz = here.z + side.z
                  let open = true
                  // Human perception: the side cell's floor is buried until the cells above it are dug, so dig first,
                  // then look at the floor (a pit there just means trying the next side).
                  for (const yy of [fy + 1, fy]) {
                    const cellBlock = await blockInCell(body, { x: sx, y: yy, z: sz })
                    if (airy(cellBlock?.name)) continue
                    if (/water|lava/.test(cellBlock!.name)) { open = false; break }
                    const cleared = await body.executePrimitive({ type: 'mine', position: { x: sx, y: yy, z: sz }, collectDrops: false })
                    if (!cleared.ok) { sidestepLog.push(`${sx},${yy},${sz}:${cleared.code}`); open = false; break }
                    minedEvidence.push({ name: cellBlock!.name, position: { x: sx, y: yy, z: sz } })
                  }
                  if (!open) continue
                  const floorCell = await blockInCell(body, { x: sx, y: fy - 1, z: sz })
                  if (!floorCell || airy(floorCell.name) || /water|lava/.test(floorCell.name)) { sidestepLog.push(`${sx},${sz}:floor ${floorCell?.name}`); continue }
                  const moved = await body.executePrimitive({ type: 'goto', position: { x: sx + 0.5, y: fy, z: sz + 0.5 }, tolerance: 0.45, timeoutMs: 2500 })
                  if (moved.ok) { stepCell = { x: sx, z: sz }; sidestepped = true; sidestepLog.push(`${sx},${sz}:ok`); break }
                  sidestepLog.push(`${sx},${sz}:goto ${moved.code}`)
                }
                if (sidestepped) { sidesteps++; sidestepped = false; turnAway = true; break }
              }
              if (!mined.ok && mined.code === 'UNSAFE_TO_BREAK' && position !== headroom && unsafeDirections.size < 3) {
                unsafeDirections.add(`${stepDirection.x},${stepDirection.z}`)
                turnAway = true
                break
              }
              if (!mined.ok) return await progressOr(failed(startedAt, 'STAIR_CLEAR_FAILED', mined.message, true, { ...evidence, failure: mined.code, position, sidestepLog }))
              minedEvidence.push({ name: block.name, position })
            }
            if (turnAway) continue
            if (left() < 1500) return await outOfTime('after clearing the step cells')
            moved = await body.executePrimitive({ type: 'goto', position: target, tolerance: 0.6, timeoutMs: Math.min(3000, Math.max(1000, left() - 1000)) })
            settled = moved.ok ? await verifySettledElevation(body, minimumStepY, 650) : undefined
            if ((!moved.ok || !settled?.ok) && left() > 2000) {
              // Pathfinder often stops ~1.4 blocks short of a freshly carved
              // step. A player just walks into it while jumping.
              await body.executePrimitive({ type: 'look_at', position: { x: target.x, y: target.y + 1.2, z: target.z } })
              await body.executePrimitive({ type: 'set_control', control: 'forward', state: true })
              await body.executePrimitive({ type: 'set_control', control: 'jump', state: true })
              await body.executePrimitive({ type: 'wait', ms: 650 })
              await body.executePrimitive({ type: 'set_control', control: 'jump', state: false })
              await body.executePrimitive({ type: 'set_control', control: 'forward', state: false })
              const hopped = await verifySettledElevation(body, minimumStepY, 600)
              const offset = Math.hypot(hopped.state.position.x - target.x, hopped.state.position.z - target.z)
              if (hopped.ok && offset <= 0.9) {
                settled = hopped
                moved = { ...moved, ok: true, code: 'OK', message: 'Stepped up by walking and jumping' }
              }
            }
            if ((!moved.ok || !settled?.ok) && scaffoldItems.length > 0 && left() > 2500) {
              moved = await body.executePrimitive({
                type: 'goto_with_scaffold', position: target, tolerance: 0.6,
                timeoutMs: Math.min(4500, Math.max(1000, left() - 1000)), scaffoldItems
              })
              settled = moved.ok ? await verifySettledElevation(body, minimumStepY, 700) : undefined
            }
            if (!moved.ok) return await progressOr(failed(startedAt, 'STAIR_STEP_FAILED', moved.message, true, { ...evidence, failure: moved.code, target }))
            if (!settled?.ok) {
              const afterFailedStep = settled?.state ?? await body.observe()
              return await progressOr(failed(
                startedAt,
                'STAIR_NO_VERTICAL_PROGRESS',
                `Stair movement reached the horizontal target but did not gain verified elevation (y ${stepStartY.toFixed(2)} -> ${afterFailedStep.position.y.toFixed(2)})`,
                true,
                { ...evidence, failure: 'NO_VERTICAL_PROGRESS', target, stepStartY, finalY: afterFailedStep.position.y }
              ))
            }
          }
          const settledState = settled?.state ?? await body.observe()
          const stepGain = settledState.position.y - stepStartY
          if (stepGain < 0.45) {
            return await progressOr(failed(
              startedAt,
              'STAIR_NO_VERTICAL_PROGRESS',
              `Stair step did not produce enough settled elevation (gain ${stepGain.toFixed(2)})`,
              true,
              { ...evidence, failure: 'NO_VERTICAL_PROGRESS', target, stepStartY, finalY: settledState.position.y, stepGain }
            ))
          }
          evidence.stairSteps = Number(evidence.stairSteps) + 1
          stairVerticalGains.push(stepGain)
          stepCell = { x: baseX, z: baseZ }

          const higher = await visibleSurfaceCandidates()
          for (const candidate of higher.candidates.slice(0, 4)) {
            if (left() < 3000) break
            const moved = await body.executePrimitive({ type: 'goto', position: candidate.target, tolerance: 0.7, timeoutMs: Math.min(2500, left() - 2000) })
            if (moved.ok && candidate.target.y >= initialY + 1) {
              const settled = await verifySettledElevation(body, candidate.target.y - 0.7)
              if (settled.ok) return await surfaceOr(settled.state, 'Reached a visible higher surface after carving an ascending staircase', { ...evidence, target: candidate.target, settledAt: settled.state.position })
            }
          }
        }
        return await outOfTime('')
      }
    }
  ]
}
