// Human-equivalent block visibility (raycasts, view spots).
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import { Vec3 as McVec3 } from 'vec3'
import type { BlockObservation, Vec3 } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { goals, v, distance } from './shared.js'

export async function approachBlockView(body: MineflayerBody, bot: Bot, block: any, signal?: AbortSignal): Promise<void> {
  const center = block.position.offset(0.5, 0.5, 0.5)
  const ready = (): boolean => body.blockVisible(bot, block, v(bot.entity.position)) && bot.entity.position.distanceTo(center) <= 4.5
  if (ready() || bot.entity.position.distanceTo(center) > 32) return
  for (const spot of body.containerViewSpots(bot, block.position).slice(0, 3)) {
    try {
      bot.pathfinder.setMovements(body.nonDestructiveMovements(bot))
      await body.pathfinderGoto(bot, new goals.GoalBlock(spot.x, spot.y, spot.z), signal ?? new AbortController().signal, 7_000, 'block_view')
    } catch (error) {
      if (signal?.aborted || body.isAbortError(error)) throw error
    }
    if (ready()) return
  }
}

export function containerViewSpots(body: MineflayerBody, bot: Bot, target: McVec3): McVec3[] {
  const solid = (pos: McVec3): boolean => (bot.blockAt(pos)?.boundingBox ?? 'empty') === 'block'
  const free = (pos: McVec3): boolean => { const b = bot.blockAt(pos); return !!b && b.boundingBox === 'empty' && !/lava|water|fire/.test(b.name) }
  const center = target.offset(0.5, 0.5, 0.5)
  const spots: Array<{ pos: McVec3; cost: number }> = []
  for (let dx = -3; dx <= 3; dx++) for (let dy = -2; dy <= 1; dy++) for (let dz = -3; dz <= 3; dz++) {
    const feet = target.offset(dx, dy, dz)
    if (!free(feet) || !free(feet.offset(0, 1, 0)) || !solid(feet.offset(0, -1, 0))) continue
    const eye = feet.offset(0.5, 1.62, 0.5)
    if (eye.distanceTo(center) > 4.25) continue
    const dir = center.minus(eye)
    const length = dir.norm()
    const hit = (bot.world as any).raycast?.(eye, dir.normalize(), length + 0.5)
    // The other half of a bed may take the ray first: that still sees the bed.
    if (hit && !hit.position.equals(target) && !(hit.name === bot.blockAt(target)?.name && hit.position.distanceTo(target) <= 1)) continue
    spots.push({ pos: feet, cost: feet.distanceTo(bot.entity.position) })
  }
  return spots.sort((a, b) => a.cost - b.cost).map((spot) => spot.pos)
}

export function blockVisible(body: MineflayerBody, bot: Bot, block: any, center: Vec3): boolean {
  if (body.perceptionMode === 'omniscient_client') return true
  const canSeeBlock = (bot as any).canSeeBlock
  if (typeof canSeeBlock !== 'function') return distance(center, v(block.position)) <= 5
  if (canSeeBlock.call(bot, block)) return true
  // Centre-only rays miss blocks right next to the player whose centre is
  // hidden behind a neighbour (e.g. a tunnel wall at foot level seen past
  // the wall at head level) although their inner face is plainly visible.
  const eye = bot.entity.position.offset(0, 1.62, 0)
  const blockCenter = block.position.offset(0.5, 0.5, 0.5)
  if (eye.distanceTo(blockCenter) <= 3 && body.blockSurfaceVisible(bot, block, 4.5)) return true
  // A ray aimed at a floor block's centre from a shallow angle lands on the
  // nearer neighbour's top face, so mineflayer's canSeeBlock calls most
  // ground more than ~2 blocks away invisible. Look at the centre of each
  // exposed face that points towards the eye instead, as a player would.
  return body.exposedFaceVisible(bot, block, eye, 48)
}

export function exposedFaceVisible(body: MineflayerBody, bot: Bot, block: any, eye: McVec3, maxDistance: number): boolean {
  const faces = [
    new McVec3(0, 1, 0), new McVec3(0, -1, 0), new McVec3(1, 0, 0),
    new McVec3(-1, 0, 0), new McVec3(0, 0, 1), new McVec3(0, 0, -1)
  ]
  for (const normal of faces) {
    const faceCenter = block.position.offset(0.5 + normal.x * 0.499, 0.5 + normal.y * 0.499, 0.5 + normal.z * 0.499)
    const toEye = eye.minus(faceCenter)
    if (toEye.x * normal.x + toEye.y * normal.y + toEye.z * normal.z <= 0) continue
    const neighbour = bot.blockAt(block.position.plus(normal))
    if (neighbour && neighbour.boundingBox === 'block' && !/glass|leaves|ice$|slab|stairs|fence|pane|bars|door|trapdoor/.test(neighbour.name)) continue
    if (body.raycastHitsBlock(bot, block, faceCenter, maxDistance)) return true
  }
  return false
}

export function blockSurfaceVisible(body: MineflayerBody, bot: Bot, block: any, maxDistance: number): boolean {
  if (body.perceptionMode === 'omniscient_client') return true
  const offsets = [
    new McVec3(0.5, 0.5, 0.5),
    new McVec3(0.5, 0.999, 0.5), new McVec3(0.5, 0.001, 0.5),
    new McVec3(0.999, 0.5, 0.5), new McVec3(0.001, 0.5, 0.5),
    new McVec3(0.5, 0.5, 0.999), new McVec3(0.5, 0.5, 0.001)
  ]
  return offsets.some((offset) => body.raycastHitsBlock(bot, block, block.position.plus(offset), maxDistance))
}

