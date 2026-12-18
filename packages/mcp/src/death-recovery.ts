// Gorev 20 A29(2c)(2d) + C31: shared pieces of survival.recover_death_drops and survival.recover_last_death
// (the drop sweep loop was two copies with the same inventory-delta success test).
import type { Body, Observation, SkillResult, Vec3 } from './contracts.js'
import { failed } from './skill-result.js'

export const DEATH_POINT_FAR_BLOCKS = 48

/** MCAI_DEATH_CAUSE_GATE=0: old behaviour, walk back to void/lava deaths too. */
export const deathCauseGateEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.MCAI_DEATH_CAUSE_GATE !== '0'
/** MCAI_RECOVER_MATCH_LEGACY=1: old behaviour, any inventory increase counts as recovered. */
export const recoverMatchLegacy = (env: NodeJS.ProcessEnv = process.env): boolean => env.MCAI_RECOVER_MATCH_LEGACY === '1'
/** MCAI_RECOVER_FAR_LEGACY=1: recover_last_death walks to a far death point with one pathfinder call. */
export const recoverFarLegacy = (env: NodeJS.ProcessEnv = process.env): boolean => env.MCAI_RECOVER_FAR_LEGACY === '1'

/**
 * Void deaths destroy the drops; lava burns most of them (and the spot is still lava). Returns the early
 * result, or undefined when walking back makes sense.
 */
export function deathCauseGate(cause: unknown, acceptLavaRisk: boolean, startedAt: number, evidence: Record<string, unknown> = {}): SkillResult | undefined {
  if (!deathCauseGateEnabled()) return undefined
  if (cause === 'void') {
    return failed(startedAt, 'DROPS_DESTROYED', 'Died in the void: the dropped items were destroyed, nothing to recover there', false, { cause, ...evidence })
  }
  if (cause === 'lava' && !acceptLavaRisk) {
    return failed(startedAt, 'LAVA_DEATH_DROPS_LIKELY_BURNED', 'Died in lava: most dropped items burned and the death point is still lava. Pass acceptLavaRisk=true to go anyway (fire resistance, buckets of water)', false, { cause, ...evidence })
  }
  return undefined
}

export interface DropSweep {
  collectedTargets: number
  seenDropIds: Set<number>
  reacquires: number
  failures: Array<{ id: number; code: string }>
  unconfirmedDisappearances: number[]
}

const inventoryTotal = (observation: Observation): number => observation.inventory.reduce((sum, item) => sum + item.count, 0)

/** Chase visible dropped items by id and count only drops whose disappearance raised the inventory. */
export async function recoverDropsAround(body: Body, options: { searchRadius: number; maxItems: number }): Promise<DropSweep> {
  const sweep: DropSweep = { collectedTargets: 0, seenDropIds: new Set(), reacquires: 0, failures: [], unconfirmedDisappearances: [] }
  const query = (): ReturnType<Body['queryEntities']> => body.queryEntities({ kinds: ['item'], radius: options.searchRadius, visibleOnly: true, limit: options.maxItems })
  for (let pass = 0; pass < 8; pass++) {
    const drops = await query()
    if (drops.length === 0) break
    let progress = false
    for (const snapshot of drops) {
      sweep.seenDropIds.add(snapshot.id)
      const beforeTargetTotal = inventoryTotal(await body.observe())
      const settle = async (): Promise<void> => {
        if (inventoryTotal(await body.observe()) > beforeTargetTotal) {
          sweep.collectedTargets++
          progress = true
        } else {
          sweep.unconfirmedDisappearances.push(snapshot.id)
        }
      }
      for (let attempt = 0; attempt < 4; attempt++) {
        const currentDrops = await query()
        sweep.reacquires++
        const current = currentDrops.find((entry) => entry.id === snapshot.id)
        if (!current) { await settle(); break }
        const pickup = await body.executePrimitive({ type: 'goto', position: current.position, tolerance: 0.75, timeoutMs: 2500 })
        if (!pickup.ok) {
          sweep.failures.push({ id: snapshot.id, code: pickup.code })
          continue
        }
        await body.executePrimitive({ type: 'wait', ms: 180 })
        const afterDrops = await query()
        sweep.reacquires++
        if (!afterDrops.some((entry) => entry.id === snapshot.id)) { await settle(); break }
      }
    }
    if (!progress && pass >= 2) break
  }
  return sweep
}

/** Inventory gain split into items the bot had at death (matched) and anything else picked up on the way. */
export function matchDeathInventory(deathInventory: Array<{ name: string; count: number }> | undefined, before: Observation, after: Observation): { gain: number; matched: number; unattributedGain: number; known: boolean } {
  const count = (observation: Observation): Map<string, number> => {
    const map = new Map<string, number>()
    for (const item of observation.inventory) map.set(item.name, (map.get(item.name) ?? 0) + item.count)
    return map
  }
  const b = count(before)
  const a = count(after)
  const gain = inventoryTotal(after) - inventoryTotal(before)
  if (!deathInventory || deathInventory.length === 0) return { gain, matched: 0, unattributedGain: Math.max(0, gain), known: false }
  const lost = new Map<string, number>()
  for (const item of deathInventory) lost.set(item.name, (lost.get(item.name) ?? 0) + item.count)
  let matched = 0
  for (const [name, had] of lost) matched += Math.max(0, Math.min(had, (a.get(name) ?? 0) - (b.get(name) ?? 0)))
  return { gain, matched, unattributedGain: Math.max(0, gain - matched), known: true }
}

/**
 * Recovered = items of the death inventory came back, or (death inventory unknown) a seen drop vanished
 * into the inventory. A stray block picked up on the way is not a recovery.
 */
export function dropsRecovered(sweep: DropSweep, match: ReturnType<typeof matchDeathInventory>): number {
  if (recoverMatchLegacy()) return match.gain
  if (match.known) return match.matched
  return sweep.collectedTargets > 0 ? Math.max(1, match.gain) : 0
}

export const horizontalDistance = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.z - b.z)
