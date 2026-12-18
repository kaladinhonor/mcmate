// Helpers of the core skills (block reclaim, cook-then-eat, furnace reclaim). Moved from skills.ts (Gorev 16).
import type { Observation, Body, Vec3, SkillResult } from '../contracts.js'
import type { AgentMemory } from '../memory.js'
import { foodModeOf, chooseFood, COOKS } from '../food-policy.js'
import { furnaceFuelRank } from '../mineflayer-body.js'

export const itemCount = (state: Observation, name: string): number => state.inventory.filter((item) => item.name === name).reduce((sum, item) => sum + item.count, 0)

/** Mine a block the bot itself placed and confirm the item came back into the inventory. */
export async function reclaimPlacedBlock(body: Body, position: Vec3, item: string): Promise<{ ok: boolean; code: string }> {
  const before = itemCount(await body.observe(), item)
  const mined = await body.executePrimitive({ type: 'mine', position, collectDrops: true })
  if (!mined.ok) return { ok: false, code: mined.code }
  let after = itemCount(await body.observe(), item)
  if (after <= before) {
    await body.executePrimitive({ type: 'wait', ms: 600 })
    after = itemCount(await body.observe(), item)
  }
  return after > before ? { ok: true, code: 'OK' } : { ok: false, code: 'DROP_NOT_COLLECTED' }
}

/**
 * Gorev 7 md. 3: only raw meat carried, not urgent, a furnace (near, or carried + pickaxe) and fuel at
 * hand: cook one piece first, then eat it. Every failure falls back to the plain automatic eat
 * (which eats raw meat only when nothing ready is carried; never raw chicken unless starving).
 */
export async function cookThenEat(body: Body, consume: (item?: string) => Promise<SkillResult>): Promise<SkillResult> {
  const state = await body.observe()
  const ctx = { food: state.food, health: state.health, poisoned: state.effects?.some((effect) => /poison/i.test(effect.name)) }
  const mode = foodModeOf(ctx)
  if (mode !== 'normal' && mode !== 'heal') return consume()
  const inventory = state.inventory.map((item) => ({ name: item.name, count: item.count }))
  const fuel = inventory.some((item) => furnaceFuelRank(item.name) !== undefined)
  const carriedFurnace = inventory.some((item) => item.name === 'furnace') && inventory.some((item) => /_pickaxe$/.test(item.name))
  const plan = chooseFood(inventory, ctx, mode, { canCook: fuel })
  if (plan?.action !== 'cook') return consume()
  const nearFurnace = (await body.queryBlocks({ names: ['furnace', 'smoker'], radius: 6, limit: 4 }))[0]
  if (!nearFurnace && !carriedFurnace) return consume()
  const cooked = COOKS[plan.item]!
  const steps: Array<{ step: string; code: string }> = []
  let placedAt: Vec3 | undefined
  let furnaceAt: Vec3 | undefined = nearFurnace?.position
  if (!furnaceAt) {
    const fx = Math.floor(state.position.x), fy = Math.floor(state.position.y + 0.05), fz = Math.floor(state.position.z)
    for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]] as const) {
      const position = { x: fx + dx, y: fy, z: fz + dz }
      const placed = await body.executePrimitive({ type: 'place', item: 'furnace', position })
      steps.push({ step: 'place_furnace', code: placed.code })
      if (placed.ok) { placedAt = position; furnaceAt = position; break }
      if (placed.code === 'ACTION_CANCELLED' || placed.code === 'MISSING_ITEM') break
    }
  }
  let smeltCode = 'NOT_STARTED'
  if (furnaceAt) {
    const smelt = await body.executePrimitive({ type: 'smelt', item: plan.item, count: 1, waitMs: 13_000, furnace: furnaceAt })
    smeltCode = smelt.code
    steps.push({ step: 'smelt', code: smelt.code })
    if (smelt.code === 'SMELT_IN_PROGRESS') {
      const ready = Number((smelt.evidence as any)?.readyInSec ?? 10)
      await body.executePrimitive({ type: 'wait', ms: Math.min(14_000, Math.max(500, (ready + 0.6) * 1000)) })
      const collected = await body.executePrimitive({ type: 'smelt', item: '', count: 1, collectOnly: true, furnace: furnaceAt })
      steps.push({ step: 'collect', code: collected.code })
      smeltCode = collected.code
    }
  }
  if (placedAt) {
    const reclaimed = await reclaimPlacedBlock(body, placedAt, 'furnace')
    steps.push({ step: 'reclaim_furnace', code: reclaimed.code })
  }
  const haveCooked = itemCount(await body.observe(), cooked) > 0
  const eaten = await consume(haveCooked ? cooked : undefined)
  return {
    ...eaten,
    message: haveCooked ? `Cooked ${plan.item} first, then: ${eaten.message}` : `Cooking ${plan.item} failed (${smeltCode}); ${eaten.message}`,
    evidence: { ...eaten.evidence, cookFirst: { raw: plan.item, cooked: haveCooked, smeltCode, steps } }
  }
}

