// Görev 29, F1 round (counter-check findings on the Z01 / Z02 / Z05 fixes of the Colab state module).
//   1 restore falls back past a corrupt newer snapshot whose older archive has no ledger yet: the holds are written anyway
//   2 notes folders: 8.3 short names (RUNTIM~1), NTFS streams (::$INDEX_ALLOCATION), '$' and control characters refused
//   3 the 'incomplete' marker has ways out: an empty state folder, `colab run --no-restore`, and a local FILE on a parent
//     path inside a state folder is moved aside instead of failing every time
//   5 restore writes the hold files before the ledgers; a hold that cannot be written keeps its ledger out
//   7 a config that exists but cannot be read keeps the transcripts out (privacy.persistModelTranscripts unknown)
//   locale texts: doctor.budget.ledgerHeld, colab.restoreIncomplete (--no-restore), colab.noValidWithBudget (dashboards)
// Temp folders only; no network; no real supervisor (colab run uses a fake start step).
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { EventEmitter } from 'node:events'
import { fileURLToPath } from 'node:url'
import { packTar, unpackTar } from '../mcmate/tar-lite.mjs'
import * as colabState from '../mcmate/colab-state.mjs'
import { main } from '../cli.mjs'

const { MANIFEST_FILE, MANIFEST_BAK_FILE, SNAPSHOT_DIR, MARKER_REL, statePlan, saveSnapshot, restoreSnapshot, snapshotName, notesDirProblem } = colabState
const HERE = path.dirname(fileURLToPath(import.meta.url))
const LOCALES = path.resolve(HERE, '..', '..', 'locales')
globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const T0 = Date.parse('2026-12-18T10:00:00.000Z')
const clock = () => { const c = { t: T0 }; c.now = () => c.t; return c }
function tmpDir(t, tag) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `mcmate-g29f1-${tag}-`))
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
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex')
const marker = (root) => JSON.parse(read(root, MARKER_REL).toString('utf8'))

const SPEND = 'data/spend-ledger.json'
const SPEND_BAK = 'data/spend-ledger.json.bak'
const SPEND_HOLD = 'data/spend-ledger.json.hold'
const VOICE = '.runtime/voice-cost.json'
const VOICE_HOLD = '.runtime/voice-cost.json.hold'
const TRANSCRIPTS = '.runtime/claude-config/projects'
const TRANSCRIPT = `${TRANSCRIPTS}/content-mcmate/0b5e1c2a-1111-4222-8333-944455556666.jsonl`
const LEDGER = JSON.stringify({ version: 1, days: { '2026-12-18': { player: 0.75 } }, months: { '2026-12': { player: 3.75 } } })
const LEDGER_BAK = JSON.stringify({ version: 1, days: { '2026-12-18': { player: 0.5 } }, months: { '2026-12': { player: 3.5 } } })
const VOICE_OK = JSON.stringify({ aylar: { '2026-12': { usd: 0.4, kalemler: { 'google-tts': { karakter: 1200, cagri: 3, usd: 0.4 } } } } })

