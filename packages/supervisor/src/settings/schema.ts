// config.json `version: 1` (TASARIM §4, §5.0, §10, §15). English keys only; secrets are never stored here
// (only the NAME of the environment variable that holds a key). Defaults contain no personal data.
// Only the P1 customization items (§10) and the fields the supervisor reads today have real fields; the rest
// are optional pass-through sections that later steps fill in.
import { z } from 'zod'
import { assertAllowedEndpoint } from '../provider/presets.js'

export const SETTINGS_VERSION = 1

const mcName = z.string().trim().regex(/^[A-Za-z0-9_]{3,16}$/, 'Minecraft name (3-16 letters, digits or _)')
const discordId = z.string().regex(/^\d{15,22}$/, 'Discord ID (15-22 digits)')
const envName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/, 'environment variable NAME (never the key itself)')
const nonEmpty = z.string().trim().min(1)
const port = z.number().int().min(1).max(65535)
const effort = z.enum(['low', 'medium', 'high', 'xhigh', 'max'])
const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'time as HH:MM')

export const PERSON_ROLES = ['owner', 'friend', 'trusted', 'guest'] as const
export type PersonRole = (typeof PERSON_ROLES)[number]
/** Permission names for `permissions.roles.<role>[]` and `people[].permissions[]` (§10 P1 #1). */
export const PERMISSIONS = ['command', 'stop', 'give', 'grantAccess', 'gui', 'quit', 'advisor', 'research', 'manage'] as const
export type Permission = (typeof PERMISSIONS)[number]

/** Adapter ids (= provider/types.ts AdapterId). */
export const ADAPTERS = ['claude-agent', 'openai-compatible', 'fake', 'cli-subprocess', 'chatgpt-login', 'copilot-login', 'opencode-serve', 'codex-app-server'] as const

/** `providers.<id>`: same fields as provider/types.ts ProviderConfig plus install-local extras. */
export const ProviderSettingsSchema = z
  .object({
    kind: z.enum(['anthropic', 'openai', 'openrouter', 'gemini', 'ollama', 'custom']),
    adapter: z.enum(ADAPTERS),
    auth: z.enum(['claude-login', 'api-key']).optional(),
    apiKeyEnv: envName.optional(),
    baseUrl: z.url().optional(),
    /** Preset id: presets/providers/<id>.json (openai-compatible) or presets/cli/<id>.json (cli-subprocess). */
    preset: nonEmpty.optional(),
    /** openai-compatible: model list URL when it is not `{baseUrl}/models`. */
    modelsUrl: z.url().optional(),
    schemaDialect: z.enum(['openai', 'gemini']).optional(),
    /** 'unknown' = flat-rate subscription: only call limits apply. */
    costMode: z.enum(['auto', 'unknown']).optional(),
    /** Subscription-login opt-in (TASARIM §20.B). Required for claude-login, chatgpt-login and copilot-login. */
    subscriptionLogin: z.object({ acceptedRisk: z.boolean(), acceptedAt: nonEmpty.optional() }).strict().optional(),
    /** chatgpt-login / copilot-login: login endpoint overrides (auth: OAuth issuer or GitHub base; exchange: Copilot token URL). */
    loginUrls: z.object({ auth: z.url().optional(), exchange: z.url().optional() }).strict().optional(),
    /** copilot-login: 'responses' for models that only accept the Responses API (default 'chat'). */
    wire: z.enum(['chat', 'responses']).optional(),
    /** cli-subprocess only: overrides merged over the CLI preset. */
    cli: z
      .object({ command: nonEmpty.optional(), args: z.array(z.string()).optional(), timeoutSec: z.number().int().min(1).max(3600).optional() })
      .strict()
      .optional(),
    /** opencode-serve / codex-app-server only: harness binary (path or command on PATH) and start options. */
    harness: z
      .object({ command: nonEmpty.optional(), args: z.array(z.string()).optional(), startupTimeoutSec: z.number().int().min(5).max(600).optional() })
      .strict()
      .optional(),
    /** claude-agent + claude-login only: the OS profile whose Claude login is used (default: current user's home). */
    claudeProfileDir: nonEmpty.optional(),
  })
  .loose()
  // Görev 20 A6: forbidden endpoints (Antigravity internal hosts) are refused at load time, not only at runtime.
  .superRefine((p, ctx) => {
    for (const k of ['baseUrl', 'modelsUrl'] as const) {
      const v = p[k]
      if (typeof v !== 'string') continue
      try {
        assertAllowedEndpoint(v, k)
      } catch (e) {
        ctx.addIssue({ code: 'custom', path: [k], message: (e as Error).message })
      }
    }
  })

