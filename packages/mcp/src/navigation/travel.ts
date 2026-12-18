// navigation.travel and navigation.goto_adaptive. Moved from navigation-skills.ts (Gorev 16).
import { z } from 'zod'
import type { Vec3 } from '../contracts.js'
import { failed, ok } from '../skill-result.js'
import { isSoftObstacle } from './shared.js'
import type { SkillDefinition } from '../skills.js'

export function createTravelSkills(): SkillDefinition[] {
  return [
    {
      id: 'navigation.travel',
      version: 1,
      category: 'navigation',
      description: 'Travel overland toward a far X/Z destination (tens to hundreds of blocks) in bounded passes. Walks short legs toward the target, detours around obstacles by trying angled legs, and reports ARRIVED or TRAVEL_PROGRESS with the remaining distance; call it again to continue. Use instead of one long movement.goto. Y is optional (final exact approach when given).',
      params: z.object({
        x: z.number(), z: z.number(), y: z.number().optional(),
        arriveRadius: z.number().min(1).max(16).default(3),
        legLength: z.number().min(6).max(32).default(18),
        timeBudgetMs: z.number().int().min(3000).max(16500).default(15000)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        const horizontal = (pos: Vec3): number => Math.hypot(p.x - pos.x, p.z - pos.z)
        const start = (await body.observe()).position
        const startRemaining = horizontal(start)
        const legs: Array<{ from: Vec3; to: Vec3; code: string; gained: number }> = []
        let pos = start
        let stalled = 0
        while (Date.now() < deadline - 1200 && horizontal(pos) > p.arriveRadius) {
          if (signal?.aborted) return failed(startedAt, 'ACTION_CANCELLED', signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Travel cancelled'), false, { legs })
          const remaining = horizontal(pos)
          const base = Math.atan2(p.z - pos.z, p.x - pos.x)
          let advanced = false
          for (const [angleDeg, scale] of [[0, 1], [35, 1], [-35, 1], [0, 0.5], [70, 0.7], [-70, 0.7]] as const) {
            if (Date.now() > deadline - 1200) break
            const leg = Math.min(p.legLength * scale, remaining)
            const angle = base + angleDeg * Math.PI / 180
            const final = angleDeg === 0 && leg >= remaining - 0.01
            const target = final ? { x: p.x, y: pos.y, z: p.z } : { x: pos.x + Math.cos(angle) * leg, y: pos.y, z: pos.z + Math.sin(angle) * leg }
            const result = await body.executePrimitive({
              type: 'goto', position: target, xzOnly: true,
              tolerance: final ? Math.max(1, p.arriveRadius - 0.5) : 2.5,
              timeoutMs: Math.max(1500, Math.min(7000, deadline - Date.now() - 800))
            })
            if (result.code === 'ACTION_CANCELLED' || /LIFECYCLE/.test(result.message)) return { ...result, evidence: { ...result.evidence, legs } }
            const next = (await body.observe()).position
            const gained = remaining - horizontal(next)
            legs.push({ from: pos, to: target, code: result.code, gained: Math.round(gained * 10) / 10 })
            pos = next
            if (result.ok || gained >= 3) { advanced = true; break }
          }
          if (!advanced) { stalled++; if (stalled >= 1) break }
        }
        const remaining = horizontal(pos)
        const progress = startRemaining - remaining
        const evidence = { start, position: pos, remaining: Math.round(remaining * 10) / 10, progress: Math.round(progress * 10) / 10, legs: legs.slice(-8) }
        if (remaining <= p.arriveRadius) {
          if (p.y !== undefined) await body.executePrimitive({ type: 'goto', position: { x: p.x, y: p.y, z: p.z }, tolerance: 1.5, timeoutMs: 3000 })
          const here = await body.observe()
          if (here.inWater && !here.onGround) {
            return { ...ok(startedAt, `Reached ${Math.round(p.x)},${Math.round(p.z)} but it is open water: you are swimming, not standing anywhere. Head back to land (survival.escape_danger mode=surface, then travel to the shore). To fish, stand on the shore and call utility.fish; it finds a shore spot by itself.`, { ...evidence, arrived: true, inWater: true }), code: 'ARRIVED_IN_WATER' }
          }
          return ok(startedAt, `Arrived within ${remaining.toFixed(1)} blocks of ${Math.round(p.x)},${Math.round(p.z)}`, { ...evidence, arrived: true })
        }
        if (progress >= 2) {
          return { ...ok(startedAt, `Travelled ${progress.toFixed(1)} blocks; ${remaining.toFixed(1)} blocks remain. Call navigation.travel again to continue.`, evidence), code: 'TRAVEL_PROGRESS' }
        }
        return failed(startedAt, 'TRAVEL_BLOCKED', `No leg toward ${Math.round(p.x)},${Math.round(p.z)} made progress (tried straight and angled detours). Try another direction, go around water/cliffs, or build/dig a way.`, true, evidence)
      }
    },
    {
      id: 'navigation.goto_adaptive',
      version: 2,
      category: 'navigation',
      description: 'Navigate non-destructively first; if a short route is blocked, remove only a few visible disposable natural obstacles such as leaves/vines/grass that lie directly toward the target, then retry. Never tunnels through stone or modifies valuable structures.',
      params: z.object({
        x: z.number(), y: z.number(), z: z.number(),
        tolerance: z.number().min(0.5).max(4).default(1.25),
        maxObstacleBreaks: z.number().int().min(0).max(4).default(3),
        timeoutMs: z.number().int().min(1500).max(15000).default(7000)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const target = { x: p.x, y: p.y, z: p.z }
        // Without obstacle clearing there is no second phase: give the whole
        // budget to the route instead of stopping it at 4.5s.
        const first = await body.executePrimitive({ type: 'goto', position: target, tolerance: p.tolerance, timeoutMs: p.maxObstacleBreaks === 0 ? p.timeoutMs : Math.min(4500, p.timeoutMs) })
        if (first.ok) return ok(startedAt, 'Adaptive navigation reached target without modifying the world', { obstacleBreaks: [] })
        if (p.maxObstacleBreaks === 0) return failed(startedAt, 'ADAPTIVE_PATH_FAILED', first.message, true, { firstFailure: first.code, obstacleBreaks: [] })

        const state = await body.observe()
        const dx = target.x - state.position.x
        const dz = target.z - state.position.z
        const planar = Math.hypot(dx, dz)
        if (planar < 0.2) return failed(startedAt, 'ADAPTIVE_PATH_FAILED', first.message, true, { firstFailure: first.code, obstacleBreaks: [] })
        const ux = dx / planar
        const uz = dz / planar
        // Pathfinder may back away a few blocks before reporting no route. Keep
        // the recovery window large enough to still see the original local
        // blocker, while restricting destructive recovery to the explicit
        // disposable soft-obstacle allowlist below.
        const blocks = await body.queryBlocks({ radius: 6, visibleOnly: true, limit: 256 })
        const obstacles = blocks
          .filter((block) => isSoftObstacle(block.name) && block.reachable !== false)
          .map((block) => {
            const bx = block.position.x + 0.5 - state.position.x
            const bz = block.position.z + 0.5 - state.position.z
            const horizontal = Math.hypot(bx, bz)
            const alignment = horizontal > 0 ? (bx * ux + bz * uz) / horizontal : -1
            return { block, horizontal, alignment }
          })
          .filter(({ block, horizontal, alignment }) => horizontal <= 5.5 && alignment >= 0.45 && block.position.y >= Math.floor(state.position.y) - 1 && block.position.y <= Math.floor(state.position.y) + 2)
          .sort((a, b) => b.alignment - a.alignment || a.horizontal - b.horizontal)

        const obstacleBreaks: Array<{ name: string; position: Vec3 }> = []
        const deadline = startedAt + p.timeoutMs
        for (const { block } of obstacles.slice(0, p.maxObstacleBreaks)) {
          if (Date.now() >= deadline) break
          const mined = await body.executePrimitive({ type: 'mine', position: block.position, collectDrops: false })
          if (!mined.ok) continue
          obstacleBreaks.push({ name: block.name, position: block.position })
          const remainingMs = Math.max(1000, deadline - Date.now())
          const retry = await body.executePrimitive({ type: 'goto', position: target, tolerance: p.tolerance, timeoutMs: Math.min(3500, remainingMs) })
          if (retry.ok) return ok(startedAt, `Adaptive navigation reached target after clearing ${obstacleBreaks.length} disposable obstacle(s)`, { obstacleBreaks })
        }
        // A route that merely ran out of its first 4.5s slice (long walk, no
        // blocker) keeps walking with the rest of the caller's budget.
        const left = deadline - Date.now()
        if (left > 1500 && /TIMEOUT/.test(first.code)) {
          const resumed = await body.executePrimitive({ type: 'goto', position: target, tolerance: p.tolerance, timeoutMs: left })
          if (resumed.ok) return ok(startedAt, `Adaptive navigation reached target (long route, ${obstacleBreaks.length} obstacle(s) cleared)`, { obstacleBreaks, resumed: true })
        }
        const end = (await body.observe()).position
        const remaining = Math.hypot(target.x - end.x, target.z - end.z)
        return failed(startedAt, 'ADAPTIVE_PATH_FAILED', `Navigation still failed after clearing ${obstacleBreaks.length} visible disposable obstacle(s); ${remaining.toFixed(1)} blocks left${remaining > 24 ? ' - use navigation.travel for far targets' : ''}`, true, { firstFailure: first.code, obstacleBreaks, remaining: Math.round(remaining * 10) / 10, position: end })
      }
    }
  ]
}
