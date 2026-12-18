// Background job types (run_skill background=true). Moved from mcp-server.ts (Gorev 16).
export type JobState = 'running' | 'done' | 'failed' | 'cancelled' | 'preempted' | 'interrupted' | 'timeout'
export interface BackgroundJob {
  id: string; skillId: string; params: Record<string, unknown>; state: JobState
  startedAt: number; endedAt?: number; maxMs: number; legs: number
  last?: { ok: boolean; code: string; message: string }; stopReason?: string
  controller?: AbortController; finished: Promise<void>; defendResumes?: number
}
