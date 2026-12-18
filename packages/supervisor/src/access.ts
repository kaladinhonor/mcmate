// Görev 15 EK 2: owner / friend / guest roles (one table for every channel and for MCP plugin mode).
// Identity is resolved first (Discord id, chat identities, verified in-game UUID); this module only answers
// "which role does this verified name have" and "may that role do X". Unverified senders are always guests.
import { installSettings } from './config.js'
import { PERMISSIONS, type Permission, type PersonRole, type Settings } from './settings/schema.js'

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
