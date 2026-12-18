// Görev 29 Z08 (3): a locked or unreadable wiki index (EBUSY/EPERM/EACCES, SQLITE_BUSY/LOCKED) is not corruption:
// the index file must not be deleted; open fails with a clear KNOWLEDGE_INDEX_BUSY error. Only real corruption
// (SQLITE_CORRUPT, SQLITE_NOTADB, failed quick_check, old schema) rebuilds it. Pages are invented test text.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { writeDoc, type VaultFrontMatter } from './knowledge/vault.js'
import { INDEX_FILE, VaultIndex } from './knowledge/vault-index.js'
import { tmpDir } from './knowledge-fixtures.js'

const front = (title: string): VaultFrontMatter => ({ title, kind: 'wiki', source: 'https://example.invalid/w/x', revision: 1, fetched: '2026-01-02T03:04:05.000Z', license: 'CC BY-NC-SA 3.0', minecraft_version: '26.3' })

function builtVault (): { root: string, file: string } {
  const root = tmpDir('g29kb-lock')
  writeDoc(root, front('Amber Crystal'), '# Amber Crystal\n\nThe amber crystal glows softly.\n')
  const idx = new VaultIndex(root)
  idx.sync()
  idx.close()
  return { root, file: path.join(root, INDEX_FILE) }
}
const digest = (file: string): string => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
const quiet = <T>(fn: () => T): T => {
  const log = console.error
  console.error = () => undefined
  try { return fn() } finally { console.error = log }
}
const errno = (code: string): Error => Object.assign(new Error(`${code}: resource busy or locked, open 'index.sqlite'`), { code })
const sqliteErr = (errcode: number, errstr: string): Error => Object.assign(new Error(errstr), { code: 'ERR_SQLITE_ERROR', errcode, errstr })

test('Z08-3: an index held by another connection (real SQLITE_BUSY) is kept, not deleted and rebuilt', () => {
  const { root, file } = builtVault()
  try {
    const before = digest(file)
    const holder = new DatabaseSync(file)
    holder.exec('BEGIN EXCLUSIVE')
    try {
      assert.throws(() => quiet(() => new VaultIndex(root, { timeoutMs: 50 })), (error: Error) => {
        assert.match(error.message, /^KNOWLEDGE_INDEX_BUSY: /)
        assert.match(error.message, /in use|locked/i)
        assert.match(error.message, /retry|try again/i)
        assert.ok(!error.message.includes(root), 'no local path in the message (it goes back to the model)')
        return true
      })
      assert.ok(fs.existsSync(file), 'index file still there')
    } finally {
      holder.exec('ROLLBACK')
      holder.close()
    }
    assert.equal(digest(file), before, 'index content untouched')
    const idx = new VaultIndex(root)
    try {
      assert.equal(idx.rebuilt, false)
      assert.equal(idx.sync().indexed, 0) // nothing had to be rebuilt
    } finally { idx.close() }
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('Z08-3: injected lock/permission errors (EBUSY, EPERM, EACCES, SQLITE_BUSY/LOCKED/READONLY/CANTOPEN) never delete the index', () => {
  const cases: Array<[string, Error]> = [
    ['EBUSY', errno('EBUSY')], ['EPERM', errno('EPERM')], ['EACCES', errno('EACCES')],
    ['SQLITE_BUSY', sqliteErr(5, 'database is locked')], ['SQLITE_BUSY_RECOVERY', sqliteErr(261, 'database is locked')],
    ['SQLITE_LOCKED', sqliteErr(6, 'database table is locked')], ['SQLITE_READONLY', sqliteErr(8, 'attempt to write a readonly database')],
    ['SQLITE_PERM', sqliteErr(3, 'access permission denied')], ['SQLITE_CANTOPEN', sqliteErr(14, 'unable to open database file')],
    ['SQLITE_IOERR', sqliteErr(10, 'disk I/O error')]
  ]
  for (const [name, err] of cases) {
    const { root, file } = builtVault()
    const before = digest(file)
    let calls = 0
    try {
      assert.throws(() => quiet(() => new VaultIndex(root, { connect: () => { calls++; throw err } })), (error: Error & { code?: string }) => {
        assert.match(error.message, /^KNOWLEDGE_INDEX_BUSY: /, name)
        assert.equal(error.code, 'KNOWLEDGE_INDEX_BUSY', name)
        return true
      }, name)
      assert.equal(calls, 1, `${name}: no second open (no rebuild)`)
      assert.equal(digest(file), before, `${name}: index untouched`)
    } finally { fs.rmSync(root, { recursive: true, force: true }) }
  }
})

test('Z08-3: real corruption (SQLITE_CORRUPT / SQLITE_NOTADB) still rebuilds the index', () => {
  for (const err of [sqliteErr(11, 'database disk image is malformed'), sqliteErr(26, 'file is not a database')]) {
    const { root } = builtVault()
    let calls = 0
    let idx: VaultIndex | undefined
    try {
      idx = quiet(() => new VaultIndex(root, { connect: (file, timeoutMs) => { if (calls++ === 0) throw err; return new DatabaseSync(file, { timeout: timeoutMs }) } }))
      assert.equal(idx.rebuilt, true)
      assert.equal(idx.sync().indexed, 1)
      assert.equal(idx.search('amber crystal')[0]?.title, 'Amber Crystal')
    } finally { idx?.close(); fs.rmSync(root, { recursive: true, force: true }) }
  }
})

test('Z08-3: a corrupt index that cannot be removed (EBUSY on delete) gives a clear error, not a raw one', () => {
  const { root, file } = builtVault()
  fs.writeFileSync(file, Buffer.from('not a sqlite database '.repeat(200)))
  const rm = fs.rmSync
  ;(fs as { rmSync: typeof fs.rmSync }).rmSync = ((p: fs.PathLike, o?: fs.RmOptions) => {
    if (String(p) === file) throw errno('EBUSY')
    return rm(p, o)
  }) as typeof fs.rmSync
  try {
    assert.throws(() => quiet(() => new VaultIndex(root)), /^Error: KNOWLEDGE_INDEX_BUSY: .*(in use|locked)/i)
  } finally {
    ;(fs as { rmSync: typeof fs.rmSync }).rmSync = rm
    fs.rmSync(root, { recursive: true, force: true })
  }
})
