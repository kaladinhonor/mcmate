// Pure, clock-injected building blocks of the "play like a human" limits used
// by the strict server profile. Kept free of Mineflayer so they can be unit
// tested without a server.

export interface Clock {
  now(): number
  schedule(fn: () => void, ms: number): unknown
}

export const realClock: Clock = {
  now: () => Date.now(),
  schedule: (fn, ms) => {
    const timer = setTimeout(fn, ms)
    ;(timer as any).unref?.()
    return timer
  }
}

// ---------------------------------------------------------------- chat ----

/** Remove formatting codes / control characters and cap the length. */
export function sanitizeChat(message: string, maxLength: number): string {
  const cleaned = String(message ?? '')
    .replace(/§./gsu, '')
    .replace(/§/g, '')
    // C0/C1 controls, zero-width and bidi override characters.
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const chars = Array.from(cleaned)
  return chars.length > maxLength ? chars.slice(0, maxLength).join('').trimEnd() : cleaned
}

export interface ChatLimiterOptions {
  minIntervalMs: number
  maxLength: number
  duplicateWindowMs: number
  commandMinIntervalMs: number
  commandsPerMinute: number
  maxQueue?: number
}

export interface ChatSubmitResult {
  accepted: boolean
  code: 'QUEUED' | 'SENT' | 'CHAT_EMPTY' | 'CHAT_DUPLICATE' | 'CHAT_QUEUE_FULL' | 'CHAT_COORDINATES_BLOCKED' | 'AUTH_COMMAND_DENIED' | 'LOGIN_QUIET'
  text: string
  /** Expected delay before it is sent (0 = immediately). */
  delayMs: number
}

/**
 * Serial outgoing chat queue: at least `minIntervalMs` between any two
 * messages, slower spacing and a per-minute cap for slash commands, duplicate
 * suppression and a small bounded queue.
 */
export class ChatLimiter {
  private readonly queue: Array<{ text: string; command: boolean; send: (text: string) => void }> = []
  private lastSentAt = Number.NEGATIVE_INFINITY
  private lastCommandAt = Number.NEGATIVE_INFINITY
  private readonly commandTimes: number[] = []
  private readonly recent = new Map<string, number>()
  private pumpScheduled = false

  constructor(private readonly options: ChatLimiterOptions, private readonly clock: Clock = realClock) {}

  submit(message: string, send: (text: string) => void): ChatSubmitResult {
    const text = sanitizeChat(message, this.options.maxLength)
    if (!text) return { accepted: false, code: 'CHAT_EMPTY', text, delayMs: 0 }
    const at = this.clock.now()
    for (const [key, seenAt] of this.recent) if (at - seenAt >= this.options.duplicateWindowMs) this.recent.delete(key)
    const key = text.toLowerCase()
    if (this.options.duplicateWindowMs > 0 && (this.recent.has(key) || this.queue.some((entry) => entry.text.toLowerCase() === key))) {
      return { accepted: false, code: 'CHAT_DUPLICATE', text, delayMs: 0 }
    }
    if (this.queue.length >= (this.options.maxQueue ?? 6)) return { accepted: false, code: 'CHAT_QUEUE_FULL', text, delayMs: 0 }
    const command = text.startsWith('/')
    this.queue.push({ text, command, send })
    const delayMs = this.delayForQueueEnd(at)
    this.pump()
    const sentNow = !this.queue.some((entry) => entry.text === text)
    return { accepted: true, code: sentNow ? 'SENT' : 'QUEUED', text, delayMs: sentNow ? 0 : delayMs }
  }

  pending(): number {
    return this.queue.length
  }

  private earliestFor(command: boolean, at: number): number {
    let earliest = this.lastSentAt + this.options.minIntervalMs
    if (command) {
      earliest = Math.max(earliest, this.lastCommandAt + this.options.commandMinIntervalMs)
      while (this.commandTimes.length && at - this.commandTimes[0]! >= 60_000) this.commandTimes.shift()
      if (this.commandTimes.length >= this.options.commandsPerMinute) {
        earliest = Math.max(earliest, this.commandTimes[this.commandTimes.length - this.options.commandsPerMinute]! + 60_000)
      }
    }
    return earliest
  }

