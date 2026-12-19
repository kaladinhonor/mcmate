import type { Observation } from './contracts.js'
import { eatDecision, foodLegacy, type InventoryEntry } from './food-policy.js'

export type ReflexDecision =
  | { priority: number; type: 'eat'; reason: string }
  | { priority: number; type: 'retreat'; reason: string; cover?: boolean; threatId?: number }
  | { priority: number; type: 'escape_water'; reason: string }
  | { priority: number; type: 'escape_hazard'; reason: string }
  | { priority: number; type: 'defend'; reason: string; targetId: number; targetName: string }
  | { priority: number; type: 'none'; reason: string }

export interface ReflexPolicy {
  criticalHealth: number
  criticalFood: number
  criticalAir: number
  hostilePanicRadius: number
}

export interface QuickReflexState {
  health: number
  food: number
  air?: number
  inWater: boolean
  inLava: boolean
  onFire: boolean
  /** True when the block at eye height is water; drowning is impossible otherwise. */
  eyeInWater?: boolean
  lifeState?: string
  /** Safe food carried; 0 means eating cannot help, so no eat reflex. */
  safeFoodCount?: number
  position?: { x: number; y: number; z: number }
  nearby: {
    visibleHostiles: Array<{ id?: number; name: string; distance: number; primed?: boolean }>
    /** Every hostile the client tracks within 32 blocks, seen or not (walls, darkness, behind the player). */
    trackedHostiles?: Array<{ id?: number; name: string; distance: number }>
  }
  recentEvents?: string[]
  /** Carries a sword or axe; without one the defend reflex stays off (cornered fights still happen). */
  hasMeleeWeapon?: boolean
  /** Solid walls on all four sides at feet and head height plus a roof: nothing can reach or shoot the player. */
  enclosed?: boolean
  dayPhase?: 'day' | 'dusk' | 'night' | 'dawn'
  /** Stored sky light at the feet (not time adjusted): 0 under rock, 15 under open sky. */
  skyLight?: number
  localBlocks?: { below?: string }
  /** A player hit us within the self-defense window (no idle eating then). */
  recentPlayerAttack?: boolean
  /** Poison effect active (cave spider, witch): emergency eating starts earlier (Gorev 7). */
  poisoned?: boolean
  /** Milliseconds since the last confirmed eat this session; undefined = none yet. */
  msSinceLastEat?: number
  /** Carried items; lets the food policy check what fits (undefined: safeFoodCount only). */
  inventory?: InventoryEntry[]
}

/**
 * Simple ground mobs the player should just kill instead of running from:
 * slow melee mobs and short-range skeletons. Creepers (retreat), neutral mobs
 * (endermen, piglins), fliers, bosses and dangerous specials are excluded;
 * zombie villagers are cure targets, so they are never killed automatically.
 */
export const defendableHostiles = new Set([
  'zombie', 'husk', 'drowned', 'spider', 'cave_spider',
  'skeleton', 'stray', 'bogged', 'silverfish', 'endermite', 'slime', 'magma_cube'
])
export const defendRadius = 5
export const safeEatThreatRadius = 16


export const defaultReflexPolicy: ReflexPolicy = {
  criticalHealth: 6,
  criticalFood: 4,
  criticalAir: 6,
  hostilePanicRadius: 4.5
}

// Ranged mobs hurt from well outside the melee panic radius, so a low-health
// retreat must consider them at a longer range. Flying mobs cannot be outrun
// on foot; retreating from them only wastes the emergency window.
export const rangedHostiles = new Set(['skeleton', 'stray', 'bogged', 'pillager', 'blaze', 'witch', 'ghast', 'drowned', 'evoker', 'breeze'])
const unescapableOnFoot = new Set(['phantom', 'vex', 'bat'])
const hazardEventRadius = 2.5

