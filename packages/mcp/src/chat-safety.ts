// Chat content rules for public servers (pure, unit tested).
// - Coordinates never go to in-game chat or whispers: the public test server has no land
//   claims, a leaked base position is a raid invitation. Coordinates are only
//   reported to Discord through the supervisor.
// - /register, /login and friends are never sent on behalf of the model: a
//   premium account has no server password, and registering one would bind a
//   password the owner does not know to the shared account.
// Gorev 20 A3: every rule runs on the text the server would see after the outgoing chat cleaner
// (format codes, zero-width and bidi characters removed), so "\u200b/login x" or "10§z0 6§z4 -20§z0"
// cannot slip past. A18(1): `/plugin:cmd` namespaces, /me /say /broadcast and unknown commands are
// read as public text; x/z pairs are found in either order. Old behaviour: MCAI_CHAT_SAFETY_LEGACY=1.
import { AUTH_COMMAND_NAMES, COMMAND_NAMESPACE, authCommandAlternation } from './auth-commands.js'

const legacy = (): boolean => process.env.MCAI_CHAT_SAFETY_LEGACY === '1'

/**
 * The text as the server receives it from the strict chat queue: format codes and stray section
 * signs removed, control, zero-width and bidi characters turned into spaces, whitespace collapsed.
 * Same cleaning as human-limits sanitizeChat, without the length cap.
 */
