import type {
  BlockObservation,
  BlockQuery,
  Body,
  ContainerObservation,
  EntityObservation,
  EntityQuery,
  Observation,
  PrimitiveAction,
  SkillResult,
  Vec3,
  VillagerObservation,
  WorldEvent
} from './contracts.js'
import type { DeathZoneStore } from './death-zones.js'
import type { ProtectionGuard } from './block-protection.js'
import { chatSafetyDenial, containsCoordinates, isSlashCommand } from './chat-safety.js'

export interface AgentPolicy {
  allowPvp: boolean
  allowChat: boolean
  allowCommands: boolean
  allowBlockBreaking: boolean
  allowBlockPlacement: boolean
  allowContainerTransfers: boolean
  allowTrading: boolean
  allowGenericGui: boolean
  allowCustomPayload: boolean
  allowedCustomPayloadChannels?: string[]
  maxCustomPayloadBytes: number
  protectedCenters: Array<{ center: Vec3; radius: number; dimension?: string }>
  /** public_strict: anti-cheat cautious primitives only (no elytra/vehicle autopilot/Hawkeye/parkour). */
  strict?: boolean
  /** Friend names (lower case); never attacked even with allowPvp. */
  friends?: string[]
  /** Ownership/permission based protection of other players' builds. */
  protection?: ProtectionGuard
  /** Short self-defense permits granted by the player-threat reflex. */
  selfDefense?: { allows(username: string): boolean }
}

export const defaultAgentPolicy: AgentPolicy = {
  allowPvp: false,
  allowChat: true,
  allowCommands: false,
  allowBlockBreaking: true,
  allowBlockPlacement: true,
  allowContainerTransfers: true,
  allowTrading: true,
  allowGenericGui: true,
  allowCustomPayload: false,
  maxCustomPayloadBytes: 64 * 1024,
  protectedCenters: []
}

/** Gorev 13: items whose use or placement is griefing on a public server (lava, fire, explosives). */
export const GRIEF_ITEMS = /^(?:lava_bucket|flint_and_steel|fire_charge|tnt|tnt_minecart|end_crystal|respawn_anchor)$/

/** The griefing item an action would use or place (undefined: none / not named). */
export function griefItemOf(action: PrimitiveAction): string | undefined {
  const item = 'item' in action && typeof (action as { item?: unknown }).item === 'string' ? String((action as { item: string }).item) : undefined
  if (!item) return undefined
  const bare = item.replace(/^minecraft:/, '')
  if (!GRIEF_ITEMS.test(bare)) return undefined
  return ['place', 'use', 'use_item_on_block', 'hold_use_at_block', 'use_item_on_entity_at', 'place_entity', 'equip', 'equip_match'].includes(action.type) ? bare : undefined
}

/** Actions that only move or look toward a position; protected centres do not refuse them (W4). */
const PROTECTED_MOVE_ACTIONS: ReadonlySet<string> = new Set(['goto', 'goto_parkour', 'drive_vehicle_to', 'look_at'])

export class PolicyBody implements Body {
  readonly id: string

  constructor(private readonly inner: Body, private readonly policy: AgentPolicy = defaultAgentPolicy) {
    this.id = `policy(${inner.id})`
  }

  connect(): Promise<void> { return this.inner.connect() }
  disconnect(): Promise<void> { return this.inner.disconnect() }
  observe(): Promise<Observation> { return this.inner.observe() }
  getEvents(after?: number): Promise<WorldEvent[]> { return this.inner.getEvents(after) }
  queryBlocks(query: BlockQuery): Promise<BlockObservation[]> { return this.inner.queryBlocks(query) }
  queryEntities(query: EntityQuery): Promise<EntityObservation[]> { return this.inner.queryEntities(query) }
  inspectContainer(position: Vec3): Promise<ContainerObservation> { return this.inner.inspectContainer(position) }
  inspectVillager(entityId: number): Promise<VillagerObservation> { return this.inner.inspectVillager(entityId) }
  cancelCurrentAction(reason?: string): Promise<void> { return this.inner.cancelCurrentAction(reason) }
  /** Gorev 11: guvenlik denetimi (blueprint zemin korumasi) sarmalayicidan gecebilsin; ic govdede yoksa null. */
  solidAt(position: Vec3): boolean | null { return this.inner.solidAt ? this.inner.solidAt(position) : null }
  /** Gorev 18 A.3-2: olum yeri hafizasi sarmalayicidan gecer. */
  get deathZones(): DeathZoneStore | undefined { return this.inner.deathZones }

