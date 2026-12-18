// resource.* skills (collect, search animals, hunt, pick up drops). Moved from skill-packs.ts (Gorev 16).
import { z } from 'zod'
import type { Vec3 } from '../contracts.js'
import { failed, ok } from '../skill-result.js'
import { animalSearchState } from './shared.js'
import type { SkillDefinition } from '../skills.js'

export function createResourceSkills(): SkillDefinition[] {
  return [
    {
      id: 'resource.collect_visible_blocks',
      version: 2,
      category: 'resource',
      description: 'Iteratively find and mine a requested number of currently/recurrently visible blocks of one type, rescanning after each successful mine so newly exposed blocks can be collected.',
      params: z.object({
        block: z.string(),
        count: z.number().int().positive(),
        radius: z.number().min(1).max(64).default(32),
        timeBudgetMs: z.number().int().min(1000).max(60_000).default(20_000)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        let mined = 0
        let rescans = 0
        let attempts = 0
        const failures: Array<{ position: Vec3; code: string }> = []
        const failedPositions = new Set<string>()
        const key = (position: Vec3) => `${position.x},${position.y},${position.z}`
        // Gorev 18 A.3-2: recent death zones are skipped (MCAI_DEATH_ZONES=0 disables).
        const skippedNearDeath = new Set<string>()

        while (mined < p.count && Date.now() < deadline) {
          if (signal?.aborted) {
            return failed(startedAt, 'ACTION_CANCELLED', signal.reason instanceof Error ? signal.reason.message : String(signal.reason ?? 'Collection cancelled'), false, {
              mined, requested: p.count, attempts, rescans, failures
            })
          }
          rescans++
          const blocks = await body.queryBlocks({
            names: [p.block],
            radius: p.radius,
            visibleOnly: true,
            limit: Math.min(512, Math.max(32, (p.count - mined) * 8))
          })
          // Never pick the block the player stands on while other sources
          // exist: digging the own support drops the player (often into a
          // cave) and ends the collection. It stays a last resort.
          const observed = await body.observe()
          const feet = observed.position
          const underFeet = (block: { position: Vec3 }) => block.position.y === Math.floor(feet.y) - 1 &&
            Math.abs(block.position.x + 0.5 - feet.x) < 1.3 && Math.abs(block.position.z + 0.5 - feet.z) < 1.3
          const notFailed = blocks.filter((block) => !failedPositions.has(key(block.position)))
          const zoned = body.deathZones ? body.deathZones.partition(notFailed, observed.dimension) : { kept: notFailed, skipped: [] }
          for (const block of zoned.skipped) skippedNearDeath.add(key(block.position))
          const candidates = zoned.kept.sort((a, b) => Number(underFeet(a)) - Number(underFeet(b)))
          if (candidates.length === 0) {
            if (mined === 0 && attempts === 0) {
              if (skippedNearDeath.size > 0) {
                return failed(startedAt, 'ONLY_NEAR_RECENT_DEATH', `Every visible ${p.block} within ${p.radius} blocks is near a recent death point; it is avoided for a few minutes (look elsewhere, or mine one explicitly with resource.mine_block)`, true, {
                  mined, requested: p.count, rescans, skippedNearDeath: skippedNearDeath.size
                })
              }
              return failed(startedAt, 'NO_VISIBLE_SOURCE', `No visible ${p.block} found within ${p.radius} blocks`, true, {
                mined, requested: p.count, rescans
              })
            }
            break
          }

          let progressThisScan = false
          for (const block of candidates) {
            if (Date.now() >= deadline || mined >= p.count) break
            attempts++
            body.deathZones?.noteTarget(block.position)
            const result = await body.executePrimitive({ type: 'mine', position: block.position })
            if (result.ok) {
              mined++
              progressThisScan = true
              // Allow the next block face/drop to settle before asking for a
              // fresh visible candidate set. This is intentionally a rescan,
              // not a stale initial-list walk.
              await body.executePrimitive({ type: 'wait', ms: 60 })
              break
            }
            failedPositions.add(key(block.position))
            failures.push({ position: block.position, code: result.code })
          }
          if (!progressThisScan && candidates.every((block) => failedPositions.has(key(block.position)))) continue
        }
        if (mined < p.count) {
          return failed(startedAt, 'PARTIAL_COLLECTION', `Mined ${mined}/${p.count} ${p.block}; no further reachable visible source appeared within the time/radius budget`, true, {
            mined, requested: p.count, attempts, rescans, failures, timeBudgetMs: p.timeBudgetMs,
            ...(skippedNearDeath.size > 0 ? { skippedNearDeath: skippedNearDeath.size } : {})
          })
        }
        return ok(startedAt, `Mined ${mined} ${p.block}`, { mined, attempts, rescans, ...(skippedNearDeath.size > 0 ? { skippedNearDeath: skippedNearDeath.size } : {}) })
      }
    },
    {
      id: 'resource.search_animals',
      version: 2,
      category: 'resource',
      description: 'Search the surrounding surface for passive animals (default: cow, pig, chicken, sheep, rabbit, mooshroom; or pass species such as ["sheep"] for wool). Walks bounded overland legs, preferring directions not searched recently, and checks what is actually visible after every leg. Returns FOUND with the visible animals (then use resource.hunt_food or shear) or NOT_FOUND with the searched area; call again to widen the search. Daylight, open terrain.',
      params: z.object({
        species: z.array(z.string()).min(1).max(8).optional(),
        legLength: z.number().min(8).max(32).default(22),
        maxDistance: z.number().min(16).max(256).default(96),
        timeBudgetMs: z.number().int().min(4000).max(16500).default(15500)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        const wanted = new Set(p.species ?? ['cow', 'pig', 'chicken', 'sheep', 'rabbit', 'mooshroom'])
        const visibleAnimals = async () => (await body.queryEntities({ radius: 40, visibleOnly: true, limit: 128 }))
          .filter((entity) => wanted.has(entity.name) && (entity.health == null || entity.health > 0))
          .sort((a, b) => a.distance - b.distance)
          .slice(0, 8)
          .map((entity) => ({ id: entity.id, name: entity.name, distance: Math.round(entity.distance * 10) / 10, position: entity.position }))
        const origin = (await body.observe()).position
        let found = await visibleAnimals()
        if (found.length > 0) return { ...ok(startedAt, `Found ${found.length} visible animal(s): ${found.map((a) => a.name).join(', ')}`, { animals: found, searched: [] }), code: 'FOUND' }
        const searched: Vec3[] = []
        let pos = origin
        // Systematic coverage: expanding rings of 8 waypoints around a search
        // centre that persists across calls, so repeated calls keep widening
        // instead of re-walking the same ground.
        const state = animalSearchState
        // A centre left behind by an earlier call is only useful while the
        // player is still inside the ring being walked; otherwise every leg
        // heads back across already-searched (or unreachable) ground.
        if (!state.center || Date.now() - state.at > 20 * 60_000 || Math.hypot(pos.x - state.center.x, pos.z - state.center.z) > Math.min(p.maxDistance + 32, (state.ring + 1) * p.legLength)) {
          state.center = { x: pos.x, y: pos.y, z: pos.z }
          state.ring = 1
          state.index = 0
        }
        const center = state.center
        let stuckLegs = 0
        while (Date.now() < deadline - 2500) {
          if (signal?.aborted) break
          if (state.ring * p.legLength > p.maxDistance) { state.ring = 1; state.index = 0; break }
          const angle = (state.index / 8) * Math.PI * 2 + (state.ring % 2 === 0 ? Math.PI / 8 : 0)
          const waypoint = { x: center.x + Math.cos(angle) * state.ring * p.legLength, y: pos.y, z: center.z + Math.sin(angle) * state.ring * p.legLength }
          state.index++
          if (state.index >= 8) { state.index = 0; state.ring++ }
          state.at = Date.now()
          const result = await body.executePrimitive({ type: 'goto', position: waypoint, xzOnly: true, tolerance: 3, timeoutMs: Math.max(1500, Math.min(7000, deadline - Date.now() - 1500)) })
          if (result.code === 'ACTION_CANCELLED') break
          const previous = pos
          pos = (await body.observe()).position
          searched.push(pos)
          // Unreachable waypoints (water, cliffs) are skipped; several legs in a
          // row without moving means the player itself is stuck.
          if (Math.hypot(pos.x - previous.x, pos.z - previous.z) < 1.5) {
            if (++stuckLegs >= 3) break
            // Blocked on this side (water, cliff, wall): try the opposite
            // direction next instead of the neighbouring waypoint.
            state.index = (state.index + 3) % 8
          } else stuckLegs = 0
          found = await visibleAnimals()
          if (found.length > 0) {
            state.center = undefined
            return { ...ok(startedAt, `Found ${found.length} visible animal(s) after ${searched.length} leg(s): ${found.map((a) => a.name).join(', ')}`, { animals: found, searched }), code: 'FOUND' }
          }
        }
        return failed(startedAt, 'NOT_FOUND', `No ${[...wanted].join('/')} seen after ${searched.length} search leg(s). Animals are scarce here: prefer utility.fish at known water or a wheat farm; search again at most once more today (recent directions are avoided)`, true, { searched, origin, position: pos, searchCenter: center, nextRing: state.ring })
      }
    },
    {
      id: 'resource.hunt_food',
      version: 3,
      category: 'resource',
      description: 'Hunt visible passive food animals (cow, pig, chicken, sheep, rabbit, mooshroom) nearest first, kill them with the best carried weapon, pick up their drops and verify that raw meat actually entered the inventory. Returns NO_FOOD_ANIMALS_VISIBLE when none is in sight (explore open grassland in daylight, not caves). Cook the result with processing.smelt.',
      params: z.object({
        radius: z.number().min(4).max(48).default(24),
        maxKills: z.number().int().min(1).max(4).default(2),
        timeBudgetMs: z.number().int().min(4000).max(14_000).default(13_000)
      }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        const meat = /^(?:beef|porkchop|chicken|mutton|rabbit)$/
        const meatCount = (state: Awaited<ReturnType<typeof body.observe>>) => state.inventory.filter((item) => meat.test(item.name)).reduce((sum, item) => sum + item.count, 0)
        const before = await body.observe()
        const beforeMeat = meatCount(before)
        const animals = (await body.queryEntities({ radius: p.radius, visibleOnly: true, limit: 128 }))
          .filter((entity) => /^(?:cow|pig|chicken|sheep|rabbit|mooshroom)$/.test(entity.name))
          // Dying animals stay tracked for the ~1s death animation.
          .filter((entity) => entity.health == null || entity.health > 0)
          .sort((a, b) => a.distance - b.distance)
        if (animals.length === 0) {
          return failed(startedAt, 'NO_FOOD_ANIMALS_VISIBLE', `No cow/pig/chicken/sheep/rabbit visible within ${p.radius} blocks; explore open grassland in daylight (not caves) or fish`, true)
        }
        const kills: Array<{ id: number; name: string; at?: Vec3 }> = []
        const failures: Array<{ id: number; name: string; code: string }> = []
        try {
          for (const target of animals.slice(0, p.maxKills + 2)) {
            // Keep ~5s for walking to the drops; a kill without pickup is wasted.
            if (kills.length >= p.maxKills || Date.now() >= deadline - 5000) break
            if (signal?.aborted) break
            const attack = await body.executePrimitive({ type: 'attack', entityId: target.id })
            if (!attack.ok) { failures.push({ id: target.id, name: target.name, code: attack.code }); continue }
            const targetDeadline = Math.min(deadline - 1200, Date.now() + 8_000)
            let lastPosition: Vec3 | undefined = target.position
            let lastDistance = target.distance
            let dead = false
            let lost = false
            while (Date.now() < targetDeadline && !signal?.aborted) {
              await body.executePrimitive({ type: 'wait', ms: 200 })
              const events = await body.getEvents(startedAt)
              if (events.some((event) => event.type === 'entity_dead' && event.subject === String(target.id))) { dead = true; break }
              const current = (await body.queryEntities({ radius: p.radius + 8, limit: 256 })).find((entity) => entity.id === target.id)
              if (!current) {
                // Vanishing is only a kill when it happened in melee reach
                // after a hit. A fleeing animal that drops out of tracking was
                // counted as a kill before, sending the pickup to an empty spot.
                const hit = events.some((event) => event.type === 'entity_hurt' && event.subject === String(target.id))
                if (hit && lastDistance <= 6) dead = true
                else lost = true
                break
              }
              lastPosition = current.position
              lastDistance = current.distance
              if ((await body.observe()).health <= 6) break
            }
            await body.cancelCurrentAction('resource.hunt_food-target-finished')
            if (dead) kills.push({ id: target.id, name: target.name, at: lastPosition })
            else failures.push({ id: target.id, name: target.name, code: lost ? 'TARGET_LOST' : 'COMBAT_TIMEOUT' })
          }
        } finally {
          await body.cancelCurrentAction('resource.hunt_food-finished')
        }

        // Drops land where the animal died. Walk onto each visible drop with
        // the pickup-box aware approach; if none is visible (tall grass,
        // flowers hide them) walk over the death spot like a player would.
        const pickupDeadline = deadline + 2500
        const visited = new Set<number>()
        const tries = new Map<number, number>()
        for (let pass = 0; pass < 10 && Date.now() < pickupDeadline && kills.length > 0; pass++) {
          if (meatCount(await body.observe()) > beforeMeat && pass >= kills.length) break
          const drops = (await body.queryEntities({ kinds: ['item'], radius: 14, limit: 32 }))
            .filter((drop) => !visited.has(drop.id) && kills.some((kill) => kill.at && Math.hypot(drop.position.x - kill.at.x, drop.position.z - kill.at.z) <= 5))
            // Meat first: feathers/leather are a bonus.
            .sort((a, b) => Number(!meat.test(a.name)) - Number(!meat.test(b.name)) || a.distance - b.distance)
          const drop = drops[0]
          if (drop) {
            // A drop still in its pickup delay or behind a bump gets a second try.
            const tried = (tries.get(drop.id) ?? 0) + 1
            tries.set(drop.id, tried)
            if (tried >= 2) visited.add(drop.id)
            await body.executePrimitive({ type: 'approach_item', position: drop.position, timeoutMs: Math.min(3500, Math.max(900, pickupDeadline - Date.now())) })
          } else {
            const spot = kills.find((kill) => kill.at && !visited.has(-kill.id))
            if (!spot?.at) break
            visited.add(-spot.id)
            await body.executePrimitive({ type: 'approach_item', position: spot.at, timeoutMs: Math.min(3500, Math.max(900, pickupDeadline - Date.now())) })
          }
          await body.executePrimitive({ type: 'wait', ms: 150 })
        }

        const after = await body.observe()
        const gained = meatCount(after) - beforeMeat
        const evidence = { kills, failures, rawMeatGained: gained, rawMeat: after.inventory.filter((item) => meat.test(item.name)).map((item) => ({ name: item.name, count: item.count })) }
        if (gained > 0) return ok(startedAt, `Hunted ${kills.length} animal(s) and picked up ${gained} raw meat; cook it with processing.smelt`, evidence)
        if (kills.length > 0) return failed(startedAt, 'HUNT_DROPS_NOT_COLLECTED', `Killed ${kills.length} animal(s) but no raw meat entered the inventory; try resource.collect_dropped_items`, true, evidence)
        return failed(startedAt, 'HUNT_FAILED', `Could not kill any visible food animal (${failures.map((entry) => `${entry.name}:${entry.code}`).join(', ')})`, true, evidence)
      }
    },
    {
      id: 'resource.collect_dropped_items',
      version: 4,
      category: 'resource',
      description: 'Collect currently visible dropped-item entities by walking over them with short bounded movement. Reacquires each entity by id after movement so drifting/bouncing drops are chased at their current position instead of a stale snapshot. Can filter by the real dropped stack item name (for example oak_log or cobblestone). Useful when mining/tree drops were not auto-picked up; never searches through walls.',
      params: z.object({
        item: z.string().optional(),
        radius: z.number().min(1).max(32).default(12),
        maxItems: z.number().int().min(1).max(32).default(12),
        timeBudgetMs: z.number().int().min(1000).max(20_000).default(10_000)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        let collected = 0
        let visited = 0
        let reacquires = 0
        let positionUpdates = 0
        let nudged = 0
        const failures: Array<{ id: number; code: string }> = []
        const initial = await body.queryEntities({ kinds: ['item'], radius: p.radius, visibleOnly: true, limit: Math.min(128, p.maxItems * 4) })
        const targets = initial.filter((entry) => !p.item || entry.name === p.item).slice(0, p.maxItems)
        if (targets.length === 0) return failed(startedAt, 'NO_VISIBLE_DROPS', `No visible dropped${p.item ? ` ${p.item}` : ''} items within ${p.radius} blocks`, true)
        for (const target of targets) {
          if (Date.now() >= deadline) break
          visited++
          let lastPosition = target.position
          let picked = false
          let lastMoveCode = 'UNKNOWN'

          for (let chase = 0; chase < 4 && Date.now() < deadline; chase++) {
            const liveEntities = await body.queryEntities({ kinds: ['item'], radius: p.radius, visibleOnly: true, limit: 128 })
            const current = liveEntities.find((entry) => entry.id === target.id)
            reacquires++
            if (!current) {
              picked = true
              break
            }
            if (Math.hypot(
              current.position.x - lastPosition.x,
              current.position.y - lastPosition.y,
              current.position.z - lastPosition.z
            ) > 0.35) positionUpdates++
            lastPosition = current.position

            let moved = await body.executePrimitive({
              type: 'approach_item',
              position: current.position,
              timeoutMs: Math.min(3000, Math.max(900, deadline - Date.now()))
            })
            lastMoveCode = moved.code
            if (!moved.ok && Date.now() < deadline) {
              moved = await body.executePrimitive({
                type: 'goto_parkour',
                position: current.position,
                tolerance: 0.9,
                timeoutMs: Math.min(2500, Math.max(900, deadline - Date.now()))
              })
              lastMoveCode = moved.code
            }

            await body.executePrimitive({ type: 'wait', ms: 180 })
            const afterMove = await body.queryEntities({ kinds: ['item'], radius: p.radius, visibleOnly: true, limit: 128 })
            const remaining = afterMove.find((entry) => entry.id === target.id)
            reacquires++
            if (!remaining) {
              picked = true
              break
            }
            // A drop in a one-high gap (under leaves, a ledge) is out of the
            // pathfinder's reach, but a player walks up against it and grabs it.
            // Sneaking keeps the nudge from walking off an edge.
            const me = (await body.observe()).position
            if (Math.hypot(remaining.position.x - me.x, remaining.position.z - me.z) <= 2.6 && Math.abs(remaining.position.y - me.y) <= 1.2) {
              await body.executePrimitive({ type: 'look_at', position: { x: remaining.position.x, y: me.y + 1.5, z: remaining.position.z } })
              await body.executePrimitive({ type: 'set_control', control: 'sneak', state: true })
              await body.executePrimitive({ type: 'set_control', control: 'forward', state: true })
              await body.executePrimitive({ type: 'wait', ms: 900 })
              await body.executePrimitive({ type: 'set_control', control: 'forward', state: false })
              await body.executePrimitive({ type: 'set_control', control: 'sneak', state: false })
              await body.executePrimitive({ type: 'wait', ms: 200 })
              reacquires++
              if (!(await body.queryEntities({ kinds: ['item'], radius: p.radius, visibleOnly: true, limit: 128 })).some((entry) => entry.id === target.id)) {
                picked = true
                nudged++
                break
              }
            }
            if (!moved.ok) break
            if (Math.hypot(
              remaining.position.x - current.position.x,
              remaining.position.y - current.position.y,
              remaining.position.z - current.position.z
            ) > 0.35) positionUpdates++
            lastPosition = remaining.position
          }

          if (picked) collected++
          else failures.push({ id: target.id, code: lastMoveCode === 'OK' ? 'DROP_STILL_PRESENT' : lastMoveCode })
        }
        const evidence = { collected, visited, requested: targets.length, failures, reacquires, positionUpdates, nudged }
        if (collected === 0) return failed(startedAt, 'DROP_PICKUP_FAILED', `Visited ${visited} visible drop target(s) but collected none`, true, evidence)
        return ok(startedAt, `Collected ${collected}/${targets.length} visible dropped item target(s)`, evidence)
      }
    }
  ]
}
