import { z } from 'zod'
import type { SkillDefinition } from './skills.js'

export function createCoordinationSkillPack(): SkillDefinition[] {
  return [
    {
      id: 'coordination.claim_task', version: 1, category: 'coordination',
      description: 'Atomically claim the oldest pending/expired shared task using a renewable lease so multiple agents do not duplicate work.',
      params: z.object({ agentId: z.string().min(1).max(128), leaseMs: z.number().int().min(5000).max(3_600_000).default(60_000) }),
      execute: async ({ memory }, p) => {
        const startedAt = Date.now()
        if (!memory) return { ok: false, code: 'NO_MEMORY', message: 'Shared memory unavailable', startedAt, endedAt: Date.now(), evidence: {}, retryable: false }
        const task = memory.claimCoordinationTask(p.agentId, p.leaseMs)
        return task
          ? { ok: true, code: 'OK', message: `Claimed task ${task.id}`, startedAt, endedAt: Date.now(), evidence: { task }, retryable: false }
          : { ok: true, code: 'NO_TASK', message: 'No pending coordination task', startedAt, endedAt: Date.now(), evidence: {}, retryable: false }
      }
    },
    {
      id: 'coordination.renew_task', version: 1, category: 'coordination',
      description: 'Renew a shared task lease while work is still in progress.',
      params: z.object({ taskId: z.string(), agentId: z.string(), leaseMs: z.number().int().min(5000).max(3_600_000).default(60_000) }),
      execute: async ({ memory }, p) => {
        const startedAt = Date.now()
        const renewed = Boolean(memory?.renewCoordinationTask(p.taskId, p.agentId, p.leaseMs))
        return { ok: renewed, code: renewed ? 'OK' : 'LEASE_NOT_OWNED', message: renewed ? `Renewed ${p.taskId}` : `Cannot renew ${p.taskId}`, startedAt, endedAt: Date.now(), evidence: {}, retryable: !renewed }
      }
    },
    {
      id: 'coordination.finish_task', version: 1, category: 'coordination',
      description: 'Complete or fail a shared leased task and merge structured result metadata.',
      params: z.object({ taskId: z.string(), agentId: z.string(), status: z.enum(['completed', 'failed']), result: z.record(z.string(), z.unknown()).default({}) }),
      execute: async ({ memory }, p) => {
        const startedAt = Date.now()
        const finished = Boolean(memory?.finishCoordinationTask(p.taskId, p.agentId, p.status, { result: p.result }))
        return { ok: finished, code: finished ? 'OK' : 'LEASE_NOT_OWNED', message: finished ? `${p.taskId} -> ${p.status}` : `Cannot finish ${p.taskId}`, startedAt, endedAt: Date.now(), evidence: {}, retryable: !finished }
      }
    }
  ]
}
