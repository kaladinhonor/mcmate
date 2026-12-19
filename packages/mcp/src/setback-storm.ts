// Gorev 7 (SONRAYA §0): "geri cekme firtinasi" bekcisi.
// D5'te bot 9 sn'de 158 Simulation alip VL 150 ile atildi; sunucu (Grim) her tik geri cekerken bot ayni
// hareketi surdurmus gorunuyordu. Bu modul sunucudan gelen konum duzeltmelerini (`position` paketi) sayar:
// kisa pencerede cok duzeltme (varsayilan 1 sn'de >= 5) ya da daha yavas ama uzun seri (5 sn'de >= 8)
// "firtina" sayilir. Firtinada cagiran (mcp-server.ts) hareketi birakir, pathfinder'i durdurur, aktif isi
// SETBACK_STORM ile bitirir; bekci de tutma suresince (1,5 sn) her fizik tikinde tuslari birakir.
// Sayilmayanlar: giris/dogma/olum sonrasi muafiyet suresi (8 sn), buyuk isinlanmalar (> 8 blok; /tp,
// AuthMe, boyut degisimi), tutma sirasinda gelen duzeltmeler (ayri sayilir).
// Saf mantik (SetbackStormDetector) saat enjekte edilerek test edilir; attachSetbackGuard Mineflayer botuna baglar.
// Anahtar: MCMATE_SETBACK_GUARD=0 (eski adi MCAI_SETBACK_BEKCI) kapatir. Esikler: MCAI_SETBACK_BURST="5/1000", MCAI_SETBACK_LONG="8/5000",
// MCAI_SETBACK_HOLD_MS=1500, MCAI_SETBACK_BIG_BLOCKS=8, MCAI_SETBACK_GRACE_MS=8000.

import { createRequire } from 'node:module'

const GuardVec3 = createRequire(import.meta.url)('vec3').Vec3 as new (x: number, y: number, z: number) => { x: number; y: number; z: number }

export interface SetbackStormOptions {
  /** Short rule: at least burstCount corrections within burstWindowMs. */
  burstCount: number
  burstWindowMs: number
  /** Long rule: at least longCount corrections within longWindowMs (slower but sustained series). */
  longCount: number
  longWindowMs: number
  /** A correction moving the bot further than this (blocks) is a teleport, not a setback. */
  bigTeleportBlocks: number
  /** After login / spawn / respawn, corrections are not counted for this long. */
  graceMs: number
  /** Movement is held back this long after a storm (doubles for a repeat within repeatWindowMs). */
  holdMs: number
  maxHoldMs: number
  repeatWindowMs: number
  /** How many recent corrections a storm report carries. */
  keep: number
  /** Gorev 9 VL budget guard: at least budgetStorms storms within budgetWindowMs = critical (hold maxHoldMs). */
  budgetStorms: number
  budgetWindowMs: number
}

export const DEFAULT_SETBACK_STORM_OPTIONS: SetbackStormOptions = {
  burstCount: 5,
  burstWindowMs: 1_000,
  longCount: 8,
  longWindowMs: 5_000,
  bigTeleportBlocks: 8,
  graceMs: 8_000,
  holdMs: 1_500,
  maxHoldMs: 8_000,
  repeatWindowMs: 30_000,
  keep: 10,
  budgetStorms: 2,
  budgetWindowMs: 5_000
}

/** One server position correction, as differences only (never coordinates). */
export interface CorrectionSample {
  /** Distance the correction moved the bot (blocks). */
  dist: number
  /** Horizontal part of the move (blocks). */
  horiz?: number
  /** Vertical part (signed, blocks; negative = pulled down). */
  dy?: number
  /** Speed the bot had before the correction (blocks/tick). */
  speed?: number
  onGround?: boolean
  /** Active movement keys, e.g. "forward+jump" ("-" = none). */
  controls?: string
  /** Skill / job owning the body at that moment (filled by the caller). */
  skill?: string
}

export interface CorrectionRecord extends CorrectionSample { at: number }

