// Görev 29 Z01 (read side): the ledger hold marker `<ledger>.hold`. While it exists the ledger cannot be trusted
// (fault 'held': no paid turn) until the owner checks the totals and deletes it. A ledger that was restored from its
// `.bak` (corrupt or missing primary) writes the hold itself ('recovered-from-backup'): the backup may be older than
// the real spend. No network, no real key: temp folders only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SpendLedger, spendSummary } from '../spend-ledger.js'
import { RuntimePolicy, attachRuntimePolicy, budgetLimitNotice, type PolicyNoticeDetail } from '../runtime-policy.js'
import { PluginAdvisor } from '../plugin-companion.js'

const dirs: string[] = []
const tmp = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g29-hold-'))
  dirs.push(d)
  return d
}
test.after(() => {
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true })
})
const NOW = new Date('2026-12-17T10:00:00Z')
const now = () => NOW
const DAY = '2026-12-17'
const MONTH = '2026-12'
const valid = (player: number, advisor = 0) => JSON.stringify({ version: 1, days: { [DAY]: { player, advisor } }, months: { [MONTH]: { player, advisor } } })
const policy = (ledger: SpendLedger, onLimit: 'pause' | 'stop' = 'pause') =>
  new RuntimePolicy({ dailyUsd: 5, monthlyUsd: 50, onLimit, persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now }, {})
const readHold = (file: string) => JSON.parse(fs.readFileSync(`${file}.hold`, 'utf8')) as { v: number; reason: string; since: string; detail: string }

test('Z01: a hold marker next to a good ledger is a fault (held), blocks paid turns, and clears when the owner deletes it', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(file, valid(1))
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.equal(l.fault, undefined)
  fs.writeFileSync(`${file}.hold`, JSON.stringify({ v: 1, reason: 'restored-older-snapshot', since: NOW.toISOString(), detail: 'test' }))
  assert.equal(l.fault, 'held', 'a running process sees a new hold without a restart')
  assert.equal(policy(l).block()?.kind, 'ledgerFault')
  assert.equal(policy(l, 'stop').block()?.stop, true, 'onLimit stop: stops like the other read faults')
  assert.equal(l.today(), 1, 'the totals are still read')
  l.add('player', 1) // spend that still arrives is recorded
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).days[DAY].player, 2)
  assert.equal(l.fault, 'held')
  fs.rmSync(`${file}.hold`)
  assert.equal(l.fault, undefined, 'deleting the hold frees the ledger without a restart')
  assert.equal(policy(l).block(), null)
})

test('Z01: the hold counts by its presence alone (unreadable content too); MCMATE_LEDGER_FAIL_OPEN=1 ignores it', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(file, valid(1))
  fs.writeFileSync(`${file}.hold`, '{not json')
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {} }).fault, 'held')
  const open = new SpendLedger(file, { tz: 'UTC', now, env: { MCMATE_LEDGER_FAIL_OPEN: '1' } })
  assert.equal(open.fault, undefined)
  assert.equal(policy(open).block(), null)
  // A missing ledger with only a hold (fresh restore) is held as well.
  const fresh = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(`${fresh}.hold`, '')
  assert.equal(new SpendLedger(fresh, { tz: 'UTC', now, env: {} }).fault, 'held')
})

test('Z01: the read-only view (doctor) sees the hold and writes nothing', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  fs.writeFileSync(file, valid(2))
  fs.writeFileSync(`${file}.hold`, '{}')
  const before = fs.readdirSync(dir).sort()
  const s = spendSummary(file, { tz: 'UTC', at: NOW, monthlyUsd: 10, env: {} })
  assert.equal(s.fault, 'held')
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {}, readOnly: true }).fault, 'held')
  assert.deepEqual(fs.readdirSync(dir).sort(), before)
  assert.equal(spendSummary(file, { tz: 'UTC', at: NOW, monthlyUsd: 10, env: { MCMATE_LEDGER_FAIL_OPEN: '1' } }).fault, undefined)
})

test('Z01: corrupt primary + good .bak: the content is repaired from the backup, but a recovered-from-backup hold blocks paid turns', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  const first = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  first.add('player', 1.5)
  fs.writeFileSync(file, '{')
  // Doctor before the repair: the corrupt file is the fault, and the read-only view writes no hold.
  assert.equal(spendSummary(file, { tz: 'UTC', at: NOW, env: {} }).fault, 'corrupt')
  assert.equal(fs.existsSync(`${file}.hold`), false)
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.equal(l.recoveredReason, 'corrupt')
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).days[DAY].player, 1.5, 'the file is repaired from .bak (G26 behaviour)')
  const h = readHold(file)
  assert.deepEqual({ v: h.v, reason: h.reason }, { v: 1, reason: 'recovered-from-backup' })
  assert.ok(!Number.isNaN(Date.parse(h.since)) && typeof h.detail === 'string' && h.detail.length > 0)
  assert.equal(l.fault, 'held')
  assert.equal(policy(l).block()?.kind, 'ledgerFault')
  assert.equal(spendSummary(file, { tz: 'UTC', at: NOW, env: {} }).fault, 'held')
  // A restart keeps the block (the hold is on disk, the repaired file alone looks fine).
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {} }).fault, 'held')
  // The owner checked the totals and deletes the hold: free, without a restart.
  fs.rmSync(`${file}.hold`)
  assert.equal(l.fault, undefined)
  assert.equal(policy(l).block(), null)
})

