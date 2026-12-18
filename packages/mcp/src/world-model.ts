import type { BlockObservation, EntityObservation, Observation, Vec3, WorldEvent } from './contracts.js'

const vecKey = (dimension: string, p: Vec3): string => `${dimension}:${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`

export interface PointOfInterest {
  id: string
  type: string
  name?: string
  dimension: string
  position: Vec3
  confidence: number
  discoveredAt: number
  lastConfirmedAt: number
  metadata: Record<string, unknown>
}

export interface WorldModelOptions {
  maxKnownBlocks?: number
  maxKnownEntities?: number
  entityRetentionMs?: number
}

export class WorldModel {
  private latest?: Observation
  private readonly blocks = new Map<string, BlockObservation>()
  private readonly entities = new Map<number, EntityObservation>()
  private readonly events: WorldEvent[] = []
  private readonly seenEventIds = new Set<string>()
  private readonly pois = new Map<string, PointOfInterest>()
  private readonly dirtyPoiIds = new Set<string>()
  private readonly recentPoiIds: string[] = []
  private readonly recentPoiIdsByType = new Map<string, string[]>()
  private readonly poiInsertionOrder = new Map<string, number>()
  private nextPoiInsertionOrder = 0
  private readonly recentPoiIndexLimit = 512
  private readonly maxKnownBlocks: number
  private readonly maxKnownEntities: number
  private readonly entityRetentionMs: number

  constructor(options: WorldModelOptions = {}) {
    this.maxKnownBlocks = Math.max(1, options.maxKnownBlocks ?? 20_000)
    this.maxKnownEntities = Math.max(1, options.maxKnownEntities ?? 4_000)
    this.entityRetentionMs = Math.max(1_000, options.entityRetentionMs ?? 60_000)
  }

  ingestObservation(observation: Observation): void {
    this.latest = observation
    for (const block of observation.nearbyBlocks) {
      const blockKey = vecKey(observation.dimension, block.position)
      // Refresh insertion order so bounded eviction behaves like a small LRU cache.
      this.blocks.delete(blockKey)
      this.blocks.set(blockKey, block)
      const poiType = classifyPoiBlock(block.name)
      if (poiType) {
        const key = vecKey(observation.dimension, block.position)
        this.upsertPoi({
          id: `${poiType}:${key}`,
          type: poiType,
          name: block.name,
          dimension: observation.dimension,
          position: block.position,
          confidence: 1,
          discoveredAt: block.lastSeenAt,
          lastConfirmedAt: block.lastSeenAt,
          metadata: {}
        })
      }
    }
    this.inferHomeFromObservation(observation)
    for (const entity of observation.nearbyEntities) {
      this.entities.delete(entity.id)
      this.entities.set(entity.id, entity)
      if (entity.name === 'villager') {
        this.upsertPoi({
          id: `villager:${observation.dimension}:${entity.uuid ?? entity.id}`,
          type: 'villager',
          name: entity.name,
          dimension: observation.dimension,
          position: entity.position,
          confidence: 0.8,
          discoveredAt: entity.lastSeenAt,
          lastConfirmedAt: entity.lastSeenAt,
          metadata: { entityId: entity.id, uuid: entity.uuid }
        })
      }
    }
    this.pruneTransientState(observation.observedAt)
  }

  ingestEvents(events: WorldEvent[]): void {
    for (const event of events) {
      if (this.seenEventIds.has(event.id)) continue
      this.seenEventIds.add(event.id)
      this.events.push(event)
    }
    if (this.events.length > 10_000) this.events.splice(0, this.events.length - 10_000)
    if (this.seenEventIds.size > 20_000) {
      const removeCount = this.seenEventIds.size - 20_000
      let removed = 0
      for (const id of this.seenEventIds) {
        this.seenEventIds.delete(id)
        if (++removed >= removeCount) break
      }
    }
  }

  observation(): Observation | undefined {
    return this.latest
  }

  knownBlocks(): BlockObservation[] {
    return [...this.blocks.values()]
  }

  liveEntities(maxAgeMs = 10_000, now = Date.now()): EntityObservation[] {
    return [...this.entities.values()].filter((e) => now - e.lastSeenAt <= maxAgeMs)
  }

  recentEvents(limit = 100): WorldEvent[] {
    return this.events.slice(-Math.max(0, limit))
  }

