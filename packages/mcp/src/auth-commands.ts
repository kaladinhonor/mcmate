// Account (login plugin) command names, shared by the chat guard (chat-safety.ts, never sent for the
// model) and secret masking (secrets.ts, arguments never logged). One list so the two cannot drift
// (Gorev 20 A46(1)). Server prompt recognition (server-login.ts) has its own patterns.

/** Commands whose arguments are passwords (masked in logs). */
export const AUTH_SECRET_COMMAND_NAMES = [
  'register', 'reg', 'login', 'log', 'l', 'changepassword', 'changepass', 'cp', 'unregister', 'unreg',
  'kayit', 'kayıt', 'giris', 'giriş', 'sifre', 'şifre'
] as const

/** Account commands without a password argument (still never sent for the model). */
const AUTH_OTHER_COMMAND_NAMES = ['premium', 'cracked', '2fa', 'totp', 'email'] as const

/**
 * Command names without the slash; matched case-insensitively, optionally after a `plugin:` namespace. Built from the
 * password list so a new login command is both blocked and masked.
 */
export const AUTH_COMMAND_NAMES: ReadonlyArray<typeof AUTH_SECRET_COMMAND_NAMES[number] | typeof AUTH_OTHER_COMMAND_NAMES[number]> =
  Object.freeze([...AUTH_SECRET_COMMAND_NAMES, ...AUTH_OTHER_COMMAND_NAMES])

/** Optional `/plugin:` namespace before a command name (Bukkit `/authme:login`). */
export const COMMAND_NAMESPACE = String.raw`(?:[a-z0-9_.-]+:)?`

export const authCommandAlternation = (names: readonly string[]): string =>
  [...names].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
