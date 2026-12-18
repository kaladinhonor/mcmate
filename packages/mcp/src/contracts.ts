import { z } from 'zod'
import type { DeathZoneStore } from './death-zones.js'

export const Vec3Schema = z.object({ x: z.number(), y: z.number(), z: z.number() })
export type Vec3 = z.infer<typeof Vec3Schema>

export const PerceptionModeSchema = z.enum(['human_equivalent', 'omniscient_client'])
export type PerceptionMode = z.infer<typeof PerceptionModeSchema>

export const BlockObservationSchema = z.object({
  name: z.string(),
  position: Vec3Schema,
  distance: z.number().nonnegative(),
  stateId: z.number().int().optional(),
  properties: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
  hardness: z.number().nullable().optional(),
  collision: z.boolean().optional(),
  harvestTools: z.array(z.string()).default([]),
  exposedFaces: z.array(z.enum(['up', 'down', 'north', 'south', 'east', 'west'])).default([]),
  visible: z.boolean(),
  discovered: z.boolean(),
  reachable: z.boolean().optional(),
  lastSeenAt: z.number().int()
})
export type BlockObservation = z.infer<typeof BlockObservationSchema>

export const EntityObservationSchema = z.object({
  id: z.number().int(),
  uuid: z.string().optional(),
  name: z.string(),
  kind: z.enum(['player', 'mob', 'animal', 'projectile', 'item', 'vehicle', 'other']),
  position: Vec3Schema,
  velocity: Vec3Schema.optional(),
  distance: z.number().nonnegative(),
  health: z.number().nullable().optional(),
  hostile: z.boolean().default(false),
  visible: z.boolean(),
  metadata: z.record(z.string(), z.unknown()).default({}),
  lastSeenAt: z.number().int()
})
export type EntityObservation = z.infer<typeof EntityObservationSchema>

export const InventoryItemSchema = z.object({
  name: z.string(),
  count: z.number().int().nonnegative(),
  slot: z.number().int(),
  durabilityUsed: z.number().int().nonnegative().optional(),
  durabilityMax: z.number().int().positive().optional(),
  nbt: z.unknown().optional(),
  componentSummary: z.record(z.string(), z.unknown()).optional()
})
export type InventoryItem = z.infer<typeof InventoryItemSchema>

export const WindowObservationSchema = z.object({
  id: z.number().int(),
  type: z.union([z.string(), z.number()]),
  title: z.string(),
  inventoryStart: z.number().int(),
  inventoryEnd: z.number().int(),
  hotbarStart: z.number().int(),
  craftingResultSlot: z.number().int(),
  selectedItem: InventoryItemSchema.nullable(),
  slots: z.array(InventoryItemSchema.nullable())
})

export interface ContainerObservation {
  position: Vec3
  dimension: string
  kind: string
  title?: string
  items: InventoryItem[]
  observedAt: number
}

export interface VillagerTradeObservation {
  index: number
  firstInput?: { name: string; count: number }
  secondInput?: { name: string; count: number }
  output?: { name: string; count: number }
  price?: number
  disabled: boolean
  uses?: number
  maxUses?: number
}

export interface VillagerObservation {
  entityId: number
  trades: VillagerTradeObservation[]
  observedAt: number
}

