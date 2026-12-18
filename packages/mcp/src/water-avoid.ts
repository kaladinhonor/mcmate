// Gorev 9 (madde 5, savunma katmani): Gorev 7 deneyindeki uc kick'in ucu de botun suya (cogunlukla
// yeralti akiferi / akan su) girmesiyle basladi: branch_mine FLOOR_MISSING sonrasi, exploration.explore
// bacagi yeralti suyuna. Su fizigi duzeltmesi ayri yuruyor; bu modul A*'in suya girmesini azaltir.
// mineflayer-pathfinder su hucresine yalniz liquidCost (MINECRAFT_LIQUID_COST, vars. 6) ekler; derin
// (ayak + bas su: yuzme) ve akan (level != 0, dusen su, kabarcik sutunu) hucre ayrica cezalandirilmaz.
// lava-avoid.ts gibi A*'in komsu listesi (getNeighbors) suzulur; hucre YASAK degil, yalniz pahali:
// - hedef hucrede ayak ve bas su (derin, yuzme gerekir): +deepCost;
// - hedef hucrenin ayak/bas hizasinda akan su ya da kabarcik sutunu: +flowCost (akinti her tik iter).
// Sudan cikan adim (kuru hedef) cezasizdir; zaten sudaki bot kiyiya yonelir. Yuklu olmayan hucre su
// sayilmaz. MCAI_WATER_AVOID=0 eski davranisa doner.
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

type AnyMovements = Record<string, any>
interface Cell { x: number; y: number; z: number; cost?: number }

export const waterAvoidDefaults = { deepCost: 10, flowCost: 12 }
export const waterAvoidEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.MCAI_WATER_AVOID !== '0'

/** Water at one cell: undefined = no water; source = level 0 still water; flowing = level 1-15 or bubble column. */
export type WaterKind = 'source' | 'flowing' | undefined

/** Water / bubble column state ids for the bot's registry, with the water kind of each. */
export function waterStateKinds(registry: any): Map<number, Exclude<WaterKind, undefined>> {
  const out = new Map<number, Exclude<WaterKind, undefined>>()
  const water = registry?.blocksByName?.water
  if (water) {
    const min = water.minStateId ?? water.defaultState
    const max = water.maxStateId ?? water.defaultState
    // `water` has a single property (level 0..15), so level = stateId - minStateId.
    for (let id = min; id <= max; id++) out.set(id, id === min ? 'source' : 'flowing')
  }
  const bubble = registry?.blocksByName?.bubble_column
  if (bubble) {
    const min = bubble.minStateId ?? bubble.defaultState
    const max = bubble.maxStateId ?? bubble.defaultState
    for (let id = min; id <= max; id++) out.set(id, 'flowing')
  }
  return out
}

/** Extra A* cost for standing in feet cell (x,y,z) because of water (0 = dry or shallow still water). */
export function waterRisk(waterAt: (x: number, y: number, z: number) => WaterKind, x: number, y: number, z: number, opts = waterAvoidDefaults): number {
  const feet = waterAt(x, y, z)
  const head = waterAt(x, y + 1, z)
  let extra = 0
  if (feet && head) extra += opts.deepCost
  if (feet === 'flowing' || head === 'flowing') extra += opts.flowCost
  return extra
}

/** Adds water costs to A* moves. Returns false when not installed (off, no world, already installed). */
export function installWaterAvoidance(bot: any, movements: AnyMovements, opts = waterAvoidDefaults): boolean {
  if (!waterAvoidEnabled() || movements.waterAvoidance) return false
  const world = bot?.world
  if (!world || typeof world.getColumnAt !== 'function' || typeof movements.getNeighbors !== 'function') return false
  const kinds = waterStateKinds(bot.registry)
  if (kinds.size === 0) return false
  const Vec3 = nodeRequire('vec3').Vec3 as new (x: number, y: number, z: number) => { x: number; y: number; z: number }
  const probe = new Vec3(0, 0, 0)
  const local = new Vec3(0, 0, 0)
  const waterAt = (x: number, y: number, z: number): WaterKind => {
    probe.x = x; probe.y = y; probe.z = z
    const column = world.getColumnAt(probe)
    if (!column) return undefined
    local.x = x & 15; local.y = y; local.z = z & 15
    return kinds.get(column.getBlockStateId(local))
  }
  const memo = new Map<string, number>()
  const state = bot.__mcaiWaterAvoid ?? (bot.__mcaiWaterAvoid = { memos: new Set<Map<string, number>>(), hooked: false })
  state.memos.add(memo)
  if (!state.hooked && typeof bot.on === 'function') {
    state.hooked = true
    const clear = (): void => { for (const m of state.memos) m.clear() }
    bot.on('blockUpdate', (oldBlock: any, newBlock: any) => {
      if (/water|bubble_column/.test(String(oldBlock?.name ?? '')) || /water|bubble_column/.test(String(newBlock?.name ?? ''))) clear()
    })
    bot.on('chunkColumnLoad', clear)
    bot.on('chunkColumnUnload', clear)
  }
  const risk = (c: Cell): number => {
    const key = `${c.x},${c.y},${c.z}`
    let r = memo.get(key)
    if (r === undefined) { r = waterRisk(waterAt, c.x, c.y, c.z, opts); memo.set(key, r) }
    return r
  }
  const base = movements.getNeighbors.bind(movements)
  movements.getNeighbors = function waterAwareNeighbors(node: Cell): Cell[] {
    const out = base(node) as Cell[]
    for (const move of out) {
      const r = risk(move)
      if (r > 0) move.cost = (move.cost ?? 0) + r
    }
    return out
  }
  movements.waterAvoidance = { risk, waterAt, memo }
  return true
}

/**
 * Gorev 9: mining / exploring skills must not start or continue from inside water (B': branch_mine east
 * walked into an aquifer; A1: explore ended a leg in underground water). Returns a refusal text, or
 * undefined when the skill may go on. `underground` = no sky light at the feet.
 */
export function waterSkillRefusal(state: { inWater?: boolean; skyLight?: number }, skill: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (!waterAvoidEnabled(env) || !state.inWater) return undefined
  const underground = state.skyLight === 0
  return `In water${underground ? ' underground (aquifer)' : ''}: ${skill} does not start or go on from water. Leave the water to the nearest dry ground first (survival.escape_danger mode:"surface" or a short navigation.goto to the shore), then pick another direction away from it.`
}
