// Connection decision and login budget that survive a process restart (A05-2).
//
// Contract (read by the supervisor status code and the launcher's
// connection reset option): the file is `MCMATE_STATE_FILE` (older name `MCAI_STATE_FILE`) or
// `${AGENT_DB}.baglanti.json`, written atomically (tmp + rename):
//   { "state": "online|reconnecting|stopped_<reason>", "reason": "...",
//     "at": "<ISO>", "permanent": bool, "loginAttempts": ["<ISO>", ...] }
// A permanent stop (someone else on the shared account, ban, captcha/failed
// bot verification, the owner's account, anti-cheat, staff kick) blocks every
// login of every later process until a human deletes the file. The login
// budget (at most N logins per rolling hour, minimum gap per attempt) also
// carries over, so restarting the supervisor/CLI cannot bypass the ladder.

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { atomicWriteFileSync } from './atomic-write.js'
import { isPermanentStop } from './kick-policy.js'
import { maskSecrets } from './secrets.js'

export interface PersistedConnectionState {
  state: string
  reason: string
  at: string
  permanent: boolean
  loginAttempts: string[]
}

export const LOGIN_WINDOW_MS = 60 * 60_000
/** public_strict: logins per rolling hour across processes. */
export const STRICT_LOGINS_PER_HOUR = 4

export function resolveStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = (env.MCMATE_STATE_FILE ?? env.MCAI_STATE_FILE)?.trim()
  if (explicit) return resolve(explicit)
  return resolve(`${env.AGENT_DB ?? './data/agent.sqlite'}.baglanti.json`)
}

/** Read the file; a missing or corrupt file means "no decision" (with a reason for the log). */
export function readConnectionState(file: string): { value?: PersistedConnectionState; problem?: string } {
  let raw: string
  try { raw = readFileSync(file, 'utf8') } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? {} : { problem: `unreadable: ${maskSecrets(error)}` }
  }
  try {
    const parsed = JSON.parse(raw) as Partial<PersistedConnectionState>
    if (!parsed || typeof parsed !== 'object' || typeof parsed.state !== 'string') return { problem: 'invalid content' }
    return {
      value: {
        state: parsed.state,
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
        at: typeof parsed.at === 'string' ? parsed.at : new Date(0).toISOString(),
        // The stop list decides: a hand-edited "permanent:false" cannot unlock a ban.
        permanent: parsed.permanent === true || isPermanentStop(parsed.state),
        loginAttempts: Array.isArray(parsed.loginAttempts) ? parsed.loginAttempts.filter((entry): entry is string => typeof entry === 'string') : []
      }
    }
  } catch {
    return { problem: 'invalid JSON' }
  }
}

/**
 * Atomic write: a crash mid-write leaves the old file, never half a JSON. Gorev 26 (A40): the rename is retried on a
 * transient Windows lock (atomic-write.ts), so a permanent stop or the login budget is not lost to a virus scanner.
 */
export function writeConnectionState(file: string, value: PersistedConnectionState): void {
  atomicWriteFileSync(file, `${JSON.stringify(value, null, 2)}\n`)
}

export function attemptTimes(state: PersistedConnectionState | undefined, now: number, windowMs = LOGIN_WINDOW_MS): number[] {
  return (state?.loginAttempts ?? [])
    .map((iso) => Date.parse(iso))
    .filter((at) => Number.isFinite(at) && at <= now + 60_000 && now - at < windowMs)
    .sort((a, b) => a - b)
}

export interface BootDecision {
  /** Do not log in at all (permanent stop). */
  blocked: boolean
  /** Wait this long before the first login (budget / minimum gap). */
  delayMs: number
  /** State to show while waiting or blocked. */
  state?: string
  reason?: string
  /** True when the rule was only reported (local profile). */
  warnOnly: boolean
  warnings: string[]
}

/**
 * Decide the first login of a new process from the persisted state.
 * `enforce` is true on a real (non-loopback) public_strict server; otherwise
 * the same findings are only reported.
 */
export function decideBoot(state: PersistedConnectionState | undefined, now: number, options: { enforce: boolean; schedule: number[]; maxPerHour: number }): BootDecision {
  const warnings: string[] = []
  let blocked = false
  let delayMs = 0
  let shownState: string | undefined
  let reason: string | undefined
  if (state && state.state.startsWith('stopped') && (state.permanent || isPermanentStop(state.state))) {
    blocked = true
    shownState = state.state
    reason = `persisted stop since ${state.at}: ${state.reason}`.slice(0, 300)
    warnings.push(`persisted permanent stop ${state.state} (${state.at}); delete the connection state file to allow logins again`)
  } else {
    const attempts = attemptTimes(state, now)
    if (attempts.length >= options.maxPerHour) {
      const freesAt = attempts[attempts.length - options.maxPerHour]! + LOGIN_WINDOW_MS
      delayMs = Math.max(delayMs, freesAt - now)
      warnings.push(`login budget used: ${attempts.length} logins in the last hour (max ${options.maxPerHour})`)
    }
    if (attempts.length > 0 && options.schedule.length > 0) {
      const gap = options.schedule[Math.min(attempts.length - 1, options.schedule.length - 1)]!
      const wait = attempts[attempts.length - 1]! + gap - now
      if (wait > 0) {
        delayMs = Math.max(delayMs, wait)
        warnings.push(`last login ${Math.round((now - attempts[attempts.length - 1]!) / 1000)}s ago; minimum gap ${Math.round(gap / 1000)}s`)
      }
    }
    if (delayMs > 0) { shownState = 'reconnecting'; reason = warnings.join('; ') }
  }
  if (!options.enforce) return { blocked: false, delayMs: 0, warnOnly: warnings.length > 0, warnings }
  return { blocked, delayMs, state: shownState, reason, warnOnly: false, warnings }
}

/** Small writer bound to one file; every state change and login attempt goes through it. */
export class ConnectionStateStore {
  private attempts: number[]
  private current: PersistedConnectionState | undefined
  private failures = 0

  constructor(readonly file: string, initial: PersistedConnectionState | undefined, private readonly log: (line: string) => void = () => undefined) {
    this.current = initial
    this.attempts = attemptTimes(initial, Date.now())
  }

  loginAttempts(now = Date.now()): number[] {
    this.attempts = this.attempts.filter((at) => now - at < LOGIN_WINDOW_MS)
    return [...this.attempts]
  }

  recordLogin(at = Date.now(), reason = 'login attempt'): void {
    this.attempts.push(at)
    this.save('reconnecting', reason, at)
  }

  setState(state: string, reason = '', at = Date.now()): void {
    this.save(state, reason, at)
  }

  snapshot(): PersistedConnectionState | undefined {
    return this.current
  }

  private save(state: string, reason: string, at: number): void {
    const value: PersistedConnectionState = {
      state,
      reason: maskSecrets(reason).slice(0, 300),
      at: new Date(at).toISOString(),
      permanent: isPermanentStop(state),
      loginAttempts: this.loginAttempts(at).map((ms) => new Date(ms).toISOString())
    }
    this.current = value
    try {
      writeConnectionState(this.file, value)
      this.failures = 0
    } catch (error) {
      this.failures++
      if (this.failures === 1 || this.failures % 50 === 0) this.log(`[mcp-state] cannot write ${this.file} (${this.failures}x): ${maskSecrets(error)}`)
    }
  }
}