/** `roles.<role>`: same fields as provider/types.ts RoleConfig. */
export const RoleSettingsSchema = z
  .object({ provider: nonEmpty, model: nonEmpty, effort: effort.optional(), autoUpgrade: z.boolean().optional() })
  .strict()

export const PersonSchema = z
  .object({
    minecraftName: mcName,
    displayName: nonEmpty.optional(),
    discordId: discordId.optional(),
    /** Spellings speech-to-text produces for this name; corrected to `minecraftName` (voice bridge). */
    sttAliases: z.array(nonEmpty).default([]),
    role: z.enum(PERSON_ROLES).default('friend'),
    /** Extra permissions on top of `permissions.roles.<role>`. */
    permissions: z.array(z.enum(PERMISSIONS)).default([]),
    /** Chat channel identities, exact match only: `{ telegram: "123456789", web: "panel" }` (channel id → user id). */
    identities: z.record(z.string().regex(/^[a-z][a-z0-9_-]{1,23}$/), z.string().trim().min(1).max(128).regex(/^\S+$/)).optional(),
  })
  .strict()

const OwnerSchema = z
  .object({
    minecraftName: mcName.optional(),
    displayName: nonEmpty.optional(),
    /** Accounts the bot must never log in as. The owner's own account is always added. Can only grow. */
    forbiddenAccounts: z.array(mcName).default([]),
  })
  .strict()

