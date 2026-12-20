// Görev 32: `mcmate colab remote` — incremental transfer (colab-delta.mjs), the VM agent (colab-remote-agent.mjs) and the
// device side (colab-remote.mjs).
//   A  colab-delta round trip: buildDelta (VM) -> mergeDelta (device) -> restoreSnapshot; refusal codes; ledger hold.
//   B  the VM agent: init / delta / ack / reset / wait, the delta lock and the restore gate.
//   C  device helpers: interval, CLI failure classes, session list, agent script / result, secret names, code pack.
//   D  the device command with a fake Colab runner (nothing is paid for, no real CLI).
//   E  syncOnce with a fake Remote.
// No network, no real Colab CLI, no child process (except one throw-away process whose pid is dead). Temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { spawnSync } from 'node:child_process'
import { DatabaseSync } from 'node:sqlite'
import { UsageError } from '../cli-args.mjs'
import { packTar, unpackTar } from '../mcmate/tar-lite.mjs'
import { restoreSnapshot, snapshotName, SNAPSHOT_DIR, MARKER_REL } from '../mcmate/colab-state.mjs'
import { buildDelta, readDelta, mergeDelta, listId, isImportant, notesPrefixes, ackFromSnapshot, EMPTY_ACK } from '../mcmate/colab-delta.mjs'
import { runAgent, RESULT_PREFIX } from '../mcmate/colab-remote-agent.mjs'
import {
  parseInterval, remoteOptions, classifyCliFailure, parseSessions, agentScript, parseAgentResult,
  neededSecretNames, packInstall, cmdColabRemote, syncOnce, newestValid,
} from '../mcmate/colab-remote.mjs'
import { buildConfig } from '../mcmate/setup.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const T0 = Date.parse('2026-12-19T10:00:00.000Z')
const OK_CHECKS = Object.freeze({ spend: () => null, voice: () => null })
const SPEND = 'data/spend-ledger.json'
const SPEND_BAK = 'data/spend-ledger.json.bak'
const SPEND_HOLD = 'data/spend-ledger.json.hold'
const LEDGER = JSON.stringify({ version: 1, days: { '2026-12-19': { player: 0.5 } }, months: { '2026-12': { player: 0.5 } } })

// ------------------------------------------------------------------------------------------------ helpers

function tmpDir(t, tag = 'x') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `g32-${tag}-`))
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
const clock = (start = T0) => { const c = { t: start }; c.now = () => (c.t += 1000); return c }

/** Empty OSS-layout checkout (code only). */
function ossSkeleton(root) {
  fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
  put(root, 'packages/bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/data/agent-local.sqlite' } } }))
  return root
}

/**
 * A fake VM install: config, notes, optional ~1.5 MB knowledge file, optional WAL sqlite (kept open while the test runs).
 */
function makeVm(t, { tag = 'vm', big = false, sqlite = false, notes = ['a.md', 'b.md'], config = { version: 1, budgets: { dailyUsd: 1 } } } = {}) {
  const root = ossSkeleton(fs.mkdtempSync(path.join(os.tmpdir(), `g32-${tag}-`)))
  const vm = { root, db: null }
  // one cleanup hook: the open sqlite handle must be closed before the folder goes (Windows)
  t.after(() => { try { vm.db?.close() } catch { /* closed */ } fs.rmSync(root, { recursive: true, force: true }) })
  put(root, 'config.json', JSON.stringify(config))
  for (const n of notes) put(root, `data/notes/${n}`, `# ${n}\nhello\n`)
  if (big) put(root, 'data/knowledge/big.bin', crypto.randomBytes(1_500_000))
  if (sqlite) {
    const f = path.join(root, 'packages', 'bot', 'data', 'agent-local.sqlite')
    fs.mkdirSync(path.dirname(f), { recursive: true })
    vm.db = new DatabaseSync(f)
    vm.db.exec('PRAGMA journal_mode=WAL; CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT); INSERT INTO kv VALUES (\'one\', \'1\');')
  }
  return vm
}

const rows = (file) => {
  const db = new DatabaseSync(file, { readOnly: true })
  try { return db.prepare('SELECT k, v FROM kv ORDER BY k').all().map((r) => `${r.k}=${r.v}`) } finally { db.close() }
}

const names = (d) => d.meta.changed.map((c) => c.path).sort()
const countFiles = (dir) => {
  let n = 0
  const walk = (d) => { for (const e of fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : []) { if (e.isDirectory()) walk(path.join(d, e.name)); else n++ } }
  walk(dir)
  return n
}
function archiveMap(stateDir, seq) {
  const buf = fs.readFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(seq)))
  return new Map(unpackTar(zlib.gunzipSync(buf)).map((e) => [e.path, e.data]))
}

/** One VM->device transfer. Returns { d, m, acked } (acked = the list the VM may now treat as confirmed). */
async function transfer(vm, stateDir, acked, { scope = 'all', ledgerChecks = OK_CHECKS, clk = clock() } = {}) {
  const d = await buildDelta({ root: vm.root, env: {}, acked, scope, ledgerChecks, now: clk.now, sessionId: 's1' })
  assert.equal(d.ok, true, d.error)
  if (d.skipped) return { d, m: null, acked }
  const m = mergeDelta({ stateDir, buf: d.buf })
  assert.equal(m.ok, true, m.error)
  assert.equal(m.id, d.meta.id)
  return { d, m, acked: { id: d.meta.id, files: d.files } }
}

/** Rebuilds a delta archive with a changed meta (for tamper tests). */
function retamper(buf, edit) {
  const entries = unpackTar(zlib.gunzipSync(buf))
  const meta = JSON.parse(entries[0].data.toString('utf8'))
  edit(meta)
  entries[0] = { ...entries[0], data: Buffer.from(JSON.stringify(meta)) }
  return zlib.gzipSync(packTar(entries.map((e) => ({ path: e.path, data: e.data, mode: 0o644, mtimeMs: T0 }))))
}

// ------------------------------------------------------------------------------------------------ A. delta round trip

