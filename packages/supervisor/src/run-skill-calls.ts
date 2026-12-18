// Shared run_skill input normalisation. ONE source of truth for "which skill calls does this run_skill input run".
//
// The MCP server accepts several input shapes for run_skill (nested params wrappers, batch wrapper ids, aliases,
// bare ids, nested coordinates). Every permission lock that inspects a run_skill input must read it exactly the way
// the MCP server unwraps it; otherwise a lock checks one shape while the server runs another.
//
// This file exists twice and both copies must stay byte-identical (tools/test/g26-run-skill-contract.test.mjs):
//   - MCP server package:  src/run-skill-calls.ts  (used by mcp/tools-run-skill.ts, plugin-mode.ts, skill-compat.ts)
//   - supervisor package:  src/run-skill-calls.ts  (used by the supervisor permission locks)
// Edit one, copy it over the other. The module is pure: no imports, no I/O, no environment, no registry access.

export interface CanonicalSkillCall {
  requestedSkillId: string
  skillId: string
  params: unknown
  normalized: boolean
  changes: string[]
}

type Rec = Record<string, unknown>

/** A lookup table without inherited members: table['constructor'] is undefined, not Object. */
const table = <T>(entries: Record<string, T>): Record<string, T> => Object.assign(Object.create(null) as Record<string, T>, entries)

// Conservative aliases observed in real planner history. These only map to
// equivalent deterministic skills. MCP tool names are deliberately excluded.
export const skillIdAliases: Record<string, string> = table({
  'navigation.goto': 'movement.goto',
  'world.mine_block': 'resource.mine_block',
  'block.place': 'building.place_block',
  'mining.mine': 'resource.mine_block',
  'mine': 'resource.mine_block',
  'navigation.travel_to': 'navigation.travel',
  'survival.sleep_in_bed': 'survival.sleep',
  'processing.cook': 'processing.smelt',
  'processing.collect_furnace': 'processing.collect_smelted',
  'processing.collect': 'processing.collect_smelted',
  'resource.strip_mine': 'resource.branch_mine',
  'mining.branch_mine': 'resource.branch_mine',
  'exploration.find_structure': 'exploration.explore',
  'navigation.explore': 'exploration.explore',
  'navigation.dig_down': 'navigation.descend_stairs',
  'navigation.staircase_down': 'navigation.descend_stairs',
  'mining.mine_block': 'resource.mine_block',
  'mining.break_block': 'resource.mine_block',
  'survival.mine_block': 'resource.mine_block',
  'resource.break_block': 'resource.mine_block',
  'world.place_block': 'building.place_block',
  'build.place_block': 'building.place_block',
  'navigation.place_block': 'building.place_block',
  'movement.parkour_to': 'navigation.parkour_to',
  'movement.travel': 'navigation.travel',
  'crafting.craft_item': 'crafting.craft',
  'inventory.equip_item': 'inventory.equip',
  'survival.eat_food': 'survival.eat',
  'resource.collect_blocks': 'resource.collect_visible_blocks',
  'resource.collect_drops': 'resource.collect_dropped_items'
})

/** Skill ids planners use for "run these steps"; their params.steps become a batch. */
export const batchWrapperIds: ReadonlySet<string> = new Set(['run_skill', 'core.batch', 'run_batch', 'batch', 'skills.batch', 'core.run_batch'])

/** Ids that are MCP tools, not skills; the bare-id resolution leaves them alone. */
export const skillIdToolHints: Record<string, string> = table({
  query_blocks: 'query_blocks',
  query_entities: 'query_entities',
  query_inventory: 'query_inventory',
  cancel_action: 'cancel_action'
})

/** Largest batch the MCP server ever accepts (its fast profile accepts fewer). */
export const RUN_SKILL_MAX_BATCH_STEPS = 8
/** Smallest batch limit of any server profile (the fast profile): a batch within it is unwrapped by every profile. */
export const RUN_SKILL_MIN_BATCH_STEPS = 4
/** Nesting depth (params/steps levels) the call-like scan follows before it reports tooDeep. */
export const RUN_SKILL_MAX_DEPTH = 4
/** Call-like structures the scan collects before it reports tooDeep. */
export const RUN_SKILL_MAX_SCANNED_CALLS = 64

