// A08-9: the ok/failed SkillResult helpers every skill pack used to define on its own.
import type { BlockObservation, Body, SkillResult, Vec3 } from './contracts.js'

/** Successful result; `code` defaults to OK (progress codes such as STAIR_PROGRESS pass their own). */
export const ok = (startedAt: number, message: string, evidence: Record<string, unknown> = {}, code = 'OK'): SkillResult => ({
  ok: true, code, message, startedAt, endedAt: Date.now(), evidence, retryable: false
})

export const failed = (startedAt: number, code: string, message: string, retryable = true, evidence: Record<string, unknown> = {}): SkillResult => ({
  ok: false, code, message, startedAt, endedAt: Date.now(), evidence, retryable
})

/** The block observed in one exact cell (undefined: air, unloaded or not perceivable). */
export async function blockInCell(body: Body, cell: Vec3): Promise<BlockObservation | undefined> {
  const nearby = await body.queryBlocks({ center: cell, radius: 1, visibleOnly: false, limit: 32 })
  return nearby.find((block) => block.position.x === cell.x && block.position.y === cell.y && block.position.z === cell.z)
}
