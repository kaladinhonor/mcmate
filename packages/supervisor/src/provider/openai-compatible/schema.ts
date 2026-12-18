// JSON Schema sanitizer for function-calling `parameters` (TASARIM §2.3.2 "schema sanitizing", §8 Gemini subset).
// MCP servers publish draft-2020-12 JSON Schema; Chat Completions providers accept different subsets:
//  - 'openai' (OpenAI, OpenRouter, Ollama, custom): lenient, non-strict mode. Only meta keywords are dropped,
//    `$ref` is kept with its `$defs`, root is forced to an object.
//  - 'gemini': strict OpenAPI-3.0-like subset. `$ref` inlined, `additionalProperties` / `default` / `examples` /
//    unsupported `format` / `const` / `not` / conditionals dropped, type arrays → `type` + `nullable`,
//    `anyOf`/`oneOf` collapsed (null branch → nullable, single branch merged, otherwise the first branch wins),
//    `enum` kept for strings only, `required` limited to declared properties.
import type { ProviderKind } from '../types.js'

export type SchemaProfile = 'openai' | 'gemini'

export function schemaProfileFor(kind: ProviderKind): SchemaProfile {
  return kind === 'gemini' ? 'gemini' : 'openai'
}

type Json = Record<string, unknown>

const isObj = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

/** Keywords dropped for every profile. */
const META = new Set(['$schema', '$id', '$comment', '$anchor', '$dynamicAnchor', '$vocabulary'])

/** Keywords the gemini profile keeps (everything else is dropped). */
const GEMINI_KEEP = new Set([
  'type',
  'format',
  'description',
  'title',
  'nullable',
  'enum',
  'properties',
  'required',
  'items',
  'minItems',
  'maxItems',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'pattern',
  'anyOf',
  'propertyOrdering',
])

const GEMINI_FORMATS: Record<string, Set<string>> = {
  string: new Set(['enum', 'date-time']),
  integer: new Set(['int32', 'int64']),
  number: new Set(['float', 'double']),
}

const MAX_DEPTH = 32

/**
 * Sanitizes a tool input schema for the given profile. Never throws; the input is not mutated.
 * The result is always an object schema with a `properties` map (Chat Completions requires an object).
 */
export function sanitizeSchema(schema: unknown, profile: SchemaProfile): Json {
  const given = isObj(schema) ? schema : {}
  // Some MCP servers omit the root `type`; a properties map (or an empty schema) still means an object.
  const root = given.type === undefined && given.$ref === undefined && (isObj(given.properties) || !Object.keys(given).some((k) => !META.has(k))) ? { ...given, type: 'object' } : given
  const defs = { ...(isObj(root.definitions) ? root.definitions : {}), ...(isObj(root.$defs) ? root.$defs : {}) }
  const out = profile === 'gemini' ? gemini(root, defs, 0, new Set()) : openai(root, 0, true)
  if (out.type !== 'object') {
    // Non-object root: wrap is not meaningful for a tool call → empty object (the tool gets {}).
    return profile === 'gemini' ? { type: 'object', properties: {} } : { type: 'object', properties: {}, ...pickDefs(out) }
  }
  if (!isObj(out.properties)) out.properties = {}
  return out
}

function pickDefs(o: Json): Json {
  return isObj(o.$defs) ? { $defs: o.$defs } : {}
}

// ---------------------------------------------------------------------------------------------
// openai profile
// ---------------------------------------------------------------------------------------------

