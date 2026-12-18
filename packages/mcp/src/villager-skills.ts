import { z } from 'zod'
import type { SkillContext, SkillDefinition } from './skills.js'
import type { SkillResult } from './contracts.js'

const BED_NAMES = ['white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray', 'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black'].map((color) => `${color}_bed`)

// Long villager jobs span several MCP calls (each is capped well below the
// minutes they need); remember what was already done per pair / zombie.
const breedState = new Map<string, { startedAt: number; initialIds: number[]; fed: number[]; rounds: number; bedFailures: Array<{ at: { x: number; y: number; z: number }; code: string }> }>()
const cureState = new Map<number, { at: number; position: { x: number; y: number; z: number } }>()
const ok = (startedAt: number, message: string, evidence: Record<string, unknown> = {}): SkillResult => ({ ok: true, code: 'OK', message, startedAt, endedAt: Date.now(), evidence, retryable: false })
const failed = (startedAt: number, code: string, message: string, retryable = true, evidence: Record<string, unknown> = {}): SkillResult => ({ ok: false, code, message, startedAt, endedAt: Date.now(), evidence, retryable })

export function createVillagerSkillPack(): SkillDefinition[] {
  return [
    {
      id: 'villager.reroll_trade',
      version: 1,
      category: 'villager',
      description: 'Cycle an untraded villager workstation until a trade matching requested input/output appears, with live trade inspection after each placement.',
      params: z.object({
        entityId: z.number().int(), workstationItem: z.string(), workstation: z.object({ x: z.number(), y: z.number(), z: z.number() }),
        desiredOutput: z.string().optional(), desiredInput: z.string().optional(), maxRolls: z.number().int().min(1).max(128).default(32), settleMs: z.number().int().min(250).max(10000).default(1500)
      }).refine((x) => Boolean(x.desiredOutput || x.desiredInput), 'desiredOutput or desiredInput is required'),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const matches = (trades: any[]) => trades.find((trade) => (!p.desiredOutput || trade.output?.name === p.desiredOutput) && (!p.desiredInput || trade.firstInput?.name === p.desiredInput || trade.secondInput?.name === p.desiredInput))
        let claimWaits = 0
        for (let roll = 0; roll <= p.maxRolls; roll++) {
          let noTradeWindow = false
          try {
            const current = await body.inspectVillager(p.entityId)
            const locked = current.trades.some((trade) => (trade.uses ?? 0) > 0)
            const match = matches(current.trades)
            if (match) return ok(startedAt, `Desired villager trade found at index ${match.index}`, { roll, trade: match })
            if (locked) return failed(startedAt, 'VILLAGER_TRADES_LOCKED', 'Villager has already been traded with; profession offers can no longer be safely rerolled', false, { trades: current.trades })
          } catch { noTradeWindow = true /* no profession yet or mid-transition */ }
          if (roll === p.maxRolls) break
          const blocks = await body.queryBlocks({ center: p.workstation, radius: 1.5, visibleOnly: true, limit: 16 })
          const station = blocks.find((block) => Math.floor(block.position.x) === Math.floor(p.workstation.x) && Math.floor(block.position.y) === Math.floor(p.workstation.y) && Math.floor(block.position.z) === Math.floor(p.workstation.z))
          // A freshly placed job site takes the villager a few seconds to
          // claim; breaking it again before that only restarts the wait.
          if (station && noTradeWindow && claimWaits < 3) {
            claimWaits++
            roll--
            await body.executePrimitive({ type: 'wait', ms: p.settleMs })
            continue
          }
          claimWaits = 0
          if (station) {
            const broken = await body.executePrimitive({ type: 'mine', position: p.workstation })
            if (!broken.ok) return broken
            await body.executePrimitive({ type: 'wait', ms: 350 })
          }
          const placed = await body.executePrimitive({ type: 'place', item: p.workstationItem, position: p.workstation })
          if (!placed.ok) return placed
          await body.executePrimitive({ type: 'wait', ms: p.settleMs })
        }
        return failed(startedAt, 'TRADE_REROLL_EXHAUSTED', `No matching trade after ${p.maxRolls} workstation rolls`, true)
      }
    },
    {
      id: 'villager.breed_pair',
      version: 4,
      category: 'villager',
      description: 'Feed two visible villagers with verified food tosses, optionally place beds, and verify a new villager entity appears nearby. Every villager claims one bed as its home, so breeding needs visible beds >= nearby villagers + 1 (checked before any food is tossed; skipBedCheck=true when the beds are out of sight). Breeding takes longer than one call: it returns BREEDING_PROGRESS (ok) and the same call again (or background:true) keeps watching, re-feeding once, until a baby appears or patienceSec runs out.',
      params: z.object({
        firstEntityId: z.number().int(), secondEntityId: z.number().int(), foodItem: z.enum(['bread', 'carrot', 'potato', 'beetroot']).default('bread'),
        foodEach: z.number().int().min(3).max(24).default(6), beds: z.array(z.object({ item: z.string().default('white_bed'), x: z.number(), y: z.number(), z: z.number() })).max(8).default([]),
        timeoutMs: z.number().int().min(3000).max(120000).default(16000),
        patienceSec: z.number().int().min(30).max(600).default(120),
        skipBedCheck: z.boolean().default(false)
      }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeoutMs
        const key = [p.firstEntityId, p.secondEntityId].sort((a, b) => a - b).join('-')
        let state = breedState.get(key)
        if (state && Date.now() - state.startedAt > (p.patienceSec + 120) * 1000) { breedState.delete(key); state = undefined }
        if (!state) {
          const initial = await body.queryEntities({ names: ['villager'], radius: 48, visibleOnly: true, limit: 64 })
          state = { startedAt, initialIds: initial.map((entry) => entry.id), fed: [], rounds: 0, bedFailures: [] }
          breedState.set(key, state)
          // Beds only need to exist somewhere nearby; one that will not go down
          // (head cell blocked) is noted instead of aborting the breeding.
          for (const bed of p.beds) {
            const code = await placeBedAt(body, bed.item, { x: bed.x, y: bed.y, z: bed.z })
            if (code) state.bedFailures.push({ at: { x: bed.x, y: bed.y, z: bed.z }, code })
          }
          if (p.beds.length > 0 && state.bedFailures.length === p.beds.length) {
            breedState.delete(key)
            return failed(startedAt, 'BEDS_NOT_PLACED', 'None of the requested beds could be placed (each needs a free cell for its head in the facing direction); villagers only breed with a free bed nearby', true, { bedFailures: state.bedFailures })
          }
          // Each villager keeps one bed as its home; the baby needs a vacant one.
          // Without it the parents eat the food and nothing is born (checked on
          // 26.1: two villagers + two beds never bred, a third bed gave a baby).
          if (!p.skipBedCheck) {
            const first = initial.find((entry) => entry.id === p.firstEntityId)
            if (first) {
              const near = initial.filter((entry) => Math.hypot(entry.position.x - first.position.x, entry.position.y - first.position.y, entry.position.z - first.position.z) <= 16).length
              const bedBlocks = await body.queryBlocks({ names: BED_NAMES, center: first.position, radius: 16, visibleOnly: true, limit: 128 })
              const beds = Math.ceil(bedBlocks.length / 2)
              if (beds < near + 1) {
                breedState.delete(key)
                return failed(startedAt, 'NOT_ENOUGH_BEDS', `Only ${beds} visible bed(s) near ${near} villager(s); every villager claims one bed as its home and the baby needs one more, so place ${near + 1 - beds} more bed(s) (or pass skipBedCheck=true if beds exist out of sight). No food was tossed.`, true, { beds, villagers: near, needed: near + 1, bedFailures: state.bedFailures })
              }
            }
          }
        }
        const current = state
        const initialIds = new Set(current.initialIds)
        const progress = (message: string): SkillResult => ({ ...ok(startedAt, message, { fed: current.fed, rounds: current.rounds, watchedSec: Math.round((Date.now() - current.startedAt) / 1000), bedFailures: current.bedFailures }), code: 'BREEDING_PROGRESS' })
        // Toss from close range at the villager's feet so the other one does not
        // grab the stack; one villager hoarding all the food (seen on 26.1) means
        // no breeding, so a second, smaller round goes out later.
        const carried = async (): Promise<number> => (await body.observe()).inventory.filter((item) => item.name === p.foodItem).reduce((sum, item) => sum + item.count, 0)
        const tossTo = async (entityId: number, count: number): Promise<SkillResult | null> => {
          const entity = (await body.queryEntities({ names: ['villager'], radius: 48, visibleOnly: true, limit: 64 })).find((x) => x.id === entityId)
          if (!entity) return failed(startedAt, 'VILLAGER_NOT_VISIBLE', `Villager ${entityId} not visible`, true)
          const move = await body.executePrimitive({ type: 'goto', position: entity.position, tolerance: 1.5, timeoutMs: Math.max(1000, Math.min(8000, deadline - Date.now() - 2500)) })
          if (!move.ok) return move
          // Tossed items fly where the player looks: face the villager first.
          const now = (await body.queryEntities({ names: ['villager'], radius: 8, visibleOnly: true, limit: 16 })).find((x) => x.id === entityId) ?? entity
          await body.executePrimitive({ type: 'look_at', position: { x: now.position.x, y: now.position.y + 0.1, z: now.position.z } })
          const toss = await body.executePrimitive({ type: 'toss', item: p.foodItem, count })
          if (!toss.ok) return toss
          await body.executePrimitive({ type: 'wait', ms: 600 })
          return null
        }
        for (const entityId of [p.firstEntityId, p.secondEntityId]) {
          if (current.fed.includes(entityId)) continue
          if (deadline - Date.now() < 4000) return progress('Still feeding the pair; call again to continue')
          const stop = await tossTo(entityId, p.foodEach)
          if (stop) { breedState.delete(key); return stop }
          current.fed.push(entityId)
          current.rounds = 1
        }
        while (Date.now() < deadline - 1200) {
          await body.executePrimitive({ type: 'wait', ms: Math.min(1000, Math.max(100, deadline - Date.now() - 1200)) })
          const villagers = await body.queryEntities({ names: ['villager'], radius: 48, visibleOnly: true, limit: 64 })
          const newborn = villagers.find((entry) => !initialIds.has(entry.id))
          if (newborn) { breedState.delete(key); return ok(startedAt, 'New villager detected after breeding workflow', { newborn, rounds: current.rounds }) }
          if (current.rounds === 1 && Date.now() - current.startedAt > 25_000 && deadline - Date.now() > 9000) {
            const left = await carried()
            current.rounds = 2
            if (left >= 2) {
              const each = Math.min(3, Math.floor(left / 2))
              for (const entityId of [p.secondEntityId, p.firstEntityId]) await tossTo(entityId, each)
            }
          }
        }
        if (Date.now() - current.startedAt < p.patienceSec * 1000) return progress('Food delivered, no baby yet; call again to keep watching (villagers need a while to court)')
        breedState.delete(key)
        const leftFood = (await body.queryEntities({ kinds: ['item'], radius: 16, visibleOnly: true, limit: 32 })).filter((drop) => drop.name === p.foodItem).length
        return failed(startedAt, 'BREEDING_NOT_CONFIRMED', `No new villager appeared within ${p.patienceSec}s; ${leftFood ? `${leftFood} ${p.foodItem} stack(s) still lie on the ground (villagers did not pick them up)` : 'food was picked up'}; each parent needs 12 food points (3 bread), both must be adults, one vacant bed must exist beyond the beds already claimed as homes, and employed villagers only breed in their idle hours (dawn/dusk)`, true, { bedFailures: current.bedFailures, leftFood, rounds: current.rounds })
      }
    },
    {
      id: 'villager.cure_zombie',
      version: 3,
      category: 'villager',
      description: 'Apply a weakness splash potion selected by NBT and verify it was consumed, feed a golden apple and verify that consumption, then watch for the conversion to a villager. The conversion takes 3-5 minutes: the call returns CURE_PROGRESS (ok) with readyInSec, and the same call again (or background:true, maxJobSec 330) only keeps watching without using more items.',
      params: z.object({ entityId: z.number().int(), weaknessNbtContains: z.string().default('weakness'), timeoutMs: z.number().int().min(1000).max(600000).default(16000) }),
      execute: async ({ body }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeoutMs
        let treated = cureState.get(p.entityId)
        if (treated && Date.now() - treated.at > 600_000) { cureState.delete(p.entityId); treated = undefined }
        let potionConsumed = 0
        let goldenAppleConsumed = 0
        if (!treated) {
          const target = (await body.queryEntities({ names: ['zombie_villager'], radius: 64, visibleOnly: true, limit: 32 })).find((entry) => entry.id === p.entityId)
          if (!target) return failed(startedAt, 'ZOMBIE_VILLAGER_NOT_VISIBLE', `Zombie villager ${p.entityId} is not visible`, true)
          const move = await body.executePrimitive({ type: 'goto', position: target.position, tolerance: 3 })
          if (!move.ok) return move
          const weakness = await body.executePrimitive({ type: 'equip_match', item: 'splash_potion', nbtContains: p.weaknessNbtContains })
          if (!weakness.ok) return weakness
          const potionBefore = (await body.observe()).inventory.filter((item) => item.name === 'splash_potion').reduce((sum, item) => sum + item.count, 0)
          const aim = (await body.queryEntities({ names: ['zombie_villager'], radius: 16, visibleOnly: true, limit: 16 })).find((entry) => entry.id === p.entityId) ?? target
          await body.executePrimitive({ type: 'look_at', position: { x: aim.position.x, y: aim.position.y + 1, z: aim.position.z } })
          const thrown = await body.executePrimitive({ type: 'use' })
          if (!thrown.ok) return thrown
          await body.executePrimitive({ type: 'wait', ms: 750 })
          const potionAfter = (await body.observe()).inventory.filter((item) => item.name === 'splash_potion').reduce((sum, item) => sum + item.count, 0)
          if (potionAfter >= potionBefore) {
            return failed(startedAt, 'WEAKNESS_POTION_NOT_CONSUMED', 'Weakness splash potion use was not confirmed by inventory consumption', true, { potionBefore, potionAfter })
          }
          const appleBefore = (await body.observe()).inventory.filter((item) => item.name === 'golden_apple').reduce((sum, item) => sum + item.count, 0)
          const apple = await body.executePrimitive({ type: 'equip', item: 'golden_apple' })
          if (!apple.ok) return apple
          const fed = await body.executePrimitive({ type: 'interact_entity', entityId: p.entityId })
          if (!fed.ok) return fed
          await body.executePrimitive({ type: 'wait', ms: 250 })
          const appleAfter = (await body.observe()).inventory.filter((item) => item.name === 'golden_apple').reduce((sum, item) => sum + item.count, 0)
          if (appleAfter >= appleBefore) {
            return failed(startedAt, 'GOLDEN_APPLE_NOT_CONSUMED', 'Golden apple interaction was not confirmed by inventory consumption (the weakness effect must be active: splash from closer)', true, { appleBefore, appleAfter })
          }
          potionConsumed = potionBefore - potionAfter
          goldenAppleConsumed = appleBefore - appleAfter
          treated = { at: Date.now(), position: aim.position }
          cureState.set(p.entityId, treated)
        }
        const cure = treated
        while (Date.now() < deadline - 1200) {
          const zombies = await body.queryEntities({ names: ['zombie_villager'], radius: 48, visibleOnly: true, limit: 32 })
          const zombie = zombies.find((entry) => entry.id === p.entityId)
          if (zombie) cure.position = zombie.position
          else {
            const villagers = await body.queryEntities({ names: ['villager'], radius: 16, visibleOnly: true, limit: 32 })
            const converted = villagers.find((entry) => Math.hypot(entry.position.x - cure.position.x, entry.position.y - cure.position.y, entry.position.z - cure.position.z) <= 10)
            if (converted) {
              cureState.delete(p.entityId)
              return ok(startedAt, 'Zombie villager conversion confirmed', { converted, watchedSec: Math.round((Date.now() - cure.at) / 1000), potionConsumed, goldenAppleConsumed })
            }
          }
          await body.executePrimitive({ type: 'wait', ms: Math.min(2000, Math.max(100, deadline - Date.now() - 1200)) })
        }
        const elapsedSec = Math.round((Date.now() - cure.at) / 1000)
        if (elapsedSec > 420) {
          cureState.delete(p.entityId)
          return failed(startedAt, 'CURE_TIMEOUT', `Zombie villager did not convert within ${elapsedSec}s of the golden apple`, true, { elapsedSec })
        }
        return { ...ok(startedAt, `Cure under way (${elapsedSec}s since the golden apple; vanilla takes 180-300s). Keep it safe from sunlight and other zombies and call again to confirm.`, { elapsedSec, readyInSec: Math.max(0, 300 - elapsedSec), potionConsumed, goldenAppleConsumed }), code: 'CURE_PROGRESS' }
      }
    }
  ]
}