const equipDestinations: Record<string, string> = table({
  offhand: 'off-hand', off_hand: 'off-hand', 'off hand': 'off-hand', shield: 'off-hand', left: 'off-hand',
  mainhand: 'hand', main_hand: 'hand', 'main-hand': 'hand', right: 'hand',
  helmet: 'head', chest: 'torso', chestplate: 'torso', body: 'torso', leggings: 'legs', pants: 'legs', boots: 'feet'
})

/** Skills whose nested target{} / position{} is flattened into x,y,z. */
const positionSkillIds: readonly string[] = [
  'movement.goto',
  'navigation.goto_adaptive',
  'navigation.parkour_to',
  'resource.mine_block',
  'building.place_block',
  'survival.sleep'
]

/** Every skill whose params canonicalizeSkillCall can change (see paramShapeSkillId). */
const paramShapedSkillIds: readonly string[] = [
  ...positionSkillIds,
  'inventory.equip',
  'resource.collect_visible_blocks',
  'building.place_blueprint',
  'building.place_blueprint_resilient'
]

const record = (value: unknown): Rec | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Rec : undefined

const vec = (value: unknown): { x: number; y: number; z: number } | undefined => {
  const object = record(value)
  if (!object) return undefined
  const x = Number(object.x)
  const y = Number(object.y)
  const z = Number(object.z)
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? { x, y, z } : undefined
}

const flattenPosition = (params: Rec, changes: string[]): void => {
  if (Number.isFinite(Number(params.x)) && Number.isFinite(Number(params.y)) && Number.isFinite(Number(params.z))) return
  const nestedKey = vec(params.target) ? 'target' : vec(params.position) ? 'position' : undefined
  const nested = nestedKey ? vec(params[nestedKey]) : undefined
  if (!nested) return
  params.x = nested.x
  params.y = nested.y
  params.z = nested.z
  delete params.target
  delete params.position
  changes.push('flattened target/position into x,y,z')
}

/** Alias resolution plus the parameter normalisation the MCP server applies before a skill runs. */
export const canonicalizeSkillCall = (requestedSkillId: string, rawParams: unknown): CanonicalSkillCall => {
  const skillId = skillIdAliases[requestedSkillId] ?? requestedSkillId
  const changes: string[] = []
  if (skillId !== requestedSkillId) changes.push(`skill id ${requestedSkillId} -> ${skillId}`)

  const source = record(rawParams)
  if (!source) return { requestedSkillId, skillId, params: rawParams, normalized: changes.length > 0, changes }
  const params: Rec = { ...source }

  if (positionSkillIds.includes(skillId)) flattenPosition(params, changes)

  if (skillId === 'building.place_block' && typeof params.item !== 'string') {
    const item = typeof params.name === 'string' ? params.name : typeof params.block === 'string' ? params.block : undefined
    if (item) {
      params.item = item
      changes.push('normalized name/block -> item')
    }
  }

  if (skillId === 'inventory.equip' && typeof params.destination === 'string') {
    const mapped = equipDestinations[params.destination.toLowerCase()]
    if (mapped) {
      changes.push(`destination ${params.destination} -> ${mapped}`)
      params.destination = mapped
    }
  }

  if (skillId === 'resource.collect_visible_blocks' && typeof params.block !== 'string' && typeof params.name === 'string') {
    params.block = params.name
    changes.push('normalized name -> block')
  }

  if ((skillId === 'building.place_blueprint' || skillId === 'building.place_blueprint_resilient') && Array.isArray(params.placements)) {
    let changed = false
    params.placements = params.placements.map((entry) => {
      const placement = record(entry)
      if (!placement || typeof placement.item === 'string') return entry
      const item = typeof placement.block === 'string' ? placement.block : typeof placement.name === 'string' ? placement.name : undefined
      if (!item) return entry
      changed = true
      return { ...placement, item }
    })
    if (changed) changes.push('normalized placement block/name -> item')
  }

  return { requestedSkillId, skillId, params, normalized: changes.length > 0, changes }
}

