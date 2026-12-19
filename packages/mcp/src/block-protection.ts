// Deterministic protection of other players' builds and storage.
//
// Rules (strict profile):
// - Natural blocks (logs, leaves, stone types, dirt, sand, gravel, ores, snow,
//   plants...) may be broken outside protected/built-up areas.
// - Man-made blocks (planks, processed stone, glass, doors, beds, torches,
//   signs, rails, wool...) only where the bot placed them itself or inside an
//   explicit area permission.
// - Containers (chests, barrels, shulkers, furnaces, hoppers...) may only be
//   opened/broken when the bot placed them or a friend granted access.
// - Protected centres and automatically detected built-up areas (many
//   man-made blocks nearby that the bot did not place) allow walking only.

import type { Vec3 } from './contracts.js'
import { countSwallowed } from './mcp-log.js'

export type BlockClass = 'natural' | 'man_made' | 'container' | 'unbreakable' | 'air'
export type InteractClass = 'container' | 'passable' | 'workstation' | 'stateful' | 'natural'

const containerPattern = /(?:^|_)chest$|^barrel$|shulker_box$|^(?:furnace|blast_furnace|smoker|hopper|dropper|dispenser|brewing_stand|crafter|chiseled_bookshelf|decorated_pot|jukebox|lectern|campfire|soul_campfire|beacon|shelf|[a-z_]+_shelf)$/

const unbreakablePattern = /^(?:air|cave_air|void_air|bedrock|barrier|light|structure_void|command_block|chain_command_block|repeating_command_block|structure_block|jigsaw|end_portal|end_portal_frame|end_gateway|nether_portal|moving_piston|water|lava|bubble_column|reinforced_deepslate|test_block|test_instance_block)$/

const naturalPatterns: RegExp[] = [
  // Trees and plants.
  /^(?:oak|spruce|birch|jungle|acacia|dark_oak|mangrove|cherry|pale_oak)_(?:log|leaves)$/,
  /^(?:azalea_leaves|flowering_azalea_leaves|azalea|flowering_azalea|mangrove_roots|muddy_mangrove_roots|crimson_stem|warped_stem|crimson_nylium|warped_nylium|nether_wart_block|warped_wart_block|shroomlight|mushroom_stem|brown_mushroom_block|red_mushroom_block|pale_moss_block|pale_moss_carpet|pale_hanging_moss|creaking_heart)$/,
  /_sapling$|^mangrove_propagule$/,
  /^(?:short_grass|tall_grass|grass|fern|large_fern|dead_bush|bush|firefly_bush|leaf_litter|wildflowers|pink_petals|short_dry_grass|tall_dry_grass|dandelion|poppy|blue_orchid|allium|azure_bluet|oxeye_daisy|cornflower|lily_of_the_valley|torchflower|closed_eyeblossom|open_eyeblossom|cactus_flower|sunflower|lilac|rose_bush|peony|pitcher_plant|wither_rose|spore_blossom)$/,
  /_tulip$/,
  /^(?:vine|glow_lichen|hanging_roots|moss_block|moss_carpet|seagrass|tall_seagrass|kelp|kelp_plant|sea_pickle|lily_pad|sugar_cane|cactus|bamboo|bamboo_sapling|sweet_berry_bush|cave_vines|cave_vines_plant|twisting_vines|twisting_vines_plant|weeping_vines|weeping_vines_plant|nether_sprouts|crimson_roots|warped_roots|crimson_fungus|warped_fungus|brown_mushroom|red_mushroom|big_dripleaf|big_dripleaf_stem|small_dripleaf|chorus_plant|chorus_flower|pumpkin|melon)$/,
  /(?:^|_)coral(?:_block|_fan|_wall_fan)?$/,
  // Ground and stone.
  /^(?:dirt|grass_block|coarse_dirt|podzol|rooted_dirt|mycelium|mud|clay|sand|red_sand|gravel|suspicious_sand|suspicious_gravel|snow|snow_block|powder_snow|ice|packed_ice|blue_ice|stone|granite|diorite|andesite|deepslate|tuff|calcite|dripstone_block|pointed_dripstone|sandstone|red_sandstone|netherrack|soul_sand|soul_soil|basalt|blackstone|smooth_basalt|end_stone|magma_block|glowstone|amethyst_block|budding_amethyst|small_amethyst_bud|medium_amethyst_bud|large_amethyst_bud|amethyst_cluster|sculk|sculk_vein|sculk_catalyst|sculk_sensor|sculk_shrieker|cobweb|terracotta|infested_stone|infested_deepslate|infested_cobblestone|infested_stone_bricks)$/,
  /^(?:white|orange|yellow|red|brown|light_gray)_terracotta$/,
  // Ores and natural mineral blocks.
  /_ore$|^ancient_debris$/
]

