// Görev 29 Z05 (colab run part) and the 'incomplete' restore result (Z02 contract with colab-state.mjs).
// - Every snapshot damaged (no-valid-snapshot) while a spend limit existed before: a clean start would count today's
//   and this month's spend from 0, so `colab run` stops and asks for an explicit choice (--no-restore = clean start on
//   purpose). "A limit existed" = the newest readable manifest says budgeted: true, or it does not say (the folder had
//   snapshots: the careful side), or the local config / the answers file sets budgets.dailyUsd or monthlyUsd.
// - A restore that could not write every required file ('incomplete') is an error: not started, exit 1, and the
//   recovery path (`mcmate colab restore` without --force-restore) is named. `colab restore` says the same.
// No network, no real supervisor: the state module and the start step are fakes. Temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { main } from '../cli.mjs'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const roots = []
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g29-run-')); roots.push(d); return d }
test.after(() => { for (const d of roots) fs.rmSync(d, { recursive: true, force: true }) })

function installRoot(config = { version: 1, server: { auth: 'offline' } }) {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'packages', 'supervisor', 'dist'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'dist', 'index.js'), '// fake supervisor\n')
  if (config) fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify(config))
  return root
}

const DAMAGED = [{ seq: 3, file: 'snapshots/snap-000003.tar.gz', error: 'sha256 mismatch' }, { seq: 2, file: 'snapshots/snap-000002.tar.gz', error: 'gzip: unexpected end' }]
const noValid = (extra = {}) => ({ restored: false, reason: 'no-valid-snapshot', skippedCorrupt: DAMAGED, warnings: [], ...extra })

function fakeState(restore) {
  const calls = []
  const mod = {
    DEFAULT_KEEP: 3,
    probeStateDir() { calls.push({ fn: 'probe' }); return { ok: true } },
    async saveSnapshot(o) { calls.push({ fn: 'save', ...o }); return { ok: true, seq: 9, files: 1, bytes: 1, warnings: [] } },
    async restoreSnapshot(o) { calls.push({ fn: 'restore', ...o }); return restore },
    stateStatus() { return {} },
  }
  return { mod, calls }
}

function fakeStart() {
  const calls = []
  return { calls, fn: async (ctx) => { calls.push(ctx); return 0 } }
}

async function run(argv, io = {}) {
  const out = [], err = []
  const code = await main(argv, {
    out: (s) => out.push(s), err: (s) => err.push(s), interactive: false, delegates: null, platform: 'linux',
    portCheck: async () => true, now: () => new Date('2026-12-18T10:00:00.000Z'), signals: new EventEmitter(),
    timers: { setTimeout: () => 1, clearTimeout: () => {} }, ...io,
    env: Object.fromEntries(Object.entries({ MCMATE_LANG: 'en', MCMATE_TIMEZONE: 'Europe/Istanbul', ...(io.env ?? {}) }).filter(([, v]) => v !== undefined)),
  })
  return { code, out: out.join('\n'), err: err.join('\n') }
}

async function colabRun(root, restore, { args = [], env } = {}) {
  const st = fakeState(restore)
  const start = fakeStart()
  const r = await run(['--root', root, 'colab', 'run', '--state-dir', path.join(root, 's'), ...args], { colabState: st.mod, colabStart: start.fn, ...(env ? { env } : {}) })
  return { ...r, st, start, saves: st.calls.filter((c) => c.fn === 'save').length }
}

const STOP = /spend limit was set before[\s\S]*--no-restore/

test('Z05: all snapshots damaged and the manifest says budgeted: true -> not started, exit 1, the choice is named', async () => {
  const root = installRoot()
  const r = await colabRun(root, noValid({ budgeted: true }))
  assert.equal(r.code, 1, r.err)
  assert.equal(r.start.calls.length, 0, 'the bot must not start')
  assert.equal(r.saves, 0, 'nothing may be saved over the damaged snapshots')
  assert.match(r.err, STOP)
  assert.match(r.err, /No valid snapshot in/)
  assert.match(r.err, /check the totals against the provider dashboards/, 'F1: a copy put back may lack the newest spending')
  assert.doesNotMatch(r.err, /Starting without restored state/)
  // Turkish: the same key.
  const tr = await colabRun(root, noValid({ budgeted: true }), { env: { MCMATE_LANG: 'tr' } })
  assert.equal(tr.code, 1)
  assert.match(tr.err, /harcama sınırı[\s\S]*--no-restore/)
  assert.match(tr.err, /sağlayıcı panolarından doğrula/)
})

test('Z05: all snapshots damaged, budgeted: false and no local limit -> clean start as before', async () => {
  const root = installRoot()
  const r = await colabRun(root, noValid({ budgeted: false }))
  assert.equal(r.code, 0, r.err)
  assert.equal(r.start.calls.length, 1)
  assert.match(r.err, /Starting without restored state/)
  assert.doesNotMatch(r.err, STOP)
})