  private delayForQueueEnd(at: number): number {
    // Rough estimate for the caller; exact timing is decided by pump().
    let virtual = Math.max(at, this.lastSentAt + this.options.minIntervalMs)
    for (let index = 1; index < this.queue.length; index++) virtual += this.options.minIntervalMs
    return Math.max(0, virtual - at)
  }

  private pump = (): void => {
    this.pumpScheduled = false
    while (this.queue.length) {
      const at = this.clock.now()
      const head = this.queue[0]!
      const earliest = this.earliestFor(head.command, at)
      if (earliest > at) {
        if (!this.pumpScheduled) {
          this.pumpScheduled = true
          this.clock.schedule(this.pump, earliest - at)
        }
        return
      }
      this.queue.shift()
      this.lastSentAt = at
      if (head.command) { this.lastCommandAt = at; this.commandTimes.push(at) }
      this.recent.set(head.text.toLowerCase(), at)
      try { head.send(head.text) } catch { /* a failed send must not block the queue */ }
    }
  }
}

// -------------------------------------------------------------- attack ----

/** Vanilla 1.9+ attack speed (attacks per second) by held item. */
export function attackSpeedFor(itemName: string | null | undefined): number {
  const name = String(itemName ?? '')
  if (/_sword$/.test(name)) return 1.6
  if (name === 'trident') return 1.1
  if (name === 'mace') return 0.6
  if (/^(?:wooden|stone|copper)_axe$/.test(name)) return 0.8
  if (name === 'iron_axe') return 0.9
  if (/_axe$/.test(name)) return 1.0
  if (/_pickaxe$/.test(name)) return 1.2
  if (/_shovel$/.test(name)) return 1.0
  if (name === 'stone_hoe') return 2.0
  if (name === 'iron_hoe' || name === 'copper_hoe') return 3.0
  if (/^(?:diamond|netherite)_hoe$/.test(name)) return 4.0
  if (/_hoe$/.test(name)) return 1.0
  return 4.0
}

/** Full-charge cooldown for the held item in ms (1.9+ combat). */
export function attackCooldownMs(itemName: string | null | undefined): number {
  return Math.ceil(1000 / attackSpeedFor(itemName))
}

export class AttackLimiter {
  private lastAttackAt = Number.NEGATIVE_INFINITY

  constructor(private readonly maxCps: number, private readonly clock: Pick<Clock, 'now'> = realClock) {}

  intervalFor(itemName: string | null | undefined): number {
    return Math.max(Math.ceil(1000 / Math.max(0.1, this.maxCps)), attackCooldownMs(itemName))
  }

  /** Milliseconds until an attack with this item is allowed (0 = now). */
  waitMs(itemName: string | null | undefined): number {
    return Math.max(0, this.lastAttackAt + this.intervalFor(itemName) - this.clock.now())
  }

  /** Returns true and records the attack when it is allowed now. */
  tryAttack(itemName: string | null | undefined): boolean {
    if (this.waitMs(itemName) > 0) return false
    this.lastAttackAt = this.clock.now()
    return true
  }
}

// ---------------------------------------------------------------- look ----

const TICK_SECONDS = 0.05

/** Mineflayer physics yaw/pitch speed (rad/s) for a per-tick ceiling, with per-tick variation. */
export function lookSpeedForTick(maxDegPerTick: number, rand: () => number = Math.random): number {
  const factor = 0.72 + 0.28 * Math.min(1, Math.max(0, rand()))
  return (maxDegPerTick * factor * Math.PI / 180) / TICK_SECONDS
}

const wrapAngle = (angle: number): number => {
  let value = angle % (Math.PI * 2)
  if (value < -Math.PI) value += Math.PI * 2
  else if (value > Math.PI) value -= Math.PI * 2
  return value
}

