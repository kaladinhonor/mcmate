// Görev 29 (Codex 3rd review): Colab state save / restore fixes.
//   Z01 a damaged money ledger is never archived as good; a hold file travels with the snapshot.
//   Z02 the restore allowlist comes from the config inside the archive; unsafe notes folders are refused; a partial
//       restore is 'incomplete' and the next run completes it from the same snapshot.
//   Z05 save refuses a snapshot that would unpack past the restore limit.
//   Z04 privacy.persistModelTranscripts=false keeps the transcripts out of the archive.
//   Contract: the manifest records `budgeted`; a 'no-valid-snapshot' restore returns it.
// Every test builds its install root and state folder under the system temp folder and removes them. No network, no
// child process. File contents are compared as bytes or parsed JSON, so line endings do not matter.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { unpackTar, packTar } from '../mcmate/tar-lite.mjs'
import {
  MANIFEST_FILE, MANIFEST_BAK_FILE, SNAPSHOT_DIR, MARKER_REL, MAX_UNZIPPED,
  statePlan, saveSnapshot, restoreSnapshot, snapshotName, notesDirProblem, loadLedgerChecks,
} from '../mcmate/colab-state.mjs'

const T0 = Date.parse('2026-12-18T10:00:00.000Z')
const clock = (start = T0) => {
  const c = { t: start }
  c.now = () => c.t
  return c
}

function tmpDir(t, tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `mcmate-g29-${tag}-`))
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
const codes = (warnings) => warnings.map((w) => w.split(':')[0])
const readManifest = (stateDir, name = MANIFEST_FILE) => JSON.parse(fs.readFileSync(path.join(stateDir, name), 'utf8'))
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')

const SPEND = 'data/spend-ledger.json'
const SPEND_BAK = 'data/spend-ledger.json.bak'
const SPEND_HOLD = 'data/spend-ledger.json.hold'
const VOICE = '.runtime/voice-cost.json'
const VOICE_HOLD = '.runtime/voice-cost.json.hold'
const TRANSCRIPT = '.runtime/claude-config/projects/content-mcmate/0b5e1c2a-1111-4222-8333-944455556666.jsonl'

const LEDGER = JSON.stringify({ version: 1, days: { '2026-12-18': { player: 0.75, advisor: 0.1 } }, months: { '2026-12': { player: 3.75, advisor: 0.5 } } })
const LEDGER_BAK = JSON.stringify({ version: 1, days: { '2026-12-18': { player: 0.5, advisor: 0.1 } }, months: { '2026-12': { player: 3.5, advisor: 0.5 } } })
const VOICE_OK = JSON.stringify({ aylar: { '2026-12': { usd: 0.4, kalemler: { 'google-tts': { karakter: 1200, cagri: 3, usd: 0.4 } } } } })

/** Checkout skeleton without state (code only). */
function skeleton(root, layout = 'oss') {
  if (layout === 'oss') {
    fs.mkdirSync(path.join(root, 'packages', 'mcp'), { recursive: true })
    fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
    put(root, 'packages/bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/data/agent-local.sqlite' } } }))
  } else {
    fs.mkdirSync(path.join(root, 'minecraft-agent-mcp'), { recursive: true })
    fs.mkdirSync(path.join(root, 'supervisor'), { recursive: true })
    put(root, 'bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/veri/agent-yerel.sqlite' } } }))
  }
  return root
}

/** Small install: config with a 1 USD daily limit, notes, session record; ledgers as given (null: no file). */
function install(root, { layout = 'oss', config, spend = LEDGER, bak = LEDGER_BAK, voice = VOICE_OK } = {}) {
  skeleton(root, layout)
  put(root, 'config.json', JSON.stringify(config ?? { version: 1, budgets: { dailyUsd: 1 } }, null, 2))
  if (spend !== null) put(root, SPEND, spend)
  if (bak !== null) put(root, SPEND_BAK, bak)
  if (voice !== null) put(root, VOICE, voice)
  put(root, 'data/notes/people.md', '# People\n')
  put(root, '.runtime/player-session.json', JSON.stringify({ version: 2, sessionId: 's', totalCostUsd: 0.5 }))
  return root
}

