// Plugin mode, part 3 (split from plugin-mode.ts): budgets, session limit and stop state (PluginGuard) and the
// grant_permission rules (who may grant, which messages open a grant window).
import { playHoursOpen } from './play-hours.js'
import { GUI_LOCKED_SKILL_TAILS, IDLE_TOOLS, PLUGIN_GUI_WINDOW_MS, isActionTool, lockedGuiSkills, type PluginModeConfig } from './plugin-mode-config.js'
import { isStopRequest } from './plugin-mode-events.js'
import { applyGrantLimits, grantLimitsFromEnv, type GrantLimits } from './block-protection.js'
import { grantPlaceDenial, isGrantSentence, type GrantPlace } from './grant-intent.js'

const guiTail = (skillId: string): string => String(skillId ?? '').trim().toLowerCase().split('.').pop() ?? ''

// ---------------------------------------------------------------- guard

export type StopSource = 'friend' | 'self_quit' | 'connection' | 'session_limit' | 'command'

export interface StopState {
  source: StopSource
  by?: string
  reason: string
  at: number
  /** Permanent stops end only with a new MCP process. */
  permanent: boolean
}

export interface GuardDecision {
  ok: false
  code: 'PLUGIN_STOPPED' | 'PLUGIN_TOOL_BUDGET' | 'PLUGIN_ACTION_BUDGET' | 'PLUGIN_SESSION_LIMIT' | 'PLUGIN_PLAY_HOURS' | 'PLUGIN_GUI_LOCKED'
  message: string
  retryAfterSec?: number
  stop?: StopState
}

/** Budgets, session limit and stop state for plugin mode. Read-only tools always pass. */
export class PluginGuard {
  private readonly calls: number[] = []
  private readonly actions: number[] = []
  /** Idle polling (wait_for_events, plugin_status): counted for status only, not against the tool budget (A39-1). */
  private readonly idleCalls: number[] = []
  /** Last verified message time per friend (lower case), any channel, in game too: the GUI window (Gorev 26). */
  private readonly friendRequests = new Map<string, number>()
  /**
   * Görev 31 (C2) / Görev 33 (D01, D02): each person's newest explicit permission sentence (voice, Discord or a chat
   * channel; opensGrantWindow), the hub event it came in (epoch, id, channel), the named place it bound (if any) and the
   * spot (x,y,z and dimension) its first allowed grant used. One request, one spot.
   */
  private readonly grantRequests = new Map<string, GrantRequest>()
  private stopState: StopState | undefined
  readonly startedAt: number
  refused = 0

  constructor (private readonly cfg: Pick<PluginModeConfig, 'maxToolCallsPerHour' | 'maxActionsPerHour' | 'sessionMaxMin'> & Partial<Pick<PluginModeConfig, 'playHours' | 'timeZone' | 'guiLock' | 'playHoursInvalid' | 'granters'>>, private readonly now: () => number = Date.now) {
    this.startedAt = now()
  }

  get stopped (): StopState | undefined { return this.stopState }

  stop (state: Omit<StopState, 'at'> & { at?: number }): StopState {
    // A permanent stop is never replaced by a softer one.
    if (this.stopState?.permanent && !state.permanent) return this.stopState
    this.stopState = { ...state, at: state.at ?? this.now() }
    return this.stopState
  }

  /**
   * Clears a non-permanent stop. A friend's stop clears only through a friend's resume (source 'friend');
   * a command stop clears through resume_playing (the terminal user). Returns the cleared stop or why not.
   */
  resume (source: 'friend' | 'command'): { ok: boolean, reason?: string } {
    const s = this.stopState
    if (!s) return { ok: true }
    if (s.permanent) return { ok: false, reason: `permanent stop (${s.source}); restart the MCP server after a human checked it` }
    if (s.source === 'session_limit') return { ok: false, reason: 'session time limit reached; start a new session' }
    if (s.source === 'friend' && source !== 'friend') return { ok: false, reason: `stopped by ${s.by ?? 'a friend'}; only a verified friend can resume (say "continue" by voice/Discord/in game)` }
    this.stopState = undefined
    return { ok: true }
  }

  sessionLeftMs (at = this.now()): number | null {
    return this.cfg.sessionMaxMin > 0 ? this.startedAt + this.cfg.sessionMaxMin * 60_000 - at : null
  }

  private window (list: number[], at: number): number {
    while (list.length && at - list[0]! >= 3_600_000) list.shift()
    return list.length
  }