export function visibleBlockFaceDelta(body: MineflayerBody, bot: Bot, block: any, face: McVec3, maxDistance: number): McVec3 | undefined {
  if (body.perceptionMode === 'omniscient_client') return new McVec3(0.5 + face.x * 0.5, 0.5 + face.y * 0.5, 0.5 + face.z * 0.5)
  // A face can only be clicked from in front of its plane (Grim PositionPlace/PositionBreak): the ray
  // below could still reach the block through another face and hit the "same block".
  if (!body.eyeInFrontOfFace(bot, block.position, face)) return undefined
  const samples = [0.5, 0.22, 0.78, 0.06, 0.94]
  const fixedX = 0.5 + face.x * 0.499
  const fixedY = 0.5 + face.y * 0.499
  const fixedZ = 0.5 + face.z * 0.499
  const deltas: McVec3[] = []
  if (face.x !== 0) {
    for (const y of samples) for (const z of samples) deltas.push(new McVec3(fixedX, y, z))
  } else if (face.y !== 0) {
    for (const x of samples) for (const z of samples) deltas.push(new McVec3(x, fixedY, z))
  } else {
    for (const x of samples) for (const y of samples) deltas.push(new McVec3(x, y, fixedZ))
  }
  // Prefer the face centre, then progressively more peripheral click points.
  deltas.sort((a, b) => a.distanceTo(new McVec3(0.5, 0.5, 0.5)) - b.distanceTo(new McVec3(0.5, 0.5, 0.5)))
  return deltas.find((delta) => body.raycastHitsBlock(bot, block, block.position.plus(delta), maxDistance))
}

export function eyeInFrontOfFace(body: MineflayerBody, bot: Bot, blockPosition: McVec3, face: McVec3): boolean {
  const p = bot.entity.position
  const eyeY = p.y + Number((bot.entity as any).eyeHeight ?? 1.62)
  const margin = 0.03
  if (face.x > 0) return p.x > blockPosition.x + 1 + margin
  if (face.x < 0) return p.x < blockPosition.x - margin
  if (face.y > 0) return eyeY > blockPosition.y + 1 + margin
  if (face.y < 0) return eyeY < blockPosition.y - margin
  if (face.z > 0) return p.z > blockPosition.z + 1 + margin
  if (face.z < 0) return p.z < blockPosition.z - margin
  return true
}

export function raycastHitsBlock(body: MineflayerBody, bot: Bot, block: any, point: McVec3, maxDistance: number): boolean {
  const eye = bot.entity.position.offset(0, Number((bot.entity as any).eyeHeight ?? 1.62), 0)
  const delta = point.minus(eye)
  const range = delta.norm()
  if (!Number.isFinite(range) || range <= 0 || range > maxDistance) return false
  const hit = bot.world.raycast(eye, delta.scaled(1 / range), range + 0.05) as any
  // Shapeless or thin blocks (flowers, grass, leaf litter, snow layers) are
  // never "hit" by the ray; reaching the sample point unobstructed is what
  // seeing them means.
  if (!hit) return block.boundingBox === 'empty' || !Array.isArray(block.shapes) || block.shapes.length === 0 || block.shapes.every((shape: number[]) => Number(shape[4]) - Number(shape[1]) < 0.5)
  const hitPosition = hit.position ?? (Number.isFinite(hit.x) && Number.isFinite(hit.y) && Number.isFinite(hit.z)
    ? new McVec3(hit.x, hit.y, hit.z)
    : undefined)
  return Boolean(hitPosition?.equals?.(block.position))
}

export function blockObservation(body: MineflayerBody, bot: Bot, block: any, center: Vec3, observedAt: number, visible = body.blockVisible(bot, block, center)): BlockObservation {
  if (visible) body.rememberSeenBlock(block.position, observedAt)
  const faces: BlockObservation['exposedFaces'] = []
  const offsets: Array<[BlockObservation['exposedFaces'][number], McVec3]> = [
    ['up', new McVec3(0, 1, 0)], ['down', new McVec3(0, -1, 0)], ['north', new McVec3(0, 0, -1)],
    ['south', new McVec3(0, 0, 1)], ['east', new McVec3(1, 0, 0)], ['west', new McVec3(-1, 0, 0)]
  ]
  for (const [face, offset] of offsets) {
    const adjacent = bot.world.getBlock(block.position.plus(offset))
    if (!adjacent || adjacent.boundingBox === 'empty' || adjacent.name === 'air') faces.push(face)
  }
  const harvestTools = block.harvestTools
    ? Object.keys(block.harvestTools).map((id) => (bot.registry as any).items?.[Number(id)]?.name).filter((x): x is string => Boolean(x))
    : []
  const position = v(block.position)
  const blockDistance = distance(center, position)
  return {
    name: block.name,
    position,
    distance: blockDistance,
    stateId: block.stateId,
    properties: typeof block.getProperties === 'function' ? block.getProperties() : {},
    hardness: typeof block.hardness === 'number' ? block.hardness : undefined,
    collision: block.boundingBox === 'block',
    harvestTools,
    exposedFaces: faces,
    visible,
    discovered: true,
    reachable: visible && blockDistance <= 5.5,
    lastSeenAt: observedAt
  }
}
