// Görev 20 (A12/C08/C09/C10): one pure mapping from settings to the MCP environment for BOTH modes (standalone
// supervisor: supervisor/setup.ts mcpEnv; plugin mode: tools/mcmate/mcp-launch.mjs), plus the table of every schema
// field and whether each mode applies it. A field a mode does not apply yet warns at start when it is set to a
// non-default value (test: g20-settings-contract.test.ts walks the schema and requires every leaf in the table).
// Input may be a parsed Settings object or the raw config.json (plugin mode reads the file as-is): every read is defensive.
import { defaultSettings } from './schema.js'

export type SettingsMode = 'standalone' | 'plugin'
/** applied: the mode reads it; unapplied: warns when set; n/a: meaningless in that mode (no warning). */
export type FieldStatus = 'applied' | 'unapplied' | 'n/a'

const A = 'applied' as const
const U = 'unapplied' as const
const NA = 'n/a' as const
const both = (note?: string) => ({ standalone: A, plugin: A, ...(note ? { note } : {}) })

/**
 * Every leaf of SettingsSchema (arrays and records count as one leaf). Keep in sync with schema.ts; the contract test
 * fails when a field is missing here or an entry no longer exists in the schema.
 */
export const SETTINGS_FIELDS: Readonly<Record<string, { standalone: FieldStatus; plugin: FieldStatus; note?: string }>> = Object.freeze({
  $schema: { standalone: NA, plugin: NA },
  version: both(),
  language: both(),
  botName: both(),
  'owner.minecraftName': both(),
  'owner.displayName': both(),
  'owner.forbiddenAccounts': both(),
  people: both(),
  // Release fix 26 (B6): these rows said "unapplied" while the code applied them, so a configured value printed a false
  // "setting not applied" warning. guests: access.ts guestPolicy + supervisor/events.ts (message gate) and
  // permissions.ts (guest tool limits). grant.*: MCMATE_GRANT_LIMITS (supervisor/setup.ts, tools/mcmate/mcp-launch.mjs).
  'permissions.guests': { standalone: A, plugin: U, note: 'plugin mode has no supervisor message gate; the host harness decides who may talk to the bot' },
  'permissions.roles': { standalone: A, plugin: U, note: 'plugin mode applies only the grantAccess row (mcmate mcp passes its holders as MCMATE_GRANT_LIMITS "granters"); the other rows are not applied' },
  'permissions.grant.defaultMinutes': both('MCMATE_GRANT_LIMITS: the MCP only narrows its built-in limits'),
  'permissions.grant.maxMinutes': both('MCMATE_GRANT_LIMITS: the MCP only narrows its built-in limits'),
  'permissions.grant.maxLongMinutes': both('MCMATE_GRANT_LIMITS: the MCP only narrows its built-in limits'),
  'permissions.grant.maxRadius': both('MCMATE_GRANT_LIMITS: the MCP only narrows its built-in limits'),
  // server.*: connection plan (settings/connection.ts). Private layout: profile only unless MCMATE_SETTINGS_SERVER=1.
  'server.host': both(),
  'server.port': both(),
  'server.version': both(),
  'server.auth': both(),
  'server.profile': both(),
  'server.username': both(),
  'server.microsoftLogin.method': both(),
  'server.microsoftLogin.cacheDir': both(),
  'server.loginPlugin.kind': { standalone: U, plugin: U, note: 'the MCP reads the login password only from SERVER_LOGIN_PASSWORD_FILE in the profile' },
  'server.loginPlugin.passwordEnv': { standalone: U, plugin: U, note: 'the MCP reads the login password only from SERVER_LOGIN_PASSWORD_FILE in the profile' },
  'server.ownerPermission.confirmed': both(),
  'server.ownerPermission.confirmedAt': both(),
  'server.ownerPermission.host': both(),
  'server.ownerPermission.port': both(),
  providers: both(),
  'roles.player': { standalone: A, plugin: NA },
  'roles.advisor': both(),
  'roles.researcher': both(),
  'roles.summarizer': both(),
  'session.fallbackModel': { standalone: A, plugin: NA },
  'session.subagentModel': { standalone: A, plugin: NA },
  'session.autoCompactWindow': { standalone: A, plugin: NA },
  'session.resume': { standalone: A, plugin: NA, note: 'plugin mode: the host harness owns the session' },
  'session.resumeMaxTranscriptMb': { standalone: A, plugin: NA, note: 'plugin mode: the host harness owns the session' },
  'session.maxTurnsPerQuery': { standalone: A, plugin: NA, note: 'plugin mode: the host harness owns the turn loop' },
  'session.promptCache1h': { standalone: A, plugin: NA, note: 'plugin mode: the host harness owns the prompt cache' },
  'session.pace.urgentPreempt': { standalone: A, plugin: NA },
  'session.pace.maxToolsPerTurn': { standalone: A, plugin: NA },
  'session.pace.maxTurnSec': { standalone: A, plugin: NA },
  'session.pace.advisorTimeoutSec': { standalone: A, plugin: NA },
  'advisor.enabled': both(),
  'advisor.budgetPerHour': both(),
  'advisor.maxUsdPerHour': both(),
  'advisor.minIntervalSec': both(),
  'advisor.timeoutSec': both(),
  'advisor.periodicMin': { standalone: A, plugin: NA },
  'advisor.recentTurns': { standalone: A, plugin: NA },
  'advisor.planTtlMin': { standalone: A, plugin: NA },
  'advisor.stuckMin': { standalone: A, plugin: NA },
  'advisor.research.enabled': { standalone: A, plugin: NA, note: 'plugin mode researches with the host tools' },
  'advisor.research.timeoutSec': { standalone: A, plugin: NA, note: 'plugin mode researches with the host tools' },
  'advisor.research.maxTurns': { standalone: A, plugin: NA, note: 'plugin mode researches with the host tools' },
  // Görev 21 EK 2/3: claude-agent advisor query() options (outputFormat, maxBudgetUsd). Plugin ask_advisor runs in the MCP.
  'advisor.structuredOutput': { standalone: A, plugin: U, note: 'plugin ask_advisor does not use the SDK outputFormat' },
  'advisor.maxUsdPerCall': both('plugin ask_advisor: per-call ceiling and reserve until the call settles (MCMATE_PLUGIN_ADVISOR_RESERVE=0 turns it off)'),
  'advisor.research.maxUsdPerCall': { standalone: A, plugin: NA, note: 'plugin mode researches with the host tools' },
  'budgets.player.maxCallsPerHour': both('plugin: MCP tool calls per hour (the harness counts model calls itself)'),
  'budgets.player.maxUsdPerHour': { standalone: A, plugin: U, note: 'the harness pays for the player model; mcmate cannot see its cost' },
  'budgets.human.maxCallsPerHour': { standalone: A, plugin: U, note: 'plugin mode has one tool-call limit' },
  'budgets.human.maxUsdPerHour': { standalone: A, plugin: U, note: 'the harness pays for the player model; mcmate cannot see its cost' },
  'budgets.dailyUsd': { standalone: A, plugin: U, note: 'plugin: only the advisor spend is recorded and limited; the harness pays for the player model and mcmate cannot see its cost' },
  'budgets.monthlyUsd': { standalone: A, plugin: U, note: 'plugin: only the advisor spend is recorded and limited; the harness pays for the player model and mcmate cannot see its cost' },
  'budgets.onLimit': { standalone: A, plugin: U, note: 'no spend ledger in plugin mode' },
  'autonomy.enabled': both(),
  'autonomy.idleSec': both(),
  'autonomy.goals': both(),
  safeZones: both('PROTECTED_CENTERS: the MCP refuses actions targeting the zone on every profile; with its protection on (public_strict or PROTECTION=1) also block edits. MCMATE_SAFE_ZONES=0 ignores them'),
  playHours: both('plugin mode: the MCP action gate reads MCMATE_PLAY_HOURS (mcp-launch.mjs); MCMATE_RUNTIME_POLICY=0 turns it off'),
  'memory.notesDir': both(),
  'memory.localNotesDir': both(),
  'memory.maxNoteBytes': both(),
  'hooks.onSessionEnd.command': { standalone: A, plugin: NA },
  'hooks.onSessionEnd.args': { standalone: A, plugin: NA },
  'hooks.onSessionEnd.cwd': { standalone: A, plugin: NA },
  'hooks.onSessionEnd.timeoutSec': { standalone: A, plugin: NA },
  'eventApi.host': both(),
  'eventApi.port': both(),
  'logging.level': { standalone: A, plugin: U, note: 'plugin mode has no supervisor log' },
  'logging.retentionDays': { standalone: U, plugin: U, note: 'logs are not deleted automatically; use `mcmate logs --delete --days N`' },
  'privacy.persistModelTranscripts': { standalone: A, plugin: U, note: 'the harness keeps its own transcripts' },
  'privacy.coordinates.gameChat': both('MCMATE_COORDS_GAME_CHAT; the public_strict profile always blocks coordinates'),
  'privacy.coordinates.discord': both('voice bridge (the Discord writer in both modes; the supervisor also refuses a Discord MCP send_message with coordinates, standalone channels.discord.mcpTools): false masks coordinates in every Discord text, private message and speech, and the quick "where are you" answer declines; read when the bridge starts'),
  notifications: { standalone: U, plugin: U, note: 'notification settings are not implemented yet' },
  'voice.language': both('voice bridge: cloud speech language defaults and the fixed feedback phrases; falls back to `language`'),
  'voice.wakeWords': both(),
  'voice.secondaryWakeWords': both(),
  'voice.stt.model': { standalone: U, plugin: U, note: 'the voice bridge uses its built-in speech-to-text model' },
  'voice.stt.hints': both(),
  'voice.stt.corrections': { standalone: U, plugin: U, note: 'the voice bridge always applies its corrections' },
  'voice.tts.engine': { standalone: U, plugin: U, note: 'the voice bridge uses its built-in text-to-speech' },
  'voice.tts.url': { standalone: U, plugin: U, note: 'the voice bridge uses its built-in text-to-speech' },
  // Task 22 C: the voice bridge reads these straight from the settings file (ses/src/settings.js)
  'voice.provider': both(),
  'voice.idleUnloadMin': both(),
  'voice.wake.mode': both(),
  'voice.wake.model': both(),
  'voice.wake.threshold': both(),
  'voice.wake.score': both(),
  'voice.cloud.acceptFreeTierDataUse': both(),
  'voice.cloud.sttModel': both(),
  'voice.cloud.ttsVoice': both(),
  'voice.cloud.ttsLanguageCode': both(),
  'voice.cloud.languageCode': both(),
  'voice.cloud.elevenlabsVoiceId': both(),
  'voice.cloud.elevenlabsSttModel': both(),
  'voice.cloud.elevenlabsTtsModel': both(),
  'voice.cloud.elevenlabsOutputFormat': both(),
  'voice.cloud.timeouts.sttMs': both(),
  'voice.cloud.timeouts.ttsMs': both(),
  'voice.cloud.pricing.elevenlabsSttUsdPerHour': both(),
  'voice.cloud.pricing.elevenlabsTtsUsdPer1kChars': both(),
  'voice.cloud.pricing.googleTtsFreeCharsPerMonth': both(),
  'voice.cloud.pricing.googleTtsUsdPerMillionChars': both(),
  'voice.cloud.pricing.geminiAudioUsdPerMillionTokens': both(),
  'voice.cloud.pricing.geminiAudioTokensPerSecond': both(),
  'voice.cloud.endpoints.gemini': both(),
  'voice.cloud.endpoints.googleTts': both(),
  'voice.cloud.endpoints.elevenlabs': both(),
  'budgets.voiceUsd': both(),
  'voice.bridge.url': both(),
  'voice.bridge.timeoutMs': both(),
  'channels.discord.guildId': both(),
  'channels.discord.voiceChannelId': both(),
  'channels.discord.textChannelId': both(),
  'channels.discord.mcpTools': { standalone: A, plugin: U, note: 'plugin mode has no Discord MCP server' },
  'channels.discord.enabled': both(),
  'channels.telegram.enabled': both(),
  'channels.telegram.tokenEnv': both(),
  'channels.telegram.allowedUsers': both(),
  'channels.telegram.groups': both(),
  'channels.telegram.ownerCapture': both(),
  'channels.web.enabled': both(),
  'channels.web.host': both(),
  'channels.web.port': both(),
  persona: { standalone: U, plugin: A, note: 'standalone mode does not add the persona to the player prompt yet' },
  plugins: { standalone: U, plugin: U, note: 'external plugins are not loaded' },
})

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)