const passablePattern = /_door$|_fence_gate$|_trapdoor$/
const workstationPattern = /^(?:crafting_table|enchanting_table|anvil|chipped_anvil|damaged_anvil|smithing_table|stonecutter|loom|cartography_table|grindstone|fletching_table|bell|[a-z_]*_bed)$/

export function classifyBlock(name: string | undefined | null): BlockClass {
  const block = String(name ?? '').replace(/^minecraft:/, '')
  if (!block || block === 'air' || block === 'cave_air' || block === 'void_air') return 'air'
  if (unbreakablePattern.test(block)) return 'unbreakable'
  if (containerPattern.test(block)) return 'container'
  if (naturalPatterns.some((pattern) => pattern.test(block))) return 'natural'
  return 'man_made'
}

/** How using (right-clicking) the block is treated. */
export function classifyInteraction(name: string | undefined | null): InteractClass {
  const block = String(name ?? '').replace(/^minecraft:/, '')
  if (containerPattern.test(block)) return 'container'
  if (passablePattern.test(block) && block !== 'iron_door' && block !== 'iron_trapdoor') return 'passable'
  if (workstationPattern.test(block)) return 'workstation'
  return classifyBlock(block) === 'natural' ? 'natural' : 'stateful'
}

export interface Permission {
  id: string
  kind: 'container' | 'area'
  dimension: string
  x: number
  y: number
  z: number
  radius: number
  grantedBy: string
  grantedAt: number
  expiresAt?: number
  note?: string
}

export interface OwnedBlock { dimension: string; x: number; y: number; z: number; name: string; placedAt: number }

export interface ProtectionStore {
  listOwnedBlocks(): OwnedBlock[]
  recordOwnedBlock(block: OwnedBlock): void
  forgetOwnedBlock(dimension: string, x: number, y: number, z: number): void
  listPermissions(now?: number): Permission[]
  addPermission(permission: Permission): void
  removePermission(id: string): boolean
}

/** Largest area permission (blocks) a friend's grant may cover. */
export const MAX_PERMISSION_RADIUS = 16
/** A grant without a duration expires after 2 hours; none lasts longer than a day. */
export const DEFAULT_PERMISSION_MS = 120 * 60_000
export const MAX_PERMISSION_MS = 24 * 60 * 60_000

/**
 * Gorev 20 (permissions.grant): grant_permission limits after the supervisor's `permissions.grant`
 * setting. The supervisor passes them as MCMATE_GRANT_LIMITS, a JSON object
 * `{"defaultMinutes":120,"maxMinutes":240,"maxLongMinutes":1440,"maxRadius":8,"owners":["Name"]}`;
 * every field is optional. Values can only narrow the built-in ceilings (1440 min, radius 16):
 * a larger, non-integer or < 1 value keeps the ceiling, broken JSON keeps all ceilings.
 * maxLongMinutes applies to grants by `owners` (Minecraft names, compared case-insensitively),
 * everyone else gets maxMinutes. defaultMinutes never exceeds maxMinutes.
 * Görev 31: a `granters` field (who may grant in plugin mode) is read by grantersFromEnv, not here.
 */
export const GRANT_LIMITS_ENV = 'MCMATE_GRANT_LIMITS'
export interface GrantLimits {
  defaultMinutes: number
  maxMinutes: number
  maxLongMinutes: number
  maxRadius: number
  /** Lower-case Minecraft names whose grants may last up to maxLongMinutes. */
  owners: string[]
}

