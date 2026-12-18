// Task 27 (Colab mode): state snapshots (save / restore) of an install into a state folder.
// Every test builds its own install root and state folder under the system temp folder and removes them.
// No network, no child process. File contents are compared as bytes, so line endings do not matter.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { DatabaseSync } from 'node:sqlite'
import { unpackTar, packTar } from '../mcmate/tar-lite.mjs'
import {
  STATE_VERSION, DEFAULT_KEEP, MANIFEST_FILE, MANIFEST_BAK_FILE, SNAPSHOT_DIR, MARKER_REL,
  statePlan, saveSnapshot, restoreSnapshot, stateStatus, probeStateDir, snapshotName,
} from '../mcmate/colab-state.mjs'

const T0 = Date.parse('2026-12-18T10:00:00.000Z')
const clock = (start = T0) => {
  const c = { t: start }
  c.now = () => c.t
  return c
}

function tmpDir(t, tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `mcmate-g27-${tag}-`))
  t.after(() => fs.rmSync(d, { recursive: true, force: true }))
  return d
}

function put(root, rel, content) {
  const f = path.join(root, ...rel.split('/'))
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.writeFileSync(f, content)
  return f
}
const read = (root, rel) => fs.readFileSync(path.join(root, ...rel.split('/')))
const has = (root, rel) => fs.existsSync(path.join(root, ...rel.split('/')))

const LEDGER = JSON.stringify({ version: 1, days: { '2026-12-18': { player: 1.25, advisor: 0.5 } }, months: { '2026-12': { player: 3.75, advisor: 0.5 } } }, null, 1)
const LEDGER_BAK = JSON.stringify({ version: 1, days: { '2026-12-18': { player: 1.0, advisor: 0.5 } }, months: { '2026-12': { player: 3.5, advisor: 0.5 } } }, null, 1)
const SESSION_ID = '0b5e1c2a-1111-4222-8333-944455556666'

/** Skeleton of a checkout (no state). layout 'oss': packages/{mcp,bot}; 'private': minecraft-agent-mcp, bot at the root. */
function skeleton(root, layout) {
  if (layout === 'oss') {
    fs.mkdirSync(path.join(root, 'packages', 'mcp'), { recursive: true })
    fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
    put(root, 'packages/bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/data/agent-local.sqlite' } } }))
  } else {
    fs.mkdirSync(path.join(root, 'minecraft-agent-mcp'), { recursive: true })
    fs.mkdirSync(path.join(root, 'supervisor'), { recursive: true })
    put(root, 'bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/veri/agent-yerel.sqlite' } } }))
  }
}
const dbDirOf = (layout) => (layout === 'oss' ? 'packages/bot/data' : 'bot/veri')
const dbRelOf = (layout) => (layout === 'oss' ? 'packages/bot/data/agent-local.sqlite' : 'bot/veri/agent-yerel.sqlite')

function makeDb(file, rows) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const db = new DatabaseSync(file)
  db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS learned_skills(id INTEGER PRIMARY KEY, name TEXT);')
  const ins = db.prepare('INSERT INTO learned_skills(name) VALUES (?)')
  for (let i = 0; i < rows; i++) ins.run(`skill-${i}`)
  db.close()
}
function countRows(file) {
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return db.prepare('SELECT count(*) AS n FROM learned_skills').get().n
  } finally {
    db.close()
  }
}

