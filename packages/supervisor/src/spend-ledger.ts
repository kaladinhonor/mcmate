// Görev 20 (A12/C09): persistent day/month spend ledger for budgets.dailyUsd / budgets.monthlyUsd. Totals survive a
// restart (the hourly counters in gate.ts restart every hour). Scope: player model + advisor (research included).
// File: <data>/spend-ledger.json — { version: 1, days: { 'YYYY-MM-DD': {player, advisor} }, months: { 'YYYY-MM': {...} } }.
// Day/month keys use the policy time zone (MCMATE_TIMEZONE, else the system zone). Old days/months are pruned.
//
// Release fix 26 (Y07 / Y20 / B13): the ledger fails CLOSED.
//  - A file that exists but cannot be read, is not JSON, or holds anything but finite numbers >= 0 sets `fault`
//    ('unreadable' | 'corrupt' | 'invalid-shape'). The bad file is never overwritten: it is moved to
//    `<file>.corrupt-<timestamp>` and the last good copy (`<file>.bak`) takes its place; without a usable backup the
//    file stays where it is and the fault stays until the owner repairs or deletes it. Callers (runtime-policy.ts,
//    plugin-companion.ts, `mcmate doctor`) treat a fault as "budget cannot be enforced: no paid call".
//  - A write that fails sets `fault` = 'write-failed' until a later write succeeds (retried every few seconds).
//  - Two processes may write the same file (standalone supervisor, plugin event hub): every add() re-reads the file
//    under a lock file, adds its own delta and writes atomically; reads reload when the file changed on disk.
//  MCMATE_LEDGER_FAIL_OPEN=1: old behaviour (a bad file counts as an empty ledger and is overwritten, no fault).
//  MCMATE_LEDGER_LOCK=0: no lock file (the re-read + merge still happens; two writers can then lose spend).
//
// Release fix 26, round 3 (adversarial review K4):
//  - Bucket keys must be 'YYYY-MM-DD' (days) / 'YYYY-MM' (months) and a bucket may only hold `player` / `advisor`:
//    a misspelt field or key used to load without a fault and count as zero. Now 'invalid-shape'.
//  - A month that holds less than the sum of its days is raised to that sum (the two are always written together, so
//    a lower month is a damaged file; the higher number is the safe one).
//  - A missing ledger file next to a usable `<file>.bak` starts from the backup instead of from zero (a crash between
//    moving the corrupt file aside and writing the repaired one, or a deleted file). To reset the ledger delete both
//    files. MCMATE_LEDGER_BAK_RESTORE=0: old behaviour (a missing file is an empty ledger).
//  - Repair order: the corrupt file is copied aside first and then replaced atomically, so the ledger path is never
//    empty in between.
//  - A lock file whose mtime lies in the future (clock set back) goes stale like an old one.
//  - A UTF-8 byte order mark in front of the JSON is accepted (editors add it).
//
// Görev 29 (Z01, read side): the hold marker `<file>.hold` (JSON {v:1, reason, since, detail}; shared contract with
// tools/mcmate/colab-state.mjs and `mcmate doctor`). While it EXISTS (whatever it holds) the totals are not trusted:
// `fault` = 'held', so no paid turn starts, until the owner checks the totals against the provider dashboards, fixes
// the ledger if needed and deletes the marker (seen without a restart). A ledger that took its numbers from `.bak`
// (corrupt or missing primary) writes the marker itself with reason 'recovered-from-backup': the backup can be older
// than the real spend. The marker is never overwritten (an existing reason and time stay); the read-only view never
// writes it. When it cannot be written this process keeps an in-memory hold (and tries again every few seconds).
// MCMATE_LEDGER_FAIL_OPEN=1: no hold at all (as before).
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteFileSync } from './atomic-write.js'

export type SpendKind = 'player' | 'advisor'
/** Why the ledger cannot be trusted (short reason code; shared contract with `mcmate doctor`). */
export type LedgerFault = 'unreadable' | 'corrupt' | 'invalid-shape' | 'held' | 'write-failed'
/** Reason codes of the hold marker (`<file>.hold`); this module writes only 'recovered-from-backup'. */
export const LEDGER_HOLD_RECOVERED = 'recovered-from-backup'
/** Path of the hold marker of a ledger file. */
export const ledgerHoldFile = (file: string): string => `${file}.hold`
type Bucket = Record<SpendKind, number>
interface LedgerFile {
  version: 1
  days: Record<string, Bucket>
  months: Record<string, Bucket>
}
interface Delta {
  kind: SpendKind
  usd: number
  day: string
}