const lastSegment = (id: string): string => {
  const parts = id.split('.')
  return parts[parts.length - 1] ?? id
}

/**
 * A bare or mis-namespaced id ("collect_dropped_items", "x.build_house") resolves to the unique registered skill
 * with the same final segment. Registered ids, aliases and tool names are returned unchanged. `skillIds` is the
 * list of registered skill ids (the MCP server passes its registry).
 */
export function resolveBareSkillId(requested: string, skillIds: Iterable<string>): string {
  if (skillIdAliases[requested] || skillIdToolHints[requested]) return requested
  const tail = lastSegment(requested)
  const matches: string[] = []
  for (const id of skillIds) {
    if (id === requested) return requested
    if (lastSegment(id) === tail) matches.push(id)
  }
  return matches.length === 1 ? matches[0]! : requested
}

/** The id the MCP server runs for `rawSkillId`: bare-id resolution (only with `skillIds`), then aliases. */
export function canonicalSkillId(rawSkillId: string, skillIds?: Iterable<string>): string {
  const resolved = skillIds ? resolveBareSkillId(rawSkillId, skillIds) : rawSkillId
  return skillIdAliases[resolved] ?? resolved
}

/**
 * Final segment of the alias-resolved id, trimmed and lower-cased ("x.Build_House " -> "build_house").
 * The MCP server resolves a bare or mis-namespaced id by this segment, so a lock that has no skill registry
 * compares tails: every id the server can resolve to a locked skill has that skill's tail.
 */
export function skillTail(skillId: string): string {
  return lastSegment(skillIdAliases[skillId] ?? skillId).trim().toLowerCase()
}

export type RunSkillShape = 'single' | 'steps' | 'wrapper' | 'nested-single' | 'nested-steps' | 'first-step-match'
export type RunSkillRejectCode = 'schema' | 'exactly-one' | 'background-batch'

export interface RunSkillCall {
  /** Canonical id: aliases resolved; bare / mis-namespaced ids resolved too when `skillIds` was given. */
  skillId: string
  /** The id exactly as the caller wrote it (what the MCP server hands to its skill executor). */
  rawSkillId: string
  /** Final segment of `skillId`, trimmed and lower-cased; use it (or matchesSkill) when no registry is available. */
  tail: string
  /** Params as the skill will see them: target{} / position{} flattened into x,y,z, name/block -> item, ... */
  params: Rec
  /** Params exactly as the caller wrote them (do not mutate). */
  rawParams: Rec
  /** Where the call sits in the input: `$`, `$.steps[0]`, `$.params`, `$.params.steps[1]`, ... */
  path: string
}

export interface FlatRunSkill {
  /** The calls the MCP server runs for this input, in order. Empty when `rejected` is set. */
  calls: RunSkillCall[]
  /** How the input was unwrapped. Batch shapes: steps, wrapper, nested-steps, first-step-match. */
  shape: RunSkillShape
  /** The call starts a background job (single skill only). */
  background: boolean
  /** Effective stopOnFailure (a wrapper's own stopOnFailure wins). */
  stopOnFailure: boolean
  /** Set when the MCP server refuses the input and runs nothing; the text is the server's error message. */
  rejected?: string
  rejectCode?: RunSkillRejectCode
  /**
   * Call-like structures in the input that the MCP server does NOT run today (an ignored nested `steps`, the outer
   * id of an unwrapped wrapper, everything inside a rejected input). Locks should check these too (fail closed):
   * no registered skill has a `steps` array or a `skillId` param, so this adds no false denials.
   * One node is left out: the outer skill of an accepted first-step-match batch of at most
   * RUN_SKILL_MIN_BATCH_STEPS steps. Every server profile replaces it by the batch, its id is the id of the first
   * run call and it has no params besides `steps` / `stopOnFailure`, so a lock learns nothing from it; listed here,
   * a lock that requires a param (requestedBy) refused a correct batch. A longer batch keeps the outer node: a
   * server with the smaller limit does not unwrap it and runs the outer skill itself.
   */
  shadow: RunSkillCall[]
  /** The call-like scan hit its depth or size limit: `shadow` is incomplete, a lock must deny. */
  tooDeep: boolean
}