export function grantLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): GrantLimits {
  const ceilingMinutes = MAX_PERMISSION_MS / 60_000
  let raw: Record<string, unknown> = {}
  const text = env[GRANT_LIMITS_ENV]?.trim()
  if (text) {
    try {
      const parsed: unknown = JSON.parse(text)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, unknown>
    } catch { raw = {} }
  }
  const narrow = (value: unknown, ceiling: number): number =>
    typeof value === 'number' && Number.isInteger(value) && value >= 1 ? Math.min(value, ceiling) : ceiling
  const maxMinutes = narrow(raw.maxMinutes, ceilingMinutes)
  const maxLongMinutes = raw.maxLongMinutes === undefined ? maxMinutes : Math.max(maxMinutes, narrow(raw.maxLongMinutes, ceilingMinutes))
  const validDefault = typeof raw.defaultMinutes === 'number' && Number.isInteger(raw.defaultMinutes) && raw.defaultMinutes >= 1
  const defaultMinutes = Math.min(validDefault ? narrow(raw.defaultMinutes, ceilingMinutes) : DEFAULT_PERMISSION_MS / 60_000, maxMinutes)
  const owners = Array.isArray(raw.owners)
    ? raw.owners.filter((o): o is string => typeof o === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(o.trim())).map((o) => o.trim().toLowerCase())
    : []
  return { defaultMinutes, maxMinutes, maxLongMinutes, maxRadius: narrow(raw.maxRadius, MAX_PERMISSION_RADIUS), owners }
}

/**
 * Görev 31 (C1): `granters` of MCMATE_GRANT_LIMITS: the Minecraft names (lower case) that may give grant_permission
 * in plugin mode, the supervisor's grantAccess holders. `mcmate mcp` always writes it; undefined when the field is
 * missing or the JSON is broken (plugin mode then refuses every grant: closed, unlike the limits above).
 */
export function grantersFromEnv(env: NodeJS.ProcessEnv = process.env): string[] | undefined {
  const text = env[GRANT_LIMITS_ENV]?.trim()
  if (!text) return undefined
  let parsed: unknown
  try { parsed = JSON.parse(text) } catch { return undefined }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined
  const list = (parsed as Record<string, unknown>).granters
  if (!Array.isArray(list)) return undefined
  return [...new Set(list.filter((n): n is string => typeof n === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(n.trim())).map((n) => n.trim().toLowerCase()))]
}

/** Longest grant (minutes) `grantedBy` may give under these limits. */
export function grantMaxMinutesFor(limits: GrantLimits, grantedBy: string): number {
  return limits.owners.includes(String(grantedBy ?? '').trim().toLowerCase()) ? limits.maxLongMinutes : limits.maxMinutes
}

/** Radius and duration of one grant under the limits (default radius 8), or why it is refused. */
export function applyGrantLimits(limits: GrantLimits, input: { grantedBy: string; radius?: number; expiresInMinutes?: number }):
  { ok: true; radius: number; minutes: number } | { ok: false; message: string } {
  const maxMinutes = grantMaxMinutesFor(limits, input.grantedBy)
  if (input.expiresInMinutes !== undefined && !(input.expiresInMinutes >= 1 && input.expiresInMinutes <= maxMinutes)) {
    return { ok: false, message: `expiresInMinutes must be 1-${maxMinutes} for ${input.grantedBy} (no open-ended grants).` }
  }
  if (input.radius !== undefined && !(input.radius >= 1 && input.radius <= limits.maxRadius)) {
    return { ok: false, message: `An area grant covers at most radius ${limits.maxRadius}; use radius ${limits.maxRadius} or less. Another spot needs a new request from the person.` }
  }
  return { ok: true, radius: input.radius ?? Math.min(8, limits.maxRadius), minutes: input.expiresInMinutes ?? Math.min(limits.defaultMinutes, maxMinutes) }
}

export interface ProtectedCenter { center: Vec3; radius: number; dimension?: string }

export type ProtectionCode = 'PROTECTED_BLOCK' | 'PROTECTED_CONTAINER' | 'PROTECTED_AREA' | 'PROTECTED_ENTITY'

export interface ProtectionDecision {
  allowed: boolean
  code?: ProtectionCode
  reason: string
}

/** Positions of nearby man-made blocks (any name) around a point. */
export type ManMadeScanner = (dimension: string, center: Vec3, radius: number, limit: number) => Vec3[]

const cellKey = (dimension: string, x: number, y: number, z: number): string => `${dimension}|${Math.floor(x)},${Math.floor(y)},${Math.floor(z)}`
const normalizeDimension = (dimension: string): string => String(dimension ?? 'overworld').replace(/^minecraft:/, '')

export interface ProtectionGuardOptions {
  enabled: boolean
  friends: string[]
  protectedCenters?: ProtectedCenter[]
  densityRadius: number
  densityThreshold: number
  densityCacheMs?: number
}

export class ProtectionGuard {
  private readonly owned = new Map<string, OwnedBlock>()
  private permissionsCache?: { at: number; list: Permission[] }
  private readonly densityCache = new Map<string, { at: number; dense: boolean; count: number }>()
  private scanner?: ManMadeScanner