function archiveMap(stateDir, seq) {
  const buf = fs.readFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(seq)))
  return new Map(unpackTar(zlib.gunzipSync(buf)).map((e) => [e.path, e.data]))
}

/** A fresh VM: the same code, no state. */
function freshRoot(t, tag, layout = 'oss') {
  return skeleton(tmpDir(t, tag), layout)
}

function holdOf(root, rel) {
  const h = JSON.parse(read(root, rel).toString('utf8'))
  assert.equal(h.v, 1)
  assert.ok(Number.isFinite(Date.parse(h.since)), `since is a date: ${h.since}`)
  assert.equal(typeof h.detail, 'string')
  return h
}

/** Writes a hand-made archive + manifest (for restore-side tests). */
function writeArchive(stateDir, seq, root, files, manifestExtra = {}) {
  fs.mkdirSync(path.join(stateDir, SNAPSHOT_DIR), { recursive: true })
  const list = files.map((f) => ({ path: f.path, data: Buffer.from(f.data) }))
  const meta = { version: 1, seq, savedAt: new Date(T0).toISOString(), sessionId: 'hand', installRoot: root, files: list.map((f) => ({ path: f.path, bytes: f.data.length, sha256: sha(f.data) })) }
  const gz = zlib.gzipSync(packTar([{ path: 'mcmate-snapshot.json', data: Buffer.from(JSON.stringify(meta)) }, ...list]))
  fs.writeFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(seq)), gz)
  const m = { version: 1, latest: seq, sessionId: 'hand', savedAt: meta.savedAt, timezone: '', installRoot: root, ...manifestExtra, snapshots: [{ seq, file: snapshotName(seq), sha256: sha(gz), bytes: gz.length }] }
  fs.writeFileSync(path.join(stateDir, MANIFEST_FILE), JSON.stringify(m))
  fs.writeFileSync(path.join(stateDir, MANIFEST_BAK_FILE), JSON.stringify(m))
}

// ---------------------------------------------------------------------------------------------------------------
// Z01: money ledgers

test('Z01 the ledger checks of this checkout load (doctor ledgerFault, voice defterKusuru)', async () => {
  const c = await loadLedgerChecks()
  assert.equal(typeof c.spend, 'function', c.spendError)
  assert.equal(typeof c.voice, 'function', c.voiceError)
  assert.equal(c.voice({ aylar: {} }), null)
  assert.ok(c.voice({ months: {} }))
})

test("Z01 Codex's case: daily limit 1 USD, ledger holds only '{', no .bak → the archive holds a hold, a restore keeps paid calls closed", async (t) => {
  const root = install(tmpDir(t, 'codex'), { spend: '{', bak: null })
  const stateDir = tmpDir(t, 'codex-state')
  const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
  assert.equal(s.ok, true, s.error)
  assert.ok(s.warnings.some((w) => w.startsWith(`ledgerHeld: ${SPEND} (corrupt-at-save`)), s.warnings.join('\n'))
  const arc = archiveMap(stateDir, 1)
  assert.ok(!arc.has(SPEND), 'the broken ledger is not archived as if it were good')
  assert.ok(!arc.has(SPEND_BAK))
  assert.ok(arc.has(SPEND_HOLD), 'a hold goes into the archive')

  const fresh = freshRoot(t, 'codex-new')
  const r = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: clock().now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.equal(holdOf(fresh, SPEND_HOLD).reason, 'corrupt-at-save')
  assert.ok(!has(fresh, SPEND) && !has(fresh, SPEND_BAK), 'no ledger file that would read as "nothing spent"')
})