export interface SetbackStormInfo {
  rule: 'burst' | 'long'
  /** Counted corrections inside the window that fired. */
  count: number
  windowMs: number
  /** Time from the first to the last counted correction in that window. */
  spanMs: number
  holdMs: number
  /** Storms within repeatWindowMs, this one included. */
  repeat: number
  /** Summary of the last corrections: delay to the previous one and move size (differences, no coordinates). */
  recent: Array<{ dtMs: number; dist: number; horiz?: number; dy?: number; speed?: number; onGround?: boolean; controls?: string }>
  meanDist: number
  maxDist: number
  skill?: string
  /**
   * Gorev 9: 'critical' when >= budgetStorms storms fell within budgetWindowMs (B'/A1: the second storm
   * came 1,7 s after the first, the kick 3-6 s later). The hold is then maxHoldMs at once.
   */
  budget?: 'critical'
  /** Gorev 9: filled by the guard. Water state at the storm and whether a short shore exit was planned. */
  water?: { inWater: boolean; exit: 'planned' | 'no_target' | 'off' | 'dry' }
}

export type RecordOutcome =
  | { counted: false; reason: 'disabled' | 'grace' | 'big_teleport' | 'holding' }
  | { counted: true; storm?: SetbackStormInfo }

const round = (value: number, digits = 3): number => {
  const f = 10 ** digits
  return Math.round(value * f) / f
}

export class SetbackStormDetector {
  readonly options: SetbackStormOptions
  private readonly corrections: CorrectionRecord[] = []
  private graceUntil = 0
  private holdUntil = 0
  private readonly storms: number[] = []
  private totals = { counted: 0, grace: 0, bigTeleport: 0, duringHold: 0, storms: 0 }
  private lastStorm?: SetbackStormInfo & { at: number }
  /** Gorev 10: times of every server setback that is not grace/teleport (holds included) for the VL budget (self-quit.ts). */
  private readonly setbackTimes: number[] = []

  constructor(options: Partial<SetbackStormOptions> = {}, private readonly now: () => number = Date.now, readonly enabled = true) {
    this.options = { ...DEFAULT_SETBACK_STORM_OPTIONS, ...options }
  }

  /** Login, spawn, respawn, dimension change: the next graceMs of corrections are expected teleports. */
  noteGrace(ms = this.options.graceMs): void {
    this.graceUntil = Math.max(this.graceUntil, this.now() + ms)
    this.corrections.length = 0
  }

  holding(): boolean { return this.now() < this.holdUntil }
  holdRemainingMs(): number { return Math.max(0, this.holdUntil - this.now()) }

  record(sample: CorrectionSample): RecordOutcome {
    if (!this.enabled) return { counted: false, reason: 'disabled' }
    const at = this.now()
    if (at < this.graceUntil) { this.totals.grace++; return { counted: false, reason: 'grace' } }
    if (sample.dist > this.options.bigTeleportBlocks) {
      this.totals.bigTeleport++
      // A real teleport starts a new situation: older small corrections no longer belong to a series.
      this.corrections.length = 0
      return { counted: false, reason: 'big_teleport' }
    }
    this.noteSetback(at)
    if (at < this.holdUntil) { this.totals.duringHold++; return { counted: false, reason: 'holding' } }
    this.totals.counted++
    this.corrections.push({ ...sample, at })
    const horizon = Math.max(this.options.burstWindowMs, this.options.longWindowMs)
    while (this.corrections.length && at - this.corrections[0]!.at > horizon) this.corrections.shift()

    const inWindow = (windowMs: number): CorrectionRecord[] => this.corrections.filter((c) => at - c.at <= windowMs)
    const burst = inWindow(this.options.burstWindowMs)
    let rule: SetbackStormInfo['rule'] | undefined
    let window: CorrectionRecord[] = []
    if (burst.length >= this.options.burstCount) { rule = 'burst'; window = burst } else {
      const long = inWindow(this.options.longWindowMs)
      if (long.length >= this.options.longCount) { rule = 'long'; window = long }
    }
    if (!rule) return { counted: true }