  constructor(
    readonly options: ProtectionGuardOptions,
    private readonly store?: ProtectionStore,
    private readonly clock: () => number = Date.now
  ) {
    for (const block of store?.listOwnedBlocks() ?? []) this.owned.set(cellKey(normalizeDimension(block.dimension), block.x, block.y, block.z), block)
  }

  get enabled(): boolean {
    return this.options.enabled
  }

  setScanner(scanner: ManMadeScanner | undefined): void {
    this.scanner = scanner
    this.densityCache.clear()
  }

  isFriend(name: string | undefined | null): boolean {
    return !!name && this.options.friends.includes(String(name).toLowerCase())
  }

  // ------------------------------------------------------------ ownership --

  recordPlaced(dimension: string, position: Vec3, name: string): void {
    const cls = classifyBlock(name)
    if (cls === 'air' || cls === 'unbreakable') return
    const dim = normalizeDimension(dimension)
    const block: OwnedBlock = { dimension: dim, x: Math.floor(position.x), y: Math.floor(position.y), z: Math.floor(position.z), name, placedAt: this.clock() }
    this.owned.set(cellKey(dim, block.x, block.y, block.z), block)
    this.densityCache.clear()
    try { this.store?.recordOwnedBlock(block) } catch (error) { countSwallowed('protection.recordOwnedBlock', error) /* keep in-process record */ }
  }

