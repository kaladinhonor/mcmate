// Type-only adapters for mineflayer members that its typings omit or type too loosely.
// Use casts (`bot as MfBot`), never helper functions, so the emitted JS stays unchanged.
import type { Bot } from 'mineflayer'
import type { Entity } from 'prismarine-entity'
import type { RegistryPc } from 'prismarine-registry'

export interface MfEffect {
  id?: number
  type?: number
  name?: string
  amplifier?: number
  duration?: number
}

export type MfEntity = Entity & {
  isInWater?: boolean
  isInLava?: boolean
  isInWeb?: boolean
  effects?: Record<string, MfEffect>
}

export interface MfBossBar {
  title?: unknown
  health?: number
  color?: unknown
  dividers?: unknown
  shouldDarkenScreen?: boolean
  [key: string]: unknown
}

export type MfBot = Bot & {
  vehicle?: MfEntity | null
  bossBars?: Record<string, MfBossBar>
  canSeeEntity?: (entity: Entity) => boolean
  entity: MfEntity
  game: Bot['game'] & { minY?: number }
}

/** The project targets Java edition only; the Registry union also has a Bedrock arm. */
export type JavaRegistry = RegistryPc

/** Raw protocol packet from `bot._client`; protocol packets are untyped. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RawPacket = Record<string, any>