const KEEP_DAYS = 62
const KEEP_MONTHS = 24
const KINDS: readonly SpendKind[] = ['player', 'advisor']
/** A lock file older than this belongs to a dead writer and is removed. */
export const LEDGER_LOCK_STALE_MS = 10_000
const LOCK_WAIT_MS = 600
const LOCK_STEP_MS = 15
/** A failed write / merge is retried at most this often from the read path. */
const RETRY_MS = 5_000
/** Lock timeouts in a row before the ledger reports 'write-failed'. */
const LOCK_MISSES_FAULT = 3

/** 'YYYY-MM-DD' in `tz` (undefined: system zone). */
export function dayKey(d: Date, tz?: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(d)
}

const empty = (): Bucket => ({ player: 0, advisor: 0 })
const emptyFile = (): LedgerFile => ({ version: 1, days: {}, months: {} })
const total = (b: Bucket | undefined) => (b ? b.player + b.advisor : 0)

function sleepSync(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

const DAY_KEY = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/
const MONTH_KEY = /^\d{4}-(?:0[1-9]|1[0-2])$/

/**
 * Buckets must be `{ player?: n, advisor?: n }` with finite n >= 0 (a missing kind counts as 0) under keys of the
 * given shape; an unknown field (wrong case, typo) or key shape is rejected too. Anything else: null.
 */
function parseBuckets(v: unknown, key: RegExp): Record<string, Bucket> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, Bucket> = {}
  for (const [k, raw] of Object.entries(v as Record<string, unknown>)) {
    if (!key.test(k)) return null
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
    if (Object.keys(raw).some((f) => !(KINDS as readonly string[]).includes(f))) return null
    const b = empty()
    for (const kind of KINDS) {
      const n = (raw as Record<string, unknown>)[kind]
      if (n === undefined) continue
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) return null
      b[kind] = n
    }
    out[k] = b
  }
  return out
}

/** Ledger text → validated data, or the reason it is rejected. */
export function parseLedger(raw: string): { data: LedgerFile } | { fault: 'corrupt' | 'invalid-shape' } {
  let j: unknown
  try {
    j = JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw)
  } catch {
    return { fault: 'corrupt' }
  }
  if (!j || typeof j !== 'object' || Array.isArray(j)) return { fault: 'invalid-shape' }
  const days = parseBuckets((j as { days?: unknown }).days, DAY_KEY)
  const months = parseBuckets((j as { months?: unknown }).months, MONTH_KEY)
  if (!days || !months) return { fault: 'invalid-shape' }
  // A month can never hold less than its days (old days are pruned, never the other way round).
  const sums: Record<string, Bucket> = {}
  for (const [day, b] of Object.entries(days)) {
    const m = (sums[day.slice(0, 7)] ??= empty())
    for (const kind of KINDS) m[kind] += b[kind]
  }
  for (const [month, sum] of Object.entries(sums)) {
    const m = (months[month] ??= empty())
    for (const kind of KINDS) if (sum[kind] > m[kind]) m[kind] = sum[kind]
  }
  return { data: { version: 1, days, months } }
}

type DiskRead = { data: LedgerFile } | { missing: true } | { fault: Exclude<LedgerFault, 'write-failed' | 'held'> }

export interface SpendLedgerOptions {
  now?: () => Date
  tz?: string
  /** Never writes, moves or locks anything (doctor's summary). */
  readOnly?: boolean
  /** Flags are read from here (default process.env). */
  env?: NodeJS.ProcessEnv
  /** Test: rename implementation handed to the atomic write. */
  renameSync?: (from: string, to: string) => void
}

export class SpendLedger {
  private data: LedgerFile = emptyFile()
  private readonly now: () => Date
  /** Deltas of this process that are not on disk yet (lock timeout / write error / faulted file). */
  private unsynced: Delta[] = []
  private loadFault: Exclude<LedgerFault, 'write-failed' | 'held'> | undefined
  /** Z01: the backup was used but the hold marker could not be written: this process stays held. */
  private memHold: { since: string; detail: string } | undefined
  private lastHoldAttempt = 0
  private writeFault = false
  private lockMisses = 0
  private lastAttempt = 0
  /** mtime/size/ctime of the file as this object last saw it ('' = never looked). */
  private sig = ''
  private readonly failOpen: boolean
  private readonly useLock: boolean
  private readonly readOnly: boolean
  private readonly bakRestore: boolean
  /**
   * Set when the backup copy took the ledger's place (for a log line): the path the corrupt file was kept at, or the
   * backup's own path when the ledger file was missing.
   */
  recoveredFrom: string | undefined
  /** Why the backup was used: the ledger file was 'corrupt' or 'missing'. */
  recoveredReason: 'corrupt' | 'missing' | undefined
  /** Copy of a corrupt file whose repair is not on disk yet (one copy per repair, however often the write is retried). */
  private asideOpen: string | undefined

