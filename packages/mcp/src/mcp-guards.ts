// Small, pure pieces of the MCP server's safety logic, kept separate so they
// can be unit tested without a live Minecraft connection.

export interface FailureEntry { count: number; lastCode: string; lastMessage: string; lastAt: number }

/**
 * Remembers retryable failures per (skill, params, environment) key. After
 * `blockAfter` identical failures the next identical call is refused without
 * executing, so an unreachable target cannot be retried forever.
 */
export class FailureLedger {
  private readonly entries = new Map<string, FailureEntry>()

  constructor(private readonly blockAfter = 2, private readonly capacity = 256) {}

  get(key: string): FailureEntry | undefined {
    return this.entries.get(key)
  }

  shouldBlock(key: string): FailureEntry | undefined {
    const entry = this.entries.get(key)
    return entry && entry.count >= this.blockAfter ? entry : undefined
  }

  remember(key: string, result: { code: string; message: string }, at = Date.now()): FailureEntry {
    const previous = this.entries.get(key)
    if (previous) this.entries.delete(key)
    const entry = { count: (previous?.count ?? 0) + 1, lastCode: result.code, lastMessage: result.message, lastAt: at }
    this.entries.set(key, entry)
    while (this.entries.size > this.capacity) this.entries.delete(this.entries.keys().next().value!)
    return entry
  }

  delete(key: string): void {
    this.entries.delete(key)
  }
}

/**
 * Only real, retryable failures go into the repeated-failure ledger. A
 * *_PROGRESS code is partial success (two progress legs ending in the same
 * 2x2x2 cell used to block the third call), and LOGIN_QUIET is a timed
 * refusal right after joining that says nothing about the call itself.
 */
export function ledgerShouldRemember(result: { ok: boolean; code: string; retryable?: boolean }): boolean {
  if (result.ok || !result.retryable) return false
  return !/_PROGRESS$/.test(result.code) && result.code !== 'LOGIN_QUIET'
}

/**
 * Net progress of a climbing background job (escape_to_surface, pillar_up,
 * hand_stair_up). A leg counts when the settled height rose by `minGain`
 * above the best height so far, or when the skill reports other real work
 * (`advanced`: walked toward a known staircase, dug a planned stair cell).
 * Such work only slows the idle count (1/3 per leg) so digging without ever
 * rising still ends. After `maxIdleLegs` idle legs the job stops instead of
 * looping at the same height (Gorev 4: 16 "OK" legs at y34).
 */
export class NetProgress {
  private bestY: number
  private idle = 0
  constructor(startY: number, private readonly minGain = 0.9, private readonly maxIdleLegs = 3) {
    this.bestY = startY
  }

  /** Record one finished leg; false when the job should stop for lack of net progress. */
  record(y: number, advanced = false): boolean {
    if (Number.isFinite(y) && y >= this.bestY + this.minGain) {
      this.bestY = y
      this.idle = 0
    } else if (advanced) {
      this.idle += 1 / 3
    } else {
      this.idle++
    }
    return this.idle < this.maxIdleLegs
  }

  get idleLegs(): number { return Math.round(this.idle * 10) / 10 }
  get best(): number { return this.bestY }
}

export interface ReflexBackoffEntry { streak: number; lastAt: number; until: number }

/**
 * A reflex whose action keeps failing, or keeps "succeeding" while its trigger
 * persists, backs off exponentially (max 60s) instead of firing every 2s.
 */
export function nextReflexBackoff(previous: ReflexBackoffEntry | undefined, ok: boolean, at: number): ReflexBackoffEntry {
  // The quiet window starts when the previous backoff ends; measuring from
  // lastAt would reset the streak after every backoff longer than 20s.
  const streak = previous && at - Math.max(previous.lastAt, previous.until) < 20_000 ? previous.streak + 1 : 1
  const until = !ok || streak >= 3 ? at + Math.min(60_000, 2_000 * 2 ** Math.min(streak, 5)) : 0
  return { streak, lastAt: at, until }
}

export type LifecycleEvent = { type: 'death' | 'respawn' | 'disconnect'; deathSequence: number }

/** Abort a whole MCP call on death/disconnect; returns the unsubscribe function. */
export function bindLifecycleAbort(
  source: { onLifecycle(listener: (event: LifecycleEvent) => void): () => void },
  controller: AbortController
): () => void {
  return source.onLifecycle((event) => {
    if (event.type !== 'respawn') controller.abort(new Error(`MCP_LIFECYCLE_ABORT: ${event.type} #${event.deathSequence}`))
  })
}