/** A full install with state, in the given layout. */
function install(root, layout) {
  skeleton(root, layout)
  put(root, 'config.json', JSON.stringify({ version: 1, botName: 'TestBot', budgets: { dailyUsd: 5 } }, null, 2))
  put(root, 'data/spend-ledger.json', LEDGER)
  put(root, 'data/spend-ledger.json.bak', LEDGER_BAK)
  put(root, 'data/notes/people.md', '# People\r\n- friend\r\n')
  put(root, 'data/notes/sessions/one-plugin.md', 'plugin session\n')
  put(root, 'data/minecraft-name.txt', 'TestBot\n')
  put(root, 'data/ms-cache/bot_live-cache.json', JSON.stringify({ cached: 'value-one' }))
  makeDb(path.join(root, ...dbRelOf(layout).split('/')), 25)
  put(root, `${dbDirOf(layout)}/mine-shafts.json`, '[]')
  put(root, `${dbRelOf(layout)}.baglanti.json`, JSON.stringify({ state: 'ok' }))
  put(root, `.runtime/claude-config/projects/content-mcmate/${SESSION_ID}.jsonl`, '{"type":"user"}\n{"type":"assistant"}\n')
  put(root, '.runtime/player-session.json', JSON.stringify({ version: 2, sessionId: SESSION_ID, totalCostUsd: 1.25 }))
  // Görev 29: a voice ledger in the bridge's own shape (defterKusuru); the old fixture ({ months }) fails that check.
  put(root, '.runtime/voice-cost.json', JSON.stringify({ aylar: { '2026-12': { usd: 0.1, kalemler: {} } } }))
  put(root, 'secrets/subscriptions.json', JSON.stringify({ entries: [] }))
  // never archived
  put(root, 'data/spend-ledger.json.lock', '123')
  put(root, 'data/spend-ledger.json.4242.1.ab.tmp', 'half')
  put(root, 'data/spend-ledger.json.4242.probe', '')
  put(root, 'data/spend-ledger.json.corrupt-2026-12-01', '{')
  put(root, `${dbDirOf(layout)}/old.db-journal`, 'j')
  put(root, '.env', 'MCMATE_SOMETHING=1\n')
  put(root, 'data/notes/local.env', 'X=1\n')
  put(root, '.runtime/olay-anahtari', 'abc')
  put(root, '.runtime/mcmate-processes.json', '{}')
  put(root, '.runtime/logs/supervisor.log', 'log')
  put(root, '.runtime/claude-config/settings.json', '{}')
  put(root, `${dbDirOf(layout)}/logs/x.jsonl`, '{}')
  put(root, 'data/notes/node_modules/pkg/index.js', '')
  return root
}

/** Removes the state of an install (a new VM: same path, code only). */
function wipeState(root, layout) {
  for (const rel of ['data', dbDirOf(layout), '.runtime', 'secrets', 'config.json', '.env']) fs.rmSync(path.join(root, ...rel.split('/')), { recursive: true, force: true })
}

function archivePaths(stateDir, seq) {
  const buf = fs.readFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(seq)))
  return unpackTar(zlib.gunzipSync(buf))
}
const readManifest = (stateDir, name = MANIFEST_FILE) => JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'))
const codes = (warnings) => warnings.map((w) => w.split(':')[0])

const STATE_RELS = (layout) => [
  'config.json',
  'data/spend-ledger.json',
  'data/spend-ledger.json.bak',
  'data/notes/people.md',
  'data/notes/sessions/one-plugin.md',
  'data/minecraft-name.txt',
  'data/ms-cache/bot_live-cache.json',
  `${dbDirOf(layout)}/mine-shafts.json`,
  `${dbRelOf(layout)}.baglanti.json`,
  `.runtime/claude-config/projects/content-mcmate/${SESSION_ID}.jsonl`,
  '.runtime/player-session.json',
  '.runtime/voice-cost.json',
  'secrets/subscriptions.json',
]

test('constants', () => {
  assert.equal(STATE_VERSION, 1)
  assert.equal(DEFAULT_KEEP, 3)
})