  async executePrimitive(action: PrimitiveAction): Promise<SkillResult> {
    if (this.policy.strict && action.type === 'goto_parkour') {
      // Parkour jumps are an anti-cheat risk; walk the normal route instead.
      const { type: _type, ...rest } = action
      return this.executePrimitive({ ...rest, type: 'goto' })
    }
    const denied = await this.denialReason(action)
    if (denied) {
      const at = Date.now()
      const code = typeof denied === 'string' ? 'POLICY_DENIED' : denied.code
      const message = typeof denied === 'string' ? denied : denied.message
      return { ok: false, code, message, startedAt: at, endedAt: at, evidence: { action: action.type }, retryable: false }
    }
    if (action.type === 'goto_with_scaffold' && this.policy.protectedCenters.length > 0) {
      const dimension = (await this.inner.observe()).dimension
      const placementExclusions = this.policy.protectedCenters
        .filter((region) => !region.dimension || region.dimension === dimension)
        .map(({ center, radius }) => ({ center, radius }))
      if (placementExclusions.length > 0) return this.inner.executePrimitive({ ...action, placementExclusions })
    }
    return this.inner.executePrimitive(action)
  }

  private async denialReason(action: PrimitiveAction): Promise<string | { code: string; message: string } | null> {
    const strictDenied = await this.strictDenial(action)
    if (strictDenied) return strictDenied
    if (action.type === 'mine' && !this.policy.allowBlockBreaking) return 'Block breaking is disabled by policy'
    if (action.type === 'place' && !this.policy.allowBlockPlacement) return 'Block placement is disabled by policy'
    if (action.type === 'goto_with_scaffold' && !this.policy.allowBlockPlacement) return 'Scaffold placement is disabled by policy'
    if ((action.type === 'deposit' || action.type === 'withdraw') && !this.policy.allowContainerTransfers) return 'Container transfers are disabled by policy'
    if (action.type === 'trade' && !this.policy.allowTrading) return 'Villager trading is disabled by policy'
    if (['open_window_block', 'window_transfer_item', 'window_take_slot', 'window_button', 'window_click', 'close_window'].includes(action.type) && !this.policy.allowGenericGui) return 'Generic GUI interaction is disabled by policy'
    if (action.type === 'custom_payload') {
      if (!this.policy.allowCustomPayload) return 'Custom protocol payloads are disabled by policy'
      const channels = this.policy.allowedCustomPayloadChannels
      if (channels && channels.length > 0 && !channels.includes(action.channel)) return `Custom payload channel is not allowlisted: ${action.channel}`
      const estimatedBytes = Buffer.byteLength(action.dataBase64, 'base64')
      if (estimatedBytes > this.policy.maxCustomPayloadBytes) return `Custom payload exceeds policy limit (${estimatedBytes} > ${this.policy.maxCustomPayloadBytes} bytes)`
    }
    if (action.type === 'chat' || action.type === 'whisper') {
      // Account commands are refused on every profile; coordinates only on public servers.
      const safety = chatSafetyDenial(action.type === 'whisper' ? `/tell ${action.username} ${action.message}` : action.message, { strict: Boolean(this.policy.strict) })
      if (safety) return safety
    }
    if ((action.type === 'chat' || action.type === 'whisper') && !this.policy.allowChat) return 'Chat is disabled by policy'
    // Gorev 20 A3: judged on the cleaned text the server sees (a zero-width prefix does not hide a command).
    if (action.type === 'chat' && isSlashCommand(action.message) && !this.policy.allowCommands) return 'Slash commands are disabled by policy'

    const position = this.actionPosition(action)
    // W4: a protected centre refuses digging, placing and interacting; walking or looking at it is allowed.
    // Old behaviour (every targeted action refused): MCMATE_PROTECT_MOVE_LEGACY=1.
    const onlyMoves = PROTECTED_MOVE_ACTIONS.has(action.type) && process.env.MCMATE_PROTECT_MOVE_LEGACY !== '1'
    if (position && !onlyMoves && this.policy.protectedCenters.length > 0) {
      const dimension = (await this.inner.observe()).dimension
      if (this.isProtected(position, dimension)) return 'Target position is inside a protected policy region'
    }

    if (action.type === 'attack' || action.type === 'ranged_attack') {
      const entities = await this.inner.queryEntities({ radius: 128, limit: 512 })
      const target = entities.find((e) => e.id === action.entityId)
      if (target?.kind === 'player') {
        const name = String(target.name ?? '')
        if ((this.policy.friends ?? []).includes(name.toLowerCase())) return { code: 'PROTECTED_ENTITY', message: `${name} is a friend; never attack friends` }
        if (!this.policy.allowPvp && !this.policy.selfDefense?.allows(name)) {
          return { code: 'POLICY_DENIED', message: `PvP is disabled by policy. Attacking ${name} is only possible as self-defense, which the escape reflex decides (after ${name} hit us and running away failed)` }
        }
      } else if (target && this.policy.protection?.enabled) {
        const dimension = (await this.inner.observe()).dimension
        const decision = this.policy.protection.canAttackEntity(dimension, { name: target.name, kind: target.kind, position: target.position })
        if (!decision.allowed) return { code: decision.code ?? 'PROTECTED_ENTITY', message: decision.reason }
      }
    }
    return null
  }

