// Module-level constants and pure helpers shared by the MineflayerBody modules.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import { createRequire } from 'node:module'
import { installMineflayerPromiseTimerFix } from '../mineflayer-compat.js'
import type { Vec3 } from '../contracts.js'
import type { QuickStatus } from './types.js'

export const hostileNames = new Set([
  'zombie', 'husk', 'drowned', 'skeleton', 'stray', 'bogged', 'creeper', 'spider', 'cave_spider',
  'witch', 'pillager', 'vindicator', 'evoker', 'ravager', 'vex', 'phantom', 'slime', 'magma_cube',
  'blaze', 'ghast', 'wither_skeleton', 'hoglin', 'zoglin', 'piglin_brute', 'endermite', 'silverfish',
  'guardian', 'elder_guardian', 'shulker', 'warden', 'wither', 'ender_dragon',
  // Gorev 18 U3: 26.3 registry "Hostile mobs" missing before (zombie_villager is still a cure target, see reflexes.ts).
  'zombie_villager', 'breeze', 'creaking', 'illusioner', 'parched'
])

/** 26.3 registry "Hostile mobs" deliberately NOT in hostileNames (neutral until provoked, or not a real mob threat). */
export const hostileRegistryIgnored: Readonly<Record<string, string>> = {
  enderman: 'neutral until looked at or hit',
  piglin: 'neutral with gold armor; handled as a special case',
  zombified_piglin: 'neutral until hit',
  strider: 'passive in practice',
  end_crystal: 'not a mob',
  giant: 'not spawned naturally',
  sulfur_cube: 'new in 26.x; behaviour not verified'
}

// mineflayer 4.x on 26.1 reports living non-player entities as 'animal',
// 'passive', 'hostile', 'water_creature', 'ambient' or legacy 'mob'.
export const livingEntityTypes = new Set(['mob', 'animal', 'passive', 'hostile', 'water_creature', 'ambient'])

// Living entities carry health in their metadata ("health" key); mineflayer
// only fills entity.health for the local player.
export function entityHealth(bot: Bot, entity: any): number | undefined {
  if (typeof entity.health === 'number') return entity.health
  const keys = (bot.registry as any).entitiesByName?.[entity.name]?.metadataKeys as string[] | undefined
  const index = keys?.indexOf('health') ?? -1
  const value = index >= 0 ? entity.metadata?.[index] : undefined
  return typeof value === 'number' ? value : undefined
}

// Accept the slot names LLM callers naturally use ("mainhand", "offhand",
// "chest"...) and map them to mineflayer's equip destinations.
export function normalizeEquipDestination(destination: unknown): string {
  const key = String(destination ?? 'hand').toLowerCase().replace(/[^a-z]/g, '')
  const aliases: Record<string, string> = {
    hand: 'hand', mainhand: 'hand', main: 'hand', righthand: 'hand',
    offhand: 'off-hand', lefthand: 'off-hand', shield: 'off-hand',
    head: 'head', helmet: 'head', torso: 'torso', chest: 'torso', chestplate: 'torso', body: 'torso',
    legs: 'legs', leggings: 'legs', feet: 'feet', boots: 'feet'
  }
  return aliases[key] ?? String(destination)
}

// Automatic eating skips harmful or precious food; naming it explicitly still works.
export const autoEatAvoided = /^(?:rotten_flesh|spider_eye|poisonous_potato|pufferfish|chorus_fruit|suspicious_stew|golden_apple|enchanted_golden_apple|golden_carrot)$/

export const woodKinds = '(?:oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak|bamboo)'

/** Vanilla furnace burn time in ticks; undefined when the item is not fuel. */
export function furnaceBurnTicks(name: string): number | undefined {
  const fixed: Record<string, number> = {
    coal: 1600, charcoal: 1600, coal_block: 16000, blaze_rod: 2400, dried_kelp_block: 4001, lava_bucket: 20000,
    stick: 100, bamboo: 50, scaffolding: 50, bowl: 100, crafting_table: 300, bamboo_block: 300, stripped_bamboo_block: 300
  }
  if (fixed[name] !== undefined) return fixed[name]
  if (new RegExp(`^${woodKinds}_planks$`).test(name)) return 300
  if (new RegExp(`^(?:stripped_)?${woodKinds}_(?:log|wood)$`).test(name)) return 300
  if (new RegExp(`^${woodKinds}_slab$`).test(name)) return 150
  if (/_sapling$|^mangrove_propagule$/.test(name)) return 100
  if (/^wooden_(?:pickaxe|axe|shovel|hoe|sword)$/.test(name)) return 200
  return undefined
}

/** Preference when no fuel is named: cheap wood first, coal kept for torches, logs last. */
export function furnaceFuelRank(name: string): number | undefined {
  if (/_planks$/.test(name) && furnaceBurnTicks(name)) return 0
  if (name === 'stick' || name === 'bamboo') return 1
  if (/_slab$|_sapling$/.test(name) && furnaceBurnTicks(name)) return 2
  if (name === 'dried_kelp_block') return 3
  if (name === 'charcoal') return 4
  if (name === 'coal') return 5
  if (name === 'blaze_rod') return 6
  if (name === 'coal_block') return 7
  if (/_(?:log|wood)$/.test(name) && furnaceBurnTicks(name)) return 8
  return undefined
}