// Thresholds below come from replaying 304 logged bot moments (2026-09-28):
// the old reflexes (health <= 6, visible mobs only, 4.5m) missed 61 of 84
// situations that needed an immediate reaction; most deaths were low health
// with a mob the bot could not see yet, at night outdoors, or in water.
export const lowHealth = 8
const meleeHostiles = new Set([
  'zombie', 'husk', 'drowned', 'spider', 'cave_spider', 'zombie_villager', 'vindicator', 'silverfish', 'endermite',
  'slime', 'magma_cube', 'piglin_brute', 'hoglin', 'zoglin', 'ravager', 'warden'
])
const meleeThreatRadius = 8
const coverThreatRadius = 16
const hiddenShooterRadius = 8
// Witches throw potions from about 10 blocks; a 16m cover radius kept a hurt
// bot hiding from one that wandered around its base for over an hour.
const shooterRange: Record<string, number> = { witch: 10 }
// Inside this range a threat is never ignored, even after a retreat stalemate.
export const stalemateIgnoreBeyond = 3
const drownedSwimRadius = 10
const surfaceBlocks = new Set([
  'grass_block', 'sand', 'red_sand', 'dirt', 'coarse_dirt', 'podzol', 'snow', 'snow_block', 'gravel', 'leaf_litter', 'short_grass', 'mycelium', 'moss_block'
])

/** Visible hostiles plus the tracked ones behind walls or out of sight. */
function hostilesAround(state: QuickReflexState): Array<{ id?: number; name: string; distance: number }> {
  const all: Array<{ id?: number; name: string; distance: number }> = [...state.nearby.visibleHostiles]
  for (const entry of state.nearby.trackedHostiles ?? []) {
    const known = all.some((seen) => entry.id != null && seen.id != null
      ? seen.id === entry.id
      : seen.name === entry.name && Math.abs(seen.distance - entry.distance) < 0.5)
    if (!known) all.push(entry)
  }
  return all.filter((entity) => !unescapableOnFoot.has(entity.name)).sort((a, b) => a.distance - b.distance)
}

function outdoors(state: QuickReflexState): boolean {
  if (state.skyLight === undefined) return false
  return state.skyLight >= 8 || (state.skyLight > 0 && surfaceBlocks.has(state.localBlocks?.below ?? ''))
}

/**
 * Return a recent lava/fire block update close to the player. Event strings
 * look like `block_update:air->fire@x,y,z`; anything else (including the
 * supervisor's own `action_cancelled:reflex:...` bookkeeping, which may
 * contain the word "fire") must never be read as a hazard.
 */
export function nearbyHazardEvent(events: string[] | undefined, position: { x: number; y: number; z: number } | undefined, radius = hazardEventRadius): string | undefined {
  if (!events || !position) return undefined
  for (const entry of events) {
    const match = /^block_update:[^@]*->([a-z_]+)@(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)/.exec(entry)
    if (!match || !/^(lava|fire|soul_fire)$/.test(match[1] ?? '')) continue
    const dx = Number(match[2]) + 0.5 - position.x
    const dy = Number(match[3]) + 0.5 - position.y
    const dz = Number(match[4]) + 0.5 - position.z
    if (Math.hypot(dx, dy, dz) <= radius) return entry
  }
  return undefined
}

