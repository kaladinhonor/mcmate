// Görev 29 F2 (Z08 after the adversarial check): a game index damaged deep inside (pages zeroed, the first rows still
// readable) is seen by status/update (PRAGMA quick_check) and rebuilt by a lookup; rebuilding never leaves a moment
// without index.sqlite and a short EPERM is no reason to download again; leftovers of an interrupted swap are
// recovered even when their pid is reused, and only beside an install that really opens. Temp folders, no network.
import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gameIndexProblem, gameVersionDir, installGameData, readGameManifest, recoverGameInstalls, repairGameIndex } from './knowledge/game-data.js'
import { KnowledgeLibrary } from './knowledge/library.js'
import { runKnowledgeCli } from './knowledge/cli.js'
import { userAgentFor } from './knowledge/wiki-client.js'
import { tmpDir, writeFakeGameTree } from './knowledge-fixtures.js'

const V = '26.3'
const UA = userAgentFor('0.0.1')
const rm = (dir: string): void => fs.rmSync(dir, { recursive: true, force: true })

function install (root: string, label = 'a'): void {
  installGameData(root, V, writeFakeGameTree(path.join(root, 'game', `.staging-${label}`)), { source: 'mcmeta', sourceDetail: label })
}

/** Zeroes the b-tree root page of one index/table: the file still opens and `SELECT 1 FROM t LIMIT 1` may still work. */
function zeroPage (root: string, name: string): void {
  const file = path.join(gameVersionDir(root, V), 'index.sqlite')
  const db = new DatabaseSync(file)
  const page = (db.prepare('SELECT rootpage FROM sqlite_master WHERE name=?').get(name) as { rootpage: number }).rootpage
  const size = (db.prepare('PRAGMA page_size').get() as { page_size: number }).page_size
  db.close()
  const buf = fs.readFileSync(file)
  buf.fill(0, (page - 1) * size, page * size)
  fs.writeFileSync(file, buf)
}

function io () {
  const out: string[] = []
  const err: string[] = []
  return { out, err, io: { out: (s: string) => out.push(s), err: (s: string) => err.push(s), env: { MCMATE_KNOWLEDGE_OFFLINE: '1' } } }
}

/** Any download attempt fails the test instead of reaching the network. */
function noNetwork (t: { mock: typeof mock }): { calls: number } {
  const seen = { calls: 0 }
  t.mock.method(globalThis, 'fetch', async () => { seen.calls++; throw new Error('network is off in this test') })
  return seen
}

// ------------------------------------------------------------------------- 3: deep damage

test('F2 Z08-1: deep damage (zeroed index page) is GAME_INDEX_BROKEN for status (quick_check), not "ok"', () => {
  const root = tmpDir('g29f2-deep')
  try {
    install(root)
    zeroPage(root, 'sqlite_autoindex_names_1')
    assert.match(String(gameIndexProblem(gameVersionDir(root, V))), /GAME_INDEX_BROKEN/)
    const l = new KnowledgeLibrary({ dir: root, userAgent: UA, online: false })
    try { assert.match(l.status().game[0]!.index, /GAME_INDEX_BROKEN/) } finally { l.close() }
  } finally { rm(root) }
})

test('F2 Z08-1: a lookup on a deeply damaged index rebuilds it once from the local JSON and answers with game facts', async () => {
  const root = tmpDir('g29f2-deep-lookup')
  const l = new KnowledgeLibrary({ dir: root, userAgent: UA, online: false })
  try {
    install(root)
    zeroPage(root, 'sqlite_autoindex_names_1')
    const r = await l.lookup({ query: 'test zombie drops', version: V, online: false })
    assert.deepEqual(r.game.map((g) => g.id), ['test_zombie'], r.notes.join(' | '))
    assert.ok(r.notes.some((n) => /rebuilt/.test(n)), r.notes.join(' | '))
    assert.ok(!r.notes.some((n) => /--force/.test(n)), r.notes.join(' | '))
    assert.equal(gameIndexProblem(gameVersionDir(root, V)), null)
  } finally { l.close(); rm(root) }
})

test('F2 Z08-1: plain `update` (no --force) repairs a deeply damaged index without downloading', async (t) => {
  const root = tmpDir('g29f2-deep-cli')
  const net = noNetwork(t)
  try {
    install(root)
    zeroPage(root, 'sqlite_autoindex_names_1')
    const c = io()
    assert.equal(await runKnowledgeCli(['status', '--dir', root], c.io), 1)
    assert.equal(await runKnowledgeCli(['update', '--version', V, '--skip-wiki', '--dir', root], c.io), 0, c.err.join('\n'))
    assert.match(c.out.join('\n'), /rebuilt/)
    assert.equal(net.calls, 0)
    assert.equal(gameIndexProblem(gameVersionDir(root, V)), null)
  } finally { mock.restoreAll(); rm(root) }
})

