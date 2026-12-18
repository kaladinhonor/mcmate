import { z } from 'zod'
import type { SkillDefinition } from './skills.js'
import type { BlockObservation, EntityObservation, SkillResult } from './contracts.js'

const ok = (startedAt: number, message: string, evidence: Record<string, unknown> = {}): SkillResult => ({
  ok: true, code: 'OK', message, startedAt, endedAt: Date.now(), evidence, retryable: false
})

const failed = (startedAt: number, code: string, message: string, retryable = true, evidence: Record<string, unknown> = {}): SkillResult => ({
  ok: false, code, message, startedAt, endedAt: Date.now(), evidence, retryable
})

const safeSurface = (blocks: BlockObservation[], threats: EntityObservation[], origin: { x: number; y: number; z: number }) => blocks
  .filter((b) => b.exposedFaces.includes('up'))
  .filter((b) => !/lava|fire|magma|cactus|campfire|powder_snow|sweet_berry/.test(b.name))
  .map((b) => {
    const p = { x: b.position.x + 0.5, y: b.position.y + 1, z: b.position.z + 0.5 }
    const threatDistance = threats.length ? Math.min(...threats.map((t) => Math.hypot(p.x - t.position.x, p.y - t.position.y, p.z - t.position.z))) : 64
    const travel = Math.hypot(p.x - origin.x, p.y - origin.y, p.z - origin.z)
    return { p, score: threatDistance - travel * 0.25 }
  })
  .sort((a, b) => b.score - a.score)

async function emergencyRecover(body: any, threats: EntityObservation[]): Promise<void> {
  const state = await body.observe()
  if (state.food < 18) await body.executePrimitive({ type: 'consume' })
  const blocks = await body.queryBlocks({ radius: 24, visibleOnly: true, limit: 1024 })
  const candidates = safeSurface(blocks, threats, state.position)
  for (const candidate of candidates.slice(0, 8)) {
    const move = await body.executePrimitive({ type: 'goto', position: candidate.p, tolerance: 1.5 })
    if (move.ok) return
  }
}

// Last time any wither or wither boss bar was seen (fights span several calls).
let witherSeenAt = 0

