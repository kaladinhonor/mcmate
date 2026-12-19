// Exploration shelter digging (split from exploration-skills.ts): the filler block list, digInShelter (seal
// yourself into the rock) and the underground ceiling check.
import type { Body, Observation, Vec3 } from './contracts.js'
import { classifyBlock } from './block-protection.js'
import { blockInCell } from './skill-result.js'
import { cardinalVec, fillerItems, firstItem, key, liquid, liquidNear, neverMine, passable } from './exploration-helpers.js'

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

export { undergroundCeiling }
