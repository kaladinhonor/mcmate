// Gorev 5 P10: token-lean MCP tool results for the planner model.
//
// Measured on loop 1 (2026-12-15) and Gorev 4: tool results were ~65% of the
// context growth, and most of a run_skill/quick_status result repeated the
// previous one (full inventory, unchanged biome/light/equipment, the same five
// recent events, timestamps, per-skill stats). Every token is written once and
// then re-read on every request until the next compaction, so a repeated field
// costs many times its size.
//
// What stays: error codes, messages, advice, guidance (next step), alerts,
// flags, nearby entities, progress (job.last) and every field that changed.
// What goes: fields unchanged since the previous status the model saw (named
// in `unchanged`), timestamps, ids, per-skill stats, schema boilerplate,
// per-block metadata repeated for every block of the same kind.
//
// MCAI_FULL_TOOL_OUTPUT=1 restores the previous output exactly (this layer is
// skipped).

export type Json = Record<string, unknown>

export const fullToolOutputEnabled = (env: NodeJS.ProcessEnv = process.env): boolean => env.MCAI_FULL_TOOL_OUTPUT === '1'

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)
const size = (value: unknown): number => JSON.stringify(value)?.length ?? 0

/** `{id, skillId, startedAt}` -> `"mine 12s"`: the id means nothing to the model. */
export function slimActiveAction(action: unknown, nowMs: number): unknown {
  if (!action || typeof action !== 'object') return action
  const { skillId, startedAt } = action as { skillId?: unknown; startedAt?: unknown }
  if (typeof skillId !== 'string') return action
  const started = typeof startedAt === 'number' ? startedAt : Date.parse(String(startedAt ?? ''))
  return Number.isFinite(started) ? `${skillId} ${Math.max(0, Math.round((nowMs - started) / 1000))}s` : skillId
}

/**
 * Events not yet shown. `events` is a sliding window (oldest first, the last
 * entry may grow an "xN" counter), so the new part is what follows the longest
 * overlap between the end of the previous window and the start of this one. A
 * repeated event (hurt, hurt) is therefore still reported when it happens again.
 */
export function newEvents(previous: readonly string[] | undefined, current: readonly string[]): string[] {
  if (!previous?.length) return [...current]
  for (let k = Math.min(previous.length, current.length); k > 0; k--) {
    let match = true
    for (let i = 0; i < k; i++) if (previous[previous.length - k + i] !== current[i]) { match = false; break }
    if (match) return current.slice(k)
  }
  return [...current]
}

/** Inventory change as old->new counts (0 = gone), only for items that changed. */
export function inventoryChanges(before: Record<string, number>, after: Record<string, number>): Record<string, string> {
  const out: Record<string, string> = {}
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const was = before[name] ?? 0
    const now = after[name] ?? 0
    if (was !== now) out[name] = `${was}->${now}`
  }
  return out
}

// Fields of the compact status that rarely change and are safe to omit when
// equal to what the model saw last. Position, vitals, time, nearby entities,
// advice, alerts and flags are always sent.
const DELTA_KEYS = ['inv', 'tools', 'equip', 'blocks', 'up', 'light', 'biome', 'dim', 'held', 'slots'] as const
// A change here means a different situation: send the whole status again.
const RESET_KEYS = ['dim', 'lifeState', 'deaths', 'justRespawned'] as const

export interface StatusDeltaOptions {
  /** Send a full status at least this often (the model's context may have been compacted). */
  refreshMs?: number
  /** ... and after this many consecutive partial statuses. */
  maxPartial?: number
}

/**
 * Remembers the last status the model saw. quick_status (an explicit request
 * for state) always returns the full state; run_skill postStatus returns only
 * what changed since the previous status, plus everything decision-relevant.
 * MCP cannot see the client's context compaction, so a full status is also
 * sent every refreshMs / maxPartial calls.
 */
export class StatusDelta {
  private known: Json | undefined
  private fullAt = 0
  private partial = 0
  private events: string[] | undefined
  private readonly refreshMs: number
  private readonly maxPartial: number

  constructor(options: StatusDeltaOptions = {}) {
    this.refreshMs = options.refreshMs ?? 60_000
    this.maxPartial = options.maxPartial ?? 4
  }

  reset(): void {
    this.known = undefined
    this.fullAt = 0
    this.partial = 0
    this.events = undefined
  }

  private common(view: Json, nowMs: number): Json {
    const out: Json = { ...view }
    if (out.activeAction) out.activeAction = slimActiveAction(out.activeAction, nowMs)
    const events = Array.isArray(view.events) ? view.events.map(String) : []
    const fresh = newEvents(this.events, events)
    if (fresh.length) out.events = fresh
    else delete out.events
    this.events = events
    return out
  }