    while (this.storms.length && at - this.storms[0]! > this.options.repeatWindowMs) this.storms.shift()
    this.storms.push(at)
    const repeat = this.storms.length
    const recentStorms = this.storms.filter((t) => at - t <= this.options.budgetWindowMs).length
    const critical = recentStorms >= this.options.budgetStorms
    const holdMs = critical ? this.options.maxHoldMs : Math.min(this.options.maxHoldMs, this.options.holdMs * 2 ** (repeat - 1))
    this.holdUntil = at + holdMs
    this.totals.storms++
    const recentRecords = this.corrections.slice(-this.options.keep)
    const recent = recentRecords.map((c, index) => {
      const previous = index > 0 ? recentRecords[index - 1] : this.corrections[this.corrections.length - recentRecords.length - 1]
      return {
        dtMs: previous ? c.at - previous.at : 0,
        dist: round(c.dist),
        ...(c.horiz !== undefined ? { horiz: round(c.horiz) } : {}),
        ...(c.dy !== undefined ? { dy: round(c.dy) } : {}),
        ...(c.speed !== undefined ? { speed: round(c.speed) } : {}),
        ...(c.onGround !== undefined ? { onGround: c.onGround } : {}),
        ...(c.controls !== undefined ? { controls: c.controls } : {})
      }
    })
    const dists = window.map((c) => c.dist)
    const info: SetbackStormInfo = {
      rule,
      count: window.length,
      windowMs: rule === 'burst' ? this.options.burstWindowMs : this.options.longWindowMs,
      spanMs: window.length ? window[window.length - 1]!.at - window[0]!.at : 0,
      holdMs,
      repeat,
      recent,
      meanDist: round(dists.reduce((a, b) => a + b, 0) / Math.max(1, dists.length)),
      maxDist: round(Math.max(0, ...dists)),
      ...(sample.skill ? { skill: sample.skill } : {}),
      ...(critical ? { budget: 'critical' as const } : {})
    }
    this.lastStorm = { ...info, at }
    // The series is answered; the next storm needs a fresh series after the hold.
    this.corrections.length = 0
    return { counted: true, storm: info }
  }

  private noteSetback(at: number): void {
    this.setbackTimes.push(at)
    while (this.setbackTimes.length && at - this.setbackTimes[0]! > 600_000) this.setbackTimes.shift()
  }

  /** Gorev 10: server setbacks (grace and big teleports excluded, hold included) in the last windowMs (max 600 s). */
  recentCorrections(windowMs: number): number {
    const at = this.now()
    let n = 0
    for (let i = this.setbackTimes.length - 1; i >= 0 && at - this.setbackTimes[i]! <= windowMs; i--) n++
    return n
  }

  stats(): { counted: number; grace: number; bigTeleport: number; duringHold: number; storms: number; holding: boolean; lastStormAt?: number } {
    return { ...this.totals, holding: this.holding(), ...(this.lastStorm ? { lastStormAt: this.lastStorm.at } : {}) }
  }
}

/** "5/1000" -> [5, 1000]; bad input -> fallback. */
export function parseCountWindow(text: string | undefined, fallback: [number, number]): [number, number] {
  const m = /^\s*(\d+)\s*\/\s*(\d+)\s*$/.exec(text ?? '')
  if (!m) return fallback
  const count = Number(m[1])
  const ms = Number(m[2])
  if (!(count >= 2 && count <= 1_000) || !(ms >= 100 && ms <= 120_000)) return fallback
  return [count, ms]
}

export function setbackStormOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): { enabled: boolean; options: SetbackStormOptions } {
  const d = DEFAULT_SETBACK_STORM_OPTIONS
  const num = (key: string, fallback: number, min: number, max: number): number => {
    const v = Number(env[key])
    return env[key] !== undefined && env[key] !== '' && Number.isFinite(v) && v >= min && v <= max ? v : fallback
  }
  const [burstCount, burstWindowMs] = parseCountWindow(env.MCAI_SETBACK_BURST, [d.burstCount, d.burstWindowMs])
  const [longCount, longWindowMs] = parseCountWindow(env.MCAI_SETBACK_LONG, [d.longCount, d.longWindowMs])
  return {
    enabled: (env.MCMATE_SETBACK_GUARD ?? env.MCAI_SETBACK_BEKCI) !== '0',
    options: {
      ...d,
      burstCount, burstWindowMs, longCount, longWindowMs,
      holdMs: num('MCAI_SETBACK_HOLD_MS', d.holdMs, 0, 10_000),
      bigTeleportBlocks: num('MCAI_SETBACK_BIG_BLOCKS', d.bigTeleportBlocks, 1, 1_000),
      graceMs: num('MCAI_SETBACK_GRACE_MS', d.graceMs, 0, 60_000)
    }
  }
}

