// survival.escape_danger and survival.place_bed. Moved from skill-packs.ts (Gorev 16).
import { z } from 'zod'
import type { SkillResult, Vec3 } from '../contracts.js'
import { ok, failed } from '../skill-result.js'
import { extinguishFire } from './fire.js'
import type { SkillDefinition } from '../skills.js'

export function createSurvivalSkills(): SkillDefinition[] {
  return [
    {
      id: 'survival.escape_danger',
      version: 4,
      category: 'survival',
      description: 'Emergency reflex movement away from an immediate threat/hazard: retreat paths to any reachable spot far from the visible hostiles, hazard steps off lava/fire, surface takes the nearest air: a breathable pocket (air cell, door) closer than the water surface, else swims straight up. Uses only already walkable surfaces; it does not dig, pillar, tower or solve a general stuck pit/shaft/tunnel. For self-rescue or upward escape use navigation.escape_to_surface or navigation.pillar_up. ESCAPE_PARTIAL (ok) means distance was gained but not the full margin.',
      params: z.object({
        mode: z.enum(['retreat', 'hazard', 'surface']).default('retreat'),
        radius: z.number().min(4).max(32).default(12)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const state = await body.observe()
        const hostiles = await body.queryEntities({ radius: Math.max(24, p.radius * 2), visibleOnly: true, hostileOnly: true, limit: 64 })
        const attempts: Array<{ step: string; code: string }> = []

        // A breath at the water surface is not an escape: the player sinks again
        // as soon as it stops swimming (drowned 9 times in one day that way), so
        // after breathing keep going to dry ground when some is in reach.
        let breathed: Awaited<ReturnType<typeof body.executePrimitive>> | undefined
        if (p.mode === 'surface' && state.inWater) {
          const up = await body.executePrimitive({ type: 'breathe', timeoutMs: 4_000 })
          if (up.ok && up.evidence.via === 'pocket') return ok(startedAt, `Took air in a nearby pocket: ${up.message}`, up.evidence)
          if (up.ok) breathed = up
          else attempts.push({ step: 'breathe', code: up.code })
        }
        const origin = breathed ? (await body.observe()).position : state.position
        if (p.mode === 'retreat') {
          let threats = hostiles.filter((e) => e.distance <= p.radius + 4 && e.name !== 'bat')
          // Heard, not seen: the low-health reflex also reacts to mobs behind
          // the player or around a corner, and those still hit.
          if (threats.length === 0) {
            const heard = await body.queryEntities({ radius: 10, heardRadius: 10, hostileOnly: true, limit: 16 })
            threats = heard.filter((e) => e.distance <= 10 && e.name !== 'bat')
          }
          if (threats.length === 0) return ok(startedAt, 'No hostile nearby; nothing to retreat from', { visibleHostiles: hostiles.length })
          const fled = await body.executePrimitive({ type: 'flee', from: threats.map((e) => e.position), distance: Math.max(8, Math.min(p.radius, 16)), timeoutMs: 6_000 })
          if (fled.ok) return ok(startedAt, `Retreated: ${fled.message}`, { ...fled.evidence, threats: threats.map((e) => e.name) })
          if (fled.code === 'FLEE_PARTIAL') return { ...ok(startedAt, `Partially retreated: ${fled.message}`, fled.evidence), code: 'ESCAPE_PARTIAL' }
          attempts.push({ step: 'flee', code: fled.code })
        }
        const lavaEscape = p.mode === 'hazard' && process.env.MCAI_LAVA_ESCAPE_LEGACY !== '1'
        const escapeLava = async (): Promise<SkillResult | undefined> => {
          // P12: in lava every 0.5 s costs 4 hp and the pathfinder cannot move a player in lava
          // (its simulation stops there); walk/jump straight out first, no route search.
          const out = await body.executePrimitive({ type: 'escape_lava', timeoutMs: 3_500 })
          if (out.ok) return ok(startedAt, `Moved off the hazard: ${out.message}`, { ...out.evidence, via: 'escape_lava' })
          attempts.push({ step: 'escape_lava', code: out.code })
          return undefined
        }
        // Gorev 7 (SONRAYA §1.2): out of lava the ~15 s of fire still killed the bot ("burned to death").
        // Put it out: carried water bucket at the feet (and back into the bucket), else walk into visible
        // water within 10 blocks (16 at health < 6). Old behaviour: MCAI_FIRE_LEGACY=1.
        const fireOut = p.mode === 'hazard' && process.env.MCAI_FIRE_LEGACY !== '1'
        const withFireOut = async (result: SkillResult): Promise<SkillResult> => {
          if (!fireOut) return result
          const out = await extinguishFire(body)
          if (!out) return result
          return { ...result, ok: result.ok || out.extinguished, message: `${result.message}; ${out.message}`, evidence: { ...result.evidence, fire: out } }
        }
        if (lavaEscape && state.inLava) {
          const out = await escapeLava()
          if (out) return withFireOut(out)
        }
        if (fireOut && state.onFire && !state.inLava) {
          const standingInFire = (await body.queryBlocks({ center: state.position, radius: 1, names: ['fire', 'soul_fire'], limit: 4 }))
            .some((b) => b.position.x === Math.floor(state.position.x) && b.position.z === Math.floor(state.position.z) && Math.abs(b.position.y - Math.floor(state.position.y)) <= 1)
          if (!standingInFire) {
            const out = await extinguishFire(body)
            if (out?.extinguished) return ok(startedAt, out.message, { fire: out })
            if (out) attempts.push({ step: 'extinguish', code: out.code })
          }
        }
        if (p.mode === 'hazard') {
          const stepped = await body.executePrimitive({ type: 'flee', from: [state.position], distance: 4, timeoutMs: 4_000 })
          if (stepped.ok) return withFireOut(ok(startedAt, `Moved off the hazard: ${stepped.message}`, stepped.evidence))
          attempts.push({ step: 'flee', code: stepped.code })
          // A block-update escape that started beside lava can end inside it (the flow reached the player).
          if (lavaEscape && !state.inLava && (await body.observe()).inLava) {
            const out = await escapeLava()
            if (out) return out
          }
        }

        const nearestHostileNow = hostiles.length ? Math.min(...hostiles.map((e) => e.distance)) : Number.POSITIVE_INFINITY
        const blocks = await body.queryBlocks({ radius: p.radius, visibleOnly: true, limit: 768 })
        const hazardous = /lava|fire|magma_block|cactus|campfire|powder_snow|sweet_berry_bush|pointed_dripstone/
        const key = (x: number, y: number, z: number): string => `${x},${y},${z}`
        const solid = new Set(blocks.filter((b) => b.collision !== false && !/water|lava/.test(b.name)).map((b) => key(b.position.x, b.position.y, b.position.z)))
        const candidates = blocks
          // Standable: a colliding floor with free feet and head cells.
          .filter((block) => block.exposedFaces.includes('up') && !hazardous.test(block.name) && block.collision !== false && !/water|lava|leaves/.test(block.name))
          .filter((block) => !solid.has(key(block.position.x, block.position.y + 2, block.position.z)))
          .map((block) => {
            const target = { x: block.position.x + 0.5, y: block.position.y + 1, z: block.position.z + 0.5 }
            const travel = Math.hypot(target.x - origin.x, target.y - origin.y, target.z - origin.z)
            const hostileClearance = hostiles.length
              ? Math.min(...hostiles.map((e) => Math.hypot(target.x - e.position.x, target.y - e.position.y, target.z - e.position.z)))
              : p.radius
            const rise = target.y - origin.y
            let score = hostileClearance - travel * 0.22
            if (p.mode === 'surface') score += rise * 4
            if (p.mode === 'hazard') score += Math.min(travel, 8) * 0.5
            if (travel < 2) score -= 8
            return { target, score, travel, rise, hostileClearance }
          })
          .filter((candidate) => candidate.travel <= p.radius + 2)
          .filter((candidate) => p.mode !== 'surface' || candidate.rise > (breathed ? -1.5 : 0))
          // A retreat that ends next to the same mob is not an escape (a
          // cornered player stepping one block sideways inside a pit).
          .filter((candidate) => p.mode !== 'retreat' || hostiles.length === 0 || candidate.hostileClearance >= Math.max(4, nearestHostileNow + 2))
          .sort((a, b) => b.score - a.score)

        // Without a direction a model spends its turn scanning blocks (or wanders off) while hp stays at 1.
        const shoreHint = async (): Promise<{ shore?: { x: number; y: number; z: number; distance: number }; hint: string }> => {
          // Rings of small cubes at water level: one wide query stops at its limit on the seabed
          // (a whole lake floor matches) before it ever reaches the bank.
          let top: { position: { x: number; y: number; z: number } } | undefined
          const level = Math.floor(origin.y)
          for (let d = 4; d <= 48 && !top; d += 4) {
            for (let i = 0; i < 16 && !top; i++) {
              const a = (i / 16) * 2 * Math.PI
              const center = { x: Math.floor(origin.x + Math.cos(a) * d) + 0.5, y: level + 0.5, z: Math.floor(origin.z + Math.sin(a) * d) + 0.5 }
              const cube = await body.queryBlocks({ center, radius: 2, limit: 125 })
              const liquid = new Set(cube.filter((b) => /water|lava/.test(b.name)).map((b) => key(b.position.x, b.position.y, b.position.z)))
              top = cube
                .filter((b) => b.collision !== false && b.exposedFaces.includes('up') && !/water|lava|leaves|kelp|seagrass|magma/.test(b.name))
                .filter((b) => Math.abs(b.position.y + 1 - origin.y) <= 2.5 && !liquid.has(key(b.position.x, b.position.y + 1, b.position.z)))
                .sort((x, y) => Math.hypot(x.position.x - origin.x, x.position.z - origin.z) - Math.hypot(y.position.x - origin.x, y.position.z - origin.z))[0]
            }
          }
          if (!top) return { hint: 'no land within 48 blocks at water level; pick a direction and navigation.travel ~60 blocks' }
          const shore = { x: top.position.x + 0.5, y: top.position.y + 1, z: top.position.z + 0.5, distance: Math.round(Math.hypot(top.position.x + 0.5 - origin.x, top.position.z + 0.5 - origin.z)) }
          return { shore, hint: `nearest shore ~${shore.distance}m at ${Math.floor(shore.x)},${shore.y},${Math.floor(shore.z)}: navigation.travel there now` }
        }
        if (candidates.length === 0 && breathed) {
          const { shore, hint } = await shoreHint()
          return { ...ok(startedAt, `Surfaced by swimming straight up; no dry ground in reach; ${hint}`, { ...breathed.evidence, ...(shore ? { shore } : {}) }), code: 'SURFACED_NO_LAND' }
        }
        if (candidates.length === 0) return failed(startedAt, 'NO_ESCAPE_CANDIDATE', `No visible escape surface found for mode=${p.mode}`, true, { attempts })
        const failures: Array<{ target: unknown; code: string }> = []
        // Reflex escape must return before remote MCP clients hit their usual
        // ~30s request timeout. Try a few best candidates with short bounded
        // routes rather than serializing up to twelve 15s Pathfinder attempts.
        for (const candidate of candidates.slice(0, attempts.length ? 3 : 4)) {
          const moved = await body.executePrimitive({ type: 'goto', position: candidate.target, tolerance: 1.25, timeoutMs: 4_500 })
          if (moved.ok) return ok(startedAt, `Escaped danger using ${p.mode} route`, { target: candidate.target, score: candidate.score })
          failures.push({ target: candidate.target, code: moved.code })
          if (moved.code === 'ACTION_IN_PROGRESS' || moved.code === 'ACTION_CANCELLED') break
        }
        if (breathed) {
          const { shore, hint } = await shoreHint()
          return { ...ok(startedAt, `Surfaced by swimming straight up; the routes to dry ground failed; ${hint}`, { ...breathed.evidence, failures, ...(shore ? { shore } : {}) }), code: 'SURFACED_NO_LAND' }
        }
        return failed(startedAt, 'ESCAPE_PATH_FAILED', 'All escape candidates failed pathfinding', true, { attempts, failures })
      }
    },
    {
      id: 'survival.place_bed',
      version: 1,
      category: 'survival',
      description: 'Place a bed robustly by finding two adjacent visible floor blocks with open tops, approaching the site, facing along the two-block footprint, placing the bed and verifying that both bed halves exist. Prefer this over generic building.place_block for beds.',
      params: z.object({
        item: z.string().regex(/_bed$/).default('white_bed'),
        radius: z.number().min(3).max(12).default(7)
      }),
      precondition: (state, p) => state.inventory.some((item) => item.name === p.item && item.count > 0) ? null : `Missing bed item: ${p.item}`,
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const state = await body.observe()
        const blocks = await body.queryBlocks({ radius: p.radius, visibleOnly: true, limit: 768 })
        const hazardous = /lava|fire|magma_block|cactus|campfire|powder_snow|sweet_berry_bush|pointed_dripstone/
        const floors = blocks.filter((block) => block.exposedFaces.includes('up') && !hazardous.test(block.name) && !/_leaves$/.test(block.name))
        const byKey = new Map(floors.map((block) => [`${Math.floor(block.position.x)},${Math.floor(block.position.y)},${Math.floor(block.position.z)}`, block]))
        const directions = [{ x: 1, z: 0 }, { x: -1, z: 0 }, { x: 0, z: 1 }, { x: 0, z: -1 }]
        const candidates: Array<{ foot: Vec3; head: Vec3; look: Vec3; distance: number }> = []
        for (const floor of floors) {
          for (const direction of directions) {
            const adjacentKey = `${Math.floor(floor.position.x) + direction.x},${Math.floor(floor.position.y)},${Math.floor(floor.position.z) + direction.z}`
            if (!byKey.has(adjacentKey)) continue
            const foot = { x: floor.position.x, y: floor.position.y + 1, z: floor.position.z }
            const head = { x: foot.x + direction.x, y: foot.y, z: foot.z + direction.z }
            const center = { x: foot.x + 0.5, y: foot.y, z: foot.z + 0.5 }
            const distance = Math.hypot(center.x - state.position.x, center.y - state.position.y, center.z - state.position.z)
            if (distance < 1.2 || distance > p.radius + 1) continue
            candidates.push({
              foot,
              head,
              look: { x: center.x + direction.x * 4, y: center.y + 1.4, z: center.z + direction.z * 4 },
              distance
            })
          }
        }
        candidates.sort((a, b) => a.distance - b.distance)
        const failures: string[] = []
        for (const candidate of candidates.slice(0, 12)) {
          const approach = await body.executePrimitive({ type: 'goto', position: candidate.foot, tolerance: 3.5, timeoutMs: 3500 })
          if (!approach.ok) { failures.push(approach.code); continue }
          const looked = await body.executePrimitive({ type: 'look_at', position: candidate.look })
          if (!looked.ok) { failures.push(looked.code); continue }
          const placed = await body.executePrimitive({ type: 'place', item: p.item, position: candidate.foot, face: 'up' })
          if (!placed.ok) { failures.push(placed.code); continue }
          await body.executePrimitive({ type: 'wait', ms: 150 })
          const beds = await body.queryBlocks({ names: [p.item], center: candidate.foot, radius: 3, visibleOnly: true, limit: 16 })
          if (beds.length >= 2) return ok(startedAt, `Placed and verified ${p.item}`, { foot: candidate.foot, bedBlocks: beds.map((bed) => bed.position) })
          // A server/version may accept the placement before the second half is
          // observable. Do not keep placing more beds on top of a successful
          // packet; return a retryable verification failure with evidence.
          return failed(startedAt, 'BED_PLACEMENT_NOT_VERIFIED', `Placed ${p.item} but did not observe both bed halves`, true, { foot: candidate.foot, observed: beds.map((bed) => bed.position) })
        }
        return failed(startedAt, 'NO_BED_SITE', `No reachable two-block bed footprint accepted ${p.item}`, true, { failures, candidateCount: candidates.length })
      }
    }
  ]
}
