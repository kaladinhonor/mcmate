// Pathfinder goto, direct walking, movement profiles and door handling.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import type { JavaRegistry } from './mf-types.js'
import { Vec3 as McVec3 } from 'vec3'
import { installBlockTemplateCache } from '../movement-block-cache.js'
import { installLavaAvoidance } from '../lava-avoid.js'
import { hazardAvoidEnabled, installHazardAvoidance, stalagmiteFallDamage } from '../hazards.js'
import { installWaterAvoidance } from '../water-avoid.js'
import { directArrival, gotoLandLegacy, isAirborne, waitUntilLanded } from '../goto-land.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { liquidCost, Movements } from './shared.js'

/**
 * Gorev 18 A.3-3 (pathfinder #375): goto now rejects an unreachable goal with NoPath instead of resolving
 * with an empty path. Callers that used to fall through to their own distance/reach check use this to keep
 * doing so. Old behaviour: MCAI_PATHFINDER_GOTO_LEGACY=1 (patched lib/goto.js).
 */
export function isNoPathError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'NoPath' || /no path to the goal/i.test(error.message))
}

/**
 * Gorev 18 (#375 follow-up): short-range, opportunistic gotos (drop pickup, view spots, stepping aside). Since #375 an
 * unreachable goal no longer resolves at the first empty 'partial' slice; A* keeps slicing with the start node as its
 * best node until the caller's timeout. These callers already treat any failure as "skip it", so a search that has
 * produced only empty partial slices for this long is given up as NoPath. Live: live-grim-dig lost 5.5 s per mined
 * stone (drop in the mined hole) and ran out of its 18 s budget. Off: MCAI_GOTO_EMPTY_PARTIAL_MS=0.
 */
export const SHORT_RANGE_GOTO_LABELS: ReadonlySet<string> = new Set(['drop_pickup_xz', 'drop_pickup_xyz', 'approach_item', 'step_aside', 'mine_view', 'furnace_view', 'block_view'])

export function emptyPartialGiveUpMs(label: string, env: NodeJS.ProcessEnv = process.env): number {
  if (!SHORT_RANGE_GOTO_LABELS.has(label)) return 0
  const raw = env.MCAI_GOTO_EMPTY_PARTIAL_MS
  if (raw == null || raw.trim() === '') return 600
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.min(60_000, Math.floor(n)) : 0
}

/** Tracks path_update results; returns true once only empty 'partial' slices were seen for giveUpMs. */
export function emptyPartialTracker(giveUpMs: number, now: () => number = Date.now): (result: { status: string, path: unknown[] }) => boolean {
  let since: number | undefined
  return (result) => {
    if (giveUpMs <= 0) return false
    if (result.status !== 'partial' || result.path.length > 0) { since = undefined; return false }
    since ??= now()
    return now() - since >= giveUpMs
  }
}

export async function pathfinderGoto(body: MineflayerBody, bot: Bot, goal: any, signal: AbortSignal, timeoutMs: number, label: string): Promise<void> {
  body.throwIfAborted(signal)
  // mineflayer-pathfinder's stop() leaves an internal stopPathing flag set
  // until a later physics tick runs stop(). A subsequent goto() can otherwise
  // inherit that stale flag and emit path_stop immediately. setGoal(null)
  // synchronously drives resetPath/stop and clears the sticky state before we
  // subscribe the new goto() listeners.
  try { bot.pathfinder.setGoal(null) } catch { /* best effort */ }
  await new Promise<void>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const cleanup = (): void => {
      if (timer) clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
    let cleanupHook: () => void = cleanup
    const finish = (error?: unknown): void => {
      if (settled) return
      settled = true
      cleanupHook()
      if (error) reject(error)
      else resolve()
    }
    const stopPath = (): void => {
      try { bot.pathfinder.stop() } catch { /* best effort */ }
      try { bot.pathfinder.setGoal(null) } catch { /* best effort */ }
      try { bot.clearControlStates() } catch { /* best effort */ }
    }
    const onAbort = (): void => {
      stopPath()
      finish(body.abortError(signal))
    }
    timer = setTimeout(() => {
      stopPath()
      const error = new Error(`${label} timed out after ${timeoutMs}ms`)
      error.name = 'PathfinderTimeoutError'
      finish(error)
    }, timeoutMs)
    signal.addEventListener('abort', onAbort, { once: true })
    const giveUpMs = emptyPartialGiveUpMs(label)
    if (giveUpMs > 0) {
      const stuck = emptyPartialTracker(giveUpMs)
      const onUpdate = (result: { status: string, path: unknown[] }): void => {
        if (!stuck(result)) return
        stopPath()
        const error = new Error(`${label}: no path found within ${giveUpMs}ms (only empty partial results)`)
        error.name = 'NoPath'
        finish(error)
      }
      ;(bot as any).on('path_update', onUpdate)
      const previousCleanup = cleanup
      cleanupHook = (): void => { (bot as any).removeListener('path_update', onUpdate); previousCleanup() }
    }
    void bot.pathfinder.goto(goal).then(() => finish(), (error) => finish(error))
  })
}

