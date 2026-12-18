import { z } from 'zod'
import type { Body, Observation, SkillResult, Vec3 } from './contracts.js'
import type { SkillDefinition } from './skills.js'
import { blockInCell, failed, ok } from './skill-result.js'
import { extendShaft, nearestShaft, shaftAt, startShaft, type MineShaft } from './mine-shafts.js'
import { classifyBlock } from './block-protection.js'
import { waterAvoidEnabled, waterSkillRefusal } from './water-avoid.js'

// Underground progression and exploration, played the way a careful human
// plays: only visible ore is targeted (no x-ray), every newly opened cell is
// checked for liquids before stepping in, and long jobs report *_PROGRESS so
// they can be continued by repeated calls or a background job.

const cell = (p: Vec3): Vec3 => ({ x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) })
const add = (a: Vec3, b: Vec3): Vec3 => ({ x: a.x + b.x, y: a.y + b.y, z: a.z + b.z })
const center = (c: Vec3): Vec3 => ({ x: c.x + 0.5, y: c.y, z: c.z + 0.5 })
const key = (p: Vec3): string => `${p.x},${p.y},${p.z}`

export type Cardinal = 'north' | 'south' | 'east' | 'west'
export const cardinalVec: Record<Cardinal, Vec3> = {
  north: { x: 0, y: 0, z: -1 }, south: { x: 0, y: 0, z: 1 }, east: { x: 1, y: 0, z: 0 }, west: { x: -1, y: 0, z: 0 }
}
const rightOf: Record<Cardinal, Cardinal> = { north: 'east', east: 'south', south: 'west', west: 'north' }
const opposite: Record<Cardinal, Cardinal> = { north: 'south', south: 'north', east: 'west', west: 'east' }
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

// Solid blocks a player would use to seal a hole. Gravel/sand are excluded:
// as a roof they fall onto the player's head.
export const shelterFillers = [
  ...fillerItems, 'cobbled_deepslate', 'mossy_cobblestone', 'coarse_dirt', 'rooted_dirt', 'mud', 'packed_mud',
  'stone_bricks', 'bricks', 'mud_bricks', 'sandstone', 'red_sandstone', 'end_stone', 'basalt', 'smooth_basalt', 'calcite',
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks', 'mangrove_planks',
  'cherry_planks', 'pale_oak_planks', 'bamboo_planks', 'crimson_planks', 'warped_planks'
]
const needsPickaxe = /stone|deepslate|_ore$|andesite|diorite|granite|tuff|netherrack|blackstone|basalt|terracotta|calcite|obsidian|bricks|end_stone/

/**
 * The classic survival panic room: dig three blocks straight down, stand at the
 * bottom and cap the hole one block above the head. The surrounding ground is
 * the wall, so it needs a single block (the dug drops are enough) and works on
 * slopes, ledges and in forests where free-standing walls have no support.
 */
