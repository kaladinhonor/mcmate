import { z } from 'zod'
import type { SkillDefinition } from './skills.js'
import type { BlockObservation, SkillResult, Vec3 } from './contracts.js'
import { failed, ok } from './skill-result.js'

const key = (p: Vec3): string => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`
const closeTo = (p: Vec3, positions: Vec3[], max = 2.5): boolean => positions.some((q) => Math.hypot(p.x - q.x, p.y - q.y, p.z - q.z) <= max)

const replantFor = (log: string): string | undefined => {
  if (log.includes('mangrove')) return 'mangrove_propagule'
  if (log.includes('crimson')) return 'crimson_fungus'
  if (log.includes('warped')) return 'warped_fungus'
  const match = log.match(/^(.+?)_(?:log|stem|wood|hyphae)$/)
  return match ? `${match[1]}_sapling` : undefined
}

export function createTreeSkillPack(): SkillDefinition[] {
  return [{
    id: 'resource.harvest_connected_tree',
    version: 2,
    category: 'resource',
    description: 'Harvest a connected tree/log structure by repeatedly discovering newly exposed adjacent logs, avoiding neighboring trees, then replant the matching sapling/propagule/fungus at base positions. If x/y/z are omitted, deterministically choose the nearest currently visible log-like tree block.',
    params: z.object({
      x: z.number().optional(), y: z.number().optional(), z: z.number().optional(),
      maxLogs: z.number().int().min(1).max(512).default(128),
      replant: z.boolean().default(true)
    }),
    execute: async ({ body }, p) => {
      const startedAt = Date.now()
      const suppliedCoordinates = [p.x, p.y, p.z].filter((value) => value != null).length
      if (suppliedCoordinates > 0 && suppliedCoordinates < 3) {
        return failed(startedAt, 'INCOMPLETE_TREE_ROOT', 'Provide all of x/y/z for an explicit tree root, or omit all three to select the nearest visible tree automatically', false, {
          supplied: { x: p.x, y: p.y, z: p.z }
        })
      }

      let start: Vec3
      let root: BlockObservation | undefined
      let rootSelection: 'explicit' | 'nearest_visible' = 'explicit'
      let skippedNearDeath = 0
      if (suppliedCoordinates === 3) {
        start = { x: p.x!, y: p.y!, z: p.z! }
        const initial = await body.queryBlocks({ center: start, radius: 2, visibleOnly: true, limit: 32 })
        root = initial.find((b) => key(b.position) === key(start) && /_(log|stem|wood|hyphae)$/.test(b.name))
        if (!root) return failed(startedAt, 'NO_TREE_ROOT', 'Target is not a visible log/stem/wood/hyphae block', false)
      } else {
        rootSelection = 'nearest_visible'
        const visible = await body.queryBlocks({ radius: 24, visibleOnly: true, limit: 2048 })
        const logs = visible.filter((block) => /_(log|stem|wood|hyphae)$/.test(block.name))
        // Gorev 18 A.3-2: a tree next to a recent death point is not chosen automatically (MCAI_DEATH_ZONES=0 disables).
        const zoned = body.deathZones ? body.deathZones.partition(logs, (await body.observe()).dimension) : { kept: logs, skipped: [] }
        skippedNearDeath = zoned.skipped.length
        root = zoned.kept.sort((a, b) => a.distance - b.distance || a.position.y - b.position.y)[0]
        if (!root) {
          if (skippedNearDeath > 0) {
            return failed(startedAt, 'ONLY_NEAR_RECENT_DEATH', 'Every visible tree within 24 blocks is near a recent death point; it is avoided for a few minutes (pass x/y/z to harvest one explicitly)', true, { skippedNearDeath })
          }
          return failed(startedAt, 'NO_VISIBLE_TREE_ROOT', 'No visible log/stem/wood/hyphae block is available within 24 blocks', true)
        }
        start = { ...root.position }
      }
      body.deathZones?.noteTarget(start)
      const family = root.name.replace(/_(log|stem|wood|hyphae)$/, '')
      const familyLogNames = [`${family}_log`, `${family}_wood`, `${family}_stem`, `${family}_hyphae`]
      const known: Vec3[] = [root.position]
      const minedKeys = new Set<string>()
      const queuedKeys = new Set<string>([key(root.position)])
      const queue: BlockObservation[] = [root]
      const baseCandidates = new Map<string, Vec3>()
      let mined = 0
      let miningMs = 0
      let discoveryMs = 0
      let approachRetries = 0
      let unreachableSkipped = 0
      const mineBreakdown = { approachMs: 0, equipMs: 0, digMs: 0, dropDetectMs: 0, pickupMs: 0, observedDrops: 0, collectedDrops: 0 }
      const addMineEvidence = (result: SkillResult): void => {
        for (const key of Object.keys(mineBreakdown) as Array<keyof typeof mineBreakdown>) {
          const value = Number(result.evidence?.[key] ?? 0)
          if (Number.isFinite(value)) mineBreakdown[key] += value
        }
      }

      // Discover incrementally around each mined log. The previous
      // implementation rescanned a 24-block / 1024-candidate volume for every
      // single log, which made ordinary trees disproportionately expensive.
      // Local frontier discovery still re-queries after each break so newly
      // exposed branches are found without revealing occluded world state.
      for (let cycle = 0; cycle < p.maxLogs * 3 && mined < p.maxLogs && queue.length > 0; cycle++) {
        queue.sort((a, b) => a.position.y - b.position.y || a.distance - b.distance)
        const block = queue.shift()!
        const blockKey = key(block.position)
        if (minedKeys.has(blockKey)) continue
        if (block.position.y <= start.y + 1) baseCandidates.set(`${Math.floor(block.position.x)},${Math.floor(block.position.z)}`, block.position)
        const mineStarted = Date.now()
        const result = await body.executePrimitive({ type: 'mine', position: block.position })
        miningMs += Date.now() - mineStarted
        addMineEvidence(result)
        if (!result.ok) {
          approachRetries++
          const approach = await body.executePrimitive({ type: 'goto_with_scaffold', position: block.position, tolerance: 4.25, scaffoldItems: ['scaffolding', 'dirt', 'cobblestone'] })
          if (!approach.ok) {
            unreachableSkipped++
            continue
          }
          const retryStarted = Date.now()
          const retry = await body.executePrimitive({ type: 'mine', position: block.position })
          miningMs += Date.now() - retryStarted
          addMineEvidence(retry)
          if (!retry.ok) {
            unreachableSkipped++
            continue
          }
        }
        minedKeys.add(blockKey)
        mined++

        const discoveryStarted = Date.now()
        // Ask the body only for this tree family's log-like blocks. A generic
        // non-air query can fill its candidate budget with leaves and omit the
        // newly exposed trunk block entirely.
        const nearby = await body.queryBlocks({ names: familyLogNames, center: block.position, radius: 4, visibleOnly: true, limit: 64 })
        discoveryMs += Date.now() - discoveryStarted
        for (const candidate of nearby) {
          const candidateKey = key(candidate.position)
          if (queuedKeys.has(candidateKey) || minedKeys.has(candidateKey)) continue
          if (!candidate.name.startsWith(`${family}_`) || !/_(log|stem|wood|hyphae)$/.test(candidate.name)) continue
          if (!closeTo(candidate.position, known, 2.75) && Math.hypot(
            candidate.position.x - block.position.x,
            candidate.position.y - block.position.y,
            candidate.position.z - block.position.z
          ) > 2.75) continue
          queuedKeys.add(candidateKey)
          known.push(candidate.position)
          queue.push(candidate)
        }
      }

      const replanted: Vec3[] = []
      const replantItem = replantFor(root.name)
      if (p.replant && replantItem) {
        const bases = baseCandidates.size ? [...baseCandidates.values()] : [start]
        for (const base of bases.slice(0, 4)) {
          await body.executePrimitive({ type: 'wait', ms: 150 })
          const result = await body.executePrimitive({ type: 'place', item: replantItem, position: base })
          if (result.ok) replanted.push(base)
        }
      }
      return mined > 0 ? ok(startedAt, `Harvested ${mined} connected ${family} tree blocks`, { mined, family, rootSelection, root: start, ...(skippedNearDeath > 0 ? { skippedNearDeath } : {}), replantItem, replanted, miningMs, discoveryMs, approachRetries, unreachableSkipped, mineBreakdown }) : failed(startedAt, 'NO_LOGS_MINED', 'Tree scan found no mineable connected logs', true)
    }
  }]
}