export function createBossSkillPack(): SkillDefinition[] {
  return [
    {
      id: 'combat.defeat_ender_dragon',
      version: 2,
      category: 'combat',
      description: 'Ender Dragon state machine: destroy visible End crystals, alternate ranged/melee by dragon distance, monitor boss bar, and preempt combat to recover at low health. Each call fights for timeBudgetMs and returns DRAGON_PROGRESS (ok) while the fight goes on: call again or use background:true.',
      params: z.object({
        maxCycles: z.number().int().min(10).max(500).default(180),
        retreatHealth: z.number().min(2).max(16).default(8),
        crystalRadius: z.number().min(32).max(256).default(192),
        dragonRadius: z.number().min(64).max(384).default(256),
        timeBudgetMs: z.number().int().min(3000).max(600000).default(16000)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const initial = await body.observe()
        if (!initial.dimension.toLowerCase().includes('end')) return failed(startedAt, 'NOT_IN_END', `Dragon fight requires The End; current=${initial.dimension}`, false)
        let crystalsDestroyed = 0
        let rangedShots = 0
        let meleeWindows = 0
        let absentCycles = 0

        for (let cycle = 0; cycle < p.maxCycles; cycle++) {
          if (Date.now() - startedAt > p.timeBudgetMs) return { ...ok(startedAt, 'Dragon fight continues; call again (or background:true) to keep fighting', { crystalsDestroyed, rangedShots, meleeWindows, cycles: cycle }), code: 'DRAGON_PROGRESS' }
          const state = await body.observe()
          const dragons = await body.queryEntities({ names: ['ender_dragon'], radius: p.dragonRadius, visibleOnly: true, limit: 8 })
          if (state.health <= p.retreatHealth) {
            await body.cancelCurrentAction('dragon-low-health')
            await emergencyRecover(body, dragons)
            await body.executePrimitive({ type: 'wait', ms: 400 })
            continue
          }

          const crystals = await body.queryEntities({ names: ['end_crystal'], radius: p.crystalRadius, visibleOnly: true, limit: 64 })
          if (crystals.length > 0) {
            const crystal = crystals[0]!
            let hit: SkillResult
            if (crystal.distance <= 4.5) {
              hit = await body.executePrimitive({ type: 'attack', entityId: crystal.id })
              await body.executePrimitive({ type: 'wait', ms: 250 })
              await body.cancelCurrentAction('crystal-hit')
            } else {
              hit = await body.executePrimitive({ type: 'ranged_attack', entityId: crystal.id, weapon: 'bow' })
              if (!hit.ok) {
                const approach = await body.executePrimitive({ type: 'goto_with_scaffold', position: crystal.position, tolerance: 4, scaffoldItems: ['scaffolding', 'dirt', 'cobblestone', 'netherrack'] })
                if (approach.ok) hit = await body.executePrimitive({ type: 'attack', entityId: crystal.id })
              }
            }
            if (hit.ok) crystalsDestroyed++
            await body.executePrimitive({ type: 'wait', ms: 350 })
            continue
          }

          const dragon = dragons[0]
          const bossVisible = state.bossBars.some((bar: { title: string }) => /dragon/i.test(bar.title))
          if (!dragon) {
            absentCycles = bossVisible ? 0 : absentCycles + 1
            if (absentCycles >= 3) return ok(startedAt, 'Ender Dragon no longer present', { crystalsDestroyed, rangedShots, meleeWindows, cycles: cycle + 1 })
            await body.executePrimitive({ type: 'wait', ms: 500 })
            continue
          }
          absentCycles = 0
          if (dragon.distance <= 8) {
            const strike = await body.executePrimitive({ type: 'attack', entityId: dragon.id })
            if (strike.ok) meleeWindows++
            await body.executePrimitive({ type: 'wait', ms: 900 })
            await body.cancelCurrentAction('dragon-melee-window-ended')
          } else {
            const shot = await body.executePrimitive({ type: 'ranged_attack', entityId: dragon.id, weapon: 'bow' })
            if (shot.ok) rangedShots++
            else await body.executePrimitive({ type: 'wait', ms: 500 })
          }
        }
        return failed(startedAt, 'DRAGON_TIMEOUT', 'Dragon state machine reached max cycles', true, { crystalsDestroyed, rangedShots, meleeWindows })
      }
    },
    {
      id: 'combat.defeat_wither',
      version: 3,
      category: 'combat',
      description: 'Wither state machine: ranged combat above half health, melee during armored lower phase, low-health retreat/eat, and boss-bar/entity disappearance verification. Each call fights for timeBudgetMs and returns WITHER_PROGRESS (ok) while the fight goes on: call again or use background:true.',
      params: z.object({ maxCycles: z.number().int().min(10).max(500).default(160), retreatHealth: z.number().min(2).max(16).default(8), radius: z.number().min(32).max(192).default(128), timeBudgetMs: z.number().int().min(3000).max(600000).default(16000) }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        let rangedShots = 0
        let meleeWindows = 0
        let absentCycles = 0
        let seen = false
        for (let cycle = 0; cycle < p.maxCycles; cycle++) {
          if (Date.now() - startedAt > p.timeBudgetMs) return { ...ok(startedAt, 'Wither fight continues; call again (or background:true) to keep fighting', { rangedShots, meleeWindows, cycles: cycle }), code: 'WITHER_PROGRESS' }
          const state = await body.observe()
          const withers = await body.queryEntities({ names: ['wither'], radius: p.radius, visibleOnly: true, limit: 4 })
          const wither = withers[0]
          const bar = state.bossBars.find((entry: { title: string }) => /wither/i.test(entry.title))
          if (wither || bar) { seen = true; witherSeenAt = Date.now() }
          // A fight spans several calls: a wither seen by an earlier call counts.
          if (Date.now() - witherSeenAt < 120_000) seen = true
          if (!wither) {
            absentCycles = bar ? 0 : absentCycles + 1
            // Never having seen a wither is not a victory.
            if (absentCycles >= 3 && !seen) return failed(startedAt, 'NO_WITHER', 'No wither or wither boss bar is present', false, { cycles: cycle + 1 })
            if (absentCycles >= 3) return ok(startedAt, 'Wither no longer present', { rangedShots, meleeWindows, cycles: cycle + 1 })
            await body.executePrimitive({ type: 'wait', ms: 400 })
            continue
          }
          absentCycles = 0
          if (state.health <= p.retreatHealth) {
            await body.cancelCurrentAction('wither-low-health')
            await emergencyRecover(body, [wither])
            continue
          }
          const armoredPhase = typeof bar?.health === 'number' ? bar.health <= 0.5 : wither.distance <= 8
          if (armoredPhase) {
            if (wither.distance > 6) await body.executePrimitive({ type: 'goto', position: wither.position, tolerance: 4 })
            const attack = await body.executePrimitive({ type: 'attack', entityId: wither.id })
            if (attack.ok) meleeWindows++
            await body.executePrimitive({ type: 'wait', ms: 1000 })
            await body.cancelCurrentAction('wither-melee-window-ended')
          } else {
            const shot = await body.executePrimitive({ type: 'ranged_attack', entityId: wither.id, weapon: 'bow' })
            if (shot.ok) rangedShots++
            else await body.executePrimitive({ type: 'wait', ms: 350 })
          }
        }
        return failed(startedAt, 'WITHER_TIMEOUT', 'Wither state machine reached max cycles', true, { rangedShots, meleeWindows })
      }
    },
    {
      id: 'combat.avoid_warden',
      version: 2,
      category: 'combat',
      description: 'Warden avoidance/stealth state machine: sneak, maximize distance using visible safe surfaces, and verify the Warden is no longer nearby. Returns WARDEN_PROGRESS (ok) when timeBudgetMs runs out with the Warden still close: call again.',
      params: z.object({ safeDistance: z.number().min(24).max(96).default(48), maxCycles: z.number().int().min(4).max(100).default(30), timeBudgetMs: z.number().int().min(3000).max(600000).default(16000) }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        await body.executePrimitive({ type: 'set_control', control: 'sneak', state: true })
        try {
          for (let cycle = 0; cycle < p.maxCycles; cycle++) {
            if (Date.now() - startedAt > p.timeBudgetMs) return { ...ok(startedAt, 'Still moving away from the Warden; call again to continue', { cycles: cycle }), code: 'WARDEN_PROGRESS' }
            const state = await body.observe()
            const wardens = await body.queryEntities({ names: ['warden'], radius: Math.max(96, p.safeDistance * 2), visibleOnly: true, limit: 4 })
            const warden = wardens[0]
            if (!warden || warden.distance >= p.safeDistance) return ok(startedAt, 'Warden is outside configured danger radius', { cycles: cycle + 1, distance: warden?.distance })
            const blocks = await body.queryBlocks({ radius: 24, visibleOnly: true, limit: 1024 })
            const candidates = safeSurface(blocks, [warden], state.position)
            let moved = false
            for (const candidate of candidates.slice(0, 10)) {
              const result = await body.executePrimitive({ type: 'goto', position: candidate.p, tolerance: 1.25 })
              await body.executePrimitive({ type: 'set_control', control: 'sneak', state: true })
              if (result.ok) { moved = true; break }
            }
            if (!moved) return failed(startedAt, 'NO_STEALTH_ESCAPE_ROUTE', 'Could not find a walkable visible route away from Warden', true)
            if (state.health <= 8 && state.food < 18) await body.executePrimitive({ type: 'consume' })
          }
          return failed(startedAt, 'WARDEN_STILL_NEAR', 'Warden remained within danger radius after max cycles', true)
        } finally {
          await body.executePrimitive({ type: 'set_control', control: 'sneak', state: false })
        }
      }
    }
  ]
}
