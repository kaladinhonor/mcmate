// Görev 18: reflex decisions the MCP took by itself (reflex supervisor), for listeners such as plugin mode, which turns
// them into `system reflex` events for the model's queue and the event hub. Fire and forget; a listener never breaks
// the reflex loop. Without a listener (standalone/supervisor mode) a report costs one Set iteration.
export interface ReflexReport {
  /** eat, retreat, escape_water, escape_hazard, defend, player_flee, player_fight, respawn_shelter, idle_guard ... */
  type: string
  reason: string
  ok: boolean
  code: string
  priority?: number
  skillId?: string
}

const listeners = new Set<(report: ReflexReport) => void>()

export function onReflexReport (fn: (report: ReflexReport) => void): () => void {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function reportReflex (report: ReflexReport): void {
  for (const fn of listeners) { try { fn(report) } catch { /* never breaks the reflex loop */ } }
}