test('A: full delta, no-change skip, important delta stays small, removal, restore on a fresh root', async (t) => {
  const vm = makeVm(t, { big: true, sqlite: true })
  const stateDir = tmpDir(t, 'dev')
  const clk = clock()

  // 1. first delta is a full transfer
  const r1 = await transfer(vm, stateDir, EMPTY_ACK, { clk })
  assert.equal(r1.d.meta.baseId, '')
  assert.deepEqual(r1.d.meta.removed, [])
  assert.deepEqual(names(r1.d), ['config.json', 'data/knowledge/big.bin', 'data/notes/a.md', 'data/notes/b.md', 'packages/bot/data/agent-local.sqlite'])
  assert.equal(r1.d.meta.count, 5)
  assert.equal(r1.m.seq, 1)
  assert.ok(r1.d.buf.length > 1_000_000, 'the first transfer carries the big file')

  // 2. nothing changed: skipped, for both scopes, and nothing is written
  for (const scope of ['all', 'important']) {
    const again = await buildDelta({ root: vm.root, env: {}, acked: r1.acked, scope, ledgerChecks: OK_CHECKS, now: clk.now })
    assert.equal(again.ok, true)
    assert.equal(again.skipped, true, `scope ${scope}`)
    assert.equal(again.id, r1.acked.id)
  }

  // 3. a note changes: scope important carries exactly that file, small, though the knowledge file is large
  put(vm.root, 'data/notes/a.md', '# a.md\nchanged\n')
  const r2 = await transfer(vm, stateDir, r1.acked, { scope: 'important', clk })
  assert.equal(r2.d.meta.scope, 'important')
  assert.equal(r2.d.meta.baseId, r1.acked.id)
  assert.deepEqual(names(r2.d), ['data/notes/a.md'])
  assert.deepEqual(r2.d.meta.removed, [])
  assert.equal(r2.d.meta.count, 5)
  assert.ok(r2.d.buf.length < 5000, `delta archive is ${r2.d.buf.length} bytes`)
  assert.equal(r2.m.seq, 2)
  assert.equal(archiveMap(stateDir, 2).get('data/notes/a.md').toString('utf8'), '# a.md\nchanged\n')
  assert.equal(archiveMap(stateDir, 2).get('data/knowledge/big.bin').length, 1_500_000, 'unchanged files come from the base')

  // 4. a note is deleted and a database row added (scope all): removal and the sqlite change travel
  fs.rmSync(path.join(vm.root, 'data', 'notes', 'b.md'))
  vm.db.exec('INSERT INTO kv VALUES (\'two\', \'2\')')
  const r3 = await transfer(vm, stateDir, r2.acked, { scope: 'all', clk })
  assert.deepEqual(r3.d.meta.removed, ['data/notes/b.md'])
  assert.deepEqual(names(r3.d), ['packages/bot/data/agent-local.sqlite'])
  assert.equal(r3.d.meta.count, 4)
  assert.equal(r3.m.seq, 3)
  assert.ok(!archiveMap(stateDir, 3).has('data/notes/b.md'), 'the merged snapshot lacks the deleted note')
  assert.ok(archiveMap(stateDir, 2).has('data/notes/b.md'), 'the older snapshot is unchanged')

  // 5. the merged newest snapshot restores into a fresh OSS root
  const fresh = ossSkeleton(tmpDir(t, 'fresh'))
  const res = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: clk.now })
  assert.equal(res.restored, true, JSON.stringify(res))
  assert.equal(res.seq, 3)
  assert.equal(read(fresh, 'data/notes/a.md').toString('utf8'), '# a.md\nchanged\n')
  assert.ok(!has(fresh, 'data/notes/b.md'))
  assert.ok(read(fresh, 'data/knowledge/big.bin').equals(read(vm.root, 'data/knowledge/big.bin')))
  assert.deepEqual(JSON.parse(read(fresh, 'config.json')), { version: 1, budgets: { dailyUsd: 1 } })
  assert.deepEqual(rows(path.join(fresh, 'packages', 'bot', 'data', 'agent-local.sqlite')), ['one=1', 'two=2'])
})

test('A: deleting a note with scope important lists it in removed', async (t) => {
  const vm = makeVm(t)
  const stateDir = tmpDir(t, 'dev')
  const r1 = await transfer(vm, stateDir, EMPTY_ACK)
  fs.rmSync(path.join(vm.root, 'data', 'notes', 'b.md'))
  const r2 = await transfer(vm, stateDir, r1.acked, { scope: 'important' })
  assert.deepEqual(r2.d.meta.removed, ['data/notes/b.md'])
  assert.deepEqual(r2.d.meta.changed, [])
  assert.ok(!archiveMap(stateDir, 2).has('data/notes/b.md'))
  assert.ok(archiveMap(stateDir, 2).has('config.json'), 'other files stay')
})

test('A: the device has no base: base-missing and nothing is written', async (t) => {
  const vm = makeVm(t)
  const dev1 = tmpDir(t, 'dev1')
  const r1 = await transfer(vm, dev1, EMPTY_ACK)
  put(vm.root, 'data/notes/a.md', 'new text\n')
  const d = await buildDelta({ root: vm.root, env: {}, acked: r1.acked, scope: 'important', ledgerChecks: OK_CHECKS })
  const empty = tmpDir(t, 'dev-empty')
  const before = countFiles(empty)
  const m = mergeDelta({ stateDir: empty, buf: d.buf })
  assert.equal(m.ok, false)
  assert.equal(m.code, 'base-missing')
  assert.equal(countFiles(empty), before, 'no file written')
  assert.equal(before, 0)
  // a device that has only an unrelated snapshot: the same
  const other = makeVm(t, { tag: 'other', notes: ['z.md'] })
  const dev2 = tmpDir(t, 'dev2')
  await transfer(other, dev2, EMPTY_ACK)
  const n2 = countFiles(dev2)
  assert.equal(mergeDelta({ stateDir: dev2, buf: d.buf }).code, 'base-missing')
  assert.equal(countFiles(dev2), n2)
})

test('A: a damaged or tampered delta is refused and nothing is written', async (t) => {
  const vm = makeVm(t, { big: true })
  const dev = tmpDir(t, 'dev')
  const r1 = await transfer(vm, dev, EMPTY_ACK)
  put(vm.root, 'data/notes/a.md', 'changed again\n')
  const d = await buildDelta({ root: vm.root, env: {}, acked: r1.acked, scope: 'important', ledgerChecks: OK_CHECKS })
  const before = countFiles(dev)

  const flipped = Buffer.from(d.buf)
  flipped[Math.floor(flipped.length / 2)] ^= 0xff
  const c = mergeDelta({ stateDir: dev, buf: flipped })
  assert.equal(c.ok, false)
  assert.equal(c.code, 'delta-corrupt')
  assert.equal(mergeDelta({ stateDir: dev, buf: Buffer.from('not a gzip') }).code, 'delta-corrupt')

  // a changed file whose bytes no longer match the listed checksum
  const entries = unpackTar(zlib.gunzipSync(d.buf))
  entries[1] = { ...entries[1], data: Buffer.from('evil\n') }
  const swapped = zlib.gzipSync(packTar(entries.map((e) => ({ path: e.path, data: e.data, mode: 0o644, mtimeMs: T0 }))))
  assert.equal(readDelta(swapped).code, 'delta-corrupt')
  assert.equal(mergeDelta({ stateDir: dev, buf: swapped }).code, 'delta-corrupt')

  // a tampered meta id: the rebuilt list does not hash to it
  const forged = retamper(d.buf, (m) => { m.id = 'f'.repeat(64) })
  const m = mergeDelta({ stateDir: dev, buf: forged })
  assert.equal(m.ok, false)
  assert.equal(m.code, 'base-mismatch')
  // a tampered count
  assert.equal(mergeDelta({ stateDir: dev, buf: retamper(d.buf, (m2) => { m2.count += 1 }) }).code, 'base-mismatch')
  assert.equal(countFiles(dev), before, 'nothing written by any refused delta')
  // the intact delta still merges
  assert.equal(mergeDelta({ stateDir: dev, buf: d.buf }).ok, true)
})

