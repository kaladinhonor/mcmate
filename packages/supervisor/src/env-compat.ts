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
    // A new name that was removed (REMOVED_ENV) is not set from its old name; migrateLegacyEnv says so in one line.
    if (Object.prototype.hasOwnProperty.call(REMOVED_ENV, to)) continue
    const v = env[oldName]
    if (v === undefined) continue
    used.push([oldName, to])
    if (env[to] !== undefined) continue
    const values = typeof spec === 'object' ? spec.values : undefined
    env[to] = values && Object.prototype.hasOwnProperty.call(values, v) ? values[v] : v
  }
  return used
}

/**
 * Internal, not a setting (Görev 31 fix): the names a parent mcmate process already warned about in the same terminal,
 * comma separated. `mcmate start` hands it to the supervisor it runs in the foreground and to the private launcher, so
 * one start warns each name once (and a name set only in .env, which the CLI reads later, is warned by the
 * supervisor). migrateLegacyEnv reads and removes it. A process started without it (a service, `node .../index.js`, the
 * private launcher's own children, which write to log files) warns every name itself.
 */
export const ENV_WARNED_MARKER = 'MCMATE_ENV_WARNED'

/**
 * Applies the alias table and the renamed names to `env` and prints one warning line per old, renamed, removed or
 * deprecated name that is set. `warned` (optional) collects the names warned here; names listed in
 * ENV_WARNED_MARKER count as warned already and stay silent.
 */
export function migrateLegacyEnv(root: string, env: NodeJS.ProcessEnv = process.env, warn: (m: string) => void = console.warn, warned: Set<string> = new Set()): Array<[string, string]> {
  for (const n of String(env[ENV_WARNED_MARKER] ?? '').split(',')) if (n) warned.add(n)
  delete env[ENV_WARNED_MARKER]
  const once = (line: string) => {
    const n = /^WARNING: ([A-Za-z0-9_]+)/.exec(line)?.[1]
    if (n && warned.has(n)) return
    if (n) warned.add(n)
    warn(line)
  }
  const table = loadEnvAliasTable(root)
  const used = applyEnvAliases(env, table)
  const fresh = used.filter(([a]) => !warned.has(a))
  for (const [a] of fresh) warned.add(a)
  if (fresh.length) warn(`WARNING: legacy environment variable names are deprecated; rename: ${fresh.map(([a, b]) => `${a} -> ${b}`).join(', ')}`)
  // An old private name of a removed switch: one line, nothing copied (applyEnvAliases skips it).
  for (const [oldName, spec] of Object.entries(table ?? {})) {
    const to = typeof spec === 'string' ? spec : spec?.to
    if (oldName.startsWith('$') || typeof to !== 'string' || env[oldName] === undefined || !Object.prototype.hasOwnProperty.call(REMOVED_ENV, to)) continue
    once(`WARNING: ${oldName} (old name of ${to}) was removed and is ignored: ${REMOVED_ENV[to]}`)
  }
  for (const line of renamedEnvWarnings(env)) once(line)
  // The child processes then see both names: they read the new one and do not warn a second time.
  applyRenamedEnv(env)
  for (const line of removedEnvWarnings(env)) once(line)
  for (const line of deprecatedEnvWarnings(env)) once(line)
  for (const line of childEnvLegacyWarnings(env)) once(line)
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
  MCMATE_PERMISSION_WINDOW_LEGACY: 'a permission or an item is given only for the person\'s own request in the running turn, at most 5 minutes old',
  MCAI_PERMISSION_WINDOW_LEGACY: 'plugin mode: grant_permission needs the granter\'s own request on Discord, voice or a chat channel in the last 5 minutes',
  MCMATE_GAME_GRANT_WINDOW: 'in-game chat never opens the window for grant_permission or giving items',
  MCMATE_LOCKS_LEGACY_SHAPES: 'the locks read every run_skill form the server accepts',
  MCMATE_COMPOSITE_LOCKED_STEPS: 'a composite skill may not hold a step a lock decides on',
  MCMATE_GUEST_TOOLS_LEGACY: 'a guest\'s turn may use the chat tools only',
  MCMATE_ROLE_GATE_ADVISOR: 'the advisor and research permissions of the role table apply',
  MCMATE_APPROVAL_PLAN_BIND: 'an approval message is bound to the current advisor plan',
  MCMATE_EVENT_NO_KEY: 'POST /event and POST /shutdown always need the local event key',
  MCMATE_SAY_REQUIRE_KEY: 'the bridge accepts POST /say only with the local event key',
  MCMATE_START_FULL_ENV: 'mcmate start gives the supervisor only the keys of the providers a role uses',
  MCMATE_BRIDGE_FULL_ENV: 'the voice bridge gets only the tokens of the open channels and the keys of the selected voice provider',
  MCMATE_HUB_FULL_ENV: 'the plugin-mode event hub gets only the advisor provider\'s key',
  MCMATE_MCP_ENV_LEGACY: 'the MCP server gets only its own settings and the local event keys',
  MCMATE_TTS_FULL_ENV: 'the local speech process gets only Python and model cache variables',
  MCMATE_SERVICE_HOOK_FULL_ENV: 'the plugin service hook never passes the harness\'s API keys',
  MCMATE_CHILD_HOST_ENV: 'host markers and provider or login switches are never passed to the Claude child process',
})