export const ObservationSchema = z.object({
  observedAt: z.number().int(),
  sessionInstanceId: z.string().optional(),
  stateRevision: z.number().int().nonnegative().optional(),
  dimension: z.string(),
  position: Vec3Schema,
  velocity: Vec3Schema,
  yaw: z.number(),
  pitch: z.number(),
  onGround: z.boolean(),
  health: z.number(),
  absorption: z.number().default(0),
  onFire: z.boolean().optional(),
  food: z.number(),
  saturation: z.number().optional(),
  air: z.number().optional(),
  inWater: z.boolean().optional(),
  inLava: z.boolean().optional(),
  inWeb: z.boolean().optional(),
  experience: z.object({ level: z.number().int().nonnegative(), points: z.number().nonnegative(), progress: z.number().min(0).max(1) }).optional(),
  gameMode: z.string().optional(),
  sleeping: z.boolean().optional(),
  vehicle: z.object({ id: z.number().int(), name: z.string(), position: Vec3Schema }).nullable().optional(),
  bossBars: z.array(z.object({ title: z.string(), health: z.number().min(0).max(1) })).default([]),
  scoreboards: z.array(z.object({ name: z.string(), title: z.string(), items: z.array(z.object({ name: z.string(), score: z.number() })) })).default([]),
  onlinePlayers: z.array(z.object({ username: z.string(), uuid: z.string(), gamemode: z.number(), ping: z.number() })).default([]),
  tablist: z.object({ header: z.string(), footer: z.string() }).optional(),
  openWindow: WindowObservationSchema.nullable().default(null),
  biome: z.string().optional(),
  weather: z.string().optional(),
  timeOfDay: z.number().optional(),
  blockLight: z.number().int().min(0).max(15).optional(),
  skyLight: z.number().int().min(0).max(15).optional(),
  dayPhase: z.enum(['day', 'dusk', 'night', 'dawn']).optional(),
  isNight: z.boolean().optional(),
  canSleepNow: z.boolean().optional(),
  nightPrepRecommended: z.boolean().optional(),
  ticksUntilNight: z.number().nonnegative().optional(),
  realSecondsUntilNight: z.number().nonnegative().optional(),
  ticksUntilDawn: z.number().nonnegative().optional(),
  inventory: z.array(InventoryItemSchema),
  equipment: z.record(z.string(), InventoryItemSchema.nullable()),
  effects: z.array(z.object({ name: z.string(), amplifier: z.number().int(), expiresAt: z.number().int().optional() })),
  nearbyBlocks: z.array(BlockObservationSchema),
  nearbyEntities: z.array(EntityObservationSchema),
  lifeState: z.enum(['connecting', 'alive', 'respawning']).optional(),
  justRespawned: z.boolean().optional(),
  deathSequence: z.number().int().nonnegative().optional(),
  lastDeathAt: z.number().int().optional(),
  lastDeathPosition: Vec3Schema.optional(),
  activeAction: z.object({ id: z.string(), skillId: z.string(), startedAt: z.number().int(), progress: z.number().min(0).max(1).optional() }).nullable(),
  recentEvents: z.array(z.string()).default([])
})
export type Observation = z.infer<typeof ObservationSchema>

export const WorldEventSchema = z.object({
  id: z.string(),
  type: z.string(),
  at: z.number().int(),
  dimension: z.string().optional(),
  position: Vec3Schema.optional(),
  subject: z.string().optional(),
  payload: z.record(z.string(), z.unknown()).default({})
})
export type WorldEvent = z.infer<typeof WorldEventSchema>

export const SkillResultSchema = z.object({
  ok: z.boolean(),
  code: z.string(),
  message: z.string(),
  startedAt: z.number().int(),
  endedAt: z.number().int(),
  evidence: z.record(z.string(), z.unknown()).default({}),
  retryable: z.boolean().default(false)
})
export type SkillResult = z.infer<typeof SkillResultSchema>

export interface Body {
  readonly id: string
  connect(): Promise<void>
  disconnect(): Promise<void>
  observe(): Promise<Observation>
  getEvents(after?: number): Promise<WorldEvent[]>
  queryBlocks(query: BlockQuery): Promise<BlockObservation[]>
  queryEntities(query: EntityQuery): Promise<EntityObservation[]>
  inspectContainer(position: Vec3): Promise<ContainerObservation>
  inspectVillager(entityId: number): Promise<VillagerObservation>
  executePrimitive(action: PrimitiveAction): Promise<SkillResult>
  cancelCurrentAction(reason?: string): Promise<void>
  /**
   * Gorev 11: guvenlik denetimleri icin istemci dunyasindan dogrudan (algi kipinden bagimsiz) "bu hucrede carpismali
   * kati blok var mi". Yuklenmemis hucre: null. Model/algi ciktisi degildir; yalniz beceri ici korumalar kullanir.
   */
  solidAt?(position: Vec3): boolean | null
  /** Gorev 18 A.3-2: olum yeri hafizasi (kaynak hedef seciminde yakin-olum bolgesi atlanir). */
  readonly deathZones?: DeathZoneStore
}

export interface BlockQuery {
  names?: string[]
  radius?: number
  center?: Vec3
  visibleOnly?: boolean
  discoveredOnly?: boolean
  limit?: number
}

export interface EntityQuery {
  names?: string[]
  kinds?: EntityObservation['kind'][]
  radius?: number
  visibleOnly?: boolean
  hostileOnly?: boolean
  /** Also return unseen hostiles within this many blocks (a player hears mobs behind walls or behind them). */
  heardRadius?: number
  limit?: number
}

