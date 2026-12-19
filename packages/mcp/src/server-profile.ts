// Server profile: deterministic, environment-only settings that the model
// cannot relax. `public_strict` is for a real public server without an
// anti-cheat exemption (cautious, human-like input) and turns on the
// friends' structure/container protection.

export type ServerProfileName = 'local' | 'public_strict'

export interface StrictSettings {
  /** Block reach for dig/place (eye to nearest point of the block). */
  maxBlockReach: number
  /** Reach for using blocks (doors, containers, workstations). */
  maxInteractReach: number
  /** Entity reach (eye to the nearest point of the hitbox). */
  maxEntityReach: number
  /** Attack clicks per second ceiling. */
  maxCps: number
  chatMinIntervalMs: number
  chatMaxLength: number
  chatDuplicateWindowMs: number
  commandMinIntervalMs: number
  commandsPerMinute: number
  clickDelayMinMs: number
  clickDelayMaxMs: number
  /** Ceiling for the yaw/pitch change sent to the server per physics tick. */
  maxLookDegPerTick: number
  /** Random +/- variation of every intermediate look step (degrees). */
  lookJitterDeg: number
  /** Sprinting only inside an escape window opened by flee/escape reflexes. */
  sprintOnlyWhenEscaping: boolean
  /** Man-made block density that marks a built-up area (walk only). */
  densityRadius: number
  densityThreshold: number
  /** Seconds after a player hit during which self-defense may be considered. */
  selfDefenseWindowMs: number
  /** After every spawn from a (re)login: no movement, chat or commands (anti-bot limbo). */
  loginQuietMs: number
  /** Fixed reconnect ladder; empty = exponential backoff (local profile). */
  reconnectScheduleMs: number[]
  /** Consecutive reconnect attempts before stopping for good (0 = unlimited). */
  reconnectMaxConsecutive: number
}

export interface ServerProfile {
  name: ServerProfileName
  strict: boolean
  /** Lower-case friend names: never attacked, may grant permissions. */
  friends: string[]
  /** Protection (natural/man-made, containers, built-up areas) is enforced. */
  protection: boolean
  /** Primitive/skill families that are switched off. */
  allowParkour: boolean
  allowOneByOneTowers: boolean
  allowHawkeye: boolean
  allowElytraAutopilot: boolean
  allowVehicleAutopilot: boolean
  limits: StrictSettings
}

// Compared case-insensitively everywhere (Alice == ALICE). Empty by default: the supervisor passes the
// configured people through FRIENDS (settings `people[]`).
export const DEFAULT_FRIENDS: readonly string[] = Object.freeze([])

export const strictLimits: StrictSettings = {
  maxBlockReach: 4.0,
  maxInteractReach: 4.5,
  maxEntityReach: 3.0,
  maxCps: 3,
  chatMinIntervalMs: 1_500,
  chatMaxLength: 200,
  chatDuplicateWindowMs: 10_000,
  commandMinIntervalMs: 3_000,
  commandsPerMinute: 6,
  clickDelayMinMs: 90,
  clickDelayMaxMs: 150,
  maxLookDegPerTick: 40,
  lookJitterDeg: 1.2,
  sprintOnlyWhenEscaping: true,
  densityRadius: 8,
  densityThreshold: 20,
  selfDefenseWindowMs: 10_000,
  loginQuietMs: 15_000,
  reconnectScheduleMs: [10_000, 30_000, 120_000, 600_000],
  reconnectMaxConsecutive: 3
}

/** Loose limits of the local test profile (only used where a limit is mandatory). */
export const localLimits: StrictSettings = {
  ...strictLimits,
  maxBlockReach: 6,
  maxInteractReach: 6,
  maxEntityReach: 4,
  maxCps: 20,
  chatMinIntervalMs: 0,
  chatMaxLength: 256,
  chatDuplicateWindowMs: 0,
  commandMinIntervalMs: 0,
  commandsPerMinute: 1_000,
  clickDelayMinMs: 0,
  clickDelayMaxMs: 0,
  maxLookDegPerTick: 180,
  lookJitterDeg: 0,
  sprintOnlyWhenEscaping: false,
  loginQuietMs: 0,
  reconnectScheduleMs: [],
  reconnectMaxConsecutive: 0
}

const numberEnv = (env: NodeJS.ProcessEnv, name: string, fallback: number, min: number, max: number): number => {
  const raw = env[name]
  if (raw == null || raw.trim() === '') return fallback
  const value = Number(raw)
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback
}

export function parseFriendList(raw: string | undefined): string[] {
  const source = raw?.trim() ? raw.split(',') : DEFAULT_FRIENDS
  return [...new Set(source.map((name) => name.trim().toLowerCase()).filter(Boolean))]
}

/**
 * Resolve the profile. Unknown values fall back to `public_strict` when the
 * host is not a loopback address: a typo must never loosen a public server.
 */
