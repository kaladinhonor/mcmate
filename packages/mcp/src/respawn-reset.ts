// Respawn reset (Gorev 18, U2): after a respawn (death or dimension change) the server does not resend the default
// air supply (1.19.3+ omits default metadata) and re-sends kept effects only after the respawn packet. Without a
// reset the bot keeps air 0 after drowning (perception "air 0", setback-guard emergency moves) and stale effects
// (poison). Idea from mineflayer #4262 / #4248 (MIT, PrismarineJS); rewritten, no code copied.
// Off: MCAI_RESPAWN_RESET=0.
export interface RespawnResettable {
  oxygenLevel?: number
  entity?: { effects?: Record<string, unknown> } | null
}

export function respawnResetEnabled (env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.MCAI_RESPAWN_RESET ?? '').trim() !== '0'
}

/** Resets air to full and clears effects; returns the new oxygen level. */
export function applyRespawnReset (bot: RespawnResettable): number {
  bot.oxygenLevel = 20
  if (bot.entity) bot.entity.effects = {}
  return 20
}

/**
 * Listens for respawn/login on the raw client. onReset receives the new air level so the caller's own
 * cached value (events.ts selfOxygenLevel) follows. Registered after mineflayer's plugins, so it runs last.
 */
export function installRespawnReset (client: { on: (event: string, fn: (...args: any[]) => void) => unknown }, bot: RespawnResettable, onReset: (air: number) => void, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!respawnResetEnabled(env)) return false
  const reset = (): void => { onReset(applyRespawnReset(bot)) }
  client.on('respawn', reset)
  client.on('login', reset)
  return true
}
