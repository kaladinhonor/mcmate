// Plugin mode, part 1 (split from plugin-mode.ts): the config and its env parsing, the policy warnings, the GUI lock
// and the tool classes (which tools count as passive, idle or actions).
import { parsePlayHours, playHoursProblem, policyTimeZone, timeZoneProblem, type PlayWindow } from './play-hours.js'
import { callsForLocks, flattenRunSkillCalls } from './run-skill-calls.js'
import { grantersFromEnv } from './block-protection.js'

export interface PluginModeConfig {
  enabled: boolean
  notesDir?: string
  maxNoteBytes: number
  /** All tool calls per rolling hour; 0 = off. */
  maxToolCallsPerHour: number
  /** Action (game-changing) tool calls per rolling hour; 0 = off. */
  maxActionsPerHour: number
  /** Session length in minutes; 0 = off. At the limit action tools are refused and the bot logs out safely. */
  sessionMaxMin: number
  /** Claude Code Channels: push queued events as notifications/claude/channel (research preview). */
  channels: boolean
  botName?: string
  persona?: string
  language?: string
  friends: string[]
  /** Optional local event hub (mcmate plugin service): chat/voice events and their verified identities. */
  hubUrl?: string
  hubKeyFile?: string
  queueSize: number
  /** Gorev 20 W4: settings playHours (MCMATE_PLAY_HOURS JSON); action tools are refused outside the windows. Empty = always open. */
  playHours?: PlayWindow[]
  /** Time zone of the play hours (MCMATE_TIMEZONE); undefined = system zone. */
  timeZone?: string
  /** Görev 18: how often the MCP reports its state to the hub (idle nudge, status, session summary); 0 = off. */
  stateIntervalMs: number
  /**
   * Görev 25: declared harness class (MCMATE_HARNESS_CLASS, set by tools/plugin-build.mjs): 1 = a harness plugin turns
   * events into prompts (OpenCode, Command Code, DeepSeek Harness), 2 = driven over ACP, 3 = the model polls wait_for_events.
   * Absent (or MCMATE_WAIT_LEGACY=1) = the old behaviour everywhere. Only class 1 changes anything: the instructions
   * and play guide say "end your turn", and wait_for_events returns at once while a live waker (or the Claude Code
   * channel push) delivers events.
   */
  harnessClass?: 1 | 2 | 3
  /**
   * Gorev 26: the GUI lock (pluginGuiLockActive; set by mcp-server.ts, which knows the server profile). While on,
   * run_skill calls that open or click a container/menu GUI are refused unless a verified friend asked recently.
   */
  guiLock?: boolean
  /**
   * Gorev 26: MCMATE_PLAY_HOURS is set but unusable (playHoursProblem). Action tools are refused (closed side) until
   * the setting is fixed. Old behaviour (a broken value = always open): MCMATE_PLAY_HOURS_INVALID_OPEN=1.
   */
  playHoursInvalid?: string
  /**
   * Görev 31 (C1): Minecraft names (lower case) that may give grant_permission: the supervisor's grantAccess holders,
   * MCMATE_GRANT_LIMITS "granters" (written by `mcmate mcp`). Absent = nobody may grant in plugin mode (closed).
   */
  granters?: string[]
}

const on = (v: string | undefined): boolean => ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase())
const int = (v: string | undefined, fallback: number, min: number, max: number): number => {
  if (v == null || v.trim() === '') return fallback
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback
}
const text = (v: string | undefined, max: number): string | undefined => {
  const t = String(v ?? '').replace(/[\x00-\x1f]+/g, ' ').trim()
  return t ? t.slice(0, max) : undefined
}

export const PLUGIN_DEFAULT_MAX_TOOL_CALLS_PER_HOUR = 900

/** Görev 25: MCMATE_HARNESS_CLASS 1|2|3; MCMATE_WAIT_LEGACY=1 ignores it (old instructions, blocking wait, no claims). */
export function harnessClassFromEnv (env: NodeJS.ProcessEnv = process.env): 1 | 2 | 3 | undefined {
  if (on(env.MCMATE_WAIT_LEGACY)) return undefined
  const v = String(env.MCMATE_HARNESS_CLASS ?? '').trim()
  return v === '1' ? 1 : v === '2' ? 2 : v === '3' ? 3 : undefined
}