export function evaluateReflex(state: Observation, policy: ReflexPolicy = defaultReflexPolicy): ReflexDecision {
  // Mineflayer exposes oxygenLevel as the 0..20 HUD bubble count, not the
  // raw Minecraft air-supply tick value (normally 0..300).
  // Mineflayer 4.39 can transiently expose a corrupted oxygenLevel when
  // another entity's air_supply metadata is processed. Never treat that raw
  // number as a drowning signal unless the local player is actually in water.
  // Keeping `air` in observations is still useful diagnostically, but a dry
  // player must not be preempted by a priority-100 water escape reflex.
  if (state.inWater && state.air !== undefined && state.air <= policy.criticalAir) {
    return { priority: 100, type: 'escape_water', reason: `Air critically low (${state.air})` }
  }

  if (state.inLava) return { priority: 99, type: 'escape_hazard', reason: 'Player is in lava' }
  if (state.onFire) return { priority: 96, type: 'escape_hazard', reason: 'Player is on fire' }

  const hazard = nearbyHazardEvent(state.recentEvents, state.position)
  if (hazard) return { priority: 95, type: 'escape_hazard', reason: hazard }

  const primedCreeper = state.nearbyEntities
    .filter((entity) => entity.name === 'creeper' && entity.visible && entity.distance <= Math.max(6, policy.hostilePanicRadius))
    .find((entity) => entity.metadata.is_ignited === true || Number(entity.metadata.swell_dir ?? 0) > 0)
  if (primedCreeper) {
    return { priority: 98, type: 'retreat', reason: `Primed creeper at ${primedCreeper.distance.toFixed(1)}m` }
  }

  const immediateThreat = state.nearbyEntities
    .filter((e) => e.hostile && e.distance <= policy.hostilePanicRadius)
    .sort((a, b) => a.distance - b.distance)[0]

  if (state.health <= policy.criticalHealth && immediateThreat) {
    return { priority: 90, type: 'retreat', reason: `Low health (${state.health}) with ${immediateThreat.name} at ${immediateThreat.distance.toFixed(1)}m` }
  }

  if (state.food <= policy.criticalFood) {
    return { priority: 70, type: 'eat', reason: `Food critically low (${state.food})` }
  }

  return { priority: 0, type: 'none', reason: 'No emergency condition' }
}

