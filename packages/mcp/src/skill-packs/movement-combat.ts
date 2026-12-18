// Follow, give item, portal, combat and elytra skills. Moved from skill-packs.ts (Gorev 16).
import { z } from 'zod'
import type { Vec3 } from '../contracts.js'
import { isFriend, valuableItem, verifiedFriendRequest, VALUABLE_REQUEST_WINDOW_MS, FRIEND_REQUEST_WINDOW_MS } from '../friend-request.js'
import { failed, ok } from '../skill-result.js'
import type { SkillDefinition } from '../skills.js'

export function createMovementCombatSkills(): SkillDefinition[] {
  return [
    {
      id: 'navigation.follow_player_once',
      version: 2,
      category: 'navigation',
      description: 'Move near a currently visible FRIEND once (strangers are refused: NOT_A_FRIEND); for continuous escort use navigation.follow_player.',
      params: z.object({ username: z.string(), distance: z.number().min(1).max(16).default(3) }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        if (!isFriend(p.username)) return failed(startedAt, 'NOT_A_FRIEND', `${p.username} is not on the friend list; the bot only follows friends`, false)
        const players = await body.queryEntities({ names: [p.username], kinds: ['player'], radius: 128, visibleOnly: true, limit: 8 })
        const player = players[0]
        if (!player) return failed(startedAt, 'PLAYER_NOT_VISIBLE', `Player ${p.username} is not currently visible`)
        return body.executePrimitive({ type: 'goto', position: player.position, tolerance: p.distance })
      }
    },
    {
      id: 'navigation.follow_player',
      version: 1,
      category: 'navigation',
      description: 'Follow a visible FRIEND for up to durationSec (re-targets about once a second, keeps `distance`). Returns FOLLOW_PROGRESS while the friend is still in view: run with background:true to keep following, cancel to stop. Strangers are refused (NOT_A_FRIEND).',
      params: z.object({ username: z.string(), distance: z.number().min(1.5).max(16).default(3), durationSec: z.number().int().min(3).max(25).default(20) }),
      execute: async ({ body, signal }, p) => {
        const startedAt = Date.now()
        if (!isFriend(p.username)) return failed(startedAt, 'NOT_A_FRIEND', `${p.username} is not on the friend list; the bot only follows friends`, false)
        const deadline = startedAt + p.durationSec * 1000
        let lastSeen: Vec3 | undefined
        let moves = 0
        while (Date.now() < deadline) {
          if (signal?.aborted) return failed(startedAt, 'ACTION_CANCELLED', 'Follow cancelled', false, { moves })
          const player = (await body.queryEntities({ names: [p.username], kinds: ['player'], radius: 64, visibleOnly: true, limit: 2 }))[0]
          if (!player) return lastSeen ? failed(startedAt, 'PLAYER_NOT_VISIBLE', `Lost sight of ${p.username}`, true, { lastSeen, moves }) : failed(startedAt, 'PLAYER_NOT_VISIBLE', `Player ${p.username} is not currently visible`)
          lastSeen = player.position
          const me = (await body.observe()).position
          if (Math.hypot(player.position.x - me.x, player.position.z - me.z) > p.distance + 0.75) {
            await body.executePrimitive({ type: 'goto', position: player.position, tolerance: p.distance, timeoutMs: Math.max(1000, Math.min(4000, deadline - Date.now())) })
            moves++
          } else {
            await body.executePrimitive({ type: 'wait', ms: Math.min(1000, Math.max(50, deadline - Date.now())) })
          }
        }
        return { ...ok(startedAt, `Followed ${p.username} for ${p.durationSec}s (${moves} move(s)); call again or run in the background to keep following`, { lastSeen, moves }), code: 'FOLLOW_PROGRESS', retryable: true }
      }
    },
    {
      id: 'social.give_item',
      version: 1,
      category: 'social',
      description: 'Hand items to a FRIEND standing nearby: walks within ~2 blocks, faces them and drops the stack toward them. Needs requestedBy: the friend who asked in game chat within the last 5 min (verified sender). Valuable items (diamonds, ingots, tools, armor, food, beds, ...) only to the person who asked themself (requestedBy == username) within 2 min, plus valuableConfirmed:true. Strangers are refused.',
      params: z.object({
        username: z.string().max(32),
        item: z.string(),
        count: z.number().int().min(1).max(64).default(1),
        requestedBy: z.string().max(32).optional(),
        valuableConfirmed: z.boolean().default(false)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        if (!isFriend(p.username)) return failed(startedAt, 'NOT_A_FRIEND', `${p.username} is not on the friend list; items are only given to friends`, false)
        const valuable = valuableItem.test(p.item)
        if (valuable && (!p.requestedBy || p.requestedBy.trim().toLowerCase() !== p.username.trim().toLowerCase())) {
          return failed(startedAt, 'VALUABLE_NEEDS_OWN_REQUEST', `${p.item} is valuable: only ${p.username} themself can ask for it (requestedBy must be ${p.username})`, false)
        }
        if (valuable && !p.valuableConfirmed) return failed(startedAt, 'VALUABLE_CONFIRM_REQUIRED', `${p.item} is valuable: confirm with valuableConfirmed:true after ${p.username} asked for it in chat`, false)
        const request = await verifiedFriendRequest(body, p.requestedBy, valuable ? VALUABLE_REQUEST_WINDOW_MS : FRIEND_REQUEST_WINDOW_MS)
        if (!request.ok) return failed(startedAt, request.code, `Not giving ${p.item}: ${request.reason}`, false, { requestedBy: p.requestedBy ?? null })
        const before = await body.observe()
        const have = before.inventory.filter((entry) => entry.name === p.item).reduce((sum, entry) => sum + entry.count, 0)
        if (have <= 0) return failed(startedAt, 'MISSING_ITEM', `No ${p.item} in the inventory`, false)
        const count = Math.min(have, p.count)
        let player = (await body.queryEntities({ names: [p.username], kinds: ['player'], radius: 48, visibleOnly: true, limit: 2 }))[0]
        if (!player) return failed(startedAt, 'PLAYER_NOT_VISIBLE', `${p.username} is not in view; meet them first`, true)
        // A thrown stack flies ~2 blocks and can be picked up only after 2 s: from ~2 blocks it lands at the
        // friend's feet; closer, it can land in the bot's own pickup range and come back.
        if (Math.hypot(player.position.x - before.position.x, player.position.z - before.position.z) > 2.6) {
          const moved = await body.executePrimitive({ type: 'goto', position: player.position, tolerance: 2, timeoutMs: 8000 })
          if (!moved.ok) return failed(startedAt, 'CANNOT_REACH_PLAYER', `Could not get next to ${p.username} (${moved.code})`, true)
          player = (await body.queryEntities({ names: [p.username], kinds: ['player'], radius: 16, visibleOnly: true, limit: 2 }))[0] ?? player
        }
        await body.executePrimitive({ type: 'look_at', position: { x: player.position.x, y: player.position.y + 1, z: player.position.z } })
        // The head turn reaches the server over a few ticks (strict look-speed limit): throw after it settled.
        await body.executePrimitive({ type: 'wait', ms: 350 })
        const tossed = await body.executePrimitive({ type: 'toss', item: p.item, count })
        if (!tossed.ok) return failed(startedAt, tossed.code, `Could not drop ${p.item}: ${tossed.message}`, tossed.retryable)
        const after = await body.observe()
        const left = after.inventory.filter((entry) => entry.name === p.item).reduce((sum, entry) => sum + entry.count, 0)
        if (have - left < count) return failed(startedAt, 'GIVE_NOT_VERIFIED', `Dropped but the inventory still holds ${left} ${p.item}`, true, { have, left })
        return ok(startedAt, `Dropped ${count} ${p.item} toward ${p.username} (asked by ${p.requestedBy})`, { username: p.username, item: p.item, count, requestedBy: p.requestedBy, requestHeardAt: request.at, valuable })
      }
    },
    {
      id: 'navigation.enter_portal',
      version: 2,
      category: 'navigation',
      description: 'Navigate into a known portal block and wait for a dimension transition.',
      params: z.object({ x: z.number(), y: z.number(), z: z.number(), timeoutMs: z.number().int().min(1000).max(30000).default(15000) }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const before = await body.observe()
        // Portal blocks are a thin slab in the middle of the cell: stand in the
        // cell's centre (the block coordinate itself is its corner) and stay
        // there for the ~4 s a survival player needs to be teleported.
        const cellCenter = { x: Math.floor(p.x) + 0.5, y: Math.floor(p.y), z: Math.floor(p.z) + 0.5 }
        const moved = await body.executePrimitive({ type: 'goto', position: cellCenter, tolerance: 0.3 })
        if (!moved.ok) return moved
        const deadline = Date.now() + p.timeoutMs
        let nudgedAt = Date.now()
        while (Date.now() < deadline) {
          await body.executePrimitive({ type: 'wait', ms: 250 })
          const state = await body.observe()
          if (state.dimension !== before.dimension) return ok(startedAt, `Dimension changed ${before.dimension} -> ${state.dimension}`, { from: before.dimension, to: state.dimension })
          // Pushed out of the slab (mob, knockback, edge stop): step back in.
          if (Date.now() - nudgedAt > 2_500 && Math.hypot(state.position.x - cellCenter.x, state.position.z - cellCenter.z) > 0.25) {
            await body.executePrimitive({ type: 'goto', position: cellCenter, tolerance: 0.2, timeoutMs: 2_000 })
            nudgedAt = Date.now()
          }
        }
        return failed(startedAt, 'PORTAL_TIMEOUT', 'No dimension transition observed before timeout')
      }
    },
    {
      id: 'combat.attack_nearest_hostile',
      version: 1,
      category: 'combat',
      description: 'Attack the nearest visible hostile and wait for it to disappear/die or until timeout.',
      params: z.object({ radius: z.number().min(1).max(64).default(16), timeoutMs: z.number().int().min(1000).max(60000).default(20000) }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const hostiles = await body.queryEntities({ radius: p.radius, hostileOnly: true, visibleOnly: true, limit: 64 })
        const target = hostiles[0]
        if (!target) return failed(startedAt, 'NO_HOSTILE', 'No visible hostile in range', true)
        const attack = await body.executePrimitive({ type: 'attack', entityId: target.id })
        if (!attack.ok) return attack
        const deadline = Date.now() + p.timeoutMs
        while (Date.now() < deadline) {
          await body.executePrimitive({ type: 'wait', ms: 250 })
          const remaining = await body.queryEntities({ radius: p.radius * 2, limit: 256 })
          if (!remaining.some((e) => e.id === target.id)) return ok(startedAt, `Hostile ${target.name} no longer tracked`, { targetId: target.id })
          const visible = await body.queryEntities({ radius: p.radius * 2, visibleOnly: true, limit: 256 })
          if (!visible.some((e) => e.id === target.id)) {
            await body.cancelCurrentAction('combat-line-of-sight-lost')
            return failed(startedAt, 'TARGET_NOT_VISIBLE', `Target ${target.name} is no longer visible`, true, { targetId: target.id })
          }
          const state = await body.observe()
          if (state.health <= 4) {
            await body.cancelCurrentAction('combat-low-health')
            return failed(startedAt, 'RETREAT_LOW_HEALTH', 'Combat aborted due to critical health', true, { health: state.health })
          }
        }
        await body.cancelCurrentAction('combat-timeout')
        return failed(startedAt, 'COMBAT_TIMEOUT', `Target ${target.name} still tracked after timeout`, true)
      }
    },
    {
      id: 'combat.ranged_attack',
      version: 1,
      category: 'combat',
      description: 'Use projectile ballistics/auto-aim to fire one or more bow/crossbow/trident shots at a tracked visible entity.',
      params: z.object({
        entityId: z.number().int(),
        weapon: z.enum(['bow', 'crossbow', 'trident']).default('bow'),
        shots: z.number().int().min(1).max(16).default(1)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        let fired = 0
        for (let i = 0; i < p.shots; i++) {
          const target = (await body.queryEntities({ radius: 128, visibleOnly: true, limit: 512 })).find((e) => e.id === p.entityId)
          if (!target) return fired > 0 ? ok(startedAt, `Target disappeared after ${fired} ranged shots`, { fired }) : failed(startedAt, 'TARGET_NOT_VISIBLE', `Entity ${p.entityId} not visible`, true)
          const shot = await body.executePrimitive({ type: 'ranged_attack', entityId: p.entityId, weapon: p.weapon })
          if (!shot.ok) return shot
          fired++
        }
        return ok(startedAt, `Fired ${fired} ${p.weapon} shot(s)`, { fired })
      }
    },
    {
      id: 'navigation.elytra_fly_to',
      version: 1,
      category: 'navigation',
      description: 'Autonomously audit elytra/rockets, take off, cruise with terrain avoidance, and land near X/Z. A flight outlasts one call: it returns ELYTRA_PROGRESS (ok) while still airborne and keeps flying; call again with the same x/z (or background:true) until OK. Other movement is refused with ELYTRA_IN_FLIGHT meanwhile; cancel_action stops the flight.',
      params: z.object({
        x: z.number(), z: z.number(), mode: z.enum(['FAST', 'MED', 'LOW']).default('MED'),
        cruiseAlt: z.number().min(80).max(320).default(180), timeoutMs: z.number().int().min(10_000).max(600_000).default(180_000)
      }),
      execute: async ({ body }, p) => body.executePrimitive({ type: 'elytra_fly_to', x: p.x, z: p.z, mode: p.mode, cruiseAlt: p.cruiseAlt, timeoutMs: p.timeoutMs })
    }
    ,
  ]
}
