// Public option/status types of MineflayerBody.
// Split out of mineflayer-body.ts (Gorev 16 B); MineflayerBody keeps thin forwarding methods.
import type { Bot } from 'mineflayer'
import type { ServerProfile } from '../server-profile.js'
import type { ProtectionGuard } from '../block-protection.js'
import type { Observation, PerceptionMode, Vec3 } from '../contracts.js'

export interface MineflayerBodyOptions {
  host: string
  port?: number
  username: string
  auth?: 'offline' | 'microsoft'
  version?: string
  profilesFolder?: string
  perceptionMode?: PerceptionMode
  observationRadius?: number
  maxObservedBlocks?: number
  /** Server profile (strict = anti-cheat cautious input + protection). */
  profile?: ServerProfile
  protection?: ProtectionGuard
  /** Self-defense permits granted by the player-threat reflex. */
  selfDefense?: { allows(username: string): boolean }
  /** Show the Microsoft device code on stderr instead of failing with AUTH_REQUIRED. */
  authInteractive?: boolean
  /** Lower-case profile names the bot must never log in with (Microsoft auth). */
  forbiddenAccounts?: string[]
  /** AuthMe-style /register + /login by code (password file, never shown to the model). */
  serverLoginPasswordFile?: string
  /** Called once per created bot (every connect/reconnect), before login packets flow (setback guard). */
  onBotCreated?: (bot: Bot) => void
}

export interface DisconnectInfo {
  at: number
  kickReason?: unknown
  endReason?: string
  error?: string
}

export interface PlayerAttackInfo {
  username: string
  attackerId: number
  health: number
  distance: number
  at: number
}

export interface QuickStatusEntity {
  id: number
  name: string
  kind: 'player' | 'mob' | 'animal' | 'item' | 'other'
  distance: number
  position: Vec3
  primed?: boolean
}

export interface QuickStatusItem {
  name: string
  count: number
  slot: number
  durabilityUsed?: number
  durabilityMax?: number
  durabilityRemaining?: number
}

export interface QuickStatus {
  sampledAt: number
  sessionInstanceId: string
  stateRevision: number
  dimension: string
  position: Vec3
  velocity: Vec3
  health: number
  food: number
  air?: number
  onGround: boolean
  onFire: boolean
  inWater: boolean
  eyeInWater?: boolean
  inLava: boolean
  inWeb: boolean
  biome?: string
  weather: 'rain' | 'clear'
  timeOfDay: number
  blockLight: number
  skyLight: number
  dayPhase: 'day' | 'dusk' | 'night' | 'dawn'
  isNight: boolean
  canSleepNow: boolean
  nightPrepRecommended: boolean
  ticksUntilNight: number
  realSecondsUntilNight: number
  ticksUntilDawn: number
  lifeState: 'connecting' | 'alive' | 'respawning'
  justRespawned: boolean
  deathSequence: number
  /** After a death: true when the carried inventory survived (keepInventory), so there are no drops to recover. */
  deathInventoryKept?: boolean
  /** Carried food the automatic eat would choose (excludes harmful/precious items). */
  safeFoodCount: number
  /** Poison effect active (Gorev 7: emergency eating starts at health 10). */
  poisoned?: boolean
  /** Milliseconds since the last confirmed eat this session (undefined: none yet). */
  msSinceLastEat?: number
  /** Carries a sword or axe (the melee attack primitive equips the best one). */
  hasMeleeWeapon?: boolean
  /** Solid collision blocks on all four sides at feet and head height and directly above the head. */
  enclosed?: boolean
  lastDeathAt?: number
  lastDeathPosition?: Vec3
  heldItem: string | null
  inventorySlotsUsed: number
  inventory: QuickStatusItem[]
  equipment: Record<string, QuickStatusItem | null>
  activeAction: Observation['activeAction']
  localBlocks: { below?: string; feet?: string; head?: string; above2?: string; above3?: string; above4?: string }
  mobility: {
    verticalClearanceUp: number
    scaffoldItems: string[]
    canPillarUp: boolean
    upwardOptions: string[]
  }
  nearby: {
    visiblePlayers: QuickStatusEntity[]
    visibleHostiles: QuickStatusEntity[]
    trackedHostiles: QuickStatusEntity[]
    visibleItems: QuickStatusEntity[]
    /** C33 (internal): ids of hidden tracked hostiles heard lately; removed by fairStatusView before the model. */
    heardEntityIds?: number[]
  }
  alerts: string[]
  recentEvents: string[]
}

export interface InventorySnapshot {
  inventory: Observation['inventory']
  equipment: Observation['equipment']
}
