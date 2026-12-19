// Görev 15 EK 2: owner / friend / guest roles (one table for every channel). Görev 31: MCP plugin mode applies the
// grantAccess row of this table too (namesWith → MCMATE_GRANT_LIMITS "granters", written by `mcmate mcp`); the other
// rows are not applied in plugin mode (settings/runtime.ts warns about a custom permissions.roles there).
// Identity is resolved first (Discord id, chat identities, verified in-game UUID); this module only answers
// "which role does this verified name have" and "may that role do X". Unverified senders are always guests.
import { installSettings } from './config.js'
import { PERMISSIONS, PERSON_ROLES, type Permission, type PersonRole, type Settings } from './settings/schema.js'

export type AccessRole = PersonRole

/**
 * Default role table (settings `permissions.roles.<role>` replaces a row; `people[].permissions` adds to it):
 * - owner: everything, including the owner-only permissions below;
 * - trusted: a friend who may also start research;
 * - friend: in-game requests (command, gui, give), "stop", emergency quit, advisor questions, chat;
 * - guest: chat only (no actions, no stop, no quit).
 * Owner-only by default: `grantAccess` (touching others' builds / protection exceptions) and `manage`
 * (settings, budget, model, management commands; the CLI on the owner's machine is the owner by definition).
 */
export const DEFAULT_ROLE_PERMISSIONS: Readonly<Record<AccessRole, readonly Permission[]>> = Object.freeze({
  owner: PERMISSIONS,
  trusted: ['command', 'stop', 'quit', 'gui', 'give', 'advisor', 'research'],
  friend: ['command', 'stop', 'quit', 'gui', 'give', 'advisor'],
  guest: [],
})

export const OWNER_ONLY: readonly Permission[] = ['grantAccess', 'manage']

type AccessSettings = Pick<Settings, 'owner' | 'people' | 'permissions'>

/** Role of a verified Minecraft name: settings owner → 'owner'; people[] → its role; anyone else → 'guest'. */
export function roleOf(name: string | undefined, s: AccessSettings = installSettings().settings): AccessRole {
  const n = name?.trim().toLowerCase()
  if (!n) return 'guest'
  if (s.owner.minecraftName && s.owner.minecraftName.toLowerCase() === n) return 'owner'
  const p = s.people.find((x) => x.minecraftName.toLowerCase() === n)
  return p ? p.role : 'guest'
}

/** Permissions of a role (configured row or the default), plus the person's extra permissions. */
export function permissionsOf(role: AccessRole, name?: string, s: AccessSettings = installSettings().settings): Set<Permission> {
  if (role === 'owner') return new Set(PERMISSIONS)
  const row = s.permissions.roles?.[role] ?? DEFAULT_ROLE_PERMISSIONS[role]
  const out = new Set<Permission>(row)
  if (role === 'guest') return out // guests never get extras
  const n = name?.trim().toLowerCase()
  const p = n ? s.people.find((x) => x.minecraftName.toLowerCase() === n) : undefined
  for (const x of p?.permissions ?? []) out.add(x)
  return out
}

/** May this verified name do `perm`? Unknown / unverified names are guests. */
export function can(name: string | undefined, perm: Permission, s: AccessSettings = installSettings().settings): boolean {
  return permissionsOf(roleOf(name, s), name, s).has(perm)
}

const MC_NAME = /^[A-Za-z0-9_]{1,16}$/
const obj = (v: unknown): Record<string, unknown> | undefined => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined)
const perms = (v: unknown): Permission[] => (Array.isArray(v) ? v.filter((p): p is Permission => (PERMISSIONS as readonly string[]).includes(p as string)) : [])

/**
 * Görev 31 (C1): every Minecraft name that may do `perm`: the owner (`owner.minecraftName`) and the people, each
 * asked through `can()`, so the role table, a custom `permissions.roles` row and `people[].permissions` count the
 * same way as in the supervisor. Takes the parsed settings or a raw config.json: every read is defensive; a person
 * whose role is not owner / trusted / friend / guest (a typo, "Guest", "admin") is a guest, no role is a friend (the
 * schema default). Original spelling, owner first, then people in order, without case duplicates.
 * `mcmate mcp` passes namesWith('grantAccess', config) to plugin mode (MCMATE_GRANT_LIMITS "granters").
 */
export function namesWith(perm: Permission, cfg: unknown): string[] {
  const c = obj(cfg) ?? {}
  const name = (v: unknown): string | undefined => (typeof v === 'string' && MC_NAME.test(v.trim()) ? v.trim() : undefined)
  const ownerName = name(obj(c.owner)?.minecraftName)
  const people: Settings['people'] = []
  for (const raw of Array.isArray(c.people) ? c.people : []) {
    const p = obj(raw)
    const n = name(p?.minecraftName)
    if (!p || !n) continue
    const role = p.role === undefined || p.role === null ? 'friend' : p.role
    if (!(PERSON_ROLES as readonly unknown[]).includes(role)) continue // unknown role: a guest (not listed)
    people.push({ ...(p as object), minecraftName: n, role: role as PersonRole, permissions: perms(p.permissions) } as Settings['people'][number])
  }
  const rolesRaw = obj(obj(c.permissions)?.roles)
  const roles: Partial<Record<PersonRole, Permission[]>> = {}
  for (const r of PERSON_ROLES) if (Array.isArray(rolesRaw?.[r])) roles[r] = perms(rolesRaw[r])
  const s = { owner: { ...(obj(c.owner) ?? {}), minecraftName: ownerName }, people, permissions: { ...(obj(c.permissions) ?? {}), roles } } as unknown as AccessSettings
  const out = new Map<string, string>()
  for (const n of [ownerName, ...people.map((p) => p.minecraftName)]) {
    if (!n || out.has(n.toLowerCase())) continue
    if (can(n, perm, s)) out.set(n.toLowerCase(), n)
  }
  return [...out.values()]
}

/**
 * Görev 20 (G4): `permissions.guests` — what happens to an unverified (guest) human message.
 * 'ignore': not given to the model; 'chat' (default): reaches the model, the guest turn may only chat;
 * 'basic': like chat plus read-only status/info tools (permissions.ts GUEST_BASIC_TOOLS).
 */
export function guestPolicy(s: Pick<Settings, 'permissions'> = installSettings().settings): 'ignore' | 'chat' | 'basic' {
  const g = s.permissions?.guests
  return g === 'ignore' || g === 'basic' ? g : 'chat'
}

/**
 * Görev 20 (G4): `permissions.grant` limits for grant_permission (they can only narrow the MCP ceilings: 1440 min,
 * radius 16). maxLongMinutes: the longest grant when the owner grants (others: maxMinutes). Unset fields → undefined.
 */
export function grantLimits(s: Pick<Settings, 'permissions'> = installSettings().settings): {
  defaultMinutes?: number
  maxMinutes?: number
  maxLongMinutes?: number
  maxRadius?: number
} {
  const g = s.permissions?.grant ?? {}
  return { defaultMinutes: g.defaultMinutes, maxMinutes: g.maxMinutes, maxLongMinutes: g.maxLongMinutes, maxRadius: g.maxRadius }
}
