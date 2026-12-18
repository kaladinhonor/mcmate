// Görev 20 (A12/C08): settings `playHours[]` — when the bot may start new work. Pure helpers (no I/O).
// Each window: { days?: ['mon'..'sun'], from: 'HH:MM', to: 'HH:MM' }. from < to: same day; from > to: crosses
// midnight (the part after midnight belongs to the next day, so `days` names the day the window STARTS);
// from == to: the whole day. No list / empty list: always open. Time zone: MCMATE_TIMEZONE, else the system zone.

export const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
export type Day = (typeof DAYS)[number]
export interface PlayWindow {
  days?: readonly Day[]
  from: string
  to: string
}

const mins = (hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

/** Local weekday index (0 = Sunday) and minute of the day in `tz` (undefined: system zone). */
export function localClock(now: Date, tz?: string): { day: number; minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? ''
  const day = DAYS.indexOf(get('weekday').toLowerCase().slice(0, 3) as Day)
  return { day: day < 0 ? 0 : day, minute: (Number(get('hour')) % 24) * 60 + Number(get('minute')) }
}

/** Is minute-of-week `w` (0 = Sunday 00:00) inside one of the windows? */
function openAt(list: readonly PlayWindow[], w: number): boolean {
  const day = Math.floor(w / 1440) % 7
  const m = w % 1440
  const prev = (day + 6) % 7
  return list.some((win) => {
    const f = mins(win.from), t = mins(win.to)
    const on = (d: number) => !win.days || win.days.length === 0 || win.days.includes(DAYS[d]!)
    if (f === t) return on(day)
    if (f < t) return on(day) && m >= f && m < t
    return (on(day) && m >= f) || (on(prev) && m < t)
  })
}

/**
 * Current state and milliseconds until it changes (null: never changes within a week, e.g. no windows).
 * The zone offset is taken once (a DST change shifts the result by at most an hour; callers re-check often).
 */
export function playHoursState(list: readonly PlayWindow[] | undefined, now: Date, tz?: string): { open: boolean; msUntilChange: number | null } {
  if (!list || list.length === 0) return { open: true, msUntilChange: null }
  const c = localClock(now, tz)
  const w0 = c.day * 1440 + c.minute
  const open = openAt(list, w0)
  const secIntoMinute = now.getUTCSeconds() * 1000 + now.getUTCMilliseconds()
  for (let i = 1; i <= 7 * 1440; i++) {
    if (openAt(list, (w0 + i) % (7 * 1440)) !== open) return { open, msUntilChange: i * 60_000 - secIntoMinute }
  }
  return { open, msUntilChange: null }
}

/**
 * Release fix 26 (class 5): MCMATE_TIMEZONE is set but is not an IANA zone. The message for the one-time notice, or
 * null when the variable is unset or valid. Pure (the value is reduced to a safe, short form).
 */
export function policyTimeZoneProblem(env: NodeJS.ProcessEnv = process.env): string | null {
  const tz = env.MCMATE_TIMEZONE?.trim()
  if (!tz) return null
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return null
  } catch {
    return `MCMATE_TIMEZONE "${tz.replace(/[^\w/+-]/g, '?').slice(0, 40)}" is not a valid IANA time zone (example: Europe/Istanbul); play hours and the daily/monthly budget use the system time zone`
  }
}

const zoneWarned = new Set<string>()
function warnZoneOnce(message: string): void {
  if (zoneWarned.has(message)) return
  zoneWarned.add(message)
  process.emitWarning(message, { code: 'POLICY_TIMEZONE_WARNING' })
}

/**
 * Time zone for play hours and the spend ledger's day/month keys. An invalid MCMATE_TIMEZONE still falls back to the
 * system zone (refusing to run over a typo would be worse), but no longer silently: the first use in a process says
 * so once (`warn` is the sink; default one Node process warning per distinct value), in every process that applies
 * the policy (supervisor, plugin companion).
 */
export function policyTimeZone(env: NodeJS.ProcessEnv = process.env, warn: (message: string) => void = warnZoneOnce): string | undefined {
  const tz = env.MCMATE_TIMEZONE?.trim()
  if (!tz) return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    const problem = policyTimeZoneProblem(env)
    if (problem) {
      try {
        warn(problem)
      } catch {
        /* a failing sink must not change the zone decision */
      }
    }
    return undefined
  }
}
