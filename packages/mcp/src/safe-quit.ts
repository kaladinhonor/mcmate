// Gorev 7 E1 (MCP side): safe quit gate. KARARLAR "Guvenli cikis proseduru": never log out under a
// combat tag on a PvP server (combat-log = items lost). Order: stop the running work, wait while the bot
// was hit by a player or a mob in the last ~30 s (or a defend/flee reflex is fighting) - the reflexes keep
// running meanwhile - at most maxWait, close open windows, then quit. Used by the status endpoint
// (POST /safe-quit, the supervisor's stop()) and, shorter, by the MCP's own shutdown (stdin closed,
// SIGTERM). MCMATE_SAFE_QUIT=0 (older name MCAI_GUVENLI_CIKIS): old immediate quit.
// Pure: clock, sleep and the bot are injected (safe-quit.test.ts).

export const SAFE_QUIT_DEFAULT_SEC = 60
export const SAFE_QUIT_MAX_SEC = 120
export const SAFE_QUIT_SHUTDOWN_DEFAULT_SEC = 20
export const COMBAT_TAG_DEFAULT_SEC = 30

export interface CombatSnapshot {
  /** Last damage with a known attacker (player or mob/projectile). */
  lastHit?: { at: number; player: boolean }
  /** A defend/flee reflex is fighting right now, or a player attacker is still tracked. */
  fighting?: boolean
  /** In lava or burning: logging out there means rejoining there (E1 plan). */
  hazard?: boolean
}

export type SafeQuitReason = 'temiz' | 'savas_bitti' | 'zaman_asimi' | 'bagli_degil' | 'baglanti_koptu' | 'kapali' | 'hata'

export interface SafeQuitResult {
  ok: boolean
  bekledMs: number
  neden: SafeQuitReason
  /** What kept the bot waiting (last check), for the log. */
  etiket?: 'pvp' | 'dusman' | 'savas' | 'tehlike'
}

export interface SafeQuitDeps {
  now(): number
  sleep(ms: number): Promise<void>
  connected(): boolean
  /** Stop the background job / tool skills (not a running reflex). */
  cancelWork(): Promise<unknown>
  combat(): CombatSnapshot
  closeWindows(): Promise<unknown>
  quit(): Promise<unknown>
  log?(line: Record<string, unknown>): void
}

export interface SafeQuitOptions {
  enabled: boolean
  maxWaitMs: number
  combatTagMs: number
  pollMs: number
}

const num = (value: unknown): number | undefined => {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : typeof value === 'number' ? value : NaN
  return Number.isFinite(n) ? n : undefined
}

/** maxBekleSn from the request body: default 60, clamped to 0..120. */
export function clampWaitSec(value: unknown, fallback = SAFE_QUIT_DEFAULT_SEC): number {
  const n = num(value)
  if (n === undefined) return fallback
  return Math.max(0, Math.min(SAFE_QUIT_MAX_SEC, n))
}

export function safeQuitOptions(env: NodeJS.ProcessEnv, maxWaitSec: number): SafeQuitOptions {
  const tag = num(env.MCMATE_COMBAT_TAG_SEC ?? env.MCAI_SAVAS_ETIKETI_SN)
  return {
    enabled: (env.MCMATE_SAFE_QUIT ?? env.MCAI_GUVENLI_CIKIS) !== '0',
    maxWaitMs: Math.round(clampWaitSec(maxWaitSec) * 1000),
    combatTagMs: Math.round((tag !== undefined && tag >= 0 ? Math.min(tag, 120) : COMBAT_TAG_DEFAULT_SEC) * 1000),
    pollMs: 1000
  }
}

/** Shutdown-path gate length: MCMATE_SAFE_QUIT_CLOSE_SEC (older name MCAI_GUVENLI_CIKIS_KAPANIS_SN; default 20, 0 = off). */
export function shutdownWaitSec(env: NodeJS.ProcessEnv): number {
  return clampWaitSec(env.MCMATE_SAFE_QUIT_CLOSE_SEC ?? env.MCAI_GUVENLI_CIKIS_KAPANIS_SN, SAFE_QUIT_SHUTDOWN_DEFAULT_SEC)
}

/** Why the bot must not log out now; undefined = free to go. */
export function combatTag(snapshot: CombatSnapshot, now: number, combatTagMs: number): SafeQuitResult['etiket'] | undefined {
  const hit = snapshot.lastHit
  if (hit && now - hit.at < combatTagMs) return hit.player ? 'pvp' : 'dusman'
  if (snapshot.fighting) return 'savas'
  if (snapshot.hazard) return 'tehlike'
  return undefined
}

export async function runSafeQuit(deps: SafeQuitDeps, options: SafeQuitOptions): Promise<SafeQuitResult> {
  const started = deps.now()
  const log = (line: Record<string, unknown>): void => { try { deps.log?.(line) } catch { /* logging must not block the quit */ } }
  if (!deps.connected()) return { ok: true, bekledMs: 0, neden: 'bagli_degil' }
  try { await deps.cancelWork() } catch { /* best effort */ }
  if (!options.enabled) {
    try { await deps.quit() } catch { return { ok: false, bekledMs: 0, neden: 'hata' } }
    return { ok: true, bekledMs: 0, neden: 'kapali' }
  }
  let tag = combatTag(deps.combat(), deps.now(), options.combatTagMs)
  const firstTag = tag
  if (tag) log({ faz: 'bekle', etiket: tag, maxBekleMs: options.maxWaitMs })
  while (tag && deps.now() - started < options.maxWaitMs) {
    await deps.sleep(Math.min(options.pollMs, Math.max(1, options.maxWaitMs - (deps.now() - started))))
    if (!deps.connected()) return { ok: true, bekledMs: deps.now() - started, neden: 'baglanti_koptu', etiket: firstTag }
    tag = combatTag(deps.combat(), deps.now(), options.combatTagMs)
  }
  const waited = deps.now() - started
  try { await deps.closeWindows() } catch { /* best effort */ }
  try { await deps.quit() } catch {
    log({ faz: 'hata', bekledMs: waited })
    return { ok: false, bekledMs: waited, neden: 'hata', ...(tag ? { etiket: tag } : {}) }
  }
  const result: SafeQuitResult = tag
    ? { ok: false, bekledMs: waited, neden: 'zaman_asimi', etiket: tag }
    : { ok: true, bekledMs: waited, neden: firstTag ? 'savas_bitti' : 'temiz', ...(firstTag ? { etiket: firstTag } : {}) }
  log({ faz: 'cikti', ...result })
  return result
}

/** One quit at a time: a second request while one is running gets the same result. */
export function singleFlight<T>(fn: (...args: any[]) => Promise<T>): (...args: any[]) => Promise<T> {
  let running: Promise<T> | undefined
  return (...args: any[]) => {
    running ??= fn(...args).finally(() => { running = undefined })
    return running
  }
}