for (const layout of ['oss', 'private']) {
  test(`statePlan (${layout} layout): state files in, excluded files out, transcript first and session record last`, (t) => {
    const root = install(tmpDir(t, `plan-${layout}`), layout)
    const plan = statePlan({ root, env: {} })
    assert.equal(plan.layout, layout)
    const rels = plan.items.map((i) => i.rel)
    for (const rel of [...STATE_RELS(layout), dbRelOf(layout)]) assert.ok(rels.includes(rel), `missing ${rel}`)
    for (const bad of ['.env', '.runtime/olay-anahtari', '.runtime/mcmate-processes.json', '.runtime/claude-config/settings.json', 'data/notes/local.env']) {
      assert.ok(!rels.includes(bad), `included ${bad}`)
    }
    for (const rel of rels) assert.doesNotMatch(rel, /\.lock$|\.tmp$|\.probe$|\.corrupt-|-wal$|-shm$|-journal$|\/logs\/|node_modules/)
    if (layout === 'private') assert.ok(rels.every((r) => !r.startsWith('packages/')), 'no packages/ paths in the private layout')
    assert.equal(plan.items.find((i) => i.rel === dbRelOf(layout)).kind, 'sqlite')
    assert.equal(plan.items.find((i) => i.rel === 'data/spend-ledger.json.bak').kind, 'json')
    assert.equal(plan.items.find((i) => i.rel === 'data/notes/people.md').kind, 'file')
    assert.ok(rels[0].startsWith('.runtime/claude-config/projects/'), 'transcripts first')
    assert.equal(rels[rels.length - 1], '.runtime/player-session.json', 'session record last')
    assert.ok(plan.skipped.some((s) => s.rel === 'data/notes/local.env' && s.reason === 'excluded'), 'excluded files inside walked folders are listed')
    assert.ok(plan.skipped.some((s) => s.rel === `${dbDirOf(layout)}/old.db-journal` && s.reason === 'excluded'))
  })

  test(`save + restore round trip (${layout} layout): ledger and .bak, notes, session record and transcript, SQLite rows`, async (t) => {
    const root = install(tmpDir(t, `rt-${layout}`), layout)
    const stateDir = path.join(tmpDir(t, `rt-${layout}-state`), 'mcmate')
    const c = clock()
    const before = new Map(STATE_RELS(layout).map((r) => [r, read(root, r)]))
    const saved = await saveSnapshot({ root, stateDir, env: { MCMATE_TIMEZONE: 'Europe/Istanbul' }, now: c.now, sessionId: 'run-a', reason: 'shutdown' })
    assert.equal(saved.ok, true, saved.error)
    assert.equal(saved.seq, 1)
    assert.equal(saved.file, 'snap-000001.tar.gz')
    assert.match(saved.sha256, /^[0-9a-f]{64}$/)
    assert.equal(saved.files, STATE_RELS(layout).length + 1)
    assert.ok(has(root, MARKER_REL))
    const m = readManifest(stateDir)
    assert.equal(m.latest, 1)
    assert.equal(m.sessionId, 'run-a')
    assert.equal(m.timezone, 'Europe/Istanbul')
    assert.equal(m.installRoot, path.resolve(root))
    assert.equal(m.savedAt, new Date(T0).toISOString())
    assert.deepEqual(Object.keys(m.snapshots[0]).sort(), ['bytes', 'file', 'files', 'reason', 'savedAt', 'seq', 'sessionId', 'sha256'])
    assert.equal(m.snapshots[0].reason, 'shutdown')
    assert.deepEqual(readManifest(stateDir, MANIFEST_BAK_FILE), m, '.bak is the same manifest')
    assert.ok(!fs.existsSync(path.join(root, '.runtime', 'colab-stage')), 'stage folder removed')

    const entries = archivePaths(stateDir, 1)
    assert.equal(entries[0].path, 'mcmate-snapshot.json')
    const meta = JSON.parse(entries[0].data.toString('utf8'))
    assert.equal(meta.seq, 1)
    assert.equal(meta.sessionId, 'run-a')
    const order = entries.map((e) => e.path)
    assert.ok(order.indexOf(`.runtime/claude-config/projects/content-mcmate/${SESSION_ID}.jsonl`) < order.indexOf('.runtime/player-session.json'), 'transcript before session record')

    wipeState(root, layout)
    c.t += 60_000
    const r = await restoreSnapshot({ root, stateDir, env: {}, now: c.now })
    assert.equal(r.restored, true, JSON.stringify(r))
    assert.equal(r.reason, 'ok')
    assert.equal(r.seq, 1)
    assert.equal(r.files, saved.files)
    assert.equal(r.timezone, 'Europe/Istanbul')
    assert.equal(r.sessionId, 'run-a')
    assert.deepEqual(r.skippedCorrupt, [])
    assert.equal(r.preRestoreDir, undefined, 'nothing local to move aside')
    for (const [rel, buf] of before) assert.ok(read(root, rel).equals(buf), `restored ${rel}`)
    // the ledger keeps its day and month totals, and its .bak
    const ledger = JSON.parse(read(root, 'data/spend-ledger.json'))
    assert.equal(ledger.days['2026-12-18'].player, 1.25)
    assert.equal(ledger.months['2026-12'].player, 3.75)
    assert.equal(JSON.parse(read(root, 'data/spend-ledger.json.bak')).months['2026-12'].player, 3.5)
    assert.equal(countRows(path.join(root, ...dbRelOf(layout).split('/'))), 25)
    assert.ok(!has(root, '.env') && !has(root, '.runtime/olay-anahtari') && !has(root, 'data/spend-ledger.json.lock'))
    const marker = JSON.parse(read(root, MARKER_REL))
    assert.equal(marker.lastSeq, 1)
    assert.equal(marker.restoredFrom.seq, 1)
    assert.equal(marker.restoredFrom.sessionId, 'run-a')
  })
}

test('excluded files never enter the archive', async (t) => {
  const root = install(tmpDir(t, 'excl'), 'oss')
  const stateDir = tmpDir(t, 'excl-state')
  const db = path.join(root, ...dbRelOf('oss').split('/'))
  const live = new DatabaseSync(db) // keeps -wal / -shm present
  let saved
  try {
    live.exec('INSERT INTO learned_skills(name) VALUES (\'live\')')
    assert.ok(fs.existsSync(`${db}-wal`))
    saved = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
  } finally {
    live.close() // before the temp folder is removed (an open handle blocks the removal on Windows)
  }
  assert.equal(saved.ok, true, saved.error)
  for (const e of archivePaths(stateDir, 1)) {
    assert.doesNotMatch(e.path, /\.lock$|\.tmp$|\.part$|\.probe$|\.corrupt-|-wal$|-shm$|-journal$|(^|\/)\.env$|\.env$|olay-anahtari|mcmate-processes|\/logs\/|node_modules|colab-state\.json/, e.path)
  }
})