test('Z01 corrupt first save: valid JSON in the wrong shape (a string amount), no .bak, no earlier snapshot', async (t) => {
  const bad = JSON.stringify({ version: 1, days: { '2026-12-18': { player: '0.75' } }, months: {} })
  const root = install(tmpDir(t, 'first'), { spend: bad, bak: null })
  const stateDir = tmpDir(t, 'first-state')
  const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
  assert.equal(s.ok, true, s.error)
  const arc = archiveMap(stateDir, 1)
  assert.ok(!arc.has(SPEND))
  const fresh = freshRoot(t, 'first-new')
  assert.equal((await restoreSnapshot({ root: fresh, stateDir, env: {}, now: clock().now })).restored, true)
  const h = holdOf(fresh, SPEND_HOLD)
  assert.equal(h.reason, 'corrupt-at-save')
  assert.match(h.detail, /not a non-negative number/)
  assert.ok(!has(fresh, SPEND))
})

test('Z01 old good backup: corrupt ledger + good .bak → the .bak is archived (not the older snapshot\'s ledger) with a hold', async (t) => {
  const root = install(tmpDir(t, 'oldbak'))
  const stateDir = tmpDir(t, 'oldbak-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  put(root, SPEND, '{"version":1,"days":{"2026-12-18":{"pla') // half-written
  c.t += 300_000
  const s = await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })
  assert.equal(s.ok, true, s.error)
  assert.ok(!codes(s.warnings).includes('carriedOver'), 'the ledger is never carried over from snapshot 1')
  const arc = archiveMap(stateDir, 2)
  assert.ok(!arc.has(SPEND))
  assert.equal(arc.get(SPEND_BAK).toString('utf8'), LEDGER_BAK)

  const fresh = freshRoot(t, 'oldbak-new')
  const r = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.equal(r.seq, 2)
  const h = holdOf(fresh, SPEND_HOLD)
  assert.equal(h.reason, 'corrupt-at-save')
  assert.match(h.detail, /\.bak copy was saved/)
  assert.equal(read(fresh, SPEND_BAK).toString('utf8'), LEDGER_BAK, 'the supervisor recovers from the .bak')
  assert.ok(!has(fresh, SPEND))
})

test('Z01 missing primary file: only the .bak exists → .bak + hold missing-at-save', async (t) => {
  const root = install(tmpDir(t, 'miss'), { spend: null })
  const stateDir = tmpDir(t, 'miss-state')
  const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
  assert.equal(s.ok, true, s.error)
  const fresh = freshRoot(t, 'miss-new')
  assert.equal((await restoreSnapshot({ root: fresh, stateDir, env: {}, now: clock().now })).restored, true)
  assert.equal(holdOf(fresh, SPEND_HOLD).reason, 'missing-at-save')
  assert.equal(read(fresh, SPEND_BAK).toString('utf8'), LEDGER_BAK)
  assert.ok(!has(fresh, SPEND))
})

test('Z01 two corrupt copies: only a hold, no ledger file, nothing carried over from the earlier snapshot', async (t) => {
  const root = install(tmpDir(t, 'two'))
  const stateDir = tmpDir(t, 'two-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  put(root, SPEND, '{')
  put(root, SPEND_BAK, '[]')
  c.t += 300_000
  const s = await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })
  assert.equal(s.ok, true, s.error)
  const arc = archiveMap(stateDir, 2)
  assert.ok(!arc.has(SPEND) && !arc.has(SPEND_BAK), [...arc.keys()].join(', '))
  const fresh = freshRoot(t, 'two-new')
  assert.equal((await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })).restored, true)
  const h = holdOf(fresh, SPEND_HOLD)
  assert.equal(h.reason, 'corrupt-at-save')
  assert.match(h.detail, /no usable \.bak/)
  assert.ok(!has(fresh, SPEND) && !has(fresh, SPEND_BAK))
})

