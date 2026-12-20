import type { Bot } from 'mineflayer'
import { Vec3 as McVec3 } from 'vec3'
import { randomUUID } from 'node:crypto'
import { holdBlocksSwimJump, setbackHoldView } from './setback-storm.js'
import { MeleeController } from './melee-controller.js'
import type { StrictGuardHandle } from './strict-guards.js'
import { SprintWindow } from './human-limits.js'
import { maskSecrets } from './secrets.js'
import type { BlockObservation, BlockQuery, Body, ContainerObservation, EntityObservation, EntityQuery, Observation, PerceptionMode, PrimitiveAction, SkillResult, Vec3, VillagerObservation, WorldEvent } from './contracts.js'
import type { MineflayerBodyOptions, DisconnectInfo, PlayerAttackInfo, QuickStatus, InventorySnapshot } from './body/types.js'
import { now, liquidCost, Movements, type RecipeBookEntry } from './body/shared.js'
import * as eventsImpl from './body/events.js'
import * as connectionImpl from './body/connection.js'
import * as statusImpl from './body/status.js'
import * as perceptionImpl from './body/perception.js'
import * as visibilityImpl from './body/visibility.js'
import * as navigationImpl from './body/navigation.js'
import * as primitivesImpl from './body/primitives.js'
import * as primitivesMovementImpl from './body/primitives-movement.js'
import * as primitivesCraftingImpl from './body/primitives-crafting.js'
import * as primitivesWorldImpl from './body/primitives-world.js'
import * as primitivesTradeImpl from './body/primitives-trade.js'
import { DeathZoneStore } from './death-zones.js'

export type { MineflayerBodyOptions, DisconnectInfo, PlayerAttackInfo, QuickStatusEntity, QuickStatusItem, QuickStatus, InventorySnapshot } from './body/types.js'
export { normalizeEquipDestination, furnaceBurnTicks, furnaceFuelRank, entityInLineOfSight, isAirName, viewDistanceChunks, verifiedSenderName } from './body/shared.js'

export class MineflayerBody implements Body {
  readonly id = 'mineflayer'
  bot?: Bot
  eventBuffer: WorldEvent[] = []
  eventBufferStart = 0
  eventCounter = 0
  readonly eventSessionId = randomUUID()
  connectionSessionId = randomUUID()
  stateRevision = 0
  readonly recipeBook = new Map<number, RecipeBookEntry>()
  // Block cells the player has actually seen (key -> time). Only those may be
  // walked around to when a later mine finds them hidden behind a corner.
  readonly seenBlocks = new Map<string, number>()
  pendingFish?: { castAt: number; beforeTotalItems: number; beforeDurability: number; settled?: 'caught' | Error; bobberId?: number; bobberPosition?: McVec3 }
  melee?: MeleeController
  readonly perceptionMode: PerceptionMode
  readonly observationRadius: number
  readonly maxObservedBlocks: number
  activeAction: Observation['activeAction'] = null
  actionController?: AbortController
  activeFlight?: { stop: (reason?: string) => unknown }
  /** Mobs in their death animation stay tracked for ~1s; they are not threats. */
  readonly dyingEntityIds = new Set<number>()
  /** C33: recent sounds the client heard (bounded ring, body/events.ts). */
  readonly heardSounds: Array<{ at: number; x?: number; y?: number; z?: number; entityId?: number }> = []
  flightTarget?: { x: number; z: number }
  flightChatRestore?: () => void