test('SQLite in WAL mode with an open writer: the snapshot is consistent and the restored database has the rows', async (t) => {
  const root = tmpDir(t, 'wal')
  skeleton(root, 'oss')
  const stateDir = tmpDir(t, 'wal-state')
  const db = path.join(root, ...dbRelOf('oss').split('/'))
  fs.mkdirSync(path.dirname(db), { recursive: true })
  const w = new DatabaseSync(db)
  let saved
  try {
    w.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE learned_skills(id INTEGER PRIMARY KEY, name TEXT);')
    const ins = w.prepare('INSERT INTO learned_skills(name) VALUES (?)')
    for (let i = 0; i < 200; i++) ins.run(`skill-${i}`)
    assert.ok(fs.statSync(`${db}-wal`).size > 0, 'rows are in the WAL, not yet in the main file')
    saved = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
  } finally {
    w.close() // before the temp folder is removed (an open handle blocks the removal on Windows)
  }
  assert.equal(saved.ok, true, saved.error)
  assert.ok(!codes(saved.warnings).includes('carriedOver'), saved.warnings.join('\n'))
  const paths = archivePaths(stateDir, 1).map((e) => e.path)
  assert.ok(paths.includes(dbRelOf('oss')))
  assert.ok(!paths.some((p) => p.endsWith('-wal') || p.endsWith('-shm')))

  const other = tmpDir(t, 'wal-new')
  skeleton(other, 'oss')
  const r = await restoreSnapshot({ root: other, stateDir, env: {}, now: clock().now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.ok(codes(r.warnings).includes('installRootChanged'), 'restoring into another path is reported')
  assert.equal(countRows(path.join(other, ...dbRelOf('oss').split('/'))), 200)
})

test('restore moves a stale WAL next to a replaced database aside', async (t) => {
  const root = install(tmpDir(t, 'stalewal'), 'oss')
  const stateDir = tmpDir(t, 'stalewal-state')
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })).ok, true)
  const db = path.join(root, ...dbRelOf('oss').split('/'))
  wipeState(root, 'oss')
  fs.mkdirSync(path.dirname(db), { recursive: true })
  fs.writeFileSync(`${db}-wal`, 'stale wal from another database')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: clock().now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.ok(!fs.existsSync(`${db}-wal`), 'stale WAL moved away')
  assert.ok(r.preRestoreDir && fs.existsSync(path.join(r.preRestoreDir, ...`${dbRelOf('oss')}-wal`.split('/'))))
  assert.equal(countRows(db), 25)
})

// Görev 29 (Z01): the money ledger is no longer carried over from an older snapshot (it would lack the newest
// spending); that case is covered in g29-colab-state.test.mjs. Carry-over stays for other JSON state files.
test('an invalid JSON source never replaces the good copy: the previous version is carried over', async (t) => {
  const root = install(tmpDir(t, 'badjson'), 'oss')
  const stateDir = tmpDir(t, 'badjson-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  put(root, 'data/ms-cache/bot_live-cache.json', '{"cached":"val') // half-written
  put(root, 'data/notes/new.json', '{ not json') // no previous copy
  put(root, 'data/notes/people.md', 'changed\n')
  c.t += 300_000
  const s2 = await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })
  assert.equal(s2.ok, true, s2.error)
  assert.ok(s2.warnings.some((w) => w.startsWith('carriedOver: data/ms-cache/bot_live-cache.json ')), s2.warnings.join('\n'))
  assert.ok(s2.warnings.some((w) => w.startsWith('notSaved: data/notes/new.json')), s2.warnings.join('\n'))
  const byPath = new Map(archivePaths(stateDir, 2).map((e) => [e.path, e.data]))
  assert.equal(byPath.get('data/ms-cache/bot_live-cache.json').toString('utf8'), JSON.stringify({ cached: 'value-one' }), 'the good copy from snapshot 1')
  assert.ok(!byPath.has('data/notes/new.json'))
  assert.equal(byPath.get('data/notes/people.md').toString('utf8'), 'changed\n', 'other files are current')
})