  upsertPoi(poi: PointOfInterest, markDirty = true): void {
    const existing = this.pois.get(poi.id)
    if (!existing || poi.lastConfirmedAt >= existing.lastConfirmedAt) {
      if (!existing) this.poiInsertionOrder.set(poi.id, this.nextPoiInsertionOrder++)
      this.pois.set(poi.id, poi)
      this.updateRecentPoiIndex(this.recentPoiIds, poi.id)
      if (existing && existing.type !== poi.type) {
        const previousTypeIndex = this.recentPoiIdsByType.get(existing.type)
        if (previousTypeIndex) this.removeRecentPoiId(previousTypeIndex, poi.id)
      }
      const typeIndex = this.recentPoiIdsByType.get(poi.type) ?? []
      if (!this.recentPoiIdsByType.has(poi.type)) this.recentPoiIdsByType.set(poi.type, typeIndex)
      this.updateRecentPoiIndex(typeIndex, poi.id)
      if (markDirty) this.dirtyPoiIds.add(poi.id)
    }
  }

  drainDirtyPois(): PointOfInterest[] {
    const changed: PointOfInterest[] = []
    for (const id of this.dirtyPoiIds) {
      const poi = this.pois.get(id)
      if (poi) changed.push(poi)
    }
    this.dirtyPoiIds.clear()
    return changed
  }

  pointsOfInterest(type?: string, limit?: number): PointOfInterest[] {
    if (limit == null) {
      const all = [...this.pois.values()].sort((a, b) => b.lastConfirmedAt - a.lastConfirmedAt)
      return type ? all.filter((x) => x.type === type) : all
    }
    const max = Math.max(0, Math.floor(limit))
    if (max === 0) return []
    if (max <= this.recentPoiIndexLimit) {
      const ids = type ? (this.recentPoiIdsByType.get(type) ?? []) : this.recentPoiIds
      return ids.slice(0, max).map((id) => this.pois.get(id)).filter((poi): poi is PointOfInterest => Boolean(poi))
    }
    const all = [...this.pois.values()].filter((poi) => !type || poi.type === type)
    return all.sort((a, b) => b.lastConfirmedAt - a.lastConfirmedAt).slice(0, max)
  }

  summary(): Record<string, unknown> {
    const o = this.latest
    if (!o) return { connected: false }
    return {
      connected: true,
      observedAt: o.observedAt,
      sessionInstanceId: o.sessionInstanceId,
      stateRevision: o.stateRevision,
      dimension: o.dimension,
      position: o.position,
      health: o.health,
      food: o.food,
      biome: o.biome,
      timeOfDay: o.timeOfDay,
      blockLight: o.blockLight,
      skyLight: o.skyLight,
      dayPhase: o.dayPhase,
      isNight: o.isNight,
      canSleepNow: o.canSleepNow,
      nightPrepRecommended: o.nightPrepRecommended,
      ticksUntilNight: o.ticksUntilNight,
      realSecondsUntilNight: o.realSecondsUntilNight,
      ticksUntilDawn: o.ticksUntilDawn,
      lifeState: o.lifeState,
      justRespawned: o.justRespawned,
      deathSequence: o.deathSequence,
      lastDeathPosition: o.lastDeathPosition,
      activeAction: o.activeAction,
      inventorySlotsUsed: o.inventory.length,
      nearbyHostiles: o.nearbyEntities.filter((e) => e.hostile).length,
      nearbyEntities: o.nearbyEntities.length,
      nearbyBlocks: o.nearbyBlocks.length,
      knownPoiCount: this.pois.size
    }
  }

  private pruneTransientState(now: number): void {
    while (this.blocks.size > this.maxKnownBlocks) {
      const oldest = this.blocks.keys().next().value as string | undefined
      if (oldest == null) break
      this.blocks.delete(oldest)
    }
    const cutoff = now - this.entityRetentionMs
    for (const [id, entity] of this.entities) {
      if (entity.lastSeenAt < cutoff) this.entities.delete(id)
    }
    while (this.entities.size > this.maxKnownEntities) {
      const oldest = this.entities.keys().next().value as number | undefined
      if (oldest == null) break
      this.entities.delete(oldest)
    }
  }

