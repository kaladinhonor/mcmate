// Gorev 5 P12: dogrulama dongusu 4'te (2026-12-15 10:35Z) bot yuzeyde exploration.explore
// bacaginda lava girip oldu. mineflayer-pathfinder lavin kendisine dugum koymaz (lava
// blocksToAvoid'da), ama lav KOMSUSU hucreleri hic cezalandirmaz: lav kenarinda yururken,
// capraz adimda kosesi lava degerek (oyuncu kutusu 0,6 genis; 26.x'te lav kutunun 0,001
// icinden algilanir) ya da akan lav yola yayilinca oyuncu lava girer. Bu modul A*'in
// komsu listesini (getNeighbors; ileri, capraz, zipla, in, parkur hepsi) suzer:
// - hedef hucrenin ayak/bas hizasinda 4 komsusunda (ya da kendisinde) lav: hucre yasak;
// - ayak/bas hizasinda capraz komsuda lav: +diagonalCost;
// - taban hizasinda (y-1) 4 komsuda lav (kenardan kayma riski): +floorCost.
// Baslangic dugumu suzulmez: zaten lav kenarindaki bot uzaklasabilir.
// Yuklu olmayan hucre lav sayilmaz (eski davranis). MCAI_LAVA_AVOID=0 eski davranisa doner.
import { createRequire } from 'node:module'

const nodeRequire = createRequire(import.meta.url)

type AnyMovements = Record<string, any>
interface Cell { x: number; y: number; z: number; cost?: number }

export const lavaAvoidDefaults = { diagonalCost: 10, floorCost: 6 }

/** Lava block state ids for the bot's registry (every level of lava / flowing_lava). */
export function lavaStateIds(registry: any): Set<number> {
  const out = new Set<number>()
  for (const name of ['lava', 'flowing_lava']) {
    const block = registry?.blocksByName?.[name]
    if (!block) continue
    const min = block.minStateId ?? block.defaultState
    const max = block.maxStateId ?? block.defaultState
    for (let id = min; id <= max; id++) out.add(id)
  }
  return out
}

/**
 * Risk of standing in feet cell (x,y,z) next to lava: Infinity = forbidden, otherwise extra
 * A* cost (0 = no lava around). `isLava` answers for one block cell.
 */
export function lavaRisk(isLava: (x: number, y: number, z: number) => boolean, x: number, y: number, z: number, opts = lavaAvoidDefaults): number {
  let extra = 0
  for (let dy = 0; dy <= 1; dy++) {
    if (isLava(x, y + dy, z) || isLava(x + 1, y + dy, z) || isLava(x - 1, y + dy, z) || isLava(x, y + dy, z + 1) || isLava(x, y + dy, z - 1)) return Number.POSITIVE_INFINITY
  }
  if (isLava(x, y - 1, z)) return Number.POSITIVE_INFINITY
  for (let dy = 0; dy <= 1 && extra === 0; dy++) {
    if (isLava(x + 1, y + dy, z + 1) || isLava(x + 1, y + dy, z - 1) || isLava(x - 1, y + dy, z + 1) || isLava(x - 1, y + dy, z - 1)) extra += opts.diagonalCost
  }
  if (isLava(x + 1, y - 1, z) || isLava(x - 1, y - 1, z) || isLava(x, y - 1, z + 1) || isLava(x, y - 1, z - 1)) extra += opts.floorCost
  return extra
}