test('local-newer: the same install is not restored over; a newer state folder needs force', async (t) => {
  const rootA = install(tmpDir(t, 'ln-a'), 'oss')
  const rootB = install(tmpDir(t, 'ln-b'), 'oss')
  const stateDir = tmpDir(t, 'ln-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root: rootA, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  const same = await restoreSnapshot({ root: rootA, stateDir, env: {}, now: c.now })
  assert.equal(same.restored, false)
  assert.equal(same.reason, 'local-newer')

  // B restores 1, then A saves 2: B's local files are older than the state folder
  assert.equal((await restoreSnapshot({ root: rootB, stateDir, env: {}, now: c.now })).restored, true)
  put(rootB, 'data/notes/people.md', 'local edit on B\n')
  put(rootA, 'data/notes/people.md', 'edit on A\n')
  c.t += 300_000
  assert.equal((await saveSnapshot({ root: rootA, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).seq, 2)
  const noForce = await restoreSnapshot({ root: rootB, stateDir, env: {}, now: c.now })
  assert.equal(noForce.restored, false)
  assert.equal(noForce.reason, 'local-newer')
  assert.ok(codes(noForce.warnings).includes('stateDirAhead'), noForce.warnings.join('\n'))
  assert.equal(read(rootB, 'data/notes/people.md').toString(), 'local edit on B\n', 'untouched without force')

  c.t += 1000
  const forced = await restoreSnapshot({ root: rootB, stateDir, env: {}, now: c.now, force: true })
  assert.equal(forced.restored, true, JSON.stringify(forced))
  assert.equal(forced.seq, 2)
  assert.equal(read(rootB, 'data/notes/people.md').toString(), 'edit on A\n')
  assert.ok(forced.preRestoreDir.startsWith(path.join(rootB, '.runtime', 'colab-pre-restore-')))
  assert.equal(fs.readFileSync(path.join(forced.preRestoreDir, 'data', 'notes', 'people.md'), 'utf8'), 'local edit on B\n', 'the local copy is kept aside')
  assert.ok(!fs.existsSync(path.join(forced.preRestoreDir, 'data', 'spend-ledger.json')), 'identical files are not moved')
  assert.equal(JSON.parse(read(rootB, MARKER_REL)).lastSeq, 2)
})

test('an unreadable local marker counts as local state: no restore without force', async (t) => {
  const root = install(tmpDir(t, 'badmarker'), 'oss')
  const stateDir = tmpDir(t, 'badmarker-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  put(root, MARKER_REL, '{"version":1,"lastSe')
  put(root, 'data/notes/people.md', 'local\n')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, false)
  assert.equal(r.reason, 'local-newer')
  assert.ok(codes(r.warnings).includes('markerUnreadable'), r.warnings.join('\n'))
  assert.equal(read(root, 'data/notes/people.md').toString(), 'local\n')
  const forced = await restoreSnapshot({ root, stateDir, env: {}, now: c.now, force: true })
  assert.equal(forced.restored, true)
  assert.equal(JSON.parse(read(root, MARKER_REL)).lastSeq, 1, 'marker rewritten')
})

test('foreignSession: a recent snapshot of another session gives a warning, the save still happens', async (t) => {
  const rootA = install(tmpDir(t, 'fs-a'), 'oss')
  const rootB = install(tmpDir(t, 'fs-b'), 'oss')
  const stateDir = tmpDir(t, 'fs-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root: rootA, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  c.t += 60_000
  const own = await saveSnapshot({ root: rootA, stateDir, env: {}, now: c.now, sessionId: 'run-a' })
  assert.ok(!codes(own.warnings).includes('foreignSession'))
  c.t += 60_000
  const b = await saveSnapshot({ root: rootB, stateDir, env: {}, now: c.now, sessionId: 'run-b' })
  assert.equal(b.ok, true)
  assert.equal(b.seq, 3)
  assert.ok(codes(b.warnings).includes('foreignSession'), b.warnings.join('\n'))
  assert.equal(readManifest(stateDir).sessionId, 'run-b', 'last writer wins')
  // the same install re-run with a new session id (cell run again) is not foreign: the marker names the last writer
  c.t += 60_000
  const rerun = await saveSnapshot({ root: rootB, stateDir, env: {}, now: c.now, sessionId: 'run-b2' })
  assert.ok(!codes(rerun.warnings).includes('foreignSession'), rerun.warnings.join('\n'))
  // an old snapshot of another session is not a warning
  c.t += 11 * 60_000
  const late = await saveSnapshot({ root: rootA, stateDir, env: {}, now: c.now, sessionId: 'run-a' })
  assert.ok(!codes(late.warnings).includes('foreignSession'), late.warnings.join('\n'))
})

test('keep: older generations are deleted after the manifest is written', async (t) => {
  const root = install(tmpDir(t, 'keep'), 'oss')
  const stateDir = tmpDir(t, 'keep-state')
  const c = clock()
  for (let i = 1; i <= 5; i++) {
    c.t += 300_000
    const s = await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a', keep: 3 })
    assert.equal(s.seq, i)
  }
  const files = fs.readdirSync(path.join(stateDir, SNAPSHOT_DIR)).sort()
  assert.deepEqual(files, ['snap-000003.tar.gz', 'snap-000004.tar.gz', 'snap-000005.tar.gz'])
  assert.deepEqual(readManifest(stateDir).snapshots.map((s) => s.seq), [5, 4, 3])
  const bad = await saveSnapshot({ root, stateDir, env: {}, now: c.now, keep: 0 })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'bad-args')
})

test('interrupted save: a half-written .part archive is ignored and cleaned up by the next save', async (t) => {
  const root = install(tmpDir(t, 'part'), 'oss')
  const stateDir = tmpDir(t, 'part-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  const part = path.join(stateDir, SNAPSHOT_DIR, 'snap-000002.tar.gz.999.deadbeef.part')
  fs.writeFileSync(part, Buffer.from([0x1f, 0x8b, 0x08, 0x00, 1, 2, 3]))
  assert.deepEqual(stateStatus({ root, stateDir, now: c.now }).parts, [path.basename(part)])
  wipeState(root, 'oss')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, true)
  assert.equal(r.seq, 1)
  assert.deepEqual(r.skippedCorrupt, [])
  c.t += 300_000
  const s2 = await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })
  assert.equal(s2.seq, 2)
  assert.ok(!fs.existsSync(part), 'stale part removed')
})

test('interrupted save: an archive without a manifest update is not used, and its number is not reused', async (t) => {
  const root = install(tmpDir(t, 'nomani'), 'oss')
  const stateDir = tmpDir(t, 'nomani-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  const manifest1 = fs.readFileSync(path.join(stateDir, MANIFEST_FILE))
  const bak1 = fs.readFileSync(path.join(stateDir, MANIFEST_BAK_FILE))
  put(root, 'data/notes/people.md', 'second\n')
  c.t += 300_000
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).seq, 2)
  // simulate a stop between the archive rename and the manifest write
  fs.writeFileSync(path.join(stateDir, MANIFEST_FILE), manifest1)
  fs.writeFileSync(path.join(stateDir, MANIFEST_BAK_FILE), bak1)
  wipeState(root, 'oss')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: c.now })
  assert.equal(r.seq, 1, 'the committed snapshot')
  assert.equal(read(root, 'data/notes/people.md').toString(), '# People\r\n- friend\r\n')
  c.t += 300_000
  const s3 = await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })
  assert.equal(s3.seq, 3, 'the uncommitted archive 2 is not overwritten')
  assert.ok(fs.existsSync(path.join(stateDir, SNAPSHOT_DIR, 'snap-000002.tar.gz')))
})

