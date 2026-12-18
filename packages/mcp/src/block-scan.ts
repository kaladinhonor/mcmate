// Allocation-free replacement for mineflayer's bot.findBlocks (A01-3).
//
// findBlocks builds a Block (+ Biome) object for every one of the 4096 cells
// of each section whose palette may match, just to test block.type/name.
// Here membership is a stateId Set: the palette check and the cell test read
// plain numbers. Iteration order (OctahedronIterator over sections, x/y/z
// inside a section), the "finish the started layer" rule, the distance test
// (Vec3.distanceTo, same float arithmetic) and the final stable sort by
// distance are the same as findBlocks, so the result list is identical.
import { createRequire } from 'node:module'
import { Vec3 } from 'vec3'

const require = createRequire(import.meta.url)
const { OctahedronIterator } = require('prismarine-world').iterators as { OctahedronIterator: new (start: Vec3, apothem: number) => { apothem: number; next(): Vec3 | null } }

interface RegistryLike {
  blocks: Record<number, { minStateId: number; maxStateId: number; name: string }>
  blocksArray: Array<{ minStateId: number; maxStateId: number; name: string }>
}

/** All state ids of the given block type ids (findBlocks' numeric matcher compares block.type). */
export function stateIdSet(registry: RegistryLike, blockIds: number[]): Set<number> {
  const states = new Set<number>()
  for (const id of blockIds) {
    const block = registry.blocks[id]
    if (!block) continue
    for (let state = block.minStateId; state <= block.maxStateId; state++) states.add(state)
  }
  return states
}

const nonAirCache = new WeakMap<object, Set<number>>()
/** Every state id except air, cave_air and void_air; computed once per registry. */
export function nonAirStateSet(registry: RegistryLike): Set<number> {
  const cached = nonAirCache.get(registry)
  if (cached) return cached
  const states = new Set<number>()
  for (const block of registry.blocksArray) {
    if (block.name === 'air' || block.name === 'cave_air' || block.name === 'void_air') continue
    for (let state = block.minStateId; state <= block.maxStateId; state++) states.add(state)
  }
  nonAirCache.set(registry, states)
  return states
}

interface BotLike {
  game: { minY: number; height: number }
  world: { getColumn(x: number, z: number): any }
}

export function fastFindBlocks(bot: BotLike, point: { x: number; y: number; z: number }, maxDistance: number, count: number, states: Set<number>): Vec3[] {
  const origin = new Vec3(point.x, point.y, point.z).floored()
  const start = new Vec3(Math.floor(origin.x / 16), Math.floor(origin.y / 16), Math.floor(origin.z / 16))
  const iterator = new OctahedronIterator(start, Math.ceil((maxDistance + 8) / 16))
  const visited = new Set<string>()
  const sectionOffset = Math.abs(bot.game.minY >> 4)
  const totalSections = bot.game.height >> 4
  const local = new Vec3(0, 0, 0)
  let blocks: Vec3[] = []
  let startedLayer = 0
  let next: Vec3 | null = start
  while (next) {
    const column = bot.world.getColumn(next.x, next.z)
    const sectionY = next.y + sectionOffset
    const sectionKey = `${next.x},${next.y},${next.z}`
    if (sectionY >= 0 && sectionY < totalSections && column && !visited.has(sectionKey)) {
      const section = column.sections[sectionY]
      let candidate = Boolean(section)
      if (section?.palette) {
        candidate = false
        for (const state of section.palette) if (states.has(state)) { candidate = true; break }
      }
      if (candidate) {
        const bx = next.x * 16
        const by = sectionY * 16 + bot.game.minY
        const bz = next.z * 16
        for (let x = 0; x < 16; x++) {
          for (let y = 0; y < 16; y++) {
            for (let z = 0; z < 16; z++) {
              local.x = x; local.y = by + y; local.z = z
              if (!states.has(column.getBlockStateId(local))) continue
              const dx = bx + x - origin.x
              const dy = by + y - origin.y
              const dz = bz + z - origin.z
              if (Math.sqrt(dx * dx + dy * dy + dz * dz) <= maxDistance) blocks.push(new Vec3(bx + x, by + y, bz + z))
            }
          }
        }
      }
      visited.add(sectionKey)
    }
    // As findBlocks: finish a started layer, otherwise closer blocks could be missed.
    if (startedLayer !== iterator.apothem && blocks.length >= count) break
    startedLayer = iterator.apothem
    next = iterator.next()
  }
  blocks.sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin))
  if (blocks.length > count) blocks = blocks.slice(0, count)
  return blocks
}