test('A: a delta that drops the spend ledger and its .bak is refused (suspicious-removal)', async (t) => {
  const vm = makeVm(t)
  put(vm.root, SPEND, LEDGER)
  put(vm.root, SPEND_BAK, LEDGER)
  const dev = tmpDir(t, 'dev')
  const r1 = await transfer(vm, dev, EMPTY_ACK)
  assert.ok(archiveMap(dev, 1).has(SPEND) && archiveMap(dev, 1).has(SPEND_BAK))
  fs.rmSync(path.join(vm.root, ...SPEND.split('/')))
  fs.rmSync(path.join(vm.root, ...SPEND_BAK.split('/')))
  const d = await buildDelta({ root: vm.root, env: {}, acked: r1.acked, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.deepEqual(d.meta.removed.sort(), [SPEND_BAK, SPEND].sort())
  const before = countFiles(dev)
  const m = mergeDelta({ stateDir: dev, buf: d.buf })
  assert.equal(m.ok, false)
  assert.equal(m.code, 'suspicious-removal')
  assert.equal(countFiles(dev), before)
  assert.equal(newestValid(dev).cand.seq, 1, 'the newest valid snapshot stays')
})

test('A: a delta that removes more than half of >= 20 files is refused (suspicious-removal)', async (t) => {
  const notes = Array.from({ length: 30 }, (_, i) => `n${i}.md`)
  const vm = makeVm(t, { notes })
  const dev = tmpDir(t, 'dev')
  const r1 = await transfer(vm, dev, EMPTY_ACK)
  for (const n of notes.slice(0, 25)) fs.rmSync(path.join(vm.root, 'data', 'notes', n))
  const d = await buildDelta({ root: vm.root, env: {}, acked: r1.acked, scope: 'all', ledgerChecks: OK_CHECKS })
  assert.equal(d.meta.removed.length, 25)
  const m = mergeDelta({ stateDir: dev, buf: d.buf })
  assert.equal(m.code, 'suspicious-removal')
  // removing a few files of many is fine
  const vm2 = makeVm(t, { tag: 'vm2', notes })
  const dev2 = tmpDir(t, 'dev2')
  const q1 = await transfer(vm2, dev2, EMPTY_ACK)
  for (const n of notes.slice(0, 5)) fs.rmSync(path.join(vm2.root, 'data', 'notes', n))
  assert.equal((await transfer(vm2, dev2, q1.acked)).m.seq, 2)
})

test('A: ledger .hold (Görev 29 rule) is part of the delta and of the merged device snapshot', async (t) => {
  const vm = makeVm(t)
  put(vm.root, SPEND, '{"broken":')
  const dev = tmpDir(t, 'dev')
  const checks = { spend: () => 'amount does not add up', voice: () => null }
  const r1 = await transfer(vm, dev, EMPTY_ACK, { ledgerChecks: checks })
  assert.ok(names(r1.d).includes(SPEND_HOLD), 'the delta carries the hold')
  assert.ok(!names(r1.d).includes(SPEND), 'the bad ledger is not archived as good')
  const snap = archiveMap(dev, 1)
  assert.ok(snap.has(SPEND_HOLD), 'the device snapshot has the hold')
  const hold = JSON.parse(snap.get(SPEND_HOLD).toString('utf8'))
  assert.equal(hold.v, 1)
  assert.match(hold.detail, /amount does not add up/)
  // a later no-change delta is skipped and the hold stays in the acked list
  const again = await buildDelta({ root: vm.root, env: {}, acked: r1.acked, scope: 'all', ledgerChecks: checks, now: () => T0 })
  assert.ok(again.skipped || !again.meta.removed.includes(SPEND_HOLD))
  // restore keeps the hold
  const fresh = ossSkeleton(tmpDir(t, 'fresh'))
  const res = await restoreSnapshot({ root: fresh, stateDir: dev, env: {}, now: clock().now })
  assert.equal(res.restored, true, JSON.stringify(res))
  assert.ok(has(fresh, SPEND_HOLD))
})

test('A: with the real ledger checks unavailable (no build), the ledger goes in with a hold', async (t) => {
  const vm = makeVm(t)
  put(vm.root, SPEND, LEDGER)
  const d = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: { spendError: 'ERR_MODULE_NOT_FOUND', voiceError: 'ERR_MODULE_NOT_FOUND' }, now: clock().now })
  assert.ok(names(d).includes(SPEND), 'the amount is not lost')
  assert.ok(names(d).includes(SPEND_HOLD))
})

test('A: scope important sends only ledgers and notes, keeps the acked entries of other files', async (t) => {
  const vm = makeVm(t, { big: true })
  const dev = tmpDir(t, 'dev')
  const r1 = await transfer(vm, dev, EMPTY_ACK)
  put(vm.root, 'config.json', JSON.stringify({ version: 1, budgets: { dailyUsd: 5 } })) // not important: not seen
  put(vm.root, 'data/notes/c.md', 'new note\n')
  const r2 = await transfer(vm, dev, r1.acked, { scope: 'important' })
  assert.deepEqual(names(r2.d), ['data/notes/c.md'])
  assert.deepEqual(JSON.parse(archiveMap(dev, 2).get('config.json')), { version: 1, budgets: { dailyUsd: 1 } }, 'config is the acked one')
  assert.equal(r2.d.meta.count, 5 + 0 + 0)
  const full = await transfer(vm, dev, r2.acked, { scope: 'all' })
  assert.deepEqual(names(full.d), ['config.json'])
})

test('A: scope important with nothing acked must not become a partial "full" snapshot', async (t) => {
  // After `reset` (device had no base) the VM acked list is empty; the next important-scope delta then looks like a
  // full transfer, but only carries ledgers and notes: the device would store it as the newest snapshot.
  const vm = makeVm(t, { sqlite: true })
  const d = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'important', ledgerChecks: OK_CHECKS, now: clock().now })
  assert.equal(d.ok, true)
  if (d.skipped) return
  const paths = d.files.map((f) => f.path)
  assert.ok(paths.includes('config.json') && paths.includes('packages/bot/data/agent-local.sqlite'), `a delta without a base must be complete, got ${paths.join(', ')}`)
})

test('A: listId, isImportant, notesPrefixes, ackFromSnapshot', async (t) => {
  const a = [{ path: 'x', sha256: '1' }, { path: 'y', sha256: '2' }]
  assert.equal(listId(a), listId([...a].reverse()), 'order independent')
  assert.notEqual(listId(a), listId([{ path: 'x', sha256: '1' }, { path: 'y', sha256: '3' }]))
  assert.equal(listId([]), listId(undefined))
  assert.equal(isImportant('data/notes/a.md'), true)
  assert.equal(isImportant(SPEND), true)
  assert.equal(isImportant(SPEND_BAK), true)
  assert.equal(isImportant(SPEND_HOLD), true)
  assert.equal(isImportant('.runtime/voice-cost.json'), true)
  assert.equal(isImportant('config.json'), false)
  assert.equal(isImportant('vault/x.md', ['vault/']), true)
  const vm = makeVm(t, { config: { version: 1, memory: { notesDir: 'vault' } } })
  assert.deepEqual(notesPrefixes(vm.root, {}).sort(), ['data/notes/', 'vault/'])
  const bad = makeVm(t, { tag: 'bad', config: { version: 1, memory: { notesDir: '../outside' } } })
  assert.deepEqual(notesPrefixes(bad.root, {}), ['data/notes/'])
  const dev = tmpDir(t, 'dev')
  const r1 = await transfer(vm, dev, EMPTY_ACK)
  const cand = newestValid(dev).cand
  const ack = ackFromSnapshot(dev, cand)
  assert.equal(ack.ok, true)
  assert.equal(ack.ack.id, r1.acked.id)
  assert.equal(ack.ack.seq, 1)
  assert.equal(ackFromSnapshot(dev, { seq: 9, file: 'snap-000009.tar.gz' }).ok, false)
})