test('a corrupt newest generation falls back to the previous one and is kept on disk', async (t) => {
  const root = install(tmpDir(t, 'corrupt'), 'oss')
  const stateDir = tmpDir(t, 'corrupt-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  put(root, 'data/notes/people.md', 'second\n')
  c.t += 300_000
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).seq, 2)
  const f2 = path.join(stateDir, SNAPSHOT_DIR, 'snap-000002.tar.gz')
  const buf = fs.readFileSync(f2)
  buf[Math.floor(buf.length / 2)] ^= 0xff
  fs.writeFileSync(f2, buf)
  wipeState(root, 'oss')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, true)
  assert.equal(r.seq, 1)
  assert.equal(r.skippedCorrupt.length, 1)
  assert.equal(r.skippedCorrupt[0].seq, 2)
  assert.match(r.skippedCorrupt[0].error, /checksum/)
  assert.ok(fs.existsSync(f2), 'a corrupt archive is not deleted')
  assert.equal(read(root, 'data/notes/people.md').toString(), '# People\r\n- friend\r\n')
})

test('an archive whose content does not match its own file list is skipped even without a manifest checksum', async (t) => {
  const root = install(tmpDir(t, 'inner'), 'oss')
  const stateDir = tmpDir(t, 'inner-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  c.t += 300_000
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).seq, 2)
  // rebuild archive 2 with one changed file but the old file list, and point the manifest at the new bytes
  const entries = archivePaths(stateDir, 2)
  const i = entries.findIndex((e) => e.path === 'data/spend-ledger.json')
  entries[i] = { ...entries[i], data: Buffer.from('{"version":1,"days":{},"months":{}}') }
  const gz = zlib.gzipSync(packTar(entries))
  fs.writeFileSync(path.join(stateDir, SNAPSHOT_DIR, 'snap-000002.tar.gz'), gz)
  fs.rmSync(path.join(stateDir, MANIFEST_FILE))
  fs.rmSync(path.join(stateDir, MANIFEST_BAK_FILE))
  wipeState(root, 'oss')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: c.now })
  assert.equal(r.seq, 1)
  assert.match(r.skippedCorrupt[0].error, /checksum mismatch: data\/spend-ledger\.json/)
  assert.ok(codes(r.warnings).includes('manifestMissing'))
  assert.equal(read(root, 'data/spend-ledger.json').toString(), LEDGER)
})

