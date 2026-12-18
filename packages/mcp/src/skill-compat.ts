// Skill call compatibility. The pure part (aliases, batch wrapper ids, canonicalizeSkillCall) lives in
// run-skill-calls.ts, which the supervisor mirrors byte for byte, and is re-exported here for existing importers.
// This file keeps the helpers that read zod schemas.
export { batchWrapperIds, canonicalizeSkillCall, skillIdAliases, skillIdToolHints } from './run-skill-calls.js'
export type { CanonicalSkillCall } from './run-skill-calls.js'

/**
 * Clamp numeric params into the skill schema's min/max (and round ints)
 * instead of rejecting the whole call: "tolerance 0.1" or "timeBudgetMs
 * 25000" express a clear intent that the nearest legal value satisfies.
 */
export function clampNumericParams(schema: unknown, params: Record<string, unknown>, changes: string[]): void {
  const shape = schemaShape(schema)
  if (!shape) return
  for (const [key, raw] of Object.entries(shape)) {
    let type: any = raw
    for (let i = 0; i < 4 && type?._zod?.def?.innerType; i++) type = type._zod.def.innerType
    if (type?._zod?.def?.type !== 'number') continue
    const value = params[key]
    if (typeof value !== 'number' || !Number.isFinite(value)) continue
    let next = value
    // zod 4 ZodNumber: minValue/maxValue (gt/lt included, like the zod 3 min/max checks read here), isInt.
    if (typeof type.minValue === 'number' && next < type.minValue) next = type.minValue
    if (typeof type.maxValue === 'number' && next > type.maxValue) next = type.maxValue
    if (type.isInt === true) next = Math.round(next)
    if (next !== value) {
      params[key] = next
      changes.push(`clamped ${key} ${value} -> ${next}`)
    }
  }
}

// The schema default of a numeric param (unwrapping optional/default wrappers),
// so callers can reason about values the caller did not pass.
export function schemaNumberDefault(schema: unknown, key: string): number | undefined {
  let type: any = schemaShape(schema)?.[key]
  for (let i = 0; i < 4 && type; i++) {
    if (type._zod?.def?.type === 'default') {
      const value = type._zod.def.defaultValue
      return typeof value === 'number' ? value : undefined
    }
    type = type._zod?.def?.innerType
  }
  return undefined
}

// zod 4 object shape (zod 3 read _def.shape()); undefined for non-object schemas.
function schemaShape(schema: unknown): Record<string, unknown> | undefined {
  const shape = (schema as any)?._zod?.def?.type === 'object' ? (schema as any).shape : undefined
  return shape && typeof shape === 'object' ? shape : undefined
}