/** Where a `position` packet moves the bot from `pos` (1.20.5+ flag object or legacy bitmask). */
export function correctionDelta(pos: { x: number; y: number; z: number }, packet: any): { dx: number; dy: number; dz: number } | undefined {
  if (!packet || !pos) return undefined
  const px = Number(packet.x); const py = Number(packet.y); const pz = Number(packet.z)
  if (![px, py, pz, pos.x, pos.y, pos.z].every(Number.isFinite)) return undefined
  const flags = packet.flags
  const rel = typeof flags === 'object' && flags !== null
    ? { x: Boolean(flags.x), y: Boolean(flags.y), z: Boolean(flags.z) }
    : { x: (Number(flags) & 1) !== 0, y: (Number(flags) & 2) !== 0, z: (Number(flags) & 4) !== 0 }
  return {
    dx: rel.x ? px : px - pos.x,
    dy: rel.y ? py : py - pos.y,
    dz: rel.z ? pz : pz - pos.z
  }
}

/**
 * Supervisor game event for a storm (Gorev 7 D devri). Off by default: the supervisor's notification
 * table routes unknown kinds to a model turn ('later'), so the push waits until bot/notifications.json has
 * `setback_storm: {bildirim: null, model: "baglam"}`; then MCMATE_SETBACK_EVENT=1 (older name MCAI_SETBACK_OLAY). The job result
 * (job_failed, code SETBACK_STORM) reaches the model either way. No coordinates in the event.
 */
export function setbackStormPushEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.MCMATE_SETBACK_EVENT ?? env.MCAI_SETBACK_OLAY) === '1'
}

export function setbackStormPushEvent(info: SetbackStormInfo, user: string): { kind: 'setback_storm'; user: string; text: string; priority: 'later'; data: Record<string, unknown> } {
  return {
    kind: 'setback_storm',
    user,
    text: `Sunucu ${info.count} kez geri cekti (${(info.spanMs / 1000).toFixed(1)} sn, ${info.rule}); hareket ${(info.holdMs / 1000).toFixed(1)} sn durduruldu${info.skill ? `, is: ${info.skill}` : ''}`,
    priority: 'later',
    data: { rule: info.rule, count: info.count, spanMs: info.spanMs, holdMs: info.holdMs, repeat: info.repeat, skill: info.skill ?? null, meanDist: info.meanDist, maxDist: info.maxDist }
  }
}

// ---- Gorev 9: water defence layer ------------------------------------------------------------
// The three Gorev 7 deney kicks all began in (mostly flowing, underground) water. Holding still there is
// not safe (the current pushes every tick: B' storm 2 had keys "-" and still 0,014 per tick), the
// "breathe" path pressed jump through the hold, and the model called escape_danger right after the storm.
// These helpers are pure (tested in setback-storm.test.ts); attachSetbackGuard and mineflayer-body use them.

/** Bubbles (0..20 HUD count) below which drowning beats the hold: swimming up is allowed then. */
export const SETBACK_CRITICAL_AIR = 4

/** MCMATE_SETBACK_WATER_EXIT=0 (older name MCAI_SETBACK_SU_CIKIS) turns the short shore exit during a hold off (default on). */
export function setbackWaterExitEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return (env.MCMATE_SETBACK_WATER_EXIT ?? env.MCAI_SETBACK_SU_CIKIS) !== '0'
}

/**
 * Which emergency reflex may keep moving through a storm hold. Lava/fire: always (dying there is
 * worse than a kick risk). Water: only when the air is really critical (< SETBACK_CRITICAL_AIR bubbles);
 * otherwise the guard's own shore exit (or the hold) owns the body. Old rule (any escape_water):
 * MCMATE_SETBACK_WATER_REFLEX_LEGACY=1 (older name MCAI_SETBACK_SU_REFLEKS_ESKI).
 */