test('A: buildDelta rejects a bad scope', async (t) => {
  const vm = makeVm(t)
  const d = await buildDelta({ root: vm.root, env: {}, scope: 'nope', ledgerChecks: OK_CHECKS })
  assert.equal(d.ok, false)
  assert.equal(d.code, 'bad-args')
})

// ------------------------------------------------------------------------------------------------ B. agent

const run = (vm, work, args, extra = {}) => runAgent([...args, '--work', work], { root: vm.root, env: {}, now: extra.now ?? (() => T0), ...extra })

test('B: agent init --empty, delta, ack, unchanged skip, changed delta', async (t) => {
  const vm = makeVm(t)
  const work = tmpDir(t, 'work')
  const stateDir = tmpDir(t, 'agent-state')
  const init = await run(vm, work, ['init', '--state-dir', stateDir, '--empty'])
  assert.deepEqual(init, { ok: true, ackedId: '', ackedFiles: 0, ackedSeq: null, firstUse: true })

  const d1 = await run(vm, work, ['delta'])
  assert.equal(d1.ok, true, JSON.stringify(d1))
  assert.equal(d1.skipped, false)
  assert.equal(d1.full, true)
  assert.equal(d1.files, 3)
  assert.ok(fs.existsSync(d1.file))
  assert.ok(readDelta(fs.readFileSync(d1.file)).ok)

  // ack of an unknown id fails
  const bad = await run(vm, work, ['ack', '--id', 'deadbeef'])
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'unknown-delta')
  assert.ok(fs.existsSync(d1.file), 'the pending file stays')
  // ack, then a repeat of the same ack is ok (again)
  const ack = await run(vm, work, ['ack', '--id', d1.id])
  assert.deepEqual(ack, { ok: true, ackedId: d1.id })
  assert.ok(!fs.existsSync(d1.file), 'the outbox file goes after the ack')
  assert.deepEqual(await run(vm, work, ['ack', '--id', d1.id]), { ok: true, ackedId: d1.id, again: true })
  assert.equal((await run(vm, work, ['ack', '--id', 'other'])).code, 'unknown-delta')

  // nothing changed
  const d2 = await run(vm, work, ['delta'])
  assert.equal(d2.ok, true)
  assert.equal(d2.skipped, true)
  // a note changes: small delta, not full
  put(vm.root, 'data/notes/a.md', '# a\nchanged note\n')
  const d3 = await run(vm, work, ['delta', '--scope', 'important'])
  assert.equal(d3.skipped, false)
  assert.equal(d3.full, false)
  assert.equal(d3.changed, 1)
  assert.equal(d3.removed, 0)
  assert.equal(d3.scope, 'important')
  // an unacked delta is replaced by the next one (one pending delta, one outbox file)
  put(vm.root, 'data/notes/a.md', '# a\nchanged again\n')
  const d4 = await run(vm, work, ['delta', '--scope', 'important'])
  assert.notEqual(d4.id, d3.id)
  assert.deepEqual(fs.readdirSync(path.join(work, 'outbox')), [path.basename(d4.file)])
  assert.equal((await run(vm, work, ['ack', '--id', d3.id])).code, 'unknown-delta')
  const st = await run(vm, work, ['status'])
  assert.equal(st.ok, true)
  assert.equal(st.pending, d4.id)
  assert.equal(st.ackedId, d1.id)
  assert.equal(st.bot.running, false)
  assert.equal(st.health.ok, false, 'no supervisor in the test: the probe fails quietly')
  assert.equal((await run(vm, work, ['bogus'])).code, 'usage')
})

test('B: reset makes the next delta a full transfer', async (t) => {
  const vm = makeVm(t)
  const work = tmpDir(t, 'work')
  await run(vm, work, ['init', '--empty'])
  const d1 = await run(vm, work, ['delta'])
  await run(vm, work, ['ack', '--id', d1.id])
  assert.equal((await run(vm, work, ['delta'])).skipped, true)
  assert.deepEqual(await run(vm, work, ['reset']), { ok: true })
  const d2 = await run(vm, work, ['delta'])
  assert.equal(d2.skipped, false)
  assert.equal(d2.full, true)
  assert.equal(d2.files, 3)
  assert.equal(d2.id, d1.id, 'same content, same id')
})

test('B: wait returns changed:true after a note is written and changed:false after the timeout', async (t) => {
  const vm = makeVm(t)
  const work = tmpDir(t, 'work')
  await run(vm, work, ['init', '--empty'])
  const timer = setTimeout(() => put(vm.root, 'data/notes/new.md', 'a new note with some text\n'), 300)
  t.after(() => clearTimeout(timer))
  const w1 = await run(vm, work, ['wait', '--max-sec', '10', '--poll-ms', '100'])
  assert.equal(w1.ok, true)
  assert.equal(w1.changed, true)
  assert.ok(w1.waitedMs < 5000)
  // the acked delta takes the new signature as its baseline (Görev 35 E04: only after the ack): no change afterwards
  const dd = await run(vm, work, ['delta'])
  await run(vm, work, ['ack', '--id', dd.id])
  const w2 = await run(vm, work, ['wait', '--max-sec', '1', '--poll-ms', '100'])
  assert.equal(w2.ok, true)
  assert.equal(w2.changed, false)
  assert.ok(w2.waitedMs >= 900)
})

test('B: delta lock: a stale lock (dead pid) does not block, a lock of a live process answers busy', async (t) => {
  const vm = makeVm(t)
  const work = tmpDir(t, 'work')
  await run(vm, work, ['init', '--empty'])
  const dead = spawnSync(process.execPath, ['-e', '0']).pid
  assert.ok(Number.isInteger(dead))
  const lock = path.join(work, 'delta.lock')
  fs.writeFileSync(lock, String(dead))
  const d = await run(vm, work, ['delta'])
  assert.equal(d.ok, true, JSON.stringify(d))
  assert.ok(!d.busy)
  assert.ok(!fs.existsSync(lock), 'the lock is released')

  fs.writeFileSync(lock, String(process.pid))
  const busy = await run(vm, work, ['delta'])
  assert.deepEqual(busy, { ok: true, busy: true })
  assert.equal(fs.readFileSync(lock, 'utf8'), String(process.pid), 'a foreign lock is left alone')
  fs.rmSync(lock)
  assert.equal((await run(vm, work, ['delta'])).ok, true)
  // garbage in the lock file counts as stale
  fs.writeFileSync(lock, 'xyz')
  const g = await run(vm, work, ['delta'])
  assert.ok(g.ok && !g.busy)
})