  constructor(
    readonly file: string,
    private readonly o: SpendLedgerOptions = {},
  ) {
    this.now = o.now ?? (() => new Date())
    const env = o.env ?? process.env
    this.failOpen = env.MCMATE_LEDGER_FAIL_OPEN === '1'
    this.useLock = env.MCMATE_LEDGER_LOCK !== '0'
    this.readOnly = o.readOnly === true
    this.bakRestore = !this.failOpen && env.MCMATE_LEDGER_BAK_RESTORE !== '0'
    this.refresh(true)
    if (this.readOnly) return
    // A corrupt file is repaired from the backup right away (under the lock); without a backup the fault stays.
    // A missing file that was restored from the backup is written back the same way.
    if ((this.loadFault && this.loadFault !== 'unreadable') || this.recoveredReason === 'missing') this.sync()
    else if (!this.probeWritable()) this.writeFault = true
  }

  /**
   * Why the totals cannot be trusted right now (undefined: fine). Checked by every budget decision; a pending write
   * is retried here (at most every few seconds), so a short lock or a full disk heals without a restart.
   */
  get fault(): LedgerFault | undefined {
    if (this.failOpen) return undefined
    this.refresh()
    if (!this.readOnly && (this.writeFault || this.unsynced.length) && Date.now() - this.lastAttempt >= RETRY_MS) this.sync()
    if (this.memHold && Date.now() - this.lastHoldAttempt >= RETRY_MS) this.persistHold()
    // A hold outranks a write problem: it never heals by itself (the owner has to confirm the totals).
    return this.loadFault ?? (this.held() ? 'held' : this.writeFault ? 'write-failed' : undefined)
  }

  /** Z01: the hold marker exists (its content does not matter), or this process could not write one. */
  private held(): boolean {
    if (this.memHold) return true
    try {
      fs.statSync(ledgerHoldFile(this.file))
      return true
    } catch (e) {
      // Only "not there" frees the ledger; a marker that cannot even be looked at counts as present.
      const code = (e as NodeJS.ErrnoException)?.code
      return code !== 'ENOENT' && code !== 'ENOTDIR'
    }
  }

  /**
   * Z01: the ledger's numbers came from `.bak`: write the 'recovered-from-backup' hold (never in the read-only view,
   * never over an existing marker). When the write fails the hold stays in memory for this process.
   */
  private holdRecovered(why: 'corrupt' | 'missing'): void {
    if (this.readOnly || this.failOpen) return
    this.memHold ??= {
      since: this.now().toISOString(),
      detail: why === 'corrupt' ? 'the ledger file was corrupt and was restored from its .bak copy' : 'the ledger file was missing and was restored from its .bak copy',
    }
    this.persistHold()
  }

  /** Writes the pending in-memory hold to `<file>.hold` (atomic, never over an existing marker). True: on disk. */
  private persistHold(): boolean {
    const h = this.memHold
    if (!h) return true
    this.lastHoldAttempt = Date.now()
    const file = ledgerHoldFile(this.file)
    try {
      if (!fs.existsSync(file)) {
        const text = JSON.stringify({ v: 1, reason: LEDGER_HOLD_RECOVERED, since: h.since, detail: h.detail })
        atomicWriteFileSync(file, text, this.o.renameSync ? { renameSync: this.o.renameSync } : {})
      }
    } catch {
      return false
    }
    this.memHold = undefined
    return true
  }

  private bak(): string {
    return `${this.file}.bak`
  }

  private statSig(): string {
    try {
      const s = fs.statSync(this.file)
      return `${s.mtimeMs}:${s.size}:${s.ctimeMs}`
    } catch {
      return 'none'
    }
  }

  private readDisk(file = this.file): DiskRead {
    let raw: string
    try {
      raw = fs.readFileSync(file, 'utf8')
    } catch (e) {
      return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? { missing: true } : { fault: 'unreadable' }
    }
    return parseLedger(raw)
  }

  private apply(target: LedgerFile, d: Delta): void {
    ;(target.days[d.day] ??= empty())[d.kind] += d.usd
    ;(target.months[d.day.slice(0, 7)] ??= empty())[d.kind] += d.usd
  }