test('Z05: budgeted unknown (older manifest or none readable) while the folder had snapshots -> careful side: not started', async () => {
  const root = installRoot()
  const r = await colabRun(root, noValid())
  assert.equal(r.code, 1, r.err)
  assert.equal(r.start.calls.length, 0)
  assert.match(r.err, STOP)
})

test('Z05: budgeted: false but the local config or the answers file sets a day/month limit -> not started', async () => {
  for (const budgets of [{ dailyUsd: 1 }, { monthlyUsd: 5 }]) {
    const root = installRoot({ version: 1, server: { auth: 'offline' }, budgets })
    const r = await colabRun(root, noValid({ budgeted: false }))
    assert.equal(r.code, 1, `${JSON.stringify(budgets)}: ${r.err}`)
    assert.equal(r.start.calls.length, 0)
    assert.match(r.err, STOP)
  }
  // A config.local.json counts (it is the config file this install uses).
  const loc = installRoot()
  fs.writeFileSync(path.join(loc, 'config.local.json'), JSON.stringify({ version: 1, server: { auth: 'offline' }, budgets: { dailyUsd: 2 } }))
  assert.equal((await colabRun(loc, noValid({ budgeted: false }))).code, 1)
  // An hourly limit only (budgets.player) is not a day/month limit: the ledger is not involved.
  const hourly = installRoot({ version: 1, server: { auth: 'offline' }, budgets: { player: { maxUsdPerHour: 1 } } })
  assert.equal((await colabRun(hourly, noValid({ budgeted: false }))).code, 0)
  // No config yet; the answers file would set a monthly limit (notebook: MONTHLY_BUDGET_USD).
  const fresh = installRoot(null)
  const answers = path.join(fresh, 'answers.json')
  fs.writeFileSync(answers, JSON.stringify({ language: 'en', providers: [{ preset: 'ollama' }], roles: { player: { provider: 'ollama', model: 'qwen3:8b' } }, server: { host: '127.0.0.1', auth: 'offline', username: 'MateBot' }, owner: { minecraftName: 'OwnerMc' }, budget: { monthlyUsd: 7.5 } }))
  const a = await colabRun(fresh, noValid({ budgeted: false }), { args: ['--answers', answers] })
  assert.equal(a.code, 1, a.err)
  assert.equal(a.start.calls.length, 0)
  assert.equal(fs.existsSync(path.join(fresh, 'config.json')), false, 'setup must not run before the choice')
})

test('Z05: --no-restore = clean start on purpose (no restore call, the bot starts, even with a local limit)', async () => {
  const root = installRoot({ version: 1, server: { auth: 'offline' }, budgets: { dailyUsd: 1 } })
  const r = await colabRun(root, noValid({ budgeted: true }), { args: ['--no-restore'] })
  assert.equal(r.code, 0, r.err)
  assert.equal(r.st.calls.filter((c) => c.fn === 'restore').length, 0)
  assert.equal(r.start.calls.length, 1)
})

test('Z05: --force-restore does not bypass the choice', async () => {
  const root = installRoot()
  const r = await colabRun(root, noValid({ budgeted: true }), { args: ['--force-restore'] })
  assert.equal(r.code, 1)
  assert.equal(r.start.calls.length, 0)
})

const INCOMPLETE = { restored: false, reason: 'incomplete', seq: 4, missing: ['data/spend-ledger.json', 'config.json'], skippedCorrupt: [], warnings: ['notRestored: data/spend-ledger.json (ENOSPC)'] }

test('incomplete restore: colab run does not start, exit 1, names the missing files and `mcmate colab restore` without --force-restore', async () => {
  const root = installRoot()
  const r = await colabRun(root, INCOMPLETE)
  assert.equal(r.code, 1, r.err)
  assert.equal(r.start.calls.length, 0)
  assert.equal(r.saves, 0)
  assert.match(r.err, /snapshot 4 .*incomplete/)
  assert.match(r.err, /data\/spend-ledger\.json, config\.json/)
  assert.match(r.err, /mcmate colab restore --state-dir .* \(without --force-restore\)/)
  assert.match(r.err, /mcmate colab run --state-dir .* --no-restore/, 'F1: the way to go on without the missing files')
  assert.doesNotMatch(r.out, /Restore: incomplete/)
  const tr = await colabRun(root, INCOMPLETE, { env: { MCMATE_LANG: 'tr' } })
  assert.equal(tr.code, 1)
  assert.match(tr.err, /eksik[\s\S]*mcmate colab restore/)
})

test('incomplete restore: `colab restore` exits 1 with the same message; --json too', async () => {
  const root = installRoot()
  const dir = path.join(root, 's')
  const r = await run(['--root', root, 'colab', 'restore', '--state-dir', dir], { colabState: fakeState(INCOMPLETE).mod })
  assert.equal(r.code, 1, r.err)
  assert.match(r.err, /incomplete[\s\S]*mcmate colab restore/)
  const j = await run(['--root', root, 'colab', 'restore', '--state-dir', dir, '--json'], { colabState: fakeState(INCOMPLETE).mod })
  assert.equal(j.code, 1)
  assert.equal(JSON.parse(j.out).reason, 'incomplete')
})