/** Value at a dotted path (undefined when any step is missing). */
export function valueAt(o: unknown, dotted: string): unknown {
  let cur: unknown = o
  for (const k of dotted.split('.')) {
    if (!isObj(cur)) return undefined
    cur = cur[k]
  }
  return cur
}

let DEFAULTS: unknown
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
const emptyish = (v: unknown) => v === undefined || v === null || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0)

/**
 * Fields set to a non-default value that `mode` does not apply. Returns `{ field, note }` items for a start-up
 * warning (empty when nothing configured is ignored).
 */
export function unappliedSettings(cfg: unknown, mode: SettingsMode): { field: string; note: string }[] {
  DEFAULTS ??= defaultSettings()
  const out: { field: string; note: string }[] = []
  for (const [field, st] of Object.entries(SETTINGS_FIELDS)) {
    if (st[mode] !== U) continue
    const v = valueAt(cfg, field)
    if (emptyish(v)) continue
    if (same(v, valueAt(DEFAULTS, field))) continue
    out.push({ field, note: st.note ?? 'not applied' })
  }
  return out
}

// ------------------------------------------------------------------------------------------------ MCP env

const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const fmt = (n: number) => String(Math.round(n * 100) / 100)
/** Build height range used for safe zones without `y` (a column of spheres covers the whole height). */
export const SAFE_ZONE_MIN_Y = -64
export const SAFE_ZONE_MAX_Y = 320

