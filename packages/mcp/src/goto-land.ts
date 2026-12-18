// Gorev 11: goto must not report arrival while the bot is still in the air.
//
// notlar/gorev10/yerlestirme/SONUC.md: house-skill goCentre -> goto(tolerance 0.8) -> directWalkToward presses jump
// because the target is above, and the 3D distance drops under the tolerance on the first tick of the jump
// (y + 0.42); goto returned "arrived" mid-air and the following placements aimed from a rising/falling eye
// (Grim RotationPlace). Now arrival is judged on the ground: when airborne (not in water/lava, not on a
// climbable block) wait for the landing (bounded) and measure again. Old behaviour: MCAI_GOTO_LAND_LEGACY=1.

export const gotoLandLegacy = (): boolean => process.env.MCAI_GOTO_LAND_LEGACY === '1'

/** Blocks the player hangs on without touching the ground (vanilla #climbable + scaffolding). */
export const CLIMBABLE_BLOCK = /^(?:ladder|vine|scaffolding|twisting_vines(?:_plant)?|weeping_vines(?:_plant)?|cave_vines(?:_plant)?)$/

/** Default landing budget: 30 ticks = 1.5 s (a full jump is ~12 ticks, a 3-block fall ~14). */
export const LANDING_MAX_TICKS = 30

export interface LandEntity {
  onGround?: boolean
  isInWater?: boolean
  isInLava?: boolean
  isInWeb?: boolean
  elytraFlying?: boolean
  position: { x: number; y: number; z: number }
}

export interface LandBot {
  entity: LandEntity
  blockAt(position: any): { name?: string } | null | undefined
  waitForTicks(ticks: number): Promise<unknown>
}

const feetBlockName = (bot: LandBot): string => {
  const p = bot.entity.position as any
  const at = typeof p.floored === 'function' ? p.floored() : { x: Math.floor(p.x), y: Math.floor(p.y), z: Math.floor(p.z) }
  try { return String(bot.blockAt(at)?.name ?? '') } catch { return '' }
}

/** In the air in the sense that matters for "arrived": not on the ground and not held by a fluid, cobweb or climbable. */
export function isAirborne(bot: LandBot): boolean {
  const e = bot.entity
  if (!e || e.onGround !== false) return false
  if (e.isInWater || e.isInLava || e.isInWeb || e.elytraFlying) return false
  return !CLIMBABLE_BLOCK.test(feetBlockName(bot))
}

/**
 * Waits (one tick at a time, at most `maxTicks`) until the bot is no longer airborne.
 * `wasAirborne` false means nothing was waited for.
 */
export async function waitUntilLanded(
  bot: LandBot,
  options: { maxTicks?: number; signal?: AbortSignal } = {}
): Promise<{ wasAirborne: boolean; landed: boolean; ticks: number }> {
  if (!isAirborne(bot)) return { wasAirborne: false, landed: true, ticks: 0 }
  const maxTicks = Math.max(1, options.maxTicks ?? LANDING_MAX_TICKS)
  let ticks = 0
  while (ticks < maxTicks && isAirborne(bot)) {
    if (options.signal?.aborted) break
    await bot.waitForTicks(1)
    ticks++
  }
  return { wasAirborne: true, landed: !isAirborne(bot), ticks }
}

/**
 * directWalkToward's arrival rule: within tolerance counts only on the ground (or when landing is not
 * possible to wait for, e.g. legacy). Returns 'arrived', 'land' (within tolerance but airborne: release
 * jump/forward and wait) or 'walk'.
 */
export function directArrival(distance: number, tolerance: number, airborne: boolean, legacy = gotoLandLegacy()): 'arrived' | 'land' | 'walk' {
  if (distance > tolerance) return 'walk'
  if (airborne && !legacy) return 'land'
  return 'arrived'
}