/** Drops / penalises A* moves whose destination is next to lava. Returns false when not installed. */
export function installLavaAvoidance(bot: any, movements: AnyMovements, opts = lavaAvoidDefaults): boolean {
  if (process.env.MCAI_LAVA_AVOID === '0' || movements.lavaAvoidance) return false
  const world = bot?.world
  if (!world || typeof world.getColumnAt !== 'function' || typeof movements.getNeighbors !== 'function') return false
  const lava = lavaStateIds(bot.registry)
  if (lava.size === 0) return false
  const Vec3 = nodeRequire('vec3').Vec3 as new (x: number, y: number, z: number) => { x: number; y: number; z: number }
  const probe = new Vec3(0, 0, 0)
  const local = new Vec3(0, 0, 0)
  const isLava = (x: number, y: number, z: number): boolean => {
    probe.x = x; probe.y = y; probe.z = z
    const column = world.getColumnAt(probe)
    if (!column) return false
    local.x = x & 15; local.y = y; local.z = z & 15
    return lava.has(column.getBlockStateId(local))
  }
  // Risk per feet cell, cleared whenever lava appears/disappears or a chunk (re)loads.
  const memo = new Map<string, number>()
  const state = bot.__mcaiLavaAvoid ?? (bot.__mcaiLavaAvoid = { memos: new Set<Map<string, number>>(), hooked: false })
  state.memos.add(memo)
  if (!state.hooked && typeof bot.on === 'function') {
    state.hooked = true
    const clear = (): void => { for (const m of state.memos) m.clear() }
    bot.on('blockUpdate', (oldBlock: any, newBlock: any) => {
      if (/lava/.test(String(oldBlock?.name ?? '')) || /lava/.test(String(newBlock?.name ?? ''))) clear()
    })
    bot.on('chunkColumnLoad', clear)
    bot.on('chunkColumnUnload', clear)
  }
  const risk = (c: Cell): number => {
    const key = `${c.x},${c.y},${c.z}`
    let r = memo.get(key)
    if (r === undefined) { r = lavaRisk(isLava, c.x, c.y, c.z, opts); memo.set(key, r) }
    return r
  }
  const base = movements.getNeighbors.bind(movements)
  movements.getNeighbors = function lavaAwareNeighbors(node: Cell): Cell[] {
    const out: Cell[] = []
    for (const move of base(node) as Cell[]) {
      const r = risk(move)
      if (r === Number.POSITIVE_INFINITY) continue
      if (r > 0) move.cost = (move.cost ?? 0) + r
      out.push(move)
    }
    return out
  }
  movements.lavaAvoidance = { risk, isLava, memo }
  return true
}

export interface LavaExitCell { x: number; y: number; z: number; score: number }
interface BlockLike { name: string; boundingBox: string }
const exitHazard = /^(?:lava|fire|soul_fire|magma_block|cactus|campfire|soul_campfire|powder_snow|sweet_berry_bush|pointed_dripstone)$/

/**
 * Lava escape (P12): standable cells (solid non-hazard floor, feet and head free of blocks,
 * lava and fire; water is fine) within `radius` blocks horizontally and one block up or down
 * from the feet, nearest first. A rise costs a little (jumping out of lava onto a ledge needs
 * the out-of-liquid impulse), a cell beside more lava costs more.
 */
export function lavaExitCells(blockAt: (x: number, y: number, z: number) => BlockLike | null | undefined, pos: { x: number; y: number; z: number }, radius = 3): LavaExitCell[] {
  const bx = Math.floor(pos.x), by = Math.floor(pos.y), bz = Math.floor(pos.z)
  const free = (b: BlockLike | null | undefined): boolean => !!b && b.boundingBox === 'empty' && !/lava|fire/.test(b.name)
  const floor = (b: BlockLike | null | undefined): boolean => !!b && b.boundingBox === 'block' && !exitHazard.test(b.name)
  const lava = (x: number, y: number, z: number): boolean => /lava/.test(blockAt(x, y, z)?.name ?? '')
  const out: LavaExitCell[] = []
  for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) for (const dy of [0, 1, -1]) {
    const x = bx + dx, y = by + dy, z = bz + dz
    if (!floor(blockAt(x, y - 1, z)) || !free(blockAt(x, y, z)) || !free(blockAt(x, y + 1, z))) continue
    const horizontal = Math.hypot(x + 0.5 - pos.x, z + 0.5 - pos.z)
    if (horizontal > radius + 0.5) continue
    let lavaSides = 0
    for (const [ox, oz] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) if (lava(x + ox, y, z + oz)) lavaSides++
    out.push({ x, y, z, score: horizontal + Math.max(0, y - pos.y) * 0.8 + lavaSides * 0.7 })
  }
  return out.sort((a, b) => a.score - b.score)
}
