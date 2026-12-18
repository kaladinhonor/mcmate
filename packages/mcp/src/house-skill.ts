import { z } from 'zod'
import type { Observation, SkillResult, Vec3 } from './contracts.js'
import type { SkillDefinition } from './skills.js'
import { yawToCardinal } from './exploration-skills.js'

const ok = (startedAt: number, message: string, evidence: Record<string, unknown> = {}, code = 'OK'): SkillResult => ({ ok: true, code, message, startedAt, endedAt: Date.now(), evidence, retryable: code !== 'OK' })
const failed = (startedAt: number, code: string, message: string, retryable = true, evidence: Record<string, unknown> = {}): SkillResult => ({ ok: false, code, message, startedAt, endedAt: Date.now(), evidence, retryable })

type Cardinal = 'north' | 'south' | 'east' | 'west'
const cardinalVec: Record<Cardinal, { x: number; z: number }> = { north: { x: 0, z: -1 }, south: { x: 0, z: 1 }, east: { x: 1, z: 0 }, west: { x: -1, z: 0 } }
const key = (p: Vec3): string => `${p.x},${p.y},${p.z}`

// Best-looking first; dirt only when nothing else is carried.
const materialPreference = [/_planks$/, /^cobblestone$/, /^cobbled_deepslate$/, /^stone_bricks$/, /^(?:bricks|mud_bricks|sandstone)$/, /^stone$/, /^deepslate$/, /^(?:andesite|diorite|granite|tuff)$/, /^dirt$/]
const buildable = (name: string): boolean => materialPreference.some((pattern) => pattern.test(name))
const neverTouch = /bedrock|chest|barrel|shulker|furnace|smoker|crafting_table|_bed$|door|spawner|portal|sign|lectern|anvil|enchanting|beacon|campfire/
const liquid = /^(?:water|lava|flowing_water|flowing_lava|bubble_column)$/

export type HouseStep = { kind: 'clear' | 'floor' | 'wall' | 'roof'; position: Vec3 }
export interface HousePlan { steps: HouseStep[]; door: Vec3[]; torch: Vec3; origin: Vec3; size: number }

/**
 * A simple box house around origin (the interior floor-level centre cell):
 * size x size outer walls three blocks high, a flat roof on top, a filled
 * floor, a two-high doorway in the middle of one wall and a torch in a corner.
 * Roof cells are ordered edges first so every one has a placed neighbour.
 */
export function housePlan(origin: Vec3, size: number, door: Cardinal): HousePlan {
  const half = Math.floor(size / 2)
  const d = cardinalVec[door]
  const doorCol = { x: origin.x + d.x * half, z: origin.z + d.z * half }
  const doorCells = [0, 1].map((h) => ({ x: doorCol.x, y: origin.y + h, z: doorCol.z }))
  const isDoor = (p: Vec3): boolean => doorCells.some((c) => key(c) === key(p))
  const ring: Array<{ dx: number; dz: number }> = []
  const all: Array<{ dx: number; dz: number }> = []
  for (let dx = -half; dx <= half; dx++) for (let dz = -half; dz <= half; dz++) {
    all.push({ dx, dz })
    if (Math.abs(dx) === half || Math.abs(dz) === half) ring.push({ dx, dz })
  }
  const angle = (c: { dx: number; dz: number }): number => Math.atan2(c.dz, c.dx)
  ring.sort((a, b) => angle(a) - angle(b))
  const at = (c: { dx: number; dz: number }, h: number): Vec3 => ({ x: origin.x + c.dx, y: origin.y + h, z: origin.z + c.dz })
  const steps: HouseStep[] = []
  for (const c of all) if (Math.abs(c.dx) < half && Math.abs(c.dz) < half) for (let h = 0; h <= 2; h++) steps.push({ kind: 'clear', position: at(c, h) })
  for (const cell of doorCells) steps.push({ kind: 'clear', position: cell })
  for (const c of all) steps.push({ kind: 'floor', position: at(c, -1) })
  for (let h = 0; h <= 2; h++) for (const c of ring) if (!isDoor(at(c, h))) steps.push({ kind: 'wall', position: at(c, h) })
  const roof = [...all].sort((a, b) => Math.max(Math.abs(b.dx), Math.abs(b.dz)) - Math.max(Math.abs(a.dx), Math.abs(a.dz)) || angle(a) - angle(b))
  for (const c of roof) steps.push({ kind: 'roof', position: at(c, 3) })
  // Torch in an interior corner beside the door wall, on the floor.
  const inner = half - 1
  const torch = { x: origin.x + (d.x !== 0 ? d.x * inner : inner), y: origin.y, z: origin.z + (d.z !== 0 ? d.z * inner : inner) }
  return { steps, door: doorCells, torch, origin, size }
}