/** One warning line per removed switch that is set in `env`. */
export function removedEnvWarnings(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(REMOVED_ENV).filter((n) => env[n] !== undefined).map((n) => `WARNING: ${n} was removed and is ignored: ${REMOVED_ENV[n]}`)
}

/**
 * Görev 31 (second slice): switches that only loosen a protection or bring back an older rule. They still work in this
 * release; start prints one "deprecated" warning line per name that is set. They are removed in the next release
 * (name -> what applies without the switch). Keep this list identical in both copies and in docs/flags.md (rows that
 * carry the "Deprecated" note).
 */
export const DEPRECATED_ENV: Readonly<Record<string, string>> = Object.freeze({
  MCAI_CHAT_SAFETY_LEGACY: 'coordinates in game chat stay blocked in both modes unless privacy.coordinates.gameChat allows them',
  MCAI_GRIEF_ESYA: 'on the strict server profile lava, fire and explosives are never used or placed',
  MCAI_SERVER_LOGIN_CHAT_LEGACY: 'only lines from the server make the bot send its /login or /register command',
  MCMATE_ADVISOR_ROLE_FALLBACK: 'an advisor role that cannot be resolved makes no advisor call',
  MCMATE_BUDGET_BOOK_ESTIMATE: 'a turn that ends without a result has its estimated cost written to the spend ledger',
  MCMATE_BUDGET_CHECK_FAIL_OPEN: 'a budget check that fails cuts the turn and pauses paid turns',
  MCMATE_BUDGET_MIDTURN: 'the daily and monthly budgets are also checked while a turn runs',
  MCMATE_GATEWAY_BUDGET_GATE: 'the translation gateway checks the budgets before each call',
  MCMATE_GROUP_VOICE_ANYONE: 'in a group chat only voice notes from people in the settings are transcribed',
  MCMATE_HARNESS_HOOK_THROW: 'a permission hook that fails always refuses the tool call',
  MCMATE_HOURLY_MIDTURN: 'the hourly player limit is also checked while a turn runs',
  MCMATE_IDENTITY_TRAP: 'the wrong-login trap is always on',
  MCMATE_KEEP_NEWLINES: 'line breaks in chat-channel messages are always turned into spaces',
  MCMATE_LEDGER_LOCK: 'the spend ledger is always written under a lock file',
  MCMATE_MS_CACHE_LEGACY: 'the Microsoft sign-in cache is read from the folder that mcmate login writes',
  MCMATE_NOTIFY_UNVERIFIED_FRIEND: 'an in-game message counts as a friend\'s only when the sender\'s identity is verified',
  MCMATE_OWNER_DM_CAPS_CHECK: 'the owner\'s text with amounts goes only to a bridge that reports private messages',
  MCMATE_PLAY_HOURS_INVALID_OPEN: 'an unreadable playHours value closes the gate',
  MCMATE_PLUGIN_BUDGET_LEGACY: 'plugin mode: passive calls are counted apart from the hourly tool-call limit',
  MCMATE_PROTECT_MOVE_LEGACY: 'in a safe zone digging, placing and interacting are refused, walking and looking are allowed',
  MCMATE_REPLY_FALLBACK_DISCORD: 'an answer to a chat-channel request never falls back to Discord',
  MCMATE_REQUIRE_GAME_NAME: 'a Microsoft account on a remote server needs a known in-game name to start',
  MCMATE_RESEARCH_DNS_FAIL_OPEN: 'the researcher\'s web fetch is refused when the host name cannot be resolved',
  MCMATE_SESSION_CONTEXT_CHECK: 'a saved player session resumes only in the context it was created in',
  MCMATE_TELEGRAM_CAPTURE_NO_CODE: 'owner capture links only the account that sends the one-time code',
  MCMATE_TTS_ACCEPT_ANY: 'the bridge sends text only to a text-to-speech service that identifies itself as mcmate\'s',
  MCMATE_VOICE_BUDGET_RESERVE: 'the cost of a cloud voice call is reserved before the call',
  MCMATE_VOICE_CLOUD_FOLLOW_REDIRECTS: 'a cloud voice request does not follow a redirect',
  MCMATE_WINDOW_EXTEND: 'speech inside the wake window does not extend it',
})

/** One warning line per deprecated switch that is set in `env` (the switch still works in this release). */
export function deprecatedEnvWarnings(env: NodeJS.ProcessEnv): string[] {
  return Object.keys(DEPRECATED_ENV).filter((n) => env[n] !== undefined).map((n) => `WARNING: ${n} is deprecated and will be removed in the next release: ${DEPRECATED_ENV[n]}`)
}