/** Map known mineflayer-pathfinder error texts to structured primitive failures. */
export function classifyPathError(error: unknown): { code: 'PATH_TIMEOUT' | 'PATH_NOT_FOUND'; message: string; retryable: true } | undefined {
  if (!(error instanceof Error)) return undefined
  if (error.name === 'PathfinderTimeoutError' || /took to long to decide path/i.test(error.message)) {
    return { code: 'PATH_TIMEOUT', message: error.message, retryable: true }
  }
  if (/no path to the goal/i.test(error.message)) {
    // Retryable so the repeated-failure ledger can stop a third identical
    // attempt at an unreachable target.
    return {
      code: 'PATH_NOT_FOUND',
      message: 'No path to the goal from the current position; choose another reachable target/route, dig or build toward it, or use navigation.goto_adaptive / escape skills',
      retryable: true
    }
  }
  return undefined
}

const actionErrorRules: Array<{ test: RegExp; code: string; message: string; retryable: boolean }> = [
  { test: /monsters nearby/i, code: 'MONSTERS_NEARBY', message: 'Cannot sleep: hostile mobs are nearby (within ~8 blocks, even behind walls). Kill them, wall off the bed or sleep somewhere enclosed.', retryable: true },
  { test: /not night|can only sleep at night|you can sleep only at night/i, code: 'NOT_NIGHT', message: 'Beds only work at night or during a thunderstorm; wait for canSleepNow=true.', retryable: true },
  { test: /bed.*occupied|occupied.*bed/i, code: 'BED_OCCUPIED', message: 'That bed is occupied.', retryable: true },
  { test: /too far|not close enough/i, code: 'OUT_OF_RANGE', message: 'Target is too far away; move closer first.', retryable: true },
  { test: /food is full|not hungry/i, code: 'FOOD_FULL', message: 'Hunger bar is already full; eating is not possible now.', retryable: false },
  { test: /destination full/i, code: 'CONTAINER_FULL', message: 'The destination inventory/container is full.', retryable: false },
  { test: /invalid destination/i, code: 'INVALID_EQUIP_SLOT', message: 'Unknown equipment slot; use hand, off-hand, head, torso, legs or feet.', retryable: false }
]

/** Map known mineflayer error texts to structured, actionable codes. */
export function classifyActionError(error: unknown): { code: string; message: string; retryable: boolean } | undefined {
  const text = error instanceof Error ? error.message : String(error ?? '')
  // Strict-profile guard refusals carry their code as a prefix.
  const guard = /^(PROTECTED_BLOCK|PROTECTED_CONTAINER|PROTECTED_AREA|PROTECTED_ENTITY|PVP_DENIED|STRICT_NO_PILLAR|OUT_OF_REACH|TARGET_NOT_VISIBLE|STRICT_PROFILE_DENIED):\s*(.*)$/s.exec(text)
  if (guard) {
    const code = guard[1]!
    return { code, message: guard[2]!.slice(0, 400), retryable: code === 'OUT_OF_REACH' || code === 'TARGET_NOT_VISIBLE' }
  }
  const rule = actionErrorRules.find((entry) => entry.test.test(text))
  return rule ? { code: rule.code, message: `${rule.message} (${text.slice(0, 120)})`, retryable: rule.retryable } : undefined
}

/**
 * True when the inventory after respawn still holds (almost) everything that
 * was carried at death, i.e. keepInventory is on and there are no drops to
 * recover. Undefined when the death snapshot is empty and nothing can be said.
 */
export function inventoryKeptAfterDeath(
  atDeath: Array<{ name: string; count: number }>,
  current: Array<{ name: string; count: number }>
): boolean | undefined {
  const total = atDeath.reduce((sum, item) => sum + item.count, 0)
  if (total <= 0) return undefined
  const have = new Map<string, number>()
  for (const item of current) have.set(item.name, (have.get(item.name) ?? 0) + item.count)
  const need = new Map<string, number>()
  for (const item of atDeath) need.set(item.name, (need.get(item.name) ?? 0) + item.count)
  let matched = 0
  for (const [name, count] of need) matched += Math.min(count, have.get(name) ?? 0)
  return matched >= total * 0.9
}
