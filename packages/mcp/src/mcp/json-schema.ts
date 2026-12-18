// JSON Schema for MCP tool schemas (tools/list) and skill parameters (catalog_search paramsSchema,
// INVALID_SKILL_INPUT expectedParamsSchema). zod 4 migration (Gorev 21).
//
// zod 3 + zod-to-json-schema wrote `additionalProperties: false` for a plain (strip) z.object and
// `additionalProperties: true` for .passthrough() (zod 4: .loose()). zod 4's built-in z.toJSONSchema leaves a plain object
// open in input mode and writes `{}` for passthrough. The MCP SDK converts tool schemas itself
// (zod/v4-mini toJSONSchema, no override hook), so the old values are restored through schema metadata,
// which z.toJSONSchema copies onto the generated node. Parsing does not read this metadata: a plain
// object still strips unknown keys, a loose object still keeps them.
import { z } from 'zod'

type AnySchema = z.core.$ZodType
const marked = new WeakSet<object>()

const isSchema = (value: unknown): value is AnySchema =>
  value != null && typeof value === 'object' && '_zod' in (value as Record<string, unknown>) && !('check' in ((value as AnySchema)._zod.def as object))

/** Restores the zod 3 era `additionalProperties` on every object in the schema tree (idempotent). */
export function keepObjectAdditionalProperties<T>(schema: T): T {
  const visit = (node: unknown): void => {
    if (!isSchema(node) || marked.has(node)) return
    marked.add(node)
    const def = node._zod.def as unknown as Record<string, unknown>
    if (def.type === 'object') {
      const catchall = def.catchall as AnySchema | undefined
      const catchallType = catchall?._zod.def.type
      const additionalProperties = catchall === undefined ? false
        : catchallType === 'unknown' || catchallType === 'any' ? true
          : undefined
      if (additionalProperties !== undefined) {
        z.globalRegistry.add(node, { ...(z.globalRegistry.get(node) ?? {}), additionalProperties })
      }
    }
    for (const value of Object.values(def)) {
      if (isSchema(value)) visit(value)
      else if (Array.isArray(value)) value.forEach(visit)
      else if (value && typeof value === 'object' && !isSchema(value)) {
        // object shape: { key: schema }
        for (const child of Object.values(value as Record<string, unknown>)) visit(child)
      }
    }
  }
  visit(schema)
  return schema
}

export function skillParamsJsonSchema(schema: z.ZodType): Record<string, unknown> {
  keepObjectAdditionalProperties(schema)
  return z.toJSONSchema(schema, { target: 'draft-07', io: 'input', unrepresentable: 'any', reused: 'inline' }) as Record<string, unknown>
}