export function emergencyMoveAllowed(decisionType: string | undefined, air: number | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  if (decisionType === 'escape_hazard') return true
  if (decisionType !== 'escape_water') return false
  if ((env.MCMATE_SETBACK_WATER_REFLEX_LEGACY ?? env.MCAI_SETBACK_SU_REFLEKS_ESKI) === '1') return true
  return typeof air === 'number' && air < SETBACK_CRITICAL_AIR
}

/**
 * Rule for the breathe / swim-up primitives (reflexes.ts escape_water -> survival.escape_danger
 * surface -> breathe/swimUp): while a storm hold is active they must not press jump, unless the air is
 * critical (< SETBACK_CRITICAL_AIR bubbles). True = jump is blocked now.
 */
export function holdBlocksSwimJump(holding: boolean, air: number | undefined): boolean {
  if (!holding) return false
  return !(typeof air === 'number' && air < SETBACK_CRITICAL_AIR)
}

/** Read-only hold view the guard puts on the bot (non-enumerable `__mcaiSetbackHold`). */
export interface SetbackHoldView { holding(): boolean; remainingMs(): number; exitActive(): boolean }
export function setbackHoldView(bot: any): SetbackHoldView | undefined {
  const view = bot?.__mcaiSetbackHold
  return view && typeof view.holding === 'function' ? view as SetbackHoldView : undefined
}

/** Tool-result text for a storm (the model reads it). No coordinates. */
export function setbackStormMessage(info: SetbackStormInfo): string {
  const parts = [
    `server pulled the bot back ${info.count}x in ${(info.spanMs / 1000).toFixed(1)} s (anti-cheat setbacks, ${info.rule} rule); all movement stopped and held ${(info.holdMs / 1000).toFixed(1)} s.`,
    'Until the hold ends call no movement skill (escape_danger included).'
  ]
  if (info.budget === 'critical') parts.push('VL budget critical (2 storms in 5 s): another storm risks a kick.')
  if (info.water?.exit === 'planned') parts.push('In water: the guard swims to the nearest shore during the hold.')
  else if (info.water?.inWater) parts.push('In water, no shore in reach.')
  parts.push('Then do not repeat the same move from this spot: go another way, leave the water, or do something else.')
  return parts.join(' ')
}

export interface WaterExitCell { x: number; y: number; z: number; score: number }
interface GuardBlock { name: string; boundingBox: string }
const wetBlock = /water|bubble_column|kelp|seagrass/
const exitFloorHazard = /^(?:lava|fire|soul_fire|magma_block|cactus|campfire|soul_campfire|powder_snow|sweet_berry_bush|pointed_dripstone)$/

/** Feet or eye cell is water (or the physics flag says so). */
export function botInWater(blockAt: (x: number, y: number, z: number) => GuardBlock | null | undefined, pos: { x: number; y: number; z: number }, physicsFlag?: boolean): boolean {
  if (physicsFlag) return true
  const fx = Math.floor(pos.x), fz = Math.floor(pos.z)
  const feet = blockAt(fx, Math.floor(pos.y), fz)
  const eye = blockAt(fx, Math.floor(pos.y + 1.62), fz)
  return wetBlock.test(feet?.name ?? '') || wetBlock.test(eye?.name ?? '')
}

/**
 * Shore cells for a short exit: solid non-hazard floor, feet and head cells empty and dry, within
 * `radius` blocks horizontally, floor at the feet level, one up or one down. Nearest first; a rise
 * costs extra (it needs the jump-out-of-water push, which Grim rejected in B'), deep water around the
 * target costs a little.
 */