/**
 * Model of one sent-rotation step: move toward the target by at most the
 * per-tick ceiling; intermediate steps get a small random sideways error, the
 * final step lands exactly on the target.
 */
export function stepLook(
  current: { yaw: number; pitch: number },
  target: { yaw: number; pitch: number },
  maxDegPerTick: number,
  jitterDeg: number,
  rand: () => number = Math.random
): { yaw: number; pitch: number; done: boolean } {
  const max = maxDegPerTick * Math.PI / 180
  const dYaw = wrapAngle(target.yaw - current.yaw)
  const dPitch = target.pitch - current.pitch
  const length = Math.hypot(dYaw, dPitch)
  if (length <= max) return { yaw: current.yaw + dYaw, pitch: target.pitch, done: true }
  const speed = max * (0.72 + 0.28 * rand())
  const jitter = (rand() * 2 - 1) * jitterDeg * Math.PI / 180
  const scale = speed / length
  // Jitter perpendicular to the motion, capped so the step stays under max.
  const perpYaw = -dPitch / length * jitter
  const perpPitch = dYaw / length * jitter
  let stepYaw = dYaw * scale + perpYaw
  let stepPitch = dPitch * scale + perpPitch
  const stepLength = Math.hypot(stepYaw, stepPitch)
  if (stepLength > max) { stepYaw *= max / stepLength; stepPitch *= max / stepLength }
  return { yaw: current.yaw + stepYaw, pitch: Math.max(-Math.PI / 2, Math.min(Math.PI / 2, current.pitch + stepPitch)), done: false }
}

export function lookDirection(yaw: number, pitch: number): Vec3Like {
  return { x: -Math.sin(yaw) * Math.cos(pitch), y: Math.sin(pitch), z: -Math.cos(yaw) * Math.cos(pitch) }
}

// ------------------------------------------------------------ geometry ----

export interface Vec3Like { x: number; y: number; z: number }
export interface Aabb { minX: number; minY: number; minZ: number; maxX: number; maxY: number; maxZ: number }

export function cellAabb(cell: Vec3Like): Aabb {
  return { minX: cell.x, minY: cell.y, minZ: cell.z, maxX: cell.x + 1, maxY: cell.y + 1, maxZ: cell.z + 1 }
}

export function entityAabb(position: Vec3Like, width = 0.6, height = 1.8): Aabb {
  const half = width / 2
  return { minX: position.x - half, minY: position.y, minZ: position.z - half, maxX: position.x + half, maxY: position.y + height, maxZ: position.z + half }
}

export function distanceToAabb(point: Vec3Like, box: Aabb): number {
  const dx = Math.max(box.minX - point.x, 0, point.x - box.maxX)
  const dy = Math.max(box.minY - point.y, 0, point.y - box.maxY)
  const dz = Math.max(box.minZ - point.z, 0, point.z - box.maxZ)
  return Math.hypot(dx, dy, dz)
}

/** Slab test: distance along `dir` (unit) to the box, or undefined when missed. */
export function rayAabbDistance(origin: Vec3Like, dir: Vec3Like, box: Aabb, maxDistance: number): number | undefined {
  let tMin = 0
  let tMax = maxDistance
  for (const axis of ['x', 'y', 'z'] as const) {
    const o = origin[axis]
    const d = dir[axis]
    const min = axis === 'x' ? box.minX : axis === 'y' ? box.minY : box.minZ
    const max = axis === 'x' ? box.maxX : axis === 'y' ? box.maxY : box.maxZ
    if (Math.abs(d) < 1e-9) {
      if (o < min || o > max) return undefined
      continue
    }
    let t1 = (min - o) / d
    let t2 = (max - o) / d
    if (t1 > t2) [t1, t2] = [t2, t1]
    tMin = Math.max(tMin, t1)
    tMax = Math.min(tMax, t2)
    if (tMin > tMax) return undefined
  }
  return tMin
}