// Natural decoration a player breaks instantly by hand before building there.
export const naturalGroundCover = /^(?:short_grass|tall_grass|grass|fern|large_fern|dead_bush|bush|firefly_bush|leaf_litter|wildflowers|pink_petals|short_dry_grass|tall_dry_grass|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|closed_eyeblossom|open_eyeblossom|cactus_flower|sunflower|lilac|rose_bush|peony|[a-z_]+_tulip|snow|vine|glow_lichen|hanging_roots|moss_carpet|seagrass|tall_seagrass|nether_sprouts|crimson_roots|warped_roots)$/

// Blocks a player can see through although they stop movement or rays.
export const seeThroughBlock = /glass|pane|leaves|iron_bars|fence|door|ladder|vine|chain|lantern|torch|flower|sapling|grass$|fern|leaf_litter|carpet|rail|button|lever|pressure_plate|sign|banner|scaffolding|cobweb|sugar_cane|kelp|seagrass|bamboo$/
export const entityLineOfSightRange = 64

// Mineflayer has canSeeBlock but no canSeeEntity; without this every tracked
// entity within a distance cutoff counted as "visible", including mobs deep
// underground or behind the walls of a sealed shelter. A player sees an
// entity when a ray from the eye reaches its head, body or feet unobstructed.
export function entityInLineOfSight(bot: Bot, entity: any): boolean {
  if (!entity?.position || !bot.entity?.position) return false
  if (process.env.MCAI_LOS_INVIS_LEGACY !== '1' && hiddenFromPlayers(bot, entity)) return false
  const eye = bot.entity.position.offset(0, Number((bot.entity as any).eyeHeight ?? 1.62), 0)
  const height = Number(entity.height) > 0 ? Number(entity.height) : 1.8
  const matcher = (block: any): boolean => block?.boundingBox === 'block' && !seeThroughBlock.test(String(block.name ?? ''))
  for (const dy of [height * 0.85, height * 0.5, 0.15]) {
    const target = entity.position.offset(0, dy, 0)
    const delta = target.minus(eye)
    const range = delta.norm()
    if (!Number.isFinite(range)) continue
    if (range < 0.5) return true
    if (range > entityLineOfSightRange) return false
    const hit = (bot.world as any).raycast(eye, delta.scaled(1 / range), range, matcher)
    if (!hit) return true
  }
  return false
}

/**
 * Gorev 20 A27(2): an entity a player cannot see even in plain view: the invisibility flag (entity metadata index 0,
 * bit 0x20) without worn/held items (vanilla still renders armour and held items), or a spectator-mode player.
 * Old (ray only): MCAI_LOS_INVIS_LEGACY=1.
 */
export function hiddenFromPlayers(bot: Bot, entity: any): boolean {
  const flags = Number(Array.isArray(entity?.metadata) || typeof entity?.metadata === 'object' ? entity.metadata?.[0] ?? 0 : 0)
  if (Number.isFinite(flags) && (flags & 0x20) !== 0) {
    const equipment = Array.isArray(entity?.equipment) ? entity.equipment : []
    if (!equipment.some((item: any) => item && item.name && item.name !== 'air')) return true
  }
  const isPlayer = entity?.type === 'player' || Boolean(entity?.username)
  if (isPlayer && entity?.username) {
    const gamemode = (bot as any).players?.[entity.username]?.gamemode
    if (gamemode === 3) return true
  }
  return false
}

/**
 * Gorev 20 A27(1)(3): can the eye see into block cell `cell` (its centre), ignoring the cell itself? Works for air
 * and fluid cells (a block event that turned the cell into air, a water surface) where canSeeBlock cannot hit.
 */
export function cellInLineOfSight(bot: Bot, cell: { x: number; y: number; z: number }, maxRange = entityLineOfSightRange): boolean {
  if (!bot.entity?.position) return false
  const eye = bot.entity.position.offset(0, Number((bot.entity as any).eyeHeight ?? 1.62), 0)
  const cx = Math.floor(cell.x), cy = Math.floor(cell.y), cz = Math.floor(cell.z)
  const target = eye.clone().set(cx + 0.5, cy + 0.5, cz + 0.5)
  const delta = target.minus(eye)
  const range = delta.norm()
  if (!Number.isFinite(range)) return false
  if (range < 0.5) return true
  if (range > maxRange) return false
  const matcher = (block: any): boolean => {
    const p = block?.position
    if (p && p.x === cx && p.y === cy && p.z === cz) return false
    return block?.boundingBox === 'block' && !seeThroughBlock.test(String(block.name ?? ''))
  }
  return !(bot.world as any).raycast(eye, delta.scaled(1 / range), range - 0.3, matcher)
}

export const now = (): number => Date.now()

/** Gorev 20 A26(1): cancel no longer waits for a slow Mineflayer call. Old (await to the end): MCAI_CANCEL_WAIT_LEGACY=1. */
export function cancelWaitLegacy(): boolean {
  return process.env.MCAI_CANCEL_WAIT_LEGACY === '1'
}

