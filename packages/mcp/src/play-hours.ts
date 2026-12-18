// Gorev 20 W4: play hours in plugin mode (the settings `playHours[]`, passed by `mcmate mcp` as MCMATE_PLAY_HOURS JSON).
// Same rule as the supervisor's supervisor/src/play-hours.ts (the MCP package cannot import it): each window is
// { days?: ['mon'..'sun'], from: 'HH:MM', to: 'HH:MM' }. from < to: same day; from > to: crosses midnight (the part
// after midnight belongs to the next day, so `days` names the day the window STARTS); from == to: the whole day.
// No list / empty list: always open. Time zone: MCMATE_TIMEZONE, else the system zone. Pure helpers, no I/O.

export const PLAY_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
export type PlayDay = (typeof PLAY_DAYS)[number]
export interface PlayWindow {
  days?: readonly PlayDay[]
  from: string
  to: string
}

const HHMM = /^([01]?\d|2[0-3]):([0-5]\d)$/
const mins = (hhmm: string): number => {
  const [h, m] = hhmm.split(':').map(Number)
  return (h ?? 0) * 60 + (m ?? 0)
}

/**
 * Parses the MCMATE_PLAY_HOURS value; anything malformed is dropped. An empty result alone does not say whether the
 * value was absent or broken: callers that gate on it must also ask playHoursProblem (Gorev 26).
 */
export function parsePlayHours (raw: string | undefined): PlayWindow[] {
  if (!raw || !raw.trim()) return []
  let value: unknown
  try { value = JSON.parse(raw) } catch { return [] }
  if (!Array.isArray(value)) return []
  const out: PlayWindow[] = []
  for (const w of value) {
    if (!w || typeof w !== 'object') continue
    const { from, to, days } = w as { from?: unknown, to?: unknown, days?: unknown }
    if (typeof from !== 'string' || typeof to !== 'string' || !HHMM.test(from) || !HHMM.test(to)) continue
    const dayList = Array.isArray(days) ? days.filter((d): d is PlayDay => (PLAY_DAYS as readonly string[]).includes(String(d))) : undefined
    out.push({ from, to, ...(dayList && dayList.length ? { days: dayList } : {}) })
  }
  return out
}

/**
 * Gorev 26: what is wrong with a MCMATE_PLAY_HOURS value, or undefined when it is absent, an empty list or fully
 * valid. `closed: true` = the value is set but yields no usable window (not JSON, not a list, every window malformed):
 * before this the gate read that as "always open", so a typo silently switched the play hours off. Callers refuse
 * actions instead. `closed: false` = some windows were dropped and the rest still apply (narrower, so only a warning).
 * The message never repeats the value.
 */
export function playHoursProblem (raw: string | undefined): { closed: boolean, message: string } | undefined {
  if (!raw || !raw.trim()) return undefined
  let value: unknown
  try { value = JSON.parse(raw) } catch { return { closed: true, message: 'MCMATE_PLAY_HOURS is not valid JSON' } }
  if (!Array.isArray(value)) return { closed: true, message: 'MCMATE_PLAY_HOURS is not a list of { from, to, days? } windows' }
  if (value.length === 0) return undefined
  const valid = parsePlayHours(raw).length
  if (valid === 0) return { closed: true, message: `MCMATE_PLAY_HOURS has no valid window (${value.length} given; from/to must be HH:MM)` }
  if (valid < value.length) return { closed: false, message: `MCMATE_PLAY_HOURS: ${value.length - valid} of ${value.length} windows are malformed and were dropped (from/to must be HH:MM)` }
  return undefined
}

/** Local weekday index (0 = Sunday) and minute of the day in `tz` (undefined: system zone). */
export function localClock (now: Date, tz?: string): { day: number, minute: number } {
  const parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(now)
  const get = (t: string): string => parts.find((p) => p.type === t)?.value ?? ''
  const day = (PLAY_DAYS as readonly string[]).indexOf(get('weekday').toLowerCase().slice(0, 3))
  return { day: day < 0 ? 0 : day, minute: (Number(get('hour')) % 24) * 60 + Number(get('minute')) }
}

function openAt (list: readonly PlayWindow[], w: number): boolean {
  const day = Math.floor(w / 1440) % 7
  const m = w % 1440
  const prev = (day + 6) % 7
  return list.some((win) => {
    const f = mins(win.from)
    const t = mins(win.to)
    const on = (d: number): boolean => !win.days || win.days.length === 0 || win.days.includes(PLAY_DAYS[d]!)
    if (f === t) return on(day)
    if (f < t) return on(day) && m >= f && m < t
    return (on(day) && m >= f) || (on(prev) && m < t)
  })
}

/** Is `now` inside the play hours? Empty / missing list: always open. */
export function playHoursOpen (list: readonly PlayWindow[] | undefined, now: Date, tz?: string): boolean {
  if (!list || list.length === 0) return true
  const c = localClock(now, tz)
  return openAt(list, c.day * 1440 + c.minute)
}

/** MCMATE_TIMEZONE when it is a valid IANA zone; otherwise undefined (system zone). */
export function policyTimeZone (env: NodeJS.ProcessEnv = process.env): string | undefined {
  const tz = env.MCMATE_TIMEZONE?.trim()
  if (!tz) return undefined
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz })
    return tz
  } catch {
    return undefined
  }
}

/**
 * Gorev 26: MCMATE_TIMEZONE is set but is not an IANA zone, so policyTimeZone fell back to the system zone (play
 * hours would then be judged in a zone the user did not ask for). Undefined when the value is absent or valid.
 */
export function timeZoneProblem (env: NodeJS.ProcessEnv = process.env): string | undefined {
  const tz = env.MCMATE_TIMEZONE?.trim()
  if (!tz || policyTimeZone(env)) return undefined
  return `MCMATE_TIMEZONE "${tz.replace(/[^\w/+-]/g, '?').slice(0, 40)}" is not a valid IANA time zone (example: Europe/Istanbul); using the system time zone`
}