export function evaluateQuickReflex(state: QuickReflexState, policy: ReflexPolicy = defaultReflexPolicy, defendSkipIds?: ReadonlySet<number>, retreatSkipIds?: ReadonlySet<number>): ReflexDecision {
  if ((state.lifeState && state.lifeState !== 'alive') || state.health <= 0) {
    return { priority: 0, type: 'none', reason: 'Player is not alive' }
  }
  // A stale low oxygen value alone must not trigger escapes forever: require
  // the eye block to actually be water when that information is available.
  const submerged = state.eyeInWater ?? state.inWater
  // Gorev 9 rule (setback storm hold): escape_water (-> escape_danger surface -> breathe/swimUp) does
  // NOT press jump while the anti-cheat storm hold is active, unless the air is really critical
  // (< SETBACK_CRITICAL_AIR = 4 bubbles). Enforced where the keys are pressed (setback-storm.ts
  // holdBlocksSwimJump in mineflayer-body breathe/swimUp) and for the hold's movement exemption
  // (emergencyMoveAllowed). B': the breathe jump at ~9 bubbles started the third storm and the kick.
  if (state.inWater && submerged && state.air !== undefined && state.air <= policy.criticalAir) {
    return { priority: 100, type: 'escape_water', reason: `Air critically low (${state.air})` }
  }
  if (state.inLava) return { priority: 99, type: 'escape_hazard', reason: 'Player is in lava' }
  const primedCreeper = state.nearby.visibleHostiles.find((entity) =>
    entity.name === 'creeper' && entity.primed === true && entity.distance <= Math.max(6, policy.hostilePanicRadius)
  )
  if (primedCreeper) return { priority: 98, type: 'retreat', reason: `Primed creeper at ${primedCreeper.distance.toFixed(1)}m` }
  if (state.onFire) return { priority: 96, type: 'escape_hazard', reason: 'Player is on fire' }
  const hazard = nearbyHazardEvent(state.recentEvents, state.position)
  if (hazard) return { priority: 95, type: 'escape_hazard', reason: hazard }
  const around = hostilesAround(state)
  // Water first: a shelter cannot be built and a retreat is slow while swimming.
  if (state.inWater) {
    const drowned = around.find((entity) => entity.name === 'drowned' && entity.distance <= drownedSwimRadius)
    const reason = submerged && state.air !== undefined && state.air < 10 ? `Air low (${state.air}) under water`
      : submerged && state.health <= lowHealth ? `Low health (${state.health}) with the head under water`
        : state.health <= policy.criticalHealth ? `Low health (${state.health}) while in water`
          : drowned ? `Drowned at ${drowned.distance.toFixed(1)}m while in water`
            : undefined
    if (reason) return { priority: 92, type: 'escape_water', reason }
  }
  // Gorev 7: a cave spider cannot be outrun (as fast as a sprinting player, fits 1x1 gaps); D4
  // died retreating from one at 7.5 hp (ESCAPE_PATH_FAILED). Fight it while health allows.
  const spiderFight = evaluateCaveSpiderFight(state, defendSkipIds)
  if (spiderFight) return spiderFight
  // Inside a closed box running out is the worst move (three respawn deaths
  // to a pillager patrol happened exactly that way); wait there and heal.
  if (!state.enclosed) {
    const creeper = around.find((entity) => entity.name === 'creeper' &&
      ((entity.distance <= 4 && state.health <= lowHealth) || (entity.distance <= 8 && state.health <= 4)))
    if (creeper) return { priority: 91, type: 'retreat', reason: `Low health (${state.health}) with creeper at ${creeper.distance.toFixed(1)}m` }
    if (state.health <= lowHealth) {
      // Threats the low-health retreat already failed to shake off (the bot
      // cannot heal, so hiding again changes nothing) only count up close.
      const threats = retreatSkipIds?.size
        ? around.filter((entity) => entity.id == null || !retreatSkipIds.has(entity.id) || entity.distance <= stalemateIgnoreBeyond)
        : around
      const meleeOnTop = threats.find((entity) => !rangedHostiles.has(entity.name) && entity.distance <= policy.hostilePanicRadius)
      // Crossbows and bows outrange a running player: take cover instead when
      // no melee mob is already on top of us. A shooter needs line of sight:
      // one heard behind terrain only counts when it is about to round the
      // corner (a tracked patrol 15m away sealed a hurt, foodless bot in a
      // pit for 90 minutes).
      const visibleIds = new Set(state.nearby.visibleHostiles.map((entity) => entity.id ?? `${entity.name}@${entity.distance}`))
      const shooter = threats.find((entity) => rangedHostiles.has(entity.name) &&
        entity.distance <= Math.min(shooterRange[entity.name] ?? coverThreatRadius,
          visibleIds.has(entity.id ?? `${entity.name}@${entity.distance}`) ? coverThreatRadius : hiddenShooterRadius))
      const melee = threats.find((entity) => meleeHostiles.has(entity.name) && entity.distance <= meleeThreatRadius)
      const threat = meleeOnTop ?? shooter ?? melee
      if (threat) {
        const cover = !meleeOnTop && threat === shooter
        return { priority: 90, type: 'retreat', reason: `Low health (${state.health}) with ${threat.name} at ${threat.distance.toFixed(1)}m`, ...(cover ? { cover: true } : {}), ...(threat.id != null ? { threatId: threat.id } : {}) }
      }
    }
  }
  const defend = evaluateDefend(state, policy, defendSkipIds)
  if (defend) return defend
  // Gorev 7: emergency eat (health <= 6, or poisoned at <= 10) after every flight/fight decision
  // above; preempts work (priority 90) but never a retreat or defend. Golden apple allowed here.
  if (!foodLegacy() && !state.inWater) {
    const urgent = eatDecision({ ...state, ...(state.safeFoodCount === undefined && !state.inventory ? { safeFoodCount: 1 } : {}) }, { criticalFood: -1, minIntervalMs: Number.POSITIVE_INFINITY, healHealth: -1, normalMax: -1, normalUnknownInventoryMax: -1 })
    if (urgent.eat && urgent.mode === 'emergency') return { priority: 90, type: 'eat', reason: urgent.reason }
  }
  // Night mobs spawn around an exposed near-dead player: box in without waiting
  // for one to show up. Not an emergency preempt; the supervisor runs it
  // between actions and at most every few minutes.
  if (state.health <= 4 && !state.enclosed && (state.dayPhase === 'night' || state.dayPhase === 'dusk') && outdoors(state)) {
    return { priority: 80, type: 'retreat', reason: `Critical health (${state.health}) outdoors at ${state.dayPhase}`, cover: true }
  }
  if (foodLegacy()) {
    if (state.safeFoodCount !== 0) {
      if (state.food <= policy.criticalFood) return { priority: 70, type: 'eat', reason: `Food critically low (${state.food})` }
      // Safe-moment eating (A10): natural regeneration needs food >= 18, so top
      // up below 14 (or when hurt below 18) but only when nothing threatens:
      // no hostile within 16 (seen or tracked), no player attack, on dry land,
      // not burning. Low priority: it never preempts work and the critical
      // food reflex above stays the one that acts under pressure.
      const hungry = state.food < 14 || (state.health < 20 && state.food < 18)
      const calm = !state.recentPlayerAttack && !state.inWater && !state.onFire &&
        !around.some((entity) => entity.distance <= safeEatThreatRadius)
      if (state.safeFoodCount !== undefined && hungry && calm) {
        return { priority: 30, type: 'eat', reason: `Safe moment: food ${state.food} with health ${state.health}` }
      }
    }
    return { priority: 0, type: 'none', reason: 'No emergency condition' }
  }
  // Gorev 7 food policy (food-policy.ts): critical food under pressure (70), otherwise only in a
  // calm moment (30) when the food fits (no waste), when hurt below 16 with food < 18, at most
  // every 30 s. The emergency eat above already handled health <= 6 / poisoned.
  const food = eatDecision({ ...state, ...(state.safeFoodCount === undefined && !state.inventory ? { safeFoodCount: 1 } : {}) }, { emergencyHealth: -1, poisonedHealth: -1 })
  if (food.eat && (food.mode === 'critical' || food.mode === 'starving')) return { priority: 70, type: 'eat', reason: food.reason }
  if (food.eat && state.safeFoodCount !== undefined) {
    const calm = !state.recentPlayerAttack && !state.inWater && !state.onFire &&
      !around.some((entity) => entity.distance <= safeEatThreatRadius)
    if (calm) return { priority: 30, type: 'eat', reason: `Safe moment: ${food.reason}` }
  }
  return { priority: 0, type: 'none', reason: 'No emergency condition' }
}