/**
 * Gorev 20 A26(1): settle a slow Mineflayer call (consume waits up to 2.5 s, openContainer for the server window) as
 * soon as the action signal aborts. The call itself keeps running in Mineflayer; a value that still arrives is handed
 * to `onLate` (close a window that opened after the cancel). Old: MCAI_CANCEL_WAIT_LEGACY=1.
 */
export function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, abortError: () => Error, onLate?: (value: T) => void): Promise<T> {
  if (cancelWaitLegacy()) return promise
  const late = (): void => { promise.then((value) => { try { onLate?.(value) } catch { /* best effort */ } }, () => undefined) }
  if (signal.aborted) { late(); return Promise.reject(abortError()) }
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const onAbort = (): void => {
      if (settled) return
      settled = true
      late()
      reject(abortError())
    }
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => { if (settled) return; settled = true; signal.removeEventListener('abort', onAbort); resolve(value) },
      (error) => { if (settled) return; settled = true; signal.removeEventListener('abort', onAbort); reject(error) }
    )
  })
}
// Pathfinder charges water like dry land, so routes cut straight through
// rivers and ocean edges where the agent drowns or meets drowned. A higher
// per-node cost keeps swimming for when no reasonable land route exists.
export const liquidCost = Math.max(1, Number(process.env.MINECRAFT_LIQUID_COST ?? 6) || 6)
export const nodeRequire = createRequire(import.meta.url)
installMineflayerPromiseTimerFix(nodeRequire)
export const mineflayer = nodeRequire('mineflayer') as typeof import('mineflayer')
export const minecraftData = nodeRequire('minecraft-data') as typeof import('minecraft-data')
export const pathfinderPackage = nodeRequire('mineflayer-pathfinder') as typeof import('mineflayer-pathfinder')
export const { pathfinder, Movements, goals } = pathfinderPackage
export const toolPlugin = (nodeRequire('mineflayer-tool') as typeof import('mineflayer-tool')).plugin
export const hawkEyePackage = nodeRequire('minecrafthawkeye') as { default?: (bot: Bot) => void } | ((bot: Bot) => void)
export const hawkEyePlugin = (typeof hawkEyePackage === 'function' ? hawkEyePackage : hawkEyePackage.default) as (bot: Bot) => void
export const v = (p: { x: number; y: number; z: number }): Vec3 => ({ x: p.x, y: p.y, z: p.z })
export const distance = (a: Vec3, b: Vec3): number => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z)
export const dayTiming = (timeOfDay: number, raining = false, thunderState = 0) => {
  const normalizedTime = ((Math.floor(timeOfDay) % 24000) + 24000) % 24000
  const dayPhase: QuickStatus['dayPhase'] = normalizedTime < 12000
    ? 'day'
    : normalizedTime < 13000
      ? 'dusk'
      : normalizedTime < 23000
        ? 'night'
        : 'dawn'
  const isNight = normalizedTime >= 13000 && normalizedTime < 23000
  const thunderstorm = raining && thunderState > 0
  const canSleepNow = thunderstorm || (normalizedTime >= 12541 && normalizedTime <= 23458)
  const ticksUntilNight = normalizedTime < 13000
    ? 13000 - normalizedTime
    : normalizedTime < 23000
      ? 0
      : (24000 - normalizedTime) + 13000
  const ticksUntilDawn = normalizedTime < 23000 ? 23000 - normalizedTime : 0
  const nightPrepRecommended = isNight || dayPhase === 'dusk' || (ticksUntilNight > 0 && ticksUntilNight <= 1_200)
  return {
    dayPhase,
    isNight,
    canSleepNow,
    nightPrepRecommended,
    ticksUntilNight,
    realSecondsUntilNight: Math.round((ticksUntilNight / 20) * 10) / 10,
    ticksUntilDawn
  }
}

export interface RecipeBookEntry {
  displayId: number
  outputItem: string
  outputCount: number
  width?: number
  height?: number
  type: string
}

/** air, cave_air and void_air are all empty space: none of them is a "block" for perception or queries. */
export const isAirName = (name: string | undefined | null): boolean => name === 'air' || name === 'cave_air' || name === 'void_air'

/** A01-5: requested client view distance in chunks (MCAI_VIEW_DISTANCE, 2..32, default 8). */
export function viewDistanceChunks(env: NodeJS.ProcessEnv = process.env): number {
  const value = Number(env.MCAI_VIEW_DISTANCE)
  return Number.isInteger(value) ? Math.max(2, Math.min(32, value)) : 8
}

/** Account name of a player_chat sender UUID from the tab list (undefined when unknown). */
export function verifiedSenderName(bot: { players?: Record<string, { uuid?: string; username?: string }> }, uuid: string): string | undefined {
  const wanted = uuid.replace(/-/g, '').toLowerCase()
  for (const player of Object.values(bot.players ?? {})) {
    if (player?.uuid && player.uuid.replace(/-/g, '').toLowerCase() === wanted && player.username) return player.username
  }
  return undefined
}
