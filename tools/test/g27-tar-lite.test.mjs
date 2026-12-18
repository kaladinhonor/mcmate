// Task 27 (Colab mode): the small ustar writer/reader used by the state snapshots. In-memory only; no network,
// no child process, no files.
import test from 'node:test'
import assert from 'node:assert/strict'
import { packTar, unpackTar, checkEntryPath } from '../mcmate/tar-lite.mjs'

const BLOCK = 512

/** Rewrites the checksum of the header at `off` after a test changed header bytes. */
function fixChecksum(buf, off = 0) {
  let sum = 0
  for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : buf[off + i]
  buf.write(sum.toString(8).padStart(6, '0'), off + 148, 6, 'ascii')
  buf[off + 154] = 0
  buf[off + 155] = 0x20
}

/** Puts `name` into the name field (and clears the prefix) of the first header, with a valid checksum. */
function withName(name) {
  const buf = packTar([{ path: 'placeholder.txt', data: Buffer.from('x') }])
  buf.fill(0, 0, 100)
  buf.write(name, 0, 100, 'utf8')
  buf.fill(0, 345, 500)
  fixChecksum(buf)
  return buf
}

test('packTar/unpackTar: round trip keeps paths, bytes, mode and mtime (seconds)', () => {
  const bin = Buffer.alloc(1500)
  for (let i = 0; i < bin.length; i++) bin[i] = (i * 31) & 0xff
  const entries = [
    { path: 'mcmate-snapshot.json', data: Buffer.from('{"version":1}\n'), mode: 0o644, mtimeMs: 1_700_000_000_000 },
    { path: 'data/empty.txt', data: Buffer.alloc(0) },
    { path: 'data/exact-block.bin', data: Buffer.alloc(BLOCK, 7) },
    { path: 'packages/bot/data/agent-local.sqlite', data: bin, mode: 0o600, mtimeMs: 1_700_000_123_456 },
    { path: 'data/notes/\u00e7al\u0131\u015fma-notu.md', data: Buffer.from('line one\r\nline two\n', 'utf8') },
  ]
  const tar = packTar(entries)
  assert.equal(tar.length % BLOCK, 0)
  const out = unpackTar(tar)
  assert.deepEqual(out.map((e) => e.path), entries.map((e) => e.path))
  for (let i = 0; i < entries.length; i++) assert.ok(out[i].data.equals(entries[i].data), entries[i].path)
  assert.equal(out[3].mode, 0o600)
  assert.equal(out[1].mode, 0o644, 'default mode')
  assert.equal(out[3].mtimeMs, 1_700_000_123_000, 'mtime is stored in whole seconds')
  assert.equal(out[1].mtimeMs, 0, 'default mtime')
})

test('packTar: long paths use the ustar prefix field; a path that cannot fit is a TypeError', () => {
  const longDir = `${'d'.repeat(60)}/${'e'.repeat(60)}`
  const longPath = `${longDir}/${'f'.repeat(90)}.jsonl`
  assert.ok(Buffer.byteLength(longPath) > 100)
  const [back] = unpackTar(packTar([{ path: longPath, data: Buffer.from('ok') }]))
  assert.equal(back.path, longPath)
  assert.throws(() => packTar([{ path: `dir/${'n'.repeat(101)}`, data: Buffer.alloc(0) }]), TypeError, 'last segment over 100 bytes')
  assert.throws(() => packTar([{ path: `${'p'.repeat(156)}/name.txt`, data: Buffer.alloc(0) }]), TypeError, 'prefix over 155 bytes')
  assert.throws(() => packTar([{ path: 'x'.repeat(101), data: Buffer.alloc(0) }]), TypeError, 'one long segment without a separator')
})

test('packTar: unsafe or duplicate paths and non-buffer data are refused', () => {
  for (const p of ['../up.txt', 'a/../b.txt', '/abs/file', 'C:/drive.txt', 'c:rel.txt', 'a\\b.txt', 'a//b', './a', 'a/', '', 'nul\0byte']) {
    assert.throws(() => packTar([{ path: p, data: Buffer.alloc(0) }]), TypeError, JSON.stringify(p))
    assert.throws(() => checkEntryPath(p), TypeError, JSON.stringify(p))
  }
  assert.throws(() => packTar([{ path: 'a.txt', data: Buffer.alloc(0) }, { path: 'a.txt', data: Buffer.alloc(0) }]), TypeError)
  assert.throws(() => packTar([{ path: 'a.txt', data: 'text' }]), TypeError)
  assert.throws(() => packTar('nope'), TypeError)
  assert.equal(checkEntryPath('a/b.c'), 'a/b.c')
})

test('unpackTar: an empty archive is an empty list', () => {
  assert.deepEqual(unpackTar(packTar([])), [])
})

test('unpackTar: a bad checksum, a truncated archive and a missing end marker are errors', () => {
  const good = packTar([{ path: 'a.txt', data: Buffer.from('hello world') }])
  const badSum = Buffer.from(good)
  badSum[10] ^= 0x01 // a name byte changes, the stored checksum does not
  assert.throws(() => unpackTar(badSum), /checksum/)
  const badData = Buffer.from(good)
  assert.throws(() => unpackTar(badData.subarray(0, BLOCK + 5)), /truncated/)
  assert.throws(() => unpackTar(good.subarray(0, 2 * BLOCK)), /truncated|end-of-archive/, 'no end marker')
  const notUstar = Buffer.from(good)
  notUstar.write('xxxxx', 257, 5, 'ascii')
  fixChecksum(notUstar)
  assert.throws(() => unpackTar(notUstar), /not ustar/)
  assert.throws(() => unpackTar('not a buffer'), TypeError)
})

test('unpackTar: only regular files are accepted', () => {
  for (const type of ['5', '2', '1', 'x', 'g', 'L']) {
    const buf = packTar([{ path: 'item', data: Buffer.alloc(0) }])
    buf[156] = type.charCodeAt(0)
    fixChecksum(buf)
    assert.throws(() => unpackTar(buf), /not a regular file/, `type ${type}`)
  }
})

test('unpackTar: path escapes in an archive are refused', () => {
  for (const name of ['../escape.txt', 'a/../../escape.txt', '/etc/passwd-like', 'C:/drive.txt', 'D:rel.txt', 'dir\\file.txt', 'a//b']) {
    assert.throws(() => unpackTar(withName(name)), /unsafe tar entry path/, JSON.stringify(name))
  }
  // a prefix field that turns the path absolute
  const buf = packTar([{ path: 'file.txt', data: Buffer.from('x') }])
  buf.write('/abs', 345, 155, 'utf8')
  fixChecksum(buf)
  assert.throws(() => unpackTar(buf), /unsafe tar entry path/)
})

test('unpackTar: duplicate paths are refused', () => {
  const one = packTar([{ path: 'same.txt', data: Buffer.from('a') }])
  const body = one.subarray(0, one.length - 2 * BLOCK)
  const twice = Buffer.concat([body, body, Buffer.alloc(2 * BLOCK)])
  assert.throws(() => unpackTar(twice), /duplicate/)
})