/**
 * Voxel traversal (Amanatides & Woo) from `from` to `to`. Returns the cells in
 * order, including the start and end cells.
 */
export function cellsOnSegment(from: Vec3Like, to: Vec3Like, maxCells = 256): Vec3Like[] {
  const cells: Vec3Like[] = []
  let x = Math.floor(from.x), y = Math.floor(from.y), z = Math.floor(from.z)
  const endX = Math.floor(to.x), endY = Math.floor(to.y), endZ = Math.floor(to.z)
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z
  const stepX = Math.sign(dx), stepY = Math.sign(dy), stepZ = Math.sign(dz)
  const tDeltaX = stepX !== 0 ? Math.abs(1 / dx) : Infinity
  const tDeltaY = stepY !== 0 ? Math.abs(1 / dy) : Infinity
  const tDeltaZ = stepZ !== 0 ? Math.abs(1 / dz) : Infinity
  const frac = (value: number, step: number): number => step > 0 ? 1 - (value - Math.floor(value)) : value - Math.floor(value)
  let tMaxX = stepX !== 0 ? frac(from.x, stepX) * tDeltaX : Infinity
  let tMaxY = stepY !== 0 ? frac(from.y, stepY) * tDeltaY : Infinity
  let tMaxZ = stepZ !== 0 ? frac(from.z, stepZ) * tDeltaZ : Infinity
  cells.push({ x, y, z })
  while ((x !== endX || y !== endY || z !== endZ) && cells.length < maxCells) {
    if (tMaxX <= tMaxY && tMaxX <= tMaxZ) {
      if (tMaxX > 1) break
      x += stepX; tMaxX += tDeltaX
    } else if (tMaxY <= tMaxZ) {
      if (tMaxY > 1) break
      y += stepY; tMaxY += tDeltaY
    } else {
      if (tMaxZ > 1) break
      z += stepZ; tMaxZ += tDeltaZ
    }
    cells.push({ x, y, z })
  }
  return cells
}

const sameCell = (a: Vec3Like, b: Vec3Like): boolean => a.x === b.x && a.y === b.y && a.z === b.z

/** True when the ray from `eye` reaches `point` (inside `target`) before any blocking cell. */
export function rayReachesCell(eye: Vec3Like, point: Vec3Like, target: Vec3Like, isBlocking: (cell: Vec3Like) => boolean): boolean {
  const cells = cellsOnSegment(eye, point)
  for (let index = 0; index < cells.length; index++) {
    const cell = cells[index]!
    if (sameCell(cell, target)) return true
    // The eye's own cell never hides anything (the player stands in it).
    if (index > 0 && isBlocking(cell)) return false
  }
  return false
}

/**
 * Is any part of block cell `target` visible from `eye`? Samples the centre and
 * the centres of the faces that point toward the eye (slightly inset).
 */
export function isCellVisible(eye: Vec3Like, target: Vec3Like, isBlocking: (cell: Vec3Like) => boolean): boolean {
  const cx = target.x + 0.5, cy = target.y + 0.5, cz = target.z + 0.5
  const inset = 0.49
  const points: Vec3Like[] = [{ x: cx, y: cy, z: cz }]
  if (eye.x < target.x) points.push({ x: cx - inset, y: cy, z: cz })
  if (eye.x > target.x + 1) points.push({ x: cx + inset, y: cy, z: cz })
  if (eye.y < target.y) points.push({ x: cx, y: cy - inset, z: cz })
  if (eye.y > target.y + 1) points.push({ x: cx, y: cy + inset, z: cz })
  if (eye.z < target.z) points.push({ x: cx, y: cy, z: cz - inset })
  if (eye.z > target.z + 1) points.push({ x: cx, y: cy, z: cz + inset })
  return points.some((point) => rayReachesCell(eye, point, target, isBlocking))
}

// ---------------------------------------------------- window click pace ----