export interface FlattenRunSkillOptions {
  /**
   * Batch size limit of the MCP server (8, or 4 in its fast profile). Default 8. A lock must never pass a smaller
   * value than the server uses: a nested batch above the limit is not unwrapped.
   */
  maxBatchSteps?: number
  /**
   * Registered skill ids. With them `skillId` is exactly what the server resolves (bare ids included). Without them
   * only aliases are resolved; compare `tail` / use matchesSkill for bare and mis-namespaced ids.
   */
  skillIds?: Iterable<string>
  /** Depth limit of the call-like scan. Default RUN_SKILL_MAX_DEPTH. */
  maxDepth?: number
  /**
   * List the outer skill of every accepted first-step-match batch in `shadow` (the behaviour before the false
   * refusal was fixed), also for a batch of at most RUN_SKILL_MIN_BATCH_STEPS steps. Default false. Only makes
   * locks stricter.
   */
  shadowMatchedOuter?: boolean
}

/** True for the shapes the MCP server runs as a batch (also a batch of one step). */
export function isBatchShape(shape: RunSkillShape): boolean {
  return shape === 'steps' || shape === 'wrapper' || shape === 'nested-steps' || shape === 'first-step-match'
}

/**
 * True when the call is one of the canonical ids, or (bare / mis-namespaced id, no registry) can resolve to one.
 * `canonicalIds` are full registered ids such as 'social.give_item'.
 */
export function matchesSkill(call: Pick<RunSkillCall, 'skillId' | 'tail'>, canonicalIds: Iterable<string>): boolean {
  for (const id of canonicalIds) {
    if (call.skillId === id || call.tail === skillTail(id)) return true
  }
  return false
}

/** Everything a lock must inspect: the calls the server runs plus the call-like structures it ignores. */
export function callsForLocks(flat: FlatRunSkill): RunSkillCall[] {
  return [...flat.calls, ...flat.shadow]
}

/**
 * The id whose param normalisation applies. With a registry this is the canonical id. Without one a bare id
 * ("goto") is matched by its tail against the skills that have a normalisation, so nested coordinates are
 * flattened for every id the server could resolve to such a skill.
 */
function paramShapeSkillId(skillId: string, tail: string, hasRegistry: boolean): string {
  if (hasRegistry || paramShapedSkillIds.includes(skillId)) return skillId
  const matches = paramShapedSkillIds.filter((id) => lastSegment(id) === tail)
  return matches.length === 1 ? matches[0]! : skillId
}

function buildCall(rawSkillId: string, rawParams: Rec, path: string, skillIds: readonly string[] | undefined): RunSkillCall {
  const skillId = canonicalSkillId(rawSkillId, skillIds)
  const tail = skillTail(skillId)
  const shaped = canonicalizeSkillCall(paramShapeSkillId(skillId, tail, skillIds !== undefined), rawParams).params
  return { skillId, rawSkillId, tail, params: record(shaped) ?? rawParams, rawParams, path }
}

interface ParsedStep { skillId: string; params: Rec }

/** The server's step list check: 1..max steps, each `{ skillId: non-empty string, params?: object }`. */
function parseSteps(value: unknown, max: number): ParsedStep[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > max) return undefined
  const steps: ParsedStep[] = []
  for (const entry of value) {
    const step = record(entry)
    if (!step || typeof step.skillId !== 'string' || step.skillId.length < 1) return undefined
    const params = step.params === undefined ? {} : record(step.params)
    if (!params) return undefined
    steps.push({ skillId: step.skillId, params })
  }
  return steps
}

const onlyKeys = (object: Rec, allowed: readonly string[]): boolean => Object.keys(object).every((key) => allowed.includes(key))