export async function landBeforeArrival(body: MineflayerBody, bot: Bot, signal: AbortSignal): Promise<void> {
  if (gotoLandLegacy() || !isAirborne(bot as any)) return
  try { bot.setControlState('jump', false) } catch { /* best effort */ }
  await waitUntilLanded(bot as any, { signal })
  body.throwIfAborted(signal)
}

export async function directWalkToward(body: MineflayerBody, bot: Bot, target: McVec3, tolerance: number, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
  body.throwIfAborted(signal)
  // Clear an old route without setting pathfinder's sticky stopPathing flag.
  // Using stop() here made the next unrelated goto() occasionally terminate
  // immediately with PathStopped before planning even began.
  try { bot.pathfinder.setGoal(null) } catch { /* best effort */ }
  try { bot.clearControlStates() } catch { /* best effort */ }
  const deadline = Date.now() + Math.max(250, timeoutMs)
  let last = bot.entity.position.clone()
  let stagnantTicks = 0
  try {
    bot.setControlState('forward', true)
    while (Date.now() < deadline) {
      body.throwIfAborted(signal)
      const remaining = bot.entity.position.distanceTo(target)
      // Direct movement is used for short sequential motions such as a
      // staircase. Do not apply the Pathfinder-only half-block acceptance
      // margin here: adjacent down-steps are ~1.41 blocks apart, so a
      // tolerance=1 action could otherwise report success without moving and
      // accumulate several blocks of drift over consecutive steps.
      // Gorev 11: within tolerance mid-jump is not "arrived" (the next action
      // would aim from a moving eye); stop pressing, land, measure again.
      // Old: MCAI_GOTO_LAND_LEGACY=1.
      const arrival = directArrival(remaining, tolerance, isAirborne(bot as any))
      if (arrival === 'arrived') return true
      if (arrival === 'land') {
        bot.setControlState('jump', false)
        bot.setControlState('forward', false)
        await waitUntilLanded(bot as any, { signal })
        body.throwIfAborted(signal)
        if (bot.entity.position.distanceTo(target) <= tolerance && !isAirborne(bot as any)) return true
        bot.setControlState('forward', true)
        last = bot.entity.position.clone()
        stagnantTicks = 0
        continue
      }
      // Movement direction is yaw-based; keep pitch level so looking at a
      // lower staircase target does not point the camera into the floor.
      await bot.lookAt(new McVec3(target.x, bot.entity.position.y + 1.6, target.z), true)
      // Short direct routes are also used for one-block staircase ascents.
      // Forward-only walking stalls against that riser; press jump only while
      // the target stand level is materially above the current position.
      bot.setControlState('jump', target.y > bot.entity.position.y + 0.45)
      await bot.waitForTicks(1)
      const moved = bot.entity.position.distanceTo(last)
      if (moved < 0.025) stagnantTicks++
      else stagnantTicks = 0
      last = bot.entity.position.clone()
      if (stagnantTicks >= 8) return false
    }
    if (!gotoLandLegacy() && isAirborne(bot as any)) {
      bot.setControlState('jump', false)
      bot.setControlState('forward', false)
      await waitUntilLanded(bot as any, { signal })
    }
    return bot.entity.position.distanceTo(target) <= tolerance
  } finally {
    bot.setControlState('forward', false)
    bot.setControlState('jump', false)
  }
}