test('Z01 voice ledger in the wrong shape: not archived, a voice hold is', async (t) => {
  const root = install(tmpDir(t, 'voice'), { voice: JSON.stringify({ aylar: { '2026-12': { usd: 'a lot', kalemler: {} } } }) })
  const stateDir = tmpDir(t, 'voice-state')
  const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
  assert.equal(s.ok, true, s.error)
  assert.ok(s.warnings.some((w) => w.startsWith(`ledgerHeld: ${VOICE} (corrupt-at-save`)), s.warnings.join('\n'))
  const arc = archiveMap(stateDir, 1)
  assert.ok(!arc.has(VOICE))
  assert.ok(arc.has(SPEND) && !arc.has(SPEND_HOLD), 'the good spend ledger is not affected')
  const fresh = freshRoot(t, 'voice-new')
  assert.equal((await restoreSnapshot({ root: fresh, stateDir, env: {}, now: clock().now })).restored, true)
  const h = holdOf(fresh, VOICE_HOLD)
  assert.equal(h.reason, 'corrupt-at-save')
  assert.match(h.detail, /no valid total/)
  assert.ok(!has(fresh, VOICE))
  assert.equal(read(fresh, SPEND).toString('utf8'), LEDGER)
})

test('Z01 good ledgers and a clean install: no hold', async (t) => {
  for (const [tag, opts] of [['good', {}], ['clean', { spend: null, bak: null, voice: null }]]) {
    const root = install(tmpDir(t, tag), opts)
    const stateDir = tmpDir(t, `${tag}-state`)
    const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
    assert.equal(s.ok, true, s.error)
    assert.ok(!codes(s.warnings).includes('ledgerHeld'), s.warnings.join('\n'))
    const arc = archiveMap(stateDir, 1)
    assert.ok(!arc.has(SPEND_HOLD) && !arc.has(VOICE_HOLD), tag)
    assert.equal(arc.has(SPEND), tag === 'good')
  }
})

test('Z01 an existing local hold file is saved and restored as it is', async (t) => {
  const root = install(tmpDir(t, 'local'))
  const body = JSON.stringify({ v: 1, reason: 'recovered-from-backup', since: '2026-12-17T09:00:00.000Z', detail: 'supervisor used the .bak' })
  put(root, SPEND_HOLD, body)
  put(root, VOICE_HOLD, body)
  const stateDir = tmpDir(t, 'local-state')
  const plan = statePlan({ root, env: {} })
  assert.ok(plan.items.some((i) => i.rel === SPEND_HOLD) && plan.items.some((i) => i.rel === VOICE_HOLD))
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })).ok, true)
  const fresh = freshRoot(t, 'local-new')
  assert.equal((await restoreSnapshot({ root: fresh, stateDir, env: {}, now: clock().now })).restored, true)
  assert.equal(read(fresh, SPEND_HOLD).toString('utf8'), body)
  assert.equal(read(fresh, VOICE_HOLD).toString('utf8'), body)
  assert.equal(read(fresh, SPEND).toString('utf8'), LEDGER)
})

test('Z01 back to an older generation (newer ones corrupt): both ledgers get a restored-older-snapshot hold', async (t) => {
  const root = install(tmpDir(t, 'older'))
  const stateDir = tmpDir(t, 'older-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  c.t += 300_000
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).seq, 2)
  const f2 = path.join(stateDir, SNAPSHOT_DIR, snapshotName(2))
  const buf = fs.readFileSync(f2)
  buf[Math.floor(buf.length / 2)] ^= 0xff
  fs.writeFileSync(f2, buf)
  const fresh = freshRoot(t, 'older-new')
  const r = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.equal(r.seq, 1)
  assert.equal(r.skippedCorrupt.length, 1)
  assert.equal(holdOf(fresh, SPEND_HOLD).reason, 'restored-older-snapshot')
  assert.equal(holdOf(fresh, VOICE_HOLD).reason, 'restored-older-snapshot')
  assert.equal(read(fresh, SPEND).toString('utf8'), LEDGER, 'the older ledger is restored (held until checked)')
  assert.ok(codes(r.warnings).includes('ledgerHeld'))

  // the newest generation intact: no hold
  const other = freshRoot(t, 'older-ok')
  fs.writeFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(2)), buf.map((b, i) => (i === Math.floor(buf.length / 2) ? b ^ 0xff : b)))
  const ok = await restoreSnapshot({ root: other, stateDir, env: {}, now: c.now })
  assert.equal(ok.seq, 2)
  assert.ok(!has(other, SPEND_HOLD) && !has(other, VOICE_HOLD))
})