  private observers = new Set<(tool: string, action: boolean, refused: GuardDecision | undefined, at: number) => void>()

  /** Görev 18: every decided call (session stats, idle detection). Returns an unsubscribe function. */
  observe (fn: (tool: string, action: boolean, refused: GuardDecision | undefined, at: number) => void): () => void {
    this.observers.add(fn)
    return () => { this.observers.delete(fn) }
  }

  /** A verified friend said something to the bot (game whisper/mention, voice, Discord, chat channel). */
  noteFriendRequest (user: string, at = this.now()): void {
    const key = String(user ?? '').trim().toLowerCase()
    if (key) this.friendRequests.set(key, at)
  }

  friendAskedWithin (user: string, windowMs: number, at = this.now()): boolean {
    const last = this.friendRequests.get(String(user ?? '').trim().toLowerCase())
    return last !== undefined && at - last <= windowMs && at >= last
  }

  /**
   * Görev 31: a verified friend asked for something on voice, Discord or a chat channel: a new grant request.
   * V-FIX-YETKI: `at` is when the message was written (the hub event time): min(now, at); a missing, broken or future
   * time counts as now, so a message read late does not get a fresh 5 minutes.
   */
  noteGrantRequest (user: string, at?: number, meta: GrantRequestMeta = {}): void {
    const key = String(user ?? '').trim().toLowerCase()
    if (!key) return
    const now = this.now()
    const when = typeof at === 'number' && Number.isFinite(at) ? Math.min(now, at) : now
    const old = this.grantRequests.get(key)
    // Görev 33 (D02): the same hub event handed over again, or an older one, never replaces the request (and so never
    // clears the spot its grant already bound). Same epoch: the hub's event numbers order them; otherwise the time.
    if (old && sameOrOlderRequest(old, when, meta)) return
    this.grantRequests.set(key, { at: when, ...meta })
  }

  /** Görev 33: the request a grant by `user` would use (event, channel, place), for the permission's record. */
  grantRequestOf (user: string): Readonly<GrantRequest> | undefined {
    return this.grantRequests.get(String(user ?? '').trim().toLowerCase())
  }

  /**
   * Görev 31: may `grantedBy` grant at this spot now? Order: on the granters list, a request at most
   * PLUGIN_GRANT_WINDOW_MS old, the grant limits (when given), then the spot: the first allowed grant binds the request
   * to its spot; the same spot passes again (a retried call), another spot needs a new request. Returns the refusal, or
   * undefined. V-FIX-YETKI: the spot is the floored x,y,z and the dimension (the supervisor's merkezKilidi: as written,
   * lower case, "minecraft:" dropped; none = the bot's current one, its own key), and it is bound last, as there, so a
   * grant the limits refuse leaves the request free.
   */
  grantDenial (input: GrantInput, at = this.now(), limits?: GrantLimits): string | undefined {
    const by = String(input.grantedBy ?? '').trim()
    const granters = this.cfg.granters
    if (granters === undefined) return GRANT_NO_LIST
    if (!granters.length) return GRANT_EMPTY_LIST
    if (!granters.includes(by.toLowerCase())) return `Only the owner, or a person the owner gave grantAccess, may grant; ${by} may not.`
    const request = this.grantRequests.get(by.toLowerCase())
    if (!request || at < request.at || at - request.at > PLUGIN_GRANT_WINDOW_MS) return grantNoRequestMessage(by)
    const coords = [input.x, input.y, input.z]
    if (!coords.every((v) => typeof v === 'number' && Number.isFinite(v))) return 'x, y and z must be numbers.'
    // Görev 33 (D01): a sentence that named a place from memory binds the grant to that place.
    const placeDenied = grantPlaceDenial(request.place, input)
    if (placeDenied) return placeDenied
    if (limits) {
      const limited = applyGrantLimits(limits, input)
      if (!limited.ok) return limited.message
    }
    const spot = `${coords.map((v) => Math.floor(v)).join(',')}@${spotDimension(input.dimension)}`
    if (request.spot !== undefined && request.spot !== spot) return 'This request already gave a permission at another spot (x,y,z and dimension). One request covers one spot: use one kind=area grant around it, or ask them again.'
    request.spot = spot
    return undefined
  }

  /** Gorev 26: did any verified friend say something to the bot within the window? */
  anyFriendAskedWithin (windowMs: number, at = this.now()): boolean {
    for (const last of this.friendRequests.values()) if (at >= last && at - last <= windowMs) return true
    return false
  }

