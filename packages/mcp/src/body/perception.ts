// Observation, block/entity queries and container inspection.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import { Vec3 as McVec3 } from 'vec3'
import { fastFindBlocks, nonAirStateSet, stateIdSet } from '../block-scan.js'
import type { BlockObservation, BlockQuery, ContainerObservation, EntityObservation, EntityQuery, Observation, Vec3 } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import { hostileNames, livingEntityTypes, entityHealth, now, v, distance, dayTiming, isAirName } from './shared.js'

export async function observeWithBlockLimit(body: MineflayerBody, blockLimit: number): Promise<Observation> {
  const bot = body.requireBot()
  const observedAt = now()
  const pos = v(bot.entity.position)
  const { inventory, equipment } = body.inventorySnapshot()

  const effects = Object.values((bot.entity as any).effects ?? {}).map((effect: any) => {
    const rawName = effect?.name
    const rawId = effect?.id ?? effect?.type ?? (typeof rawName === 'string' && /^\d+$/.test(rawName) ? Number(rawName) : undefined)
    const effectId = Number(rawId)
    const registryEffect = Number.isInteger(effectId)
      ? ((bot.registry as any).effects?.[effectId] ?? (bot.registry as any).effectsArray?.[effectId])
      : undefined
    return {
      name: String(registryEffect?.name ?? rawName ?? rawId ?? 'unknown'),
      amplifier: Number(effect?.amplifier ?? 0)
    }
  })

  const nearbyEntities = body.extractEntities(bot, pos, observedAt, body.observationRadius * 4)
  const nearbyBlocks = body.extractBlocks(bot, pos, observedAt, body.observationRadius, blockLimit)
  const feetLightBlock = bot.blockAt(bot.entity.position.floored())
  const openWindow = bot.currentWindow ? body.windowObservation(bot.currentWindow as any) : null
  const selfMetadata = body.entityMetadata(bot, bot.entity as any, 'player')
  const sharedFlags = Number(selfMetadata.shared_flags ?? 0)
  const absorption = Number(selfMetadata.player_absorption ?? 0)
  const hasFireResistance = effects.some((effect) => effect.name.replace(/[^a-z0-9]/gi, '').toLowerCase() === 'fireresistance')
  const feetBlockName = bot.blockAt(bot.entity.position.floored())?.name
  const localFireContact = !hasFireResistance && (Boolean((bot.entity as any).isInLava) || feetBlockName === 'fire' || feetBlockName === 'soul_fire')

  return {
    observedAt,
    sessionInstanceId: body.connectionSessionId,
    stateRevision: body.stateRevision,
    dimension: String((bot.game as any).dimension ?? 'unknown'),
    position: pos,
    velocity: v(bot.entity.velocity),
    yaw: bot.entity.yaw,
    pitch: bot.entity.pitch,
    onGround: bot.entity.onGround,
    health: bot.health,
    absorption: Number.isFinite(absorption) && absorption > 0 ? absorption : 0,
    // Modern servers do not consistently echo the self-player shared_flags
    // fire bit back to the owning client. Prefer it when present, but fall
    // back to locally observable ignition contact so hazard reflexes do not
    // silently miss fire/lava under human-equivalent perception.
    onFire: Boolean(sharedFlags & 0x01) || localFireContact,
    food: bot.food,
    saturation: Number((bot as any).foodSaturation ?? 0),
    air: typeof (bot as any).oxygenLevel === 'number' ? (bot as any).oxygenLevel : undefined,
    inWater: Boolean((bot.entity as any).isInWater),
    inLava: Boolean((bot.entity as any).isInLava),
    inWeb: Boolean((bot.entity as any).isInWeb),
    experience: (bot as any).experience ? {
      level: Number((bot as any).experience.level ?? 0),
      points: Number((bot as any).experience.points ?? 0),
      progress: Math.max(0, Math.min(1, Number((bot as any).experience.progress ?? 0)))
    } : undefined,
    gameMode: String((bot.game as any).gameMode ?? ''),
    sleeping: Boolean((bot as any).isSleeping),
    vehicle: (bot as any).vehicle ? {
      id: Number((bot as any).vehicle.id),
      name: String((bot as any).vehicle.name ?? (bot as any).vehicle.type ?? 'vehicle'),
      position: v((bot as any).vehicle.position)
    } : null,
    bossBars: Object.values((bot as any).bossBars ?? {}).map((bar: any) => ({
      title: String(bar?.title?.toString?.() ?? bar?.title ?? 'boss'),
      health: Math.max(0, Math.min(1, Number(bar?.health ?? 0)))
    })),
    scoreboards: Object.values((bot as any).scoreboards ?? {}).slice(0, 16).map((board: any) => ({
      name: String(board?.name ?? ''),
      title: String(board?.title?.toString?.() ?? board?.title ?? board?.name ?? ''),
      items: Object.values(board?.itemsMap ?? board?.items ?? {}).slice(0, 128).map((entry: any) => ({
        name: String(entry?.name ?? entry?.displayName ?? entry?.itemName ?? ''),
        score: Number(entry?.value ?? entry?.score ?? 0)
      }))
    })),
    onlinePlayers: Object.values(bot.players ?? {}).slice(0, 512).map((player: any) => ({
      username: String(player.username ?? ''),
      uuid: String(player.uuid ?? ''),
      gamemode: Number(player.gamemode ?? -1),
      ping: Number(player.ping ?? -1)
    })),
    tablist: {
      header: String((bot.tablist as any)?.header?.toString?.() ?? ''),
      footer: String((bot.tablist as any)?.footer?.toString?.() ?? '')
    },
    openWindow,
    biome: body.biomeName(bot),
    weather: (bot as any).isRaining ? 'rain' : 'clear',
    timeOfDay: Number((bot.time as any).timeOfDay ?? 0),
    blockLight: Math.max(0, Math.min(15, Number((feetLightBlock as any)?.light ?? 0))),
    skyLight: Math.max(0, Math.min(15, Number((feetLightBlock as any)?.skyLight ?? 0))),
    ...dayTiming(
      Number((bot.time as any).timeOfDay ?? 0),
      Boolean((bot as any).isRaining),
      Number((bot as any).thunderState ?? 0)
    ),
    inventory,
    equipment,
    effects,
    nearbyBlocks,
    nearbyEntities,
    lifeState: body.lifeState,
    justRespawned: observedAt <= body.justRespawnedUntil,
    deathSequence: body.deathSequence,
    lastDeathAt: body.lastDeathAt,
    lastDeathPosition: body.lastDeathPosition,
    activeAction: body.activeAction,
    recentEvents: body.compactRecentEvents(25)
  }
}

