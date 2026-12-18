// Legacy env-name migration for the CLI and the private launcher (Görev 14 B4); twin of
// packages/supervisor/src/env-compat.ts. The alias table lives only in private installs
// (`private/legacy/env-aliases.json`); without it this is a no-op.
import fs from 'node:fs'
import path from 'node:path'

export const ENV_ALIAS_FILE = path.join('private', 'legacy', 'env-aliases.json')

export function loadEnvAliasTable(root, read = (p) => fs.readFileSync(p, 'utf8')) {
  try {
    const j = JSON.parse(read(path.join(root, ENV_ALIAS_FILE)))
    return j && typeof j === 'object' && !Array.isArray(j) ? j : null
  } catch {
    return null
  }
}

/** Copies legacy names to new names in `env` (an explicit new value wins). Returns applied [old, new] pairs. */
export function applyEnvAliases(env, table) {
  const used = []
  if (!table) return used
  for (const [oldName, spec] of Object.entries(table)) {
    if (oldName.startsWith('$') || spec === null) continue
    const to = typeof spec === 'string' ? spec : spec?.to
    if (typeof to !== 'string' || !to) continue
    const v = env[oldName]
    if (v === undefined) continue
    used.push([oldName, to])
    if (env[to] !== undefined) continue
    const values = typeof spec === 'object' ? spec.values : undefined
    env[to] = values && Object.prototype.hasOwnProperty.call(values, v) ? values[v] : v
  }
  return used
}

export function migrateLegacyEnv(root, env = process.env, warn = console.warn) {
  const used = applyEnvAliases(env, loadEnvAliasTable(root))
  if (used.length) warn(`WARNING: legacy environment variable names are deprecated; rename: ${used.map(([a, b]) => `${a} -> ${b}`).join(', ')}`)
  return used
}