  /** Gorev 26: is the GUI lock on for this session (plugin_status, skill-setup.ts)? */
  get guiLockActive (): boolean { return this.cfg.guiLock === true }

  /**
   * Gorev 26: the GUI lock in plugin mode (the supervisor's guiKilidi has no reach here: there is no supervisor).
   * A run_skill call that would open or click a GUI is refused unless a verified friend spoke to the bot in the last
   * PLUGIN_GUI_WINDOW_MS. `tool` is the real tool name, not the guard name. Pure: counts nothing.
   */
  guiDecision (tool: string, input: unknown, at = this.now()): GuardDecision | undefined {
    if (!this.cfg.guiLock || tool !== 'run_skill') return undefined
    const { skills, unreadable } = lockedGuiSkills(input)
    if (unreadable) return { ok: false, code: 'PLUGIN_GUI_LOCKED', message: 'This run_skill input is nested too deep to check against the GUI lock. Call the skill directly with skillId and params.' }
    if (!skills.length || this.anyFriendAskedWithin(PLUGIN_GUI_WINDOW_MS, at)) return undefined
    return { ok: false, code: 'PLUGIN_GUI_LOCKED', message: guiLockedMessage(skills[0]!) }
  }

  /**
   * Gorev 26: the same lock at the skill itself (skill-setup.ts wraps the locked skills), so a learned composite
   * skill or any other path that reaches a GUI skill without naming it in the run_skill input is refused too.
   */
  guiSkillDenial (skillId: string, at = this.now()): string | undefined {
    if (!this.cfg.guiLock || !GUI_LOCKED_SKILL_TAILS.has(guiTail(skillId))) return undefined
    if (this.anyFriendAskedWithin(PLUGIN_GUI_WINDOW_MS, at)) return undefined
    this.refused++
    return guiLockedMessage(skillId)
  }

  /**
   * Decides one call and counts it when allowed. `call` (the real tool name and its input) lets the guard read what
   * a run_skill call would run; without it only the tool name is judged (the old signature).
   */
  check (tool: string, at = this.now(), call?: { tool: string, input: unknown }): GuardDecision | undefined {
    const decision = this.decide(tool, at, call)
    for (const fn of this.observers) { try { fn(tool, isActionTool(tool), decision, at) } catch { /* observers never break the guard */ } }
    return decision
  }

  private decide (tool: string, at: number, call?: { tool: string, input: unknown }): GuardDecision | undefined {
    const gui = call ? this.guiDecision(call.tool, call.input, at) : undefined
    // A call that carries a locked GUI skill is never passive, whatever its guard name says.
    const action = isActionTool(tool) || gui !== undefined
    if (!action) {
      // Gorev 20 A39(1): an idle model polling wait_for_events must not lock out its next action.
      // Old behaviour (every passive call counts): MCMATE_PLUGIN_BUDGET_LEGACY=1.
      if (IDLE_TOOLS.has(tool) && process.env.MCMATE_PLUGIN_BUDGET_LEGACY !== '1') { this.window(this.idleCalls, at); this.idleCalls.push(at); return undefined }
      this.window(this.calls, at); this.calls.push(at); return undefined
    }
    if (this.stopState) {
      this.refused++
      return { ok: false, code: 'PLUGIN_STOPPED', message: `Stopped (${this.stopState.source}${this.stopState.by ? ` by ${this.stopState.by}` : ''}): ${this.stopState.reason}. Action tools are refused; read-only tools, memory and wait_for_events still work.`, stop: this.stopState }
    }
    const left = this.sessionLeftMs(at)
    if (left !== null && left <= 0) {
      this.refused++
      return { ok: false, code: 'PLUGIN_SESSION_LIMIT', message: `Session time limit (${this.cfg.sessionMaxMin} min) reached. Action tools are refused; end the session.` }
    }
    if (this.cfg.playHoursInvalid) {
      this.refused++
      return { ok: false, code: 'PLUGIN_PLAY_HOURS', message: `The play hours setting cannot be read (${this.cfg.playHoursInvalid}). Action tools are refused until it is fixed; tell the user. Read-only tools, memory and wait_for_events still work.` }
    }
    if (!playHoursOpen(this.cfg.playHours, new Date(at), this.cfg.timeZone)) {
      this.refused++
      return { ok: false, code: 'PLUGIN_PLAY_HOURS', message: 'Outside the configured play hours. Action tools are refused until the next window opens; read-only tools, memory and wait_for_events still work.' }
    }
    if (gui) {
      this.refused++
      return gui
    }
    if (this.cfg.maxToolCallsPerHour > 0 && this.window(this.calls, at) >= this.cfg.maxToolCallsPerHour) {
      this.refused++
      return { ok: false, code: 'PLUGIN_TOOL_BUDGET', message: `Hourly tool-call budget (${this.cfg.maxToolCallsPerHour}) used up. Stop acting and wait; read-only tools still work.`, retryAfterSec: Math.ceil((3_600_000 - (at - this.calls[0]!)) / 1000) }
    }
    if (this.cfg.maxActionsPerHour > 0 && this.window(this.actions, at) >= this.cfg.maxActionsPerHour) {
      this.refused++
      return { ok: false, code: 'PLUGIN_ACTION_BUDGET', message: `Hourly action budget (${this.cfg.maxActionsPerHour}) used up. Wait before the next action.`, retryAfterSec: Math.ceil((3_600_000 - (at - this.actions[0]!)) / 1000) }
    }
    this.calls.push(at)
    this.actions.push(at)
    return undefined
  }