export async function queryBlocks(body: MineflayerBody, query: BlockQuery): Promise<BlockObservation[]> {
  const bot = body.requireBot()
  const observedAt = now()
  const center = query.center ?? v(bot.entity.position)
  const radius = Math.min(Math.max(query.radius ?? 32, 1), 128)
  const nameSet = query.names ? new Set(query.names) : undefined
  const registry = bot.registry as any
  const matching = nameSet
    ? [...nameSet].map((name) => registry.blocksByName?.[name]?.id).filter((x): x is number => typeof x === 'number')
    : undefined
  const count = Math.min(query.limit ?? 256, 2048)
  const matcherKey = matching ? `ids:${[...matching].sort((a, b) => a - b).join(',')}` : 'nonair'
  // findBlocks stops at `count` in scan order, not distance order: inside
  // solid rock an unnamed radius-3 query could miss the block under the
  // player or the tunnel wall next to it. Small unnamed cubes are scanned
  // whole and trimmed by distance below.
  const cube = (2 * Math.ceil(radius) + 1) ** 3
  const positions = body.cachedBlockCandidates(
    bot,
    center,
    radius,
    !matching && cube <= 729
      ? Math.max(count, cube)
      // Named visible queries in rock: the first `count` hits in scan order
      // are often all buried (stone around a tunnel), leaving zero visible
      // results although exposed faces exist. Scan wider, trim below.
      : matching && (query.visibleOnly || body.perceptionMode === 'human_equivalent') ? Math.min(4096, Math.max(count * 16, 512)) : count,
    matcherKey,
    matching ?? ((block: any) => !isAirName(block.name)),
    matching ? stateIdSet(registry, matching) : nonAirStateSet(registry)
  )

  const out: BlockObservation[] = []
  for (const position of positions) {
    const block = bot.blockAt(position)
    if (!block || isAirName(block.name)) continue
    const visible = body.blockVisible(bot, block as any, center)
    if (body.perceptionMode === 'human_equivalent' && !visible) continue
    const observation = body.blockObservation(bot, block as any, center, observedAt, visible)
    if (query.visibleOnly && !observation.visible) continue
    if (query.discoveredOnly && !observation.discovered) continue
    out.push(observation)
  }
  return out.sort((a, b) => a.distance - b.distance).slice(0, count)
}

export async function queryEntities(body: MineflayerBody, query: EntityQuery): Promise<EntityObservation[]> {
  const bot = body.requireBot()
  const pos = v(bot.entity.position)
  let entities = body.extractEntities(bot, pos, now(), query.radius ?? 64, query.heardRadius)
  if (query.names) {
    const names = new Set(query.names)
    // Players are matched by username as well as by the type name 'player'.
    entities = entities.filter((e) => names.has(e.name) || (e.kind === 'player' && names.has(String(e.metadata.username))))
  }
  if (query.kinds) {
    const kinds = new Set(query.kinds)
    entities = entities.filter((e) => kinds.has(e.kind))
  }
  if (query.visibleOnly) entities = entities.filter((e) => e.visible)
  if (query.hostileOnly) entities = entities.filter((e) => e.hostile && !body.dyingEntityIds.has(e.id))
  return entities.slice(0, query.limit ?? 256)
}