  recordBroken(dimension: string, position: Vec3): void {
    const dim = normalizeDimension(dimension)
    const key = cellKey(dim, position.x, position.y, position.z)
    if (!this.owned.delete(key)) return
    try { this.store?.forgetOwnedBlock(dim, Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)) } catch (error) { countSwallowed('protection.forgetOwnedBlock', error) }
  }

  /** Owned when the bot placed it and the block there is still the same one. */
  isOwned(dimension: string, position: Vec3, currentName?: string): boolean {
    const block = this.owned.get(cellKey(normalizeDimension(dimension), position.x, position.y, position.z))
    if (!block) return false
    return currentName == null || sameBlockFamily(block.name, currentName)
  }

  ownedCount(): number {
    return this.owned.size
  }

  // ---------------------------------------------------------- permissions --

  permissions(): Permission[] {
    const at = this.clock()
    if (this.permissionsCache && at - this.permissionsCache.at < 2_000) return this.permissionsCache.list
    const list = (this.store?.listPermissions(at) ?? this.localPermissions).filter((p) => p.expiresAt == null || p.expiresAt > at)
    this.permissionsCache = { at, list }
    return list
  }

  private readonly localPermissions: Permission[] = []

  grant(input: Omit<Permission, 'id' | 'grantedAt' | 'dimension'> & { dimension?: string; id?: string }): Permission {
    if (!this.isFriend(input.grantedBy)) throw new Error(`PERMISSION_DENIED: ${input.grantedBy} is not on the friends list`)
    // A06-3: at most a 16-block sphere and never open-ended (default 2 h, at most 24 h).
    const radius = input.kind === 'container' ? 0 : Math.max(1, Math.min(MAX_PERMISSION_RADIUS, input.radius))
    const now = this.clock()
    const expiresAt = Math.min(now + MAX_PERMISSION_MS, input.expiresAt ?? now + DEFAULT_PERMISSION_MS)
    const permission: Permission = {
      id: input.id ?? `perm-${this.clock()}-${Math.random().toString(36).slice(2, 8)}`,
      kind: input.kind,
      dimension: normalizeDimension(input.dimension ?? 'overworld'),
      x: Math.floor(input.x), y: Math.floor(input.y), z: Math.floor(input.z),
      radius,
      grantedBy: input.grantedBy,
      grantedAt: now,
      expiresAt,
      note: input.note
    }
    if (this.store) this.store.addPermission(permission)
    else this.localPermissions.push(permission)
    this.permissionsCache = undefined
    this.densityCache.clear()
    return permission
  }

  revoke(id: string): boolean {
    this.permissionsCache = undefined
    if (this.store) return this.store.removePermission(id)
    const index = this.localPermissions.findIndex((p) => p.id === id)
    if (index < 0) return false
    this.localPermissions.splice(index, 1)
    return true
  }

  private inAreaPermission(dimension: string, position: Vec3): Permission | undefined {
    const dim = normalizeDimension(dimension)
    return this.permissions().find((p) => p.kind === 'area' && p.dimension === dim &&
      Math.hypot(position.x + 0.5 - (p.x + 0.5), position.y + 0.5 - (p.y + 0.5), position.z + 0.5 - (p.z + 0.5)) <= p.radius)
  }

  private containerPermission(dimension: string, position: Vec3): Permission | undefined {
    const dim = normalizeDimension(dimension)
    const x = Math.floor(position.x), y = Math.floor(position.y), z = Math.floor(position.z)
    return this.permissions().find((p) => p.kind === 'container' && p.dimension === dim &&
      // A double chest is two cells; accept the neighbouring half.
      Math.abs(p.x - x) + Math.abs(p.y - y) + Math.abs(p.z - z) <= 1 && p.y === y)
  }

  // -------------------------------------------------------- area checks ----

  inProtectedCenter(dimension: string, position: Vec3): ProtectedCenter | undefined {
    const dim = normalizeDimension(dimension)
    return (this.options.protectedCenters ?? []).find((region) =>
      (!region.dimension || normalizeDimension(region.dimension) === dim) &&
      Math.hypot(position.x - region.center.x, position.y - region.center.y, position.z - region.center.z) <= region.radius)
  }

  /** Built-up area: >= threshold man-made blocks within radius that the bot did not place. */
  builtUpArea(dimension: string, position: Vec3): { dense: boolean; count: number } {
    if (!this.scanner) return { dense: false, count: 0 }
    const dim = normalizeDimension(dimension)
    const key = cellKey(dim, Math.floor(position.x / 4), Math.floor(position.y / 4), Math.floor(position.z / 4))
    const at = this.clock()
    const cached = this.densityCache.get(key)
    if (cached && at - cached.at < (this.options.densityCacheMs ?? 10_000)) return cached
    const radius = this.options.densityRadius
    const threshold = this.options.densityThreshold
    const found = this.scanner(dim, position, radius, threshold + Math.min(512, this.owned.size + 64))
    let count = 0
    for (const p of found) {
      if (this.owned.has(cellKey(dim, p.x, p.y, p.z))) continue
      if (this.inAreaPermission(dim, p)) continue
      count++
      if (count >= threshold) break
    }
    const result = { at, dense: count >= threshold, count }
    this.densityCache.set(key, result)
    if (this.densityCache.size > 512) this.densityCache.delete(this.densityCache.keys().next().value!)
    return result
  }

  invalidateArea(): void {
    this.densityCache.clear()
  }

  private areaDenial(dimension: string, position: Vec3, verb: string): ProtectionDecision | undefined {
    if (this.inAreaPermission(dimension, position)) return undefined
    const center = this.inProtectedCenter(dimension, position)
    if (center) return { allowed: false, code: 'PROTECTED_AREA', reason: `${verb} at ${fmt(position)} is inside a protected area (${fmt(center.center)} r=${center.radius}); walking only` }
    const area = this.builtUpArea(dimension, position)
    if (area.dense) return { allowed: false, code: 'PROTECTED_AREA', reason: `${verb} at ${fmt(position)} is in a built-up area (${area.count}+ player-made blocks within ${this.options.densityRadius}); walking only unless a friend grants this area` }
    return undefined
  }

  // ------------------------------------------------------------ decisions --

  canBreak(dimension: string, position: Vec3, blockName: string): ProtectionDecision {
    if (!this.enabled) return allow
    const cls = classifyBlock(blockName)
    if (cls === 'air') return allow
    if (cls === 'unbreakable') return { allowed: false, code: 'PROTECTED_BLOCK', reason: `${blockName} cannot be broken` }
    const owned = this.isOwned(dimension, position, blockName)
    if (owned) return allow
    const granted = this.inAreaPermission(dimension, position)
    if (cls === 'container') {
      if (granted || this.containerPermission(dimension, position)) return allow
      return { allowed: false, code: 'PROTECTED_CONTAINER', reason: `${blockName} at ${fmt(position)} is not the bot's own container and no friend granted it` }
    }
    if (cls === 'man_made' && !granted) {
      return { allowed: false, code: 'PROTECTED_BLOCK', reason: `${blockName} at ${fmt(position)} is player-made and was not placed by the bot; ask a friend for an area permission` }
    }
    return this.areaDenial(dimension, position, `Breaking ${blockName}`) ?? allow
  }

  canPlace(dimension: string, position: Vec3): ProtectionDecision {
    if (!this.enabled) return allow
    return this.areaDenial(dimension, position, 'Placing') ?? allow
  }

  canOpen(dimension: string, position: Vec3, blockName: string): ProtectionDecision {
    if (!this.enabled) return allow
    const kind = classifyInteraction(blockName)
    if (kind === 'passable' || kind === 'workstation') return allow
    if (this.isOwned(dimension, position, blockName) || this.inAreaPermission(dimension, position)) return allow
    if (kind === 'container') {
      if (this.containerPermission(dimension, position)) return allow
      return { allowed: false, code: 'PROTECTED_CONTAINER', reason: `${blockName} at ${fmt(position)} belongs to someone else; open it only after a friend grants it (grant_permission)` }
    }
    if (kind === 'stateful') {
      return { allowed: false, code: 'PROTECTED_BLOCK', reason: `Using ${blockName} at ${fmt(position)} would change a player's build (redstone/decoration); not allowed without permission` }
    }
    return this.areaDenial(dimension, position, `Using ${blockName}`) ?? allow
  }

  /** Editing an existing sign / book on a lectern etc. */
  canEdit(dimension: string, position: Vec3, blockName?: string): ProtectionDecision {
    if (!this.enabled) return allow
    if (this.isOwned(dimension, position, blockName) || this.inAreaPermission(dimension, position)) return allow
    return { allowed: false, code: 'PROTECTED_BLOCK', reason: `${blockName ?? 'Block'} at ${fmt(position)} was not placed by the bot` }
  }

  canAttackEntity(dimension: string, entity: { name: string; kind: string; username?: string; position?: Vec3; named?: boolean; tamed?: boolean }): ProtectionDecision {
    if (entity.kind === 'player') {
      if (this.isFriend(entity.username ?? entity.name)) return { allowed: false, code: 'PROTECTED_ENTITY', reason: `${entity.username ?? entity.name} is a friend` }
      return allow
    }
    if (!this.enabled) return allow
    if (protectedEntityNames.test(entity.name)) return { allowed: false, code: 'PROTECTED_ENTITY', reason: `${entity.name} may belong to a player (villagers, golems, pets, frames, stands, vehicles are never attacked)` }
    if (entity.named || entity.tamed) return { allowed: false, code: 'PROTECTED_ENTITY', reason: `${entity.name} is named or tamed (someone's animal)` }
    if (entity.kind !== 'mob' && entity.position) {
      const denial = this.areaDenial(dimension, entity.position, `Attacking ${entity.name}`)
      if (denial) return { ...denial, code: 'PROTECTED_ENTITY', reason: `${denial.reason} (animals in pens/farms belong to players)` }
    }
    return allow
  }
}

