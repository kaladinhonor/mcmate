// Adapted from mindcraft (MIT, (c) 2024 Kolby Nottingham): hollow-block avoidance (idea only, no code copied).
// Gorev 7 (SONRAYA §2.1, IYILESTIRME §4.1): magara tehlikeleri A* ve kazida.
// D5: bot eli bos dripstone tavanini kazdi, sarkit dustu (can 7 -> 1); kacarken dikitin ustune dusup
// oldu ("impaled on a stalagmite"). D4: magara orumcegi olumu (ag + spawner bolgesi).
// mineflayer-pathfinder pointed_dripstone'u "physical" (ustune basilir) sayiyor, dikit ucuna inis
// vanilyada (PointedDripstoneBlock.fallOn) dusme hasarini (mesafe + 2,5) x 2 yapar.
// - A*: tabani (y-1) ya da ayak/bas hucresi pointed_dripstone olan dugum yasak (inis da dahil);
//   ayak/bas hizasinda komsuda orumcek agi +cobwebCost; bilinen spawner'a <= spawnerRadius +spawnerCost.
// - Kazi: altinda sarkit (yonu asagi pointed_dripstone) asili blok kirilmaz (safeToBreak false ->
//   mine primitive UNSAFE_TO_BREAK; merdiven/kacis becerileri yana kayar).
// - Dusme hesabi: dikit ucuna inis olumcul sayilir (stalagmiteFallDamage).
// - Gorev 16 (mindcraft yamasi, KARSILASTIRMA.md md. 3): oyuk bloklar (kompostlayici, kazanlar, huni) ustune basilan
//   ya da icine girilen dugum yasak; bot icine dusup takiliyordu. Kapatma: MCAI_HOLLOW_AVOID=0.
// Eski davranis: MCAI_HAZARD_AVOID=0.
import { createRequire } from 'node:module'
import { fastFindBlocks, stateIdSet } from './block-scan.js'

const nodeRequire = createRequire(import.meta.url)
type AnyMovements = Record<string, any>
interface Cell { x: number; y: number; z: number; cost?: number }

export const hazardDefaults = { cobwebCost: 4, spawnerCost: 12, spawnerRadius: 6 }
export const hazardAvoidEnabled = (): boolean => process.env.MCAI_HAZARD_AVOID !== '0'
export const hollowAvoidEnabled = (): boolean => process.env.MCAI_HOLLOW_AVOID !== '0'
/** Blocks with a hollow top the bot can fall into and get stuck in (mindcraft avoids them the same way). */
export const HOLLOW_BLOCKS = ['composter', 'cauldron', 'water_cauldron', 'lava_cauldron', 'powder_snow_cauldron', 'hopper'] as const

export type DripDir = 'up' | 'down'
export interface HazardWorld {
  /** 'up' / 'down' for pointed dripstone (tip direction), undefined otherwise. */
  dripstone(x: number, y: number, z: number): DripDir | undefined
  cobweb(x: number, y: number, z: number): boolean
  /** Composter / cauldron / hopper (HOLLOW_BLOCKS). Optional: worlds without it never forbid a node for it. */
  hollow?(x: number, y: number, z: number): boolean
}

/**
 * Extra A* cost for standing in feet cell (x,y,z): Infinity = forbidden. `spawners` are known
 * spawner positions (mobs spawn within 4 blocks; the cost keeps routes a little further away).
 */
export function hazardRisk(world: HazardWorld, x: number, y: number, z: number, spawners: ReadonlyArray<{ x: number; y: number; z: number }> = [], opts = hazardDefaults): number {
  if (world.dripstone(x, y - 1, z) || world.dripstone(x, y, z) || world.dripstone(x, y + 1, z)) return Number.POSITIVE_INFINITY
  if (world.hollow && hollowAvoidEnabled() && (world.hollow(x, y - 1, z) || world.hollow(x, y, z))) return Number.POSITIVE_INFINITY
  let extra = 0
  for (let dy = 0; dy <= 1 && extra === 0; dy++) {
    if (world.cobweb(x + 1, y + dy, z) || world.cobweb(x - 1, y + dy, z) || world.cobweb(x, y + dy, z + 1) || world.cobweb(x, y + dy, z - 1)) extra += opts.cobwebCost
  }
  for (const s of spawners) {
    if (Math.hypot(s.x + 0.5 - (x + 0.5), s.y - y, s.z + 0.5 - (z + 0.5)) <= opts.spawnerRadius) { extra += opts.spawnerCost; break }
  }
  return extra
}

/** Breaking (x,y,z) would drop a stalactite hanging from it (pointed dripstone tip down right below). */
export function supportsStalactite(world: Pick<HazardWorld, 'dripstone'>, x: number, y: number, z: number): boolean {
  return world.dripstone(x, y - 1, z) === 'down'
}

/** Vanilla PointedDripstoneBlock.fallOn on a stalagmite tip: ceil((drop + 2.5 - 3) * 2). */
export function stalagmiteFallDamage(drop: number): number {
  return Math.max(0, Math.ceil((drop + 2.5 - 3) * 2))
}

/** Pointed dripstone state id -> tip direction for a registry. */
export function dripstoneStates(registry: any): Map<number, DripDir> {
  const out = new Map<number, DripDir>()
  const block = registry?.blocksByName?.pointed_dripstone
  if (!block) return out
  let Block: any
  try { Block = nodeRequire('prismarine-block')(registry) } catch { Block = undefined }
  for (let id = block.minStateId ?? block.defaultState; id <= (block.maxStateId ?? block.defaultState); id++) {
    let dir: DripDir = 'up'
    try {
      const props = Block?.fromStateId(id, 0)?.getProperties?.() ?? {}
      dir = String(props.vertical_direction ?? 'up') === 'down' ? 'down' : 'up'
    } catch { /* default up */ }
    out.set(id, dir)
  }
  return out
}