function openai(s: Json, depth: number, isRoot: boolean): Json {
  if (depth > MAX_DEPTH) return {}
  const out: Json = {}
  for (const [k, v] of Object.entries(s)) {
    if (META.has(k)) continue
    if (k === 'definitions') continue // folded into $defs below
    out[k] = openaiValue(k, v, depth)
  }
  if (isRoot && isObj(s.definitions)) out.$defs = { ...mapValues(s.definitions, (d) => openai(asObj(d), depth + 1, false)), ...(isObj(out.$defs) ? out.$defs : {}) }
  // `$ref: '#/definitions/x'` → '#/$defs/x' after folding.
  if (typeof out.$ref === 'string') out.$ref = out.$ref.replace(/^#\/definitions\//, '#/$defs/')
  // Nested anyOf inside anyOf: flatten one level.
  for (const key of ['anyOf', 'oneOf'] as const) {
    if (Array.isArray(out[key])) {
      const flat: Json[] = []
      for (const b of out[key] as Json[]) {
        const keys = Object.keys(b)
        if (Array.isArray(b.anyOf) && keys.length === 1) flat.push(...(b.anyOf as Json[]))
        else flat.push(b)
      }
      out[key] = flat
    }
  }
  if (out.type === 'object' && out.properties === undefined && isRoot) out.properties = {}
  return out
}

function openaiValue(key: string, v: unknown, depth: number): unknown {
  switch (key) {
    case 'properties':
    case '$defs':
    case 'patternProperties':
      return isObj(v) ? mapValues(v, (x) => openai(asObj(x), depth + 1, false)) : v
    case 'items':
    case 'additionalProperties':
    case 'not':
    case 'if':
    case 'then':
    case 'else':
    case 'contains':
      return isObj(v) ? openai(v, depth + 1, false) : Array.isArray(v) ? v.map((x) => openai(asObj(x), depth + 1, false)) : v
    case 'anyOf':
    case 'oneOf':
    case 'allOf':
    case 'prefixItems':
      return Array.isArray(v) ? v.map((x) => openai(asObj(x), depth + 1, false)) : v
    default:
      return v
  }
}

// ---------------------------------------------------------------------------------------------
// gemini profile
// ---------------------------------------------------------------------------------------------

function resolveRef(ref: string, defs: Json): Json | undefined {
  const m = /^#\/(?:\$defs|definitions)\/(.+)$/.exec(ref)
  if (!m) return undefined
  const d = defs[decodeURIComponent(m[1]!.replace(/~1/g, '/').replace(/~0/g, '~'))]
  return isObj(d) ? d : undefined
}

function gemini(input: Json, defs: Json, depth: number, seen: Set<string>): Json {
  if (depth > MAX_DEPTH) return { type: 'object' }
  let s: Json = input
  // $ref → inline (recursive refs are cut to a plain object).
  if (typeof s.$ref === 'string') {
    const ref = s.$ref
    const target = seen.has(ref) ? undefined : resolveRef(ref, defs)
    const { $ref: _r, ...rest } = s
    if (!target) return withDescription({ type: 'object' }, rest.description)
    const nextSeen = new Set(seen).add(ref)
    return gemini({ ...target, ...rest }, defs, depth + 1, nextSeen)
  }
  // allOf → shallow merge of the branches (properties/required united).
  if (Array.isArray(s.allOf)) {
    const { allOf, ...rest } = s
    let merged: Json = { ...rest }
    for (const b of allOf as unknown[]) {
      const r = isObj(b) && typeof b.$ref === 'string' ? (resolveRef(b.$ref, defs) ?? {}) : asObj(b)
      merged = mergeSchemas(merged, r)
    }
    s = merged
  }
  // anyOf / oneOf → collapse.
  const alts = Array.isArray(s.anyOf) ? s.anyOf : Array.isArray(s.oneOf) ? s.oneOf : undefined
  let nullable = s.nullable === true
  if (alts) {
    const { anyOf: _a, oneOf: _o, ...rest } = s
    const branches = (alts as unknown[]).map(asObj)
    const nonNull = branches.filter((b) => !(b.type === 'null' || (Array.isArray(b.type) && b.type.length === 1 && b.type[0] === 'null')))
    if (nonNull.length < branches.length) nullable = true
    const pick = collapseBranches(nonNull)
    // Görev 20 A43(1): the chosen branch may itself be a $ref (`anyOf: [{$ref}, {type:'null'}]`): resolve it again.
    if (typeof pick.$ref === 'string') {
      const r = gemini({ ...pick, ...rest }, defs, depth + 1, seen)
      if (nullable) r.nullable = true
      return r
    }
    s = { ...pick, ...rest }
  }
  // type arrays → single type + nullable.
  let type = s.type
  if (Array.isArray(type)) {
    const t = type.filter((x) => x !== 'null')
    if (t.length < type.length) nullable = true
    type = t[0]
  }
  if (type === undefined) {
    if (isObj(s.properties)) type = 'object'
    else if (s.items !== undefined) type = 'array'
    else if (Array.isArray(s.enum) && s.enum.every((x) => typeof x === 'string')) type = 'string'
    else if (s.const !== undefined) type = typeof s.const === 'string' ? 'string' : typeof s.const === 'number' ? 'number' : typeof s.const === 'boolean' ? 'boolean' : undefined
  }
  const out: Json = {}
  if (typeof type === 'string' && type !== 'null') out.type = type
  for (const [k, v] of Object.entries(s)) {
    if (!GEMINI_KEEP.has(k) || k === 'type' || k === 'anyOf' || k === 'nullable') continue
    switch (k) {
      case 'properties':
        if (isObj(v)) {
          const props = mapValues(v, (x) => gemini(asObj(x), defs, depth + 1, seen))
          if (Object.keys(props).length) out.properties = props
        }
        break
      case 'items':
        out.items = isObj(v) ? gemini(v, defs, depth + 1, seen) : Array.isArray(v) && isObj(v[0]) ? gemini(v[0], defs, depth + 1, seen) : { type: 'string' }
        break
      case 'enum':
        // Gemini: string enums only.
        if (out.type === 'string' && Array.isArray(v) && v.length && v.every((x) => typeof x === 'string')) out.enum = [...v]
        break
      case 'format': {
        const ok = typeof out.type === 'string' ? GEMINI_FORMATS[out.type] : undefined
        if (typeof v === 'string' && ok?.has(v)) out.format = v
        break
      }
      case 'required':
        if (Array.isArray(v)) out.required = v.filter((x) => typeof x === 'string')
        break
      default:
        out[k] = v
    }
  }
  if (s.const !== undefined && out.type === 'string' && typeof s.const === 'string' && !out.enum) out.enum = [s.const]
  if (out.type === 'array' && !out.items) out.items = { type: 'string' }
  if (Array.isArray(out.required)) {
    const props = isObj(out.properties) ? out.properties : {}
    const req = (out.required as string[]).filter((r) => Object.prototype.hasOwnProperty.call(props, r))
    if (req.length) out.required = [...new Set(req)]
    else delete out.required
  }
  if (out.type !== 'object') {
    delete out.properties
    delete out.required
  }
  if (nullable) out.nullable = true
  return out
}

/** Null branches are already removed. One branch → it; several → union of string enums if all are string enums, else the first branch. */
function collapseBranches(branches: Json[]): Json {
  if (branches.length === 0) return {}
  if (branches.length === 1) return branches[0]!
  // Flatten nested anyOf.
  const flat = branches.flatMap((b) => (Array.isArray(b.anyOf) && Object.keys(b).length === 1 ? (b.anyOf as unknown[]).map(asObj) : [b]))
  const allStringEnums = flat.every((b) => (b.type === 'string' || b.type === undefined) && (Array.isArray(b.enum) || typeof b.const === 'string'))
  if (allStringEnums) {
    const values = flat.flatMap((b) => (Array.isArray(b.enum) ? b.enum : [b.const])).filter((x) => typeof x === 'string')
    return { type: 'string', enum: [...new Set(values)] }
  }
  return flat[0]!
}

function mergeSchemas(a: Json, b: Json): Json {
  const out: Json = { ...b, ...a }
  if (isObj(a.properties) || isObj(b.properties)) out.properties = { ...(isObj(b.properties) ? b.properties : {}), ...(isObj(a.properties) ? a.properties : {}) }
  if (Array.isArray(a.required) || Array.isArray(b.required)) out.required = [...new Set([...(Array.isArray(a.required) ? a.required : []), ...(Array.isArray(b.required) ? b.required : [])])]
  return out
}

function withDescription(o: Json, d: unknown): Json {
  if (typeof d === 'string') o.description = d
  return o
}

function asObj(v: unknown): Json {
  return isObj(v) ? v : {}
}

function mapValues(o: Json, f: (v: unknown) => unknown): Json {
  const out: Json = {}
  for (const [k, v] of Object.entries(o)) out[k] = f(v)
  return out
}

/** Function names: `^[A-Za-z_][A-Za-z0-9_-]{0,63}$` satisfies OpenAI and Gemini. Long/invalid/taken names get a hash suffix. */
export function functionName(full: string, taken: Set<string>): string {
  let base = full.replace(/[^A-Za-z0-9_-]/g, '_')
  if (!/^[A-Za-z_]/.test(base)) base = `_${base}`
  if (base.length <= 64 && !taken.has(base)) return base
  for (let i = 0; ; i++) {
    const suffix = `_${hash(`${full}#${i}`)}`
    const name = base.slice(0, 64 - suffix.length) + suffix
    if (!taken.has(name)) return name
  }
}

function hash(s: string): string {
  let h = 0x811c9dc5
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return (h >>> 0).toString(16).padStart(8, '0')
}