  private withUnsynced(base: LedgerFile): LedgerFile {
    for (const d of this.unsynced) this.apply(base, d)
    return base
  }

  /** Reloads from disk when the file changed since the last look (another writer, or the owner repaired it). */
  private refresh(force = false): void {
    const s = this.statSig()
    if (!force && s === this.sig && !this.loadFault) return
    this.sig = s
    const r = this.readDisk()
    if ('data' in r) {
      this.data = this.withUnsynced(r.data)
      this.loadFault = undefined
    } else if ('missing' in r || this.failOpen) {
      this.data = this.withUnsynced(('missing' in r ? this.missingBase() : null) ?? emptyFile())
      this.loadFault = undefined
    } else {
      this.loadFault = r.fault
      // Read-only view (doctor): show the last good copy's numbers next to the fault.
      if (this.readOnly && force) {
        const b = this.readDisk(this.bak())
        if ('data' in b) this.data = b.data
      }
    }
  }

  /**
   * The ledger file is missing: the last good copy's data when there is one (and the restore is not switched off),
   * else null (a fresh install). A backup that cannot be parsed counts as "no backup".
   */
  private missingBase(): LedgerFile | null {
    if (!this.bakRestore) return null
    const b = this.readDisk(this.bak())
    if (!('data' in b)) return null
    this.recoveredFrom = this.bak()
    this.recoveredReason = 'missing'
    this.holdRecovered('missing')
    return b.data
  }

  private probeWritable(): boolean {
    const probe = `${this.file}.${process.pid}.probe`
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(probe, '')
      fs.rmSync(probe, { force: true })
      return true
    } catch {
      return false
    }
  }

  /** Runs `fn` holding `<file>.lock`; 'busy' when another live writer keeps it longer than the wait. */
  private locked<T>(fn: () => T): T | 'busy' {
    if (!this.useLock) return fn()
    const lock = `${this.file}.lock`
    fs.mkdirSync(path.dirname(this.file), { recursive: true })
    const deadline = Date.now() + LOCK_WAIT_MS
    for (;;) {
      try {
        fs.closeSync(fs.openSync(lock, 'wx'))
        break
      } catch (e) {
        const code = (e as NodeJS.ErrnoException)?.code
        // EPERM: Windows reports it while another process is deleting the lock file.
        if (code !== 'EEXIST' && code !== 'EPERM') throw e
        try {
          // abs(): a lock stamped in the future (clock set back) must go stale too, or it blocks every write for good.
          if (Math.abs(Date.now() - fs.statSync(lock).mtimeMs) > LEDGER_LOCK_STALE_MS) {
            fs.rmSync(lock, { force: true })
            continue
          }
        } catch {
          // the holder just released it: try again
        }
        if (Date.now() >= deadline) return 'busy'
        sleepSync(LOCK_STEP_MS)
      }
    }
    try {
      return fn()
    } finally {
      try {
        fs.rmSync(lock, { force: true })
      } catch {
        // a leftover lock goes stale after LEDGER_LOCK_STALE_MS
      }
    }
  }

  /**
   * Keeps a copy of the corrupt file (`<file>.corrupt-<timestamp>`) and returns the backup's data; null when there is
   * no usable backup or the copy cannot be made. The corrupt file itself stays in place until the caller's atomic
   * write replaces it: a failed write then leaves the fault (closed), never a missing ledger (which reads as zero).
   */
  private recover(): LedgerFile | null {
    const b = this.readDisk(this.bak())
    if (!('data' in b)) return null
    if (!this.asideOpen) {
      const aside = `${this.file}.corrupt-${new Date().toISOString().replace(/[:.]/g, '-')}`
      try {
        fs.copyFileSync(this.file, aside)
      } catch {
        return null
      }
      this.asideOpen = aside
    }
    this.recoveredFrom = this.asideOpen
    this.recoveredReason = 'corrupt'
    this.holdRecovered('corrupt')
    return b.data
  }

  private prune(d: LedgerFile): void {
    const days = Object.keys(d.days).sort()
    for (const k of days.slice(0, Math.max(0, days.length - KEEP_DAYS))) delete d.days[k]
    const months = Object.keys(d.months).sort()
    for (const k of months.slice(0, Math.max(0, months.length - KEEP_MONTHS))) delete d.months[k]
  }

  /**
   * Disk + this process's unsynced deltas → disk (under the lock, atomic). False: nothing was written (faulted file,
   * busy lock or write error); the deltas stay in memory and count in today()/thisMonth().
   */
  private sync(): boolean {
    this.lastAttempt = Date.now()
    if (this.readOnly) return false
    let r: boolean | 'busy'
    try {
      r = this.locked(() => {
        const disk = this.readDisk()
        let base: LedgerFile
        if ('data' in disk) base = disk.data
        else if ('missing' in disk || this.failOpen) base = ('missing' in disk ? this.missingBase() : null) ?? emptyFile()
        else {
          const rec = disk.fault === 'unreadable' ? null : this.recover()
          if (!rec) {
            this.loadFault = disk.fault
            return false
          }
          base = rec
        }
        this.loadFault = undefined
        this.withUnsynced(base)
        this.prune(base)
        const text = JSON.stringify(base, null, 1)
        atomicWriteFileSync(this.file, text, this.o.renameSync ? { renameSync: this.o.renameSync } : {})
        this.asideOpen = undefined
        this.data = base
        this.unsynced = []
        this.sig = this.statSig()
        try {
          atomicWriteFileSync(this.bak(), text)
        } catch {
          // The backup is best effort: the ledger itself was written.
        }
        return true
      })
    } catch {
      // Disk full, folder not writable, ...: fail closed until a write succeeds.
      this.writeFault = true
      return false
    }
    if (r === 'busy') {
      if (++this.lockMisses >= LOCK_MISSES_FAULT) this.writeFault = true
      return false
    }
    if (r) {
      this.lockMisses = 0
      this.writeFault = false
    }
    return r
  }

  /** Adds a spend (USD > 0) to today's and this month's bucket and writes the file. */
  add(kind: SpendKind, usd: number, at: Date = this.now()): void {
    if (!(typeof usd === 'number' && Number.isFinite(usd) && usd > 0)) return
    const d: Delta = { kind, usd, day: dayKey(at, this.o.tz) }
    this.apply(this.data, d)
    if (this.readOnly) return
    this.unsynced.push(d)
    this.sync()
  }

  /** Today's total (player + advisor). */
  today(at: Date = this.now()): number {
    this.refresh()
    return total(this.data.days[dayKey(at, this.o.tz)])
  }

  /** This month's total (player + advisor). */
  thisMonth(at: Date = this.now()): number {
    this.refresh()
    return total(this.data.months[dayKey(at, this.o.tz).slice(0, 7)])
  }

  /** Görev 21 EK 2: this month's spend per kind (advisor includes research), for doctor's "budget left" line. */
  monthBreakdown(at: Date = this.now()): { month: string; player: number; advisor: number; total: number } {
    this.refresh()
    const month = dayKey(at, this.o.tz).slice(0, 7)
    const b = this.data.months[month] ?? empty()
    return { month, player: b.player, advisor: b.advisor, total: total(b) }
  }
}

