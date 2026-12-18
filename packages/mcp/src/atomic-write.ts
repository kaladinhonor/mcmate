// Atomic file replace (tmp + rename) with a short retry (Gorev 26, A40).
// On Windows an antivirus scanner, the search indexer or a sync tool can hold the target for a moment; a bare
// renameSync then fails with EPERM/EBUSY/EACCES, the caller's state is not saved and the temporary file stays behind.
// The connection state (permanent stop, login budget) and the memory notes are written through this helper, so one
// transient lock no longer loses them. The supervisor package keeps its own copy of the same logic (the packages do
// not import each other). Synchronous on purpose: the callers are synchronous and the wait is bounded (150 ms).
import fs from 'node:fs'
import path from 'node:path'

const TRANSIENT_CODES: ReadonlySet<string> = new Set(['EPERM', 'EBUSY', 'EACCES'])

export interface AtomicWriteOptions {
  /** Retries after the first attempt (default 5). 0 = one bare rename, as before this helper. */
  retries?: number
  /** Wait between attempts in ms (default 30). */
  delayMs?: number
  /** Create the parent folder (default true). */
  mkdir?: boolean
  /** Tests: the rename implementation. */
  renameSync?: (from: string, to: string) => void
}

function sleepSync (ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Writes `file` atomically: a crash mid-write leaves the old file, never half of the new one. The rename is retried
 * on a transient lock error; when it still fails the temporary file is removed and the last error is thrown.
 */
export function atomicWriteFileSync (file: string, data: string | Uint8Array, o: AtomicWriteOptions = {}): void {
  if (o.mkdir !== false) fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  fs.writeFileSync(tmp, data, typeof data === 'string' ? 'utf8' : undefined)
  const rename = o.renameSync ?? fs.renameSync
  const retries = Math.max(0, o.retries ?? 5)
  for (let attempt = 0; ; attempt++) {
    try {
      rename(tmp, file)
      return
    } catch (error) {
      if (attempt < retries && TRANSIENT_CODES.has(String((error as NodeJS.ErrnoException | null)?.code))) {
        sleepSync(o.delayMs ?? 30)
        continue
      }
      try { fs.rmSync(tmp, { force: true }) } catch { /* the rename error below is the one that matters */ }
      throw error
    }
  }
}