  private async strictDenial(action: PrimitiveAction): Promise<{ code: string; message: string } | null> {
    if (this.policy.strict) {
      const off: Partial<Record<PrimitiveAction['type'], string>> = {
        elytra_fly_to: 'Elytra autopilot (EAFE) is disabled on the public server profile',
        drive_vehicle_to: 'Synthetic vehicle steering is disabled on the public server profile',
        ranged_attack: 'Hawkeye aim assistance is disabled on the public server profile',
        custom_payload: 'Custom protocol payloads are disabled on the public server profile'
      }
      const reason = off[action.type]
      if (reason) return { code: 'STRICT_PROFILE_DENIED', message: reason }
      if (action.type === 'set_control' && action.control === 'sprint' && action.state) {
        return { code: 'STRICT_PROFILE_DENIED', message: 'Manual sprinting is disabled on the public server profile (sprint is only used while escaping)' }
      }
      // Gorev 13: griefing items are never used on the public server (lava, fire, explosives), whatever the plan says.
      // The target server has no land claims, so nothing stops these server-side. Old behaviour: MCAI_GRIEF_ESYA=0.
      const griefItem = griefItemOf(action)
      if (griefItem && process.env.MCAI_GRIEF_ESYA !== '0') {
        return { code: 'GRIEF_ITEM_DENIED', message: `${griefItem} is never used on the public server profile (lava, fire and explosives count as griefing)` }
      }
      // A06-11: signs and books are public like chat; coordinates never go there either.
      const publicText = action.type === 'update_sign' ? action.text : action.type === 'write_book' ? action.pages.join('\n') : undefined
      if (publicText !== undefined && containsCoordinates(publicText)) {
        return { code: 'CHAT_COORDINATES_BLOCKED', message: 'Coordinates are never written on signs or in books on this server (bases can be raided); report positions only to Discord' }
      }
    }
    const protection = this.policy.protection
    if (protection?.enabled && action.type === 'update_sign') {
      const dimension = (await this.inner.observe()).dimension
      const decision = protection.canEdit(dimension, action.position, 'sign')
      if (!decision.allowed) return { code: decision.code ?? 'PROTECTED_BLOCK', message: decision.reason }
    }
    return null
  }

  private actionPosition(action: PrimitiveAction): Vec3 | undefined {
    switch (action.type) {
      case 'goto': case 'goto_parkour': case 'goto_with_scaffold': case 'drive_vehicle_to':
      case 'mine': case 'place': case 'interact_block': case 'sleep': case 'look_at': case 'use_item_on_block': case 'hold_use_at_block': case 'update_sign': case 'open_window_block': return action.position
      case 'place_entity': return action.reference
      case 'brew_step': return action.stand
      case 'deposit': case 'withdraw': return action.container
      case 'enchant': return action.table
      case 'anvil_combine': return action.anvil
      default: return undefined
    }
  }

  private isProtected(position: Vec3, dimension: string): boolean {
    return this.policy.protectedCenters.some(({ center, radius, dimension: protectedDimension }) =>
      (!protectedDimension || protectedDimension === dimension) &&
      Math.hypot(position.x - center.x, position.y - center.y, position.z - center.z) <= radius
    )
  }
}