  endFlight(): void {
    this.activeFlight = undefined
    this.flightTarget = undefined
    this.flightChatRestore?.()
    this.flightChatRestore = undefined
  }
  readonly blockCandidateCache = new Map<string, McVec3[]>()
  readonly blockCandidateCacheLimit = 32
  nonDestructiveMovementProfile?: InstanceType<typeof Movements>
  breakSafetyMovementProfile?: InstanceType<typeof Movements>
  cachedRegistrySnapshot?: { version: string; blocks: string[]; items: string[]; entities: string[] }
  lifeState: 'connecting' | 'alive' | 'respawning' = 'connecting'
  /** The real `spawn` of the current connection (set in body/events.ts, cleared when the connection ends or is reset). /status `connected` needs it. */
  hasSpawned = false
  deathSequence = 0
  lastEatAt?: number
  lastDeathAt?: number
  lastDeathPosition?: Vec3
  /** Gorev 18 A.3-2: olum yeri hafizasi (MCAI_DEATH_ZONES=0 filtreyi kapatir). */
  readonly deathZones = new DeathZoneStore()
  justRespawnedUntil = 0
  lastAliveInventorySnapshot: Array<{ name: string; count: number; slot: number }> = []
  lastDeathInventory: Array<{ name: string; count: number }> = []
  deathInventoryKeptCache: { deathSequence: number; kept: boolean | undefined } | undefined
  lastAliveMainhand: { name: string; count: number } | null = null
  lastAliveWorn: Array<{ name: string; count: number; slot: number }> = []
  readonly lifecycleListeners = new Set<(event: { type: 'death' | 'respawn' | 'disconnect'; deathSequence: number }) => void>()
  readonly playerAttackListeners = new Set<(info: PlayerAttackInfo) => void>()
  strictGuards?: StrictGuardHandle
  readonly sprintWindow = new SprintWindow()
  lastDisconnect?: DisconnectInfo
  connectedAt?: number
  /** Set by the MCP when it stops reconnecting (e.g. stopped_duplicate_login). */
  connectionState = 'connecting'
  /** Görev 43: proxy join queue of the current connection (body/vanilla-client.ts). */
  serverQueue?: import('./body/vanilla-client.js').QueueTracker
  densityIds?: { bot: Bot; ids: number[] }
  readonly eventListeners = new Set<(event: WorldEvent) => void>()
  /** Login silence (public_strict): no movement/chat/commands until this time. */
  quietUntil = 0
  /** Last damage source seen on the player (death cause for notifications). */
  lastHurtBy?: { name: string; player: boolean; at: number }
  lastHurtAt = 0

  constructor(readonly options: MineflayerBodyOptions) {
    this.perceptionMode = options.perceptionMode ?? 'human_equivalent'
    this.observationRadius = options.observationRadius ?? 8
    this.maxObservedBlocks = options.maxObservedBlocks ?? 512
  }

  connect(): Promise<void> {
    return connectionImpl.connect(this)
  }

  /** Record a supervisor-facing event (connection state, reflex outcomes, permissions). */
  emitSystemEvent(type: string, subject?: string, payload: Record<string, unknown> = {}): void {
    this.pushEvent(type, subject ? maskSecrets(subject) : subject, undefined, payload)
  }

  /** Why the last connection ended (kick reason is the raw chat component). */
  lastDisconnectInfo(): DisconnectInfo | undefined {
    return this.lastDisconnect
  }

  connectedSince(): number | undefined {
    return this.bot ? this.connectedAt : undefined
  }

  setConnectionState(state: string): void {
    this.connectionState = state
  }

  /** Primitive currently controlling the body (log context), if any. */
  currentPrimitive(): string | undefined {
    return this.activeAction?.skillId
  }

  getConnectionState(): string {
    // `this.bot` is set before the login completes; only a spawned session counts.
    if (this.bot && this.connectionState === 'connected') return 'connected'
    return this.bot && !this.connectionState.startsWith('stopped') && this.connectionState !== 'reconnecting' ? 'connecting' : this.connectionState
  }

  /** Allow sprinting for a short escape (strict profile only sprints while escaping). */
  openSprintWindow(ms: number): void {
    this.sprintWindow.open(ms)
  }