test('Z01 a ledger check that cannot be loaded: the files go in as they are, with holds (closed side)', async (t) => {
  const root = install(tmpDir(t, 'nocheck'))
  const stateDir = tmpDir(t, 'nocheck-state')
  const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a', ledgerChecks: { spendError: 'ERR_MODULE_NOT_FOUND', voiceError: 'ERR_MODULE_NOT_FOUND' } })
  assert.equal(s.ok, true, s.error)
  const arc = archiveMap(stateDir, 1)
  assert.equal(arc.get(SPEND).toString('utf8'), LEDGER, 'the amount is not lost')
  assert.equal(arc.get(SPEND_BAK).toString('utf8'), LEDGER_BAK)
  assert.equal(arc.get(VOICE).toString('utf8'), VOICE_OK)
  for (const h of [SPEND_HOLD, VOICE_HOLD]) {
    const j = JSON.parse(arc.get(h).toString('utf8'))
    assert.equal(j.reason, 'corrupt-at-save')
    assert.match(j.detail, /check unavailable/)
  }
})

test('Z01 a folder where the ledger file belongs counts as a missing ledger: .bak + hold', async (t) => {
  const root = install(tmpDir(t, 'readerr'))
  fs.rmSync(path.join(root, ...SPEND.split('/')))
  fs.mkdirSync(path.join(root, ...SPEND.split('/'))) // a folder where the ledger file belongs: not a file → skipped by the plan
  const stateDir = tmpDir(t, 'readerr-state')
  const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
  // not a file: the plan leaves it out, the .bak is the only copy → missing-at-save hold
  assert.equal(s.ok, true, s.error)
  assert.ok(s.warnings.some((w) => w.startsWith(`ledgerHeld: ${SPEND} (missing-at-save`)), s.warnings.join('\n'))
})

// ---------------------------------------------------------------------------------------------------------------
// Z02: notes folder from the archived config, safe paths, incomplete restore

function notesInstall(root) {
  install(root, { config: { version: 1, memory: { notesDir: 'my-notes' } } })
  put(root, 'my-notes/demo.md', '# demo\n')
  put(root, 'data/notes/hello.md', 'hello\n')
  put(root, 'data/minecraft-name.txt', 'TestBot\n')
  return root
}
const NOTES_RELS = ['config.json', SPEND, SPEND_BAK, VOICE, 'data/notes/people.md', 'data/notes/hello.md', 'my-notes/demo.md', 'data/minecraft-name.txt', '.runtime/player-session.json']

test("Z02 Codex's case: memory.notesDir='my-notes' in the archived config → every file comes back on a new VM", async (t) => {
  const root = notesInstall(tmpDir(t, 'notes'))
  const stateDir = tmpDir(t, 'notes-state')
  const c = clock()
  const s = await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })
  assert.equal(s.ok, true, s.error)
  assert.equal(s.files, NOTES_RELS.length)
  const fresh = freshRoot(t, 'notes-new')
  const r = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.equal(r.files, NOTES_RELS.length, `${r.files}/${NOTES_RELS.length}`)
  assert.ok(!codes(r.warnings).includes('notRestored'), r.warnings.join('\n'))
  for (const rel of NOTES_RELS) assert.ok(read(fresh, rel).equals(read(root, rel)), rel)
  // a complete restore is the local state: running it again (even with force) is local-newer
  const again = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now, force: true })
  assert.equal(again.reason, 'local-newer')
})

test('Z02 the archived config wins over a different local config', async (t) => {
  const root = notesInstall(tmpDir(t, 'cfgwin'))
  const stateDir = tmpDir(t, 'cfgwin-state')
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })).ok, true)
  const fresh = freshRoot(t, 'cfgwin-new')
  put(fresh, 'config.json', JSON.stringify({ version: 1, memory: { notesDir: 'other-notes' } }))
  const r = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: clock().now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.equal(read(fresh, 'my-notes/demo.md').toString('utf8'), '# demo\n')
  assert.equal(JSON.parse(read(fresh, 'config.json')).memory.notesDir, 'my-notes')
})