export function pluginModeFromEnv (env: NodeJS.ProcessEnv = process.env): PluginModeConfig {
  const hubUrl = text(env.MCMATE_EVENT_HUB_URL, 200)
  return {
    enabled: on(env.MCMATE_PLUGIN_MODE),
    ...(text(env.MCMATE_NOTES_DIR, 500) ? { notesDir: text(env.MCMATE_NOTES_DIR, 500) } : {}),
    maxNoteBytes: int(env.MCMATE_NOTE_MAX_BYTES, 65_536, 1_024, 1_048_576),
    maxToolCallsPerHour: int(env.MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR, PLUGIN_DEFAULT_MAX_TOOL_CALLS_PER_HOUR, 0, 100_000),
    maxActionsPerHour: int(env.MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR, 0, 0, 100_000),
    sessionMaxMin: int(env.MCMATE_PLUGIN_SESSION_MAX_MIN, 0, 0, 7 * 24 * 60),
    channels: on(env.MCMATE_PLUGIN_CHANNELS),
    ...(text(env.MCMATE_BOT_NAME, 40) ? { botName: text(env.MCMATE_BOT_NAME, 40) } : {}),
    ...(text(env.MCMATE_PERSONA, 400) ? { persona: text(env.MCMATE_PERSONA, 400) } : {}),
    ...(text(env.MCMATE_LANGUAGE, 12) ? { language: text(env.MCMATE_LANGUAGE, 12) } : {}),
    friends: [...new Set(String(env.FRIENDS ?? '').split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_]{1,16}$/.test(s)))],
    // Only a loopback http URL: the hub carries verified identities and a stop path.
    ...(hubUrl && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d{2,5}\/?$/i.test(hubUrl) ? { hubUrl: hubUrl.replace(/\/$/, '') } : {}),
    ...(text(env.MCMATE_EVENT_HUB_KEY_FILE, 500) ? { hubKeyFile: text(env.MCMATE_EVENT_HUB_KEY_FILE, 500) } : {}),
    queueSize: int(env.MCMATE_PLUGIN_EVENT_QUEUE, 200, 10, 2_000),
    stateIntervalMs: int(env.MCMATE_PLUGIN_STATE_MS, 5_000, 0, 600_000),
    ...(harnessClassFromEnv(env) ? { harnessClass: harnessClassFromEnv(env) } : {}),
    // Old behaviour (no play-hours gate): MCMATE_RUNTIME_POLICY=0, the same switch as the supervisor's run-time policy.
    ...(env.MCMATE_RUNTIME_POLICY !== '0' && parsePlayHours(env.MCMATE_PLAY_HOURS).length ? { playHours: parsePlayHours(env.MCMATE_PLAY_HOURS), ...(policyTimeZone(env) ? { timeZone: policyTimeZone(env) } : {}) } : {}),
    // Gorev 26: a play-hours value that yields no usable window used to mean "always open" (the gate failed open).
    ...(env.MCMATE_RUNTIME_POLICY !== '0' && !on(env.MCMATE_PLAY_HOURS_INVALID_OPEN) && playHoursProblem(env.MCMATE_PLAY_HOURS)?.closed ? { playHoursInvalid: playHoursProblem(env.MCMATE_PLAY_HOURS)!.message } : {}),
    ...(grantersFromEnv(env) ? { granters: grantersFromEnv(env) } : {})
  }
}

/**
 * Gorev 26: start-up warnings for policy values that would otherwise be dropped silently: a MCMATE_PLAY_HOURS value
 * that cannot be used (action tools are then refused, see playHoursInvalid) and a MCMATE_TIMEZONE that is not an IANA
 * zone (the system zone is used). Nothing when the play-hours gate is off (MCMATE_RUNTIME_POLICY=0).
 */
export function pluginPolicyWarnings (env: NodeJS.ProcessEnv = process.env): string[] {
  if (env.MCMATE_RUNTIME_POLICY === '0') return []
  const out: string[] = []
  const hours = playHoursProblem(env.MCMATE_PLAY_HOURS)
  if (hours?.closed) {
    out.push(on(env.MCMATE_PLAY_HOURS_INVALID_OPEN)
      ? `[plugin] WARNING: ${hours.message}; play hours are NOT enforced (MCMATE_PLAY_HOURS_INVALID_OPEN=1)`
      : `[plugin] ERROR: ${hours.message}; action tools are refused until the play hours setting is fixed (old behaviour, always open: MCMATE_PLAY_HOURS_INVALID_OPEN=1)`)
  } else if (hours) out.push(`[plugin] WARNING: ${hours.message}`)
  const zone = timeZoneProblem(env)
  if (zone) out.push(`[plugin] WARNING: ${zone}`)
  return out
}

// ---------------------------------------------------------------- GUI lock (Gorev 26)

/**
 * Last part of the skill ids that open or click a container/menu GUI. Same set as the supervisor's GUI lock
 * (gui.close stays free). On a public server these reach auction houses, shops and other players' chests.
 */