const protectedEntityNames = /^(?:villager|wandering_trader|iron_golem|snow_golem|allay|cat|wolf|parrot|horse|donkey|mule|llama|trader_llama|camel|skeleton_horse|axolotl|item_frame|glow_item_frame|armor_stand|painting|leash_knot|minecart|chest_minecart|furnace_minecart|hopper_minecart|tnt_minecart|command_block_minecart|spawner_minecart|[a-z_]*_boat|[a-z_]*_chest_boat|[a-z_]*_raft|[a-z_]*_chest_raft|end_crystal|happy_ghast|copper_golem)$/

const allow: ProtectionDecision = { allowed: true, reason: 'allowed' }
const fmt = (p: Vec3): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`

/** Door halves, beds and state changes keep the base name; compare loosely. */
function sameBlockFamily(recorded: string, current: string): boolean {
  if (recorded === current) return true
  const base = (name: string): string => name.replace(/^minecraft:/, '').replace(/^(?:waxed_)?(?:exposed_|weathered_|oxidized_)?/, '').replace(/_wall_(sign|banner|torch|hanging_sign|head|skull|fan)$/, '_$1').replace(/^wall_torch$/, 'torch')
  return base(recorded) === base(current)
}

/** Block ids of man-made (incl. container) blocks for a registry; used by scanners and pathfinder. */
export function manMadeBlockIds(blocks: Array<{ id: number; name: string }>): number[] {
  return blocks.filter((block) => {
    const cls = classifyBlock(block.name)
    return cls === 'man_made' || cls === 'container'
  }).map((block) => block.id)
}

/**
 * Names that count toward the built-up density. Deliberately broad: a
 * player's starter base is oak planks and cobblestone, the same blocks a
 * mineshaft or village uses, so those areas are treated as built-up as well.
 */
export function countsForDensity(name: string): boolean {
  const cls = classifyBlock(name)
  if (cls !== 'man_made' && cls !== 'container') return false
  return !/^(?:infested_[a-z_]+|spawner|trial_spawner|vault|cobweb)$/.test(name)
}