export async function inspectContainer(body: MineflayerBody, position: Vec3): Promise<ContainerObservation> {
  const bot = body.requireBot()
  const block = bot.blockAt(new McVec3(position.x, position.y, position.z))
  if (!block) throw new Error('Container block is not loaded')
  if (body.perceptionMode === 'human_equivalent') {
    const canSeeBlock = (bot as any).canSeeBlock?.bind(bot)
    if (typeof canSeeBlock === 'function' && !canSeeBlock(block)) throw new Error('Container is not visible in human-equivalent mode')
    if (bot.entity.position.distanceTo(block.position) > 6) throw new Error('Container is out of interaction range')
  }
  const container = await bot.openContainer(block)
  try {
    const items = container.containerItems().map((item: any) => ({
      name: item.name,
      count: item.count,
      slot: item.slot,
      durabilityUsed: typeof item.durabilityUsed === 'number' ? item.durabilityUsed : undefined,
      nbt: item.nbt,
      componentSummary: body.itemComponentSummary(bot, item)
    }))
    return {
      position,
      dimension: String((bot.game as any).dimension ?? 'unknown'),
      kind: block.name,
      title: body.containerTitleText(bot, (container as any).title),
      items,
      observedAt: now()
    }
  } finally {
    container.close()
  }
}

export function biomeName(body: MineflayerBody, bot: Bot): string | undefined {
  try {
    const block = bot.blockAt(bot.entity.position.floored()) as any
    const biome = block?.biome
    if (typeof biome === 'string' && biome.length > 0) return biome
    if (typeof biome?.name === 'string' && biome.name.length > 0) return biome.name
    const biomeId = typeof biome === 'number' ? biome : typeof biome?.id === 'number' ? biome.id : undefined
    if (biomeId != null) {
      const registry = bot.registry as any
      const resolved = registry.biomes?.[biomeId] ?? registry.biomesArray?.[biomeId]
      if (typeof resolved?.name === 'string' && resolved.name.length > 0) return resolved.name
    }
  } catch { /* best effort */ }
  return undefined
}

export function extractEntities(body: MineflayerBody, bot: Bot, center: Vec3, observedAt: number, radius: number, heardRadius = 0): EntityObservation[] {
  const canSeeEntity = (bot as any).canSeeEntity?.bind(bot)
  return Object.values(bot.entities)
    .filter((entity) => entity !== bot.entity)
    .map((entity: any): EntityObservation => {
      const entityName = String(entity.name ?? entity.username ?? entity.displayName ?? entity.type ?? 'unknown')
      const dropped = typeof entity.getDroppedItem === 'function' ? entity.getDroppedItem() : undefined
      const name = String(dropped?.name ?? entityName)
      const d = distance(center, v(entity.position))
      let kind: EntityObservation['kind'] = 'other'
      const hostile = hostileNames.has(entityName)
      if (entity.type === 'player') kind = 'player'
      else if (hostile) kind = 'mob'
      else if (livingEntityTypes.has(String(entity.type))) kind = 'animal'
      else if (dropped || /item/i.test(`${String(entity.type)} ${entityName}`)) kind = 'item'
      else if (/projectile|arrow|fireball/i.test(name)) kind = 'projectile'
      else if (/boat|minecart|horse/i.test(name)) kind = 'vehicle'
      const visible = body.perceptionMode === 'omniscient_client' ? true : (typeof canSeeEntity === 'function' ? Boolean(canSeeEntity(entity)) : d <= 32)
      return {
        id: entity.id,
        uuid: entity.uuid,
        name,
        kind,
        position: v(entity.position),
        velocity: entity.velocity ? v(entity.velocity) : undefined,
        distance: d,
        health: entityHealth(bot, entity),
        hostile,
        visible,
        metadata: entity.type === 'player' && entity.username ? { ...body.entityMetadata(bot, entity, name), username: String(entity.username) } : body.entityMetadata(bot, entity, name),
        lastSeenAt: observedAt
      }
    })
    .filter((e) => e.distance <= radius && (body.perceptionMode === 'omniscient_client' || e.visible || (e.hostile && e.distance <= heardRadius)))
    .sort((a, b) => a.distance - b.distance)
}

