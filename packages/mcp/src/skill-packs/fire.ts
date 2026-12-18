// Putting out a fire on the player (water bucket / nearby water). Moved from skill-packs.ts (Gorev 16); skill-packs.ts re-exports it.
import type { SkillResult } from '../contracts.js'

/** Fire-out result for survival.escape_danger hazard mode (Gorev 7). */
export interface FireOutResult { extinguished: boolean; code: string; message: string; via?: 'bucket' | 'water' | 'none'; ms: number; target?: { x: number; y: number; z: number } }

/** Nearest standable water to run into while burning; pure for tests. */
export function fireWaterTargets(blocks: Array<{ name: string; position: { x: number; y: number; z: number }; exposedFaces?: string[] }>, origin: { x: number; y: number; z: number }, radius: number): Array<{ x: number; y: number; z: number; distance: number }> {
  return blocks
    .filter((b) => b.name === 'water' && (b.exposedFaces ?? ['up']).includes('up'))
    .map((b) => ({ x: b.position.x + 0.5, y: b.position.y, z: b.position.z + 0.5, distance: Math.hypot(b.position.x + 0.5 - origin.x, b.position.y - origin.y, b.position.z + 0.5 - origin.z) }))
    .filter((t) => t.distance <= radius && Math.abs(t.y - origin.y) <= 3)
    .sort((a, b) => a.distance - b.distance)
}

/**
 * Burning on dry land: a player pours a water bucket at the feet (and scoops it back) or runs into
 * water. Returns undefined when not burning (or fire resistant / already in water or lava).
 */
export async function extinguishFire(body: { observe(): Promise<any>; queryBlocks(q: any): Promise<any[]>; executePrimitive(a: any): Promise<SkillResult> }): Promise<FireOutResult | undefined> {
  const started = Date.now()
  const state = await body.observe()
  if (!state.onFire || state.inLava || state.inWater) return undefined
  if ((state.effects ?? []).some((e: { name: string }) => /fire_?resistance/i.test(e.name))) return undefined
  // No rain shortcut: mineflayer's isRaining was seen 'rain' under a clear sky (live-grim-ates); water works in rain too.
  const done = async (): Promise<boolean> => {
    for (let i = 0; i < 6; i++) {
      const now = await body.observe()
      if (!now.onFire || now.inWater) return true
      await body.executePrimitive({ type: 'wait', ms: 100 })
    }
    return false
  }
  // 1) Existing water first: walking into it is plain movement (live-grim-ates havuz: Grim 0).
  const radius = Number(state.health) < 6 ? 16 : 10
  const water = fireWaterTargets(await body.queryBlocks({ names: ['water'], radius, visibleOnly: true, limit: 96 }), state.position, radius)
  for (const target of water.slice(0, 2)) {
    const moved = await body.executePrimitive({ type: 'goto', position: { x: target.x, y: target.y, z: target.z }, tolerance: 0.8, timeoutMs: Math.min(8_000, 2_000 + target.distance * 450) })
    if (await done()) return { extinguished: true, code: 'FIRE_OUT', message: `put the fire out in water ${target.distance.toFixed(1)}m away`, via: 'water', ms: Date.now() - started, target }
    if (moved.code === 'ACTION_CANCELLED' || moved.code === 'ACTION_IN_PROGRESS') break
  }
  // 2) Carried water bucket only when the fire can kill (health <= 8; up to 15 s of fire = 15 hp, natural regen helps above):
  // pouring at the feet costs a Grim Simulation burst (live-grim-ates kova: x23, SONRAYA).
  const bucketHp = Number(process.env.MCAI_FIRE_BUCKET_HP ?? 8)
  const now = await body.observe()
  const feet = { x: Math.floor(now.position.x), y: Math.floor(now.position.y + 0.05), z: Math.floor(now.position.z) }
  if (now.onFire && !now.inWater && Number(now.health) <= bucketHp && (now.inventory ?? []).some((item: { name: string }) => item.name === 'water_bucket') && !/nether/.test(String(now.dimension))) {
    // Pour and scoop back at once: a tick or two in water puts the fire out and the source never
    // spreads (water flows after 5 ticks; a source left behind floods a tunnel or a house).
    const poured = await body.executePrimitive({ type: 'hold_use_at_block', item: 'water_bucket', position: { x: feet.x, y: feet.y - 1, z: feet.z }, durationMs: 50 })
    const scooped = poured.ok ? await body.executePrimitive({ type: 'use_item_on_block', item: 'bucket', position: feet }) : poured
    if (poured.ok && await done()) {
      const back = (await body.observe()).inventory?.some((item: { name: string }) => item.name === 'water_bucket')
      return { extinguished: true, code: 'FIRE_OUT', message: `put the fire out with the water bucket${back ? ' (water scooped back)' : ` (water left at ${feet.x},${feet.y},${feet.z}: ${scooped.code})`}`, via: 'bucket', ms: Date.now() - started, target: feet }
    }
  }
  return { extinguished: false, code: water.length ? 'WATER_NOT_REACHED' : 'NO_WATER_NEAR', message: water.length ? 'could not reach water to put the fire out' : `no water within ${radius} blocks and no water bucket: the fire burns out by itself`, via: 'none', ms: Date.now() - started }
}
