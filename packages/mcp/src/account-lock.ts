// Account lock: the bot must never play on a forbidden Minecraft account
// (for example the owner's own account). With Microsoft auth the profile name is
// only known after prismarine-auth returns the token, but before the TCP
// connection to the server is opened: minecraft-protocol emits `session` and
// then calls `options.connect(client)` synchronously. A `session` listener that
// throws makes the authenticate() promise reject before connect is called, so
// the server never sees a login attempt from that account.

// Empty by default: the supervisor passes `owner.forbiddenAccounts` (the owner's own account included)
// through FORBIDDEN_ACCOUNTS.
export const DEFAULT_FORBIDDEN_ACCOUNTS: readonly string[] = Object.freeze([])

export function parseForbiddenAccounts(raw: string | undefined): string[] {
  const source = raw == null || raw.trim() === '' ? DEFAULT_FORBIDDEN_ACCOUNTS : raw.split(',')
  // The default lock can be extended but never removed: an empty or "none"
  // value still keeps the default accounts forbidden (none unless configured).
  const names = [...source, ...DEFAULT_FORBIDDEN_ACCOUNTS].map((name) => name.trim().toLowerCase()).filter((name) => name && name !== 'none')
  return [...new Set(names)]
}

export function isForbiddenAccount(name: string | undefined | null, forbidden: string[]): boolean {
  return !!name && forbidden.includes(String(name).trim().toLowerCase())
}

export class ForbiddenAccountError extends Error {
  readonly code = 'FORBIDDEN_ACCOUNT'
  constructor(readonly profileName: string) {
    super(`FORBIDDEN_ACCOUNT: the Microsoft login returned the profile "${profileName}", which the bot must never use (FORBIDDEN_ACCOUNTS). Not connecting; sign in with the bot's own account (delete the token cache in MINECRAFT_PROFILES_FOLDER and log in again in a private browser window).`)
    this.name = 'ForbiddenAccountError'
  }
}

interface SessionEmitter {
  on(event: 'session', listener: (session: any) => void): unknown
  username?: string
}

/**
 * Throw from the `session` event when the authenticated profile is forbidden.
 * `onBlocked` runs first (logging/events) and must not throw.
 */
export function installAccountLock(client: SessionEmitter, forbidden: string[], onBlocked?: (name: string) => void): void {
  client.on('session', (session: any) => {
    const name = String(session?.selectedProfile?.name ?? client.username ?? '')
    if (!isForbiddenAccount(name, forbidden)) return
    try { onBlocked?.(name) } catch { /* reporting must not unlock */ }
    throw new ForbiddenAccountError(name)
  })
}