  /** Every recorded world event (death, kicks, chat, joins...) as it happens. */
  onEvent(listener: (event: WorldEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => { this.eventListeners.delete(listener) }
  }

  /** Remaining login silence (public_strict), 0 when over. */
  loginQuietRemainingMs(): number {
    return Math.max(0, this.quietUntil - Date.now())
  }

  /** Gorev 10: end the login silence early (spawned in water, low air; login-quiet.ts). True if it was active. */
  breakLoginQuiet(reason: string): boolean {
    if (this.quietUntil <= Date.now()) return false
    this.quietUntil = 0
    this.pushEvent('login_quiet_broken', 'self', undefined, { reason })
    return true
  }

  /** Time of the last damage taken (0 = none this session). */
  lastDamageAt(): number {
    return this.lastHurtAt
  }

  /** Gorev 7 E1 combat tag: last damage with a known attacker (player, mob or projectile). */
  lastAttacker(): { name: string; player: boolean; at: number } | undefined {
    return this.lastHurtBy ? { ...this.lastHurtBy } : undefined
  }

  /** Gorev 7 E1: close an open container/GUI window before logging out. True when one was open. */
  async closeOpenWindow(): Promise<boolean> {
    const bot = this.bot
    const window = bot?.currentWindow
    if (!bot || !window || window === bot.inventory) return false
    try { await bot.closeWindow(window) } catch { /* best effort */ }
    return true
  }

  /** The logged-in player name (the server decides it for Microsoft accounts). */
  username(): string | undefined {
    return this.bot?.username
  }

  /** Armor pieces carried (not worn), with enchantment names, for the auto-armor planner. */
  armorInventory(): Array<{ name: string; slot: number; enchants: string[] }> {
    const bot = this.bot
    if (!bot) return []
    return bot.inventory.items()
      .filter((item: any) => /_(helmet|chestplate|leggings|boots)$/.test(String(item.name)))
      .map((item: any) => ({
        name: String(item.name),
        slot: Number(item.slot),
        enchants: ((item.enchants ?? []) as any[]).map((entry) => String(entry?.name ?? '')).filter(Boolean)
      }))
  }

  /** Worn armor by slot (head/torso/legs/feet) with enchantment names. */
  wornArmor(): Record<'head' | 'torso' | 'legs' | 'feet', { name: string; enchants: string[] } | null> {
    const bot = this.bot
    const at = (slot: number): { name: string; enchants: string[] } | null => {
      const item: any = bot?.inventory.slots[slot]
      return item ? { name: String(item.name), enchants: ((item.enchants ?? []) as any[]).map((entry) => String(entry?.name ?? '')).filter(Boolean) } : null
    }
    return { head: at(5), torso: at(6), legs: at(7), feet: at(8) }
  }

  onPlayerAttack(listener: (info: PlayerAttackInfo) => void): () => void {
    this.playerAttackListeners.add(listener)
    return () => { this.playerAttackListeners.delete(listener) }
  }

  strictGuardStatus(): Record<string, unknown> | undefined {
    const guards = this.strictGuards
    if (!guards) return undefined
    return {
      chatQueue: guards.chat.pending(),
      lastChat: guards.lastChatResult ? { code: guards.lastChatResult.code, delayMs: guards.lastChatResult.delayMs } : undefined,
      pendingClicks: guards.pacer.pending(),
      lastAttackDrop: guards.lastAttackDrop,
      look: guards.lookStats(),
      sprintAllowed: this.sprintWindow.active()
    }
  }

  disconnect(): Promise<void> {
    return connectionImpl.disconnect(this)
  }

  registrySnapshot(): { version: string; blocks: string[]; items: string[]; entities: string[] } {
    return statusImpl.registrySnapshot(this)
  }

  /**
   * Very cheap live heartbeat. Mineflayer already keeps these fields current in
   * memory, so this deliberately avoids the block-radius scan, world-model
   * ingestion and persistence performed by a full observation.
   */
  quickStatus(): QuickStatus {
    return statusImpl.quickStatus(this)
  }

  /** Effect lookup by registry name; mineflayer keys `entity.effects` by numeric id without names. */
  hasEffect(bot: Bot, effects: any[], name: string): boolean {
    return statusImpl.hasEffect(this, bot, effects, name)
  }

  safeFoodCount(bot: Bot, inventory: Array<{ name: string; count: number }>): number {
    return statusImpl.safeFoodCount(this, bot, inventory)
  }

  deathInventoryKept(inventory: Array<{ name: string; count: number }>, sampledAt: number): boolean | undefined {
    return statusImpl.deathInventoryKept(this, inventory, sampledAt)
  }

  /** Subscribe to death/respawn/disconnect; returns an unsubscribe function. */
  onLifecycle(listener: (event: { type: 'death' | 'respawn' | 'disconnect'; deathSequence: number }) => void): () => void {
    this.lifecycleListeners.add(listener)
    return () => { this.lifecycleListeners.delete(listener) }
  }

  emitLifecycle(type: 'death' | 'respawn' | 'disconnect'): void {
    for (const listener of [...this.lifecycleListeners]) {
      try { listener({ type, deathSequence: this.deathSequence }) } catch { /* listeners must not break event handling */ }
    }
  }

  inventorySnapshot(): InventorySnapshot {
    return statusImpl.inventorySnapshot(this)
  }

  potionAlias(bot: Bot, potionId: number): string | undefined {
    return statusImpl.potionAlias(this, bot, potionId)
  }

  itemComponentSummary(bot: Bot, item: any): Record<string, unknown> | undefined {
    return statusImpl.itemComponentSummary(this, bot, item)
  }

  itemMetadataSearchText(bot: Bot, item: any): string {
    return statusImpl.itemMetadataSearchText(this, bot, item)
  }

  itemStateSignature(bot: Bot, item: any): string | null {
    return statusImpl.itemStateSignature(this, bot, item)
  }

  async observe(): Promise<Observation> {
    return this.observeWithBlockLimit(this.maxObservedBlocks)
  }

  async observeCompact(maxObservedBlocks = 192): Promise<Observation> {
    return this.observeWithBlockLimit(Math.max(32, Math.min(this.maxObservedBlocks, Math.floor(maxObservedBlocks))))
  }

  observeWithBlockLimit(blockLimit: number): Promise<Observation> {
    return perceptionImpl.observeWithBlockLimit(this, blockLimit)
  }

  getEvents(after = 0): Promise<WorldEvent[]> {
    return eventsImpl.getEvents(this, after)
  }

  /** Gorev 11 (blueprint-guard): algi kipinden bagimsiz, istemci dunyasindan kati hucre denetimi. */
  solidAt(position: Vec3): boolean | null {
    const bot = this.bot
    if (!bot) return null
    const block = bot.blockAt(new McVec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z)))
    if (!block) return null
    return block.boundingBox === 'block' && !/^(?:water|lava|bubble_column)$/.test(block.name)
  }

  queryBlocks(query: BlockQuery): Promise<BlockObservation[]> {
    return perceptionImpl.queryBlocks(this, query)
  }

  queryEntities(query: EntityQuery): Promise<EntityObservation[]> {
    return perceptionImpl.queryEntities(this, query)
  }

  inspectContainer(position: Vec3): Promise<ContainerObservation> {
    return perceptionImpl.inspectContainer(this, position)
  }

  /**
   * mineflayer's openVillager leaves its trade-list packet listener attached
   * when the window never opens (unemployed, nitwit or baby villagers); the
   * next trade packet then awaits the rejected open and raises an unhandled
   * rejection that kills the process. Bound the wait, detach whatever the
   * failed call registered and close a window that opens too late.
   */
  /**
   * Entity use packets are only honoured close up (about 3 blocks on current
   * servers): step next to the mob first, as a player would, instead of
   * clicking from across the pen and getting silently ignored.
   */
  approachEntityForUse(bot: Bot, entity: any, signal?: AbortSignal): Promise<void> {
    return primitivesTradeImpl.approachEntityForUse(this, bot, entity, signal)
  }

  openVillagerSafe(bot: Bot, entity: any, timeoutMs = 6_000): Promise<any> {
    return primitivesTradeImpl.openVillagerSafe(this, bot, entity, timeoutMs)
  }

  manualAnvilCombine(bot: Bot, window: any, first: any, secondName: string, rename?: string): Promise<{ ok: boolean; code: string; message: string; evidence: Record<string, unknown> }> {
    return primitivesTradeImpl.manualAnvilCombine(this, bot, window, first, secondName, rename)
  }

  inspectVillager(entityId: number): Promise<VillagerObservation> {
    return primitivesTradeImpl.inspectVillager(this, entityId)
  }

  executePrimitive(action: PrimitiveAction): Promise<SkillResult> {
    return primitivesImpl.executePrimitive(this, action)
  }

  cancelCurrentAction(reason = 'cancelled'): Promise<void> {
    return primitivesImpl.cancelCurrentAction(this, reason)
  }

  abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
    return primitivesImpl.abortableSleep(this, ms, signal)
  }

  /** Gorev 9: storm hold active and air not critical (setback-storm holdBlocksSwimJump). */
  swimJumpBlocked(bot: Bot): boolean {
    const view = setbackHoldView(bot)
    if (!view) return false
    const air = typeof (bot as any).oxygenLevel === 'number' ? Number((bot as any).oxygenLevel) : undefined
    return holdBlocksSwimJump(view.holding(), air)
  }

  /** Waits (no keys pressed by us) while swimJumpBlocked; false when the deadline or an abort came first. */
  waitSwimJumpAllowed(bot: Bot, signal: AbortSignal, deadline: number): Promise<boolean> {
    return primitivesMovementImpl.waitSwimJumpAllowed(this, bot, signal, deadline)
  }

  swimUp(bot: Bot, signal: AbortSignal, timeoutMs: number, startedAt: number): Promise<SkillResult> {
    return primitivesMovementImpl.swimUp(this, bot, signal, timeoutMs, startedAt)
  }

  /**
   * P12: out of lava the way a player does it, without the pathfinder (a route search plus
   * pathfinder walking in lava took longer than the ~2.5 s an unarmoured player lives there;
   * the loop-4 death: flee never moved the bot). Hold jump at once (rise in lava), face the
   * nearest standable non-lava cell, walk at it; the out-of-liquid impulse lifts the player
   * onto a one-block ledge. Plain controls through the normal physics tick (Grim: same input
   * a player sends). Up to three cells are tried when one is blocked.
   */
  escapeLava(bot: Bot, signal: AbortSignal, timeoutMs: number, startedAt: number): Promise<SkillResult> {
    return primitivesMovementImpl.escapeLava(this, bot, signal, timeoutMs, startedAt)
  }

  /**
   * Pathfinder cannot start a route from inside water (it reports no path
   * from the bottom of a pond). Swim toward the target and jump out onto the
   * bank the way a player does, then let normal pathfinding continue.
   */
  swimOut(bot: Bot, toward: McVec3, signal: AbortSignal): Promise<void> {
    return primitivesMovementImpl.swimOut(this, bot, toward, signal)
  }

  /**
   * Move the player into a free neighbouring cell so that `target` no longer
   * intersects its collision box (e.g. placing a block where it stands).
   */
  stepOutOfCell(bot: Bot, target: McVec3, signal: AbortSignal): Promise<boolean> {
    return primitivesMovementImpl.stepOutOfCell(this, bot, target, signal)
  }

  pathfinderGoto(bot: Bot, goal: any, signal: AbortSignal, timeoutMs: number, label: string): Promise<void> {
    return navigationImpl.pathfinderGoto(this, bot, goal, signal, timeoutMs, label)
  }

  /** Gorev 11: goto reports arrival on the ground (bounded wait for the landing). Old: MCAI_GOTO_LAND_LEGACY=1. */
  landBeforeArrival(bot: Bot, signal: AbortSignal): Promise<void> {
    return navigationImpl.landBeforeArrival(this, bot, signal)
  }

  directWalkToward(bot: Bot, target: McVec3, tolerance: number, signal: AbortSignal, timeoutMs: number): Promise<boolean> {
    return navigationImpl.directWalkToward(this, bot, target, tolerance, signal, timeoutMs)
  }

  directWalkRouteSafe(bot: Bot, target: McVec3): boolean {
    return navigationImpl.directWalkRouteSafe(this, bot, target)
  }

  navigationTimeoutMs(bot: Bot, position: Vec3, capMs = 180_000): number {
    const distance = bot.entity.position.distanceTo(new McVec3(position.x, position.y, position.z))
    return Math.min(capMs, Math.max(15_000, 10_000 + Math.ceil(distance * 1_250)))
  }

  boundedNavigationTimeout(bot: Bot, position: Vec3, requestedMs?: number, capMs = 180_000): number {
    const automatic = this.navigationTimeoutMs(bot, position, capMs)
    if (requestedMs == null) return automatic
    return Math.max(750, Math.min(automatic, Math.floor(requestedMs)))
  }

  throwIfAborted(signal: AbortSignal): void {
    if (signal.aborted) throw this.abortError(signal)
  }

  abortError(signal: AbortSignal): Error {
    const error = signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason ?? 'Action cancelled'))
    error.name = 'AbortError'
    return error
  }

  isAbortError(error: unknown): boolean {
    return error instanceof Error && error.name === 'AbortError'
  }

  requireBot(): Bot {
    if (!this.bot) {
      if (this.connectionState.startsWith('stopped')) throw new Error(`Mineflayer body is not connected and will not reconnect (${this.connectionState}); report this to the supervisor, see connection_status`)
      throw new Error('Mineflayer body is not connected (the MCP reconnects automatically with backoff; check connection_status, do not give up)')
    }
    return this.bot
  }

  readonly doorsToClose = new Map<string, { position: InstanceType<typeof McVec3>; at: number }>()
  closingDoor = false

  nonDestructiveMovements(bot: Bot): InstanceType<typeof Movements> {
    return navigationImpl.nonDestructiveMovements(this, bot)
  }

  /**
   * Fall that mining `target` would cause when it is the only solid block under the player's
   * feet (a player at 1 hp died digging the log under it, up in a tree). Undefined when the
   * player keeps other support or does not stand on it. Water breaks the fall.
   */
  supportFallDamage(bot: Bot, target: { x: number; y: number; z: number }): { drop: number; damage: number } | undefined {
    return navigationImpl.supportFallDamage(this, bot, target)
  }

  /**
   * Low-health and hunger safety for every pathfinder profile.
   * - At 4 hp or less (starvation on Normal leaves the bot at 1 hp) a jump plus a 3-block
   *   drop is lethal, so drops are limited to 1 block and parkour jumps are off.
   * - Sprinting is illegal at food 6 or less but the server does not enforce it, and it burns
   *   hunger far faster than walking: walk then, and whenever hungry without safe food.
   */
  applyMovementSafety(bot: Bot, movements: InstanceType<typeof Movements>): InstanceType<typeof Movements> {
    return navigationImpl.applyMovementSafety(this, bot, movements)
  }

  /**
   * Strict (public server) movement: no parkour, no 1x1 towers, sprint only
   * inside an escape window, shorter drops, and pathfinder never digs or
   * places where the protection policy forbids it.
   */
  applyStrictMovement(bot: Bot, movements: InstanceType<typeof Movements>, lowHealth: boolean): void {
    return navigationImpl.applyStrictMovement(this, bot, movements, lowHealth)
  }

  /**
   * mineflayer-pathfinder ships with canOpenDoors off and treats every door as a wall (doors
   * have a full bounding box even when open), so the bot could not walk into its own house:
   * travel failed with TRAVEL_BLOCKED or it broke the door. Here wooden doors and gates are
   * opened on the way (the feet half gets the pathfinder's use-block step, the head half counts
   * as free), and an already open door or gate is plain air. Iron doors need redstone, skipped.
   */
  enableDoorPassing(bot: Bot, movements: InstanceType<typeof Movements>): void {
    return navigationImpl.enableDoorPassing(this, bot, movements)
  }

  /**
   * Dry standing spot 2-4 blocks from a water surface that has open water around it (not a
   * puddle), nearest to the bot first. Feet cell and head cell must be air, the floor solid.
   */
  findFishingSpot(bot: Bot): McVec3 | undefined {
    return primitivesWorldImpl.findFishingSpot(this, bot)
  }

  /** Doors the pathfinder opened, closed again once the bot has walked through (mobs stay out). */
  trackOpenedDoor(bot: Bot, oldBlock: any, newBlock: any): void {
    return navigationImpl.trackOpenedDoor(this, bot, oldBlock, newBlock)
  }

  /**
   * The pathfinder lifts each path node onto the collision shape in its cell, and an open door
   * is a full-height panel, so the node inside the doorway became "stand on top of the door"
   * and the bot stalled at the threshold. path_update hands out the live path array: put such
   * nodes back on the doorway floor.
   */
  lowerDoorwayNodes(bot: Bot, path: any[] | undefined): void {
    return navigationImpl.lowerDoorwayNodes(this, bot, path)
  }

  closeDoorsBehind(bot: Bot): void {
    return navigationImpl.closeDoorsBehind(this, bot)
  }

  breakSafetyMovements(bot: Bot): InstanceType<typeof Movements> {
    if (this.breakSafetyMovementProfile?.bot === bot) return this.applyMovementSafety(bot, this.breakSafetyMovementProfile)
    const movements = new Movements(bot)
    ;(movements as any).liquidCost = liquidCost
    this.breakSafetyMovementProfile = movements
    return this.applyMovementSafety(bot, movements)
  }

  craftWithRecipeBook(
    bot: Bot,
    recipe: RecipeBookEntry,
    requestedOutput: number,
    craftingTable: ReturnType<Bot['blockAt']>
  ): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
    return primitivesCraftingImpl.craftWithRecipeBook(this, bot, recipe, requestedOutput, craftingTable)
  }

  recipeDisplayOutput(bot: Bot, display: any): { item: string; count: number } | undefined {
    return primitivesCraftingImpl.recipeDisplayOutput(this, bot, display)
  }

  containerTitleText(bot: Bot, rawTitle: unknown): string {
    return primitivesCraftingImpl.containerTitleText(this, bot, rawTitle)
  }

  trackRecipeBookAdd(bot: Bot, packet: any): void {
    return primitivesCraftingImpl.trackRecipeBookAdd(this, bot, packet)
  }

  configurePluginMovements(bot: Bot): void {
    // Keep this hook for future third-party plugins. Core movement/mining now
    // configures a fresh non-destructive Movements instance per operation.
    void bot
  }

  fail(startedAt: number, code: string, message: string, retryable: boolean, evidence: Record<string, unknown> = {}): SkillResult {
    return { ok: false, code, message, startedAt, endedAt: now(), evidence, retryable }
  }

  registryNameSuggestions(query: string, names: string[], limit = 6): string[] {
    return statusImpl.registryNameSuggestions(this, query, names, limit)
  }

  biomeName(bot: Bot): string | undefined {
    return perceptionImpl.biomeName(this, bot)
  }

  extractEntities(bot: Bot, center: Vec3, observedAt: number, radius: number, heardRadius = 0): EntityObservation[] {
    return perceptionImpl.extractEntities(this, bot, center, observedAt, radius, heardRadius)
  }

  entityMetadata(bot: Bot, entity: any, observedName: string): Record<string, unknown> {
    return perceptionImpl.entityMetadata(this, bot, entity, observedName)
  }

  jsonSafeMetadata(value: unknown, depth: number): unknown {
    return perceptionImpl.jsonSafeMetadata(this, value, depth)
  }

  extractBlocks(bot: Bot, center: Vec3, observedAt: number, radius: number, limit: number): BlockObservation[] {
    return perceptionImpl.extractBlocks(this, bot, center, observedAt, radius, limit)
  }

  cachedBlockCandidates(
    bot: Bot,
    center: Vec3,
    radius: number,
    count: number,
    matcherKey: string,
    matching: number[] | ((block: any) => boolean),
    states?: Set<number>
  ): McVec3[] {
    return perceptionImpl.cachedBlockCandidates(this, bot, center, radius, count, matcherKey, matching, states)
  }

  invalidateBlockCandidateCache(): void {
    this.blockCandidateCache.clear()
  }

  invalidateBlockCandidateCacheForUpdate(oldName?: string, newName?: string): void {
    return perceptionImpl.invalidateBlockCandidateCacheForUpdate(this, oldName, newName)
  }

  /**
   * Walk to a standing spot that sees a known block of its own base (chest,
   * bed) when it is hidden or out of reach: behind a wall while the bot stands
   * outside, or a bed ray-blocked from where the bot happened to stop.
   * Viewpoints picked from what is visible outside never got in, and
   * GoalLookAtBlock timed out planning.
   */
  approachBlockView(bot: Bot, block: any, signal?: AbortSignal): Promise<void> {
    return visibilityImpl.approachBlockView(this, bot, block, signal)
  }

  /** Standing cells within reach of a block with a clear line from the eye to it, nearest to the bot first. */
  containerViewSpots(bot: Bot, target: McVec3): McVec3[] {
    return visibilityImpl.containerViewSpots(this, bot, target)
  }

  blockVisible(bot: Bot, block: any, center: Vec3): boolean {
    return visibilityImpl.blockVisible(this, bot, block, center)
  }

  rememberSeenBlock(position: { x: number; y: number; z: number }, at = Date.now()): void {
    const key = `${position.x},${position.y},${position.z}`
    this.seenBlocks.delete(key)
    this.seenBlocks.set(key, at)
    if (this.seenBlocks.size > 20_000) {
      for (const oldest of this.seenBlocks.keys()) { this.seenBlocks.delete(oldest); if (this.seenBlocks.size <= 16_000) break }
    }
  }

  seenRecently(position: { x: number; y: number; z: number }, withinMs = 15 * 60_000): boolean {
    const at = this.seenBlocks.get(`${position.x},${position.y},${position.z}`)
    return at !== undefined && Date.now() - at <= withinMs
  }

  exposedFaceVisible(bot: Bot, block: any, eye: McVec3, maxDistance: number): boolean {
    return visibilityImpl.exposedFaceVisible(this, bot, block, eye, maxDistance)
  }

  /**
   * Human-equivalent interaction visibility. Mineflayer's canSeeBlock aims at
   * the block centre, which is too strict for a partially exposed block: a
   * player can legitimately mine/interact with any visible face. Probe the
   * centre plus six face centres and accept only when the target block is the
   * first collision along the ray.
   */
  blockSurfaceVisible(bot: Bot, block: any, maxDistance: number): boolean {
    return visibilityImpl.blockSurfaceVisible(this, bot, block, maxDistance)
  }

  /**
   * Find a genuinely visible cursor point on the exact support face to click.
   * Sampling the face (rather than only its centre) matches what a player can
   * do when a neighbouring block partially occludes that face. The returned
   * vector is relative to the reference block and can be passed directly as
   * Mineflayer's placement cursor delta.
   */
  visibleBlockFaceDelta(bot: Bot, block: any, face: McVec3, maxDistance: number): McVec3 | undefined {
    return visibilityImpl.visibleBlockFaceDelta(this, bot, block, face, maxDistance)
  }

  eyeInFrontOfFace(bot: Bot, blockPosition: McVec3, face: McVec3): boolean {
    return visibilityImpl.eyeInFrontOfFace(this, bot, blockPosition, face)
  }

  raycastHitsBlock(bot: Bot, block: any, point: McVec3, maxDistance: number): boolean {
    return visibilityImpl.raycastHitsBlock(this, bot, block, point, maxDistance)
  }

  blockObservation(bot: Bot, block: any, center: Vec3, observedAt: number, visible = this.blockVisible(bot, block, center)): BlockObservation {
    return visibilityImpl.blockObservation(this, bot, block, center, observedAt, visible)
  }

  attachEvents(bot: Bot): void {
    return eventsImpl.attachEvents(this, bot)
  }

  captureAliveInventory(bot: Bot): void {
    return eventsImpl.captureAliveInventory(this, bot)
  }

  windowObservation(window: any): Observation['openWindow'] {
    return eventsImpl.windowObservation(this, window)
  }

  pushEvent(type: string, subject?: string, position?: Vec3, payload: Record<string, unknown> = {}): void {
    return eventsImpl.pushEvent(this, type, subject, position, payload)
  }

  heardEntityIds(bot: Bot, ids: readonly number[]): number[] {
    return eventsImpl.heardEntityIds(this, bot, ids)
  }

  compactRecentEvents(limit: number): string[] {
    return eventsImpl.compactRecentEvents(this, limit)
  }
}