// Places a bed with its foot on the given cell, trying each head direction the
// way survival.place_bed does (face along the footprint, place on the floor's
// top face). Returns null when a bed stands there afterwards, else the last code.
async function placeBedAt(body: SkillContext['body'], item: string, foot: { x: number; y: number; z: number }): Promise<string | null> {
  const cell = { x: Math.floor(foot.x), y: Math.floor(foot.y), z: Math.floor(foot.z) }
  const hasBed = async (): Promise<boolean> => (await body.queryBlocks({ names: BED_NAMES, center: { x: cell.x + 0.5, y: cell.y + 0.5, z: cell.z + 0.5 }, radius: 1.5, visibleOnly: false, limit: 8 }))
    .some((block) => Math.floor(block.position.x) === cell.x && Math.floor(block.position.y) === cell.y && Math.floor(block.position.z) === cell.z)
  if (await hasBed()) return null
  let last = 'BED_NOT_PLACED'
  const approach = await body.executePrimitive({ type: 'goto', position: { x: cell.x + 0.5, y: cell.y, z: cell.z + 0.5 }, tolerance: 3.2, timeoutMs: 4000 })
  if (!approach.ok) last = approach.code
  for (const direction of [{ x: 0, z: 1 }, { x: 0, z: -1 }, { x: 1, z: 0 }, { x: -1, z: 0 }]) {
    await body.executePrimitive({ type: 'look_at', position: { x: cell.x + 0.5 + direction.x * 4, y: cell.y + 1.4, z: cell.z + 0.5 + direction.z * 4 } })
    const placed = await body.executePrimitive({ type: 'place', item, position: cell, face: 'up' })
    if (placed.ok || placed.code === 'TARGET_OCCUPIED') {
      await body.executePrimitive({ type: 'wait', ms: 150 })
      if (await hasBed()) return null
    }
    last = placed.code
  }
  return last
}
