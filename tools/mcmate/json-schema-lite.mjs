// Small JSON Schema checker (draft-07 / 2020-12 subset) for validating generated plugin manifests against the
// harnesses' published schemas without a dependency. Supported: type, enum, const, required, properties,
// additionalProperties, patternProperties, propertyNames, items, prefixItems, minItems, maxItems, minLength,
// maxLength, pattern, minimum, maximum, exclusiveMinimum/Maximum (numbers), anyOf, oneOf, allOf, not,
// if/then/else, $ref to local definitions. `format`, `examples`, `default`, `deprecated` are ignored.
// Returns a list of { path, message }; empty = valid.

const typeOf = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : Number.isInteger(v) ? 'integer' : typeof v)
const typeMatches = (v, t) => t === typeOf(v) || (t === 'number' && typeof v === 'number') || (t === 'integer' && Number.isInteger(v))

function resolveRef(root, ref) {
  if (!ref.startsWith('#')) return null
  let node = root
  for (const part of ref.slice(1).split('/').filter(Boolean)) {
    node = node?.[decodeURIComponent(part.replace(/~1/g, '/').replace(/~0/g, '~'))]
    if (node === undefined) return null
  }
  return node
}

const deepEqual = (a, b) => JSON.stringify(a) === JSON.stringify(b)

export function validateSchema(schema, value, { root = schema, path = '$' } = {}) {
  const errors = []
  const err = (p, message) => errors.push({ path: p, message })
  const walk = (s, v, p) => {
    if (s === true || s === undefined) return
    if (s === false) return err(p, 'not allowed')
    if (s.$ref) {
      const target = resolveRef(root, s.$ref)
      if (!target) return err(p, `unresolved $ref ${s.$ref}`)
      walk(target, v, p)
    }
    if (s.type !== undefined) {
      const types = Array.isArray(s.type) ? s.type : [s.type]
      if (!types.some((t) => typeMatches(v, t))) return err(p, `expected ${types.join('|')}, got ${typeOf(v)}`)
    }
    if (s.enum && !s.enum.some((e) => deepEqual(e, v))) err(p, `must be one of ${JSON.stringify(s.enum)}`)
    if ('const' in s && !deepEqual(s.const, v)) err(p, `must be ${JSON.stringify(s.const)}`)
    if (typeof v === 'string') {
      if (s.minLength !== undefined && [...v].length < s.minLength) err(p, `shorter than ${s.minLength}`)
      if (s.maxLength !== undefined && [...v].length > s.maxLength) err(p, `longer than ${s.maxLength}`)
      if (s.pattern && !new RegExp(s.pattern, 'u').test(v)) err(p, `does not match ${s.pattern}`)
    }
    if (typeof v === 'number') {
      if (s.minimum !== undefined && v < s.minimum) err(p, `below ${s.minimum}`)
      if (s.maximum !== undefined && v > s.maximum) err(p, `above ${s.maximum}`)
      if (typeof s.exclusiveMinimum === 'number' && v <= s.exclusiveMinimum) err(p, `must be > ${s.exclusiveMinimum}`)
      if (typeof s.exclusiveMaximum === 'number' && v >= s.exclusiveMaximum) err(p, `must be < ${s.exclusiveMaximum}`)
    }
    if (Array.isArray(v)) {
      if (s.minItems !== undefined && v.length < s.minItems) err(p, `fewer than ${s.minItems} items`)
      if (s.maxItems !== undefined && v.length > s.maxItems) err(p, `more than ${s.maxItems} items`)
      const prefix = s.prefixItems ?? (Array.isArray(s.items) ? s.items : null)
      v.forEach((item, i) => {
        if (prefix && i < prefix.length) walk(prefix[i], item, `${p}[${i}]`)
        else if (s.items && !Array.isArray(s.items)) walk(s.items, item, `${p}[${i}]`)
      })
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const k of s.required ?? []) if (!(k in v)) err(p, `missing required ${k}`)
      for (const [k, item] of Object.entries(v)) {
        const kp = `${p}.${k}`
        if (s.propertyNames) {
          const before = errors.length
          walk(s.propertyNames, k, `${kp}(name)`)
          if (errors.length > before) continue
        }
        let matched = false
        if (s.properties && k in s.properties) { matched = true; walk(s.properties[k], item, kp) }
        for (const [re, ps] of Object.entries(s.patternProperties ?? {})) if (new RegExp(re, 'u').test(k)) { matched = true; walk(ps, item, kp) }
        if (!matched && s.additionalProperties !== undefined) {
          if (s.additionalProperties === false) err(kp, 'unknown property')
          else walk(s.additionalProperties, item, kp)
        }
      }
    }
    if (s.allOf) for (const sub of s.allOf) walk(sub, v, p)
    const passes = (sub) => validateSchema(sub, v, { root, path: p }).length === 0
    if (s.anyOf && !s.anyOf.some(passes)) err(p, 'matches none of anyOf')
    if (s.oneOf) {
      const n = s.oneOf.filter(passes).length
      if (n !== 1) err(p, `matches ${n} of oneOf (exactly 1 required)`)
    }
    if (s.not && passes(s.not)) err(p, 'must not match "not"')
    if (s.if) {
      if (passes(s.if)) { if (s.then) walk(s.then, v, p) } else if (s.else) walk(s.else, v, p)
    }
  }
  walk(schema, value, path)
  return errors
}