export function directWalkRouteSafe(body: MineflayerBody, bot: Bot, target: McVec3): boolean {
  const start = bot.entity.position
  const horizontal = Math.hypot(target.x - start.x, target.z - start.z)
  const steps = Math.max(1, Math.ceil(horizontal / 0.4))
  const hazardous = /^(?:lava|fire|soul_fire|magma_block|cactus|campfire|soul_campfire|powder_snow|sweet_berry_bush|pointed_dripstone)$/
  const minY = Math.floor(Math.min(start.y, target.y)) - 1
  const maxY = Math.floor(Math.max(start.y, target.y)) + 1
  let previousStandY = Math.floor(start.y)
  // P12: the 0.6-wide player box reaches 0.3 past the line into the next cells: lava there burns too.
  const boxLava = process.env.MCAI_LAVA_AVOID !== '0'
  // Gorev 20 C32: the same box touches a cactus, berry bush, fire, magma or dripstone in the side cell;
  // only lava was checked there. MCAI_SHORTWALK_BOX_LEGACY=1: old lava-only box.
  const boxAll = process.env.MCAI_SHORTWALK_BOX_LEGACY !== '1'
  for (let i = 1; i <= steps; i++) {
    const t = i / steps
    const x = start.x + (target.x - start.x) * t
    const z = start.z + (target.z - start.z) * t
    const bx = Math.floor(x)
    const bz = Math.floor(z)
    if (boxAll) {
      for (const ox of [-0.3, 0.3]) for (const oz of [-0.3, 0.3]) for (let y = minY; y <= maxY + 1; y++) {
        if (hazardous.test(String(bot.blockAt(new McVec3(Math.floor(x + ox), y, Math.floor(z + oz)))?.name ?? ''))) return false
      }
    } else if (boxLava) {
      for (const ox of [-0.3, 0.3]) for (const oz of [-0.3, 0.3]) for (let y = minY + 1; y <= maxY + 1; y++) {
        if (/lava/.test(bot.blockAt(new McVec3(Math.floor(x + ox), y, Math.floor(z + oz)))?.name ?? '')) return false
      }
    }
    const standingLevels: number[] = []
    for (let y = minY; y <= maxY; y++) {
      const feet = bot.blockAt(new McVec3(bx, y, bz))
      const head = bot.blockAt(new McVec3(bx, y + 1, bz))
      const below = bot.blockAt(new McVec3(bx, y - 1, bz))
      if (!feet || !head || !below) continue
      if ([feet, head, below].some((block) => hazardous.test(String(block.name)))) continue
      if (feet.boundingBox !== 'empty' && feet.name !== 'air') continue
      if (head.boundingBox !== 'empty' && head.name !== 'air') continue
      if (below.boundingBox === 'empty' || below.name === 'air') continue
      standingLevels.push(y)
    }
    if (standingLevels.length === 0) return false
    standingLevels.sort((a, b) => Math.abs(a - previousStandY) - Math.abs(b - previousStandY))
    const nextStandY = standingLevels[0]!
    // Normal walking can step up/down one block at a time. Larger vertical
    // discontinuities remain Pathfinder territory.
    if (Math.abs(nextStandY - previousStandY) > 1) return false
    previousStandY = nextStandY
  }
  return Math.abs(previousStandY - Math.floor(target.y)) <= 1
}

export function nonDestructiveMovements(body: MineflayerBody, bot: Bot): InstanceType<typeof Movements> {
  if (body.nonDestructiveMovementProfile?.bot === bot) return body.applyMovementSafety(bot, body.nonDestructiveMovementProfile)
  const movements = new Movements(bot)
  ;(movements as any).liquidCost = liquidCost
  movements.canDig = false
  movements.allow1by1towers = false
  movements.scafoldingBlocks = []
  body.nonDestructiveMovementProfile = movements
  return body.applyMovementSafety(bot, movements)
}