  /** Görev 18: why the next action tool would be refused (stop, session limit, budget), without counting a call. */
  actionBlock (at = this.now()): GuardDecision['code'] | null {
    if (this.stopState) return 'PLUGIN_STOPPED'
    const left = this.sessionLeftMs(at)
    if (left !== null && left <= 0) return 'PLUGIN_SESSION_LIMIT'
    if (this.cfg.playHoursInvalid || !playHoursOpen(this.cfg.playHours, new Date(at), this.cfg.timeZone)) return 'PLUGIN_PLAY_HOURS'
    if (this.cfg.maxToolCallsPerHour > 0 && this.window(this.calls, at) >= this.cfg.maxToolCallsPerHour) return 'PLUGIN_TOOL_BUDGET'
    if (this.cfg.maxActionsPerHour > 0 && this.window(this.actions, at) >= this.cfg.maxActionsPerHour) return 'PLUGIN_ACTION_BUDGET'
    return null
  }

  status (at = this.now()): Record<string, unknown> {
    const left = this.sessionLeftMs(at)
    return {
      stopped: this.stopState ?? null,
      toolCallsLastHour: this.window(this.calls, at),
      idleCallsLastHour: this.window(this.idleCalls, at),
      actionsLastHour: this.window(this.actions, at),
      maxToolCallsPerHour: this.cfg.maxToolCallsPerHour || null,
      maxActionsPerHour: this.cfg.maxActionsPerHour || null,
      sessionMinutes: Math.floor((at - this.startedAt) / 60_000),
      sessionMinutesLeft: left === null ? null : Math.max(0, Math.ceil(left / 60_000)),
      refused: this.refused,
      guiLock: this.cfg.guiLock === true,
      ...(this.cfg.playHoursInvalid ? { playHoursInvalid: this.cfg.playHoursInvalid } : {})
    }
  }
}

const guiLockedMessage = (skillId: string): string =>
  `GUI skill ${skillId} is locked on this server: opening or clicking a container/menu GUI (auction house, shop, chests) is allowed only within ${PLUGIN_GUI_WINDOW_MS / 60_000} minutes of a verified friend's own message (game whisper/chat, voice or Discord). Do not retry; gui.close stays allowed.`

export const PLUGIN_GRANT_WINDOW_MS = 5 * 60_000

/** Görev 33: where a grant request came from: the hub event (epoch and id), its channel, the place it named. */
export interface GrantRequestMeta { eventId?: number | string, epoch?: string, channel?: string, text?: string, place?: GrantPlace }
interface GrantRequest extends GrantRequestMeta { at: number, spot?: string }

/** Görev 33 (D02): is (when, meta) the request already kept, handed over again, or an older one? */
function sameOrOlderRequest (old: GrantRequest, when: number, meta: GrantRequestMeta): boolean {
  if (old.epoch !== undefined && old.epoch === meta.epoch && typeof old.eventId === 'number' && typeof meta.eventId === 'number') return meta.eventId <= old.eventId
  if (old.eventId !== undefined && old.eventId === meta.eventId && old.epoch === meta.epoch) return true
  if (when < old.at) return true
  return when === old.at && old.eventId === undefined && meta.eventId === undefined && old.text === meta.text
}

