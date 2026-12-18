// A01-4: mineflayer-pathfinder's Movements.getBlock builds a fresh prismarine Block
// (bot.blockAt -> Block.fromStateId + light/biome/block-entity lookups) and recomputes
// its movement flags for every neighbour of every A* node. The flags depend only on the
// block state and the Movements sets, so one template per stateId is computed once and
// each call returns a thin Object.create(template) carrying position/height.
// Callers that write flags (the door wrapper) write own properties on that thin object,
// never on the template. Same results as the original (see movement-block-cache.test).
// MCAI_FAST_MOVEMENT_BLOCKS=0 switches back to the original getBlock.
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

type AnyMovements = Record<string, any>

const missing = (dy: number) => ({ replaceable: false, canFall: false, safe: false, physical: false, liquid: false, climbable: false, height: dy, openable: false })

const setNames = ['climbables', 'carpets', 'blocksToAvoid', 'fences', 'replaceables', 'liquids', 'gravityBlocks', 'openable'] as const

export function installBlockTemplateCache(bot: any, movements: AnyMovements): boolean {
  if (process.env.MCAI_FAST_MOVEMENT_BLOCKS === '0' || movements.blockTemplateCache) return false
  const world = bot?.world
  if (!world || typeof world.getColumnAt !== 'function') return false
  const Vec3 = nodeRequire('vec3').Vec3 as new (x: number, y: number, z: number) => { x: number; y: number; z: number }
  const Block = nodeRequire('prismarine-block')(bot.registry) as { fromStateId(id: number, biome: number): any }
  const templates = new Map<number, any>()
  let signature = ''
  const currentSignature = (): string => setNames.map((name) => (movements[name] as Set<number> | undefined)?.size ?? -1).join(',')
  const template = (stateId: number): any => {
    let t = templates.get(stateId)
    if (t) return t
    const b = Block.fromStateId(stateId, 0)
    b.climbable = movements.climbables.has(b.type)
    b.safe = (b.boundingBox === 'empty' || b.climbable || movements.carpets.has(b.type)) && !movements.blocksToAvoid.has(b.type)
    b.physical = b.boundingBox === 'block' && !movements.fences.has(b.type)
    b.replaceable = movements.replaceables.has(b.type) && !b.physical
    b.liquid = movements.liquids.has(b.type)
    b.canFall = movements.gravityBlocks.has(b.type)
    b.openable = movements.openable.has(b.type)
    let top = 0
    for (const shape of b.shapes as number[][]) top = Math.max(top, shape[4]!)
    b.topOffset = top
    templates.set(stateId, b)
    return b
  }
  movements.blockTemplateCache = templates
  movements.getBlock = function cachedGetBlock(pos: { x: number; y: number; z: number } | null, dx: number, dy: number, dz: number) {
    if (!pos) return missing(dy)
    const position = new Vec3(pos.x + dx, pos.y + dy, pos.z + dz)
    const column = world.getColumnAt(position)
    if (!column) return missing(dy)
    // The Movements sets can change after creation (door passing adds doors to openable): rebuild then.
    const now = currentSignature()
    if (now !== signature) { templates.clear(); signature = now }
    const cx = Math.floor(position.x) & 15
    const cz = Math.floor(position.z) & 15
    const stateId = column.getBlockStateId(new Vec3(cx, Math.floor(position.y), cz))
    const t = template(stateId)
    const b = Object.create(t)
    b.position = new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z))
    b.height = pos.y + dy + Math.max(0, t.topOffset)
    return b
  }
  return true
}