export const PACED_CLICK_PACKETS = new Set(['window_click'])
/** Action packets that must stay ordered behind delayed clicks. */
export const ORDERED_ACTION_PACKETS = new Set([
  'window_click', 'close_window', 'held_item_slot', 'set_creative_slot', 'craft_recipe_request',
  'enchant_item', 'container_button_click', 'select_trade', 'name_item', 'block_dig', 'player_action',
  'block_place', 'use_item_on', 'use_item', 'use_entity', 'interact', 'arm_animation', 'swing', 'pick_item',
  // 26.3 names (P8): attack has its own packet, the swing is punch
  'attack', 'punch'
])

/**
 * Keeps at least a random 90..150 ms between window clicks. Later action
 * packets wait behind delayed clicks so the server sees the same order the
 * client produced (equip -> dig must not become dig -> equip). Movement and
 * keep-alive packets are never delayed.
 */
export class PacketPacer {
  private readonly queue: Array<{ name: string; send: () => void }> = []
  private idleWaiters: Array<() => void> = []
  private lastClickAt = Number.NEGATIVE_INFINITY
  private nextGap: number
  private scheduled = false

  constructor(
    private readonly minMs: number,
    private readonly maxMs: number,
    private readonly clock: Clock = realClock,
    private readonly rand: () => number = Math.random
  ) {
    this.nextGap = this.randomGap()
  }

  /** Returns true when the packet was sent synchronously. */
  write(name: string, send: () => void): boolean {
    if (this.maxMs <= 0 || !ORDERED_ACTION_PACKETS.has(name)) { send(); return true }
    if (this.queue.length === 0) {
      if (!PACED_CLICK_PACKETS.has(name)) { send(); return true }
      if (this.clock.now() - this.lastClickAt >= this.nextGap) {
        this.markClick()
        send()
        return true
      }
    }
    this.queue.push({ name, send })
    this.schedule()
    return false
  }

  pending(): number {
    return this.queue.length
  }

  /**
   * Gorev 20 A28(1): resolves once every queued action packet went out. Look/position packets are never queued, so an
   * action that depends on the current rotation (block_place after an aim) waits here first; otherwise it would
   * leave behind the queued clicks with whatever rotation was sent in between.
   */
  idle(): Promise<void> {
    if (this.queue.length === 0) return Promise.resolve()
    return new Promise((resolve) => { this.idleWaiters.push(resolve) })
  }

  /** Drop queued packets (disconnect). */
  clear(): void {
    this.queue.length = 0
    this.wakeIdle()
  }

  private wakeIdle(): void {
    if (this.queue.length || !this.idleWaiters.length) return
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const resolve of waiters) resolve()
  }

  private randomGap(): number {
    return this.minMs + (this.maxMs - this.minMs) * Math.min(1, Math.max(0, this.rand()))
  }

  private markClick(): void {
    this.lastClickAt = this.clock.now()
    this.nextGap = this.randomGap()
  }

  private schedule(): void {
    if (this.scheduled) return
    this.scheduled = true
    const head = this.queue[0]
    const wait = head && PACED_CLICK_PACKETS.has(head.name) ? Math.max(0, this.lastClickAt + this.nextGap - this.clock.now()) : 0
    this.clock.schedule(this.drain, wait)
  }

  private drain = (): void => {
    this.scheduled = false
    while (this.queue.length) {
      const head = this.queue[0]!
      if (PACED_CLICK_PACKETS.has(head.name)) {
        if (this.clock.now() - this.lastClickAt < this.nextGap) { this.schedule(); return }
        this.markClick()
      }
      this.queue.shift()
      try { head.send() } catch { /* connection closed */ }
    }
    this.wakeIdle()
  }
}

// ---------------------------------------------------------- sprint gate ----

/** Sprint permission window opened by escape/flee reflexes. */
export class SprintWindow {
  private until = 0
  constructor(private readonly clock: Pick<Clock, 'now'> = realClock) {}
  open(ms: number): void { this.until = Math.max(this.until, this.clock.now() + ms) }
  close(): void { this.until = 0 }
  active(): boolean { return this.clock.now() < this.until }
}