  /** Full state (quick_status, or a forced refresh). */
  full(view: Json, nowMs = Date.now()): Json {
    const out = this.common(view, nowMs)
    this.known = view
    this.fullAt = nowMs
    this.partial = 0
    return out
  }

  /** Changed fields only (run_skill postStatus). */
  post(view: Json, nowMs = Date.now()): Json {
    const known = this.known
    if (!known || nowMs - this.fullAt >= this.refreshMs || this.partial >= this.maxPartial
      || RESET_KEYS.some((key) => !same(known[key], view[key]))) return this.full(view, nowMs)
    const out = this.common(view, nowMs)
    const unchanged: string[] = []
    for (const key of DELTA_KEYS) {
      if (!(key in view) && !(key in known)) continue
      if (same(view[key], known[key])) { delete out[key]; unchanged.push(key) }
    }
    if ('inv' in out && view.inv && known.inv && typeof view.inv === 'object' && typeof known.inv === 'object') {
      const changes = inventoryChanges(known.inv as Record<string, number>, view.inv as Record<string, number>)
      if (size(changes) < size(view.inv)) { delete out.inv; out.invChanged = changes }
    }
    if (unchanged.length) out.unchanged = unchanged
    this.known = view
    this.partial++
    return out
  }
}

// ---- Skill results ----------------------------------------------------------

const DROP_EVIDENCE_KEYS = new Set(['startedAt', 'endedAt', 'sampledAt', 'lastSeenAt', 'sessionInstanceId', 'stateRevision', 'stateId', 'expectedParamsSchema'])

/**
 * Bounded evidence: long arrays keep their first items plus a count, long
 * strings are cut, deep nesting is summarized. Codes and messages are never
 * touched (they live outside evidence or are short strings).
 */
export function trimEvidence(value: unknown, depth = 0): unknown {
  if (typeof value === 'string') return value.length > 300 ? `${value.slice(0, 300)}…` : value
  if (!value || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const items = value.slice(0, 6).map((entry) => trimEvidence(entry, depth + 1))
    if (value.length > 6) items.push(`+${value.length - 6} more`)
    return items
  }
  if (depth >= 4) {
    const text = JSON.stringify(value)
    return text.length > 160 ? `${text.slice(0, 160)}…` : value
  }
  const out: Json = {}
  for (const [key, entry] of Object.entries(value as Json)) {
    if (DROP_EVIDENCE_KEYS.has(key) || entry === undefined) continue
    // The normalization note is already at the top level of run_skill (compatibility).
    if (key === 'compatibility' && entry && typeof entry === 'object' && Array.isArray((entry as Json).changes)) {
      out.compatibility = ((entry as Json).changes as unknown[]).slice(0, 4).map(String)
      continue
    }
    out[key] = trimEvidence(entry, depth + 1)
  }
  return out
}

/** One skill result: no timestamps (a duration instead), bounded evidence. */
export function slimSkillResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result
  const { startedAt, endedAt, evidence, ...rest } = result as Json
  const out: Json = { ...rest }
  const started = typeof startedAt === 'number' ? startedAt : Date.parse(String(startedAt ?? ''))
  const ended = typeof endedAt === 'number' ? endedAt : Date.parse(String(endedAt ?? ''))
  if (Number.isFinite(started) && Number.isFinite(ended) && ended - started >= 1_000) out.sec = Math.round((ended - started) / 100) / 10
  if (evidence && typeof evidence === 'object') {
    const trimmed = trimEvidence(evidence) as Json
    if (Object.keys(trimmed).length) out.evidence = trimmed
  }
  return out
}

/** failureMemory's fixed English sentence -> one short next-step line. */
export function slimGuidance(guidance: unknown): unknown {
  if (!guidance || typeof guidance !== 'object') return guidance
  const out: Json = { ...(guidance as Json) }
  const memory = out.failureMemory as { count?: number; blocked?: boolean; environmentUnchanged?: boolean } | undefined
  if (memory && typeof memory === 'object') {
    const count = Number(memory.count ?? 0)
    out.failureMemory = memory.blocked || count >= 2
      ? `${count}x failed here${memory.blocked ? ', repeat blocked' : ''}: do not repeat; pick another skill/route or change the environment`
      : `${count}x failed: retry only if transient, else try an alternative`
  }
  return out
}

/** Batch steps: skill id + slim result (requested id only when it was normalized). */
export function slimSteps(steps: unknown): unknown {
  if (!Array.isArray(steps)) return steps
  return steps.map((step) => {
    if (!step || typeof step !== 'object') return step
    const { requestedSkillId, skillId, result } = step as Json
    return {
      ...(requestedSkillId && requestedSkillId !== skillId ? { requestedSkillId } : {}),
      skillId,
      result: slimSkillResult(result)
    }
  })
}

/**
 * run_skill envelope: drops stats, skillVersion and the constant hard deadline,
 * slims result/steps/guidance. postStatus is handled by StatusDelta.
 */