/**
 * Kill a nearby simple hostile before it gets free hits in. Only while healthy
 * and on dry ground (low health is the retreat reflex's job; water fights
 * compete with the air reflex). `skipIds` holds targets that recently proved
 * unreachable so the supervisor does not chase them in a loop.
 */
export function evaluateDefend(state: QuickReflexState, policy: ReflexPolicy = defaultReflexPolicy, skipIds?: ReadonlySet<number>): Extract<ReflexDecision, { type: 'defend' }> | undefined {
  // Fists take ~20 hits to kill a zombie while it lands 2-3 damage per
  // second: unarmed, walking away is better than trading blows.
  if (state.inWater || state.inLava || state.health <= Math.max(policy.criticalHealth, lowHealth) || state.hasMeleeWeapon === false) return undefined
  const radius = defendRadius
  const target = state.nearby.visibleHostiles
    .filter((entity) => entity.id != null && !skipIds?.has(entity.id) && defendableHostiles.has(entity.name) && entity.distance <= radius)
    .sort((a, b) => a.distance - b.distance)[0]
  if (!target || target.id == null) return evaluateIllagerDefend(state, skipIds)
  // A crowd is not a fight for a half-healthy player.
  const crowd = state.nearby.visibleHostiles.filter((entity) => entity.distance <= 8).length
  if (crowd > 3 && state.health < 14) return undefined
  return { priority: 85, type: 'defend', reason: `${target.name} at ${target.distance.toFixed(1)}m`, targetId: target.id, targetName: target.name }
}


export const caveSpiderFightRadius = 3
/**
 * Below this the reflex supervisor's cave spider defend aborts, so retreat/cornered fight instead.
 * Gorev 7: 3 (running from it fails anyway; D4 died retreating at 7.5 hp). Old value 6
 * (the general criticalHealth): MCMATE_SPIDER_THRESHOLD_LEGACY=1 (older name MCAI_SPIDER_ESIK_ESKI).
 */