  private updateRecentPoiIndex(ids: string[], id: string): void {
    this.removeRecentPoiId(ids, id)
    if (ids.length >= this.recentPoiIndexLimit && this.comparePoiIds(id, ids[ids.length - 1]!) >= 0) return
    let low = 0
    let high = ids.length
    while (low < high) {
      const mid = (low + high) >>> 1
      if (this.comparePoiIds(id, ids[mid]!) >= 0) low = mid + 1
      else high = mid
    }
    ids.splice(low, 0, id)
    if (ids.length > this.recentPoiIndexLimit) ids.pop()
  }

  private removeRecentPoiId(ids: string[], id: string): void {
    const index = ids.indexOf(id)
    if (index >= 0) ids.splice(index, 1)
  }

  private comparePoiIds(aId: string, bId: string): number {
    const a = this.pois.get(aId)!
    const b = this.pois.get(bId)!
    const byTime = b.lastConfirmedAt - a.lastConfirmedAt
    if (byTime !== 0) return byTime
    return (this.poiInsertionOrder.get(aId) ?? 0) - (this.poiInsertionOrder.get(bId) ?? 0)
  }

  private inferHomeFromObservation(observation: Observation): void {
    const beds = observation.nearbyBlocks.filter((block) => /_bed$/.test(block.name))
    if (!beds.length) return
    const storage = observation.nearbyBlocks.filter((block) => ['chest', 'trapped_chest', 'barrel'].includes(block.name))
    const crafting = observation.nearbyBlocks.filter((block) => block.name === 'crafting_table')
    const furnaces = observation.nearbyBlocks.filter((block) => ['furnace', 'blast_furnace', 'smoker'].includes(block.name))
    const doors = observation.nearbyBlocks.filter((block) => /_door$/.test(block.name))
    const near = (origin: Vec3, candidates: BlockObservation[], radius: number): BlockObservation | undefined => candidates
      .map((block) => ({ block, distance: Math.hypot(block.position.x - origin.x, block.position.y - origin.y, block.position.z - origin.z) }))
      .filter((entry) => entry.distance <= radius)
      .sort((a, b) => a.distance - b.distance)[0]?.block

    for (const bed of beds) {
      const nearbyStorage = near(bed.position, storage, 10)
      const nearbyCrafting = near(bed.position, crafting, 10)
      const nearbyFurnace = near(bed.position, furnaces, 10)
      if (!nearbyStorage || !nearbyCrafting || !nearbyFurnace) continue
      const entrance = near(bed.position, doors, 12)
      const confirmedAt = Math.max(bed.lastSeenAt, nearbyStorage.lastSeenAt, nearbyCrafting.lastSeenAt, nearbyFurnace.lastSeenAt)
      const bedKey = vecKey(observation.dimension, bed.position)
      this.upsertPoi({
        id: `home:${bedKey}`,
        type: 'home',
        name: 'inferred_home_base',
        dimension: observation.dimension,
        position: bed.position,
        confidence: entrance ? 1 : 0.9,
        discoveredAt: confirmedAt,
        lastConfirmedAt: confirmedAt,
        metadata: {
          inferredFrom: {
            bed: bed.position,
            storage: nearbyStorage.position,
            crafting: nearbyCrafting.position,
            furnace: nearbyFurnace.position
          },
          entranceKnown: Boolean(entrance)
        }
      })
      if (entrance) {
        this.upsertPoi({
          id: `home_entrance:${vecKey(observation.dimension, entrance.position)}`,
          type: 'home_entrance',
          name: entrance.name,
          dimension: observation.dimension,
          position: entrance.position,
          confidence: 1,
          discoveredAt: entrance.lastSeenAt,
          lastConfirmedAt: entrance.lastSeenAt,
          metadata: { homeId: `home:${bedKey}` }
        })
      }
    }
  }
}

function classifyPoiBlock(name: string): string | undefined {
  if (['chest', 'trapped_chest', 'barrel', 'ender_chest'].includes(name)) return 'storage'
  if (name === 'crafting_table') return 'crafting'
  if (['furnace', 'blast_furnace', 'smoker'].includes(name)) return 'furnace'
  if (/_bed$/.test(name)) return 'bed'
  if (/_door$/.test(name)) return 'door'
  if (name === 'enchanting_table') return 'enchanting'
  if (name.includes('anvil')) return 'anvil'
  if (name.endsWith('_bed')) return 'bed'
  if (name === 'brewing_stand') return 'brewing'
  if (name === 'nether_portal') return 'nether_portal'
  if (name === 'end_portal' || name === 'end_portal_frame') return 'end_portal'
  if (name === 'beacon') return 'beacon'
  return undefined
}

