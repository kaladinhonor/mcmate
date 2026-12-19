// Exploration state and structure finding (split from exploration-skills.ts): per-skill progress state, the marker
// blocks of structures, and eye-of-ender triangulation.
import type { Vec3 } from './contracts.js'
import type { Cardinal } from './exploration-helpers.js'

const rightOf: Record<Cardinal, Cardinal> = { north: 'east', east: 'south', south: 'west', west: 'north' }
const opposite: Record<Cardinal, Cardinal> = { north: 'south', south: 'north', east: 'west', west: 'east' }
const undergroundStructures = new Set(['mineshaft', 'stronghold', 'dungeon', 'trial_chambers', 'ancient_city', 'lava_pool'])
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

export { rightOf, opposite, undergroundStructures, stairState, branchState, exploreState, eyeThrows }
