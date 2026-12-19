// MCP file log (A05-6, A08-1, A01-2, A08-10). Under the supervisor the MCP's
// stderr goes to the Claude CLI and is lost, so kick reasons, reconnects,
// reflex decisions and event-loop stalls were never recorded. Every stderr
// line (already masked) and structured events are appended as JSON lines to
// `<log dir>/mcp-YYYY-MM-DD.jsonl` (local day; log dir: see DEFAULT_LOG_DIR)
// through an async WriteStream; a file over 20 MB rotates to .1/.2 (3 files
// per day at most). Never stdout: that is the MCP stdio channel.

import { createWriteStream, existsSync, mkdirSync, openSync, renameSync, rmSync, statSync, type WriteStream } from 'node:fs'
import { join, resolve } from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { format } from 'node:util'
import { maskSecrets } from './secrets.js'
import { repoRoot } from './patch-integrity.js'
import { dataRoot, isPackagedCode } from './knowledge/paths.js'

export type LogLevel = 'info' | 'warn' | 'error'

export interface LogContext { skill?: string; job?: string }

export interface FileLogOptions {
  dir?: string
  maxBytes?: number
  files?: number
  now?: () => Date
  /** Retries of a rotation rename that met a transient lock (default 5). 0 = one bare rename, as before Gorev 26. */
  renameRetries?: number
  /** Wait between those attempts in ms (default 30). */
  renameDelayMs?: number
  /** Tests: the rename implementation. */
  renameSync?: (from: string, to: string) => void
  /**
   * Görev 7 §10-8: process/session tag on every line (`oturum`), so test processes and supervisor sessions
   * are not mixed (12-15: 135 MCP starts, 3 supervisor sessions). Default: MCMATE_SESSION_LABEL (older name MCAI_OTURUM_ETIKETI; supervisor
   * passes sup-<pid>), otherwise mcp-<pid>.
   */
  session?: string
}

export function sessionTag(env: NodeJS.ProcessEnv = process.env, pid = process.pid): string {
  const raw = (env.MCMATE_SESSION_LABEL ?? env.MCAI_OTURUM_ETIKETI)?.trim()
  return raw && /^[A-Za-z0-9_.:-]{1,40}$/.test(raw) ? raw : `mcp-${pid}`
}

/**
 * Default log folder: `loglar/mcp` next to this package, i.e. `<install root>/loglar/mcp` in the private checkout and
 * `<install root>/packages/loglar/mcp` in the open-source layout (this package is `packages/mcp` there). It follows
 * the package location, not MCMATE_ROOT. MCMATE_LOG_DIR (older name MCAI_LOG_DIR) moves it (absolute, or relative to the working directory;
 * the launcher resolves a profile's relative value against the install root); 0/off/false/no turns the file log off.
 * Görev 30: a packaged install (npm/npx) never writes into its package folder: there the default is
 * `<data root>/data/logs/mcp` (data root: MCMATE_ROOT, else the user's data folder).
 */
export function defaultLogDir(env: NodeJS.ProcessEnv = process.env, packaged = isPackagedCode(), pkgDir = repoRoot): string {
  return packaged ? join(dataRoot(env, pkgDir), 'data', 'logs', 'mcp') : resolve(pkgDir, '..', 'loglar', 'mcp')
}

export const DEFAULT_LOG_DIR = defaultLogDir()

const localDay = (date: Date): string =>
  `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`

export function resolveLogDir(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const raw = (env.MCMATE_LOG_DIR ?? env.MCAI_LOG_DIR)?.trim()
  if (raw && ['0', 'off', 'false', 'no'].includes(raw.toLowerCase())) return undefined
  return raw ? resolve(raw) : DEFAULT_LOG_DIR
}

/** `[mcp-conn] ...` -> `mcp-conn`; plain lines -> `stderr`. */
export function eventTag(text: string): string {
  const match = /^\[([a-z][\w-]{0,31})\]/i.exec(text)
  return match ? match[1]!.toLowerCase() : 'stderr'
}

/** Lock errors that pass in a moment on Windows (antivirus scan, search indexer, sync tool): the set of atomic-write.ts. */
const TRANSIENT_RENAME_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])

export interface RenameRetryOptions {
  /** Retries after the first attempt (default 5). 0 = one bare rename. */
  retries?: number
  /** Wait between attempts in ms (default 30). */
  delayMs?: number
  /** Tests: the rename implementation. */
  renameSync?: (from: string, to: string) => void
}