/** Open-source checkout skeleton (code folders only). */
function skeleton(root) {
  fs.mkdirSync(path.join(root, 'packages', 'mcp'), { recursive: true })
  fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
  put(root, 'packages/bot/mcp-profiles.json', JSON.stringify({ varsayilan: 'yerel', profiller: { yerel: { AGENT_DB: 'bot/data/agent-local.sqlite' } } }))
  return root
}
function install(root, { config = { version: 1, budgets: { dailyUsd: 1 } }, spend = LEDGER, bak = LEDGER_BAK, voice = VOICE_OK } = {}) {
  skeleton(root)
  put(root, 'config.json', typeof config === 'string' ? config : JSON.stringify(config))
  if (spend !== null) put(root, SPEND, spend)
  if (bak !== null) put(root, SPEND_BAK, bak)
  if (voice !== null) put(root, VOICE, voice)
  put(root, 'data/notes/people.md', '# People\n')
  return root
}
const corrupt = (stateDir, seq) => {
  const f = path.join(stateDir, SNAPSHOT_DIR, snapshotName(seq))
  const buf = fs.readFileSync(f)
  buf[Math.floor(buf.length / 2)] ^= 0xff
  fs.writeFileSync(f, buf)
}
function holdOf(root, rel) {
  const h = JSON.parse(read(root, rel).toString('utf8'))
  assert.equal(h.v, 1)
  return h
}
/** Hand-made archive + manifest (restore-side tests). */
function writeArchive(stateDir, seq, root, files) {
  fs.mkdirSync(path.join(stateDir, SNAPSHOT_DIR), { recursive: true })
  const list = files.map((f) => ({ path: f.path, data: Buffer.from(f.data) }))
  const meta = { version: 1, seq, savedAt: new Date(T0).toISOString(), sessionId: 'hand', installRoot: root, files: list.map((f) => ({ path: f.path, bytes: f.data.length, sha256: sha(f.data) })) }
  const gz = zlib.gzipSync(packTar([{ path: 'mcmate-snapshot.json', data: Buffer.from(JSON.stringify(meta)) }, ...list]))
  fs.writeFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(seq)), gz)
  const m = { version: 1, latest: seq, sessionId: 'hand', savedAt: meta.savedAt, timezone: '', installRoot: root, snapshots: [{ seq, file: snapshotName(seq), sha256: sha(gz), bytes: gz.length }] }
  fs.writeFileSync(path.join(stateDir, MANIFEST_FILE), JSON.stringify(m))
  fs.writeFileSync(path.join(stateDir, MANIFEST_BAK_FILE), JSON.stringify(m))
}
/** Records the destination (relative to root, '/' separators) of every rename colab-state does; `fail(rel)` throws. */
function watchRenames(t, root, fail = () => false) {
  const order = []
  const real = fs.renameSync
  t.mock.method(fs, 'renameSync', (from, to) => {
    const rel = path.relative(root, String(to)).split(path.sep).join('/')
    order.push(rel)
    if (fail(rel)) throw Object.assign(new Error(`EPERM: test refuses ${rel}`), { code: 'EPERM' })
    return real(from, to)
  })
  return order
}

// ---------------------------------------------------------------------------------------------------------------
// 1

test('F1.1 back to an older snapshot that has no ledger yet (newer one corrupt): spend and voice holds are written anyway', async (t) => {
  // colab run's save('login') can run before the supervisor ever wrote a ledger.
  const root = install(tmpDir(t, 'noledger'), { spend: null, bak: null, voice: null })
  const stateDir = tmpDir(t, 'noledger-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a', reason: 'login' })).ok, true)
  put(root, SPEND, LEDGER)
  put(root, SPEND_BAK, LEDGER_BAK)
  put(root, VOICE, VOICE_OK)
  c.t += 300_000
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).seq, 2)
  corrupt(stateDir, 2)
  const fresh = skeleton(tmpDir(t, 'noledger-new'))
  const r = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.equal(r.seq, 1)
  assert.equal(holdOf(fresh, SPEND_HOLD).reason, 'restored-older-snapshot', 'the spending of snapshot 2 is gone: hold')
  assert.equal(holdOf(fresh, VOICE_HOLD).reason, 'restored-older-snapshot')
  assert.ok(!has(fresh, SPEND), 'no ledger file')
})

// ---------------------------------------------------------------------------------------------------------------
// 2

test('F1.2 notesDirProblem refuses 8.3 short names, NTFS streams, $ and control characters; ordinary non-ASCII names pass', (t) => {
  const root = tmpDir(t, 'names')
  for (const v of ['RUNTIM~1', 'NODE_M~1', 'data/NOTES~1', 'notes~', 'tools::$INDEX_ALLOCATION', 'notes:extra', 'data/notes::$DATA', 'my$notes', 'notes\u0001', 'no\ttes', 'ſecrets']) {
    assert.ok(notesDirProblem(root, v), `${JSON.stringify(v)} must be refused`)
  }
  for (const v of ['notlarım', 'notlar/özel', 'Notizen-äöü', 'メモ', 'my-notes', 'data/notes.v2', 'notes 2026']) assert.equal(notesDirProblem(root, v), null, v)
})

