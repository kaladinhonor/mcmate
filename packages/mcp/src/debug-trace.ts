// MCAI_LOOK_DEBUG packet trace writer (Gorev 7 E13 devri). Before: one appendFileSync per movement packet
// (~20/s, event-loop blocking) into an unbounded file. Now:
// - stream mode (default): lines are buffered and appended asynchronously every second (or at 256 KB);
//   the file is capped at MCAI_LOOK_DEBUG_MAX_MB (default 64) by rotating it to "<file>.1", so disk use
//   stays under 2x the cap. Remaining lines are written synchronously on process exit.
// - ring mode (MCMATE_LOOK_DEBUG_RING=<lines>, older name MCAI_LOOK_DEBUG_HALKA): only the last N lines are kept in memory and written out
//   when something worth a look happens (incoming server teleport = Grim setback, connection end/kick).
//   For long runs.
// Old behaviour (sync append per line, no cap): MCMATE_LOOK_DEBUG_SYNC=1 (older name MCAI_LOOK_DEBUG_SENKRON).
import { appendFile, appendFileSync, renameSync, statSync } from 'node:fs'

export interface DebugTraceOptions {
  file: string
  maxBytes?: number
  flushMs?: number
  /** > 0: ring mode with this many lines. */
  ringLines?: number
  /** Old behaviour: appendFileSync per line, no cap. */
  sync?: boolean
  /** Immediate async flush above this many buffered bytes (stream mode). */
  highWaterBytes?: number
  /** Tests: the rename implementation used for rotation. */
  renameSync?: (from: string, to: string) => void
}

/** Lock errors that pass in a moment on Windows (antivirus scan, search indexer, sync tool): the set of atomic-write.ts. */
const TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])

export class DebugTrace {
  readonly file: string
  readonly maxBytes: number
  readonly ringLines: number
  readonly sync: boolean
  private readonly highWaterBytes: number
  private readonly rename: (from: string, to: string) => void
  private buf: string[] = []
  private bufBytes = 0
  private written: number
  private writing: Promise<void> | undefined
  private timer: ReturnType<typeof setInterval> | undefined
  readonly stats = { lines: 0, dropped: 0, rotations: 0, writes: 0, errors: 0 }

  constructor(options: DebugTraceOptions) {
    this.file = options.file
    this.maxBytes = Math.max(1024, options.maxBytes ?? 64 * 1024 * 1024)
    this.ringLines = Math.max(0, Math.floor(options.ringLines ?? 0))
    this.sync = options.sync === true
    this.highWaterBytes = options.highWaterBytes ?? 256 * 1024
    this.rename = options.renameSync ?? renameSync
    try { this.written = statSync(this.file).size } catch { this.written = 0 }
    const flushMs = options.flushMs ?? 1000
    if (!this.sync && !this.ringLines && flushMs > 0) {
      this.timer = setInterval(() => { void this.flush() }, flushMs)
      this.timer.unref?.()
    }
  }

  /** One trace line (a trailing newline is added when missing). Never throws. */
  line(text: string): void {
    const value = text.endsWith('\n') ? text : `${text}\n`
    this.stats.lines++
    if (this.sync) {
      try { appendFileSync(this.file, value) } catch { this.stats.errors++ }
      return
    }
    this.buf.push(value)
    this.bufBytes += value.length
    if (this.ringLines) {
      while (this.buf.length > this.ringLines) { this.bufBytes -= this.buf.shift()!.length; this.stats.dropped++ }
      return
    }
    if (this.bufBytes >= this.highWaterBytes) void this.flush()
  }

  /** Ring mode: write the kept lines out now (setback, kick). Stream mode: an early flush. */
  trigger(reason: string): void {
    if (this.sync) return
    if (this.ringLines) this.line(`${Date.now()} RING_DUMP ${reason.replace(/\s+/g, '_').slice(0, 40)}`)
    void this.flush()
  }

  private take(): string {
    const chunk = this.buf.join('')
    this.buf = []
    this.bufBytes = 0
    return chunk
  }

  private rotateFor(bytes: number): void {
    if (this.written + bytes <= this.maxBytes) return
    if (this.written > 0) {
      try { this.rename(this.file, `${this.file}.1`); this.stats.rotations++ } catch (error) {
        this.stats.errors++
        // Gorev 26 (A40): on a transient lock the size is kept, so the next flush tries the rotation again. Before,
        // the counter was reset and the file grew by one more full cap before the next attempt. No waiting here:
        // this runs on the event loop next to the movement code.
        if (TRANSIENT_RENAME_CODES.has(String((error as NodeJS.ErrnoException | null)?.code))) return
      }
    }
    this.written = 0
  }

  /** Async append of everything buffered; one write in flight at a time (order kept). */
  flush(): Promise<void> {
    if (this.writing) return this.writing.then(() => (this.bufBytes ? this.flush() : undefined))
    if (!this.bufBytes) return Promise.resolve()
    const chunk = this.take()
    this.rotateFor(chunk.length)
    this.written += chunk.length
    this.stats.writes++
    this.writing = new Promise<void>((resolve) => {
      appendFile(this.file, chunk, (error) => {
        if (error) this.stats.errors++
        this.writing = undefined
        resolve()
      })
    })
    return this.writing
  }

  /** Synchronous write of the remaining lines (process exit). */
  flushSync(): void {
    if (!this.bufBytes) return
    const chunk = this.take()
    this.rotateFor(chunk.length)
    this.written += chunk.length
    try { appendFileSync(this.file, chunk); this.stats.writes++ } catch { this.stats.errors++ }
  }

  close(): void {
    if (this.timer) clearInterval(this.timer)
    this.timer = undefined
    this.flushSync()
  }
}

export function debugTraceOptionsFromEnv(file: string, env: NodeJS.ProcessEnv = process.env): DebugTraceOptions {
  const mb = Number(env.MCAI_LOOK_DEBUG_MAX_MB)
  const ring = Number(env.MCMATE_LOOK_DEBUG_RING ?? env.MCAI_LOOK_DEBUG_HALKA)
  return {
    file,
    maxBytes: Number.isFinite(mb) && mb > 0 ? Math.round(mb * 1024 * 1024) : undefined,
    ringLines: Number.isFinite(ring) && ring > 0 ? Math.min(1_000_000, Math.floor(ring)) : 0,
    sync: (env.MCMATE_LOOK_DEBUG_SYNC ?? env.MCAI_LOOK_DEBUG_SENKRON) === '1'
  }
}

const shared = new Map<string, DebugTrace>()
let exitHooked = false

/** One writer per file for the whole process; remaining lines are written on exit (stream mode). */
export function sharedDebugTrace(file: string): DebugTrace {
  let trace = shared.get(file)
  if (!trace) {
    trace = new DebugTrace(debugTraceOptionsFromEnv(file))
    shared.set(file, trace)
    if (!exitHooked) {
      exitHooked = true
      process.once('exit', () => { for (const t of shared.values()) { try { t.close() } catch { /* debug only */ } } })
    }
  }
  return trace
}