/**
 * Renames an existing file with a short bounded retry (Gorev 26, A40). Log rotation used a bare renameSync: one
 * transient lock on the file threw, and the caller switched the file log off for the rest of the process. The wait
 * only happens after a failed attempt and is bounded (150 ms by default); any other error, and a lock that stays,
 * is thrown as before. atomic-write.ts covers the other case (new content: temporary file + rename).
 */
export function renameWithRetrySync(from: string, to: string, o: RenameRetryOptions = {}): void {
  const rename = o.renameSync ?? renameSync
  const retries = Math.max(0, o.retries ?? 5)
  for (let attempt = 0; ; attempt++) {
    try {
      rename(from, to)
      return
    } catch (error) {
      if (attempt >= retries || !TRANSIENT_RENAME_CODES.has(String((error as NodeJS.ErrnoException | null)?.code))) throw error
      const delayMs = o.delayMs ?? 30
      if (delayMs > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs)
    }
  }
}

export class FileLog {
  private stream?: WriteStream
  private day = ''
  private bytes = 0
  private disabled = false
  private readonly dir: string
  private readonly maxBytes: number
  private readonly files: number
  private readonly now: () => Date
  private readonly session: string
  private readonly renameOptions: RenameRetryOptions
  context: () => LogContext = () => ({})

  constructor(options: FileLogOptions = {}) {
    this.dir = options.dir ?? DEFAULT_LOG_DIR
    this.maxBytes = Math.max(64 * 1024, options.maxBytes ?? 20 * 1024 * 1024)
    this.files = Math.max(1, options.files ?? 3)
    this.now = options.now ?? (() => new Date())
    this.session = options.session ?? sessionTag()
    this.renameOptions = { retries: options.renameRetries, delayMs: options.renameDelayMs, renameSync: options.renameSync }
  }

  fileFor(day: string): string {
    return join(this.dir, `mcp-${day}.jsonl`)
  }

  write(level: LogLevel, ev: string, fields: Record<string, unknown>): void {
    if (this.disabled) return
    const at = this.now()
    let context: LogContext = {}
    try { context = this.context() } catch { /* context is best effort */ }
    const record: Record<string, unknown> = { t: at.toISOString(), lvl: level, ev, oturum: this.session, ...fields }
    if (context.skill && record.skill === undefined) record.skill = context.skill
    if (context.job && record.job === undefined) record.job = context.job
    let line: string
    try { line = `${maskSecrets(JSON.stringify(record))}\n` } catch { return }
    try {
      this.ensureStream(at, Buffer.byteLength(line))
      this.stream!.write(line)
      this.bytes += Buffer.byteLength(line)
    } catch (error) {
      this.disable(error)
    }
  }

  close(): Promise<void> {
    const stream = this.stream
    this.stream = undefined
    if (!stream) return Promise.resolve()
    return new Promise((resolveClose) => stream.end(() => resolveClose()))
  }

  private ensureStream(at: Date, nextBytes: number): void {
    const day = localDay(at)
    if (this.stream && day === this.day && this.bytes + nextBytes <= this.maxBytes) return
    // Same day: the tracked size is authoritative (async writes may not be on disk yet).
    const sameDay = this.stream !== undefined && day === this.day
    if (this.stream) { this.stream.end(); this.stream = undefined }
    mkdirSync(this.dir, { recursive: true })
    const file = this.fileFor(day)
    let size = sameDay ? this.bytes : existsSync(file) ? statSync(file).size : 0
    if (size + nextBytes > this.maxBytes) {
      this.rotate(day)
      size = 0
    }
    this.day = day
    this.bytes = size
    // Opened synchronously so the file exists at once (rotation renames it); writes stay async.
    const stream = createWriteStream(file, { fd: openSync(file, 'a'), autoClose: true })
    stream.on('error', (error) => this.disable(error))
    this.stream = stream
  }

