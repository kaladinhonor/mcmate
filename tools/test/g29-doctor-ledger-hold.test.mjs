// Görev 29 Z01 (read side): `mcmate doctor` shows a spend ledger hold marker (`data/spend-ledger.json.hold`) as a
// ledger line of its own (F1: key doctor.budget.ledgerHeld, with the reason, the time and the marker path; the way out is
// check the totals, fix the ledger, delete the marker, never "move the ledger away" or fail-open); never as "budget left". Error with a spend limit set, warning with MCMATE_LEDGER_FAIL_OPEN=1, nothing without a limit.
// Temp folders only; no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ledgerFaultReason, ledgerHold, runDoctor } from '../mcmate/doctor.mjs'

const dirs = []
const mkRoot = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g29-doctor-')); dirs.push(d); return d }
test.after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) })

async function doctorWith(cfg, { env = {}, root = mkRoot() } = {}) {
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, ...cfg }))
  const report = await runDoctor({ root, configFile, env, quick: true, portCheck: async () => true, nodeVersion: '24.17.0', voiceCheck: () => null, harnessCheck: () => ({ found: true, version: '1.0.0' }) })
  return { root, report, find: (id) => report.checks.find((c) => c.id === id), all: (id) => report.checks.filter((c) => c.id === id) }
}
const GOOD = JSON.stringify({ version: 1, days: { '2026-12-18': { player: 1, advisor: 0.5 } }, months: { '2026-12': { player: 1, advisor: 0.5 } } })
function install({ ledger = GOOD, hold } = {}) {
  const root = mkRoot()
  fs.mkdirSync(path.join(root, 'data'), { recursive: true })
  const file = path.join(root, 'data', 'spend-ledger.json')
  if (ledger !== null) fs.writeFileSync(file, ledger)
  if (hold !== undefined) fs.writeFileSync(`${file}.hold`, hold)
  return { root, file }
}
const HOLD = JSON.stringify({ v: 1, reason: 'recovered-from-backup', since: '2026-12-17T09:00:00.000Z', detail: 'the ledger file was corrupt and was restored from its .bak copy' })
const LIMIT = { budgets: { monthlyUsd: 10 } }

test('Z01/F1: a hold marker is a ledgerHeld line with its reason, time and marker path; no "budget left"', async () => {
  const { root, file } = install({ hold: HOLD })
  const r = await doctorWith(LIMIT, { root })
  const lines = r.all('budget.ledger')
  assert.equal(lines.length, 1, JSON.stringify(lines))
  assert.equal(lines[0].level, 'fail')
  assert.equal(lines[0].key, 'doctor.budget.ledgerHeld', 'not the damaged-file text (move away / fail-open)')
  assert.equal(lines[0].vars.file, file)
  assert.equal(lines[0].vars.reason, 'recovered-from-backup')
  assert.equal(lines[0].vars.since, '2026-12-17T09:00:00.000Z')
  assert.equal(lines[0].vars.hold, `${file}.hold`)
  assert.equal(r.find('budget.month'), undefined, 'never "budget left" while held')
  // Daily limit only: also a fault.
  assert.equal((await doctorWith({ budgets: { dailyUsd: 1 } }, { root })).find('budget.ledger')?.level, 'fail')
  // MCMATE_LEDGER_FAIL_OPEN=1: a warning (as for the other ledger faults).
  assert.equal((await doctorWith(LIMIT, { root, env: { MCMATE_LEDGER_FAIL_OPEN: '1' } })).find('budget.ledger')?.level, 'warn')
  // No limit: the ledger is not consulted.
  assert.equal((await doctorWith({}, { root })).find('budget.ledger'), undefined)
  // The owner deletes the marker: the budget line is back.
  fs.rmSync(`${file}.hold`)
  const after = await doctorWith(LIMIT, { root })
  assert.equal(after.find('budget.ledger'), undefined)
  // The spend comes from the compiled supervisor; a clean checkout that has not built it yet reads "unreadable".
  assert.match(after.find('budget.month')?.key ?? '', /^doctor\.budget\.(month|unreadable)$/)
})

test('Z01: an unreadable marker still holds; a hold next to a corrupt file gives one line naming both; doctor writes nothing', async () => {
  const { root, file } = install({ hold: '{oops' })
  const before = fs.readdirSync(path.dirname(file)).sort()
  const r = await doctorWith(LIMIT, { root })
  assert.equal(r.all('budget.ledger').length, 1)
  assert.equal(r.find('budget.ledger').level, 'fail')
  assert.equal(r.find('budget.ledger').key, 'doctor.budget.ledgerHeld')
  assert.equal(r.find('budget.ledger').vars.hold, `${file}.hold`)
  assert.equal(r.find('budget.ledger').vars.reason, 'unknown')
  assert.deepEqual(fs.readdirSync(path.dirname(file)).sort(), before)

  const both = install({ ledger: '{', hold: HOLD })
  const b = await doctorWith(LIMIT, { root: both.root })
  assert.equal(b.all('budget.ledger').length, 1)
  assert.equal(b.find('budget.ledger').key, 'doctor.budget.ledgerHeld')
  assert.match(b.find('budget.ledger').vars.reason, /not valid JSON/)
  assert.match(b.find('budget.ledger').vars.reason, /recovered-from-backup/)
  // A hold with no ledger file at all (fresh restore) is held too.
  const bare = install({ ledger: null, hold: HOLD })
  assert.equal((await doctorWith(LIMIT, { root: bare.root })).find('budget.ledger')?.level, 'fail')
})

test('Z01: ledgerHold reads the marker (bounded, printable); ledgerFaultReason knows "held"', () => {
  const { file } = install({ hold: JSON.stringify({ v: 1, reason: 'corrupt-at-save\u0007' + 'x'.repeat(200), since: '2026-12-17T09:00:00.000Z' }) })
  const h = ledgerHold(file)
  assert.ok(h && h.reason.startsWith('corrupt-at-save') && h.reason.length <= 60 && !/[^\x20-\x7e]/.test(h.reason))
  assert.equal(h.since, '2026-12-17T09:00:00.000Z')
  assert.equal(ledgerHold(install().file), null)
  assert.deepEqual(ledgerHold(install({ hold: '' }).file), { reason: 'unknown', since: 'unknown' })
  assert.match(ledgerFaultReason('held'), /\.hold/)
})