test('Z02 a partial restore is incomplete, the marker does not move, a save refuses, and a plain rerun completes it', async (t) => {
  const root = notesInstall(tmpDir(t, 'part'))
  const stateDir = tmpDir(t, 'part-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  const fresh = freshRoot(t, 'part-new')
  put(fresh, 'my-notes', 'a file where the folder belongs') // the notes file cannot be written
  const r = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, false, JSON.stringify(r))
  assert.equal(r.reason, 'incomplete')
  assert.equal(r.seq, 1)
  assert.deepEqual(r.missing, ['my-notes/demo.md'])
  assert.equal(typeof r.error, 'string')
  assert.ok(codes(r.warnings).includes('notWritten'))
  assert.equal(read(fresh, 'data/notes/hello.md').toString('utf8'), 'hello\n', 'the other files are written')
  const marker = JSON.parse(read(fresh, MARKER_REL))
  assert.equal(marker.lastSeq, 0, 'the marker does not move')
  assert.equal(marker.incomplete.seq, 1)
  assert.deepEqual(marker.incomplete.missing, ['my-notes/demo.md'])

  const blocked = await saveSnapshot({ root: fresh, stateDir, env: {}, now: c.now, sessionId: 'run-b' })
  assert.equal(blocked.ok, false)
  assert.equal(blocked.code, 'restore-incomplete')
  assert.equal(readManifest(stateDir).latest, 1, 'the partial install did not become the latest snapshot')

  fs.rmSync(path.join(fresh, 'my-notes'))
  c.t += 1000
  const again = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now }) // no force
  assert.equal(again.restored, true, JSON.stringify(again))
  assert.equal(again.seq, 1)
  assert.ok(codes(again.warnings).includes('resumingIncomplete'))
  for (const rel of NOTES_RELS) assert.ok(read(fresh, rel).equals(read(root, rel)), rel)
  const done = JSON.parse(read(fresh, MARKER_REL))
  assert.equal(done.lastSeq, 1)
  assert.equal(done.incomplete, undefined)
  assert.equal((await saveSnapshot({ root: fresh, stateDir, env: {}, now: c.now, sessionId: 'run-b' })).ok, true)
})

test('Z02 the rerun of an incomplete restore uses the same snapshot even when the state folder has a newer one', async (t) => {
  const root = notesInstall(tmpDir(t, 'same'))
  const stateDir = tmpDir(t, 'same-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  const fresh = freshRoot(t, 'same-new')
  put(fresh, 'my-notes', 'x')
  assert.equal((await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })).reason, 'incomplete')
  put(root, 'data/notes/hello.md', 'newer\n')
  c.t += 300_000
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).seq, 2)
  fs.rmSync(path.join(fresh, 'my-notes'))
  const again = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })
  assert.equal(again.restored, true, JSON.stringify(again))
  assert.equal(again.seq, 1, 'completes the snapshot it started')
  assert.equal(read(fresh, 'data/notes/hello.md').toString('utf8'), 'hello\n')
})

const UNSAFE = ['../x', '..\\x', 'data/../../x', '~/notes', '~', '/abs/notes', 'C:\\notes', 'C:notes', '.runtime/notes', '.runtime', 'tools', 'Tools.', 'packages/voice', 'secrets', 'data/logs', '.', '']

test('Z02 notesDirProblem: only safe relative folders inside the install', (t) => {
  const root = tmpDir(t, 'safe')
  for (const v of UNSAFE) assert.ok(notesDirProblem(root, v), `${JSON.stringify(v)} must be refused`)
  assert.ok(notesDirProblem(root, path.join(root, 'data', 'abs-notes')), 'an absolute path, even inside the install')
  for (const v of ['my-notes', 'data/notes', './notes', 'data\\private-notes', 'notes/sub']) assert.equal(notesDirProblem(root, v), null, v)
})

