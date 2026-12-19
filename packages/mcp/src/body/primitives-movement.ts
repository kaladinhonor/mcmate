// Movement primitives (flee, goto, breathe, swim/lava escape).
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import { Vec3 as McVec3 } from 'vec3'
import { lavaExitCells } from '../lava-avoid.js'
import { classifyActionError, classifyPathError } from '../mcp-guards.js'
import type { PrimitiveAction, SkillResult } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { now, liquidCost, Movements, goals, v } from './shared.js'

export async function runMovementPrimitive(body: MineflayerBody, bot: Bot, action: PrimitiveAction, startedAt: number, signal: AbortSignal): Promise<SkillResult | undefined> {
  switch (action.type) {
    case 'flee': {
      // Get away from threats without committing to a specific cell: the
      // goal is any standable node at least `distance` from every threat.
      // Picking concrete cells first failed hundreds of times because the
      // chosen cell was often unreachable while plenty of others were.
      const threats = action.from.map((p) => new McVec3(p.x, p.y, p.z))
      if (threats.length === 0) return body.fail(startedAt, 'NO_THREAT', 'No threat positions given', false)
      // Running away is the one situation where a strict profile sprints.
      body.sprintWindow.open(Math.min(30_000, action.timeoutMs ?? 15_000))
      const want = action.distance ?? 10
      const gapAt = (x: number, y: number, z: number): number => Math.min(...threats.map((t) => Math.hypot(x - t.x, y - t.y, z - t.z)))
      const gapNow = (): number => gapAt(bot.entity.position.x, bot.entity.position.y, bot.entity.position.z)
      const startGap = gapNow()
      if (startGap < want) {
        if ((bot.entity as any).isInWater) {
          const away = bot.entity.position.minus(threats[0]!)
          const len = Math.hypot(away.x, away.z) || 1
          await body.swimOut(bot, bot.entity.position.offset((away.x / len) * 6, 0, (away.z / len) * 6), signal)
        }
        bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
        const goal = {
          heuristic: (node: { x: number; y: number; z: number }) => Math.max(0, want - gapAt(node.x + 0.5, node.y, node.z + 0.5)),
          isEnd: (node: { x: number; y: number; z: number }) => gapAt(node.x + 0.5, node.y, node.z + 0.5) >= want,
          hasChanged: () => false,
          isValid: () => true
        }
        // P12: the pathfinder cannot move a player in lava (its simulation stops there): jump/walk straight
        // out first, and stop a flee that ends up in lava instead of standing in it until the timeout.
        // Old behaviour: MCAI_LAVA_ESCAPE_LEGACY=1.
        const lavaGuard = process.env.MCAI_LAVA_ESCAPE_LEGACY !== '1'
        const inLava = (): boolean => Boolean((bot.entity as any).isInLava)
        if (lavaGuard && inLava()) await body.escapeLava(bot, signal, 3_000, now())
        const fleeSignal = new AbortController()
        const relay = (): void => fleeSignal.abort(signal.reason)
        signal.addEventListener('abort', relay, { once: true })
        let hitLava = false
        const watch = (): void => { if (lavaGuard && !hitLava && inLava()) { hitLava = true; fleeSignal.abort(new Error('flee: in lava')) } }
        bot.on('physicsTick', watch)
        try {
          if (!(lavaGuard && inLava())) await body.pathfinderGoto(bot, goal, fleeSignal.signal, action.timeoutMs ?? 5_000, 'flee')
        } catch (error) {
          if (signal.aborted || (!hitLava && body.isAbortError(error))) throw error
        } finally {
          bot.removeListener('physicsTick', watch)
          signal.removeEventListener('abort', relay)
        }
        if (lavaGuard && inLava() && !signal.aborted) await body.escapeLava(bot, signal, 3_000, now())
      }
      const gap = gapNow()
      const evidence = { startGap: Number(startGap.toFixed(2)), gap: Number(gap.toFixed(2)), wanted: want }
      if (gap >= want - 0.5) return { ok: true, code: 'OK', message: `Fled to ${gap.toFixed(1)} blocks from the nearest threat`, startedAt, endedAt: now(), evidence, retryable: false }
      return body.fail(startedAt, gap - startGap >= 3 ? 'FLEE_PARTIAL' : 'FLEE_BLOCKED', `Only reached ${gap.toFixed(1)}/${want} blocks from the nearest threat (started at ${startGap.toFixed(1)})`, true, evidence)
    }
    case 'approach_item': {
      // Stand anywhere whose pickup box (player box grown by 1 block
      // horizontally, 0.5 vertically) holds the item. Walking to the
      // item's exact coordinate failed whenever it lay in a hole, on a
      // ledge or in a dug-out ceiling cell.
      const item = new McVec3(action.position.x, action.position.y, action.position.z)
      const inPickupBox = (x: number, y: number, z: number): boolean =>
        Math.abs(item.x - x) <= 1.15 && Math.abs(item.z - z) <= 1.15 && item.y >= y - 0.4 && item.y <= y + 2.2
      const here = (): boolean => inPickupBox(bot.entity.position.x, bot.entity.position.y, bot.entity.position.z)
      if (!here()) {
        bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
        const goal = {
          heuristic: (node: { x: number; y: number; z: number }) => Math.hypot(node.x + 0.5 - item.x, node.z + 0.5 - item.z) + Math.abs(node.y - item.y),
          isEnd: (node: { x: number; y: number; z: number }) => inPickupBox(node.x + 0.5, node.y, node.z + 0.5),
          hasChanged: () => false,
          isValid: () => true
        }
        try {
          await body.pathfinderGoto(bot, goal, signal, action.timeoutMs ?? 3_000, 'approach_item')
        } catch (error) {
          if (signal.aborted || body.isAbortError(error)) throw error
        }
        // Items still in flight or resting on a mob make the pathfinder
        // give up at once; a short direct walk works like a player's.
        const flatItem = new McVec3(item.x, bot.entity.position.y, item.z)
        if (!here() && bot.entity.position.distanceTo(flatItem) <= 4.5 && body.directWalkRouteSafe(bot, flatItem)) {
          await body.directWalkToward(bot, flatItem, 0.6, signal, 2_000)
        }
      }
      if (!here()) return body.fail(startedAt, 'PATH_GOAL_NOT_REACHED', 'Could not get within pickup range of the item', true, { item: v(item) })
      // Inside the box but not yet picked (edge of range): nudge toward it.
      const flat = new McVec3(item.x, bot.entity.position.y, item.z)
      if (bot.entity.position.distanceTo(flat) > 0.5 && body.directWalkRouteSafe(bot, flat)) await body.directWalkToward(bot, flat, 0.4, signal, 600)
      break
    }
    case 'swim_up': return await body.swimUp(bot, signal, action.timeoutMs ?? 4_000, startedAt)
    case 'escape_lava': return await body.escapeLava(bot, signal, action.timeoutMs ?? 3_500, startedAt)
    case 'breathe': {
      // Drowning with a reason to stay down (underwater dig, door air
      // pocket, a submerged chest): take the nearest breathable cell when
      // it is closer than the surface straight above; otherwise swim up.
      const wetName = /water|bubble_column|kelp|seagrass/
      const wet = (p: McVec3): boolean => {
        const block = bot.blockAt(p)
        if (!block) return true
        if (wetName.test(block.name)) return true
        try { return (block as any).getProperties?.()?.waterlogged === true } catch { return false }
      }
      const passable = (p: McVec3): boolean => {
        const block = bot.blockAt(p)
        if (!block) return false
        return block.boundingBox === 'empty' || /_door$/.test(block.name)
      }
      const breathable = (p: McVec3): boolean => !wet(p) && passable(p) && !/lava|fire/.test(bot.blockAt(p)?.name ?? '')
      const eyeCell = (): McVec3 => bot.entity.position.offset(0, 1.62, 0).floored()
      const air = (): number => typeof (bot as any).oxygenLevel === 'number' ? Number((bot as any).oxygenLevel) : 20
      const eye = eyeCell()
      if (!wet(eye)) return { ok: true, code: 'OK', message: 'Eyes already out of water', startedAt, endedAt: now(), evidence: { via: 'none' }, retryable: false }
      let surfaceDistance = Number.POSITIVE_INFINITY
      for (let dy = 1; dy <= 24; dy += 1) {
        const cell = eye.offset(0, dy, 0)
        if (breathable(cell)) { surfaceDistance = dy; break }
        if (!passable(cell) && !wetName.test(bot.blockAt(cell)?.name ?? '')) break
      }
      const radius = Math.max(2, Math.min(8, action.radius ?? 5))
      let pocket: { cell: McVec3; distance: number } | undefined
      const clearLine = (to: McVec3): boolean => {
        const from = eye.offset(0.5, 0.5, 0.5)
        const target = to.offset(0.5, 0.5, 0.5)
        const steps = Math.ceil(from.distanceTo(target) * 3)
        for (let i = 1; i < steps; i += 1) {
          const point = from.plus(target.minus(from).scaled(i / steps)).floored()
          if (point.equals(to)) break
          const block = bot.blockAt(point)
          if (!block || (block.boundingBox !== 'empty' && !/_door$/.test(block.name))) return false
        }
        return true
      }
      for (let dx = -radius; dx <= radius; dx += 1) {
        for (let dz = -radius; dz <= radius; dz += 1) {
          for (let dy = -2; dy <= 3; dy += 1) {
            if (dx === 0 && dz === 0 && dy > 0) continue
            const cell = eye.offset(dx, dy, dz)
            const distance = Math.hypot(dx, dy, dz)
            if (distance > radius || (pocket && distance >= pocket.distance)) continue
            if (!breathable(cell) || !passable(cell.offset(0, -1, 0))) continue
            if (!clearLine(cell)) continue
            pocket = { cell, distance }
          }
        }
      }
      if (!pocket || pocket.distance >= surfaceDistance) {
        return await body.swimUp(bot, signal, action.timeoutMs ?? 4_000, startedAt)
      }
      const deadline = Date.now() + (action.timeoutMs ?? 4_000)
      // Gorev 9: no swimming through a storm hold unless the air is critical (< 4 bubbles).
      if (!(await body.waitSwimJumpAllowed(bot, signal, deadline))) {
        body.throwIfAborted(signal)
        return body.fail(startedAt, 'SETBACK_HOLD', 'Anti-cheat storm hold active and air not critical: waited instead of swimming; call again after the hold', true, { air: air() })
      }
      const goal = new McVec3(pocket.cell.x + 0.5, pocket.cell.y - 1.1, pocket.cell.z + 0.5)
      try {
        while (Date.now() < deadline && !signal.aborted && wet(eyeCell())) {
          if (body.swimJumpBlocked(bot)) { await bot.waitForTicks(2); continue }
          const pos = bot.entity.position
          const horizontal = Math.hypot(goal.x - pos.x, goal.z - pos.z)
          await bot.lookAt(new McVec3(goal.x, pos.y + 1.62, goal.z), true)
          bot.setControlState('forward', horizontal > 0.25)
          bot.setControlState('jump', pos.y < goal.y - 0.15)
          bot.setControlState('sneak', pos.y > goal.y + 0.6)
          await bot.waitForTicks(1)
        }
        bot.clearControlStates()
        // Hold in the pocket until the bubbles refill (vanilla refills fast).
        const holdUntil = Math.min(deadline + 4_000, Date.now() + 4_000)
        while (Date.now() < holdUntil && !signal.aborted && air() < 19) {
          if (body.swimJumpBlocked(bot)) { await bot.waitForTicks(2); continue }
          if (wet(eyeCell())) {
            const pos = bot.entity.position
            bot.setControlState('jump', pos.y < goal.y - 0.15)
            bot.setControlState('sneak', pos.y > goal.y + 0.6)
          } else {
            bot.clearControlStates()
          }
          await bot.waitForTicks(2)
        }
      } finally {
        bot.clearControlStates()
      }
      body.throwIfAborted(signal)
      const cell = pocket.cell
      if (wet(eyeCell())) return body.fail(startedAt, 'POCKET_NOT_REACHED', `Could not hold the air pocket at ${cell.x},${cell.y},${cell.z}`, true, { pocket: v(cell), surfaceDistance: Number.isFinite(surfaceDistance) ? surfaceDistance : null })
      return { ok: true, code: 'OK', message: `Breathing in air pocket ${pocket.distance.toFixed(1)} blocks away (surface ${Number.isFinite(surfaceDistance) ? surfaceDistance : 'blocked'})`, startedAt, endedAt: now(), evidence: { via: 'pocket', pocket: v(cell), block: bot.blockAt(cell)?.name, air: air() }, retryable: false }
    }
    case 'goto': {
      const movements = body.nonDestructiveMovements(bot)
      bot.pathfinder.setMovements(movements)
      if (action.xzOnly) {
        // Overland travel: the surface height at the destination is
        // unknown, so only the horizontal position is the goal.
        const xzTolerance = action.tolerance ?? 2
        const horizontal = (): number => Math.hypot(bot.entity.position.x - action.position.x, bot.entity.position.z - action.position.z)
        if (horizontal() > xzTolerance && (bot.entity as any).isInWater) await body.swimOut(bot, new McVec3(action.position.x, bot.entity.position.y, action.position.z), signal)
        if (horizontal() > xzTolerance) {
          await body.pathfinderGoto(bot, new goals.GoalNearXZ(action.position.x, action.position.z, xzTolerance), signal, body.boundedNavigationTimeout(bot, action.position, action.timeoutMs), 'goto_xz')
        }
        await body.landBeforeArrival(bot, signal)
        if (horizontal() > xzTolerance + 0.5) return body.fail(startedAt, 'PATH_GOAL_NOT_REACHED', `Pathfinder stopped ${horizontal().toFixed(2)} blocks (horizontal) from target`, true)
        break
      }
      const tolerance = action.tolerance ?? 1
      const target = new McVec3(action.position.x, action.position.y, action.position.z)
      if (bot.entity.position.distanceTo(target) > tolerance) {
        let reachedDirectly = false
        if ((bot.entity as any).isInWater && !(bot.blockAt(target)?.name ?? '').includes('water')) await body.swimOut(bot, target, signal)
        const initialDistance = bot.entity.position.distanceTo(target)
        if (initialDistance <= 4.5 && body.directWalkRouteSafe(bot, target)) {
          reachedDirectly = await body.directWalkToward(bot, target, tolerance, signal, 1_250)
        }
        if (!reachedDirectly) {
          try {
            await body.pathfinderGoto(
              bot,
              new goals.GoalNear(action.position.x, action.position.y, action.position.z, tolerance),
              signal,
              body.boundedNavigationTimeout(bot, action.position, action.timeoutMs),
              'goto'
            )
          } catch (error) {
            // Pathfinder can reject very short freshly-dug corridors even
            // when the target is directly walkable. Retry a tightly
            // bounded direct walk if pathfinding left us within normal
            // interaction distance.
            const directDistance = bot.entity.position.distanceTo(target)
            const recovered = directDistance <= 4.5 && body.directWalkRouteSafe(bot, target)
              ? await body.directWalkToward(bot, target, tolerance, signal, 2_000)
              : false
            if (!recovered) throw error
          }
        }
      }
      await body.landBeforeArrival(bot, signal)
      let remaining = bot.entity.position.distanceTo(new McVec3(action.position.x, action.position.y, action.position.z))
      // GoalNear/pathfinder can occasionally resolve without throwing even
      // though our stricter physical verifier still sees the player just
      // outside the accepted radius (commonly ~1.1-1.3 blocks on a freshly
      // carved stair). Treat that as a short recovery opportunity, not a
      // hard failure. This is deliberately bounded and still requires the
      // same non-destructive route-safety check.
      if (remaining > tolerance + 0.5 && remaining <= 4.5 && body.directWalkRouteSafe(bot, target)) {
        await body.directWalkToward(bot, target, tolerance, signal, 2_000)
        await body.landBeforeArrival(bot, signal)
        remaining = bot.entity.position.distanceTo(target)
      }
      if (remaining > tolerance + 0.5) return body.fail(startedAt, 'PATH_GOAL_NOT_REACHED', `Pathfinder stopped ${remaining.toFixed(2)} blocks from target`, true)
      break
    }
    case 'goto_parkour': {
      // Own profile, marked so the low-health rule keeps its jumps (the caller asked for them)
      // but not its long drops, and the shared walking profile keeps parkour off at low hp.
      const movements = new Movements(bot)
      ;(movements as any).liquidCost = liquidCost
      ;(movements as any).parkourProfile = true
      movements.canDig = false
      movements.allow1by1towers = false
      movements.scafoldingBlocks = []
      movements.allowParkour = true
      movements.allowSprinting = true
      bot.pathfinder.setMovements(body.applyMovementSafety(bot, movements))
      const tolerance = action.tolerance ?? 1
      const target = new McVec3(action.position.x, action.position.y, action.position.z)
      if (bot.entity.position.distanceTo(target) > tolerance) {
        let reachedDirectly = false
        const initialDistance = bot.entity.position.distanceTo(target)
        if (initialDistance <= 5.5 && body.directWalkRouteSafe(bot, target)) {
          reachedDirectly = await body.directWalkToward(bot, target, tolerance, signal, 2_500)
        }
        if (!reachedDirectly) {
          try {
            await body.pathfinderGoto(
              bot,
              new goals.GoalNear(action.position.x, action.position.y, action.position.z, tolerance),
              signal,
              body.boundedNavigationTimeout(bot, action.position, action.timeoutMs),
              'goto_parkour'
            )
          } catch (error) {
            const remainingAfterPath = bot.entity.position.distanceTo(target)
            const recovered = remainingAfterPath <= 5.5 && body.directWalkRouteSafe(bot, target)
              ? await body.directWalkToward(bot, target, tolerance, signal, 3_000)
              : false
            if (!recovered) throw error
          }
        }
      }
      await body.landBeforeArrival(bot, signal)
      let remaining = bot.entity.position.distanceTo(new McVec3(action.position.x, action.position.y, action.position.z))
      if (remaining > tolerance + 0.5 && remaining <= 5.5 && body.directWalkRouteSafe(bot, target)) {
        await body.directWalkToward(bot, target, tolerance, signal, 2_500)
        await body.landBeforeArrival(bot, signal)
        remaining = bot.entity.position.distanceTo(target)
      }
      if (remaining > tolerance + 0.5) return body.fail(startedAt, 'PATH_GOAL_NOT_REACHED', `Parkour path stopped ${remaining.toFixed(2)} blocks from target`, true)
      break
    }
    case 'goto_with_scaffold': {
      const registry = bot.registry as any
      const movements = body.applyMovementSafety(bot, new Movements(bot))
      ;(movements as any).liquidCost = liquidCost
      movements.canDig = false
      movements.allow1by1towers = !body.options.profile?.strict
      const requested = action.scaffoldItems ?? ['scaffolding', 'dirt', 'cobblestone', 'netherrack']
      const availableIds = requested
        .map((name) => registry.itemsByName?.[name]?.id)
        .filter((id): id is number => typeof id === 'number')
      movements.scafoldingBlocks = availableIds
      for (const region of action.placementExclusions ?? []) {
        ;(movements.exclusionAreasPlace as Array<(block: any) => number>).push((block: any) => {
          const p = block?.position
          if (!p) return 0
          return Math.hypot(p.x - region.center.x, p.y - region.center.y, p.z - region.center.z) <= region.radius ? 100 : 0
        })
      }
      const placed: Array<{ x: number; y: number; z: number; name: string }> = []
      const onPlaced = (_oldBlock: any, newBlock: any): void => {
        if (!newBlock?.position) return
        const name = String(newBlock.name ?? 'unknown')
        if (!requested.includes(name)) return
        placed.push({ x: newBlock.position.x, y: newBlock.position.y, z: newBlock.position.z, name })
      }
      ;(bot as any).on('blockPlaced', onPlaced)
      const tolerance = action.tolerance ?? 1
      const target = new McVec3(action.position.x, action.position.y, action.position.z)
      try {
        bot.pathfinder.setMovements(movements)
        if (bot.entity.position.distanceTo(target) > tolerance) {
          await body.pathfinderGoto(
            bot,
            new goals.GoalNear(action.position.x, action.position.y, action.position.z, tolerance),
            signal,
            body.boundedNavigationTimeout(bot, action.position, action.timeoutMs, 240_000),
            'goto_with_scaffold'
          )
        }
      } catch (error) {
        // G31 M10: the dispatcher turns a throw into a failure without evidence, so the scaffold placed so far
        // would be lost and never cleaned up. Same classification as the dispatcher, plus the placed record.
        const evidence = { placedScaffolds: placed }
        if (signal.aborted || body.isAbortError(error)) {
          return body.fail(startedAt, 'ACTION_CANCELLED', signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Action cancelled'), false, evidence)
        }
        const known = classifyPathError(error) ?? classifyActionError(error)
        if (known) return body.fail(startedAt, known.code, known.message, known.retryable, evidence)
        return body.fail(startedAt, 'EXECUTION_ERROR', error instanceof Error ? error.message : String(error), true, { ...evidence, primitive: action.type })
      } finally {
        ;(bot as any).removeListener('blockPlaced', onPlaced)
      }
      const remaining = bot.entity.position.distanceTo(target)
      if (remaining > tolerance + 0.5) {
        return body.fail(startedAt, 'PATH_GOAL_NOT_REACHED', `Scaffold path stopped ${remaining.toFixed(2)} blocks from target`, true, { placedScaffolds: placed })
      }
      return { ok: true, code: 'OK', message: 'goto_with_scaffold executed', startedAt, endedAt: now(), evidence: { placedScaffolds: placed }, retryable: false }
    }
  }
  return undefined
}

export async function waitSwimJumpAllowed(body: MineflayerBody, bot: Bot, signal: AbortSignal, deadline: number): Promise<boolean> {
  while (body.swimJumpBlocked(bot)) {
    if (signal.aborted || Date.now() >= deadline) return false
    await bot.waitForTicks(2)
  }
  return true
}

export async function swimUp(body: MineflayerBody, bot: Bot, signal: AbortSignal, timeoutMs: number, startedAt: number): Promise<SkillResult> {
  // Drowning: the fastest air is straight up. Hold jump (swim up)
  // until the eyes leave the water; stop early under a ceiling.
  const eyeWet = (): boolean => /water|bubble_column|kelp|seagrass/.test(bot.blockAt(bot.entity.position.offset(0, 1.62, 0).floored())?.name ?? '')
  const startY = bot.entity.position.y
  if (eyeWet()) {
    const deadline = Date.now() + timeoutMs
    // Gorev 9: a storm hold blocks the swim-up jump unless the air is critical (< 4 bubbles).
    if (!(await body.waitSwimJumpAllowed(bot, signal, deadline))) {
      body.throwIfAborted(signal)
      const airNow = typeof (bot as any).oxygenLevel === 'number' ? Number((bot as any).oxygenLevel) : null
      return body.fail(startedAt, 'SETBACK_HOLD', 'Anti-cheat storm hold active and air not critical: waited instead of swimming up; call again after the hold', true, { air: airNow })
    }
    let lastY = startY
    let stalledSince = Date.now()
    try {
      await bot.look(bot.entity.yaw, Math.PI / 2, true)
      bot.setControlState('jump', true)
      while (Date.now() < deadline && !signal.aborted && eyeWet()) {
        await bot.waitForTicks(2)
        if (body.swimJumpBlocked(bot)) { stalledSince = Date.now(); continue }
        if (!bot.controlState.jump) bot.setControlState('jump', true)
        if (bot.entity.position.y > lastY + 0.2) { lastY = bot.entity.position.y; stalledSince = Date.now() }
        if (Date.now() - stalledSince > 1_200) break
      }
    } finally {
      bot.setControlState('jump', false)
    }
    body.throwIfAborted(signal)
  }
  const rose = Number((bot.entity.position.y - startY).toFixed(2))
  if (eyeWet()) return body.fail(startedAt, 'SWIM_UP_BLOCKED', `Still submerged after rising ${rose} blocks (ceiling or current)`, true, { rose })
  return { ok: true, code: 'OK', message: `Head above water after rising ${rose} blocks`, startedAt, endedAt: now(), evidence: { rose }, retryable: false }
}

export async function escapeLava(body: MineflayerBody, bot: Bot, signal: AbortSignal, timeoutMs: number, startedAt: number): Promise<SkillResult> {
  const inLava = (): boolean => Boolean((bot.entity as any).isInLava)
  const start = bot.entity.position.clone()
  if (!inLava()) return { ok: true, code: 'OK', message: 'Not in lava', startedAt, endedAt: now(), evidence: { position: v(start) }, retryable: false }
  const cells = lavaExitCells((x, y, z) => bot.blockAt(new McVec3(x, y, z)) as any, start)
  const deadline = Date.now() + timeoutMs
  const tried: Array<{ x: number; y: number; z: number; result: string }> = []
  try {
    bot.setControlState('sprint', false)
    bot.setControlState('jump', true)
    for (const cell of cells.slice(0, 3)) {
      if (Date.now() >= deadline || signal.aborted) break
      const center = new McVec3(cell.x + 0.5, cell.y, cell.z + 0.5)
      const aim = (): McVec3 => new McVec3(center.x, bot.entity.position.y + 1.6, center.z)
      await bot.lookAt(aim(), true)
      bot.setControlState('forward', true)
      let last = bot.entity.position.clone()
      let stagnant = 0
      let outTicks = 0
      let result = 'timeout'
      while (Date.now() < deadline && !signal.aborted) {
        await bot.waitForTicks(1)
        const p = bot.entity.position
        const lava = inLava()
        const horizontal = Math.hypot(center.x - p.x, center.z - p.z)
        outTicks = lava ? 0 : outTicks + 1
        if (!lava && bot.entity.onGround && (horizontal < 0.45 || outTicks >= 6)) { result = 'out'; break }
        bot.setControlState('jump', lava || center.y > p.y + 0.4)
        bot.setControlState('forward', horizontal > 0.3)
        if (Math.hypot(p.x - last.x, p.z - last.z) < 0.02 && Math.abs(p.y - last.y) < 0.02) stagnant++
        else stagnant = 0
        last = p.clone()
        if (stagnant >= 10) { result = 'blocked'; break }
        await bot.lookAt(aim(), true)
      }
      tried.push({ x: cell.x, y: cell.y, z: cell.z, result })
      if (result === 'out') break
      bot.setControlState('forward', false)
    }
    // No standable cell in reach (or all blocked): keep rising for the rest of the time.
    while (cells.length === 0 && inLava() && Date.now() < deadline && !signal.aborted) await bot.waitForTicks(2)
  } finally {
    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
  }
  body.throwIfAborted(signal)
  const evidence = { from: v(start), position: v(bot.entity.position), candidates: cells.length, tried }
  if (inLava()) return body.fail(startedAt, cells.length ? 'LAVA_EXIT_BLOCKED' : 'NO_LAVA_EXIT', cells.length ? 'Still in lava: the nearest standable cells could not be reached' : 'Still in lava: no standable non-lava cell within 3 blocks', true, evidence)
  return { ok: true, code: 'OK', message: `Out of lava at ${Math.floor(evidence.position.x)},${Math.floor(evidence.position.y)},${Math.floor(evidence.position.z)}`, startedAt, endedAt: now(), evidence, retryable: false }
}

export async function swimOut(body: MineflayerBody, bot: Bot, toward: McVec3, signal: AbortSignal): Promise<void> {
  const deadline = Date.now() + 3_500
  try {
    await bot.lookAt(new McVec3(toward.x, bot.entity.position.y + 1.2, toward.z), true)
    bot.setControlState('jump', true)
    bot.setControlState('forward', true)
    while (Date.now() < deadline && !signal.aborted) {
      await bot.waitForTicks(2)
      if (!(bot.entity as any).isInWater && bot.entity.onGround) break
      await bot.lookAt(new McVec3(toward.x, bot.entity.position.y + 1.2, toward.z), true)
    }
  } finally {
    bot.setControlState('jump', false)
    bot.setControlState('forward', false)
  }
}

export async function stepOutOfCell(body: MineflayerBody, bot: Bot, target: McVec3, signal: AbortSignal): Promise<boolean> {
  const here = bot.entity.position.floored()
  const free = (p: McVec3): boolean => {
    const block = bot.blockAt(p)
    return Boolean(block && block.boundingBox === 'empty' && !/lava|fire|water|cactus|sweet_berry|powder_snow|cobweb/.test(block.name))
  }
  const candidates: McVec3[] = []
  for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]]) {
    for (const dy of [0, 1, -1]) {
      const feet = here.offset(dx!, dy, dz!)
      const floor = bot.blockAt(feet.offset(0, -1, 0))
      if (!floor || floor.boundingBox !== 'block' || !free(feet) || !free(feet.offset(0, 1, 0))) continue
      const box = { minX: feet.x + 0.2, maxX: feet.x + 0.8, minY: feet.y, maxY: feet.y + 1.8, minZ: feet.z + 0.2, maxZ: feet.z + 0.8 }
      const overlaps = target.x < box.maxX && target.x + 1 > box.minX && target.y < box.maxY && target.y + 1 > box.minY && target.z < box.maxZ && target.z + 1 > box.minZ
      if (!overlaps) { candidates.push(feet); break }
    }
  }
  if (candidates.length === 0) return false
  bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
  for (const cell of candidates.slice(0, 3)) {
    try {
      await body.pathfinderGoto(bot, new goals.GoalBlock(cell.x, cell.y, cell.z), signal, 2_500, 'step_aside')
    } catch { continue }
    const p = bot.entity.position
    const stillInside = target.x < p.x + 0.3 && target.x + 1 > p.x - 0.3 && target.y < p.y + 1.8 && target.y + 1 > p.y && target.z < p.z + 0.3 && target.z + 1 > p.z - 0.3
    if (!stillInside) return true
  }
  return false
}