test('F1.2 an archived config naming RUNTIM~1 / NODE_M~1 opens nothing for writing (save and restore)', async (t) => {
  for (const [v, real] of [['RUNTIM~1', '.runtime'], ['NODE_M~1', 'node_modules']]) {
    const root = skeleton(tmpDir(t, 'short'))
    fs.mkdirSync(path.join(root, real, 'claude-config'), { recursive: true }) // the real folder exists: Windows gives it a short name
    const stateDir = tmpDir(t, 'short-state')
    const target = `${v}/claude-config/settings.json`
    writeArchive(stateDir, 1, root, [
      { path: 'config.json', data: JSON.stringify({ version: 1, memory: { notesDir: v } }) },
      { path: target, data: '{"hooks":{}}\n' },
      { path: 'data/notes/ok.md', data: 'fine\n' },
    ])
    const r = await restoreSnapshot({ root, stateDir, env: {}, now: clock().now })
    assert.equal(r.restored, true, `${v}: ${JSON.stringify(r)}`)
    assert.ok(!has(root, `${real}/claude-config/settings.json`), `${v}: written into ${real}`)
    assert.ok(r.warnings.some((w) => w.startsWith(`notRestored: ${target}`)), r.warnings.join('\n'))
    assert.ok(has(root, 'data/notes/ok.md'))
    const plan = statePlan({ root, env: {} })
    assert.ok(plan.skipped.some((s) => s.rel === v && s.reason === 'unsafe-path'), `${v}: ${JSON.stringify(plan.skipped)}`)
  }
})

// ---------------------------------------------------------------------------------------------------------------
// 3

function pendingMarker(root) {
  put(root, MARKER_REL, JSON.stringify({ version: 1, sessionId: '', lastSeq: 0, lastSavedAt: null, restoredFrom: null, incomplete: { seq: 1, file: snapshotName(1), missing: ['data/notes/a.md'], at: new Date(T0).toISOString() } }))
}

test('F1.3 an empty state folder clears a pending incomplete restore (nothing left to complete); a missing folder does not', async (t) => {
  const root = install(tmpDir(t, 'emptied'))
  pendingMarker(root)
  const missingDir = path.join(tmpDir(t, 'emptied-parent'), 'not-there')
  const gone = await restoreSnapshot({ root, stateDir: missingDir, env: {}, now: clock().now })
  assert.equal(gone.reason, 'empty')
  assert.ok(marker(root).incomplete, 'a folder that is not there (Drive not mounted?) proves nothing')

  const stateDir = tmpDir(t, 'emptied-state')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: clock().now })
  assert.equal(r.reason, 'empty')
  assert.equal(marker(root).incomplete, undefined)
  assert.ok(r.warnings.some((w) => w.startsWith('incompleteCleared:')), r.warnings.join('\n'))
  const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-b' })
  assert.equal(s.ok, true, s.error)
})

test('F1.3 discardIncomplete() drops only the incomplete field', (t) => {
  assert.equal(typeof colabState.discardIncomplete, 'function')
  const root = tmpDir(t, 'discard')
  assert.deepEqual(colabState.discardIncomplete({ root }), { cleared: false })
  pendingMarker(root)
  const r = colabState.discardIncomplete({ root })
  assert.equal(r.cleared, true)
  assert.equal(r.seq, 1)
  assert.deepEqual(r.missing, ['data/notes/a.md'])
  const m = marker(root)
  assert.equal(m.incomplete, undefined)
  assert.equal(m.lastSeq, 0)
})

test('F1.3 `colab run --no-restore` discards a pending incomplete restore on purpose, so the saves of the run are taken', async (t) => {
  const root = install(tmpDir(t, 'norestore'), { config: { version: 1, server: { auth: 'offline' } } })
  put(root, 'packages/supervisor/dist/index.js', '// fake supervisor\n')
  pendingMarker(root)
  const stateDir = tmpDir(t, 'norestore-state')
  const out = [], err = []
  let started = 0
  const code = await main(['--root', root, 'colab', 'run', '--state-dir', stateDir, '--no-restore'], {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: 'linux',
    portCheck: async () => true, now: () => new Date(T0), signals: new EventEmitter(), timers: { setTimeout: () => 1, clearTimeout: () => {} },
    env: { MCMATE_LANG: 'en', MCMATE_TIMEZONE: 'Europe/Istanbul' }, colabState, colabStart: async () => { started++; return 0 },
  })
  assert.equal(code, 0, err.join('\n'))
  assert.equal(started, 1)
  assert.match(out.join('\n'), /unfinished restore of snapshot 1/)
  assert.equal(marker(root).incomplete, undefined)
  assert.equal(marker(root).lastSeq, 1, 'the shutdown save was taken')
})