export const caveSpiderFightMinHealth = 3
export function caveSpiderAbortHealth(): number {
  return (process.env.MCMATE_SPIDER_THRESHOLD_LEGACY ?? process.env.MCAI_SPIDER_ESIK_ESKI) === '1' ? defaultReflexPolicy.criticalHealth : caveSpiderFightMinHealth
}

/**
 * Cave spider within reach: fight back, even with bare hands (12 hp; a fist kills it in ~3 s while
 * running costs a bite per second plus poison). Only a lone spider (at most one other hostile close
 * by) and above the defend abort health. Old behaviour: MCAI_CAVE_SPIDER_LEGACY=1.
 */
export function evaluateCaveSpiderFight(state: QuickReflexState, skipIds?: ReadonlySet<number>): Extract<ReflexDecision, { type: 'defend' }> | undefined {
  if (process.env.MCAI_CAVE_SPIDER_LEGACY === '1') return undefined
  if (state.inWater || state.inLava || state.health <= caveSpiderAbortHealth()) return undefined
  const target = state.nearby.visibleHostiles
    .filter((entity) => entity.name === 'cave_spider' && entity.id != null && !skipIds?.has(entity.id) && entity.distance <= caveSpiderFightRadius)
    .sort((a, b) => a.distance - b.distance)[0]
  if (!target || target.id == null) return undefined
  const others = state.nearby.visibleHostiles.filter((entity) => entity.id !== target.id && entity.distance <= 8)
  if (others.length > 1 || others.some((entity) => entity.name === 'creeper')) return undefined
  return { priority: 91, type: 'defend', reason: `cave_spider at ${target.distance.toFixed(1)}m (cannot be outrun)`, targetId: target.id, targetName: target.name }
}

const illagers = new Set(['pillager', 'vindicator', 'evoker', 'ravager', 'illusioner'])
export const pillagerDefendRadius = 12

/**
 * A lone pillager dies to a few sword hits but keeps shooting a player who
 * runs. Close in on it only when it is alone and the player is healthy; a
 * patrol (several illagers) is a cover-and-wait situation instead.
 */
function evaluateIllagerDefend(state: QuickReflexState, skipIds?: ReadonlySet<number>): Extract<ReflexDecision, { type: 'defend' }> | undefined {
  if (state.health < 14 || state.enclosed) return undefined
  const nearbyIllagers = state.nearby.visibleHostiles.filter((entity) => illagers.has(entity.name) && entity.distance <= 24)
  if (nearbyIllagers.length !== 1) return undefined
  const target = nearbyIllagers[0]
  if (!target || target.name !== 'pillager' || target.id == null || skipIds?.has(target.id) || target.distance > pillagerDefendRadius) return undefined
  return { priority: 85, type: 'defend', reason: `lone pillager at ${target.distance.toFixed(1)}m`, targetId: target.id, targetName: target.name }
}

export interface RespawnThreatState extends QuickReflexState {
  justRespawned?: boolean
  deathSequence?: number
}

export const respawnThreatRadius = 16

/**
 * Right after a respawn the planner is usually still thinking while mobs that
 * camp the spawn point close in. Report the nearest visible hostile so the
 * supervisor can wall the player in once per death. Flying mobs count here:
 * a roofed shelter protects from phantoms even though running does not.
 */
export function evaluateRespawnThreat(state: RespawnThreatState, alreadyHandledDeathSequence?: number, radius = respawnThreatRadius): { name: string; distance: number } | undefined {
  if (!state.justRespawned || state.lifeState !== 'alive' || state.health <= 0) return undefined
  if (state.deathSequence !== undefined && state.deathSequence === alreadyHandledDeathSequence) return undefined
  if (state.inWater || state.inLava) return undefined
  return state.nearby.visibleHostiles
    .filter((entity) => entity.distance <= radius && entity.name !== 'bat')
    .sort((a, b) => a.distance - b.distance)[0]
}
