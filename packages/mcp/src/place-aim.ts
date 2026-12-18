// Gorev 10 (yerlestirme, Grim RotationPlace "Placed a block while not looking at it"; 60 dk tur 2026-12-16
// 01:21:04-05Z, building.build_house {size:5}, verbose 00 = post-flying, 01 = pre-flying).
//
// Grim (RotationPlace.java:83-133) ray-traces from the last claimed position + every eye height (1.62/1.27/0.4)
// along the last SENT rotation (yaw/pitch, lastYaw/pitch, lastYaw/lastPitch) for at most the
// block_interaction_range attribute (4.5 in survival, RotationPlace.java:120,127) and needs the clicked block's
// cube on that segment. The vanilla client cannot send anything else: use_item_on is built from the crosshair
// hit (GameRenderer.pick -> Minecraft.hitResult) of the current rotation, limited to blockInteractionRange().
//
// The bot aimed once from the position at lookAt() time and then wrote block_place for the PRE-CHOSEN block/face,
// whatever the sent rotation pointed at from where the bot was when the packet left. In the tour the bot stood in a
// pit one block under the house floor (Grim: y 92, plan y 93; quick_status 01:21:09 y 92.4 = mid-jump): goCentre's
// goto pressed jump and directWalkToward reported arrival in the air (3D distance <= 0.8 on the way up), so the
// next placements were aimed from a rising eye and judged after the fall -> 00, then 01, 01 until it landed.
// Second, rarer gap: the click point budget was 5.0 blocks (visibleBlockFaceDelta(..., 5.0)), Grim's ray 4.5
// (roof corners from <= 1.2 off the room centre; the strict 4.0 guard measures to the nearest cell point, not
// to the clicked face point).
//
// Fix (vanilla model): pick click points within blockInteractionRange - 0.05, and after the look send the
// placement only for what the crosshair of the last sent rotation really hits (same block, same face, cursor =
// hit point); otherwise re-aim (at most 3 aims) or report the face as unusable. Old: MCAI_PLACE_AIM_LEGACY=1.
import { Vec3 } from 'vec3'
import { lookDirection, type Vec3Like } from './human-limits.js'

export const placeAimLegacy = (env: NodeJS.ProcessEnv = process.env): boolean => env.MCAI_PLACE_AIM_LEGACY === '1'

/** Old click-point budget of the place primitive (eye -> sampled face point). */
export const LEGACY_PLACE_REACH = 5.0
/** Headroom under Grim's float/trig ray (RotationPlace.java:126-127) so a point on the limit is not a coin flip. */
export const PLACE_REACH_MARGIN = 0.05

const ATTRIBUTE_KEYS = ['minecraft:block_interaction_range', 'block_interaction_range', 'minecraft:player.block_interaction_range', 'player.block_interaction_range']

/** Survival block reach of the vanilla client: the block_interaction_range attribute (4.5; creative 5.0). */
export function blockInteractionRange(bot: any): number {
  const attributes = bot?.entity?.attributes
  if (attributes && typeof attributes === 'object') {
    for (const key of ATTRIBUTE_KEYS) {
      const value = Number(attributes[key]?.value)
      if (Number.isFinite(value) && value > 0 && value <= 64) return value
    }
  }
  return bot?.game?.gameMode === 'creative' ? 5.0 : 4.5
}

/** Eye -> click point budget used to choose and to verify a placement. */
export function placeReach(bot: any): number {
  return blockInteractionRange(bot) - PLACE_REACH_MARGIN
}

export interface Rotation { yaw: number; pitch: number }

/**
 * Remember the rotation of every outgoing look/position_look (what Grim stores as player.yaw/pitch). Installed as
 * the outermost client.write wrapper; re-installed when another layer replaced client.write (strict-guards
 * uninstall restores its saved original), and then the remembered value is dropped (it could be stale).
 */
export function trackSentRotation(bot: any): void {
  const client = bot?._client
  if (!client || typeof client.write !== 'function') return
  if (client.__mcaiSentRotationWrapper && client.write === client.__mcaiSentRotationWrapper) return
  bot.__mcaiSentRotation = undefined
  const inner = client.write.bind(client)
  const wrapper = (name: string, params: any): unknown => {
    if ((name === 'look' || name === 'position_look') && params && Number.isFinite(params.yaw) && Number.isFinite(params.pitch)) {
      // Notchian degrees -> mineflayer radians (conversions.js fromNotchianYaw/Pitch).
      bot.__mcaiSentRotation = { yaw: Math.PI - (params.yaw * Math.PI) / 180, pitch: -(params.pitch * Math.PI) / 180 }
    }
    return inner(name, params)
  }
  client.write = wrapper
  client.__mcaiSentRotationWrapper = wrapper
}

/** Last sent rotation if known, else the look target (equal to it once the physics look task finished). */
export function sentRotation(bot: any): Rotation {
  const sent = bot?.__mcaiSentRotation
  const client = bot?._client
  if (sent && client?.write === client?.__mcaiSentRotationWrapper && Number.isFinite(sent.yaw) && Number.isFinite(sent.pitch)) return sent
  return { yaw: Number(bot?.entity?.yaw ?? 0), pitch: Number(bot?.entity?.pitch ?? 0) }
}