test('Z01: missing primary + good .bak: restored from the backup, held until the owner confirms', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  const first = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  first.add('advisor', 0.5)
  fs.rmSync(file)
  // The read-only view never writes the hold.
  spendSummary(file, { tz: 'UTC', at: NOW, env: {} })
  assert.equal(fs.existsSync(`${file}.hold`), false)
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.equal(l.recoveredReason, 'missing')
  assert.equal(l.today(), 0.5)
  assert.equal(readHold(file).reason, 'recovered-from-backup')
  assert.equal(l.fault, 'held')
  assert.equal(policy(l).block()?.kind, 'ledgerFault')
  // The plugin advisor (same ledger) refuses as well.
  const settings = { enabled: true, budgetPerHour: 6, minIntervalSec: 0, timeoutSec: 5, model: 'm', effort: 'medium' as const }
  const adv = new PluginAdvisor({ settings, caller: (async () => assert.fail('no provider call')) as never, ledger: { ledger: l, dailyUsd: 5 } })
  assert.equal(adv.refusal()?.code, 'ADVISOR_USD_BUDGET')
  fs.rmSync(`${file}.hold`)
  assert.equal(adv.refusal(), null)
  // A running process whose file disappears again holds again.
  fs.rmSync(file)
  l.add('player', 1)
  assert.equal(l.fault, 'held')
  assert.equal(l.today(), 1.5)
})

test('Z01: an existing hold is never overwritten by a recovery (its reason and time stay)', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  new SpendLedger(file, { tz: 'UTC', now, env: {} }).add('player', 1)
  const own = JSON.stringify({ v: 1, reason: 'restored-older-snapshot', since: '2026-12-01T00:00:00.000Z', detail: 'x' })
  fs.writeFileSync(`${file}.hold`, own)
  fs.writeFileSync(file, '{')
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.equal(l.recoveredReason, 'corrupt')
  assert.equal(fs.readFileSync(`${file}.hold`, 'utf8'), own)
  assert.equal(l.fault, 'held')
})

test('Z01: two corrupt copies keep the existing fault (no recovery, no hold); FAIL_OPEN neither recovers nor holds', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  fs.writeFileSync(file, '{')
  fs.writeFileSync(`${file}.bak`, '[')
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.equal(l.fault, 'corrupt')
  assert.equal(fs.existsSync(`${file}.hold`), false)
  assert.equal(policy(l).block()?.kind, 'ledgerFault')

  const d2 = tmp()
  const f2 = path.join(d2, 'spend-ledger.json')
  new SpendLedger(f2, { tz: 'UTC', now, env: {} }).add('player', 1)
  fs.writeFileSync(f2, '{')
  const open = new SpendLedger(f2, { tz: 'UTC', now, env: { MCMATE_LEDGER_FAIL_OPEN: '1' } })
  assert.equal(open.fault, undefined)
  assert.equal(fs.existsSync(`${f2}.hold`), false)
})

test('Z01: a hold that cannot be written keeps an in-memory block for this process; it is written on a later try', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  new SpendLedger(file, { tz: 'UTC', now, env: {} }).add('player', 2)
  fs.writeFileSync(file, 'not json at all')
  let broken = true
  const rename = (from: string, to: string) => {
    if (broken) throw Object.assign(new Error('disk'), { code: 'EIO' })
    fs.renameSync(from, to)
  }
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {}, renameSync: rename })
  assert.equal(fs.existsSync(`${file}.hold`), false, 'the hold write failed')
  assert.equal(l.fault, 'held', 'closed anyway (in memory)')
  assert.equal(policy(l).block()?.kind, 'ledgerFault')
  broken = false
  ;(l as unknown as { persistHold(): boolean }).persistHold()
  ;(l as unknown as { sync(): boolean }).sync() // the pending ledger write too (normally retried every few seconds)
  assert.equal(readHold(file).reason, 'recovered-from-backup')
  assert.equal(l.fault, 'held')
  fs.rmSync(`${file}.hold`)
  assert.equal(l.fault, undefined, 'once on disk, only the file decides')
})

test('Z01: the owner notice for a held ledger names the hold, not a read/write problem; the public one stays generic', async () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(file, valid(1))
  fs.writeFileSync(`${file}.hold`, '{}')
  const ledger = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  const lines: Record<string, unknown>[] = []
  const sup = { write: (o: Record<string, unknown>) => void lines.push(o), gate: { blockFor: () => {} } }
  const notes: Array<[string, PolicyNoticeDetail]> = []
  const detach = attachRuntimePolicy(sup, policy(ledger), { onStop: () => assert.fail('pause does not stop'), notify: (t, d) => void notes.push([t, d]), tickMs: 5, env: {} })
  await new Promise((r) => setTimeout(r, 30))
  detach()
  assert.equal(notes.length, 1)
  assert.match(notes[0]![1].owner, /spend-ledger\.json\.hold/)
  assert.doesNotMatch(notes[0]![1].owner, /okunamıyor/)
  assert.doesNotMatch(notes[0]![0], /spend-ledger|json|doctor|hold/)
  // Without the fault code the old owner text stays.
  assert.match(budgetLimitNotice({ kind: 'ledgerFault', stop: false }, {}, 'owner'), /okunamıyor ya da yazılamıyor/)
})
