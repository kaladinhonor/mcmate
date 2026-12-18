// Helpers of the navigation skills (rail route, hand stair geometry, sky check). Moved from navigation-skills.ts (Gorev 16).
import type { Vec3, Body, BlockObservation } from '../contracts.js'
import { blockInCell } from '../skill-result.js'

export const k = (p: Vec3): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`

export const railNames = ['rail', 'powered_rail', 'detector_rail', 'activator_rail']
export const disposableScaffoldNames = ['scaffolding', 'dirt', 'cobblestone', 'netherrack']
// Never dug upward through: unbreakable, very slow, or holding liquid/fire.
export const overheadNeverDig = /bedrock|obsidian|barrier|end_portal|reinforced_deepslate|water|lava|fire|spawner|chest|furnace|bed$|door|shulker_box/

export const softObstacleNames = new Set([
  'leaf_litter', 'vine', 'glow_lichen', 'short_grass', 'tall_grass', 'fern', 'large_fern',
  'dead_bush', 'snow', 'cave_vines', 'cave_vines_plant', 'hanging_roots', 'small_dripleaf'
])

export const isSoftObstacle = (name: string): boolean => name.endsWith('_leaves') || softObstacleNames.has(name)

export const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Gorev 13: escape staircase puts a scaffold floor under a step that stands over water. Old: MCAI_ESCAPE_STEP_SUPPORT_LEGACY=1. */
export const escapeStepSupportLegacy = (): boolean => process.env.MCAI_ESCAPE_STEP_SUPPORT_LEGACY === '1'

/**
 * Pathfinder goals may report success while the player is still inside the
 * goal radius during the upward half of a jump.  For vertical rescue skills
 * that is not enough: the player must remain at the requested elevation after
 * physics settles, otherwise a transient jump can be misreported as escape.
 */
export const verifySettledElevation = async (
  body: Body,
  minimumY: number,
  maxWaitMs = 700
): Promise<{ ok: boolean; state: Awaited<ReturnType<Body['observe']>> }> => {
  const deadline = Date.now() + maxWaitMs
  let state = await body.observe()
  let previousY = state.position.y

  while (Date.now() < deadline) {
    const verticalSpeed = Math.abs(state.velocity.y)
    if (state.position.y >= minimumY && (state.onGround || verticalSpeed <= 0.025)) {
      return { ok: true, state }
    }
    await delay(80)
    const next = await body.observe()
    const stable = Math.abs(next.position.y - previousY) <= 0.02 && Math.abs(next.velocity.y) <= 0.05
    state = next
    previousY = next.position.y
    if (state.position.y >= minimumY && stable) return { ok: true, state }
  }

  return { ok: state.position.y >= minimumY && state.onGround, state }
}

export const nearestCardinal = (dx: number, dz: number): { x: number; z: number } => {
  if (Math.abs(dx) >= Math.abs(dz)) return { x: dx >= 0 ? 1 : -1, z: 0 }
  return { x: 0, z: dz >= 0 ? 1 : -1 }
}

export function railRoute(blocks: BlockObservation[], from: Vec3, to: Vec3): Vec3[] | undefined {
  if (blocks.length === 0) return undefined
  const byKey = new Map(blocks.map((block) => [k(block.position), block.position]))
  const nearest = (p: Vec3) => [...byKey.values()].sort((a, b) => Math.hypot(a.x - p.x, a.y - p.y, a.z - p.z) - Math.hypot(b.x - p.x, b.y - p.y, b.z - p.z))[0]
  const start = nearest(from)
  const goal = nearest(to)
  if (!start || !goal) return undefined
  const queue = [k(start)]
  const previous = new Map<string, string | null>([[k(start), null]])
  const neighborOffsets: Vec3[] = []
  for (const dx of [-1, 0, 1]) for (const dz of [-1, 0, 1]) for (const dy of [-1, 0, 1]) {
    if (Math.abs(dx) + Math.abs(dz) !== 1) continue
    neighborOffsets.push({ x: dx, y: dy, z: dz })
  }
  while (queue.length) {
    const currentKey = queue.shift()!
    if (currentKey === k(goal)) break
    const current = byKey.get(currentKey)!
    for (const offset of neighborOffsets) {
      const nextKey = k({ x: current.x + offset.x, y: current.y + offset.y, z: current.z + offset.z })
      if (!byKey.has(nextKey) || previous.has(nextKey)) continue
      previous.set(nextKey, currentKey)
      queue.push(nextKey)
    }
  }
  if (!previous.has(k(goal))) return undefined
  const reversed: Vec3[] = []
  let cursor: string | null = k(goal)
  while (cursor) {
    reversed.push(byKey.get(cursor)!)
    cursor = previous.get(cursor) ?? null
  }
  return reversed.reverse()
}

// ---- navigation.hand_stair_up (A03-4) ------------------------------------
// Climbing out without a pickaxe on a server that forbids 1x1 towers: a player
// digs a staircase by hand, one block at a time, always in the same order:
// first the block above the own head (the jump arc), then the feet and head
// cells of the next column, then steps up. The plan survives between calls so
// a background job continues the same staircase.
export const handStairState: { dir?: { x: number; z: number }; stepCell?: { x: number; z: number }; anchor?: Vec3; at: number } = { at: 0 }
export const isAirLike = (name?: string): boolean => !name || /^(?:air|cave_air|void_air)$/.test(name)
// Never dug by hand here: unbreakable/protected, liquids, and ores (slow, and a hand-mined ore drops nothing).
export const handNeverDig = /bedrock|obsidian|barrier|end_portal|reinforced_deepslate|water|lava|fire|spawner|chest|furnace|bed$|door|shulker_box|ancient_debris|_ore$/
export const cardinalSteps = [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }]

/**
 * Out under the sky = nothing solid above (leaves/glass ignored) AND not standing in a hole: at least two
 * neighbour columns open at feet and head height. Live (A03-4): a dug jump arc opened the sky over a player
 * still 3 blocks down, and a one-step "higher surface" inside the pit was reported as an escape.
 */
export async function outUnderSky(body: Body, state: { position: Vec3; skyLight?: number }): Promise<boolean> {
  const x = Math.floor(state.position.x)
  const y = Math.floor(state.position.y + 0.05)
  const z = Math.floor(state.position.z)
  const clear = (b?: BlockObservation): boolean => !b || b.collision === false || isAirLike(b.name)
  // Gorev 5 D5: a tall cave (ceiling > 7 blocks up) passed the 7-block column check with sky light 0,
  // so hand_stair_up returned OK in 0 s without digging. With low sky light scan the column up to 96
  // blocks (a cave ceiling is found; a truly open column whose light data is late still counts).
  // MCAI_SKY_LIGHT_LEGACY=1: old 7-block scan.
  const scan = (state.skyLight ?? 0) <= 10 && process.env.MCAI_SKY_LIGHT_LEGACY !== '1' ? 96 : 7
  // Gorev 20 A38(1): the column straight above is read from the client world (Body.solidAt), not from the
  // visibility-filtered block query: a cave ceiling 49-96 blocks up was "not visible" from an off-centre
  // eye and the pit counted as open sky. A solid cell is only skipped when it is seen to be leaves/glass.
  // MCAI_SKY_COLUMN_LEGACY=1: old visibility-filtered scan.
  const columnSolid = process.env.MCAI_SKY_COLUMN_LEGACY !== '1' && body.solidAt ? body.solidAt.bind(body) : undefined
  if ((state.skyLight ?? 0) < 14) {
    for (let dy = 2; dy <= scan; dy++) {
      const cell = { x, y: y + dy, z }
      const solid = columnSolid?.(cell)
      if (solid === false) continue
      const above = await blockInCell(body, cell)
      if (solid === true) {
        if (above && /leaves|glass/.test(above.name)) continue
        return false
      }
      if (!clear(above) && !/leaves|glass/.test(above!.name)) return false
    }
  }
  let open = 0
  for (const d of cardinalSteps) {
    if (clear(await blockInCell(body, { x: x + d.x, y, z: z + d.z })) && clear(await blockInCell(body, { x: x + d.x, y: y + 1, z: z + d.z }))) open++
  }
  return open >= 2
}

/** The cells one hand-dug stair step opens, in digging order (exported for the unit test). */
export function handStairCells(here: { x: number; z: number }, feetY: number, dir: { x: number; z: number }): { jumpArc: Vec3; nextFeet: Vec3; nextHead: Vec3; support: Vec3 } {
  const nx = here.x + dir.x
  const nz = here.z + dir.z
  return {
    jumpArc: { x: here.x, y: feetY + 2, z: here.z },
    nextFeet: { x: nx, y: feetY + 1, z: nz },
    nextHead: { x: nx, y: feetY + 2, z: nz },
    support: { x: nx, y: feetY, z: nz }
  }
}

export function handDigMs(block: { hardness?: number | null; harvestTools?: string[] }, carried: Set<string>): number {
  const hardness = block.hardness ?? 2
  const tool = !block.harvestTools?.length || block.harvestTools.some((name) => carried.has(name))
  return Math.ceil(hardness * (tool ? 1500 : 5000)) + 600
}