  /** mcp-D.jsonl -> mcp-D.1.jsonl -> mcp-D.2.jsonl; the oldest is dropped. */
  private rotate(day: string): void {
    const base = this.fileFor(day)
    const numbered = (index: number): string => base.replace(/\.jsonl$/, `.${index}.jsonl`)
    if (this.files <= 1) { rmSync(base, { force: true }); return }
    rmSync(numbered(this.files - 1), { force: true })
    for (let index = this.files - 2; index >= 1; index--) {
      if (existsSync(numbered(index))) renameWithRetrySync(numbered(index), numbered(index + 1), this.renameOptions)
    }
    if (existsSync(base)) renameWithRetrySync(base, numbered(1), this.renameOptions)
  }

  private disable(error: unknown): void {
    if (this.disabled) return
    this.disabled = true
    try { this.stream?.destroy() } catch { /* best effort */ }
    this.stream = undefined
    process.stderr.write(`[mcp-log] file log disabled: ${maskSecrets(error)}\n`)
  }
}

let active: FileLog | undefined

/** Structured, file-only event (nothing on stderr). */
export function logEvent(ev: string, fields: Record<string, unknown> = {}, level: LogLevel = 'info'): void {
  active?.write(level, ev, fields)
}

export function activeFileLog(): FileLog | undefined {
  return active
}

/**
 * Mirror console.error/warn into the file (after installConsoleMasking, so the
 * stderr copy stays masked too). Idempotent; returns undefined when disabled.
 */
export function installFileLog(options: FileLogOptions & { env?: NodeJS.ProcessEnv } = {}): FileLog | undefined {
  if (active) return active
  const dir = options.dir ?? resolveLogDir(options.env)
  if (!dir) return undefined
  const log = new FileLog({ ...options, dir })
  active = log
  for (const [method, level] of [['error', 'error'], ['warn', 'warn']] as const) {
    const original = console[method].bind(console)
    console[method] = (...args: unknown[]) => {
      original(...args)
      let text: string
      try { text = maskSecrets(format(...args)) } catch { return }
      const lvl: LogLevel = level === 'error' && !/\b(?:ERROR|error|failed|unhandled|exception)\b/.test(text) ? 'info' : level
      log.write(lvl, eventTag(text), { msg: text.length > 4000 ? `${text.slice(0, 4000)}…` : text })
    }
  }
  return log
}

// ----------------------------------------------------- swallowed errors ---

const swallowed = new Map<string, number>()

/**
 * Count an intentionally ignored error (A08-10). The first and every 100th
 * occurrence per tag reach the file log; teardown paths are not counted.
 */
export function countSwallowed(tag: string, error?: unknown): void {
  const count = (swallowed.get(tag) ?? 0) + 1
  swallowed.set(tag, count)
  if (count === 1 || count % 100 === 0) {
    logEvent('swallowed', { tag, count, error: error === undefined ? undefined : maskSecrets(error).slice(0, 300) }, 'warn')
  }
}

export function swallowedCounts(): Record<string, number> {
  return Object.fromEntries(swallowed)
}

/** Run `fn`, return `fallback` on error and count it under `tag`. */
export function bestEffort<T>(tag: string, fn: () => T, fallback: T): T {
  try { return fn() } catch (error) { countSwallowed(tag, error); return fallback }
}

// ------------------------------------------------- event-loop monitor ---

/**
 * Event-loop delay histogram (perf_hooks): every `intervalMs` one `loop`
 * line with p50/p99/max, and the stall count from the body's watchdog.
 */
export function startLoopMonitor(intervalMs = 60_000, context: () => LogContext = () => ({})): () => void {
  // Samples are the time between timer firings (period + delay; Windows timer
  // granularity rounds the 20 ms period up to ~31 ms), so the period is
  // subtracted: idle reads ~0-12 ms, a stall shows as its own length.
  const resolutionMs = 20
  const histogram = monitorEventLoopDelay({ resolution: resolutionMs })
  histogram.enable()
  const ms = (ns: number): number => Math.max(0, Math.round(ns / 1e5) / 10 - resolutionMs)
  const timer = setInterval(() => {
    let ctx: LogContext = {}
    try { ctx = context() } catch { /* best effort */ }
    logEvent('loop', { p50Ms: ms(histogram.percentile(50)), p99Ms: ms(histogram.percentile(99)), maxMs: ms(histogram.max), skill: ctx.skill, job: ctx.job }, histogram.max > (150 + resolutionMs) * 1e6 ? 'warn' : 'info')
    histogram.reset()
  }, intervalMs)
  timer.unref()
  return () => { clearInterval(timer); histogram.disable() }
}