/**
 * Görev 21 EK 2: read-only summary for `mcmate doctor` (never writes the file). Missing file → zero spend.
 * `left` is null when no monthly limit is given.
 * Release fix 26 (Y07): `fault` is set when the file exists but cannot be trusted; the numbers next to it are then
 * the backup's (or zero) and must not be shown as "budget left". MCMATE_LEDGER_FAIL_OPEN=1 hides the fault.
 * Görev 29 (Z01): 'held' while `<file>.hold` exists (the doctor reads the marker's reason/time itself).
 */
export function spendSummary(
  file: string,
  o: { tz?: string; at?: Date; monthlyUsd?: number; dailyUsd?: number; env?: NodeJS.ProcessEnv } = {},
): { month: string; player: number; advisor: number; spent: number; today: number; monthlyUsd: number | null; left: number | null; dailyUsd: number | null; exists: boolean; fault?: string } {
  const l = new SpendLedger(file, { ...(o.tz ? { tz: o.tz } : {}), ...(o.env ? { env: o.env } : {}), readOnly: true })
  const at = o.at ?? new Date()
  const m = l.monthBreakdown(at)
  const monthly = typeof o.monthlyUsd === 'number' && o.monthlyUsd > 0 ? o.monthlyUsd : null
  const fault = l.fault
  return {
    month: m.month,
    player: m.player,
    advisor: m.advisor,
    spent: m.total,
    today: l.today(at),
    monthlyUsd: monthly,
    left: monthly === null ? null : Math.max(0, monthly - m.total),
    dailyUsd: typeof o.dailyUsd === 'number' && o.dailyUsd > 0 ? o.dailyUsd : null,
    exists: fs.existsSync(file),
    ...(fault ? { fault } : {}),
  }
}