/**
 * Unwraps a run_skill input exactly the way the MCP server does (input schema check included) and returns the
 * calls it runs. Accepted shapes:
 *   single            { skillId, params }
 *   steps             { steps: [{ skillId, params }] }
 *   wrapper           { skillId: <batch wrapper id>, params: { steps: [...] } }
 *   nested-single     { params: { skillId, params } }
 *   nested-steps      { params: { steps: [...] } }
 *   first-step-match  { skillId: X, params: { steps: [X, ...] } }   (also inside nested-single)
 * Anything else the server refuses (`rejected`) or runs as the outer skill only; ignored call-like parts are
 * listed in `shadow`. Never throws.
 */
export function flattenRunSkillCalls(input: unknown, opts: FlattenRunSkillOptions = {}): FlatRunSkill {
  const maxSteps = typeof opts.maxBatchSteps === 'number' && Number.isInteger(opts.maxBatchSteps) && opts.maxBatchSteps >= 1
    ? opts.maxBatchSteps
    : RUN_SKILL_MAX_BATCH_STEPS
  const maxDepth = typeof opts.maxDepth === 'number' && Number.isInteger(opts.maxDepth) && opts.maxDepth >= 0
    ? opts.maxDepth
    : RUN_SKILL_MAX_DEPTH
  const skillIds = opts.skillIds ? [...opts.skillIds] : undefined

  // Conservative scan: every node reachable through params / steps that names a skill.
  const scanned: RunSkillCall[] = []
  let tooDeep = false
  const scan = (node: unknown, path: string, depth: number): void => {
    const object = record(node)
    if (!object) return
    const nestedParams = record(object.params)
    const nestedSteps = Array.isArray(object.steps) ? object.steps as unknown[] : undefined
    if (typeof object.skillId !== 'string' && !nestedParams && !nestedSteps) return
    if (depth > maxDepth) {
      tooDeep = true
      return
    }
    if (typeof object.skillId === 'string') {
      if (scanned.length >= RUN_SKILL_MAX_SCANNED_CALLS) {
        tooDeep = true
        return
      }
      scanned.push(buildCall(object.skillId, nestedParams ?? {}, path, skillIds))
    }
    if (nestedSteps) {
      for (let index = 0; index < nestedSteps.length; index++) {
        if (tooDeep) return
        scan(nestedSteps[index], `${path}.steps[${index}]`, depth + 1)
      }
    }
    if (nestedParams) scan(nestedParams, `${path}.params`, depth + 1)
  }
  scan(input, '$', 0)

  let shape: RunSkillShape = 'single'
  let background = false
  let stopOnFailure = true
  // first-step-match: path of the outer skill whose params.steps became the batch.
  let matchedOuterPath: string | undefined
  const finish = (calls: RunSkillCall[], rejectCode?: RunSkillRejectCode, rejected?: string): FlatRunSkill => {
    const run = new Set(calls.map((call) => call.path))
    // Only when the batch runs under every profile's limit: a caller that checks with the largest limit (a lock)
    // must still see the outer skill a server with the smallest limit would run instead. In a refused input every
    // call-like node stays in shadow.
    const absorbed = calls.length > 0 && calls.length <= RUN_SKILL_MIN_BATCH_STEPS && opts.shadowMatchedOuter !== true ? matchedOuterPath : undefined
    const flat: FlatRunSkill = { calls, shape, background, stopOnFailure, shadow: scanned.filter((call) => !run.has(call.path) && call.path !== absorbed), tooDeep }
    if (rejectCode) {
      flat.rejected = rejected ?? rejectCode
      flat.rejectCode = rejectCode
    }
    return flat
  }
  const invalid = (what: string): FlatRunSkill => finish([], 'schema', `Invalid run_skill input: ${what}`)

  // --- input schema (the server validates before its handler runs; unknown keys are dropped)
  const root = record(input)
  if (!root) return invalid('expected an object')
  const skillId = root.skillId
  if (skillId !== undefined && (typeof skillId !== 'string' || skillId.length < 1)) return invalid('skillId must be a non-empty string')
  const params = root.params === undefined ? {} : record(root.params)
  if (!params) return invalid('params must be an object')
  let steps: ParsedStep[] | undefined
  if (root.steps !== undefined) {
    steps = parseSteps(root.steps, maxSteps)
    if (!steps) return invalid(`steps must be 1-${maxSteps} entries of { skillId, params }`)
    shape = 'steps'
  }
  if (root.stopOnFailure !== undefined && typeof root.stopOnFailure !== 'boolean') return invalid('stopOnFailure must be a boolean')
  if (root.background !== undefined && typeof root.background !== 'boolean') return invalid('background must be a boolean')
  const maxJobSec = root.maxJobSec
  if (maxJobSec !== undefined && !(typeof maxJobSec === 'number' && Number.isInteger(maxJobSec) && maxJobSec >= 10 && maxJobSec <= 600)) return invalid('maxJobSec must be an integer from 10 to 600')
  stopOnFailure = root.stopOnFailure !== false
  background = root.background === true

  // --- unwrap (same order as the server handler)
  let effectiveSkillId: string | undefined = skillId
  let effectiveParams: Rec = params
  let effectiveSteps: ParsedStep[] | undefined = steps
  let singlePath = '$'
  let stepsPath = '$.steps'

  // A batch wrapper id with params.steps: the steps are the batch (top-level steps, if any, are dropped).
  if (effectiveSkillId && batchWrapperIds.has(effectiveSkillId) && Array.isArray(params.steps)) {
    const parsed = parseSteps(params.steps, maxSteps)
    if (parsed) {
      effectiveSkillId = undefined
      effectiveSteps = parsed
      stepsPath = '$.params.steps'
      if (typeof params.stopOnFailure === 'boolean') stopOnFailure = params.stopOnFailure
      shape = 'wrapper'
    }
  }
  // No top-level skillId or steps: one accidentally nested params wrapper.
  if (!effectiveSkillId && !effectiveSteps?.length) {
    const nestedSkillId = params.skillId
    const nestedParams = record(params.params)
    if (typeof nestedSkillId === 'string' && nestedParams && onlyKeys(params, ['skillId', 'params', 'stopOnFailure'])) {
      effectiveSkillId = nestedSkillId
      effectiveParams = nestedParams
      singlePath = '$.params'
      if (typeof params.stopOnFailure === 'boolean') stopOnFailure = params.stopOnFailure
      shape = 'nested-single'
    } else if (Array.isArray(params.steps) && onlyKeys(params, ['steps', 'stopOnFailure'])) {
      const parsed = parseSteps(params.steps, maxSteps)
      if (parsed) {
        effectiveSteps = parsed
        stepsPath = '$.params.steps'
        if (typeof params.stopOnFailure === 'boolean') stopOnFailure = params.stopOnFailure
        shape = 'nested-steps'
      }
    }
  }
  // A skill whose params are exactly a step list starting with that same skill: the list is the batch.
  if (effectiveSkillId && !effectiveSteps?.length) {
    if (Array.isArray(effectiveParams.steps) && onlyKeys(effectiveParams, ['steps', 'stopOnFailure'])) {
      const parsed = parseSteps(effectiveParams.steps, maxSteps)
      if (parsed && canonicalSkillId(effectiveSkillId) === canonicalSkillId(parsed[0]!.skillId)) {
        effectiveSkillId = undefined
        effectiveSteps = parsed
        matchedOuterPath = singlePath
        stepsPath = `${singlePath}.params.steps`
        if (typeof effectiveParams.stopOnFailure === 'boolean') stopOnFailure = effectiveParams.stopOnFailure
        shape = 'first-step-match'
      }
    }
  }

  if (Boolean(effectiveSkillId) === Boolean(effectiveSteps?.length)) return finish([], 'exactly-one', 'Provide exactly one of skillId or steps')
  if (background && !effectiveSkillId) return finish([], 'background-batch', 'background jobs take a single skillId, not steps')
  if (effectiveSkillId) return finish([buildCall(effectiveSkillId, effectiveParams, singlePath, skillIds)])
  return finish((effectiveSteps ?? []).map((step, index) => buildCall(step.skillId, step.params, `${stepsPath}[${index}]`, skillIds)))
}
