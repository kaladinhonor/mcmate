// Atomic file write (temporary file + rename), Task 20 A40(2). On Windows a virus scanner, the indexer or a sync tool can
// hold the target for a moment and renameSync fails with EPERM / EBUSY / EACCES; the rename is retried a few times with
// a short wait. On failure the temporary file is removed and the last error is thrown.
// TWIN of minecraft-agent-mcp/src/atomic-write.ts and ses/src/atomic-write.js (see tools/test/g31-twins.test.mjs).
// The copies are the same algorithm and the same default retry count (5). They differ on purpose, and the contract test
// pins each difference: the default wait is 50 ms here and in ses/, 30 ms in the MCP server (changing it would change
// timing, so it is documented and not equalised); only this copy has the `mode` option and renameWithRetrySync.
import fs from 'node:fs'
import path from 'node:path'

const GECICI_KODLAR = new Set(['EPERM', 'EBUSY', 'EACCES'])

export interface AtomicWriteOptions {
  /** Retries after the first attempt (default 5). */
  retries?: number
  /** Wait between attempts in ms (default 50; the MCP copy defaults to 30). */
  delayMs?: number
  /** Create the parent folder (default true). */
  mkdir?: boolean
  /** Tests: the rename implementation. */
  renameSync?: (from: string, to: string) => void
  /**
   * POSIX mode of the temporary file (and so of the target after the rename), e.g. 0o600 for a credential store.
   * Without it the file gets the process default; Windows ignores the value.
   */
  mode?: number
}

function uyu(ms: number): void {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/**
 * Release fix 26 (A40 remainder): rename with the same short retry on transient Windows locks (EPERM / EBUSY / EACCES).
 * For callers that already produced the source file themselves (a finished download, a file being set aside). The last
 * error is thrown; the source file is left in place for the caller to clean up or keep.
 */
export function renameWithRetrySync(from: string, to: string, o: Pick<AtomicWriteOptions, 'retries' | 'delayMs' | 'renameSync'> = {}): void {
  const rename = o.renameSync ?? fs.renameSync
  const deneme = Math.max(0, o.retries ?? 5)
  for (let i = 0; ; i++) {
    try {
      rename(from, to)
      return
    } catch (e: any) {
      if (i < deneme && GECICI_KODLAR.has(e?.code)) {
        uyu(o.delayMs ?? 50)
        continue
      }
      throw e
    }
  }
}

/** Writes the file atomically; the rename is retried on a transient lock error and the last error is thrown. */
export function atomicWriteFileSync(file: string, data: string | Uint8Array, o: AtomicWriteOptions = {}): void {
  if (o.mkdir !== false) fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`
  fs.writeFileSync(tmp, data, {
    ...(typeof data === 'string' ? { encoding: 'utf8' as const } : {}),
    ...(typeof o.mode === 'number' ? { mode: o.mode } : {}),
  })
  try {
    renameWithRetrySync(tmp, file, o)
  } catch (e) {
    try {
      fs.rmSync(tmp, { force: true })
    } catch {
      /* best effort: the temporary file may already be gone */
    }
    throw e
  }
}