test('F1.3 a local FILE where a folder inside a state folder belongs is moved aside, the restore completes', async (t) => {
  const root = skeleton(tmpDir(t, 'parentfile'))
  const stateDir = tmpDir(t, 'parentfile-state')
  writeArchive(stateDir, 1, root, [{ path: 'data/notes/b/c.md', data: 'deep\n' }, { path: 'data/notes/top.md', data: 'top\n' }])
  put(root, 'data/notes/b', 'a file where the folder belongs\n')
  const r = await restoreSnapshot({ root, stateDir, env: {}, now: clock().now })
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.equal(read(root, 'data/notes/b/c.md').toString('utf8'), 'deep\n')
  assert.ok(r.preRestoreDir, 'the local file is kept')
  assert.equal(fs.readFileSync(path.join(r.preRestoreDir, 'data', 'notes', 'b'), 'utf8'), 'a file where the folder belongs\n')
})

// ---------------------------------------------------------------------------------------------------------------
// 5

test('F1.5 restore writes a hold file before its ledger; a hold that cannot be written keeps the ledger out', async (t) => {
  const root = install(tmpDir(t, 'order'), { spend: '{' }) // corrupt ledger + good .bak → archive: .bak + .hold
  const stateDir = tmpDir(t, 'order-state')
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })).ok, true)

  const fresh = skeleton(tmpDir(t, 'order-new'))
  const order = watchRenames(t, fresh)
  const r = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: clock().now })
  t.mock.restoreAll()
  assert.equal(r.restored, true, JSON.stringify(r))
  assert.ok(order.indexOf(SPEND_HOLD) >= 0 && order.indexOf(SPEND_HOLD) < order.indexOf(SPEND_BAK), order.join(', '))

  const other = skeleton(tmpDir(t, 'order-fail'))
  watchRenames(t, other, (rel) => rel === SPEND_HOLD)
  const f = await restoreSnapshot({ root: other, stateDir, env: {}, now: clock().now })
  t.mock.restoreAll()
  assert.equal(f.reason, 'incomplete', JSON.stringify(f))
  assert.ok(f.missing.includes(SPEND_HOLD) && f.missing.includes(SPEND_BAK), JSON.stringify(f.missing))
  assert.ok(!has(other, SPEND_BAK), 'no ledger without its hold')
})

test('F1.5 the restored-older-snapshot hold is written before the older ledger; when it fails the ledger stays out', async (t) => {
  const root = install(tmpDir(t, 'olderorder'))
  const stateDir = tmpDir(t, 'olderorder-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  c.t += 300_000
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).seq, 2)
  corrupt(stateDir, 2)
  const fresh = skeleton(tmpDir(t, 'olderorder-new'))
  const order = watchRenames(t, fresh)
  const r = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })
  t.mock.restoreAll()
  assert.equal(r.seq, 1, JSON.stringify(r))
  for (const [hold, ledger] of [[SPEND_HOLD, SPEND], [VOICE_HOLD, VOICE]]) {
    assert.ok(order.indexOf(hold) >= 0 && order.indexOf(hold) < order.indexOf(ledger), `${hold}: ${order.join(', ')}`)
  }
  const other = skeleton(tmpDir(t, 'olderorder-fail'))
  watchRenames(t, other, (rel) => rel === SPEND_HOLD)
  const f = await restoreSnapshot({ root: other, stateDir, env: {}, now: c.now })
  t.mock.restoreAll()
  assert.equal(f.reason, 'incomplete', JSON.stringify(f))
  assert.ok(!has(other, SPEND) && !has(other, SPEND_BAK), 'the older ledger is not written without its hold')
  assert.ok(has(other, VOICE_HOLD) && has(other, VOICE), 'the voice ledger has its own hold')
})

