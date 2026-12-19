// quick_status, inventory snapshot, registry and item metadata helpers.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import type { MfBot, MfEntity, JavaRegistry } from './mf-types.js'
import { inventoryKeptAfterDeath } from '../mcp-guards.js'
import type { Observation } from '../contracts.js'
import type { MineflayerBody } from '../mineflayer-body.js'
import type { QuickStatusEntity, QuickStatusItem, QuickStatus, InventorySnapshot } from './types.js'
import { hostileNames, livingEntityTypes, autoEatAvoided, now, v, dayTiming } from './shared.js'

export function registrySnapshot(body: MineflayerBody): { version: string; blocks: string[]; items: string[]; entities: string[] } {
  if (body.cachedRegistrySnapshot) return body.cachedRegistrySnapshot
  const bot = body.requireBot()
  const registry = bot.registry as JavaRegistry
  const names = (arrayValue: unknown, objectValue: unknown): string[] => {
    const values = Array.isArray(arrayValue) ? arrayValue : objectValue && typeof objectValue === 'object' ? Object.values(objectValue as Record<string, unknown>) : []
    return [...new Set(values.map((entry: any) => String(entry?.name ?? '')).filter(Boolean))].sort()
  }
  body.cachedRegistrySnapshot = {
    version: String(bot.version ?? registry.version?.minecraftVersion ?? ''),
    blocks: names(registry.blocksArray, registry.blocks),
    items: names(registry.itemsArray, registry.items),
    entities: names(registry.entitiesArray, registry.entities)
  }
  return body.cachedRegistrySnapshot
}