/** MCMATE_CHILD_ENV_LEGACY=1 stays (the one way out of the per-role filter of child processes) but is never silent. */
export function childEnvLegacyWarnings(env: NodeJS.ProcessEnv): string[] {
  return env.MCMATE_CHILD_ENV_LEGACY === '1' ? ['WARNING: MCMATE_CHILD_ENV_LEGACY=1 is set: every child process inherits the whole environment, API keys and tokens included. Use it to find out whether the filter causes a problem, then unset it'] : []
}

/**
 * Görev 31: environment names that were renamed to English (old name -> new name). Every reader takes the new name
 * first and the old one as a fallback for this release; the launchers that hand a value to a child process write
 * both names (another copy of a plugin, hub or bridge may be one release older). Start prints one warning line per
 * old name that is set while its new name is not (so a value mcmate wrote itself under both names stays silent).
 * Keep this list identical in both copies and in docs/flags.md "Renamed".
 */
export const RENAMED_ENV: Readonly<Record<string, string>> = Object.freeze({
  MCAI_OLAY_ANAHTARI: 'MCMATE_EVENT_KEY',
  MCAI_IPTAL_ANAHTARI: 'MCMATE_CANCEL_KEY',
  MCAI_OLAY_URL: 'MCMATE_EVENT_URL',
  MCAI_LOG_DIR: 'MCMATE_LOG_DIR',
  MCAI_STATE_FILE: 'MCMATE_STATE_FILE',
  MCAI_OTURUM_ETIKETI: 'MCMATE_SESSION_LABEL',
  MCAI_GERCEK_IZIN: 'MCMATE_REAL_SERVER_PERMIT',
  MCAI_BAGLANTI_KILIDI: 'MCMATE_CONNECTION_LOCK',
  MCAI_GUVENLI_CIKIS: 'MCMATE_SAFE_QUIT',
  MCAI_GUVENLI_CIKIS_KAPANIS_SN: 'MCMATE_SAFE_QUIT_CLOSE_SEC',
  MCAI_SAVAS_ETIKETI_SN: 'MCMATE_COMBAT_TAG_SEC',
  MCAI_KENDI_CIKIS: 'MCMATE_SELF_QUIT',
  MCAI_KENDI_CIKIS_BUTCE: 'MCMATE_SELF_QUIT_BUDGET',
  MCAI_KENDI_CIKIS_PENCERE_SN: 'MCMATE_SELF_QUIT_WINDOW_SEC',
  MCAI_KENDI_CIKIS_KRITIK: 'MCMATE_SELF_QUIT_CRITICAL',
  MCAI_KENDI_CIKIS_BEKLE_SN: 'MCMATE_SELF_QUIT_WAIT_SEC',
  MCAI_SETBACK_OLAY: 'MCMATE_SETBACK_EVENT',
  MCAI_SETBACK_BEKCI: 'MCMATE_SETBACK_GUARD',
  MCAI_SETBACK_YOKLAMA: 'MCMATE_SETBACK_POLL',
  MCAI_SETBACK_SU_CIKIS: 'MCMATE_SETBACK_WATER_EXIT',
  MCAI_SETBACK_SU_REFLEKS_ESKI: 'MCMATE_SETBACK_WATER_REFLEX_LEGACY',
  MCAI_SESSIZLIK_SU_DELME: 'MCMATE_LOGIN_QUIET_WATER_ESCAPE',
  MCAI_LOOK_DEBUG_HALKA: 'MCMATE_LOOK_DEBUG_RING',
  MCAI_LOOK_DEBUG_SENKRON: 'MCMATE_LOOK_DEBUG_SYNC',
  MCAI_YEMEK_PISIR: 'MCMATE_FOOD_COOK',
  MCAI_YEMEK_ESKI: 'MCMATE_FOOD_LEGACY',
  MCAI_SPIDER_ESIK_ESKI: 'MCMATE_SPIDER_THRESHOLD_LEGACY',
  MCAI_SOHBET_BASTIRMA_ESKI: 'MCMATE_CHAT_SUPPRESS_LEGACY',
})

/** One warning line per renamed name that is set under its old name only. */
export function renamedEnvWarnings(env: NodeJS.ProcessEnv): string[] {
  return Object.entries(RENAMED_ENV).filter(([o, n]) => env[o] !== undefined && env[n] === undefined).map(([o, n]) => `WARNING: ${o} was renamed to ${n}; the old name works until the next release`)
}

/** Copies each renamed name set under its old name only to its new name (the old one stays). Returns the copied [old, new] pairs. */
export function applyRenamedEnv(env: NodeJS.ProcessEnv): Array<[string, string]> {
  const copied = Object.entries(RENAMED_ENV).filter(([o, n]) => env[o] !== undefined && env[n] === undefined)
  for (const [o, n] of copied) env[n] = env[o]
  return copied
}