export function waterExitCells(blockAt: (x: number, y: number, z: number) => GuardBlock | null | undefined, pos: { x: number; y: number; z: number }, radius = 4): WaterExitCell[] {
  const bx = Math.floor(pos.x), by = Math.floor(pos.y), bz = Math.floor(pos.z)
  const dry = (b: GuardBlock | null | undefined): boolean => !!b && b.boundingBox === 'empty' && !wetBlock.test(b.name) && !/lava|fire/.test(b.name)
  const floor = (b: GuardBlock | null | undefined): boolean => !!b && b.boundingBox === 'block' && !exitFloorHazard.test(b.name)
  const out: WaterExitCell[] = []
  for (let dx = -radius; dx <= radius; dx++) for (let dz = -radius; dz <= radius; dz++) for (const dy of [0, -1, 1]) {
    if (dx === 0 && dz === 0) continue
    const x = bx + dx, y = by + dy, z = bz + dz
    if (!floor(blockAt(x, y - 1, z)) || !dry(blockAt(x, y, z)) || !dry(blockAt(x, y + 1, z))) continue
    const horizontal = Math.hypot(x + 0.5 - pos.x, z + 0.5 - pos.z)
    if (horizontal > radius + 0.5) continue
    out.push({ x, y, z, score: horizontal + Math.max(0, y - by) * 2 })
  }
  return out.sort((a, b) => a.score - b.score)
}

/**
 * One tick of the shore exit: face the target and walk; jump only right at the bank when the target
 * floor is higher (vanilla needs the out-of-water push to climb a one block bank). No sprint, ever.
 * done = out of water, at the target, or out of ticks.
 */
export function waterExitStep(pos: { x: number; y: number; z: number }, target: { x: number; y: number; z: number }, ticks: number, inWater: boolean, maxTicks = 40): { done: boolean; yaw: number; forward: boolean; jump: boolean } {
  const tx = target.x + 0.5, tz = target.z + 0.5
  const dx = tx - pos.x, dz = tz - pos.z
  const horizontal = Math.hypot(dx, dz)
  // Mineflayer yaw: 0 = facing -Z (north), increasing counter-clockwise.
  const yaw = Math.atan2(-dx, -dz)
  if (!inWater || ticks >= maxTicks || horizontal < 0.3) return { done: true, yaw, forward: false, jump: false }
  const rise = target.y > Math.floor(pos.y + 0.2)
  return { done: false, yaw, forward: true, jump: rise && horizontal < 1.3 }
}

const CONTROL_KEYS = ['forward', 'back', 'left', 'right', 'jump', 'sprint', 'sneak'] as const

export interface SetbackGuardHooks {
  onStorm(info: SetbackStormInfo): void
  /** Skill/job owning the body, for the report. */
  activeSkill?(): string | undefined
  /** True while an emergency reflex may move during a hold (lava, drowning). */
  movementAllowed?(): boolean
  onCorrection?(outcome: RecordOutcome, sample: CorrectionSample): void
  /** Gorev 9: allow the short shore exit when a storm hits in water (default: setbackWaterExitEnabled()). */
  waterExit?: boolean
}

/**
 * Hook a Mineflayer bot: count incoming `position` packets (before the physics plugin applies them),
 * grace on login/spawn/respawn, and during a hold release the movement keys and the pathfinder goal on
 * every physics tick. Returns a detach function. Idempotent per bot (a second call returns a no-op).
 */