// ------------------------------------------------------------------------- 4: no window without the file

test('F2 Z08-1: repairGameIndex swaps the rebuilt file over the old one (index.sqlite never missing)', (t) => {
  const root = tmpDir('g29f2-swap')
  try {
    install(root)
    const file = path.join(gameVersionDir(root, V), 'index.sqlite')
    fs.writeFileSync(file, 'not a database '.repeat(300))
    const real = fs.renameSync
    const seen: boolean[] = []
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === file) seen.push(fs.existsSync(file))
      return real(from, to)
    })
    repairGameIndex(gameVersionDir(root, V))
    mock.restoreAll()
    assert.deepEqual(seen, [true], 'the old file is still there when the new one is renamed over it')
    assert.equal(gameIndexProblem(gameVersionDir(root, V)), null)
  } finally { mock.restoreAll(); rm(root) }
})

test('F2 Z08-1: a short EPERM on the swap is retried; a lasting one is "locked", never a reason to download again', async (t) => {
  const root = tmpDir('g29f2-eperm')
  const net = noNetwork(t)
  try {
    install(root)
    const file = path.join(gameVersionDir(root, V), 'index.sqlite')
    const real = fs.renameSync
    let fails = 1
    t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
      if (String(to) === file && fails-- > 0) throw Object.assign(new Error('EPERM: operation not permitted, rename'), { code: 'EPERM' })
      return real(from, to)
    })
    fs.writeFileSync(file, 'not a database '.repeat(300))
    repairGameIndex(gameVersionDir(root, V))
    assert.equal(gameIndexProblem(gameVersionDir(root, V)), null)
    fs.writeFileSync(file, 'not a database '.repeat(300))
    fails = 1_000
    const c = io()
    assert.equal(await runKnowledgeCli(['update', '--version', V, '--skip-wiki', '--dir', root], c.io), 1)
    const all = [...c.out, ...c.err].join('\n')
    assert.doesNotMatch(all, /downloading again/)
    assert.match(all, /locked|in use/)
    assert.equal(net.calls, 0)
    assert.equal(readGameManifest(gameVersionDir(root, V))?.sourceDetail, 'a', 'the installed data is kept')
  } finally { mock.restoreAll(); rm(root) }
})

// ------------------------------------------------------------------------- 5: recovery

test('F2 Z08-2: an .old copy older than an hour is recovered even if its pid is alive again (reused pid)', () => {
  const root = tmpDir('g29f2-pid')
  try {
    install(root)
    const game = path.join(root, 'game')
    const old = path.join(game, `${V}.old-${process.ppid}`)
    fs.renameSync(path.join(game, V), old)
    const twoHoursAgo = new Date(Date.now() - 2 * 3600_000)
    fs.utimesSync(old, twoHoursAgo, twoHoursAgo)
    assert.ok(recoverGameInstalls(root).some((a) => /restored 26\.3/.test(a)))
    assert.deepEqual(fs.readdirSync(game), [V])
    // A fresh one of a live process is still left alone.
    fs.cpSync(path.join(game, V), old, { recursive: true })
    assert.deepEqual(recoverGameInstalls(root), [])
  } finally { rm(root) }
})

test('F2 Z08-2: an .old copy beside an install that does not open (bad manifest / no index) is put back, not deleted', () => {
  for (const breakIt of [
    (dir: string) => fs.writeFileSync(path.join(dir, 'manifest.json'), '{ broken'),
    (dir: string) => fs.rmSync(path.join(dir, 'index.sqlite')),
    (dir: string) => fs.writeFileSync(path.join(dir, 'index.sqlite'), 'not a database')
  ]) {
    const root = tmpDir('g29f2-sound')
    try {
      install(root, 'good')
      const game = path.join(root, 'game')
      fs.cpSync(path.join(game, V), path.join(game, `${V}.old-2147483645`), { recursive: true })
      breakIt(path.join(game, V))
      const actions = recoverGameInstalls(root)
      assert.ok(actions.some((a) => /restored 26\.3/.test(a)), actions.join(' | '))
      assert.deepEqual(fs.readdirSync(game).filter((n) => !n.startsWith('.')), [V])
      assert.equal(gameIndexProblem(gameVersionDir(root, V)), null)
    } finally { rm(root) }
  }
})