/** Nearest block of this name the bot placed itself (memory owned_blocks), same dimension. */
export function nearestOwnedBlock(memory: AgentMemory | undefined, state: Observation, name: string): { x: number; y: number; z: number; distance: number } | undefined {
  if (!memory) return undefined
  try {
    // Gorev 20 A29(1a): indexed by name/dimension (was a 200k-row read on every craft/smelt fallback). A store
    // without the indexed query (test double) keeps the old full read.
    const dimension = String(state.dimension ?? '').replace(/^minecraft:/, '')
    const candidates = typeof memory.ownedBlocksNamed === 'function'
      ? memory.ownedBlocksNamed(name, dimension)
      : memory.listOwnedBlocks().filter((block) => block.name === name && String(block.dimension).replace(/^minecraft:/, '') === dimension)
    return candidates
      .map((block) => ({ x: block.x, y: block.y, z: block.z, distance: Math.hypot(block.x + 0.5 - state.position.x, block.y - state.position.y, block.z + 0.5 - state.position.z) }))
      .sort((a, b) => a.distance - b.distance)[0]
  } catch {
    return undefined
  }
}

/**
 * A furnace the bot placed itself is picked back up once its job is done (nothing cooking, output
 * taken) and a pickaxe is carried (a furnace mined by hand drops nothing). Gorev 4 left 3 behind.
 */
export async function reclaimFinishedFurnace(body: Body, memory: AgentMemory | undefined, result: SkillResult): Promise<SkillResult> {
  const evidence = result.evidence as Record<string, any>
  const at = evidence?.furnace as Vec3 | undefined
  if (!result.ok || !at || Number(evidence.stillCooking ?? 0) > 0 || evidence.outputStuck) return result
  if (evidence.furnaceType && evidence.furnaceType !== 'furnace') return result
  const state = await body.observe()
  if (!state.inventory.some((item) => /_pickaxe$/.test(item.name))) return result
  let owned = false
  try {
    owned = typeof memory?.isOwnedBlock === 'function'
      ? memory.isOwnedBlock(String(state.dimension ?? 'overworld'), at.x, at.y, at.z, 'furnace')
      : Boolean(memory?.listOwnedBlocks().some((block) => block.name === 'furnace' && block.x === at.x && block.y === at.y && block.z === at.z))
  } catch { owned = false }
  if (!owned) return result
  const reclaimed = await reclaimPlacedBlock(body, at, 'furnace')
  return {
    ...result,
    message: reclaimed.ok ? `${result.message}; picked the furnace back up` : `${result.message}; furnace left at ${at.x},${at.y},${at.z} (${reclaimed.code})`,
    evidence: { ...result.evidence, furnaceReclaimed: reclaimed.ok }
  }
}
