// navigation.hand_stair_up. Moved from navigation-skills.ts (Gorev 16).
import { z } from 'zod'
import type { Vec3, Body, SkillResult } from '../contracts.js'
import type { SkillDefinition } from '../skills.js'
import { blockInCell, ok, failed } from '../skill-result.js'
import { cardinalSteps, disposableScaffoldNames, handDigMs, handNeverDig, handStairCells, handStairState, isAirLike, k, outUnderSky, verifySettledElevation } from './shared.js'

export function createHandStairSkill(): SkillDefinition {
  return {
    id: 'navigation.hand_stair_up',
    version: 1,
    category: 'navigation',
    description: 'Climb out of a cave, pit or sealed cell WITHOUT a pickaxe and without towering: digs a 1-wide staircase by hand, one block at a time (stone ~8 s, deepslate ~16 s), always first the block above your head, then the feet and head cells of the next column, then steps up. Works on strict servers (no block placed under yourself). Returns STAIR_PROGRESS (call again or run with background:true; the plan continues) or OK once the sky is open. Avoids ores, liquids and falling gravel/sand (turns or side-steps). With a pickaxe prefer navigation.escape_to_surface.',
    params: z.object({
      maxSteps: z.number().int().min(1).max(12).default(6),
      timeBudgetMs: z.number().int().min(5000).max(28000).default(14000),
      restart: z.boolean().default(false)
    }),
    execute: async ({ body, signal }, p) => {
      const startedAt = Date.now()
      const deadline = startedAt + p.timeBudgetMs
      const left = (): number => deadline - Date.now()
      const initial = await body.observe()
      const initialY = initial.position.y
      const carried = new Set(initial.inventory.map((item) => item.name))
      const scaffold = disposableScaffoldNames.find((name) => carried.has(name))
      const plan = handStairState
      const fresh = p.restart || !plan.anchor || Date.now() - plan.at > 10 * 60_000 || Math.hypot(plan.anchor.x - initial.position.x, plan.anchor.y - initial.position.y, plan.anchor.z - initial.position.z) > 2.5
      if (fresh) { plan.dir = undefined; plan.stepCell = undefined }
      const dug: Array<{ name: string; position: Vec3 }> = []
      const log: string[] = []
      const unsafe = new Set<string>()
      let steps = 0
      let sidesteps = 0
      let digsThisCall = 0
      const evidenceOf = (now: Vec3) => ({ strategy: 'hand_stair', start: initial.position, final: now, verticalGain: now.y - initialY, steps, dug, direction: plan.dir, log: log.slice(-8) })

      const openSky = (state: Awaited<ReturnType<Body['observe']>>): Promise<boolean> => outUnderSky(body, state)
      // The cell that actually holds the player (an edge stance can floor into the pit column).
      const standingCell = async (state: Awaited<ReturnType<Body['observe']>>): Promise<{ x: number; z: number }> => {
        const fy = Math.floor(state.position.y + 0.05)
        const solid = async (c: { x: number; z: number }) => { const b = await blockInCell(body, { x: c.x, y: fy - 1, z: c.z }); return !!b && b.collision !== false && !/water|lava/.test(b.name) }
        if (plan.stepCell && Math.abs(state.position.x - (plan.stepCell.x + 0.5)) <= 1.05 && Math.abs(state.position.z - (plan.stepCell.z + 0.5)) <= 1.05 && await solid(plan.stepCell)) return plan.stepCell
        const center = { x: Math.floor(state.position.x), z: Math.floor(state.position.z) }
        if (await solid(center)) return center
        for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) {
          const c = { x: Math.floor(state.position.x + dx), z: Math.floor(state.position.z + dz) }
          if ((c.x !== center.x || c.z !== center.z) && await solid(c)) return c
        }
        return center
      }
      const liquidTouches = async (cells: Vec3[]): Promise<boolean> => {
        const liquids = await body.queryBlocks({ center: cells[0]!, radius: 3.5, names: ['water', 'lava'], visibleOnly: true, limit: 32 })
        return liquids.some((b) => cells.some((c) => Math.abs(b.position.x - c.x) + Math.abs(b.position.y - c.y) + Math.abs(b.position.z - c.z) <= 1))
      }
      const finish = async (failure?: SkillResult): Promise<SkillResult> => {
        const now = await body.observe()
        const gained = now.position.y - initialY
        plan.anchor = now.position
        plan.at = Date.now()
        if (await openSky(now)) return ok(startedAt, `Out under open sky after ${steps} hand-dug step(s) (+${gained.toFixed(1)} blocks)`, evidenceOf(now.position))
        if (gained >= 0.9) return { ...ok(startedAt, `Hand staircase: +${gained.toFixed(1)} blocks (${steps} step(s), ${dug.length} block(s) dug by hand)${failure ? `, then ${failure.code}` : ''}; call again to continue`, evidenceOf(now.position)), code: 'STAIR_PROGRESS', retryable: true }
        if (dug.length > 0) return { ...ok(startedAt, `Hand staircase: dug ${dug.length} block(s) by hand, no step up yet${failure ? ` (${failure.code})` : ''}; call again to continue`, { ...evidenceOf(now.position), advanced: true }), code: 'STAIR_PROGRESS', retryable: true }
        return failure ?? failed(startedAt, 'HAND_STAIR_NO_PROGRESS', 'No block dug and no step made in this call', true, evidenceOf(now.position))
      }
      /** Dig one cell by hand if it is solid; 'time' when it does not fit the budget. */
      const digCell = async (cell: Vec3): Promise<'clear' | 'dug' | 'time' | 'unsafe' | 'never' | 'failed'> => {
        const block = await blockInCell(body, cell)
        if (!block || block.collision === false || isAirLike(block.name)) return 'clear'
        if (handNeverDig.test(block.name) || (block.hardness ?? 99) > 3) return 'never'
        const ms = handDigMs(block, carried)
        // The first dig of a call may use the action deadline's slack (budget + ~6s): deepslate takes ~16s by hand.
        const fits = left() >= ms + 800 || (digsThisCall === 0 && Date.now() - startedAt < 2500 && ms <= 16_500)
        if (!fits) return 'time'
        const mined = await body.executePrimitive({ type: 'mine', position: cell, collectDrops: false })
        digsThisCall++
        if (!mined.ok) {
          log.push(`${k(cell)}:${mined.code}`)
          return mined.code === 'UNSAFE_TO_BREAK' ? 'unsafe' : 'failed'
        }
        dug.push({ name: block.name, position: cell })
        const after = await blockInCell(body, cell)
        return !after || after.collision === false || isAirLike(after.name) ? 'dug' : 'failed'
      }

      while (steps < p.maxSteps && left() > 1500) {
        if (signal?.aborted) return failed(startedAt, 'ACTION_CANCELLED', signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Hand stair cancelled'), false, evidenceOf((await body.observe()).position))
        const state = await body.observe()
        if (await openSky(state)) break
        const here = await standingCell(state)
        const feetY = Math.floor(state.position.y + 0.05)
        // Direction: keep the plan; otherwise a column whose foot block is solid (the step), no liquid touching
        // the three cells, preferring the fewest blocks to dig.
        let dir = plan.dir && !unsafe.has(`${plan.dir.x},${plan.dir.z}`) ? plan.dir : undefined
        const cellsFor = (d: { x: number; z: number }) => handStairCells(here, feetY, d)
        if (dir) {
          const support = await blockInCell(body, cellsFor(dir).support)
          if (!support || support.collision === false || isAirLike(support.name)) dir = undefined
        }
        if (!dir) {
          let best: { d: { x: number; z: number }; cost: number } | undefined
          for (const d of cardinalSteps) {
            if (unsafe.has(`${d.x},${d.z}`)) continue
            const c = cellsFor(d)
            const support = await blockInCell(body, c.support)
            const supportSolid = !!support && support.collision !== false && !isAirLike(support.name) && !/water|lava/.test(support.name)
            if (!supportSolid && !scaffold) continue
            let cost = supportSolid ? 0 : 1
            let blocked = false
            for (const cell of [c.nextFeet, c.nextHead]) {
              const b = await blockInCell(body, cell)
              if (!b || isAirLike(b.name) || b.collision === false) continue
              if (handNeverDig.test(b.name) || (b.hardness ?? 99) > 3) { blocked = true; break }
              cost += b.hardness ?? 2
            }
            if (blocked || await liquidTouches([c.nextFeet, c.nextHead, c.jumpArc])) continue
            if (!best || cost < best.cost) best = { d, cost }
          }
          dir = best?.d
        }
        if (!dir) return await finish(failed(startedAt, 'HAND_STAIR_BLOCKED', 'No side to dig a hand staircase: every direction has liquid, ores/hard blocks or no floor for the step. Try navigation.escape_danger or get a pickaxe.', true, evidenceOf(state.position)))
        plan.dir = dir
        const cells = cellsFor(dir)
        // Support missing (cave floor gap): place a block beside the feet level, not under yourself.
        const support = await blockInCell(body, cells.support)
        if ((!support || support.collision === false || isAirLike(support.name)) && scaffold) {
          const placed = await body.executePrimitive({ type: 'place', item: scaffold, position: cells.support })
          if (!placed.ok) { unsafe.add(`${dir.x},${dir.z}`); plan.dir = undefined; log.push(`support:${placed.code}`); continue }
        }
        let outcome: 'go' | 'time' | 'turn' | 'sidestep' = 'go'
        for (const [label, cell] of [['jumpArc', cells.jumpArc], ['nextFeet', cells.nextFeet], ['nextHead', cells.nextHead]] as const) {
          const result = await digCell(cell)
          if (result === 'clear' || result === 'dug') continue
          if (result === 'time') { outcome = 'time'; break }
          if (label === 'jumpArc') { outcome = result === 'unsafe' ? 'sidestep' : 'turn'; break }
          outcome = 'turn'
          break
        }
        if (outcome === 'time') return await finish()
        if (outcome === 'turn') { unsafe.add(`${dir.x},${dir.z}`); plan.dir = undefined; if (unsafe.size >= 4) return await finish(failed(startedAt, 'HAND_STAIR_BLOCKED', 'Every direction is blocked for a hand staircase', true, evidenceOf(state.position))); continue }
        if (outcome === 'sidestep') {
          // Gravel/sand or liquid over the block above the head: move one cell aside (two cells at the current level) first.
          if (sidesteps >= 2) return await finish(failed(startedAt, 'HAND_STAIR_UNSAFE_OVERHEAD', 'Falling blocks or liquid above the head in every nearby column', true, evidenceOf(state.position)))
          sidesteps++
          let moved = false
          for (const side of cardinalSteps) {
            if (side.x === dir.x && side.z === dir.z) continue
            const sx = here.x + side.x
            const sz = here.z + side.z
            const floor = await blockInCell(body, { x: sx, y: feetY - 1, z: sz })
            if (!floor || floor.collision === false || isAirLike(floor.name) || /water|lava/.test(floor.name)) continue
            if (await liquidTouches([{ x: sx, y: feetY, z: sz }, { x: sx, y: feetY + 1, z: sz }])) continue
            const head = await digCell({ x: sx, y: feetY + 1, z: sz })
            if (head === 'time') return await finish()
            if (head !== 'clear' && head !== 'dug') continue
            const feet = await digCell({ x: sx, y: feetY, z: sz })
            if (feet === 'time') return await finish()
            if (feet !== 'clear' && feet !== 'dug') continue
            const walked = await body.executePrimitive({ type: 'goto', position: { x: sx + 0.5, y: feetY, z: sz + 0.5 }, tolerance: 0.45, timeoutMs: Math.max(1000, Math.min(2500, left())) })
            if (walked.ok) { plan.stepCell = { x: sx, z: sz }; plan.dir = undefined; moved = true; log.push(`sidestep ${sx},${sz}`); break }
          }
          if (!moved) return await finish(failed(startedAt, 'HAND_STAIR_UNSAFE_OVERHEAD', 'Could not side-step away from falling blocks/liquid above the head', true, evidenceOf(state.position)))
          continue
        }
        if (left() < 1200) return await finish()
        // Step up: walk into the opened column; pathfinder often stops short, then walk in with one jump.
        const target = { x: cells.nextFeet.x + 0.5, y: cells.nextFeet.y, z: cells.nextFeet.z + 0.5 }
        const minimumY = feetY + 0.7
        let moved = await body.executePrimitive({ type: 'goto', position: target, tolerance: 0.6, timeoutMs: Math.max(1000, Math.min(2500, left() - 300)) })
        let settled = moved.ok ? await verifySettledElevation(body, minimumY, 600) : undefined
        if (!settled?.ok && left() > 1500) {
          await body.executePrimitive({ type: 'look_at', position: { x: target.x, y: target.y + 1.2, z: target.z } })
          await body.executePrimitive({ type: 'set_control', control: 'forward', state: true })
          await body.executePrimitive({ type: 'set_control', control: 'jump', state: true })
          await body.executePrimitive({ type: 'wait', ms: 650 })
          await body.executePrimitive({ type: 'set_control', control: 'jump', state: false })
          await body.executePrimitive({ type: 'set_control', control: 'forward', state: false })
          settled = await verifySettledElevation(body, minimumY, 600)
          moved = { ...moved, ok: settled.ok }
        }
        if (!settled?.ok) return await finish(failed(startedAt, 'STAIR_STEP_FAILED', `Opened the step but could not climb onto it (${moved.code})`, true, evidenceOf((await body.observe()).position)))
        steps++
        plan.stepCell = { x: cells.nextFeet.x, z: cells.nextFeet.z }
      }
      return await finish()
    }
  }
}