/**
 * safeZones[] → PROTECTED_CENTERS ("x,y,z,radius[,dimension];..."; minecraft-agent-mcp server-profile.ts). The MCP
 * measures a sphere around each centre. A zone without `y` means "all heights" (cylinder): it becomes a column of
 * spheres every `step` blocks whose radius sqrt(r² + (step/2)²) covers the full cylinder radius r (slightly more,
 * never less). `name` is informational and not passed. Invalid zones are skipped. '' when there are none.
 */
export function safeZonesToProtectedCenters(zones: unknown): string {
  if (!Array.isArray(zones)) return ''
  const out: string[] = []
  for (const z of zones) {
    if (!isObj(z)) continue
    const x = num(z.x), zz = num(z.z), r = num(z.radius), y = num(z.y)
    if (x === undefined || zz === undefined || r === undefined || r <= 0) continue
    const dim = typeof z.dimension === 'string' && z.dimension.trim() ? `,${z.dimension.trim().replace(/^minecraft:/, '')}` : ''
    if (y !== undefined) {
      out.push(`${fmt(x)},${fmt(y)},${fmt(zz)},${fmt(r)}${dim}`)
      continue
    }
    const step = Math.max(r, 4)
    const rr = Math.sqrt(r * r + (step / 2) ** 2)
    for (let yy = SAFE_ZONE_MIN_Y; yy <= SAFE_ZONE_MAX_Y + step; yy += step) out.push(`${fmt(x)},${fmt(yy)},${fmt(zz)},${fmt(rr)}${dim}`)
  }
  return out.join(';')
}