test('a corrupt manifest falls back to MANIFEST.json.bak', async (t) => {
  const root = install(tmpDir(t, 'bak'), 'oss')
  const stateDir = tmpDir(t, 'bak-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: { MCMATE_TIMEZONE: 'UTC' }, now: c.now, sessionId: 'run-a' })).ok, true)
  fs.writeFileSync(path.join(stateDir, MANIFEST_FILE), '{"version":1,"lat')
  wipeState(root, 'oss')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, true)
  assert.equal(r.seq, 1)
  assert.equal(r.timezone, 'UTC')
  assert.ok(codes(r.warnings).includes('manifestCorrupt'))
  assert.ok(codes(r.warnings).includes('manifestFromBak'))
  // the next save repairs the manifest
  c.t += 300_000
  const s = await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })
  assert.equal(s.seq, 2)
  assert.equal(readManifest(stateDir).latest, 2)
})

test('both manifests corrupt: the snapshots folder is scanned; all archives corrupt: clean start, nothing touched', async (t) => {
  const root = install(tmpDir(t, 'scan'), 'oss')
  const stateDir = tmpDir(t, 'scan-state')
  const c = clock()
  for (let i = 0; i < 2; i++) {
    c.t += 300_000
    put(root, 'data/notes/people.md', `version ${i + 1}\n`)
    assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  }
  fs.writeFileSync(path.join(stateDir, MANIFEST_FILE), 'garbage')
  fs.writeFileSync(path.join(stateDir, MANIFEST_BAK_FILE), '[]')
  wipeState(root, 'oss')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, true)
  assert.equal(r.seq, 2)
  assert.equal(read(root, 'data/notes/people.md').toString(), 'version 2\n')
  assert.ok(codes(r.warnings).includes('manifestMissing'))

  for (const f of fs.readdirSync(path.join(stateDir, SNAPSHOT_DIR))) fs.writeFileSync(path.join(stateDir, SNAPSHOT_DIR, f), 'not an archive')
  wipeState(root, 'oss')
  put(root, 'data/notes/people.md', 'local only\n')
  const none = await restoreSnapshot({ root, stateDir, env: {}, now: c.now })
  assert.equal(none.restored, false)
  assert.equal(none.reason, 'no-valid-snapshot')
  assert.equal(none.skippedCorrupt.length, 2)
  assert.equal(read(root, 'data/notes/people.md').toString(), 'local only\n')
  assert.ok(!has(root, MARKER_REL), 'no marker after a clean start')
})

test('an empty or missing state folder is a clean start', async (t) => {
  const root = install(tmpDir(t, 'empty'), 'oss')
  const base = tmpDir(t, 'empty-state')
  for (const stateDir of [base, path.join(base, 'missing')]) {
    const r = await restoreSnapshot({ root, stateDir, env: {}, now: clock().now })
    assert.equal(r.restored, false)
    assert.equal(r.reason, 'empty')
  }
})

