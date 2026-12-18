// Player attacks on a PvP server. PvP stays off: the default answer to a hit
// is running away (a model-independent reflex). Fighting back is allowed only
// against a non-friend who hit us within the last few seconds, and only after
// the escape failed. The permission is short-lived and per attacker; the
// model cannot grant it.

export interface PlayerHit { username: string; at: number; health?: number; distance?: number }

export type PlayerThreatResponse =
  | { action: 'none'; reason: string }
  | { action: 'flee'; username: string; reason: string }
  | { action: 'fight'; username: string; reason: string }

export class SelfDefenseTracker {
  private readonly hits: PlayerHit[] = []
  private readonly permits = new Map<string, number>()
  private readonly fleeFailures = new Map<string, number>()

  constructor(
    private readonly options: { windowMs: number; friends: string[]; fightPermitMs?: number },
    private readonly clock: () => number = Date.now
  ) {}

  isFriend(username: string | undefined | null): boolean {
    return !!username && this.options.friends.includes(String(username).toLowerCase())
  }

  recordHit(hit: Omit<PlayerHit, 'at'> & { at?: number }): void {
    const at = hit.at ?? this.clock()
    this.hits.push({ ...hit, at })
    while (this.hits.length > 64) this.hits.shift()
  }

  /** The most recent non-friend attacker inside the window. */
  recentAttacker(now = this.clock()): PlayerHit | undefined {
    for (let index = this.hits.length - 1; index >= 0; index--) {
      const hit = this.hits[index]!
      if (now - hit.at > this.options.windowMs) break
      if (!this.isFriend(hit.username)) return hit
    }
    return undefined
  }

  hitsFrom(username: string, now = this.clock()): number {
    const key = username.toLowerCase()
    return this.hits.filter((hit) => hit.username.toLowerCase() === key && now - hit.at <= this.options.windowMs).length
  }

  recordFleeResult(username: string, ok: boolean, stillClose: boolean, now = this.clock()): void {
    if (!ok || stillClose) this.fleeFailures.set(username.toLowerCase(), now)
    else this.fleeFailures.delete(username.toLowerCase())
  }

  /**
   * Decide the reflex for the current tick.
   * - no recent non-friend hit: none
   * - attacker far away (> 6 m): none (already escaped)
   * - escape failed recently and the attacker is in melee range: fight
   * - otherwise: flee
   */
  decide(attackerDistance: number | undefined, now = this.clock()): PlayerThreatResponse {
    const hit = this.recentAttacker(now)
    if (!hit) return { action: 'none', reason: 'no recent player attack' }
    if (attackerDistance === undefined) return { action: 'none', reason: `${hit.username} is not visible any more` }
    if (attackerDistance > 6) return { action: 'none', reason: `${hit.username} is ${attackerDistance.toFixed(1)} m away` }
    const failedAt = this.fleeFailures.get(hit.username.toLowerCase())
    if (failedAt !== undefined && now - failedAt <= this.options.windowMs && attackerDistance <= 3.5) {
      return { action: 'fight', username: hit.username, reason: `${hit.username} hit us and escape failed (cornered)` }
    }
    return { action: 'flee', username: hit.username, reason: `${hit.username} hit us ${this.hitsFrom(hit.username, now)}x in ${Math.round(this.options.windowMs / 1000)}s` }
  }

  grantFight(username: string, now = this.clock()): void {
    if (this.isFriend(username)) return
    this.permits.set(username.toLowerCase(), now + (this.options.fightPermitMs ?? 8_000))
  }

  /**
   * Gorev 20 A29(2e): a death ends the fight. The attacker list, fight permits and flee failures of the
   * previous life must not trigger a flee/fight or a combat tag at the respawn point.
   */
  resetOnDeath(): void {
    this.hits.length = 0
    this.permits.clear()
    this.fleeFailures.clear()
  }

  revoke(username?: string): void {
    if (username) this.permits.delete(username.toLowerCase())
    else this.permits.clear()
  }

  /** Attack permission check used by the policy layer and the bot guard. */
  allows(username: string, now = this.clock()): boolean {
    if (this.isFriend(username)) return false
    const until = this.permits.get(String(username).toLowerCase())
    if (until === undefined) return false
    if (until <= now) { this.permits.delete(String(username).toLowerCase()); return false }
    // A permit is only valid while the attacker's hit is still recent.
    return this.hitsFrom(username, now) > 0
  }
}