export function resolveServerProfile(env: NodeJS.ProcessEnv = process.env): ServerProfile {
  const raw = (env.SERVER_PROFILE ?? '').trim().toLowerCase()
  const host = (env.MINECRAFT_HOST ?? '127.0.0.1').trim().toLowerCase()
  const loopback = host === '127.0.0.1' || host === 'localhost' || host === '::1'
  const name: ServerProfileName = raw === 'public_strict' || raw === 'strict' || raw === 'public'
    ? 'public_strict'
    : raw === 'local'
      ? 'local'
      : loopback ? 'local' : 'public_strict'
  const friends = parseFriendList(env.FRIENDS)
  if (name === 'local') {
    return {
      name, strict: false, friends,
      protection: ['1', 'true', 'yes', 'on'].includes((env.PROTECTION ?? '').toLowerCase()),
      allowParkour: true, allowOneByOneTowers: true, allowHawkeye: true,
      allowElytraAutopilot: true, allowVehicleAutopilot: true,
      limits: localLimits
    }
  }
  // Strict limits may only be tightened from the environment, never loosened.
  const limits: StrictSettings = {
    ...strictLimits,
    maxCps: numberEnv(env, 'STRICT_MAX_CPS', strictLimits.maxCps, 1, strictLimits.maxCps),
    chatMinIntervalMs: numberEnv(env, 'STRICT_CHAT_MIN_INTERVAL_MS', strictLimits.chatMinIntervalMs, strictLimits.chatMinIntervalMs, 60_000),
    densityRadius: numberEnv(env, 'PROTECT_DENSITY_RADIUS', strictLimits.densityRadius, strictLimits.densityRadius, 32),
    densityThreshold: numberEnv(env, 'PROTECT_DENSITY_THRESHOLD', strictLimits.densityThreshold, 4, strictLimits.densityThreshold),
    loginQuietMs: numberEnv(env, 'STRICT_LOGIN_QUIET_MS', strictLimits.loginQuietMs, strictLimits.loginQuietMs, 120_000),
    reconnectMaxConsecutive: numberEnv(env, 'MCP_RECONNECT_MAX_CONSECUTIVE', strictLimits.reconnectMaxConsecutive, 1, strictLimits.reconnectMaxConsecutive)
  }
  return {
    name, strict: true, friends, protection: true,
    allowParkour: false, allowOneByOneTowers: false, allowHawkeye: false,
    allowElytraAutopilot: false, allowVehicleAutopilot: false,
    limits
  }
}

/** Minecraft version: MINECRAFT_VERSION, `auto` for server detection, else 26.3. */
export function resolveMinecraftVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = env.MINECRAFT_VERSION?.trim()
  if (!raw) return '26.3'
  if (raw.toLowerCase() === 'auto') return undefined
  return raw
}

export const DEFAULT_MINECRAFT_VERSION = '26.3'

export interface AuthSettings {
  auth: 'offline' | 'microsoft'
  profilesFolder?: string
  /** Show a Microsoft device code on stderr instead of failing. */
  interactive: boolean
}

export function resolveAuthSettings(env: NodeJS.ProcessEnv = process.env): AuthSettings {
  const auth = (env.MINECRAFT_AUTH ?? '').trim().toLowerCase() === 'microsoft' ? 'microsoft' : 'offline'
  const folder = env.MINECRAFT_PROFILES_FOLDER?.trim()
  return {
    auth,
    profilesFolder: auth === 'microsoft' && folder ? folder : undefined,
    interactive: ['1', 'true', 'yes', 'on'].includes((env.MINECRAFT_AUTH_INTERACTIVE ?? '').toLowerCase())
  }
}

/**
 * Görev 31 (F2-7): one start-up line when the bot's own login is offline (MINECRAFT_AUTH is not microsoft). The MCP
 * cannot see the server's online-mode setting; a bot that logs in offline means the server accepts unverified names,
 * so another player can join under a friend's name. undefined for microsoft.
 */
export function offlineIdentityWarning(auth: AuthSettings['auth'] | string): string | undefined {
  if (auth === 'microsoft') return undefined
  return '[mcp] WARNING: offline auth: the server does not verify player names, so anyone can join with a friend\'s name. In-game chat never opens grant_permission. Commands, stop/continue and item requests from in-game chat rest on the name alone; use Discord, Telegram or the web panel for anything that matters.'
}

/** Skill ids switched off by a profile (removed from the registry). */
export function disabledSkillIds(profile: ServerProfile): string[] {
  const ids: string[] = []
  if (!profile.allowParkour) ids.push('navigation.parkour_to')
  if (!profile.allowOneByOneTowers) ids.push('navigation.pillar_up')
  if (!profile.allowElytraAutopilot) ids.push('navigation.elytra_fly_to')
  if (!profile.allowHawkeye) ids.push('combat.ranged_attack')
  if (!profile.allowVehicleAutopilot) ids.push('vehicles.follow_route', 'vehicles.follow_visible_rail_network')
  return ids
}

/**
 * PROTECTED_CENTERS="x,y,z,radius[,dimension];..." — friends' bases where the
 * bot only walks. Invalid entries are ignored.
 */
export function parseProtectedCenters(raw: string | undefined): Array<{ center: { x: number; y: number; z: number }; radius: number; dimension?: string }> {
  if (!raw?.trim()) return []
  return raw.split(';').flatMap((entry) => {
    const parts = entry.split(',').map((part) => part.trim())
    const [x, y, z, radius] = parts.slice(0, 4).map(Number)
    if (![x, y, z, radius].every((value) => Number.isFinite(value)) || radius! <= 0) return []
    const dimension = parts[4] ? parts[4].replace(/^minecraft:/, '') : undefined
    return [{ center: { x: x!, y: y!, z: z! }, radius: Math.min(512, radius!), ...(dimension ? { dimension } : {}) }]
  })
}