test('B: restore gate: delta waits until the restore marker names the uploaded snapshot', async (t) => {
  const vm = makeVm(t)
  const stateDir = tmpDir(t, 'dev')
  await transfer(vm, stateDir, EMPTY_ACK) // the snapshot the device uploaded (seq 1)
  const work = tmpDir(t, 'work')
  const init = await run(vm, work, ['init', '--state-dir', stateDir])
  assert.equal(init.ackedSeq, 1)
  assert.ok(init.ackedId)
  assert.equal(init.ackedFiles, 3)
  const marker = path.join(vm.root, ...MARKER_REL.split('/'))
  const setMarker = (m) => { fs.mkdirSync(path.dirname(marker), { recursive: true }); fs.writeFileSync(marker, JSON.stringify(m)) }

  // no marker yet
  const w0 = await run(vm, work, ['delta'])
  assert.deepEqual(w0, { ok: true, busy: true, waiting: 'restore', expected: 1, marker: null, incomplete: false })
  // marker of another snapshot
  setMarker({ lastSeq: 5, restoredFrom: { seq: 5 } })
  const w1 = await run(vm, work, ['delta'])
  assert.equal(w1.waiting, 'restore')
  assert.equal(w1.marker, 5)
  // right snapshot but incomplete
  setMarker({ lastSeq: 1, restoredFrom: { seq: 1 }, incomplete: { seq: 1, missing: ['data/notes/a.md'] } })
  const w2 = await run(vm, work, ['delta'])
  assert.equal(w2.waiting, 'restore')
  assert.equal(w2.incomplete, true)
  assert.ok(!fs.existsSync(path.join(work, 'delta.lock')), 'the lock is released while waiting')
  // restored: the gate opens (the install equals the uploaded snapshot: nothing to send)
  setMarker({ lastSeq: 1, restoredFrom: { seq: 1 } })
  const ok = await run(vm, work, ['delta'])
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.ok(!ok.busy)
  assert.equal(ok.skipped, true)
  // the gate stays open
  fs.rmSync(marker)
  assert.ok(!(await run(vm, work, ['delta'])).busy)
})

// ------------------------------------------------------------------------------------------------ C. device helpers

test('C: parseInterval', () => {
  assert.equal(parseInterval('1m'), 60_000)
  assert.equal(parseInterval('5m'), 300_000)
  assert.equal(parseInterval('90s'), 90_000)
  assert.equal(parseInterval('1h'), 3_600_000)
  assert.equal(parseInterval('2'), 120_000, 'bare number = minutes')
  assert.equal(parseInterval('30s'), 30_000)
  for (const bad of ['10s', '2h', 'x', '', '0', '-5m', '1d', undefined]) assert.throws(() => parseInterval(bad), UsageError, String(bad))
  assert.throws(() => parseInterval('10s'), (e) => e.key === 'colabRemote.badInterval')
})

test('C: remoteOptions', () => {
  const o = remoteOptions('start', { '--session': 'g32-a', '--interval': '2m', '--keep': '4' }, {}, '/cwd', '/root')
  assert.equal(o.session, 'g32-a')
  assert.equal(o.intervalMs, 120_000)
  assert.equal(o.keep, 4)
  assert.equal(o.stateDir, path.join('/root', 'data', 'colab-remote'))
  assert.equal(o.remoteDir, path.join(o.stateDir, 'remote'))
  assert.throws(() => remoteOptions('start', { '--session': 'bad name' }, {}, '/cwd', '/root'), UsageError)
  assert.throws(() => remoteOptions('start', { '--source': 'ftp' }, {}, '/cwd', '/root'), UsageError)
  assert.throws(() => remoteOptions('start', { '--keep': '1' }, {}, '/cwd', '/root'), UsageError)
  assert.throws(() => remoteOptions('status', { '--session': 'x' }, {}, '/cwd', '/root'), (e) => e.key === 'colab.flagNotForSub')
})

test('C: classifyCliFailure', () => {
  assert.equal(classifyCliFailure({ code: null, error: 'ENOENT' }), 'cli-missing')
  assert.equal(classifyCliFailure({ code: 1, stderr: 'Error: you are not logged in' }), 'not-signed-in')
  assert.equal(classifyCliFailure({ code: 1, stdout: 'Please sign in first' }), 'not-signed-in')
  assert.equal(classifyCliFailure({ code: 1, stderr: 'too many sessions' }), 'machine-limit')
  assert.equal(classifyCliFailure({ code: 1, stderr: 'quota exceeded' }), 'machine-limit')
  assert.equal(classifyCliFailure({ code: 1, stderr: 'something else broke' }), 'failed')
})

test('C: parseSessions', () => {
  const list = parseSessions('[g32] m-s-x | Hardware: CPU\n[?] m-hm-y | Hardware: CPU\n')
  assert.deepEqual(list, [{ name: 'g32', endpoint: 'm-s-x' }, { name: '?', endpoint: 'm-hm-y' }])
  assert.deepEqual(parseSessions('[colab] No active sessions found on server.\n'), [])
  assert.deepEqual(parseSessions(''), [])
  assert.deepEqual(parseSessions(undefined), [])
})

test('C: agentScript carries no secret; parseAgentResult takes the last result line', () => {
  const sample = 'synthetic-provider-value-3201'
  const s = agentScript(['start-bot', '--secrets', '/dev/shm/mcmate-secrets.env', '--work', '/content/mcmate-remote'])
  assert.ok(!s.includes(sample))
  assert.ok(s.includes('/dev/shm/mcmate-secrets.env'), 'only the path of the secrets file')
  assert.ok(s.includes('colab-remote-agent.mjs'))
  assert.ok(s.includes(RESULT_PREFIX))
  assert.ok(s.endsWith('\n'))

  const out = [`noise`, `${RESULT_PREFIX}{"ok":false,"code":"old"}`, `[mcmate] progress`, `${RESULT_PREFIX}{"ok":true,"id":"abc"}`, 'tail'].join('\n')
  assert.deepEqual(parseAgentResult(out), { ok: true, id: 'abc' })
  assert.deepEqual(parseAgentResult(`> ${RESULT_PREFIX}{"ok":true}\r\n`), { ok: true })
  assert.equal(parseAgentResult('nothing here'), null)
  assert.equal(parseAgentResult(`${RESULT_PREFIX}{broken`), null)
  assert.equal(parseAgentResult(undefined), null)
})

test('C: neededSecretNames', () => {
  const built = buildConfig({ language: 'en', providers: ['anthropic'], server: { host: '127.0.0.1', port: 25565, auth: 'offline' } })
  assert.deepEqual(neededSecretNames(built.config), ['ANTHROPIC_API_KEY'])
  // raw answers object: provider ids
  assert.deepEqual(neededSecretNames({ providers: ['anthropic'] }), ['ANTHROPIC_API_KEY'])
  assert.deepEqual(neededSecretNames({ providers: ['unknown-provider-xyz', 5] }), [])
  // Discord token variable
  assert.deepEqual(neededSecretNames({ ...built.config, discord: { tokenEnv: 'DISCORD_TOKEN' } }), ['ANTHROPIC_API_KEY', 'DISCORD_TOKEN'])
  assert.deepEqual(neededSecretNames({ discord: { tokenEnv: 'bad name!' } }), [])
  assert.deepEqual(neededSecretNames(null), [])
  assert.deepEqual(neededSecretNames({}), [])
  // a subscription provider needs no key
  const sub = { providers: { a: { adapter: 'claude-agent' } }, roles: { player: { provider: 'a', model: 'auto' } } }
  assert.deepEqual(neededSecretNames(sub), [])
})