const PermissionsSchema = z
  .object({
    guests: z.enum(['ignore', 'chat', 'basic']).default('chat'),
    roles: z.partialRecord(z.enum(PERSON_ROLES), z.array(z.enum(PERMISSIONS))).optional(),
    grant: z
      .object({
        defaultMinutes: z.number().int().min(1).optional(),
        maxMinutes: z.number().int().min(1).optional(),
        maxLongMinutes: z.number().int().min(1).optional(),
        maxRadius: z.number().int().min(1).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

const ServerSchema = z
  .object({
    host: nonEmpty.default('127.0.0.1'),
    port: port.optional(),
    /** Minecraft version; empty = detect on connect. */
    version: nonEmpty.optional(),
    auth: z.enum(['offline', 'microsoft']).default('offline'),
    /** Server rules profile: `local` (loose), `public_strict` (anti-cheat/economy), `auto`. */
    profile: z.enum(['local', 'public_strict', 'auto']).default('auto'),
    /** Offline-mode user name (microsoft accounts learn the name at login). */
    username: mcName.optional(),
    /** Microsoft login: one-time device code + persistent token cache (folder relative to the install root). */
    microsoftLogin: z
      .object({ method: z.enum(['device-code']).default('device-code'), cacheDir: nonEmpty.optional() })
      .strict()
      .optional(),
    /** Login plugin on the server (AuthMe and similar): only the NAME of the env var holding the bot's password. */
    loginPlugin: z.object({ kind: z.enum(['authme', 'other']).default('authme'), passwordEnv: envName }).strict().optional(),
    /**
     * The user confirmed they have the server owner's permission to run a bot there (setup wizard, timestamped), for
     * host + port (Görev 40: settings/connection.ts ownerPermissionStatus is the one rule that reads it).
     */
    ownerPermission: z.object({ confirmed: z.literal(true), confirmedAt: nonEmpty, host: nonEmpty.optional(), port: z.number().int().min(1).max(65535).optional() }).strict().optional(),
  })
  .strict()

const RolesSchema = z
  .object({
    player: RoleSettingsSchema.optional(),
    advisor: RoleSettingsSchema.optional(),
    researcher: RoleSettingsSchema.optional(),
    summarizer: RoleSettingsSchema.optional(),
  })
  .strict()

const SessionSchema = z
  .object({
    /** Model used by the SDK when the player model is overloaded (claude-agent). */
    fallbackModel: nonEmpty.optional(),
    /** Legacy builder sub-agent model (only used when the old sub-agent is switched on). */
    subagentModel: nonEmpty.optional(),
    /** Auto-compaction window in tokens (claude-agent). */
    autoCompactWindow: z.number().int().min(100_000).max(200_000).optional(),
    /** Görev 21: resume the saved player session after a restart (.runtime/player-session.json). Default on. */
    resume: z.boolean().optional(),
    /** Görev 21: do not resume when the session transcript is larger than this (MB; 0 = no limit). Default 8. */
    resumeMaxTranscriptMb: z.number().min(0).max(1024).optional(),
    /** Görev 21: 1-hour prompt cache for claude-agent player and advisor, only with `auth: api-key`. Default off. */
    promptCache1h: z.boolean().optional(),
    /** Release fix 26 (Y13): upper bound of model turns for one player query turn (claude-agent `maxTurns`, counted per turn). Unset: 200. 0: no limit. */
    maxTurnsPerQuery: z.number().int().min(0).max(2000).optional(),
    /** Görev 19: reaction speed of a non-Anthropic player (provider/pace.ts). Unset: provider preset, then defaults. */
    pace: z
      .object({
        urgentPreempt: z.boolean().optional(),
        maxToolsPerTurn: z.number().int().min(0).max(500).optional(),
        maxTurnSec: z.number().int().min(0).max(3600).optional(),
        advisorTimeoutSec: z.number().min(5).max(180).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

const AdvisorSchema = z
  .object({
    enabled: z.boolean().default(true),
    /** Max consultations in a rolling hour. */
    budgetPerHour: z.number().int().min(0).max(30).optional(),
    /** Plugin mode (ask_advisor): max advisor spend in a rolling hour (USD). Unset: only the call budget applies. */
    maxUsdPerHour: z.number().positive().optional(),
    /** Min seconds between two consultations. */
    minIntervalSec: z.number().min(0).max(3600).optional(),
    timeoutSec: z.number().min(5).max(180).optional(),
    periodicMin: z.number().min(5).max(240).optional(),
    planTtlMin: z.number().min(1).max(120).optional(),
    stuckMin: z.number().min(2).max(120).optional(),
    /** Görev 22 D: the player's last N turns summarised in the advisor prompt (0: off; default 6). */
    recentTurns: z.number().int().min(0).max(20).optional(),
    /** Görev 21: ask the fast plan through the SDK `outputFormat` (json_schema). Default off. */
    structuredOutput: z.boolean().optional(),
    /** Görev 21: SDK maxBudgetUsd for one fast consultation (USD; 0 = no cap). Default 0.10. */
    maxUsdPerCall: z.number().min(0).max(10).optional(),
    research: z
      .object({
        enabled: z.boolean().optional(),
        timeoutSec: z.number().min(30).max(300).optional(),
        maxTurns: z.number().int().min(2).max(40).optional(),
        /** Görev 21: SDK maxBudgetUsd for one research consultation (USD; 0 = no cap). Default 0.50. */
        maxUsdPerCall: z.number().min(0).max(20).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

const BudgetsSchema = z
  .object({
    player: z
      .object({
        /** Model API calls per hour (hard brake). */
        maxCallsPerHour: z.number().int().positive().default(400),
        maxUsdPerHour: z.number().positive().optional(),
      })
      .strict()
      .prefault({}),
    /** Higher ceiling that verified human requests may still use once the hourly limit is hit. */
    human: z
      .object({ maxCallsPerHour: z.number().int().positive().optional(), maxUsdPerHour: z.number().positive().optional() })
      .strict()
      .prefault({}),
    dailyUsd: z.number().positive().optional(),
    monthlyUsd: z.number().positive().optional(),
    /** Monthly cap (USD) for paid/cloud voice (voice.provider cloud-*); at the cap the voice bridge falls back to local. */
    voiceUsd: z.number().positive().optional(),
    onLimit: z.enum(['pause', 'stop']).optional(),
  })
  .strict()

const AutonomySchema = z
  .object({
    enabled: z.boolean().default(false),
    idleSec: z.number().int().min(5).max(3600).default(20),
    goals: z.array(nonEmpty).default([]),
  })
  .strict()

const SafeZoneSchema = z
  .object({
    x: z.number(),
    y: z.number().optional(),
    z: z.number(),
    radius: z.number().positive(),
    dimension: nonEmpty.optional(),
    name: nonEmpty.optional(),
  })
  .strict()

const PlayHoursSchema = z
  .object({ days: z.array(z.enum(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'])).optional(), from: hhmm, to: hhmm })
  .strict()

const MemorySchema = z
  .object({
    /** Bot notes folder (default <data>/notes). */
    notesDir: nonEmpty.optional(),
    /** Notes folder for local test profiles so test games do not touch the real notes. */
    localNotesDir: nonEmpty.optional(),
    maxNoteBytes: z.number().int().positive().default(65536),
  })
  .strict()

const CommandHookSchema = z
  .object({
    command: nonEmpty,
    args: z.array(z.string()).default([]),
    cwd: nonEmpty.optional(),
    timeoutSec: z.number().int().min(1).max(3600).default(120),
  })
  .strict()

/**
 * Release fix 26 (B9b): a cloud voice endpoint carries the API key in a request header and the speech itself, so it
 * must be https. Plain http is accepted only for loopback (local test servers and proxies) and credentials inside the
 * URL are refused. Same rule as the voice bridge (voice-providers/http.js); the bridge reads the raw file, so without
 * this check a config the bridge refuses still passed `mcmate doctor` and the supervisor's load.
 * Returns null when the URL is acceptable, otherwise a short reason (the URL is not echoed: it may hold credentials).
 * Old behaviour (any http URL): MCMATE_VOICE_CLOUD_ALLOW_HTTP=1, the same switch the bridge reads.
 */
export function cloudEndpointProblem(value: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return keyedEndpointProblem(value, env, 'MCMATE_VOICE_CLOUD_ALLOW_HTTP')
}

/** https, or http on a loopback address; no credentials in the URL. `allowHttpFlag`=1 in `env` accepts any http URL. */
function keyedEndpointProblem(value: string, env: NodeJS.ProcessEnv, allowHttpFlag: string): string | null {
  let u: URL
  try {
    u = new URL(value)
  } catch {
    return 'not a valid URL'
  }
  if (u.username || u.password) return 'credentials in the URL are not allowed'
  if (u.protocol === 'https:') return null
  if (u.protocol !== 'http:') return `unsupported scheme ${u.protocol}`
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase()
  if (host === 'localhost' || host === '::1' || /^127(?:\.\d{1,3}){3}$/.test(host)) return null
  if (env[allowHttpFlag] === '1') return null
  return `plain http is only allowed for loopback addresses (use https, or ${allowHttpFlag}=1)`
}

/**
 * Release fix 26 (voice.bridge.url): the supervisor sends the bridge's /say key in a request header and the text the
 * bot says (owner notices included) in the body, so the bridge address follows the same rule as a cloud voice
 * endpoint: https, or http on a loopback address, no credentials in the URL. Before, any URL passed and the key went
 * out in clear text to a bridge on another machine.
 * Returns null when the URL is acceptable, otherwise a short reason (the URL is not echoed).
 * Old behaviour (any http URL, e.g. a bridge on a trusted private network): MCMATE_BRIDGE_URL_ALLOW_HTTP=1.
 */
export function bridgeUrlProblem(value: string, env: NodeJS.ProcessEnv = process.env): string | null {
  return keyedEndpointProblem(value, env, 'MCMATE_BRIDGE_URL_ALLOW_HTTP')
}

const cloudEndpoint = z.url().superRefine((v, ctx) => {
  const problem = cloudEndpointProblem(v)
  if (problem) ctx.addIssue({ code: 'custom', message: problem })
})

const bridgeUrl = z.url().superRefine((v, ctx) => {
  const problem = bridgeUrlProblem(v)
  if (problem) ctx.addIssue({ code: 'custom', message: problem })
})

const VoiceCloudSchema = z
  .object({
    /** cloud-free only: the free Gemini tier may use content for Google product improvement; must be set to true explicitly. */
    acceptFreeTierDataUse: z.boolean().default(false),
    /** Gemini model used for speech-to-text (cloud-free). */
    sttModel: nonEmpty.optional(),
    /** Google Cloud TTS Chirp 3 HD voice (short name such as "Aoede", or a full voice name). */
    ttsVoice: nonEmpty.optional(),
    ttsLanguageCode: nonEmpty.optional(),
    languageCode: nonEmpty.optional(),
    elevenlabsVoiceId: nonEmpty.optional(),
    elevenlabsSttModel: nonEmpty.optional(),
    elevenlabsTtsModel: nonEmpty.optional(),
    elevenlabsOutputFormat: z.string().regex(/^pcm_\d+$/).optional(),
    timeouts: z.object({ sttMs: z.number().int().min(500).max(120000).optional(), ttsMs: z.number().int().min(500).max(120000).optional() }).strict().prefault({}),
    /** Price overrides (USD) used by the monthly cost counter. */
    pricing: z
      .object({
        elevenlabsSttUsdPerHour: z.number().min(0).optional(),
        elevenlabsTtsUsdPer1kChars: z.number().min(0).optional(),
        googleTtsFreeCharsPerMonth: z.number().min(0).optional(),
        googleTtsUsdPerMillionChars: z.number().min(0).optional(),
        geminiAudioUsdPerMillionTokens: z.number().min(0).optional(),
        geminiAudioTokensPerSecond: z.number().min(0).optional(),
      })
      .strict()
      .prefault({}),
    /** Endpoint overrides (proxy / tests): https, or http on a loopback address (cloudEndpointProblem). */
    endpoints: z.object({ gemini: cloudEndpoint.optional(), googleTts: cloudEndpoint.optional(), elevenlabs: cloudEndpoint.optional() }).strict().prefault({}),
  })
  .strict()

const VoiceSchema = z
  .object({
    /** Speech language; defaults to `language`. */
    language: nonEmpty.optional(),
    wakeWords: z.array(nonEmpty).default([]),
    /** Words that only wake together with a primary wake word. */
    secondaryWakeWords: z.array(nonEmpty).default([]),
    stt: z
      .object({ model: nonEmpty.optional(), hints: z.array(nonEmpty).default([]), corrections: z.boolean().default(true) })
      .loose()
      .prefault({}),
    tts: z.object({ engine: nonEmpty.optional(), url: z.url().optional() }).loose().prefault({}),
    /** Speech provider: local (default), cloud-free (Gemini STT + Google Chirp TTS), cloud-paid (ElevenLabs). Keys come from the environment / secrets file, never from this file. */
    provider: z.enum(['local', 'cloud-free', 'cloud-paid']).default('local'),
    /** Minutes of inactivity before local STT/TTS/KWS models unload; 0 keeps them loaded. */
    idleUnloadMin: z.number().int().min(0).max(1440).default(10),
    /** Wake detection: kws (local keyword spotter), text (transcribe then match) or both. */
    wake: z
      .object({
        mode: z.enum(['kws', 'text', 'both']).default('kws'),
        model: nonEmpty.default('seda-v0.2'),
        threshold: z.number().min(0).max(1).optional(),
        score: z.number().min(0).max(10).optional(),
      })
      .strict()
      .prefault({}),
    cloud: VoiceCloudSchema.prefault({}),
    /** Supervisor → voice bridge HTTP endpoint: https, or http on a loopback address (bridgeUrlProblem). */
    bridge: z.object({ url: bridgeUrl.default('http://127.0.0.1:47812'), timeoutMs: z.number().int().positive().default(3000) }).strict().prefault({}),
  })
  .strict()

const DiscordChannelSchema = z
  .object({
    guildId: discordId.optional(),
    voiceChannelId: discordId.optional(),
    textChannelId: discordId.optional(),
    /** Let the bot read/write the text channel through the Discord MCP server. */
    mcpTools: z.boolean().optional(),
    /** false: the voice bridge starts without Discord (Telegram / web panel only). Default: enabled. */
    enabled: z.boolean().optional(),
  })
  .loose()

/** Telegram channel (voice bridge, Bot API long polling). The token lives in the env var named by `tokenEnv`. */
const TelegramChannelSchema = z
  .object({
    enabled: z.boolean().default(false),
    tokenEnv: envName.default('MCMATE_TELEGRAM_TOKEN'),
    /** Telegram user ids allowed to talk to the bot (plus people[].identities.telegram). Other DMs are dropped. */
    allowedUsers: z.array(z.string().regex(/^\d{1,20}$/, 'Telegram user id')).default([]),
    /** Group chat ids where the bot answers when mentioned or replied to. Empty: private chats only. */
    groups: z.array(z.string().regex(/^-?\d{1,20}$/, 'Telegram chat id')).default([]),
    /** Accept the first `/start` sender as the owner while no allowed user is known (setup only). */
    ownerCapture: z.boolean().default(false),
  })
  .strict()

/** Local web panel (voice bridge). Loopback only; a random key is generated on every start. */
const WebChannelSchema = z
  .object({
    enabled: z.boolean().default(false),
    host: z.enum(['127.0.0.1', 'localhost', '::1']).default('127.0.0.1'),
    port: port.default(47815),
  })
  .strict()

export const SettingsSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(SETTINGS_VERSION),
    /** Language the bot speaks to players (`en`, `tr`, ...). */
    language: z.string().regex(/^[a-z]{2,3}(-[A-Za-z]{2,4})?$/, 'language tag such as en or tr').default('en'),
    /** Name the bot answers to (wake word base). The in-game name comes from the login. */
    botName: nonEmpty.optional(),
    owner: OwnerSchema.prefault({}),
    people: z.array(PersonSchema).default([]),
    permissions: PermissionsSchema.prefault({}),
    server: ServerSchema.optional(),
    providers: z.record(nonEmpty, ProviderSettingsSchema).default({}),
    roles: RolesSchema.prefault({}),
    session: SessionSchema.prefault({}),
    advisor: AdvisorSchema.prefault({}),
    budgets: BudgetsSchema.prefault({}),
    autonomy: AutonomySchema.prefault({}),
    safeZones: z.array(SafeZoneSchema).default([]),
    playHours: z.array(PlayHoursSchema).optional(),
    memory: MemorySchema.prefault({}),
    hooks: z.object({ onSessionEnd: CommandHookSchema.optional() }).strict().prefault({}),
    eventApi: z.object({ host: nonEmpty.default('127.0.0.1'), port: port.default(47811) }).strict().prefault({}),
    logging: z.object({ level: z.enum(['quiet', 'normal', 'debug']).default('normal'), retentionDays: z.number().int().min(1).default(14) }).strict().prefault({}),
    privacy: z
      .object({
        persistModelTranscripts: z.boolean().default(true),
        coordinates: z.object({ gameChat: z.boolean().default(false), discord: z.boolean().default(true) }).strict().prefault({}),
      })
      .strict()
      .prefault({}),
    notifications: z.record(z.string(), z.unknown()).optional(),
    voice: VoiceSchema.prefault({}),
    channels: z
      .object({ discord: DiscordChannelSchema.optional(), telegram: TelegramChannelSchema.optional(), web: WebChannelSchema.optional() })
      .loose()
      .prefault({}),
    /** Persona and other P2 items: pass-through until their step lands. */
    persona: z.record(z.string(), z.unknown()).optional(),
    /** Explicit plugin list (package names or paths); nothing is auto-discovered. */
    plugins: z.array(nonEmpty).default([]),
  })
  .strict()
  .superRefine((s, ctx) => {
    for (const [role, r] of Object.entries(s.roles)) {
      const id = r?.provider
      // Every provider must be defined (no implicit claude-login default); only test ids 'fake[:kind]' are implicit.
      if (!id || /^fake(:\w+)?$/.test(id) || Object.prototype.hasOwnProperty.call(s.providers, id)) continue
      ctx.addIssue({ code: 'custom', path: ['roles', role, 'provider'], message: `provider '${id}' is not defined in providers` })
    }
    const seen = new Set<string>()
    s.people.forEach((p, i) => {
      const k = p.minecraftName.toLowerCase()
      if (seen.has(k)) ctx.addIssue({ code: 'custom', path: ['people', i, 'minecraftName'], message: 'duplicate person' })
      seen.add(k)
      // Görev 20 A41(4): the web channel has one user, the local panel (userRef "web:panel"); any other id never matches.
      // `mcmate doctor` warns about it; it is not a load error, so existing configs keep starting.
    })
  })

export type Settings = z.infer<typeof SettingsSchema>
export type SettingsInput = z.input<typeof SettingsSchema>
export type Person = z.infer<typeof PersonSchema>

export class SettingsError extends Error {
  constructor(
    message: string,
    readonly issues: string[] = [],
  ) {
    super(issues.length ? `${message}\n  - ${issues.join('\n  - ')}` : message)
    this.name = 'SettingsError'
  }
}

export function formatIssues(err: z.ZodError): string[] {
  return err.issues.map((i) => `${i.path.length ? i.path.map(String).join('.') : '(root)'}: ${i.message}`)
}

/** Validates a current-version object and fills defaults. Throws SettingsError listing every issue. */
export function parseSettings(raw: unknown, source = 'config'): Settings {
  const r = SettingsSchema.safeParse(raw)
  if (!r.success) throw new SettingsError(`${source}: invalid settings`, formatIssues(r.error))
  return r.data
}

/** Defaults only (no file). Contains no personal data. */
export function defaultSettings(): Settings {
  return parseSettings({ version: SETTINGS_VERSION }, 'defaults')
}
