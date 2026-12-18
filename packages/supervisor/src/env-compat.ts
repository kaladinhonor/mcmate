// Legacy env-name migration (Görev 14 B4). Env flags are English (`MCMATE_*`). Older private installs may still
// set older names; a private alias table (`<root>/private/legacy/env-aliases.json`, not shipped in the open-source
// tree) maps them to the new names. Each legacy name found is copied to its new name (an explicit new value wins)
// and reported once so the user can update scripts. No table → no-op.
import fs from 'node:fs'
import path from 'node:path'

export type EnvAliasTable = Record<string, string | { to: string; values?: Record<string, string> }>

export const ENV_ALIAS_FILE = path.join('private', 'legacy', 'env-aliases.json')

export function loadEnvAliasTable(root: string, read: (p: string) => string = (p) => fs.readFileSync(p, 'utf8')): EnvAliasTable | null {
  try {
    const j = JSON.parse(read(path.join(root, ENV_ALIAS_FILE))) as unknown
    return j && typeof j === 'object' && !Array.isArray(j) ? (j as EnvAliasTable) : null
  } catch {
    return null
  }
}

/** Copies legacy names to new names in `env`. Returns `old -> new` pairs that were applied (for one warning). */
export function applyEnvAliases(env: NodeJS.ProcessEnv, table: EnvAliasTable | null): Array<[string, string]> {
  const used: Array<[string, string]> = []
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

/** Loads the table from `root`, applies it to process.env and prints one migration warning. */
export function migrateLegacyEnv(root: string, env: NodeJS.ProcessEnv = process.env, warn: (m: string) => void = console.warn): Array<[string, string]> {
  const used = applyEnvAliases(env, loadEnvAliasTable(root))
  if (used.length) warn(`WARNING: legacy environment variable names are deprecated; rename: ${used.map(([a, b]) => `${a} -> ${b}`).join(', ')}`)
  return used
}
