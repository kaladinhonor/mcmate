// @ts-check
// Task 26 (B13): one atomic file write for the voice package (temporary file + rename). On Windows a virus scanner,
// indexer or sync tool can hold the target for a moment and renameSync fails with EPERM / EBUSY / EACCES; the rename
// is retried a few times with a short wait. On failure the temporary file is removed and the last error is thrown.
// TWIN of the supervisor's atomic-write.ts: same algorithm and the same defaults (5 retries, 50 ms); the MCP copy waits 30 ms
// by default and only the supervisor copy has the `mode` option and renameWithRetrySync. Each package keeps its own
// copy (no cross-package imports); tools/test/g31-twins.test.mjs pins what the copies share.
import fs from 'node:fs';
import path from 'node:path';

const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSync(ms) {
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * @param {string} file
 * @param {string|Uint8Array} data
 * @param {{retries?: number, delayMs?: number, mkdir?: boolean, renameSync?: (from: string, to: string) => void}} [o]
 */
export function atomicWriteFileSync(file, data, o = {}) {
  if (o.mkdir !== false) fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  fs.writeFileSync(tmp, data, typeof data === 'string' ? 'utf8' : undefined);
  const rename = o.renameSync ?? fs.renameSync;
  const retries = Math.max(0, o.retries ?? 5);
  for (let i = 0; ; i++) {
    try {
      rename(tmp, file);
      return;
    } catch (e) {
      if (i < retries && TRANSIENT.has(e?.code)) { sleepSync(o.delayMs ?? 50); continue; }
      try { fs.rmSync(tmp, { force: true }); } catch { /* best effort */ }
      throw e;
    }
  }
}