export const GUI_LOCKED_SKILL_TAILS: ReadonlySet<string> = new Set(['click_slot', 'transfer_item', 'take_slot', 'open_block'])
/** How long a verified friend's message keeps the GUI skills open (the supervisor's request window). */
export const PLUGIN_GUI_WINDOW_MS = 5 * 60_000

/**
 * Is the plugin-mode GUI lock on? The supervisor's switch, so both modes read one setting: MCMATE_GUI_LOCK=1 on,
 * MCMATE_GUI_LOCK=0 off (the old plugin-mode behaviour: no lock), otherwise on with the strict server profile.
 */
export function pluginGuiLockActive (env: NodeJS.ProcessEnv = process.env, strict = false): boolean {
  const v = String(env.MCMATE_GUI_LOCK ?? '').trim()
  if (v === '0') return false
  if (v === '1') return true
  return strict
}


/**
 * The locked GUI skills a run_skill input would run, read with the unwrapping run_skill itself uses
 * (run-skill-calls.ts): every wrapper shape, alias and bare id, plus the look-alike calls the flattener reports as
 * shadow. `unreadable` = the input is nested past the scan limit, so the lock cannot tell (the caller refuses).
 */
export function lockedGuiSkills (input: unknown): { skills: string[], unreadable: boolean } {
  const flat = flattenRunSkillCalls(input)
  const skills = [...new Set(callsForLocks(flat).filter((call) => GUI_LOCKED_SKILL_TAILS.has(call.tail)).map((call) => call.skillId))]
  return { skills, unreadable: flat.tooDeep }
}

// ---------------------------------------------------------------- tool classes

/**
 * Tools that never change the world, the account or the learned-skill registry. Everything not listed
 * here (and not a memory/plugin tool) counts as an action and is refused while stopped or over budget.
 * cancel_action and revoke_permission only reduce what the bot does, so they stay allowed.
 */
export const PASSIVE_TOOLS: ReadonlySet<string> = new Set([
  'observe_summary', 'quick_status', 'query_blocks', 'query_entities', 'query_inventory', 'registry_snapshot',
  'query_containers', 'catalog_search', 'knowledge_obtain', 'minecraft_lookup', 'list_skills', 'learning_status', 'capability_status',
  'query_locations', 'last_death', 'list_projects', 'recent_events', 'semantic_search', 'redstone_synthesize',
  'coordination_list_tasks', 'connection_status', 'list_permissions', 'find_location', 'export_locations_markdown',
  'cancel_action', 'revoke_permission',
  // plugin-mode tools
  'wait_for_events', 'plugin_status', 'play_guide', 'recall', 'search_memory', 'remember', 'edit_memory', 'stop_playing', 'resume_playing',
  // Görev 17: talking is not a game action; after "stop" the bot must still be able to confirm in chat.
  'social_chat',
  // Görev 18: asking the advisor and talking to friends' channels change nothing in the game (both budgeted by the hub).
  'ask_advisor', 'say_to_friends'
])

/**
 * Guard name of a call: run_skill(social.chat) counts as chat (allowed while stopped); every other call keeps its name.
 * Gorev 20 A13: a social.chat call that carries nested steps or a nested skill (run_skill unwraps
 * `params.steps` / `params.skillId` into a batch) is an action. Görev 31: the old-behaviour switch
 * MCMATE_PLUGIN_GUARD_STEPS_LEGACY=1 (any social.chat call counted as chat) was removed and is ignored.
 * The input is read with the same unwrapping run_skill itself uses (run-skill-calls.ts), so a wrapper shape added
 * there cannot drift from this guard: chat means exactly one call, written directly as social.chat, not in the
 * background, and nothing else in the input that looks like a call.
 */
export function guardToolName (tool: string, input: unknown): string {
  const i = input as { skillId?: unknown, background?: unknown } | null | undefined
  if (tool !== 'run_skill' || i?.skillId !== 'social.chat' || i.background === true) return tool
  const flat = flattenRunSkillCalls(input)
  const chatOnly = !flat.rejected && flat.shape === 'single' && !flat.background && flat.calls.length === 1
    && flat.calls[0]?.skillId === 'social.chat' && flat.shadow.length === 0 && !flat.tooDeep
  return chatOnly ? 'social_chat' : tool
}

export const PLUGIN_TOOL_NAMES = ['wait_for_events', 'plugin_status', 'play_guide', 'remember', 'recall', 'search_memory', 'edit_memory', 'stop_playing', 'resume_playing', 'ask_advisor', 'say_to_friends'] as const

/** Tools that do not count as the model being busy (an idle model loops on them); used for the idle nudge. */
export const IDLE_TOOLS: ReadonlySet<string> = new Set(['wait_for_events', 'plugin_status'])

export function isActionTool (name: string): boolean {
  return !PASSIVE_TOOLS.has(name)
}