export function attachSetbackGuard(bot: any, detector: SetbackStormDetector, hooks: SetbackGuardHooks): () => void {
  if (!bot || !detector.enabled) return () => undefined
  if (bot.__mcaiSetbackGuard) return () => undefined
  const client = bot._client
  if (!client || typeof client.on !== 'function') return () => undefined
  Object.defineProperty(bot, '__mcaiSetbackGuard', { value: true, enumerable: false, configurable: true })
  const onPosition = (packet: any): void => {
    try {
      const entity = bot.entity
      if (!entity?.position) return
      const delta = correctionDelta(entity.position, packet)
      if (!delta) return
      const horiz = Math.hypot(delta.dx, delta.dz)
      const velocity = entity.velocity
      const controls = CONTROL_KEYS.filter((key) => bot.controlState?.[key]).join('+') || '-'
      const sample: CorrectionSample = {
        dist: Math.hypot(horiz, delta.dy),
        horiz,
        dy: delta.dy,
        speed: velocity ? Math.hypot(Number(velocity.x) || 0, Number(velocity.z) || 0) : undefined,
        onGround: Boolean(entity.onGround),
        controls,
        skill: hooks.activeSkill?.()
      }
      if (typeof bot.health === 'number' && bot.health <= 0) return
      const outcome = detector.record(sample)
      hooks.onCorrection?.(outcome, sample)
      if (outcome.counted && outcome.storm) {
        exit = undefined
        if (!hooks.movementAllowed?.()) releaseMovement()
        const storm = outcome.storm
        try { storm.water = planExit(entity) } catch { /* the hold still applies */ }
        hooks.onStorm(storm)
      }
    } catch { /* a guard must never break packet handling */ }
  }
  const releaseMovement = (): void => {
    try { bot.clearControlStates?.() } catch { /* best effort */ }
    try { if (bot.pathfinder?.goal || bot.pathfinder?.isMoving?.()) bot.pathfinder.setGoal(null) } catch { /* best effort */ }
  }
  // Gorev 9: in water a still hold is not still (the current pushes every tick); swim a few blocks to
  // the nearest shore instead, at most 2 s, walk speed, no sprint. MCMATE_SETBACK_WATER_EXIT=0: plain hold.
  const waterExitOn = hooks.waterExit ?? setbackWaterExitEnabled()
  let exit: { target: { x: number; y: number; z: number }; ticks: number } | undefined
  const blockAt = (x: number, y: number, z: number): GuardBlock | null | undefined => {
    if (typeof bot.blockAt !== 'function') return undefined
    return bot.blockAt(new GuardVec3(x, y, z)) as GuardBlock | null | undefined
  }
  const wet = (entity: any): boolean => botInWater(blockAt, entity.position, Boolean(entity.isInWater))
  const planExit = (entity: any): NonNullable<SetbackStormInfo['water']> => {
    const inWater = wet(entity)
    if (!inWater) return { inWater, exit: 'dry' }
    if (!waterExitOn) return { inWater, exit: 'off' }
    const target = waterExitCells(blockAt, entity.position)[0]
    if (!target) return { inWater, exit: 'no_target' }
    exit = { target, ticks: 0 }
    return { inWater, exit: 'planned' }
  }
  const onTick = (): void => {
    if (!detector.holding()) { exit = undefined; return }
    if (hooks.movementAllowed?.()) return
    if (exit) {
      try {
        const entity = bot.entity
        const step = waterExitStep(entity.position, exit.target, exit.ticks++, wet(entity))
        if (!step.done) {
          if (bot.pathfinder?.goal) bot.pathfinder.setGoal(null)
          void bot.look?.(step.yaw, 0, true)
          for (const key of CONTROL_KEYS) {
            const want = key === 'forward' ? step.forward : key === 'jump' ? step.jump : false
            if (Boolean(bot.controlState?.[key]) !== want) bot.setControlState?.(key, want)
          }
          return
        }
      } catch { /* fall back to the plain hold */ }
      exit = undefined
    }
    const moving = CONTROL_KEYS.some((key) => bot.controlState?.[key])
    if (moving || bot.pathfinder?.goal) releaseMovement()
  }
  Object.defineProperty(bot, '__mcaiSetbackHold', {
    value: { holding: () => detector.holding(), remainingMs: () => detector.holdRemainingMs(), exitActive: () => exit !== undefined } satisfies SetbackHoldView,
    enumerable: false,
    configurable: true
  })
  const onGrace = (): void => detector.noteGrace()
  // Mineflayer's physics plugin registered its own 'position' listener at injection: run first to see the old position.
  if (typeof client.prependListener === 'function') client.prependListener('position', onPosition)
  else client.on('position', onPosition)
  bot.on?.('physicsTick', onTick)
  bot.on?.('login', onGrace)
  bot.on?.('spawn', onGrace)
  bot.on?.('respawn', onGrace)
  bot.on?.('death', onGrace)
  detector.noteGrace()
  return () => {
    client.removeListener?.('position', onPosition)
    bot.removeListener?.('physicsTick', onTick)
    for (const event of ['login', 'spawn', 'respawn', 'death']) bot.removeListener?.(event, onGrace)
    try { delete bot.__mcaiSetbackGuard } catch { /* best effort */ }
    try { delete bot.__mcaiSetbackHold } catch { /* best effort */ }
  }
}