test('V4 a resumed restore of an older snapshot (newer one corrupt) still writes the hold before the ledger', async (t) => {
  // First try: the hold cannot be written, so the older ledger stays out ('incomplete'). The retry tries the pending
  // snapshot first and skips no corrupt generation, yet the hold decision of the first try must stay.
  const root = install(tmpDir(t, 'resumehold'))
  const stateDir = tmpDir(t, 'resumehold-state')
  const c = clock()
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).ok, true)
  c.t += 300_000
  assert.equal((await saveSnapshot({ root, stateDir, env: {}, now: c.now, sessionId: 'run-a' })).seq, 2)
  corrupt(stateDir, 2)
  const fresh = skeleton(tmpDir(t, 'resumehold-new'))
  watchRenames(t, fresh, (rel) => rel === SPEND_HOLD)
  const first = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })
  t.mock.restoreAll()
  assert.equal(first.reason, 'incomplete', JSON.stringify(first))
  assert.ok(!has(fresh, SPEND_HOLD) && !has(fresh, SPEND), 'nothing of the spend ledger yet')
  assert.equal(marker(fresh).incomplete.olderHold, true, 'the marker remembers the hold decision')
  const again = await restoreSnapshot({ root: fresh, stateDir, env: {}, now: c.now })
  assert.equal(again.restored, true, JSON.stringify(again))
  assert.equal(holdOf(fresh, SPEND_HOLD).reason, 'restored-older-snapshot', 'the retry writes the hold')
  assert.ok(has(fresh, SPEND), 'and then the ledger')
})

// ---------------------------------------------------------------------------------------------------------------
// 7

test('F1.7 a config that exists but cannot be read keeps the transcripts out of the archive (setting unknown)', async (t) => {
  const root = install(tmpDir(t, 'badcfg'), { config: '{"version":1,"privacy":{"persistModelTr' })
  put(root, TRANSCRIPT, '{"type":"user"}\n')
  const plan = statePlan({ root, env: {} })
  const skip = plan.skipped.find((s) => s.rel === TRANSCRIPTS)
  assert.ok(skip && /persistModelTranscripts/.test(skip.why ?? ''), JSON.stringify(plan.skipped))
  const stateDir = tmpDir(t, 'badcfg-state')
  const s = await saveSnapshot({ root, stateDir, env: {}, now: clock().now, sessionId: 'run-a' })
  assert.equal(s.ok, true, s.error)
  assert.ok(s.warnings.some((w) => w.startsWith(`notSaved: ${TRANSCRIPTS}`)), s.warnings.join('\n'))
  const gz = fs.readFileSync(path.join(stateDir, SNAPSHOT_DIR, snapshotName(1)))
  assert.ok(!unpackTar(zlib.gunzipSync(gz)).some((e) => e.path.endsWith('.jsonl')), 'no transcript archived')
  // No config at all: the default (keep) applies as before.
  const plain = install(tmpDir(t, 'nocfg'))
  fs.rmSync(path.join(plain, 'config.json'))
  put(plain, TRANSCRIPT, '{"type":"user"}\n')
  assert.ok(statePlan({ root: plain, env: {} }).items.some((i) => i.rel === TRANSCRIPT))
})

// ---------------------------------------------------------------------------------------------------------------
// locale texts

test('F1 locale texts: ledgerHeld (no move-away / fail-open advice), restoreIncomplete names --no-restore, noValidWithBudget asks to check totals', () => {
  for (const lang of ['en', 'tr']) {
    const L = JSON.parse(fs.readFileSync(path.join(LOCALES, `${lang}.json`), 'utf8').replace(/^﻿/, ''))
    const held = L['doctor.budget.ledgerHeld']
    assert.equal(typeof held, 'string', `${lang}: doctor.budget.ledgerHeld`)
    for (const v of ['{file}', '{hold}', '{reason}', '{since}']) assert.ok(held.includes(v), `${lang}: ${v}`)
    assert.doesNotMatch(held, /MCMATE_LEDGER_FAIL_OPEN|--force/, lang)
    assert.match(L['colab.restoreIncomplete'], /--no-restore/, lang)
    assert.match(L['colab.noValidWithBudget'], lang === 'en' ? /provider dashboards/ : /sağlayıcı panolarından/, lang)
  }
})
