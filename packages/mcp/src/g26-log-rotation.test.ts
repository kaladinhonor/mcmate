// Gorev 26 (A40, remaining part): log rotation survives a transient file lock.
// - MCP file log: the rotation rename is retried for a moment; before, one EPERM/EBUSY/EACCES switched the file
//   log off for the rest of the process.
// - Packet trace: a failed rotation is tried again at the next flush; before, the size counter was reset and the
//   file grew by one more full cap before the next attempt.
// Temporary folders only; no network, no real log folder.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { FileLog, renameWithRetrySync } from './mcp-log.js'
import { DebugTrace } from './debug-trace.js'

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'g26-rotate-'))
const lockError = (code: string): NodeJS.ErrnoException => Object.assign(new Error(`${code}: simulated lock`), { code })

/** Captures what the process writes to stderr while `fn` runs (the file log reports there when it switches off). */
async function captureStderr(fn: () => Promise<void>): Promise<string> {
  const original = process.stderr.write.bind(process.stderr)
  let text = ''
  process.stderr.write = ((chunk: string | Uint8Array): boolean => { text += String(chunk); return true }) as typeof process.stderr.write
  try { await fn() } finally { process.stderr.write = original }
  return text
}

test('G26 renameWithRetrySync: retries the three lock codes, gives up after the limit, never retries other errors', () => {
  const dir = tmp()
  try {
    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      const from = path.join(dir, `${code}.a`)
      const to = path.join(dir, `${code}.b`)
      fs.writeFileSync(from, code)
      let calls = 0
      renameWithRetrySync(from, to, { delayMs: 1, renameSync: (a, b) => { if (++calls <= 3) throw lockError(code); fs.renameSync(a, b) } })
      assert.equal(calls, 4, `${code}: three failures, then the rename`)
      assert.equal(fs.readFileSync(to, 'utf8'), code)
      assert.equal(fs.existsSync(from), false)
    }
    let bare = 0
    assert.throws(() => renameWithRetrySync('a', 'b', { retries: 0, renameSync: () => { bare++; throw lockError('EPERM') } }), /EPERM/)
    assert.equal(bare, 1, 'retries: 0 is one bare rename')
    let stuck = 0
    assert.throws(() => renameWithRetrySync('a', 'b', { delayMs: 1, renameSync: () => { stuck++; throw lockError('EBUSY') } }), /EBUSY/)
    assert.equal(stuck, 6, 'the first attempt and five retries, then the error')
    let other = 0
    assert.throws(() => renameWithRetrySync('a', 'b', { delayMs: 1, renameSync: () => { other++; throw lockError('ENOSPC') } }), /ENOSPC/)
    assert.equal(other, 1, 'an error that is not a lock is not retried')
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

/** Writes past the size limit with a rename that fails `failures` times first; returns what ended up on disk. */
async function rotateWithLock(options: { failures: number; code?: string; renameRetries?: number }): Promise<{ files: string[]; base: string; stderr: string; attempts: number }> {
  const dir = tmp()
  const now = new Date(2026, 11, 16, 12, 0, 0)
  let attempts = 0
  const log = new FileLog({
    dir,
    maxBytes: 64 * 1024,
    files: 3,
    now: () => now,
    session: 'g26-test',
    renameDelayMs: 1,
    renameRetries: options.renameRetries,
    renameSync: (from, to) => { if (++attempts <= options.failures) throw lockError(options.code ?? 'EPERM'); fs.renameSync(from, to) },
  })
  try {
    const stderr = await captureStderr(async () => {
      const filler = 'x'.repeat(1000)
      for (let index = 0; index < 80; index++) log.write('info', 'fill', { index, filler })
      log.write('info', 'after-rotation', { marker: 'still-logging' })
      await log.close()
    })
    const files = fs.readdirSync(dir).sort()
    const base = fs.readFileSync(log.fileFor('2026-12-16'), 'utf8')
    return { files, base, stderr, attempts }
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}

test('G26 file log: a transient lock during rotation no longer switches the log off', async () => {
  const r = await rotateWithLock({ failures: 2 })
  assert.deepEqual(r.files, ['mcp-2026-12-16.1.jsonl', 'mcp-2026-12-16.jsonl'], 'rotated once')
  assert.match(r.base, /"ev":"after-rotation"/, 'lines after the rotation are written')
  assert.doesNotMatch(r.stderr, /file log disabled/)
  assert.equal(r.attempts, 3, 'two locked attempts, then the rename')
})

test('G26 file log: without the retry the same lock loses the log (the old behaviour), and a lasting error still does', async () => {
  const bare = await rotateWithLock({ failures: 2, renameRetries: 0 })
  assert.match(bare.stderr, /file log disabled/, 'one bare rename: the first lock switches the log off')
  assert.doesNotMatch(bare.base, /"ev":"after-rotation"/, 'everything after the failed rotation is lost')
  assert.equal(bare.attempts, 1)
  // A lock that stays and an error that is not a lock end as before: the log is switched off, with one stderr line.
  const stuck = await rotateWithLock({ failures: 1000 })
  assert.match(stuck.stderr, /file log disabled/)
  assert.equal(stuck.attempts, 6, 'bounded: the first attempt and five retries')
  const full = await rotateWithLock({ failures: 1000, code: 'ENOSPC' })
  assert.match(full.stderr, /file log disabled/)
  assert.equal(full.attempts, 1, 'not a lock: no retry')
})

test('G26 packet trace: a locked rotation is tried again at the next flush and the cap holds', async () => {
  const dir = tmp()
  try {
    const file = path.join(dir, 'trace.log')
    let attempts = 0
    const t = new DebugTrace({ file, flushMs: 0, maxBytes: 2048, renameSync: (from, to) => { if (++attempts === 1) throw lockError('EBUSY'); fs.renameSync(from, to) } })
    const chunk = `${'p'.repeat(999)}\n` // 1000 bytes per flush
    const flushLine = async (): Promise<void> => { t.line(chunk); await t.flush() }
    await flushLine() // 1000 bytes
    await flushLine() // 2000 bytes
    await flushLine() // over the cap: rotation is due, the rename is locked, the chunk is appended to the same file
    assert.equal(attempts, 1)
    assert.equal(t.stats.rotations, 0)
    assert.equal(t.stats.errors, 1)
    assert.equal(fs.statSync(file).size, 3000)
    await flushLine() // the very next flush rotates (before: only after another full cap)
    assert.equal(attempts, 2, 'the rotation is tried again at the next flush')
    assert.equal(t.stats.rotations, 1)
    assert.equal(fs.statSync(`${file}.1`).size, 3000, 'the over-full file was rotated out')
    assert.equal(fs.statSync(file).size, 1000, 'the live file starts again')
    t.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})

test('G26 packet trace: an error that is not a lock keeps the old handling (counter reset, no retry storm)', async () => {
  const dir = tmp()
  try {
    const file = path.join(dir, 'trace.log')
    let attempts = 0
    const t = new DebugTrace({ file, flushMs: 0, maxBytes: 2048, renameSync: () => { attempts++; throw lockError('ENOENT') } })
    const chunk = `${'p'.repeat(999)}\n`
    for (let index = 0; index < 4; index++) { t.line(chunk); await t.flush() }
    assert.equal(attempts, 1, 'tried once when the cap was reached, then the counter starts again')
    assert.equal(t.stats.rotations, 0)
    assert.equal(t.stats.errors, 1)
    t.close()
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