export function entityMetadata(body: MineflayerBody, bot: Bot, entity: any, observedName: string): Record<string, unknown> {
  const registry = bot.registry as any
  const entityTypeName = typeof entity.name === 'string' ? entity.name : observedName
  const keys = registry.entitiesByName?.[entityTypeName]?.metadataKeys as string[] | undefined
  const raw = entity.metadata
  if (!keys || !raw || typeof raw !== 'object') return {}
  const output: Record<string, unknown> = {}
  for (let index = 0; index < keys.length; index++) {
    const key = keys[index]
    if (!key) continue
    const value = raw[index]
    if (value === undefined) continue
    const safe = body.jsonSafeMetadata(value, 0)
    if (safe !== undefined) output[key] = safe
  }
  return output
}

export function jsonSafeMetadata(body: MineflayerBody, value: unknown, depth: number): unknown {
  if (value == null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value)
  if (typeof value === 'bigint') return value.toString()
  if (Buffer.isBuffer(value)) return { byteLength: value.length, base64: value.subarray(0, 128).toString('base64'), truncated: value.length > 128 }
  if (depth >= 3) return '[nested]'
  if (Array.isArray(value)) return value.slice(0, 24).map((entry) => body.jsonSafeMetadata(entry, depth + 1))
  if (typeof value === 'object') {
    const record: Record<string, unknown> = {}
    for (const [key, entry] of Object.entries(value as Record<string, unknown>).slice(0, 24)) {
      if (typeof entry === 'function') continue
      const safe = body.jsonSafeMetadata(entry, depth + 1)
      if (safe !== undefined) record[key] = safe
    }
    return record
  }
  return undefined
}

export function extractBlocks(body: MineflayerBody, bot: Bot, center: Vec3, observedAt: number, radius: number, limit: number): BlockObservation[] {
  const positions = body.cachedBlockCandidates(bot, center, radius, limit * 2, 'nonair', (block: any) => !isAirName(block.name), nonAirStateSet(bot.registry as any))
  const result: BlockObservation[] = []
  for (const position of positions) {
    const block = bot.blockAt(position)
    if (!block || isAirName(block.name)) continue
    const visible = body.blockVisible(bot, block as any, center)
    if (body.perceptionMode === 'human_equivalent' && !visible) continue
    const observation = body.blockObservation(bot, block as any, center, observedAt, visible)
    result.push(observation)
    if (result.length >= limit) break
  }
  return result.sort((a, b) => a.distance - b.distance)
}

export function cachedBlockCandidates(
  body: MineflayerBody,
  bot: Bot,
  center: Vec3,
  radius: number,
  count: number,
  matcherKey: string,
  matching: number[] | ((block: any) => boolean),
  states?: Set<number>
): McVec3[] {
  // Mineflayer floors findBlocks()' search point internally. While the bot
  // remains in the same block coordinate, the non-air candidate set is
  // therefore stable until a block or loaded chunk changes. Visibility is
  // deliberately recomputed every observation from the current eye position.
  const dimension = String((bot.game as any).dimension ?? 'unknown')
  const key = `${dimension}:${Math.floor(center.x)},${Math.floor(center.y)},${Math.floor(center.z)}:${radius}:${count}:${matcherKey}`
  const cached = body.blockCandidateCache.get(key)
  if (cached) {
    // Small LRU: refresh insertion order on hit.
    body.blockCandidateCache.delete(key)
    body.blockCandidateCache.set(key, cached)
    return cached
  }
  // Same result as findBlocks without a Block object per scanned cell (~20x faster; MCAI_FAST_BLOCK_SCAN=0 reverts).
  const positions = states && process.env.MCAI_FAST_BLOCK_SCAN !== '0'
    ? fastFindBlocks(bot as any, center, radius, count, states) as unknown as McVec3[]
    : bot.findBlocks({
      point: new McVec3(center.x, center.y, center.z),
      matching,
      maxDistance: radius,
      count
    })
  body.blockCandidateCache.set(key, positions)
  while (body.blockCandidateCache.size > body.blockCandidateCacheLimit) {
    const oldest = body.blockCandidateCache.keys().next().value as string | undefined
    if (oldest == null) break
    body.blockCandidateCache.delete(oldest)
  }
  return positions
}

export function invalidateBlockCandidateCacheForUpdate(body: MineflayerBody, oldName?: string, newName?: string): void {
  if (!oldName || !newName) {
    body.invalidateBlockCandidateCache()
    return
  }
  // State-only changes (powered/open/age/etc.) do not change candidate
  // positions. Projection still re-reads the current block every call.
  if (oldName === newName) return
  // The generic non-air cache changes only when membership crosses the
  // air/non-air boundary. Named-query caches are affected by any type swap.
  if (isAirName(oldName) !== isAirName(newName)) {
    body.invalidateBlockCandidateCache()
    return
  }
  for (const key of body.blockCandidateCache.keys()) {
    if (key.includes(':ids:')) body.blockCandidateCache.delete(key)
  }
}