export function normalizeChatForSafety(message: string): string {
  return String(message ?? '')
    .replace(/§./gsu, '')
    .replace(/§/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

const WHISPER_NAMES = String.raw`msg|tell|w|whisper|m|r|reply|pm|dm|mesaj|fısılda|fisilda`
const WHISPER_COMMANDS = new RegExp(String.raw`^/${COMMAND_NAMESPACE}(?:${WHISPER_NAMES})(?=\s|$)`, 'i')
const LEGACY_WHISPER_COMMANDS = /^\/(?:msg|tell|w|whisper|m|r|reply|pm|dm|mesaj|fısılda|fisilda)\b/i

/** The text part of a chat line that other players (may) read. Undefined only for an empty command. */
export function readableChatText(message: string): string | undefined {
  if (legacy()) {
    const text = String(message ?? '').trim()
    if (!text.startsWith('/')) return text
    if (!LEGACY_WHISPER_COMMANDS.test(text)) return undefined
    const parts = text.split(/\s+/)
    const skip = /^\/(?:r|reply)$/i.test(parts[0] ?? '') ? 1 : 2
    return parts.slice(skip).join(' ')
  }
  const text = normalizeChatForSafety(message)
  if (!text.startsWith('/')) return text
  const parts = text.split(/\s+/)
  if (WHISPER_COMMANDS.test(text)) {
    // /r and /reply have no target name.
    const name = (parts[0] ?? '').replace(/^\/(?:[a-z0-9_.-]+:)?/i, '')
    const skip = /^(?:r|reply)$/i.test(name) ? 1 : 2
    return parts.slice(skip).join(' ')
  }
  // /me, /say, /broadcast and any other command: its arguments may end up in front of players.
  return parts.length > 1 ? parts.slice(1).join(' ') : undefined
}

const NUMBER = String.raw`[-+]?\d{1,8}(?:[.,]\d+)?`
const SEP = String.raw`(?:\s*[,;/|]\s*|\s+)`
const THREE_NUMBERS = new RegExp(String.raw`(?:^|[^\w.])${NUMBER}${SEP}${NUMBER}${SEP}${NUMBER}(?![\w])`)
// "x: 120 z: -40", "X=120 Y=64 Z=-40", "x 120, z -40", "z: -40 x: 120", "koordinat: 120 -40"
const AXIS_PAIR = new RegExp(String.raw`\bx\s*[:=]?\s*${NUMBER}\b[\s\S]{0,24}?\bz\s*[:=]?\s*${NUMBER}`, 'i')
const AXIS_PAIR_ZX = new RegExp(String.raw`\bz\s*[:=]?\s*${NUMBER}\b[\s\S]{0,24}?\bx\s*[:=]?\s*${NUMBER}`, 'i')
const KEYWORD_NUMBERS = new RegExp(String.raw`(?:koordinat|kordinat|coord(?:inate)?s?|konum(?:um)?|cords?|xyz)\s*[:=]?\s*${NUMBER}${SEP}${NUMBER}`, 'i')

/** True when the text looks like it carries a position (three numbers or x/z pairs). */
export function containsCoordinates(text: string): boolean {
  if (legacy()) {
    const value = String(text ?? '').replace(/§[0-9a-fk-orx]/gi, '')
    return THREE_NUMBERS.test(value) || AXIS_PAIR.test(value) || KEYWORD_NUMBERS.test(value)
  }
  const value = normalizeChatForSafety(text)
  return THREE_NUMBERS.test(value) || AXIS_PAIR.test(value) || AXIS_PAIR_ZX.test(value) || KEYWORD_NUMBERS.test(value)
}

const AUTH_COMMAND = new RegExp(String.raw`^/${COMMAND_NAMESPACE}(?:${authCommandAlternation(AUTH_COMMAND_NAMES)})(?:\s|$)`, 'i')
const LEGACY_AUTH_COMMAND = /^\/(?:register|reg|login|log|l|changepassword|changepass|cp|unregister|unreg|premium|cracked|2fa|totp|email|kayit|kayıt|giris|giriş|sifre|şifre)(?:\s|$)/i

/** /register, /login and similar account commands (never sent for the model). */
export function isAuthCommand(message: string): boolean {
  if (legacy()) return LEGACY_AUTH_COMMAND.test(String(message ?? '').trim())
  return AUTH_COMMAND.test(normalizeChatForSafety(message))
}

/** True when the line is a slash command as the server sees it (after cleaning). */
export function isSlashCommand(message: string): boolean {
  return legacy() ? String(message ?? '').trim().startsWith('/') : normalizeChatForSafety(message).startsWith('/')
}

export type ChatSafetyCode = 'CHAT_COORDINATES_BLOCKED' | 'AUTH_COMMAND_DENIED'

/**
 * May coordinates go to in-game chat on a profile that is not strict? The setting is privacy.coordinates.gameChat
 * (default false), passed in as MCMATE_COORDS_GAME_CHAT ('1' allowed, '0' not).
 * Release fix 26: the plugin-mode launcher used to set the variable only when the key was written in the config file,
 * so a config without the key allowed coordinates in plugin mode while the same config under the supervisor blocked
 * them. The launcher now always passes the parsed default; as a second line of defence an unset variable in plugin
 * mode (MCMATE_PLUGIN_MODE) also means the setting's default: blocked. Outside plugin mode an unset variable keeps the old meaning (no settings in play: allowed).
 * To allow them again: privacy.coordinates.gameChat = true (MCMATE_COORDS_GAME_CHAT=1); MCAI_CHAT_SAFETY_LEGACY=1
 * restores the old reading of an unset variable.
 * A set variable allows coordinates only with an affirmative value ('1', 'true', 'yes', 'on'; case-insensitive).
 * Everything else blocks, 'false' / 'no' / 'off' and unknown values included (before: any value but '0' allowed
 * them, so MCMATE_COORDS_GAME_CHAT=false meant "allowed"). MCAI_CHAT_SAFETY_LEGACY=1 restores that reading too.
 */
export const COORDS_GAME_CHAT_ALLOW_VALUES: readonly string[] = ['1', 'true', 'yes', 'on']
export function coordinatesAllowedInGameChat(env: NodeJS.ProcessEnv = process.env): boolean {
  const value = env.MCMATE_COORDS_GAME_CHAT?.trim()
  const legacy = env.MCAI_CHAT_SAFETY_LEGACY === '1'
  if (value) return legacy ? value !== '0' : COORDS_GAME_CHAT_ALLOW_VALUES.includes(value.toLowerCase())
  if (legacy) return true
  return !['1', 'true', 'yes', 'on'].includes(String(env.MCMATE_PLUGIN_MODE ?? '').trim().toLowerCase())
}

/** Decide whether a chat line may be sent. `strict` enables the coordinate rule. */
export function chatSafetyDenial(message: string, options: { strict: boolean }): { code: ChatSafetyCode; message: string } | undefined {
  if (isAuthCommand(message)) {
    return { code: 'AUTH_COMMAND_DENIED', message: 'Account commands (/register, /login, password changes) are never sent by the bot; if the server asks for them, stop and tell the humans on Discord' }
  }
  // W4: privacy.coordinates.gameChat=false (MCMATE_COORDS_GAME_CHAT=0) blocks coordinates on the local profile too.
  if (!options.strict && coordinatesAllowedInGameChat()) return undefined
  const readable = readableChatText(message)
  if (readable !== undefined && containsCoordinates(readable)) {
    return { code: 'CHAT_COORDINATES_BLOCKED', message: 'Coordinates are never written to in-game chat or whispers on this server (bases can be raided); report positions only to Discord' }
  }
  return undefined
}