export type PrimitiveAction =
  | { type: 'goto'; position: Vec3; tolerance?: number; timeoutMs?: number; xzOnly?: boolean }
  | { type: 'flee'; from: Vec3[]; distance?: number; timeoutMs?: number }
  | { type: 'swim_up'; timeoutMs?: number }
  | { type: 'escape_lava'; timeoutMs?: number }
  | { type: 'breathe'; timeoutMs?: number; radius?: number }
  | { type: 'approach_item'; position: Vec3; timeoutMs?: number }
  | { type: 'goto_parkour'; position: Vec3; tolerance?: number; timeoutMs?: number }
  | { type: 'goto_with_scaffold'; position: Vec3; tolerance?: number; timeoutMs?: number; scaffoldItems?: string[]; placementExclusions?: Array<{ center: Vec3; radius: number }> }
  | { type: 'mine'; position: Vec3; collectDrops?: boolean }
  | { type: 'place'; item: string; position: Vec3; face?: string }
  | { type: 'equip'; item: string; destination?: string }
  | { type: 'equip_match'; item: string; nbtContains?: string; destination?: string }
  | { type: 'use'; item?: string; target?: Vec3 }
  | { type: 'use_item_on_block'; position: Vec3; item?: string; face?: Vec3; cursor?: Vec3 }
  | { type: 'hold_use_at_block'; position: Vec3; item: string; durationMs: number }
  | { type: 'use_item_on_entity_at'; entityId: number; position: Vec3; item?: string }
  | { type: 'place_entity'; item: string; reference: Vec3; face: Vec3 }
  | { type: 'update_sign'; position: Vec3; text: string; back?: boolean }
  | { type: 'write_book'; item: string; pages: string[] }
  | { type: 'attack'; entityId: number }
  | { type: 'ranged_attack'; entityId: number; weapon: 'bow' | 'crossbow' | 'trident' }
  | { type: 'craft'; item: string; count: number; approachTable?: boolean }
  | { type: 'smelt'; item: string; count: number; fuel?: string; furnace?: Vec3; waitMs?: number; collectOnly?: boolean }
  | { type: 'brew_step'; stand: Vec3; ingredient: string; bottles?: number; timeoutMs?: number; collectOnly?: boolean }
  | { type: 'deposit'; container: Vec3; item: string; count?: number }
  | { type: 'withdraw'; container: Vec3; item: string; count: number }
  | { type: 'consume'; item?: string }
  | { type: 'interact_block'; position: Vec3 }
  | { type: 'interact_entity'; entityId: number }
  | { type: 'toss'; item: string; count: number }
  | { type: 'fish'; timeoutMs?: number }
  | { type: 'sleep'; position: Vec3 }
  | { type: 'wake' }
  | { type: 'respawn' }
  | { type: 'mount'; entityId: number }
  | { type: 'dismount' }
  | { type: 'move_vehicle'; left: number; forward: number; durationMs: number }
  | { type: 'drive_vehicle_to'; position: Vec3; tolerance?: number; timeoutMs?: number }
  | { type: 'tame_entity'; entityId: number; item?: string; maxAttempts?: number; attemptDelayMs?: number }
  | { type: 'set_control'; control: 'forward' | 'back' | 'left' | 'right' | 'jump' | 'sprint' | 'sneak'; state: boolean }
  | { type: 'elytra_fly_to'; x: number; z: number; mode?: 'FAST' | 'MED' | 'LOW'; cruiseAlt?: number; timeoutMs?: number }
  | { type: 'trade'; entityId: number; tradeIndex: number; times: number }
  | { type: 'enchant'; table: Vec3; item: string; choice: 0 | 1 | 2 }
  | { type: 'anvil_combine'; anvil: Vec3; firstItem: string; secondItem: string; rename?: string }
  | { type: 'look_at'; position: Vec3 }
  | { type: 'whisper'; username: string; message: string }
  | { type: 'open_window_block'; position: Vec3 }
  | { type: 'window_transfer_item'; item: string; destSlot: number; count: number }
  | { type: 'window_take_slot'; slot: number }
  | { type: 'window_button'; button: number }
  | { type: 'window_click'; slot: number; mouseButton: 0 | 1 | 2; mode: number }
  | { type: 'close_window' }
  | { type: 'chat'; message: string }
  | { type: 'custom_payload'; channel: string; dataBase64: string }
  | { type: 'wait'; ms: number }