test('path escapes: a manifest naming an outside file is unusable; archive entries outside the state files are not restored', async (t) => {
  const root = tmpDir(t, 'escape')
  skeleton(root, 'oss')
  const stateDir = tmpDir(t, 'escape-state')
  fs.mkdirSync(path.join(stateDir, SNAPSHOT_DIR), { recursive: true })
  const crypto = await import('node:crypto')
  const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
  const files = [
    { path: 'tools/cli.mjs', data: Buffer.from('export {}\n') },
    { path: '.runtime/olay-anahtari', data: Buffer.from('x') },
    { path: '.env', data: Buffer.from('X=1\n') },
    { path: 'data/notes/ok.md', data: Buffer.from('fine\n') },
  ]
  const meta = { version: 1, seq: 1, savedAt: new Date(T0).toISOString(), sessionId: 'evil', installRoot: root, files: files.map((f) => ({ path: f.path, bytes: f.data.length, sha256: sha(f.data) })) }
  const gz = zlib.gzipSync(packTar([{ path: 'mcmate-snapshot.json', data: Buffer.from(JSON.stringify(meta)) }, ...files]))
  fs.writeFileSync(path.join(stateDir, SNAPSHOT_DIR, 'snap-000001.tar.gz'), gz)
  // a manifest whose file name leaves the snapshots folder is rejected as a whole
  const evil = { version: 1, latest: 1, sessionId: 'evil', savedAt: meta.savedAt, timezone: '', installRoot: root, snapshots: [{ seq: 1, file: '../../outside.tar.gz', sha256: sha(gz), bytes: gz.length }] }
  fs.writeFileSync(path.join(stateDir, MANIFEST_FILE), JSON.stringify(evil))
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: clock().now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.ok(codes(r.warnings).includes('manifestCorrupt'))
  assert.ok(has(root, 'data/notes/ok.md'))
  for (const rel of ['tools/cli.mjs', '.runtime/olay-anahtari', '.env']) {
    assert.ok(!has(root, rel), `${rel} written`)
    assert.ok(r.warnings.some((w) => w.startsWith(`notRestored: ${rel}`)), `${rel} reported`)
  }
})

test('stateStatus and probeStateDir', async (t) => {
  const root = install(tmpDir(t, 'status'), 'oss')
  const base = tmpDir(t, 'status-state')
  const stateDir = path.join(base, 'drive', 'mcmate')
  const before = stateStatus({ root, stateDir, now: clock().now })
  assert.equal(before.exists, false)
  assert.equal(before.writable, false)
  assert.equal(before.manifest, null)
  assert.ok(!fs.existsSync(stateDir), 'status does not create the folder')
  assert.deepEqual(probeStateDir(stateDir), { ok: true })
  assert.deepEqual(fs.readdirSync(stateDir), [], 'probe leaves nothing behind')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  c.t += 90_000
  const st = stateStatus({ root, stateDir, now: c.now })
  assert.equal(st.exists, true)
  assert.equal(st.writable, true)
  assert.equal(st.manifest.latest, 1)
  assert.equal(st.manifestSource, 'manifest')
  assert.equal(st.ageMs, 90_000)
  assert.equal(st.local.marker.lastSeq, 1)
  assert.equal(st.snapshots.length, 1)
  assert.equal(st.snapshots[0].inManifest, true)
  assert.ok(st.snapshots[0].bytes > 0)

  const fileInstead = path.join(base, 'a-file')
  fs.writeFileSync(fileInstead, 'x')
  const bad = probeStateDir(fileInstead)
  assert.equal(bad.ok, false)
  assert.ok(bad.error)
  assert.equal(probeStateDir('').ok, false)
})

test('saveSnapshot reports an unusable state folder as an error, not an exception', async (t) => {
  const root = install(tmpDir(t, 'sdfail'), 'oss')
  const base = tmpDir(t, 'sdfail-state')
  const fileInstead = path.join(base, 'a-file')
  fs.writeFileSync(fileInstead, 'x')
  const r = await saveSnapshot({ root, stateDir: fileInstead, env: {}, now: clock().now, sessionId: 'run-a' })
  assert.equal(r.ok, false)
  assert.equal(r.code, 'state-dir')
  assert.ok(Array.isArray(r.warnings))
  const missing = await saveSnapshot({ root, env: {}, now: clock().now })
  assert.equal(missing.ok, false)
  assert.equal(missing.code, 'bad-args')
})

test('MCMATE_CONFIG inside the root is saved; outside the root it is reported, not saved', async (t) => {
  const root = install(tmpDir(t, 'cfg'), 'oss')
  const outside = tmpDir(t, 'cfg-outside')
  put(root, 'data/config.json', JSON.stringify({ version: 1 }))
  const inside = statePlan({ root, env: { MCMATE_CONFIG: 'data/config.json' } })
  assert.ok(inside.items.some((i) => i.rel === 'data/config.json'))
  assert.ok(!inside.items.some((i) => i.rel === 'config.json'), 'only the named config')
  put(outside, 'config.json', '{}')
  const out = statePlan({ root, env: { MCMATE_CONFIG: path.join(outside, 'config.json') } })
  assert.ok(out.skipped.some((s) => s.reason === 'outside-root'))
  const s = await saveSnapshot({ root, stateDir: tmpDir(t, 'cfg-state'), env: { MCMATE_CONFIG: path.join(outside, 'config.json') }, now: clock().now, sessionId: 'run-a' })
  assert.equal(s.ok, true)
  assert.ok(s.warnings.some((w) => w.startsWith('notSaved:') && w.includes('outside-root')), s.warnings.join('\n'))
})