/** Joins PROTECTED_CENTERS values: the profile's own entries are kept, settings entries are added (never shrinks). */
export function mergeProtectedCenters(...parts: (string | undefined)[]): string {
  return parts.map((p) => p?.trim()).filter(Boolean).join(';')
}

/** Schema default of privacy.coordinates.gameChat (schema.ts; a test keeps the two equal). */
export const COORDS_GAME_CHAT_DEFAULT = false

/**
 * Settings → environment for the MCP process. Standalone and plugin mode both call this; the caller merges
 * PROTECTED_CENTERS with the profile's value (mergeProtectedCenters) and keeps explicit harness env values.
 * - PROTECTED_CENTERS: safeZones (old behaviour, zones ignored: MCMATE_SAFE_ZONES=0);
 * - MCMATE_COORDS_GAME_CHAT: privacy.coordinates.gameChat ('1' allowed / '0' not); the public_strict profile always blocks.
 *   Release fix 26: always written. Plugin mode passes the raw config file, so a file without the key used to leave the
 *   variable unset while the supervisor (parsed settings) sent the schema default; now both modes send the same
 *   default. A non-boolean value counts as the default (blocked). MCAI_CHAT_SAFETY_LEGACY=1 keeps the old output
 *   (nothing written for a missing key), so the MCP's own legacy switch still sees an unset variable;
 * - plugin only: MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR from budgets.player.maxCallsPerHour, MCMATE_PLAY_HOURS (JSON).
 */
export function settingsMcpEnv(cfg: unknown, mode: SettingsMode, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {}
  const pc = env.MCMATE_SAFE_ZONES === '0' ? '' : safeZonesToProtectedCenters(valueAt(cfg, 'safeZones'))
  if (pc) out.PROTECTED_CENTERS = pc
  const gc = valueAt(cfg, 'privacy.coordinates.gameChat')
  if (typeof gc === 'boolean') out.MCMATE_COORDS_GAME_CHAT = gc ? '1' : '0'
  else if (env.MCAI_CHAT_SAFETY_LEGACY !== '1') out.MCMATE_COORDS_GAME_CHAT = COORDS_GAME_CHAT_DEFAULT ? '1' : '0'
  // Görev 31 (M3): game event text of the MCP follows `language` in both modes (schema default `en`).
  const lang = valueAt(cfg, 'language')
  out.MCMATE_LANGUAGE = typeof lang === 'string' && lang.trim() ? lang.trim() : 'en'
  // Görev 36: the names the bot answers to (botName + voice wake words) are a mention in game chat ("Mate dur"); the
  // MCP knew only the account name. A name with a comma cannot travel in the comma list and is left out.
  const wake = valueAt(cfg, 'voice.wakeWords')
  const names = [valueAt(cfg, 'botName'), ...(Array.isArray(wake) ? wake : [])]
    .filter((n): n is string => typeof n === 'string')
    .map((n) => n.trim())
    .filter((n) => n && !n.includes(','))
  if (names.length) out.MCMATE_BOT_NAMES = [...new Map(names.map((n) => [n.toLowerCase(), n])).values()].join(',')
  if (mode === 'plugin') {
    const calls = num(valueAt(cfg, 'budgets.player.maxCallsPerHour'))
    if (calls !== undefined && Number.isInteger(calls) && calls > 0) out.MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR = String(calls)
    const ph = valueAt(cfg, 'playHours')
    if (Array.isArray(ph) && ph.length) out.MCMATE_PLAY_HOURS = JSON.stringify(ph)
  }
  return out
}