test('Z02 unsafe notesDir values are not saved (reason unsafe-path)', async (t) => {
  for (const v of ['../x', '~/notes', '.runtime/notes', 'tools']) {
    const root = install(tmpDir(t, 'unsafe'), { config: { version: 1, memory: { notesDir: v } } })
    put(root, ['tools', 'evil.md'].join('/'), 'x') // a file in a code folder (built name: not a repository reference)
    put(root, '.runtime/notes/a.md', 'x')
    const plan = statePlan({ root, env: {} })
    assert.ok(plan.skipped.some((s) => s.rel === v && s.reason === 'unsafe-path'), `${v}: ${JSON.stringify(plan.skipped)}`)
    assert.ok(!plan.items.some((i) => i.rel.startsWith('tools/') || i.rel.startsWith('.runtime/notes/')), v)
    const s = await saveSnapshot({ root, stateDir: tmpDir(t, 'unsafe-state'), env: {}, now: clock().now, sessionId: 'run-a' })
    assert.ok(s.warnings.some((w) => w.startsWith(`notSaved: ${v} (unsafe-path`)), s.warnings.join('\n'))
  }
})

test('Z02 an archived config naming an unsafe notes folder does not open it for writing', async (t) => {
  for (const v of ['tools', '.runtime/hooks', '../outside', '~/x']) {
    const root = freshRoot(t, 'evilcfg')
    const stateDir = tmpDir(t, 'evilcfg-state')
    const target = v.startsWith('~') ? 'x/evil.mjs' : `${v.replace(/^\.\.\//, '')}/evil.mjs`
    writeArchive(stateDir, 1, root, [
      { path: 'config.json', data: JSON.stringify({ version: 1, memory: { notesDir: v } }) },
      { path: target, data: 'export default 1\n' },
      { path: 'data/notes/ok.md', data: 'fine\n' },
    ])
    const r = await restoreSnapshot({ root, stateDir, env: {}, now: clock().now })
    assert.equal(r.restored, true, `${v}: ${JSON.stringify(r)}`)
    assert.ok(!has(root, target), `${v}: ${target} written`)
    assert.ok(r.warnings.some((w) => w.startsWith(`notRestored: ${target}`)), r.warnings.join('\n'))
    assert.ok(has(root, 'data/notes/ok.md'))
  }
})

// ---------------------------------------------------------------------------------------------------------------
// Z05, Z04, budgeted

test('Z05 save refuses a snapshot larger than the restore limit (code too-large), nothing is written', async (t) => {
  assert.equal(MAX_UNZIPPED, 1024 * 1024 * 1024)
  const root = install(tmpDir(t, 'big'))
  put(root, 'data/notes/big.md', Buffer.alloc(64 * 1024, 0x61))
  const stateDir = tmpDir(t, 'big-state')
  const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a', maxUnzippedBytes: 32 * 1024 })
  assert.equal(s.ok, false)
  assert.equal(s.code, 'too-large')
  assert.match(s.error, /data\/notes\/big\.md/)
  assert.deepEqual(fs.readdirSync(path.join(stateDir, SNAPSHOT_DIR)), [], 'no archive, no part')
  assert.ok(!fs.existsSync(path.join(stateDir, MANIFEST_FILE)))
  assert.ok(!has(root, MARKER_REL))
  const ok = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a', maxUnzippedBytes: 1024 * 1024 })
  assert.equal(ok.ok, true, ok.error)
})

test('Z04 privacy.persistModelTranscripts=false keeps the transcripts out of the archive', async (t) => {
  for (const persist of [false, true, undefined]) {
    const config = { version: 1, ...(persist === undefined ? {} : { privacy: { persistModelTranscripts: persist } }) }
    const root = install(tmpDir(t, 'priv'), { config })
    put(root, TRANSCRIPT, '{"type":"user"}\n')
    const plan = statePlan({ root, env: {} })
    const skip = plan.skipped.find((s) => s.rel === '.runtime/claude-config/projects')
    const stateDir = tmpDir(t, 'priv-state')
    const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
    assert.equal(s.ok, true, s.error)
    const arc = archiveMap(stateDir, 1)
    if (persist === false) {
      assert.deepEqual(skip, { rel: '.runtime/claude-config/projects', reason: 'excluded', why: 'privacy.persistModelTranscripts=false' })
      assert.ok(![...arc.keys()].some((p) => p.endsWith('.jsonl')), 'no transcript archived')
    } else {
      assert.equal(skip, undefined)
      assert.ok(arc.has(TRANSCRIPT), String(persist))
    }
  }
})

