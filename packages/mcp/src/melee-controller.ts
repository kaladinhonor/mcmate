import type { Bot } from 'mineflayer'
import type { Movements, goals } from 'mineflayer-pathfinder'

export interface MeleeControllerOptions {
  attackRange?: number
  followRange?: number
  attackCooldownMs?: number
  /** Per-attack cooldown (e.g. weapon-specific 1.9+ cooldown); overrides attackCooldownMs. */
  cooldownFor?: () => number
  /** Snap the head to the target (false = smooth human-like turn). Default true. */
  forceLook?: boolean
}

/** Gorev 20 A28(3): retry delay after a swing the strict guard dropped (about two ticks). */
export const MELEE_DROP_RETRY_MS = 100

export class MeleeController {
  private targetId?: number
  private nextAttackAt = 0
  private lastGoalAt = 0
  private attacking = false
  private active = false
  private readonly attackRange: number
  private readonly followRange: number
  private readonly attackCooldownMs: number
  private readonly cooldownFor?: () => number
  private readonly forceLook: boolean

  constructor(
    private readonly bot: Bot,
    private readonly createMovements: () => Movements,
    private readonly createFollowGoal: (entity: any, range: number) => goals.GoalFollow,
    options: MeleeControllerOptions = {}
  ) {
    this.attackRange = options.attackRange ?? 3.15
    this.followRange = options.followRange ?? 2.4
    this.attackCooldownMs = options.attackCooldownMs ?? 625
    this.cooldownFor = options.cooldownFor
    this.forceLook = options.forceLook ?? true
  }

  start(entityId: number): boolean {
    const target = this.bot.entities[entityId]
    if (!target) return false
    this.stop(false)
    this.targetId = entityId
    this.active = true
    this.nextAttackAt = 0
    this.bot.pathfinder.setMovements(this.createMovements())
    this.bot.pathfinder.setGoal(this.createFollowGoal(target, this.followRange), true)
    this.lastGoalAt = Date.now()
    this.bot.on('physicsTick', this.onPhysicsTick)
    this.bot.on('entityGone', this.onEntityGone)
    return true
  }

  stop(stopPathfinder = true): void {
    if (!this.active && this.targetId == null) return
    this.active = false
    this.targetId = undefined
    this.attacking = false
    this.bot.removeListener('physicsTick', this.onPhysicsTick)
    this.bot.removeListener('entityGone', this.onEntityGone)
    if (stopPathfinder) {
      try { this.bot.pathfinder.setGoal(null) } catch { /* best effort */ }
      try { this.bot.pathfinder.stop() } catch { /* best effort */ }
    }
  }

  isActive(): boolean {
    return this.active
  }

  private readonly onEntityGone = (entity: any): void => {
    if (this.targetId != null && entity?.id === this.targetId) this.stop()
  }

  private readonly onPhysicsTick = (): void => {
    if (!this.active || this.targetId == null || this.attacking) return
    const target = this.bot.entities[this.targetId]
    if (!target?.position) {
      this.stop()
      return
    }
    const distance = this.bot.entity.position.distanceTo(target.position)
    if (distance > this.attackRange) {
      // A dynamic follow goal is only re-planned when the target moves: after
      // a failed or timed-out search next to a standing animal the bot would
      // wait out of reach for good, so re-issue the goal while idle.
      if (!this.bot.pathfinder.isMoving() && Date.now() - this.lastGoalAt > 1500) {
        this.lastGoalAt = Date.now()
        this.bot.pathfinder.setGoal(this.createFollowGoal(target, this.followRange), true)
      }
      return
    }
    if (Date.now() < this.nextAttackAt) return

    this.attacking = true
    this.nextAttackAt = Date.now() + (this.cooldownFor?.() ?? this.attackCooldownMs)
    const lookTarget = target.position.offset(0, Math.max(0.4, Number(target.height ?? 1.8) * 0.65), 0)
    void this.bot.lookAt(lookTarget, this.forceLook)
      .then(() => {
        if (!this.active || this.targetId !== target.id) return
        const current = this.bot.entities[target.id]
        if (!current?.position) return
        if (this.bot.entity.position.distanceTo(current.position) <= this.attackRange + 0.25) {
          const attemptAt = Date.now()
          this.bot.attack(current)
          // Gorev 20 A28(3): the strict guard dropped the swing (still turning, look pending): no packet went out and
          // the weapon cooldown did not start, so retry shortly instead of waiting a full cooldown.
          // Old: MCAI_MELEE_LEGACY=1.
          const drop = (this.bot as any).__mcaiLastAttackDrop as { at: number } | undefined
          if (process.env.MCAI_MELEE_LEGACY !== '1' && drop && drop.at >= attemptAt) this.nextAttackAt = Date.now() + MELEE_DROP_RETRY_MS
        }
      })
      .catch(() => undefined)
      .finally(() => { this.attacking = false })
  }
}