export function slimRunSkill(value: Json): Json {
  const { stats: _stats, skillVersion: _version, hardDeadlineMs: _deadline, ...rest } = value
  const out: Json = { ...rest }
  if ('result' in out) out.result = slimSkillResult(out.result)
  if ('steps' in out) out.steps = slimSteps(out.steps)
  if (out.guidance) out.guidance = slimGuidance(out.guidance)
  if (out.budgetExhausted === false) delete out.budgetExhausted
  if (out.remaining === 0) delete out.remaining
  for (const key of Object.keys(out)) if (out[key] === undefined) delete out[key]
  return out
}

/** Background job note when the job end is pushed to the supervisor (EVENT_PUSH_URL). */
export const JOB_STARTED_NOTE = 'Job started; its end is pushed to you (or quick_status waitJobSec:25). Any run_skill/cancel_action stops it.'
/** ... and without a push channel. */
export const JOB_STARTED_NOTE_POLL = 'Job started; wait with quick_status({waitJobSec:25}) (returns early on job end or danger). Any run_skill/cancel_action stops it.'

// ---- catalog_search ---------------------------------------------------------

function slimSchema(schema: unknown, depth = 0): unknown {
  if (!schema || typeof schema !== 'object' || depth > 8) return schema
  if (Array.isArray(schema)) return schema.map((entry) => slimSchema(entry, depth + 1))
  const out: Json = {}
  for (const [key, entry] of Object.entries(schema as Json)) {
    if (key === '$schema' || key === 'additionalProperties') continue
    if (depth === 0 && key === 'type' && entry === 'object') continue
    out[key] = key === 'properties' && entry && typeof entry === 'object'
      ? Object.fromEntries(Object.entries(entry as Json).map(([name, prop]) => [name, slimSchema(prop, depth + 2)]))
      : slimSchema(entry, depth + 1)
  }
  return out
}

/** catalog_search result: description and parameter schema stay; boilerplate goes. */
export function slimCatalogResult(result: unknown): unknown {
  if (!result || typeof result !== 'object') return result
  const { version: _version, category: _category, domain, paramsSchema, ...rest } = result as Json
  const out: Json = { ...rest }
  if (domain !== undefined && domain !== 'skills') out.domain = domain
  if (paramsSchema !== undefined) out.paramsSchema = slimSchema(paramsSchema)
  return out
}

// ---- query_blocks -----------------------------------------------------------

interface BlockLike {
  name?: string; position?: { x: number; y: number; z: number }; distance?: number
  harvestTools?: string[]; hardness?: number | null; exposedFaces?: string[]
  reachable?: boolean; visible?: boolean; properties?: Record<string, unknown>
}

const r1 = (value: number): number => Math.round(value * 10) / 10

/**
 * Blocks grouped by name: kind-level facts once (hardness, the first harvest
 * tool), then one short string per block "x,y,z d4.2 [faces] [far] [hidden]
 * [props]". Every position stays; order (nearest first) is kept.
 */
export function groupBlocks(blocks: unknown): unknown {
  if (!Array.isArray(blocks)) return blocks
  const groups = new Map<string, Json & { at: string[] }>()
  for (const raw of blocks as BlockLike[]) {
    if (!raw || typeof raw !== 'object' || !raw.position) return blocks
    const name = String(raw.name ?? '?')
    let group = groups.get(name)
    if (!group) {
      group = { name, at: [] }
      if (raw.hardness != null) group.hardness = raw.hardness
      if (raw.harvestTools?.length) group.tool = `${raw.harvestTools[0]}${raw.harvestTools.length > 1 ? '+' : ''}`
      groups.set(name, group)
    }
    const { x, y, z } = raw.position
    let text = `${x},${y},${z}`
    if (typeof raw.distance === 'number') text += ` d${r1(raw.distance)}`
    if (raw.exposedFaces?.length) text += ` ${raw.exposedFaces.join('/')}`
    if (raw.reachable === false) text += ' far'
    if (raw.visible === false) text += ' hidden'
    const props = raw.properties ? Object.entries(raw.properties).filter(([, value]) => value !== undefined) : []
    if (props.length) text += ` ${props.map(([key, value]) => `${key}=${String(value)}`).join(',')}`
    group.at.push(text)
  }
  return [...groups.values()].map((group) => ({ ...group, count: group.at.length }))
}

/** query_blocks envelope: grouped blocks; ids/timestamps only when the state moved during the query. */
export function slimQueryBlocks(value: Json): Json {
  const { sampledAt: _sampledAt, sessionInstanceId: _session, stateRevision: _revision, stateChangedDuringQuery, blocks, ...rest } = value
  return {
    ...rest,
    ...(stateChangedDuringQuery ? { stateChangedDuringQuery: true } : {}),
    blocks: groupBlocks(blocks)
  }
}