// built: cells this plan placed or found filled; corners and the roof rim are
// not visible from inside afterwards, so they are trusted from here.
const houseState: { plan?: HousePlan; failures: Map<string, number>; built: Set<string>; at: number } = { failures: new Map(), built: new Set(), at: 0 }

const pickMaterial = (state: Observation, preferred?: string): string | undefined => {
  if (preferred && state.inventory.some((item) => item.name === preferred && item.count > 0)) return preferred
  for (const pattern of materialPreference) {
    const best = state.inventory.filter((item) => pattern.test(item.name) && item.count > 0).sort((a, b) => b.count - a.count)[0]
    if (best) return best.name
  }
  return undefined
}
const materialCount = (state: Observation): number => state.inventory.filter((item) => buildable(item.name)).reduce((sum, item) => sum + item.count, 0)

export function createHouseSkillPack(): SkillDefinition[] {
  return [
    {
      id: 'building.build_house',
      version: 1,
      category: 'building',
      description: 'Build a real house around where you stand (you end up inside): size x size outer walls 3 blocks high (default 7 = 5x5 room), flat roof, filled floor, a 2-high doorway (a carried door is hung in it) and a torch inside. Keeps natural walls/trees already in place, clears the room, uses carried planks/cobblestone/stone (~120 blocks for size 7, ~70 for size 5). Stand on flat open ground. Returns HOUSE_PROGRESS (ok) while blocks remain: call again with no params (or run with background:true). When done it is remembered as a home POI; then put a bed, crafting table, chest and furnace inside.',
      params: z.object({
        size: z.number().int().min(5).max(9).default(7),
        door: z.enum(['north', 'south', 'east', 'west']).optional(),
        material: z.string().optional(),
        x: z.number().int().optional(),
        y: z.number().int().optional(),
        z: z.number().int().optional(),
        restart: z.boolean().default(false),
        timeBudgetMs: z.number().int().min(3000).max(16500).default(15000)
      }),
      execute: async ({ body, world, memory, signal }, p) => {
        const startedAt = Date.now()
        const deadline = startedAt + p.timeBudgetMs
        let state = await body.observe()
        const size = p.size % 2 === 1 ? p.size : p.size + 1
        const here = { x: Math.floor(state.position.x), y: Math.floor(state.position.y + 0.05), z: Math.floor(state.position.z) }
        const explicit = p.x != null && p.y != null && p.z != null ? { x: p.x, y: p.y, z: p.z } : undefined
        const s = houseState
        const resume = Boolean(!p.restart && s.plan && Date.now() - s.at < 45 * 60_000 && s.plan.size === size
          && (explicit ? key(explicit) === key(s.plan.origin) : Math.hypot(here.x - s.plan.origin.x, here.z - s.plan.origin.z) <= size + 4))
        if (!resume) {
          if (state.inWater) return failed(startedAt, 'SITE_UNSUITABLE', 'Standing in water: move onto dry flat ground first', true)
          const origin = explicit ?? here
          // Door on the side we look at.
          const facing: Cardinal = p.door ?? yawToCardinal(state.yaw)
          s.plan = housePlan(origin, size, facing)
          s.failures = new Map()
          s.built = new Set()
        }
        s.at = Date.now()
        const plan = s.plan!
        const evidence = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({ origin: plan.origin, size: plan.size, door: plan.door[0], ...extra })

        // Stay inside the room while building so the walls close around us.
        const centre = { x: plan.origin.x + 0.5, y: plan.origin.y, z: plan.origin.z + 0.5 }
        const goCentre = async (): Promise<void> => {
          const now = (await body.observe()).position
          if (Math.hypot(now.x - centre.x, now.z - centre.z) > 1.2 || Math.abs(now.y - centre.y) > 0.6) {
            await body.executePrimitive({ type: 'goto', position: centre, tolerance: 0.8, timeoutMs: Math.min(4000, Math.max(800, deadline - Date.now() - 1500)) })
          }
        }

        // One visible-block snapshot of the site per call: per-cell queries
        // raycast every neighbour and starve the connection's keep-alives.
        type Seen = { name: string; solid: boolean }
        const snapshot = async (): Promise<Map<string, Seen>> => {
          const blocks = await body.queryBlocks({ center: { x: plan.origin.x + 0.5, y: plan.origin.y + 1.5, z: plan.origin.z + 0.5 }, radius: Math.floor(plan.size / 2) + 2.5, visibleOnly: true, limit: 2048 })
          return new Map(blocks.map((block) => [key(block.position), { name: block.name, solid: block.collision !== false && !liquid.test(block.name) }]))
        }
        let seen = await snapshot()
        const solidAt = (p: Vec3): boolean => seen.get(key(p))?.solid ?? false
        const done = (step: HouseStep): boolean => step.kind === 'clear' ? !solidAt(step.position) : solidAt(step.position) || s.built.has(key(step.position))
        const breathe = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))
        // Floors are usually already there (and often hidden under the feet), so
        // only walls and roof count for the material check.
        let pending = 0
        for (const step of plan.steps) if ((step.kind === 'wall' || step.kind === 'roof') && (s.failures.get(key(step.position)) ?? 0) < 2 && !done(step)) pending++
        if (!resume && pending > materialCount(state)) {
          s.plan = undefined
          return failed(startedAt, 'NOT_ENOUGH_BLOCKS', `House needs ${pending} building blocks but only ${materialCount(state)} planks/cobblestone/stone are carried; gather more or use size 5`, true, evidence({ needed: pending, carried: materialCount(state) }))
        }
        await goCentre()

        let placed = 0
        let cleared = 0
        const lastCodes = new Map<string, string>()
        for (const step of plan.steps) {
          if (signal?.aborted) return failed(startedAt, 'ACTION_CANCELLED', 'House building cancelled', false, evidence({ placed, cleared }))
          if (Date.now() >= deadline - 1500) {
            return ok(startedAt, `House in progress: ${placed} placed, ${cleared} cleared this call, ~${pending - placed} blocks left; call building.build_house again (or background:true)`, evidence({ placed, cleared, remaining: pending - placed }), 'HOUSE_PROGRESS')
          }
          const k = key(step.position)
          if ((s.failures.get(k) ?? 0) >= 2) continue
          if (done(step)) { if (step.kind !== 'clear') s.built.add(k); continue }
          await breathe()
          if (step.kind === 'clear') {
            const block = seen.get(k)
            if (block && /_door$/.test(block.name)) continue
            if (block && neverTouch.test(block.name)) {
              s.plan = undefined
              return failed(startedAt, 'SITE_BLOCKED', `${block.name} inside the planned room at ${k}; build somewhere else or pass x/y/z`, true, evidence({ blocker: block.name }))
            }
            let mined = await body.executePrimitive({ type: 'mine', position: step.position, collectDrops: false })
            if (!mined.ok) {
              await body.executePrimitive({ type: 'goto', position: { x: step.position.x + 0.5, y: plan.origin.y, z: step.position.z + 0.5 }, tolerance: 2.5, timeoutMs: 2500 })
              mined = await body.executePrimitive({ type: 'mine', position: step.position, collectDrops: false })
              await goCentre()
            }
            if (mined.ok) { cleared++; seen.delete(k) } else s.failures.set(k, (s.failures.get(k) ?? 0) + 1)
            continue
          }
          state = await body.observe()
          const item = pickMaterial(state, p.material)
          if (!item) return failed(startedAt, 'NOT_ENOUGH_BLOCKS', `Ran out of building blocks with ~${pending - placed} left; gather planks/cobblestone and call again`, true, evidence({ placed, remaining: pending - placed }))
          let result = await body.executePrimitive({ type: 'place', item, position: step.position })
          // Something already fills a cell we could not see (floor under the grass).
          if (!result.ok && result.code === 'TARGET_OCCUPIED') { s.built.add(k); continue }
          if (!result.ok) {
            // Step towards the cell from the inside and try once more.
            await body.executePrimitive({ type: 'goto', position: { x: (step.position.x + 0.5 + centre.x) / 2, y: plan.origin.y, z: (step.position.z + 0.5 + centre.z) / 2 }, tolerance: 1.2, timeoutMs: 2500 })
            result = await body.executePrimitive({ type: 'place', item, position: step.position })
            await goCentre()
          }
          if (result.ok || result.code === 'TARGET_OCCUPIED') { placed++; s.built.add(k) } else { s.failures.set(k, (s.failures.get(k) ?? 0) + 1); lastCodes.set(k, result.code) }
        }

        // Door and torch are optional extras.
        state = await body.observe()
        const doorItem = state.inventory.find((item) => /_door$/.test(item.name) && !/trapdoor/.test(item.name))?.name
        seen = await snapshot()
        let doorHung = /_door$/.test(seen.get(key(plan.door[0]!))?.name ?? '')
        if (!doorHung && doorItem) {
          doorHung = (await body.executePrimitive({ type: 'place', item: doorItem, position: plan.door[0]!, face: 'up' })).ok
        }
        let torchPlaced = /torch/.test(seen.get(key(plan.torch))?.name ?? '')
        if (!torchPlaced && state.inventory.some((item) => item.name === 'torch')) {
          torchPlaced = (await body.executePrimitive({ type: 'place', item: 'torch', position: plan.torch, face: 'up' })).ok
        }
        const missing: string[] = []
        // Walls, roof and the room are all in view from inside; floors were checked by placing.
        for (const step of plan.steps) if (step.kind !== 'floor' && !done(step) && !(step.kind === 'clear' && /_door$|torch/.test(seen.get(key(step.position))?.name ?? ''))) missing.push(`${step.kind}@${key(step.position)}`)
        if (missing.length > 0) {
          return failed(startedAt, 'HOUSE_INCOMPLETE', `${missing.length} cell(s) could not be built (${missing.slice(0, 4).join(', ')}); fix them with building.place_block or call again`, true, evidence({ missing: missing.slice(0, 12), lastCodes: Object.fromEntries(lastCodes), failures: Object.fromEntries(s.failures), doorHung, torchPlaced }))
        }
        const nowAt = Date.now()
        const poi = { id: `home:${state.dimension}:${key(plan.origin)}`, type: 'home', name: 'house', dimension: state.dimension, position: plan.origin, confidence: 1, discoveredAt: nowAt, lastConfirmedAt: nowAt, metadata: { builtBy: 'agent', size: plan.size, door: plan.door[0] } }
        world.upsertPoi(poi)
        memory?.upsertPoi(poi)
        s.plan = undefined
        return ok(startedAt, `House finished at ${key(plan.origin)} (${plan.size}x${plan.size}, door ${doorHung ? 'hung' : 'opening only'}, torch ${torchPlaced ? 'lit' : 'missing'}); next: survival.place_bed, crafting table, chest and furnace inside, building.light_area outside`, evidence({ doorHung, torchPlaced, home: poi.id }))
      }
    }
  ]
}