export async function digInShelter(body: Body, deadline: number, signal?: AbortSignal): Promise<{ ok: boolean; code: string; message: string; evidence: Record<string, unknown> }> {
  const fail = (code: string, message: string, evidence: Record<string, unknown> = {}) => ({ ok: false, code, message, evidence })
  let state = await body.observe()
  if (state.inLava || state.inWater) return fail('UNSAFE_SHELTER_SITE', 'Cannot dig in while in lava or water')
  const top = { x: Math.floor(state.position.x), y: Math.floor(state.position.y + 0.2), z: Math.floor(state.position.z) }
  const hasPickaxe = state.inventory.some((item) => /_pickaxe$/.test(item.name))
  const dug: string[] = []
  for (let depth = 1; depth <= 3; depth++) {
    if (signal?.aborted) return fail('ACTION_CANCELLED', 'Dig-in cancelled', { dug })
    if (Date.now() > deadline) return fail('DIG_IN_TIMEOUT', `Dig-in ran out of time after ${dug.length} blocks`, { dug })
    const target = { x: top.x, y: top.y - depth, z: top.z }
    const block = await blockInCell(body, target)
    if (block && liquid.test(block.name)) return fail('HAZARD_LIQUID', `${block.name} under the player`, { dug, at: target })
    if (block && neverMine.test(block.name)) return fail('UNBREAKABLE_OR_PROTECTED', `${block.name} under the player`, { dug, at: target })
    if (block && !hasPickaxe && needsPickaxe.test(block.name)) return fail('NEEDS_PICKAXE', `Digging ${block.name} by hand is too slow for an emergency`, { dug, at: target })
    const hazard = await liquidNear(body, [target])
    if (hazard) return fail('HAZARD_LIQUID', `${hazard.name} next to the dig cell`, { dug, at: hazard.position })
    if (block && !passable(block.name)) {
      // No drop collection: chasing a popped item would walk the player off
      // the hole. The drop falls in with the player and is picked up anyway.
      const mined = await body.executePrimitive({ type: 'mine', position: target, collectDrops: false })
      if (!mined.ok && mined.code !== 'NO_BLOCK') return fail('DIG_IN_BLOCKED', `Could not dig ${block.name}: ${mined.message}`, { dug, at: target, primitiveCode: mined.code })
      dug.push(block.name)
    }
    await body.executePrimitive({ type: 'wait', ms: 350 })
    state = await body.observe()
    const feetY = Math.floor(state.position.y + 0.05)
    if (feetY < target.y) return fail('FELL_INTO_CAVITY', `Fell below the dug hole to y=${feetY}; there is a cave underneath`, { dug, position: state.position })
    if (feetY > target.y) {
      // Knocked or stepped off the hole: walk back over it and drop in.
      const open = await blockInCell(body, target)
      if (!open || passable(open.name)) {
        await body.executePrimitive({ type: 'goto', position: { x: top.x + 0.5, y: target.y + 1, z: top.z + 0.5 }, tolerance: 0.2, timeoutMs: 1500 })
        await body.executePrimitive({ type: 'wait', ms: 350 })
        state = await body.observe()
        if (Math.floor(state.position.y + 0.05) === target.y && Math.floor(state.position.x) === top.x && Math.floor(state.position.z) === top.z) continue
      }
      // Still standing on something (a block the pre-scan could not see).
      const again = await body.executePrimitive({ type: 'mine', position: target, collectDrops: false })
      await body.executePrimitive({ type: 'wait', ms: 350 })
      state = await body.observe()
      if (Math.floor(state.position.y + 0.05) > target.y) return fail('DIG_IN_BLOCKED', `Could not drop into the hole at y=${target.y}: ${again.message}`, { dug })
    }
  }
  // Walls: the four orthogonal cells at feet and head level must block mobs.
  const feet = top.y - 3
  const patched: Vec3[] = []
  for (const dy of [0, 1]) for (const d of Object.values(cardinalVec)) {
    const side = { x: top.x + d.x, y: feet + dy, z: top.z + d.z }
    const block = await blockInCell(body, side)
    if (block && !passable(block.name) && !liquid.test(block.name)) continue
    state = await body.observe()
    const filler = firstItem(state, shelterFillers)
    if (!filler) return fail('SHELTER_MATERIAL_EXHAUSTED', 'Hole wall is open and no filler block is carried', { dug, open: side })
    const placed = await body.executePrimitive({ type: 'place', item: filler, position: side })
    if (!placed.ok && placed.code !== 'TARGET_OCCUPIED') return fail('DIG_IN_WALL_OPEN', `Hole wall at ${key(side)} is open and could not be sealed: ${placed.message}`, { dug, open: side })
    patched.push(side)
  }
  state = await body.observe()
  const roofItem = firstItem(state, shelterFillers)
  if (!roofItem) return fail('SHELTER_MATERIAL_EXHAUSTED', 'No block left to cap the hole', { dug })
  const roof = { x: top.x, y: top.y - 1, z: top.z }
  const capped = await body.executePrimitive({ type: 'place', item: roofItem, position: roof })
  if (!capped.ok) return fail('DIG_IN_ROOF_FAILED', `Could not cap the hole: ${capped.message}`, { dug, roof, primitiveCode: capped.code })
  return {
    ok: true,
    code: 'OK',
    message: 'Dug in three blocks and capped the hole overhead',
    evidence: { center: { x: top.x + 0.5, y: feet, z: top.z + 0.5 }, roof, dug, patchedWalls: patched, exitHint: 'In the morning use navigation.escape_to_surface (no pickaxe: navigation.hand_stair_up); navigation.pillar_up only where 1x1 towers are allowed.' }
  }
}