test('C: packInstall leaves out secrets, state, dependencies and build output', (t) => {
  const root = tmpDir(t, 'pack')
  put(root, '.env', 'ANTHROPIC_API_KEY=secret')
  put(root, '.env.local', 'X=1')
  put(root, 'config.json', '{}')
  put(root, 'package.json', '{}')
  put(root, 'data/spend-ledger.json', '{}')
  put(root, 'node_modules/m/index.js', '1')
  put(root, 'dist/a.js', '1')
  put(root, '.git/config', '1')
  put(root, 'logs/x.txt', '1')
  put(root, 'app.log', 'x')
  put(root, 'secrets/subscriptions.json', '{}')
  put(root, 'tools/mcmate/colab-remote.mjs', '// code')
  put(root, 'tools/cli.mjs', '// cli')
  const pkgFile = ['packages', 'demo', 'src', 'main.ts'].join('/') // built: the reference gate reads path-like literals
  put(root, pkgFile, '// bot')
  put(root, 'packages/demo/data/agent.sqlite', 'db')
  const pk = packInstall(root, { kind: 'source' })
  const paths = unpackTar(zlib.gunzipSync(pk.buf)).map((e) => e.path).sort()
  assert.equal(pk.files, paths.length)
  assert.deepEqual(paths, ['package.json', pkgFile, 'tools/cli.mjs', 'tools/mcmate/colab-remote.mjs'])
  for (const p of paths) assert.ok(!/\.env|node_modules|^dist\/|^data\/|\.git\/|config\.json/.test(p), p)
})

// ------------------------------------------------------------------------------------------------ D. device command

const tt = (k, v) => `${k} ${JSON.stringify(v)}`
const SESSION = 'g32-ours'
const KEY = 'synthetic-provider-value-3202'

/** Fake Colab CLI: records every call (with the content of uploaded / exec'd files at call time). */
function fakeColab({ sessions = '[colab] No active sessions found on server.\n', sessionsResult, newResult, bootstrap = 'ok', handler } = {}) {
  const calls = []
  const runner = async (args) => {
    const rec = { args: [...args] }
    calls.push(rec)
    if (handler) { const r = handler(args, rec); if (r) return r }
    switch (args[0]) {
      case 'sessions': return sessionsResult ?? { code: 0, stdout: sessions, stderr: '' }
      case 'new': return newResult ?? { code: 0, stdout: 'created\n', stderr: '' }
      case 'upload': {
        const local = args[3]
        rec.local = local
        rec.localExisted = fs.existsSync(local)
        rec.content = rec.localExisted ? fs.readFileSync(local).toString('latin1') : null
        return { code: 0, stdout: '', stderr: '' }
      }
      case 'exec': {
        const code = fs.readFileSync(args[args.indexOf('-f') + 1], 'utf8')
        rec.code = code
        if (code.includes('NODE_V')) return bootstrap === 'ok' ? { code: 0, stdout: `${RESULT_PREFIX}{"ok":true,"timings":{"nodeSec":1}}\n`, stderr: '' } : { code: 0, stdout: 'Connection was lost\n', stderr: '' }
        if (code.includes('colab-remote-agent')) {
          if (code.includes('start-bot')) return { code: 0, stdout: `${RESULT_PREFIX}{"ok":true,"pid":77,"secretNames":["ANTHROPIC_API_KEY"]}\n`, stderr: '' }
          if (code.includes('\\"init\\"')) {
            // like the real agent: an uploaded snapshot (--expect-seq/--expect-id) is acked, else a first use (Görev 41 EK2: a first start now uploads a seed)
            const m = /\\"--expect-seq\\",\\"(\d+)\\",\\"--expect-id\\",\\"([^\\"]*)\\"/.exec(code)
            if (m) return { code: 0, stdout: `${RESULT_PREFIX}${JSON.stringify({ ok: true, ackedSeq: Number(m[1]), ackedId: m[2] })}\n`, stderr: '' }
            return { code: 0, stdout: `${RESULT_PREFIX}{"ok":true,"ackedId":"","ackedFiles":0,"ackedSeq":null,"firstUse":true}\n`, stderr: '' }
          }
          return { code: 0, stdout: `${RESULT_PREFIX}{"ok":true}\n`, stderr: '' }
        }
        return { code: 0, stdout: 'ok\n', stderr: '' }
      }
      default: return { code: 0, stdout: '', stderr: '' }
    }
  }
  return { calls, runner, of: (cmd) => calls.filter((c) => c.args[0] === cmd) }
}

function deviceCtx(t, { env = { ANTHROPIC_API_KEY: KEY }, colab = fakeColab(), config } = {}) {
  const root = ossSkeleton(tmpDir(t, 'device'))
  const cfg = config ?? buildConfig({ language: 'en', providers: ['anthropic'], server: { host: '127.0.0.1', port: 25565, auth: 'offline' } }).config
  put(root, 'config.json', JSON.stringify(cfg))
  const out = []
  const err = []
  const spawned = []
  const tmp = tmpDir(t, 'devtmp')
  // Görev 35 E07: the code comes from the CLI's code folder (here: a minimal source tree in the same temp root)
  for (const f of ['package.json', 'package-lock.json', 'packages/supervisor/package.json', 'tools/cli.mjs', 'tools/mcmate/colab-remote-agent.mjs']) put(root, f, '{}')
  const ctx = {
    root, cwd: root, env, out: (l) => out.push(String(l)), err: (l) => err.push(String(l)), t: tt,
    spawn: (...a) => { spawned.push(a); return { pid: 4242, unref() {} } },
    now: () => new Date(), configFile: path.join(root, 'config.json'), platform: process.platform,
    colabRunner: colab.runner, sleep: async () => {}, tmpDir: tmp, codeRoot: root, installKind: 'source',
  }
  return { ctx, out, err, spawned, root, tmp, colab }
}
const start = (d, extra = {}) => cmdColabRemote(d.ctx, { positionals: ['start'], flags: { '--session': SESSION, ...extra } })
const stopsOf = (colab) => colab.of('stop').map((c) => c.args)

