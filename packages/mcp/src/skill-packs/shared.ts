// Helpers shared by the gameplay skill pack modules. Moved from skill-packs.ts (Gorev 16).
import type { Vec3, Body, SkillResult } from '../contracts.js'
import { shelterFillers } from '../exploration-skills.js'

// Search progress shared across resource.search_animals calls (ring/waypoint cursor).
export const animalSearchState: { center?: Vec3; ring: number; index: number; at: number } = { ring: 1, index: 0, at: 0 }


export const matureCropRules: Record<string, { age: number; seed?: string; mode: 'break_replant' | 'interact' }> = {
  wheat: { age: 7, seed: 'wheat_seeds', mode: 'break_replant' },
  carrots: { age: 7, seed: 'carrot', mode: 'break_replant' },
  potatoes: { age: 7, seed: 'potato', mode: 'break_replant' },
  beetroots: { age: 3, seed: 'beetroot_seeds', mode: 'break_replant' },
  nether_wart: { age: 3, seed: 'nether_wart', mode: 'break_replant' },
  cocoa: { age: 2, seed: 'cocoa_beans', mode: 'break_replant' },
  sweet_berry_bush: { age: 3, mode: 'interact' }
}

export const emergencyShelterBlocks = shelterFillers
export const emergencyDoorItems = [
  'oak_door', 'spruce_door', 'birch_door', 'jungle_door', 'acacia_door', 'dark_oak_door',
  'mangrove_door', 'cherry_door', 'bamboo_door', 'crimson_door', 'warped_door', 'iron_door'
]

// Seeds are planted by using them on the soil's top face, the way a player
// does; generic block placement was refused by the server for crops.
export async function replantCrop(body: Body, item: string, position: Vec3): Promise<SkillResult> {
  if (item !== 'cocoa_beans') {
    const used = await body.executePrimitive({ type: 'use_item_on_block', item, position: { x: position.x, y: position.y - 1, z: position.z }, face: { x: 0, y: 1, z: 0 } })
    // A fresh crop is too low to count as visible, so trust the primitive's
    // block-change evidence instead of a perception query.
    if (used.ok && typeof used.evidence.adjacentAfter === 'string' && !/^(?:air|cave_air)$/.test(used.evidence.adjacentAfter)) return used
    if (used.ok) {
      const cell = (await body.queryBlocks({ center: position, radius: 1, visibleOnly: false, limit: 32 }))
        .find((block) => block.position.x === position.x && block.position.y === position.y && block.position.z === position.z)
      if (cell && cell.name !== 'air') return used
    }
  }
  return body.executePrimitive({ type: 'place', item, position })
}

export const blockAge = (properties: Record<string, string | number | boolean>): number | undefined => {
  const raw = properties.age
  if (typeof raw === 'number') return raw
  if (typeof raw === 'string' && /^\d+$/.test(raw)) return Number(raw)
  return undefined
}

// Containers the player can see right now but has never opened are storage
// too; memory only knows the ones already inspected.
export const storageBlockNames = ['chest', 'barrel', 'trapped_chest']
export async function visibleUnknownContainers(body: Body, known: Array<{ position: Vec3 }>, dimension: string): Promise<Array<{ id: string; position: Vec3; dimension: string }>> {
  const seen = new Set(known.map((c) => `${c.position.x},${c.position.y},${c.position.z}`))
  return (await body.queryBlocks({ names: storageBlockNames, radius: 16, visibleOnly: true, limit: 16 }))
    .filter((block) => !seen.has(`${block.position.x},${block.position.y},${block.position.z}`))
    .map((block) => ({ id: `visible:${block.position.x},${block.position.y},${block.position.z}`, position: block.position, dimension }))
}