// Structures that are found underground: exploring for them from a cave is legitimate (G1 note).
const undergroundStructures = new Set(['mineshaft', 'stronghold', 'dungeon', 'trial_chambers', 'ancient_city', 'lava_pool'])

/**
 * Underground as a player judges it without x-ray: no sky light and either deep (y < 50) or a
 * natural rock/earth ceiling over the head (a house has a man-made roof, skyLight 0 too).
 */
async function undergroundCeiling(body: Body, state: Observation): Promise<string | undefined> {
  if ((state.skyLight ?? 15) !== 0) return undefined
  if (state.position.y < 50) return `y${Math.floor(state.position.y)}`
  const x = Math.floor(state.position.x)
  const z = Math.floor(state.position.z)
  const headY = Math.floor(state.position.y + 0.05) + 1
  const ceiling = (await body.queryBlocks({ center: { x: x + 0.5, y: headY + 4, z: z + 0.5 }, radius: 5, visibleOnly: false, limit: 512 }))
    .filter((block) => block.position.x === x && block.position.z === z && block.position.y > headY && block.position.y <= headY + 8 && block.collision !== false && !passable(block.name) && !liquid.test(block.name))
    .sort((a, b) => a.position.y - b.position.y)[0]
  return ceiling && classifyBlock(ceiling.name) === 'natural' && !/_log$|_leaves$/.test(ceiling.name) ? `${ceiling.name} ceiling` : undefined
}

const stairState: { dir?: Cardinal } = {}
const branchState: { origin?: Vec3; dir?: Cardinal; side?: Cardinal; lane: number; step: number; y?: number; at: number } = { lane: 0, step: 0, at: 0 }
const exploreState: { visited: Map<string, number>; center?: Vec3; at: number } = { visited: new Map(), at: 0 }
const eyeThrows: Array<{ from: Vec3; dir: { x: number; z: number }; at: number }> = []

// Marker blocks a human uses to recognize structures at a glance.
export const structureMarkers: Record<string, string[]> = {
  village: ['bell', 'dirt_path', 'hay_block', 'composter', 'lectern', 'cartography_table', 'fletching_table', 'smithing_table', 'grindstone', 'stonecutter', 'loom'],
  ruined_portal: ['crying_obsidian', 'obsidian'],
  desert_pyramid: ['chiseled_sandstone', 'blue_terracotta'],
  jungle_temple: ['mossy_cobblestone', 'chiseled_stone_bricks'],
  mineshaft: ['rail', 'cobweb', 'dark_oak_fence', 'oak_fence'],
  stronghold: ['end_portal_frame', 'mossy_stone_bricks', 'cracked_stone_bricks', 'iron_bars', 'stone_bricks'],
  dungeon: ['spawner', 'mossy_cobblestone'],
  trial_chambers: ['trial_spawner', 'vault', 'tuff_bricks', 'waxed_copper_grate', 'copper_grate'],
  ancient_city: ['reinforced_deepslate', 'sculk_shrieker', 'sculk_catalyst', 'deepslate_tiles'],
  trail_ruins: ['suspicious_gravel', 'mud_bricks'],
  pillager_outpost: ['dark_oak_log', 'birch_planks', 'cobblestone_stairs'],
  nether_fortress: ['nether_bricks', 'nether_brick_fence', 'nether_wart'],
  bastion: ['gilded_blackstone', 'polished_blackstone_bricks', 'cracked_polished_blackstone_bricks'],
  lava_pool: ['lava'],
  water: ['water']
}

export function triangulate(a: { from: Vec3; dir: { x: number; z: number } }, b: { from: Vec3; dir: { x: number; z: number } }): { x: number; z: number; angleDeg: number } | undefined {
  const cross = a.dir.x * b.dir.z - a.dir.z * b.dir.x
  const angleDeg = Math.asin(Math.min(1, Math.abs(cross))) * 180 / Math.PI
  if (angleDeg < 3) return undefined
  const dx = b.from.x - a.from.x
  const dz = b.from.z - a.from.z
  const t = (dx * b.dir.z - dz * b.dir.x) / cross
  if (t < 0) return undefined
  return { x: a.from.x + a.dir.x * t, z: a.from.z + a.dir.z * t, angleDeg }
}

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
