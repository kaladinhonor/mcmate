// Exploration helpers (split from exploration-skills.ts): cell math, pickaxe reserve and underground kit checks,
// liquid handling, stepping into a cell, side work while digging (visible ore, drops, torches).
import type { Body, Observation, SkillResult, Vec3 } from './contracts.js'
import { blockInCell, failed } from './skill-result.js'
import { shaftAt } from './mine-shafts.js'

const cell = (p: Vec3): Vec3 => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })
const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z })
const center = (c: Vec3): Vec3 => ({ x: c.x + 0.5, y: c.y, z: c.z + 0.5 })
const key = (p: Vec3): string => `${p.x},${p.y},${p.z}`

export type Cardinal = 'north' | 'south' | 'east' | 'west'
export const cardinalVec: Record<Cardinal, Vec3> = {
  north: { x: 0, y: 0, z: -1 }, south: { x: 0, y: 0, z: 1 }, east: { x: 1, y: 0, z: 0 }, west: { x: -1, y: 0, z: 0 }
}
/** Mineflayer yaw: 0 faces north (-Z), increasing counter-clockwise (west = +PI/2). */
export function yawToCardinal(yaw: number): Cardinal {
  const normalized = ((yaw % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2)
  const index = Math.round(normalized / (Math.PI / 2)) % 4
  return (['north', 'west', 'south', 'east'] as const)[index]!
}

const liquid = /^(?:lava|water|flowing_lava|flowing_water|bubble_column)$/
const passable = (name?: string): boolean => !name || /^(?:air|cave_air|void_air|light)$/.test(name) || /torch|short_grass|tall_grass|fern|dead_bush|vine|glow_lichen|snow$|leaf_litter|cobweb/.test(name)
const neverMine = /bedrock|end_portal|reinforced_deepslate|barrier|spawner|chest|shulker_box|furnace|bed$|door|trial_spawner|vault/
const fillerItems = ['cobblestone', 'cobbled_deepslate', 'dirt', 'netherrack', 'stone', 'deepslate', 'andesite', 'diorite', 'granite', 'tuff', 'blackstone']
export const oreNames = /(?:_ore|^ancient_debris|^raw_(?:iron|copper|gold)_block)$/

const countItems = (state: Observation, pattern: RegExp): number => state.inventory.filter((item) => pattern.test(item.name)).reduce((sum, item) => sum + item.count, 0)
const firstItem = (state: Observation, names: string[]): string | undefined => names.find((name) => state.inventory.some((item) => item.name === name && item.count > 0))

// Mining stops while this many pickaxe uses remain, so the way back up is never
// dug by hand (a 2026-09-25 run wore out every pickaxe at y16 and took 2h to climb out).
export const pickaxeReserve = 40
export const pickaxeUsesLeft = (state: Observation): number => state.inventory
  .filter((item) => /_pickaxe$/.test(item.name))
  .reduce((sum, item) => sum + item.count * (item.durabilityMax != null ? Math.max(0, item.durabilityMax - (item.durabilityUsed ?? 0)) : 131), 0)
/**
 * Uses to keep for the way up (all carried pickaxes together). A remembered staircase is walked
 * out without digging: the base 40. Otherwise a carved exit costs ~2 uses per block below sea
 * level (Gorev 4: pickaxes wore out on a y48 -> y100 escape), capped at 150 so one fresh iron
 * pickaxe (250) still mines at diamond level (3 x depth asked 404 there, G1 note).
 */
export function pickaxeReserveFor(state: Observation): number {
  if (shaftAt(state.position, 96)) return pickaxeReserve
  const depth = 63 - Math.floor(state.position.y)
  return Math.max(pickaxeReserve, Math.min(150, 2 * depth + 20))
}
const reserveFailure = (startedAt: number, uses: number, reserve: number, evidence: Record<string, unknown> = {}): SkillResult =>
  failed(startedAt, 'TOOL_RESERVE', `Only ${uses} pickaxe uses left (reserve ${reserve} for the way up from this depth): stop digging and keep them for the way up (navigation.escape_to_surface), or craft a new pickaxe first (3 cobblestone + 2 sticks at a crafting table)`, false, { ...evidence, pickaxeUsesLeft: uses, reserve })

const foodNames = /^(?:bread|cooked_[a-z_]+|baked_potato|apple|golden_apple|golden_carrot|carrot|potato|beetroot|melon_slice|sweet_berries|glow_berries|dried_kelp|pumpkin_pie|cookie|mushroom_stew|rabbit_stew|beetroot_soup|honey_bottle)$/
/**
 * The way back to a pickaxe when the last one breaks underground (Gorev 4: 54 min stuck with 495
 * cobblestone and 3 sticks but no table and 2 planks). Kit: a spare pickaxe, or a crafting table
 * (or 4 planks for one) plus 2 sticks (or 2 more planks); cobblestone comes from the tunnel.
 */
export function undergroundKit(state: Observation): { ok: boolean; missing: string[]; warnings: string[] } {
  const count = (pattern: RegExp): number => countItems(state, pattern)
  const warnings = count(foodNames) > 0 ? [] : ['no food carried']
  if (count(/_pickaxe$/) >= 2) return { ok: true, missing: [], warnings }
  const planks = count(/_planks$/) + 4 * count(/(?:_log|_stem|_wood|_hyphae)$/)
  const needTable = count(/^crafting_table$/) > 0 ? 0 : 4
  const needSticks = count(/^stick$/) >= 2 ? 0 : 2
  if (planks >= needTable + needSticks) return { ok: true, missing: [], warnings }
  const missing = [`${needTable + needSticks - planks} more planks (or a log)`]
  if (needTable) missing.push('a crafting_table')
  if (needSticks) missing.push('2 sticks')
  return { ok: false, missing, warnings }
}
const kitText = (kit: { missing: string[]; warnings: string[] }): string => [kit.missing.length ? `missing ${kit.missing.join(', ')}` : '', ...kit.warnings].filter(Boolean).join('; ')

/** Clear one cell, re-mining gravel/sand that falls in from above. */
async function clearCell(body: Body, target: Vec3): Promise<{ ok: boolean; code?: string; name?: string }> {
  for (let attempt = 0; attempt < 5; attempt++) {
    const block = await blockInCell(body, target)
    if (!block || passable(block.name)) return { ok: true }
    if (liquid.test(block.name)) return { ok: false, code: 'HAZARD_LIQUID', name: block.name }
    if (neverMine.test(block.name)) return { ok: false, code: 'UNBREAKABLE_OR_PROTECTED', name: block.name }
    // The tunnel walks into this cell next, which picks plain stone/dirt drops up on the way;
    // chasing each one cost ~0.75 s per block (40% of a stair step). Ores are still collected.
    const mined = await body.executePrimitive({ type: 'mine', position: target, collectDrops: oreNames.test(block.name) })
    if (!mined.ok && mined.code !== 'NO_BLOCK') return { ok: false, code: mined.code, name: block.name }
    if (/gravel|sand|concrete_powder/.test(block.name)) await body.executePrimitive({ type: 'wait', ms: 350 })
  }
  const block = await blockInCell(body, target)
  return block && !passable(block.name) ? { ok: false, code: 'CELL_REFILLS', name: block.name } : { ok: true }
}

/** Visible liquid touching any of the cells about to be opened or entered. */
async function liquidNear(body: Body, cells: Vec3[]): Promise<{ name: string; position: Vec3 } | undefined> {
  const around = cells[0]!
  const blocks = await body.queryBlocks({ center: around, radius: 3, names: ['lava', 'water'], visibleOnly: true, limit: 32 })
  return blocks.map((b) => ({ name: b.name, position: b.position }))
    .find((b) => cells.some((c) => Math.abs(b.position.x - c.x) + Math.abs(b.position.y - c.y) + Math.abs(b.position.z - c.z) <= 1))
}

/** Try to plug a liquid cell with a filler block; returns true if it is solid now. */
async function plugLiquid(body: Body, at: Vec3): Promise<boolean> {
  const state = await body.observe()
  const filler = firstItem(state, fillerItems)
  if (!filler) return false
  const placed = await body.executePrimitive({ type: 'place', item: filler, position: at })
  if (!placed.ok) return false
  const block = await blockInCell(body, at)
  return Boolean(block && !liquid.test(block.name) && !passable(block.name))
}

/**
 * Gorev 9: first water (or bubble column) cell among `cells`, read with blockInCell (not visibleOnly:
 * the cells are right next to the player; a freshly opened tunnel cell can fill from an unseen aquifer).
 */
export async function waterInCells(body: Body, cells: Vec3[]): Promise<Vec3 | undefined> {
  for (const c of cells) {
    const block = await blockInCell(body, c)
    if (block && /^(?:water|flowing_water|bubble_column)$/.test(block.name)) return c
  }
  return undefined
}

/**
 * Make sure the next cell has a floor before stepping in. queryBlocks never returns air, and with
 * human_equivalent perception it also skips blocks the eye cannot see, so "no block" means air OR
 * unseen, never "solid". P11 (verification loop 2, 08:33Z): the step's floor was a 1-deep aquifer
 * hidden from the back edge of the cell; the bot walked into the water and Grim flagged
 * GroundSpoof + Simulation x51. A player leans to the front edge and looks again; a floor that stays
 * unseen gets a filler block (TARGET_OCCUPIED = it is solid after all). Old: MCAI_DESCEND_BLIND_STEP=1.
 */
export async function ensureFloor(body: Body, at: Vec3, d: Vec3, floor: Vec3): Promise<{ ok: boolean; peeked: boolean }> {
  const blind = process.env.MCAI_DESCEND_BLIND_STEP === '1'
  let block = await blockInCell(body, floor)
  let peeked = false
  if (!block && !blind) {
    peeked = true
    await body.executePrimitive({ type: 'goto', position: { x: at.x + 0.5 + d.x * 0.3, y: at.y, z: at.z + 0.5 + d.z * 0.3 }, tolerance: 0.15, timeoutMs: 1500 })
    block = await blockInCell(body, floor)
  }
  const unknown = !block
  if (unknown && blind) return { ok: true, peeked }
  if (!unknown && !passable(block!.name) && !liquid.test(block!.name)) return { ok: true, peeked }
  const filler = firstItem(await body.observe(), fillerItems)
  const placed = filler ? await body.executePrimitive({ type: 'place', item: filler, position: floor }) : undefined
  return { ok: Boolean(placed?.ok || (unknown && placed?.code === 'TARGET_OCCUPIED')), peeked }
}

interface StepOutcome { ok: boolean; gotoCode: string; fallback?: 'walk' | 'goto2'; at: Vec3 }
const inCell = (at: Vec3, target: Vec3): boolean => at.x === target.x && at.z === target.z && at.y === target.y
/**
 * Walk into the next tunnel/stair cell. Pathfinder sometimes stops just short of a freshly dug
 * cell (Gorev 4: 13 STEP_FAILED); a player then simply walks in: look at the cell, hold forward
 * ~0.5 s (no jump: stepping down needs none), and only then try one more short goto.
 */
export async function stepInto(body: Body, target: Vec3, timeoutMs = 2500): Promise<StepOutcome> {
  const moved = await body.executePrimitive({ type: 'goto', position: center(target), tolerance: 0.45, timeoutMs })
  let at = cell((await body.observe()).position)
  if (inCell(at, target)) return { ok: true, gotoCode: moved.code, at }
  const here = (await body.observe()).position
  if (Math.hypot(here.x - (target.x + 0.5), here.z - (target.z + 0.5)) <= 2.2 && Math.abs(here.y - target.y) <= 1.6) {
    await body.executePrimitive({ type: 'look_at', position: { x: target.x + 0.5, y: target.y + 1.5, z: target.z + 0.5 } })
    await body.executePrimitive({ type: 'set_control', control: 'forward', state: true })
    await body.executePrimitive({ type: 'wait', ms: 500 })
    await body.executePrimitive({ type: 'set_control', control: 'forward', state: false })
    await body.executePrimitive({ type: 'wait', ms: 250 })
    at = cell((await body.observe()).position)
    if (inCell(at, target)) return { ok: true, gotoCode: moved.code, fallback: 'walk', at }
  }
  const again = await body.executePrimitive({ type: 'goto', position: center(target), tolerance: 0.45, timeoutMs: 1500 })
  at = cell((await body.observe()).position)
  return { ok: inCell(at, target), gotoCode: `${moved.code}/${again.code}`, fallback: 'goto2', at }
}

async function mineVisibleOres(body: Body, from: Vec3, deadline: number, mined: Record<string, number>, limit = 8): Promise<number> {
  let count = 0
  const failedAt = new Set<string>()
  // Cells next to an ore we just mined: a player looks into the fresh hole and
  // follows the vein even where the first ray from the tunnel was blocked.
  const veinQueue: Vec3[] = []
  const faces: Vec3[] = [{ x: 1, y: 0, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, { x: 0, y: -1, z: 0 }, { x: 0, y: 0, z: 1 }, { x: 0, y: 0, z: -1 }]
  // A drop left in a pit by the previous call (time ran out) is picked up first.
  await recoverPitDrops(body, from, deadline)
  while (count < limit && Date.now() < deadline - 1500) {
    let target: { name: string; position: Vec3 } | undefined
    while (!target && veinQueue.length) {
      const next = veinQueue.shift()!
      if (failedAt.has(key(next))) continue
      const block = await blockInCell(body, next)
      if (block && oreNames.test(block.name)) target = { name: block.name, position: block.position }
    }
    if (!target) {
      const ores = (await body.queryBlocks({ center: from, radius: 5, visibleOnly: true, limit: 64 }))
        .filter((b) => oreNames.test(b.name) && b.distance <= 4.6 && !failedAt.has(key(b.position)))
        .sort((a, b) => a.distance - b.distance)
      target = ores[0]
    }
    if (!target) break
    // Ores under the tunnel floor drop into a pit the pickup walk cannot
    // enter; recoverPitDrops opens it afterwards instead.
    const result = await body.executePrimitive({ type: 'mine', position: target.position, collectDrops: target.position.y >= from.y })
    if (!result.ok) { failedAt.add(key(target.position)); continue }
    mined[target.name] = (mined[target.name] ?? 0) + 1
    count++
    failedAt.add(key(target.position))
    for (const face of faces) veinQueue.push(add(target.position, face))
  }
  if (count > 0) await recoverPitDrops(body, from, deadline, true)
  return count
}

// An ore mined below the tunnel floor beside the lane leaves its drop in a
// 1x1 pit the player cannot step into (the wall above the pit blocks the
// head). A player opens that one block and hops down for the item.
async function recoverPitDrops(body: Body, from: Vec3, deadline: number, settle = false): Promise<void> {
  if (settle) await body.executePrimitive({ type: 'wait', ms: 500 })
  const drops = (await body.queryEntities({ kinds: ['item'], radius: 5, visibleOnly: true, limit: 16 }))
    .filter((drop) => drop.position.y < from.y - 0.3 && Math.abs(drop.position.x - (from.x + 0.5)) <= 2.6 && Math.abs(drop.position.z - (from.z + 0.5)) <= 2.6)
  for (const drop of drops.slice(0, 3)) {
    if (Date.now() > deadline - 1000) return
    const column = { x: Math.floor(drop.position.x), y: from.y, z: Math.floor(drop.position.z) }
    const head = { ...column, y: from.y + 1 }
    const entry = await blockInCell(body, column)
    if (entry && !passable(entry.name)) continue
    const above = await blockInCell(body, head)
    if (above && !passable(above.name)) {
      if (liquid.test(above.name) || neverMine.test(above.name) || await liquidNear(body, [head])) continue
      const opened = await body.executePrimitive({ type: 'mine', position: head, collectDrops: false })
      if (!opened.ok && opened.code !== 'NO_BLOCK') continue
    }
    await body.executePrimitive({ type: 'approach_item', position: drop.position, timeoutMs: 3000 })
  }
}

async function maybeTorch(body: Body, behind: Vec3, steps: number, every: number): Promise<boolean> {
  if (every <= 0 || steps % every !== 0) return false
  const state = await body.observe()
  if (!firstItem(state, ['torch'])) return false
  if ((state.blockLight ?? 0) >= 8) return false
  const floor = await blockInCell(body, { ...behind, y: behind.y - 1 })
  if (!floor || passable(floor.name) || liquid.test(floor.name)) return false
  const placed = await body.executePrimitive({ type: 'place', item: 'torch', position: behind })
  return placed.ok
}

/** Side work (ore approach, torch) may move the player; walk back onto the planned path cell. */
async function returnTo(body: Body, planned: Vec3): Promise<boolean> {
  const actual = cell((await body.observe()).position)
  if (actual.x === planned.x && actual.y === planned.y && actual.z === planned.z) return true
  return (await stepInto(body, planned, 3500)).ok
}

export { cell, add, center, key, liquid, passable, neverMine, fillerItems, countItems, firstItem, reserveFailure, kitText, clearCell, liquidNear, plugLiquid, inCell, mineVisibleOres, recoverPitDrops, maybeTorch, returnTo }