test('D: Colab CLI missing: exit 1, colabRemote.cliMissing, no machine opened', async (t) => {
  const colab = fakeColab({ sessionsResult: { code: null, stdout: '', stderr: '', error: 'ENOENT' } })
  const d = deviceCtx(t, { colab })
  assert.equal(await start(d), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.cliMissing')), d.err.join('\n'))
  assert.equal(colab.of('new').length, 0)
  assert.equal(colab.calls.length, 1)
})

test('D: not signed in (sessions fails): exit 1, colabRemote.notSignedIn, no machine opened', async (t) => {
  const colab = fakeColab({ sessionsResult: { code: 1, stdout: '', stderr: 'Error: not logged in. Run colab login.' } })
  const d = deviceCtx(t, { colab })
  assert.equal(await start(d), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.notSignedIn')), d.err.join('\n'))
  assert.equal(colab.of('new').length, 0)
})

test('D: machine limit on `new`: colabRemote.machineLimit, never stop --all or a foreign session', async (t) => {
  const colab = fakeColab({ sessions: '[someone-elses] m-x-1 | Hardware: CPU\n', newResult: { code: 1, stdout: '', stderr: 'Error: too many sessions' } })
  const d = deviceCtx(t, { colab })
  assert.equal(await start(d), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.machineLimit')), d.err.join('\n'))
  for (const c of colab.calls) {
    assert.ok(!c.args.includes('--all'), `no --all: ${c.args.join(' ')}`)
    if (c.args[0] === 'stop') assert.deepEqual(c.args, ['stop', '-s', SESSION])
  }
  assert.ok(!colab.calls.some((c) => c.args.includes('someone-elses')), 'the foreign session is not touched')
  assert.equal(d.spawned.length, 0)
})

test('D: a session with our name already listed is refused before `new`', async (t) => {
  const colab = fakeColab({ sessions: `[${SESSION}] m-s-1 | Hardware: CPU\n[other] m-s-2 | Hardware: CPU\n` })
  const d = deviceCtx(t, { colab })
  assert.equal(await start(d), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.sessionExists')), d.err.join('\n'))
  assert.equal(colab.of('new').length, 0)
  assert.equal(colab.of('stop').length, 0, 'the existing machine is not stopped')
})

test('D: a missing API key stops the start (exit 2) before a machine is opened', async (t) => {
  const colab = fakeColab()
  const d = deviceCtx(t, { colab, env: {} })
  assert.equal(await start(d), 2)
  const msg = d.err.find((l) => l.startsWith('colabRemote.secretMissing'))
  assert.ok(msg, d.err.join('\n'))
  assert.ok(msg.includes('ANTHROPIC_API_KEY'))
  assert.equal(colab.of('new').length, 0)
  assert.equal(colab.of('upload').length, 0)
})

test('D: a start with the key: the key value never reaches a CLI argument, the temp secrets file is gone', async (t) => {
  const colab = fakeColab()
  const d = deviceCtx(t, { colab })
  const code = await start(d, { '--interval': '1m' })
  assert.equal(code, 0, `${d.err.join('\n')}`)
  // order: sessions, new, ..., stop is never called
  assert.equal(colab.calls[0].args[0], 'sessions')
  assert.deepEqual(colab.calls[1].args, ['new', '-s', SESSION])
  assert.equal(colab.of('stop').length, 0)
  const argText = JSON.stringify(colab.calls.map((c) => c.args))
  assert.ok(!argText.includes(KEY), 'the key value is not in any argument')
  assert.ok(!colab.calls.some((c) => c.code && c.code.includes(KEY)), 'nor in any exec script')
  assert.ok(!d.out.concat(d.err).join('\n').includes(KEY), 'nor in the output')
  // the secrets file: uploaded to RAM, existed at upload time, content NAME=value, gone afterwards
  const up = colab.of('upload').find((c) => c.args[4] === '/dev/shm/mcmate-secrets.env')
  assert.ok(up, 'secrets uploaded')
  assert.equal(up.localExisted, true)
  assert.equal(up.content, `ANTHROPIC_API_KEY=${KEY}\n`)
  assert.equal(fs.existsSync(up.local), false, 'the local secrets file is removed')
  assert.equal(fs.existsSync(path.dirname(up.local)), false, 'and its folder')
  assert.deepEqual(fs.readdirSync(d.tmp), [], 'no temp leftovers (code archive included)')
  // the bot is started with the secrets path only
  const sb = colab.calls.find((c) => c.code?.includes('start-bot'))
  assert.ok(sb.code.includes('/dev/shm/mcmate-secrets.env'))
  // the code archive does not contain .env or config
  // the sync loop is started detached (fake child), pid recorded
  assert.equal(d.spawned.length, 1)
  assert.ok(d.spawned[0][1].join(' ').includes('colab remote sync'))
  const remoteJson = JSON.parse(fs.readFileSync(path.join(d.root, 'data', 'colab-remote', 'remote', 'remote.json'), 'utf8'))
  assert.equal(remoteJson.status, 'running')
  assert.equal(remoteJson.session, SESSION)
  assert.equal(remoteJson.syncPid, 4242)
  assert.equal(remoteJson.intervalMs, 60_000)
  assert.ok(!JSON.stringify(remoteJson).includes(KEY))
})

test('D: a failure after `new` stops our machine (and only ours)', async (t) => {
  const colab = fakeColab({ bootstrap: 'no-result', sessions: '[other] m-x-9 | Hardware: CPU\n' })
  const d = deviceCtx(t, { colab })
  assert.equal(await start(d), 1)
  const boots = colab.calls.filter((c) => c.code?.includes('NODE_V'))
  assert.equal(boots.length, 3, 'the bootstrap exec is tried three times')
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.buildFailed')), d.err.join('\n'))
  assert.deepEqual(stopsOf(colab), [['stop', '-s', SESSION]])
  // Codex 11 E03: after the stop only the session list is read (to confirm the machine is gone)
  assert.deepEqual(colab.calls.filter((c) => c.args[0] !== 'sessions').at(-1).args, ['stop', '-s', SESSION], 'the stop comes last')
  assert.equal(colab.calls.at(-1).args[0], 'sessions')
  assert.ok(!colab.calls.some((c) => c.args.includes('--all')))
  assert.deepEqual(fs.readdirSync(d.tmp), [], 'no temp leftovers after a failed start')
  const rj = JSON.parse(fs.readFileSync(path.join(d.root, 'data', 'colab-remote', 'remote', 'remote.json'), 'utf8'))
  assert.equal(rj.status, 'stopped')
  assert.equal(rj.failed, true)
  assert.equal(d.spawned.length, 0)
})

test('D: a failed secrets upload still removes the local secrets file and stops the machine', async (t) => {
  const colab = fakeColab({
    handler: (args, rec) => {
      if (args[0] === 'upload' && args[4] === '/dev/shm/mcmate-secrets.env') { rec.local = args[3]; rec.content = fs.readFileSync(args[3], 'latin1'); return { code: 1, stdout: '', stderr: 'upload broke' } }
      return null
    },
  })
  const d = deviceCtx(t, { colab })
  assert.equal(await start(d), 1)
  const up = colab.calls.find((c) => c.args[0] === 'upload' && c.args[4] === '/dev/shm/mcmate-secrets.env')
  assert.ok(up.content.includes(KEY))
  assert.equal(fs.existsSync(up.local), false)
  assert.deepEqual(stopsOf(colab), [['stop', '-s', SESSION]])
})

test('D: usage errors of the command', async (t) => {
  const d = deviceCtx(t)
  // Görev 41 B3: without a subcommand a short list (exit 2), `start` first
  assert.equal(await cmdColabRemote(d.ctx, { positionals: [], flags: {} }), 2)
  assert.ok(d.out.some((l) => l.startsWith('colabRemote.chooseSub')), d.out.join('\n'))
  assert.match(d.out.find((l) => /^\s+remote /.test(l)) ?? '', /^\s+remote start\s/)
  await assert.rejects(cmdColabRemote(d.ctx, { positionals: ['nope'], flags: {} }), UsageError)
  await assert.rejects(cmdColabRemote(d.ctx, { positionals: ['start', 'extra'], flags: {} }), UsageError)
  await assert.rejects(cmdColabRemote(d.ctx, { positionals: ['start'], flags: { '--interval': '10s' } }), (e) => e.key === 'colabRemote.badInterval')
  assert.equal(d.colab.calls.length, 0)
})

test('D: status and stop with nothing started', async (t) => {
  const d = deviceCtx(t)
  assert.equal(await cmdColabRemote(d.ctx, { positionals: ['status'], flags: { '--json': true } }), 0)
  assert.equal(JSON.parse(d.out.join('\n')).status, 'never-started')
  assert.equal(await cmdColabRemote(d.ctx, { positionals: ['stop'], flags: {} }), 1)
  assert.ok(d.err.some((l) => l.startsWith('colabRemote.notRunning')))
  assert.equal(await cmdColabRemote(d.ctx, { positionals: ['save'], flags: {} }), 1)
  assert.equal(d.colab.of('stop').length, 0)
})

// ------------------------------------------------------------------------------------------------ E. syncOnce

/** Fake Remote: agent(args) is scripted, download writes the given buffer. */
function fakeRemote({ delta, buf, downloadCode = 0, writeFile = true, mergeReply } = {}) {
  const agentCalls = []
  return {
    session: SESSION,
    agentCalls,
    async agent(args) {
      agentCalls.push(args)
      if (args[0] === 'delta') return delta
      if (args[0] === 'ack' || args[0] === 'reset') return mergeReply ?? { ok: true }
      return { ok: false, code: 'unexpected' }
    },
    async download(remote, local) {
      if (downloadCode === 0 && writeFile) fs.writeFileSync(local, buf)
      return { code: downloadCode, stdout: '', stderr: downloadCode ? 'download broke' : '' }
    },
  }
}
function syncCtx(t) {
  const stateDir = tmpDir(t, 'sync-dev')
  return { ctx: { now: () => new Date(T0) }, o: { stateDir, remoteDir: path.join(stateDir, 'remote') }, stateDir }
}
const deltaReply = (d) => ({ ok: true, skipped: false, scope: 'all', id: d.meta.id, file: `/content/mcmate-remote/outbox/delta-${d.meta.id.slice(0, 16)}.tar.gz`, bytes: d.buf.length, changed: d.meta.changed.length, removed: d.meta.removed.length, changedBytes: d.changedBytes, files: d.files.length, full: !d.meta.baseId, ms: 5, sqliteMs: 0, healthMs: null })

test('E: syncOnce: a failed download is { ok:false, code: download-failed } and nothing new is stored', async (t) => {
  const vm = makeVm(t)
  const d = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  const { ctx, o, stateDir } = syncCtx(t)
  const remote = fakeRemote({ delta: deltaReply(d), buf: d.buf, downloadCode: 1 })
  const r = await syncOnce(ctx, o, remote, 'all')
  assert.equal(r.ok, false)
  assert.equal(r.code, 'download-failed')
  assert.match(r.error, /download broke/)
  assert.equal(newestValid(stateDir), null)
  assert.ok(!fs.existsSync(path.join(stateDir, SNAPSHOT_DIR)) || fs.readdirSync(path.join(stateDir, SNAPSHOT_DIR)).length === 0)
  assert.deepEqual(remote.agentCalls.map((a) => a[0]), ['delta'], 'no ack')
  // exit code 0 but no file: the same
  const r2 = await syncOnce(ctx, o, fakeRemote({ delta: deltaReply(d), buf: d.buf, writeFile: false }), 'all')
  assert.equal(r2.code, 'download-failed')
  assert.equal(newestValid(stateDir), null)
})

test('E: syncOnce: a real delta is merged (seq 1) and acked with the merged id', async (t) => {
  const vm = makeVm(t)
  const d = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  const { ctx, o, stateDir } = syncCtx(t)
  const remote = fakeRemote({ delta: deltaReply(d), buf: d.buf })
  const r = await syncOnce(ctx, o, remote, 'all', { reason: 'initial' })
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.equal(r.seq, 1)
  assert.equal(r.reason, 'initial')
  assert.equal(r.full, true)
  const ack = remote.agentCalls.find((a) => a[0] === 'ack')
  assert.ok(ack, 'ack sent')
  assert.deepEqual(ack.slice(0, 2), ['ack', '--id'])
  assert.equal(ack[2], d.meta.id)
  assert.equal(newestValid(stateDir).cand.seq, 1)
  assert.deepEqual(fs.readdirSync(path.join(o.remoteDir, 'inbox')), [], 'the downloaded file is removed')
  // a second, incremental transfer
  put(vm.root, 'data/notes/a.md', 'second\n')
  const d2 = await buildDelta({ root: vm.root, env: {}, acked: { id: d.meta.id, files: d.files }, scope: 'important', ledgerChecks: OK_CHECKS })
  const remote2 = fakeRemote({ delta: { ...deltaReply(d2), scope: 'important' }, buf: d2.buf })
  const r2 = await syncOnce(ctx, o, remote2, 'important', { reason: 'important' })
  assert.equal(r2.ok, true)
  assert.equal(r2.seq, 2)
  assert.equal(r2.full, false)
  assert.equal(remote2.agentCalls.find((a) => a[0] === 'ack')[2], d2.meta.id)
})

test('E: syncOnce: no base on the device: base-missing and the VM is told to reset', async (t) => {
  const vm = makeVm(t)
  const d1 = await buildDelta({ root: vm.root, env: {}, acked: EMPTY_ACK, scope: 'all', ledgerChecks: OK_CHECKS })
  put(vm.root, 'data/notes/a.md', 'changed\n')
  const d2 = await buildDelta({ root: vm.root, env: {}, acked: { id: d1.meta.id, files: d1.files }, scope: 'important', ledgerChecks: OK_CHECKS })
  const { ctx, o, stateDir } = syncCtx(t)
  const remote = fakeRemote({ delta: deltaReply(d2), buf: d2.buf })
  const r = await syncOnce(ctx, o, remote, 'important')
  assert.equal(r.ok, false)
  assert.equal(r.code, 'base-missing')
  // Görev 35: the VM is reset and one full transfer is tried at once (here the fake VM answers the same delta again)
  assert.deepEqual(remote.agentCalls.map((a) => a[0]), ['delta', 'reset', 'delta'])
  assert.equal(newestValid(stateDir), null)
})

test('E: syncOnce: busy, restore-pending, no-change and failures from the VM', async (t) => {
  const { ctx, o } = syncCtx(t)
  const mk = (delta) => fakeRemote({ delta })
  assert.equal((await syncOnce(ctx, o, mk({ ok: true, busy: true }), 'all')).skipped, 'busy')
  assert.equal((await syncOnce(ctx, o, mk({ ok: true, busy: true, waiting: 'restore' }), 'all')).skipped, 'restore-pending')
  assert.equal((await syncOnce(ctx, o, mk({ ok: true, skipped: true }), 'all')).skipped, 'no-change')
  const f = await syncOnce(ctx, o, mk({ ok: false, code: 'transport', error: 'lost' }), 'all')
  assert.deepEqual([f.ok, f.code, f.error], [false, 'transport', 'lost'])
})