/** The refusal without a fresh explicit permission sentence (Görev 33 D01: no confirmation question either). */
export function grantNoRequestMessage (by: string): string {
  return `No explicit permission from ${by} on Discord, voice or a chat channel in the last ${PLUGIN_GRANT_WINDOW_MS / 60_000} minutes. Only their own permission sentence counts ("you can use the chest", "go ahead and take it", "sandığı kullanabilirsin", "izin veriyorum"); a question, small talk, a greeting, "stop" and in-game chat do not. Do not ask them to confirm: leave it alone unless they say so.`
}

/** grant_permission input as the grant rule reads it. */
export interface GrantInput { grantedBy: string, x: number, y: number, z: number, dimension?: string, radius?: number, expiresInMinutes?: number }

/** V-FIX-YETKI: the dimension part of a spot key; twin of the supervisor's merkezBoyutu ('' = not given). */
export function spotDimension (dimension: unknown): string {
  return String(dimension ?? '').trim().toLowerCase().replace(/^minecraft:/, '')
}

/**
 * Görev 31 (F2-13): the one rule for grant_permission, in the tool description, plugin rule 1 and the docs (the
 * supervisor's bot/CLAUDE.md says the same in Turkish). Code: PluginGuard.grantDenial here, permissions.ts grantKontrol
 * under the supervisor; tools/test/g31-yetki-contract.test.mjs holds both to one table.
 */
export const GRANT_RULE = 'Only the setup\'s owner, or a person the owner gave grantAccess, may grant, with their own explicit permission sentence on Discord, voice or a chat channel in the last 5 minutes ("you can use the chest", "sandığı kullanabilirsin", "izin veriyorum"); a question, small talk, a greeting and in-game chat do not count, and you never ask them to confirm.'

const GRANT_NO_LIST = 'grant_permission is off: the list of people who may grant (MCMATE_GRANT_LIMITS "granters") is missing. Start the server with "mcmate mcp", which writes it from the settings; a hand-written MCP config must set MCMATE_GRANT_LIMITS to {"granters":["<the owner\'s Minecraft name>"]}.'
const GRANT_EMPTY_LIST = 'grant_permission is off: nobody may grant. Set owner.minecraftName in the settings (or give a person grantAccess) and start again with "mcmate mcp".'

/**
 * Gorev 20 A18(3) / Görev 31 (C1, C2): in plugin mode there is no supervisor to check grant_permission, so the MCP
 * does, with the supervisor's rule: `grantedBy` is on the granters list (MCMATE_GRANT_LIMITS "granters"; missing =
 * nobody), asked on voice, Discord or a chat channel within 5 minutes (PluginGuard.noteGrantRequest; in-game chat, a
 * greeting, "stop" and "leave the game" never count, whatever MINECRAFT_AUTH says), and one request covers one spot
 * (x,y,z and dimension; bound only after the grant limits, MCMATE_GRANT_LIMITS, passed).
 * No guard (supervisor mode) keeps the supervisor's check. The old switch MCAI_PERMISSION_WINDOW_LEGACY was removed.
 */
export function pluginGrantDenial (guard: PluginGuard | undefined, input: GrantInput, at?: number, limits: GrantLimits = grantLimitsFromEnv()): { code: 'PERMISSION_DENIED', message: string } | undefined {
  if (!guard) return undefined
  const message = guard.grantDenial(input, at, limits)
  return message === undefined ? undefined : { code: 'PERMISSION_DENIED', message }
}

/** Görev 31: greeting / thanks words; twin of the supervisor's selamMi (supervisor/src/supervisor/events.ts, same list). */
const GREETING_WORDS: ReadonlySet<string> = new Set([
  'selam', 'selamlar', 'merhaba', 'merhabalar', 'mrb', 'slm', 'sa', 'as', 'hey', 'hi', 'hello', 'yo', 'naber', 'nbr',
  'nasılsın', 'nasilsin', 'günaydın', 'gunaydin', 'tünaydın', 'iyi', 'akşamlar', 'aksamlar', 'geceler', 'günler', 'gunler',
  'teşekkürler', 'tesekkurler', 'teşekkür', 'tesekkur', 'ederim', 'sağol', 'sagol', 'sağ', 'sag', 'ol', 'eyvallah',
  'thanks', 'thx', 'good', 'morning', 'evening', 'kanka', 'abi', 'dostum'
])