export function supportFallDamage(body: MineflayerBody, bot: Bot, target: { x: number; y: number; z: number }): { drop: number; damage: number } | undefined {
  const pos = bot.entity.position
  const floorY = Math.floor(pos.y + 0.001) - 1
  if (target.y !== floorY || pos.y - Math.floor(pos.y + 0.001) > 0.05) return undefined
  const cells = new Map<string, { x: number; z: number }>()
  for (const dx of [-0.3, 0.3]) for (const dz of [-0.3, 0.3]) {
    const x = Math.floor(pos.x + dx), z = Math.floor(pos.z + dz)
    cells.set(`${x},${z}`, { x, z })
  }
  if (!cells.has(`${target.x},${target.z}`)) return undefined
  const supports = [...cells.values()].filter((c) => bot.blockAt(new McVec3(c.x, floorY, c.z))?.boundingBox === 'block')
  if (supports.some((c) => c.x !== target.x || c.z !== target.z)) return undefined
  for (let y = floorY - 1; y >= floorY - 64; y--) {
    const below = bot.blockAt(new McVec3(target.x, y, target.z))
    if (!below) return undefined
    const drop = floorY - y
    if (/water|bubble_column/.test(below.name)) return { drop, damage: 0 }
    // Gorev 7 (D5 "impaled on a stalagmite"): a stalagmite tip doubles the fall and adds 2.5 blocks; count it as lethal.
    if (below.name === 'pointed_dripstone' && hazardAvoidEnabled()) return { drop, damage: Math.max(stalagmiteFallDamage(drop), 20) }
    if (below.boundingBox === 'block' || /cobweb|hay_block|slime_block|powder_snow/.test(below.name)) {
      const damage = /hay_block|slime_block|cobweb|powder_snow/.test(below.name) ? 0 : Math.max(0, drop - 3)
      return { drop, damage }
    }
  }
  return { drop: 64, damage: 61 }
}

export function applyMovementSafety(body: MineflayerBody, bot: Bot, movements: InstanceType<typeof Movements>): InstanceType<typeof Movements> {
  // A01-4: per-stateId block templates for A* (before the door wrapper, which wraps getBlock).
  installBlockTemplateCache(bot, movements as any)
  // P12: no A* node beside lava (MCAI_LAVA_AVOID=0: old behaviour).
  installLavaAvoidance(bot, movements as any)
  // Gorev 7: no A* node on/in pointed dripstone, cobweb/spawner cost, never break a stalactite's support.
  installHazardAvoidance(bot, movements as any)
  // Gorev 9: deep / flowing water cells cost extra (all three deney kicks began in water).
  installWaterAvoidance(bot, movements as any)
  body.enableDoorPassing(bot, movements)
  const lowHealth = (bot.health ?? 20) <= 4
  movements.maxDropDown = lowHealth ? 2 : 4
  if (body.options.profile?.strict) body.applyStrictMovement(bot, movements, lowHealth)
  if ((movements as any).parkourProfile || body.options.profile?.strict) return movements
  movements.allowParkour = !lowHealth
  const food = bot.food ?? 20
  const inventory = bot.inventory.items().map((item) => ({ name: item.name, count: item.count }))
  movements.allowSprinting = food > 6 && (food >= 18 || body.safeFoodCount(bot, inventory) >= 2)
  return movements
}

export function applyStrictMovement(body: MineflayerBody, bot: Bot, movements: InstanceType<typeof Movements>, lowHealth: boolean): void {
  const m = movements as any
  movements.allowParkour = false
  movements.allow1by1towers = false
  movements.maxDropDown = lowHealth ? 2 : 3
  const food = bot.food ?? 20
  const inventory = bot.inventory.items().map((item) => ({ name: item.name, count: item.count }))
  const foodOk = food > 6 && (food >= 18 || body.safeFoodCount(bot, inventory) >= 2)
  movements.allowSprinting = body.sprintWindow.active() && foodOk
  const protection = body.options.protection
  if (!protection?.enabled || m.strictProtection) return
  m.strictProtection = true
  // Ownership-aware (the bot may remove its own blocks), so no blanket
  // blocksCantBreak list; only evaluated by profiles that may dig.
  const dimension = (): string => String(bot.game?.dimension ?? 'overworld')
  ;(movements.exclusionAreasBreak as Array<(block: any) => number>).push((block: any) => {
    if (!block?.position) return 0
    return protection.canBreak(dimension(), block.position, String(block.name)).allowed ? 0 : 100
  })
  ;(movements.exclusionAreasPlace as Array<(block: any) => number>).push((block: any) => {
    if (!block?.position) return 0
    return protection.canPlace(dimension(), block.position).allowed ? 0 : 100
  })
}