test('budgeted: the manifest records whether a spend limit was set; no-valid-snapshot returns it', async (t) => {
  const cases = [
    [{ version: 1, budgets: { dailyUsd: 1 } }, true],
    [{ version: 1, budgets: { monthlyUsd: 20 } }, true],
    [{ version: 1, budgets: { voiceUsd: 2 } }, true],
    [{ version: 1, budgets: {} }, false],
    [{ version: 1 }, false],
  ]
  for (const [config, want] of cases) {
    const root = install(tmpDir(t, 'bud'), { config })
    const stateDir = tmpDir(t, 'bud-state')
    assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })).ok, true)
    assert.equal(readManifest(stateDir).budgeted, want, JSON.stringify(config))
    assert.equal(readManifest(stateDir, MANIFEST_BAK_FILE).budgeted, want)
    fs.writeFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(1)), 'not an archive')
    const r = await restoreSnapshot({ root: freshRoot(t, 'bud-new'), stateDir, env: {}, now: clock().now })
    assert.equal(r.reason, 'no-valid-snapshot')
    assert.equal(r.budgeted, want)
  }
  // a config that cannot be read: unknown, the field is left out
  const root = install(tmpDir(t, 'bud-bad'))
  put(root, 'config.json', '{"version":1,"budg')
  const stateDir = tmpDir(t, 'bud-bad-state')
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })).ok, true)
  assert.equal('budgeted' in readManifest(stateDir), false)
  // an old manifest without the field is still valid and the result carries no budgeted
  const old = tmpDir(t, 'bud-old')
  const oldRoot = freshRoot(t, 'bud-old-root')
  writeArchive(old, 1, oldRoot, [{ path: 'data/notes/ok.md', data: 'fine\n' }])
  const restored = await restoreSnapshot({ root: oldRoot, stateDir: old, env: {}, now: clock().now })
  assert.equal(restored.restored, true, JSON.stringify(restored))
  fs.writeFileSync(path.join(old, SNAPSHOT_DIR, snapshotName(1)), 'broken')
  const none = await restoreSnapshot({ root: freshRoot(t, 'bud-old-2'), stateDir: old, env: {}, now: clock().now })
  assert.equal(none.reason, 'no-valid-snapshot')
  assert.equal('budgeted' in none, false)
  // the newer of MANIFEST.json and .bak wins
  writeArchive(old, 1, oldRoot, [{ path: 'data/notes/ok.md', data: 'fine\n' }], { budgeted: false })
  const m = readManifest(old)
  fs.writeFileSync(path.join(old, MANIFEST_BAK_FILE), JSON.stringify({ ...m, latest: 2, budgeted: true }))
  fs.writeFileSync(path.join(old, SNAPSHOT_DIR, snapshotName(1)), 'broken')
  const newer = await restoreSnapshot({ root: freshRoot(t, 'bud-old-3'), stateDir: old, env: {}, now: clock().now })
  assert.equal(newer.budgeted, true)
})

test('private layout: a corrupt ledger is held the same way', async (t) => {
  const root = install(tmpDir(t, 'priv-layout'), { layout: 'private', spend: '{', bak: null })
  const stateDir = tmpDir(t, 'priv-layout-state')
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })).ok, true)
  const fresh = freshRoot(t, 'priv-layout-new', 'private')
  assert.equal((await restoreSnapshot({ root: fresh, stateDir, env: {}, now: clock().now })).restored, true)
  assert.equal(holdOf(fresh, SPEND_HOLD).reason, 'corrupt-at-save')
})