/** Wrap A* neighbours and safeToBreak of a movements profile. Returns false when not installed. */
export function installHazardAvoidance(bot: any, movements: AnyMovements, opts = hazardDefaults): boolean {
  if (!hazardAvoidEnabled() || movements.hazardAvoidance) return false
  const world = bot?.world
  if (!world || typeof world.getColumnAt !== 'function' || typeof movements.getNeighbors !== 'function') return false
  const drip = dripstoneStates(bot.registry)
  const cobwebBlock = bot.registry?.blocksByName?.cobweb
  const cobwebs = cobwebBlock ? stateIdSet(bot.registry, [cobwebBlock.id]) : new Set<number>()
  const spawnerIds = ['spawner', 'trial_spawner'].map((n) => bot.registry?.blocksByName?.[n]?.id).filter((id: unknown): id is number => typeof id === 'number')
  const spawnerStates = stateIdSet(bot.registry, spawnerIds)
  const hollowIds = HOLLOW_BLOCKS.map((n) => bot.registry?.blocksByName?.[n]?.id).filter((id: unknown): id is number => typeof id === 'number')
  const hollowStates = stateIdSet(bot.registry, hollowIds)
  const Vec3 = nodeRequire('vec3').Vec3 as new (x: number, y: number, z: number) => { x: number; y: number; z: number }
  const probe = new Vec3(0, 0, 0)
  const local = new Vec3(0, 0, 0)
  const stateAt = (x: number, y: number, z: number): number | undefined => {
    probe.x = x; probe.y = y; probe.z = z
    const column = world.getColumnAt(probe)
    if (!column) return undefined
    local.x = x & 15; local.y = y; local.z = z & 15
    return column.getBlockStateId(local)
  }
  const hw: HazardWorld = {
    dripstone: (x, y, z) => { const id = stateAt(x, y, z); return id === undefined ? undefined : drip.get(id) },
    cobweb: (x, y, z) => { const id = stateAt(x, y, z); return id !== undefined && cobwebs.has(id) },
    hollow: (x, y, z) => { const id = stateAt(x, y, z); return id !== undefined && hollowStates.has(id) }
  }
  const memo = new Map<string, number>()
  let spawners: Array<{ x: number; y: number; z: number }> = []
  let spawnersAt = 0
  const refreshSpawners = (): void => {
    if (Date.now() - spawnersAt < 10_000 || !spawnerStates.size || !bot.entity?.position) return
    spawnersAt = Date.now()
    let next: Array<{ x: number; y: number; z: number }> = []
    try { next = fastFindBlocks(bot, bot.entity.position, 48, 8, spawnerStates).map((p) => ({ x: p.x, y: p.y, z: p.z })) } catch { next = [] }
    if (JSON.stringify(next) !== JSON.stringify(spawners)) memo.clear()
    spawners = next
  }
  const state = bot.__mcaiHazardAvoid ?? (bot.__mcaiHazardAvoid = { memos: new Set<Map<string, number>>(), hooked: false })
  state.memos.add(memo)
  if (!state.hooked && typeof bot.on === 'function') {
    state.hooked = true
    const clear = (): void => { for (const m of state.memos) m.clear() }
    bot.on('blockUpdate', (oldBlock: any, newBlock: any) => {
      if (/dripstone|cobweb|spawner|composter|cauldron|hopper/.test(`${String(oldBlock?.name ?? '')} ${String(newBlock?.name ?? '')}`)) clear()
    })
    bot.on('chunkColumnLoad', clear)
    bot.on('chunkColumnUnload', clear)
  }
  const risk = (c: Cell): number => {
    const key = `${c.x},${c.y},${c.z}`
    let r = memo.get(key)
    if (r === undefined) { r = hazardRisk(hw, c.x, c.y, c.z, spawners, opts); memo.set(key, r) }
    return r
  }
  const baseNeighbors = movements.getNeighbors.bind(movements)
  movements.getNeighbors = function hazardAwareNeighbors(node: Cell): Cell[] {
    const out: Cell[] = []
    for (const move of baseNeighbors(node) as Cell[]) {
      const r = risk(move)
      if (r === Number.POSITIVE_INFINITY) continue
      if (r > 0) move.cost = (move.cost ?? 0) + r
      out.push(move)
    }
    return out
  }
  if (typeof movements.safeToBreak === 'function') {
    const baseSafe = movements.safeToBreak.bind(movements)
    movements.safeToBreak = function hazardSafeToBreak(block: any): boolean {
      const p = block?.position
      if (p && supportsStalactite(hw, p.x, p.y, p.z)) return false
      return baseSafe(block)
    }
  }
  // A new path search re-reads spawners at most every 10 s (the memo is per profile).
  const baseReset = typeof movements.clearCollisionIndex === 'function' ? movements.clearCollisionIndex.bind(movements) : undefined
  if (baseReset) movements.clearCollisionIndex = function hazardReset(...args: unknown[]) { refreshSpawners(); return baseReset(...args) }
  refreshSpawners()
  movements.hazardAvoidance = { risk, world: hw, memo, spawners: () => spawners }
  return true
}