export function enableDoorPassing(body: MineflayerBody, bot: Bot, movements: InstanceType<typeof Movements>): void {
  const m = movements as any
  if (m.doorPassing) return
  m.doorPassing = true
  const blocks = (bot.registry as JavaRegistry).blocksArray as Array<{ id: number; name: string }>
  const doors = new Set(blocks.filter((b) => b.name.endsWith('_door') && b.name !== 'iron_door').map((b) => b.id))
  const gates = new Set(blocks.filter((b) => b.name.endsWith('_fence_gate')).map((b) => b.id))
  for (const id of doors) m.openable.add(id)
  m.canOpenDoors = true
  const base = m.getBlock.bind(movements)
  m.getBlock = (pos: any, dx: number, dy: number, dz: number) => {
    const b = base(pos, dx, dy, dz)
    if (b?.type === undefined || (!doors.has(b.type) && !gates.has(b.type))) return b
    const props = typeof b.getProperties === 'function' ? b.getProperties() : {}
    if (props.open === true || props.open === 'true') {
      b.safe = true
      b.physical = false
      b.openable = false
    } else if (doors.has(b.type) && props.half === 'upper') {
      b.safe = true
    }
    return b
  }
}

export function trackOpenedDoor(body: MineflayerBody, bot: Bot, oldBlock: any, newBlock: any): void {
  if (!newBlock?.name?.endsWith('_door') || newBlock.name === 'iron_door') return
  const was = oldBlock?.getProperties?.() ?? {}
  const now = newBlock.getProperties?.() ?? {}
  if (now.half !== 'lower' || !(now.open === true || now.open === 'true') || was.open === true || was.open === 'true') return
  if (!(bot.pathfinder as any)?.isMoving?.()) return
  if (bot.entity.position.distanceTo(newBlock.position.offset(0.5, 0, 0.5)) > 3) return
  body.doorsToClose.set(`${newBlock.position.x},${newBlock.position.y},${newBlock.position.z}`, { position: newBlock.position.clone(), at: Date.now() })
}

export function lowerDoorwayNodes(body: MineflayerBody, bot: Bot, path: any[] | undefined): void {
  for (const node of path ?? []) {
    if (node.toBreak?.length || node.toPlace?.length) break
    const below = bot.blockAt(new McVec3(Math.floor(node.x), Math.floor(node.y) - 1, Math.floor(node.z)))
    if (!below || !(below.name.endsWith('_door') || below.name.endsWith('_fence_gate'))) continue
    const props: any = below.getProperties?.() ?? {}
    if (!(props.open === true || props.open === 'true')) continue
    node.x = below.position.x + 0.5
    node.y = below.position.y
    node.z = below.position.z + 0.5
  }
}

export function closeDoorsBehind(body: MineflayerBody, bot: Bot): void {
  if (body.doorsToClose.size === 0 || body.closingDoor) return
  const feet = bot.entity.position
  for (const [key, entry] of body.doorsToClose) {
    const center = entry.position.offset(0.5, 0, 0.5)
    const flat = Math.hypot(feet.x - center.x, feet.z - center.z)
    if (Date.now() - entry.at > 30_000 || flat > 6) { body.doorsToClose.delete(key); continue }
    if (flat < 1.6) continue
    const door = bot.blockAt(entry.position)
    const props: any = door?.getProperties?.() ?? {}
    if (!door || !door.name.endsWith('_door') || !(props.open === true || props.open === 'true')) { body.doorsToClose.delete(key); continue }
    body.doorsToClose.delete(key)
    body.closingDoor = true
    bot.activateBlock(door).catch(() => undefined).finally(() => { body.closingDoor = false })
    return
  }
}