export function quickStatus(body: MineflayerBody): QuickStatus {
  const bot = body.requireBot()
  body.captureAliveInventory(bot)
  const sampledAt = now()
  const position = v(bot.entity.position)
  const floor = bot.entity.position.floored()
  const below = bot.blockAt(floor.offset(0, -1, 0))?.name
  const feetBlock = bot.blockAt(floor)
  const feet = feetBlock?.name
  const head = bot.blockAt(floor.offset(0, 1, 0))?.name
  const eyeName = bot.blockAt(bot.entity.position.offset(0, 1.62, 0).floored())?.name ?? ''
  const eyeInWater = /water|bubble_column|kelp|seagrass/.test(eyeName)
  const above2 = bot.blockAt(floor.offset(0, 2, 0))?.name
  const above3 = bot.blockAt(floor.offset(0, 3, 0))?.name
  const above4 = bot.blockAt(floor.offset(0, 4, 0))?.name
  const selfMetadata = body.entityMetadata(bot, bot.entity, 'player')
  const sharedFlags = Number(selfMetadata.shared_flags ?? 0)
  const effects = Object.values((bot.entity as MfEntity).effects ?? {}) as any[]
  const hasFireResistance = effects.some((effect) => String(effect?.name ?? '').replace(/[^a-z0-9]/gi, '').toLowerCase() === 'fireresistance')
  const inLava = Boolean((bot.entity as MfEntity).isInLava)
  const inWater = Boolean((bot.entity as MfEntity).isInWater)
  const onFire = Boolean(sharedFlags & 0x01) || (!hasFireResistance && (inLava || feet === 'fire' || feet === 'soul_fire'))

  const canSeeEntity = (bot as MfBot).canSeeEntity
  const tracked = Object.values(bot.entities)
    .filter((entity: any) => entity !== bot.entity && entity?.position && !body.dyingEntityIds.has(Number(entity.id)))
    .map((entity: any) => {
      const entityName = String(entity.name ?? entity.displayName ?? entity.type ?? 'unknown')
      const dropped = typeof entity.getDroppedItem === 'function' ? entity.getDroppedItem() : undefined
      const name = entity.type === 'player'
        ? String(entity.username ?? entityName)
        : String(dropped?.name ?? entityName)
      const hostile = hostileNames.has(entityName)
      let kind: QuickStatusEntity['kind'] = 'other'
      if (entity.type === 'player') kind = 'player'
      else if (hostile) kind = 'mob'
      else if (livingEntityTypes.has(String(entity.type))) kind = 'animal'
      else if (/item/i.test(`${String(entity.type)} ${entityName}`)) kind = 'item'
      return { entity, name, hostile, kind, distance: bot.entity.position.distanceTo(entity.position) }
    })
    .filter(({ distance }) => distance <= 32)
    .sort((a, b) => a.distance - b.distance)

  const trackedHostiles = tracked
    .filter((entry) => entry.hostile)
    .slice(0, 8)
    .map(({ entity, name, kind, distance }) => ({
      id: Number(entity.id), name, kind, distance: Math.round(distance * 10) / 10, position: v(entity.position)
    }))

  // Bound line-of-sight work while preserving important categories. A hostile
  // must not disappear from the heartbeat just because many closer animals or
  // dropped items occupy the generic nearest-entity budget.
  const prioritized = new Map<number, (typeof tracked)[number]>()
  const add = (entries: Array<(typeof tracked)[number]>, limit: number): void => {
    for (const entry of entries.slice(0, limit)) prioritized.set(Number(entry.entity.id), entry)
  }
  add(tracked.filter((entry) => entry.hostile), 8)
  add(tracked.filter((entry) => entry.kind === 'player'), 6)
  add(tracked.filter((entry) => entry.kind === 'item'), 6)
  add(tracked, 8)
  const candidates = [...prioritized.values()].sort((a, b) => a.distance - b.distance).slice(0, 24)

  const visible: Array<QuickStatusEntity & { hostile: boolean }> = []
  for (const { entity, name, hostile, kind, distance: entityDistance } of candidates) {
    const isVisible = body.perceptionMode === 'omniscient_client'
      ? true
      : (typeof canSeeEntity === 'function' ? Boolean(canSeeEntity.call(bot, entity)) : entityDistance <= 16)
    if (!isVisible) continue
    const metadata = name === 'creeper' ? body.entityMetadata(bot, entity, name) : undefined
    visible.push({
      id: Number(entity.id),
      name,
      kind,
      distance: Math.round(entityDistance * 10) / 10,
      position: v(entity.position),
      primed: name === 'creeper'
        ? metadata?.is_ignited === true || Number(metadata?.swell_dir ?? 0) > 0
        : undefined,
      hostile
    })
  }

  const visiblePlayers = visible.filter((entry) => entry.kind === 'player').slice(0, 4).map(({ hostile: _hostile, ...entry }) => entry)
  const visibleHostiles = visible.filter((entry) => entry.hostile).slice(0, 6).map(({ hostile: _hostile, ...entry }) => entry)
  const visibleItems = visible.filter((entry) => entry.kind === 'item').slice(0, 4).map(({ hostile: _hostile, ...entry }) => entry)
  const air = typeof bot.oxygenLevel === 'number' ? Number(bot.oxygenLevel) : undefined
  const inventorySnapshot = body.inventorySnapshot()
  const compactItem = (item: Observation['inventory'][number]): QuickStatusItem => {
    const remaining = item.durabilityMax != null && item.durabilityUsed != null
      ? Math.max(0, item.durabilityMax - item.durabilityUsed)
      : undefined
    return {
      name: item.name,
      count: item.count,
      slot: item.slot,
      durabilityUsed: item.durabilityUsed,
      durabilityMax: item.durabilityMax,
      durabilityRemaining: remaining
    }
  }
  const inventory = inventorySnapshot.inventory.map(compactItem)
  const equipment = Object.fromEntries(Object.entries(inventorySnapshot.equipment).map(([slot, item]) => [slot, item ? compactItem(item) : null]))
  let verticalClearanceUp = 0
  for (let dy = 1; dy <= 8; dy++) {
    const block = bot.blockAt(floor.offset(0, dy, 0))
    if (!block || (block.boundingBox !== 'empty' && block.name !== 'air')) break
    verticalClearanceUp++
  }
  const scaffoldItems = ['scaffolding', 'dirt', 'cobblestone', 'netherrack']
    .filter((name) => inventory.some((item) => item.name === name && item.count > 0))
  // public_strict forbids 1x1 towers: never hint pillar_up there (A03-8); without a pickaxe the climb is a hand staircase.
  const towersAllowed = body.options.profile?.allowOneByOneTowers !== false
  const canPillarUp = towersAllowed && verticalClearanceUp >= 2 && scaffoldItems.length > 0
  const hasPickaxe = inventory.some((item) => item.name.endsWith('_pickaxe'))
  const upwardOptions = [
    ...(canPillarUp ? ['navigation.pillar_up'] : []),
    'navigation.escape_to_surface',
    ...(hasPickaxe ? [] : ['navigation.hand_stair_up'])
  ]
  const alerts: string[] = []
  if (bot.health <= 8) alerts.push('low_health')
  if (bot.food <= 6) alerts.push('low_food')
  if (inWater && typeof air === 'number' && air <= 6) alerts.push('low_air')
  if (inLava) alerts.push('in_lava')
  if (onFire) alerts.push('on_fire')
  for (const item of inventory) {
    if (item.durabilityMax == null || item.durabilityRemaining == null) continue
    if (item.durabilityRemaining <= Math.max(3, Math.ceil(item.durabilityMax * 0.1))) {
      alerts.push(`low_durability:${item.name}:${item.durabilityRemaining}/${item.durabilityMax}`)
    }
  }
  if (visibleHostiles[0]?.distance != null && visibleHostiles[0].distance <= 8) alerts.push('hostile_nearby')
  else if (trackedHostiles[0]?.distance != null && trackedHostiles[0].distance <= 4.5) alerts.push('hostile_tracked_nearby')

  const timeOfDay = Number(bot.time.timeOfDay ?? 0)
  const timing = dayTiming(timeOfDay, Boolean(bot.isRaining), Number(bot.thunderState ?? 0))

  return {
    sampledAt,
    sessionInstanceId: body.connectionSessionId,
    stateRevision: body.stateRevision,
    dimension: String(bot.game.dimension ?? 'unknown'),
    position,
    velocity: v(bot.entity.velocity),
    health: bot.health,
    food: bot.food,
    air,
    onGround: bot.entity.onGround,
    onFire,
    inWater,
    eyeInWater,
    inLava,
    inWeb: Boolean((bot.entity as MfEntity).isInWeb),
    biome: body.biomeName(bot),
    weather: bot.isRaining ? 'rain' : 'clear',
    timeOfDay,
    blockLight: Math.max(0, Math.min(15, Number(feetBlock?.light ?? 0))),
    skyLight: Math.max(0, Math.min(15, Number(feetBlock?.skyLight ?? 0))),
    ...timing,
    lifeState: body.lifeState,
    justRespawned: sampledAt <= body.justRespawnedUntil,
    deathSequence: body.deathSequence,
    deathInventoryKept: body.deathInventoryKept(inventory, sampledAt),
    safeFoodCount: body.safeFoodCount(bot, inventory),
    poisoned: body.hasEffect(bot, effects, 'poison'),
    msSinceLastEat: body.lastEatAt === undefined ? undefined : sampledAt - body.lastEatAt,
    hasMeleeWeapon: inventory.some((item) => /_(?:sword|axe)$/.test(item.name)),
    enclosed: [[1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [1, 1, 0], [-1, 1, 0], [0, 1, 1], [0, 1, -1], [0, 2, 0]]
      .every(([dx, dy, dz]) => {
        const block = bot.blockAt(floor.offset(dx!, dy!, dz!))
        return block?.boundingBox === 'block' && !/(?:_door|fence_gate|trapdoor)$/.test(block.name)
      }),
    lastDeathAt: body.lastDeathAt,
    lastDeathPosition: body.lastDeathPosition,
    heldItem: bot.heldItem?.name ?? null,
    inventorySlotsUsed: inventory.length,
    inventory,
    equipment,
    activeAction: body.activeAction,
    localBlocks: { below, feet, head, above2, above3, above4 },
    mobility: { verticalClearanceUp, scaffoldItems, canPillarUp, upwardOptions },
    // C33: hidden hostiles that made a sound lately (internal; fairStatusView consumes and removes it).
    nearby: {
      visiblePlayers, visibleHostiles, trackedHostiles, visibleItems,
      ...(body.heardSounds.length ? { heardEntityIds: body.heardEntityIds(bot, trackedHostiles.filter((entry) => !visibleHostiles.some((seen) => seen.id === entry.id)).map((entry) => entry.id)) } : {})
    },
    alerts,
    recentEvents: body.compactRecentEvents(6)
  }
}

export function hasEffect(body: MineflayerBody, bot: Bot, effects: any[], name: string): boolean {
  const registry = bot.registry as JavaRegistry
  return effects.some((effect) => {
    const id = Number(effect?.id ?? effect?.type)
    const known = Number.isInteger(id) ? (registry.effects?.[id] ?? registry.effectsArray?.[id]) : undefined
    const raw = String(known?.name ?? effect?.name ?? '').replace(/^minecraft:/, '').replace(/[^a-z0-9]/gi, '').toLowerCase()
    return raw === name.replace(/[^a-z0-9]/gi, '').toLowerCase()
  })
}

export function safeFoodCount(body: MineflayerBody, bot: Bot, inventory: Array<{ name: string; count: number }>): number {
  const registry = bot.registry as JavaRegistry
  return inventory
    .filter((item) => Number(registry.foodsByName?.[item.name]?.foodPoints ?? 0) > 0 && !autoEatAvoided.test(item.name))
    .reduce((sum, item) => sum + item.count, 0)
}

export function deathInventoryKept(body: MineflayerBody, inventory: Array<{ name: string; count: number }>, sampledAt: number): boolean | undefined {
  if (body.deathSequence === 0 || body.lifeState !== 'alive') return undefined
  const cached = body.deathInventoryKeptCache
  if (cached?.deathSequence === body.deathSequence) return cached.kept
  // Inventory packets can arrive shortly after the respawn packet: only
  // freeze the answer once it is positive or the respawn window is over.
  const kept = inventoryKeptAfterDeath(body.lastDeathInventory, inventory)
  if (kept === true || sampledAt > body.justRespawnedUntil) body.deathInventoryKeptCache = { deathSequence: body.deathSequence, kept }
  return kept
}

export function inventorySnapshot(body: MineflayerBody): InventorySnapshot {
  const bot = body.requireBot()
  const snapshotItem = (item: any, slotOverride?: number): Observation['inventory'][number] => {
    const rawMax = item?.maxDurability ?? (bot.registry as JavaRegistry).items?.[item?.type]?.maxDurability
    const durabilityMax = Number(rawMax)
    return {
      name: String(item.name),
      count: Number(item.count),
      slot: slotOverride ?? Number(item.slot),
      durabilityUsed: typeof item.durabilityUsed === 'number' ? item.durabilityUsed : undefined,
      durabilityMax: Number.isInteger(durabilityMax) && durabilityMax > 0 ? durabilityMax : undefined,
      nbt: item.nbt,
      componentSummary: body.itemComponentSummary(bot, item)
    }
  }
  // While a non-player window is open, Mineflayer updates the mirrored player
  // inventory slots on currentWindow, while bot.inventory can remain stale
  // until that window closes. Expose the authoritative mirrored range but map
  // its window-local slots back to canonical player inventory slot numbers.
  const currentWindow = bot.currentWindow
  const inventory = currentWindow && currentWindow !== bot.inventory
    ? currentWindow.itemsRange(currentWindow.inventoryStart, currentWindow.inventoryEnd).map((item) => {
        const canonicalSlot = bot.inventory.inventoryStart + (Number(item.slot) - currentWindow.inventoryStart)
        return snapshotItem(item, canonicalSlot)
      })
    : bot.inventory.items().map((item) => snapshotItem(item))
  const equipment: Observation['equipment'] = {}
  const held = bot.heldItem
  if (held) equipment.mainhand = snapshotItem(held)
  const equipmentSlots: Array<[string, string]> = [['head', 'head'], ['torso', 'torso'], ['legs', 'legs'], ['feet', 'feet'], ['offhand', 'off-hand']]
  for (const [key, destination] of equipmentSlots) {
    try {
      const slot = bot.getEquipmentDestSlot(destination as any)
      const item = bot.inventory.slots[slot]
      equipment[key] = item ? snapshotItem(item) : null
    } catch { /* unsupported destination/version */ }
  }
  return { inventory, equipment }
}

export function potionAlias(body: MineflayerBody, bot: Bot, potionId: number): string | undefined {
  const version = String(bot.version ?? body.options.version ?? '')
  const potionAliases: Record<string, Record<number, string>> = {
    '26.1': {
      37: 'weakness',
      38: 'long_weakness'
    }
  }
  return potionAliases[version]?.[potionId]
}

export function itemComponentSummary(body: MineflayerBody, bot: Bot, item: any): Record<string, unknown> | undefined {
  const component = item?.componentMap?.get?.('potion_contents') ?? item?.components?.find?.((entry: any) => entry?.type === 'potion_contents')
  const potionId = Number(component?.data?.potionId)
  if (!Number.isInteger(potionId)) return undefined
  const potion = body.potionAlias(bot, potionId)
  return potion ? { potionId, potion } : { potionId }
}

export function itemMetadataSearchText(body: MineflayerBody, bot: Bot, item: any): string {
  const parts = [JSON.stringify(item?.nbt ?? {}), JSON.stringify(item?.components ?? [])]
  const summary = body.itemComponentSummary(bot, item)
  if (summary) parts.push(JSON.stringify(summary))
  return parts.join(' ').toLowerCase()
}

export function itemStateSignature(body: MineflayerBody, bot: Bot, item: any): string | null {
  if (!item) return null
  return JSON.stringify({
    name: item.name,
    nbt: item.nbt ?? null,
    componentSummary: body.itemComponentSummary(bot, item) ?? null,
    components: item.components ?? []
  })
}

export function registryNameSuggestions(body: MineflayerBody, query: string, names: string[], limit = 6): string[] {
  const normalize = (value: string): string => value.toLowerCase()
    .replace(/^minecraft:/, '')
    .replace(/^(?:raw|cooked)_/, '')
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
  const wanted = normalize(query)
  return names
    .map((name) => {
      const normalized = normalize(name)
      let score = 0
      if (normalized === wanted) score = 100
      else if (normalized.endsWith(wanted) || wanted.endsWith(normalized)) score = 70
      else if (normalized.includes(wanted) || wanted.includes(normalized)) score = 45
      else {
        const wantedParts = new Set(wanted.split('_').filter(Boolean))
        const overlap = normalized.split('_').filter((part) => wantedParts.has(part)).length
        score = overlap * 10
      }
      return { name, score }
    })
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .slice(0, limit)
    .map((entry) => entry.name)
}