/**
 * Görev 31: only a greeting or thanks (at most 5 words, every word a greeting word; `names` are removed first).
 * Twin of the supervisor's selamMi; tools/test/g31-yetki-contract.test.mjs keeps the two equal on one corpus.
 */
export function isGreeting (message: string, names: readonly string[] = []): boolean {
  let t = String(message ?? '').toLocaleLowerCase('tr-TR')
  for (const a of names) if (a) t = t.split(a.toLocaleLowerCase('tr-TR')).join(' ')
  const tok = t.replace(/[^\p{L}\p{N}\s]+/gu, ' ').split(/\s+/).filter(Boolean)
  return tok.length > 0 && tok.length <= 5 && tok.every((x) => GREETING_WORDS.has(x))
}

// V-FIX-YETKI: "leave the game" (the supervisor's remote emergency quit phrase). Twin of the supervisor's cikisIstegiMi
// (supervisor/src/status.ts, Görev 13): the packages do not import each other, so the pattern, the filler and the folding
// are copied. CIKIS_KALIP, DUR_BOT, AD_EKI and the CIKIS_DOLGU list must stay the same text as there
// (tools/test/g31-yetki-contract.test.mjs checks the text and a shared sentence list). Only the grant window reads it
// here: plugin mode has no model-free quit.
function quitFold (message: string): string[] {
  return String(message ?? '')
    .toLocaleLowerCase('tr-TR')
    .replace(/[ıİ]/g, 'i').replace(/ş/g, 's').replace(/ç/g, 'c').replace(/ğ/g, 'g').replace(/ö/g, 'o').replace(/ü/g, 'u')
    .replace(/[^a-z0-9\s]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
}
const DUR_BOT = /^bot(?:um|a|cum|cugum|cigim)?$/
const AD_EKI = /^(?:im|cim|cigim|e|a|i|in|um|ya|ye|yi)$/
const CIKIS_DOLGU = new Set(['hey', 'ey', 'ya', 'yahu', 'abi', 'kanka', 'lan', 'be', 'tamam', 'lutfen', 'hemen', 'artik', 'simdi', 'hadi', 'oglum', 'dostum'])
const CIKIS_KALIP = /^(?:(?:acil (?:durum )?)?(?:oyundan|sunucudan) (?:cik|cikin|ciksana|cikis yap|cikiver)|cik oyundan|acil (?:durum )?cikis(?: yap)?|(?:quit|logout|log out|disconnect)(?: game| now| the game)?)$/

/** Tokens a wake name (with a suffix: Botleyim, Botley'e) takes at tok[i]; 0 = none. */
function quitNameAt (tok: readonly string[], i: number, patterns: readonly string[][]): number {
  const t = tok[i]!
  for (const k of patterns) {
    if (k.length > 1) { if (k.every((p, j) => tok[i + j] === p)) return k.length; continue }
    if (t === k[0] || (t.startsWith(k[0]!) && AD_EKI.test(t.slice(k[0]!.length)))) return 1
  }
  return 0
}

/** A short, explicit "leave the game" ("Botley oyundan çık", "acil çıkış", "quit"); "sudan çık" is not one. */
export function isQuitRequest (message: string, names: readonly string[] = []): boolean {
  const tok = quitFold(message)
  if (!tok.length || tok.length > 8) return false
  const patterns = names.filter(Boolean).map((a) => quitFold(a)).filter((p) => p.join('').length >= 3).sort((x, y) => y.length - x.length)
  const rest: string[] = []
  for (let i = 0; i < tok.length; i++) {
    const n = quitNameAt(tok, i, patterns)
    if (n) { i += n - 1; continue }
    if (DUR_BOT.test(tok[i]!) || CIKIS_DOLGU.has(tok[i]!)) continue
    rest.push(tok[i]!)
  }
  return CIKIS_KALIP.test(rest.join(' '))
}

/**
 * Görev 33 (D01): may this verified channel message open a grant request? Only an explicit permission sentence
 * (grant-intent.ts isGrantSentence; positive recognition, not "anything but a greeting"), and never a stop, a greeting
 * or "leave the game". Twin of the supervisor's izinTalebiAcar (tools/test g31-yetki and g33-grant-intent contracts).
 */
export function opensGrantWindow (message: string, names: readonly string[] = []): boolean {
  return isGrantSentence(message) && !isStopRequest(message, names) && !isGreeting(message, names) && !isQuitRequest(message, names)
}