// prismarine-world BlockFace: BOTTOM 0, TOP 1, NORTH 2, SOUTH 3, WEST 4, EAST 5 (same order as block_place direction).
const FACE_VECTORS: Record<number, Vec3Like> = {
  0: { x: 0, y: -1, z: 0 }, 1: { x: 0, y: 1, z: 0 }, 2: { x: 0, y: 0, z: -1 },
  3: { x: 0, y: 0, z: 1 }, 4: { x: -1, y: 0, z: 0 }, 5: { x: 1, y: 0, z: 0 }
}

export interface CrosshairHit {
  position: Vec3Like
  face: Vec3Like
  /** Hit point relative to the block (block_place cursor). */
  cursor: Vec3Like
  distance: number
  name?: string
}

/**
 * The block the vanilla crosshair would target: first collision shape along the ray from the eye with the given
 * rotation (fluids and shapeless plants are passed through, ClipContext.Fluid.NONE), within `range` blocks.
 */
export function crosshairHit(bot: any, range: number, rotation: Rotation = sentRotation(bot)): CrosshairHit | undefined {
  const p = bot?.entity?.position
  if (!p || !bot.world || typeof bot.world.raycast !== 'function') return undefined
  const eye = new Vec3(p.x, p.y + Number(bot.entity.eyeHeight ?? 1.62), p.z)
  const d = lookDirection(rotation.yaw, rotation.pitch)
  const hit = bot.world.raycast(eye, new Vec3(d.x, d.y, d.z), range + 1) as any
  if (!hit?.position || !hit.intersect) return undefined
  const face = FACE_VECTORS[Number(hit.face)]
  if (!face) return undefined
  const distance = Math.hypot(hit.intersect.x - eye.x, hit.intersect.y - eye.y, hit.intersect.z - eye.z)
  if (!(distance <= range)) return undefined
  const clamp = (v: number): number => Math.min(1, Math.max(0, v))
  return {
    position: { x: hit.position.x, y: hit.position.y, z: hit.position.z },
    face,
    cursor: { x: clamp(hit.intersect.x - hit.position.x), y: clamp(hit.intersect.y - hit.position.y), z: clamp(hit.intersect.z - hit.position.z) },
    distance,
    name: hit.name
  }
}

/** The crosshair is on `face` of the block at `reference` (what use_item_on is about to claim). */
export function hitsFace(hit: CrosshairHit | undefined, reference: Vec3Like, face: Vec3Like): hit is CrosshairHit {
  return Boolean(hit &&
    hit.position.x === reference.x && hit.position.y === reference.y && hit.position.z === reference.z &&
    hit.face.x === face.x && hit.face.y === face.y && hit.face.z === face.z)
}

export interface AimDeps {
  /** Click point (relative to the reference block) visible within the reach from where the bot stands now. */
  pickDelta: () => Vec3Like | undefined
  /** Turn (smoothly) toward an absolute point; resolves when the turn is over. */
  lookAt: (point: Vec3Like) => Promise<void>
  waitTick: () => Promise<void>
  throwIfAborted?: () => void
}

export interface AimResult { cursor?: Vec3Like; aims: number; lastHit?: CrosshairHit }

/** In the air on a jump/fall (not swimming): the eye is still moving, so an aim taken now is stale on arrival. */
export function airborne(bot: any): boolean {
  const e = bot?.entity
  return Boolean(e && e.onGround === false && !e.isInWater && !e.isInLava && !e.isInWeb)
}

/**
 * Aim at a face like a player: look at a visible point, then trust only the crosshair of the rotation actually
 * sent. Re-aims from the current position when the crosshair landed elsewhere (bot moved/fell while turning, a
 * look was cut short). Returns the cursor to click with, or no cursor when the face never came under the crosshair.
 * Jump-placing stays possible (vanilla): the first aim is taken where the bot is, in the air too, and only a click
 * the crosshair confirms goes out. After a miss in the air (goto may report arrival at the top of a jump) the bot
 * first lands, at most `reaimSettleTicks` ticks, so the next aim is not stale again.
 */
export async function aimAtFace(bot: any, reference: Vec3Like, face: Vec3Like, reach: number, deps: AimDeps, maxAims = 3, reaimSettleTicks = 6): Promise<AimResult> {
  let lastHit: CrosshairHit | undefined
  for (let aim = 0; aim < maxAims; aim++) {
    deps.throwIfAborted?.()
    if (aim > 0) {
      await deps.waitTick()
      for (let t = 0; t < reaimSettleTicks && airborne(bot); t++) await deps.waitTick()
    }
    const delta = deps.pickDelta()
    if (!delta) return { aims: aim, lastHit }
    await deps.lookAt({ x: reference.x + delta.x, y: reference.y + delta.y, z: reference.z + delta.z })
    lastHit = crosshairHit(bot, reach)
    if (hitsFace(lastHit, reference, face)) return { cursor: lastHit.cursor, aims: aim + 1, lastHit }
  }
  return { aims: maxAims, lastHit }
}
