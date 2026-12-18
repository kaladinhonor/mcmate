// Container transfer with approach/retry and memory update (storage.deposit/withdraw). Moved from skills.ts (Gorev 16).
import type { Body, PrimitiveAction, SkillResult, Vec3 } from '../contracts.js'
import type { AgentMemory } from '../memory.js'

export const containerRetryCodes = new Set(['TARGET_NOT_VISIBLE', 'OUT_OF_RANGE'])

export async function containerTransferWithApproach(
  body: Body,
  action: Extract<PrimitiveAction, { type: 'deposit' | 'withdraw' }>
): Promise<SkillResult> {
  let result = await body.executePrimitive(action)
  if (result.ok || !containerRetryCodes.has(result.code)) return result

  const state = await body.observe()
  const nearby = await body.queryBlocks({ center: action.container, radius: 6, visibleOnly: true, limit: 512 })
  const containerCenter = { x: action.container.x + 0.5, y: action.container.y + 0.5, z: action.container.z + 0.5 }
  const candidates = nearby
    .filter((block) => block.exposedFaces.includes('up'))
    .filter((block) => !(Math.floor(block.position.x) === Math.floor(action.container.x)
      && Math.floor(block.position.y) === Math.floor(action.container.y)
      && Math.floor(block.position.z) === Math.floor(action.container.z)))
    .map((block) => {
      const position: Vec3 = { x: block.position.x + 0.5, y: block.position.y + 1, z: block.position.z + 0.5 }
      return {
        position,
        targetDistance: Math.hypot(position.x - containerCenter.x, position.y - containerCenter.y, position.z - containerCenter.z),
        travel: Math.hypot(position.x - state.position.x, position.y - state.position.y, position.z - state.position.z)
      }
    })
    .filter((candidate) => candidate.targetDistance >= 0.75 && candidate.targetDistance <= 5.25)
    .sort((a, b) => a.travel - b.travel || a.targetDistance - b.targetDistance)

  const unique = new Set<string>()
  let viewpointsTried = 0
  for (const candidate of candidates) {
    if (viewpointsTried >= 6) break
    const key = `${Math.floor(candidate.position.x)},${Math.floor(candidate.position.y)},${Math.floor(candidate.position.z)}`
    if (unique.has(key)) continue
    unique.add(key)
    viewpointsTried++
    const moved = await body.executePrimitive({ type: 'goto', position: candidate.position, tolerance: 0.7, timeoutMs: 2_500 })
    if (!moved.ok) continue
    result = await body.executePrimitive(action)
    if (result.ok) {
      return {
        ...result,
        evidence: {
          ...result.evidence,
          approachedContainer: true,
          viewpointsTried,
          viewpoint: candidate.position
        }
      }
    }
    if (!containerRetryCodes.has(result.code)) return result
  }
  return {
    ...result,
    evidence: { ...result.evidence, approachedContainer: true, viewpointsTried }
  }
}

export async function containerTransferWithPersistence(
  body: Body,
  memory: AgentMemory | undefined,
  action: Extract<PrimitiveAction, { type: 'deposit' | 'withdraw' }>
): Promise<SkillResult> {
  const result = await containerTransferWithApproach(body, action)
  if (!result.ok || !memory) return result
  try {
    const snapshot = await body.inspectContainer(action.container)
    memory.upsertContainer(snapshot)
    return {
      ...result,
      evidence: { ...result.evidence, containerSnapshotPersisted: true }
    }
  } catch (error) {
    return {
      ...result,
      evidence: {
        ...result.evidence,
        containerSnapshotPersisted: false,
        containerSnapshotRefreshError: error instanceof Error ? error.message : String(error)
      }
    }
  }
}
