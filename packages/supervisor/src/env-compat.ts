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
  for (const line of removedEnvWarnings(env)) warn(line)
  return used
}

/**
 * Görev 31: switches that only brought back behaviour from before release 0.1.0 and were removed. Setting one has no
 * effect (the default applies); start prints one warning line per name that is still set. Keep this list identical in
 * both copies (tools/env-compat.mjs and packages/supervisor/src/env-compat.ts) and in docs/flags.md "Removed switches".
 */
export const REMOVED_ENV: Readonly<Record<string, string>> = Object.freeze({
  MCMATE_STOP_GATE: 'the stop gate is always on',
  MCMATE_STOP_GATE_ANY_MESSAGE_OPENS: 'after a stop only a new request from a verified person gives actions back',
  MCMATE_STOP_TO_MODEL: 'a stop is always handled without the model',
  MCMATE_STOP_LEGACY: 'the supervisor uses the shared stop rule',
  MCMATE_STOP_WORDS_LEGACY: 'the voice bridge uses the shared stop rule',
  MCMATE_BRIDGE_STOP_RAW_TEXT: 'the bridge sends the plain stop word to the supervisor',
  MCMATE_BRIDGE_STOP_AFTER_COMMANDS: 'stop is checked before voice and text commands',
  MCMATE_BRIDGE_LEGACY_ORDER: 'the bridge handles a stop first',
  MCMATE_GAME_COMMAND_TEXT_LEGACY: 'in-game requests are read from the player\'s own message',
  MCMATE_STOP_QUEUE: 'a stop drops the sender\'s queued requests',
  MCMATE_STOP_QUEUE_CHAT: 'a stop also drops queued chat-channel requests',
  MCMATE_BRIDGE_STOP_UNVERIFIED_OK: 'a stop the supervisor did not verify counts as failed',
  MCMATE_PLUGIN_GUARD_STEPS_LEGACY: 'a run_skill call with nested steps counts as an action',
})

/** One warning line per removed switch that is set in `env`. */
export function removedEnvWarnings(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(REMOVED_ENV).filter((n) => env[n] !== undefined).map((n) => `WARNING: ${n} was removed and is ignored: ${REMOVED_ENV[n]}`)
}
