// Release fix 26 (Y07 / Y20 / B13(1) / class 6 "bucket validation"): the spend ledger fails closed.
// No network, no real key: temp folders only.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SpendLedger, parseLedger, spendSummary } from '../spend-ledger.js'
import { RuntimePolicy, attachRuntimePolicy, LEDGER_FAULT_REASON, type PolicyNoticeDetail } from '../runtime-policy.js'
import { PluginAdvisor } from '../plugin-companion.js'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-ledger-'))
const NOW = new Date('2026-12-17T10:00:00Z')
const now = () => NOW
const DAY = '2026-12-17'
const MONTH = '2026-12'
const valid = (player: number, advisor = 0) => JSON.stringify({ version: 1, days: { [DAY]: { player, advisor } }, months: { [MONTH]: { player, advisor } } })
const policy = (ledger: SpendLedger, o: { onLimit?: 'pause' | 'stop' } = {}) =>
  new RuntimePolicy({ dailyUsd: 5, monthlyUsd: 50, onLimit: o.onLimit ?? 'pause', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now }, {})
function fakeSup() {
  const lines: Record<string, unknown>[] = []
  const blocks: [number, string][] = []
  return { lines, blocks, write: (o: Record<string, unknown>) => void lines.push(o), gate: { blockFor: (ms: number, r: string) => void blocks.push([ms, r]) } }
}

test('Y07: a corrupt ledger file is a fault, blocks paid turns and is never overwritten; MCMATE_LEDGER_FAIL_OPEN=1 is the old behaviour', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(file, '{')
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.equal(l.fault, 'corrupt')
  const b = policy(l).block()
  assert.equal(b?.kind, 'ledgerFault')
  assert.equal(b?.reason, LEDGER_FAULT_REASON)
  // Spend that still arrives (a running turn ends) is kept in memory; the bad file stays as evidence.
  l.add('player', 2)
  assert.equal(l.today(), 2)
  assert.equal(fs.readFileSync(file, 'utf8'), '{')
  assert.equal(l.fault, 'corrupt')
  // The owner deletes the file: the fault clears without a restart and the in-memory spend is written.
  fs.rmSync(file)
  assert.equal(l.fault, undefined)
  l.add('player', 1)
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {} }).today(), 3)

  // Old behaviour behind the flag: empty ledger, no fault, the file is overwritten.
  const eski = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(eski, '{')
  const open = new SpendLedger(eski, { tz: 'UTC', now, env: { MCMATE_LEDGER_FAIL_OPEN: '1' } })
  assert.equal(open.fault, undefined)
  assert.equal(policy(open).block(), null)
  open.add('player', 1)
  assert.equal(JSON.parse(fs.readFileSync(eski, 'utf8')).days[DAY].player, 1)
})

test('Y07 / class 6: buckets must be finite numbers >= 0; a missing kind counts as 0', () => {
  const bad: unknown[] = [
    { version: 1, days: { [DAY]: 'x' }, months: {} },
    { version: 1, days: { [DAY]: { player: '9', advisor: 0 } }, months: {} },
    { version: 1, days: { [DAY]: { player: -1000, advisor: 0 } }, months: {} },
    { version: 1, days: {}, months: { [MONTH]: { player: null } } },
    { version: 1, days: [], months: {} },
    { version: 1, months: {} },
    { version: 1 },
    [],
    7,
  ]
  for (const b of bad) assert.deepEqual(parseLedger(JSON.stringify(b)), { fault: 'invalid-shape' }, JSON.stringify(b))
  assert.deepEqual(parseLedger('1e999x'), { fault: 'corrupt' })
  const ok = parseLedger(JSON.stringify({ version: 1, days: { [DAY]: { advisor: 2 } }, months: {} }))
  assert.ok('data' in ok)
  assert.deepEqual('data' in ok && ok.data.days[DAY], { player: 0, advisor: 2 })

  // The V4 simulation cases end in a block instead of NaN / string concatenation / a limit that never fills.
  for (const b of bad.slice(0, 4)) {
    const file = path.join(tmp(), 'spend-ledger.json')
    fs.writeFileSync(file, JSON.stringify(b))
    const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
    assert.equal(l.fault, 'invalid-shape')
    assert.equal(policy(l).block()?.kind, 'ledgerFault')
    assert.doesNotThrow(() => l.add('player', 1))
    assert.equal(Number.isFinite(l.today()), true)
  }
})

test('Y07: a missing file is free; a corrupt file is replaced by the last good copy (.bak) and kept as .corrupt-<ts>', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.equal(l.fault, undefined)
  assert.equal(policy(l).block(), null)
  l.add('player', 1.5)
  l.add('advisor', 0.5)
  assert.equal(fs.existsSync(`${file}.bak`), true)
  fs.writeFileSync(file, 'not json at all')
  const r = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  // Görev 29 Z01: recovered from the backup, but held (no paid turn) until the owner deletes the hold marker.
  assert.equal(r.fault, 'held', 'recovered from the backup, held')
  assert.equal(JSON.parse(fs.readFileSync(`${file}.hold`, 'utf8')).reason, 'recovered-from-backup')
  assert.equal(r.today(), 2)
  assert.ok(r.recoveredFrom && fs.readFileSync(r.recoveredFrom, 'utf8') === 'not json at all')
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.corrupt-')).length, 1)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).months[MONTH].advisor, 0.5)
  // A corrupt backup does not help: the fault stays and nothing is moved.
  const dir2 = tmp()
  const file2 = path.join(dir2, 'spend-ledger.json')
  fs.writeFileSync(file2, '{')
  fs.writeFileSync(`${file2}.bak`, '[')
  assert.equal(new SpendLedger(file2, { tz: 'UTC', now, env: {} }).fault, 'corrupt')
  assert.deepEqual(fs.readdirSync(dir2).sort(), ['spend-ledger.json', 'spend-ledger.json.bak'])
})

test('Y07 + B13(1): a failed write is a fault until a write succeeds; a locked rename is retried', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  let broken = true
  let eperm = 0
  const renameSync = (a: string, b: string) => {
    if (broken) throw Object.assign(new Error('disk'), { code: 'EIO' })
    if (eperm-- > 0) throw Object.assign(new Error('locked'), { code: 'EPERM' })
    fs.renameSync(a, b)
  }
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {}, renameSync })
  l.add('player', 2)
  assert.equal(l.fault, 'write-failed')
  assert.equal(l.today(), 2, 'the spend still counts in memory')
  assert.equal(fs.existsSync(file), false)
  const p = policy(l, { onLimit: 'stop' })
  assert.deepEqual({ kind: p.block()?.kind, stop: p.block()?.stop }, { kind: 'ledgerFault', stop: false }, 'a write problem pauses, it never stops the process')
  // The disk works again; the rename is refused twice (virus scanner) and then goes through.
  broken = false
  eperm = 2
  l.add('player', 1)
  assert.equal(l.fault, undefined)
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {} }).today(), 3, 'both spends are on disk')
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp')).length, 0)
})

test('Y20: two writers of one file do not erase each other; readers follow the file', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  const a = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  const b = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  a.add('player', 1)
  b.add('advisor', 2)
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {} }).today(), 3)
  a.add('player', 0.5)
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {} }).today(), 3.5)
  assert.equal(a.today(), 3.5)
  assert.equal(b.today(), 3.5, 'the other writer sees the new total without a restart')
  assert.equal(b.thisMonth(), 3.5)
  assert.equal(fs.existsSync(`${file}.lock`), false)
})

test('Y20: a live lock keeps the delta in memory and merges it later; a stale lock is taken over', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  const a = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  a.add('player', 1)
  fs.writeFileSync(`${file}.lock`, '')
  a.add('player', 2) // the lock is held by "another writer": nothing is written
  assert.equal(a.today(), 3)
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).days[DAY].player, 1)
  // The other writer adds its own spend and releases the lock.
  fs.writeFileSync(file, valid(1, 4))
  fs.rmSync(`${file}.lock`)
  a.add('player', 0.25)
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).days[DAY], { player: 3.25, advisor: 4 })
  // A lock left by a dead process (old mtime) does not block.
  fs.writeFileSync(`${file}.lock`, '')
  const old = new Date(Date.now() - 60_000)
  fs.utimesSync(`${file}.lock`, old, old)
  a.add('advisor', 1)
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {} }).today(), 8.25)
})

test('Y07 contract: spendSummary reports `fault` and never touches the file', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  const o = { tz: 'UTC', at: NOW, monthlyUsd: 450, dailyUsd: 25, env: {} }
  assert.equal(spendSummary(file, o).fault, undefined)
  assert.equal(fs.existsSync(dir) && fs.readdirSync(dir).length, 0, 'read only: no probe, no lock, no file')
  fs.writeFileSync(file, valid(3))
  assert.deepEqual({ fault: spendSummary(file, o).fault, spent: spendSummary(file, o).spent }, { fault: undefined, spent: 3 })
  fs.writeFileSync(file, '{"version":1,"days":{},"months":{"2026-12":{"player":"cok"}}}')
  const s = spendSummary(file, o)
  assert.equal(s.fault, 'invalid-shape')
  assert.equal(s.exists, true)
  assert.deepEqual(fs.readdirSync(dir), ['spend-ledger.json'])
  fs.writeFileSync(file, '{')
  assert.equal(spendSummary(file, o).fault, 'corrupt')
  assert.equal(fs.readFileSync(file, 'utf8'), '{')
  assert.equal(spendSummary(file, { ...o, env: { MCMATE_LEDGER_FAIL_OPEN: '1' } }).fault, undefined)
})

test('Y07: the runtime policy closes the gate on a ledger fault and tells the owner once', async () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(file, '{')
  const ledger = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  const s = fakeSup()
  const notes: Array<[string, PolicyNoticeDetail]> = []
  const detach = attachRuntimePolicy(s, policy(ledger), { onStop: () => assert.fail('pause does not stop'), notify: (t, d) => void notes.push([t, d]), tickMs: 5, env: {} })
  await new Promise((r) => setTimeout(r, 40))
  detach()
  assert.ok(s.lines.some((l) => l.t === 'calisma_siniri' && l.durum === 'kapali' && l.neden === 'ledgerFault'))
  assert.ok(s.blocks.length >= 1 && s.blocks.every(([, r]) => r === LEDGER_FAULT_REASON))
  assert.equal(notes.length, 1, 'one notice, not one per tick')
  assert.equal(notes[0]![1].kind, 'ledgerFault')
  assert.match(notes[0]![1].owner, /spend-ledger\.json/)
  assert.doesNotMatch(notes[0]![0], /spend-ledger|json|doctor/)
})

test('Y07: the plugin advisor refuses with ADVISOR_USD_BUDGET while the ledger is faulted', async () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(file, '{"version":1,"days":{"x":{"player":-1}},"months":{}}')
  let calls = 0
  const settings = { enabled: true, budgetPerHour: 6, minIntervalSec: 0, timeoutSec: 5, model: 'm', effort: 'medium' as const }
  const caller = async () => {
    calls++
    return { metin: '', model: 'm', usd: 0.01, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } } as never
  }
  const adv = new PluginAdvisor({ settings, caller, ledger: { ledger: new SpendLedger(file, { tz: 'UTC', env: {} }), dailyUsd: 5 } })
  assert.equal(adv.refusal()?.code, 'ADVISOR_USD_BUDGET')
  const r = await adv.ask({ question: 'plan a house' })
  assert.deepEqual({ ok: r.ok, code: 'code' in r ? r.code : '' }, { ok: false, code: 'ADVISOR_USD_BUDGET' })
  assert.equal(calls, 0, 'no provider call')
  const open = new PluginAdvisor({ settings, caller, ledger: { ledger: new SpendLedger(file, { tz: 'UTC', env: { MCMATE_LEDGER_FAIL_OPEN: '1' } }), dailyUsd: 5 } })
  assert.equal(open.refusal(), null, 'flag: old behaviour')
})

// ---------------------------------------------------------------- round 3 (adversarial review K4, sim-a / sim-b)

test('K4: bucket keys and fields are checked: a wrong key shape or a misspelt field is invalid-shape, not a silent zero', () => {
  const bad: unknown[] = [
    { version: 1, days: { [DAY]: { Player: 5 } }, months: {} },
    { version: 1, days: { [DAY]: { player: 5, advisr: 1 } }, months: {} },
    { version: 1, days: { [DAY.replace(/-/g, '/')]: { player: 5 } }, months: {} },
    { version: 1, days: { [MONTH]: { player: 5 } }, months: {} },
    { version: 1, days: {}, months: { [DAY]: { player: 5 } } },
    { version: 1, days: {}, months: { '2026-13': { player: 5 } } },
    { version: 1, days: { x: { player: 5 } }, months: {} },
  ]
  for (const b of bad) assert.deepEqual(parseLedger(JSON.stringify(b)), { fault: 'invalid-shape' }, JSON.stringify(b))
  const file = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(file, JSON.stringify(bad[0]))
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.equal(l.fault, 'invalid-shape')
  assert.equal(policy(l).block()?.kind, 'ledgerFault', 'the simulation got 0 spent and a free gate here')
})

test('K4: a month that holds less than its days is raised to the sum of the days; a byte order mark is accepted', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(file, JSON.stringify({ version: 1, days: { [DAY]: { player: 30, advisor: 25 }, '2026-12-01': { player: 1 } }, months: {} }))
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.equal(l.fault, undefined)
  assert.equal(l.today(), 55)
  assert.equal(l.thisMonth(), 56, 'the simulation got 0 here: the monthly limit never filled')
  assert.equal(policy(l).block()?.kind, 'monthlyUsd')
  // A month above its days (older days were pruned) is left alone.
  const ok = parseLedger(JSON.stringify({ version: 1, days: { [DAY]: { player: 1 } }, months: { [MONTH]: { player: 40, advisor: 2 } } }))
  assert.deepEqual('data' in ok && ok.data.months[MONTH], { player: 40, advisor: 2 })

  const bom = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(bom, String.fromCharCode(0xfeff) + valid(3))
  const b = new SpendLedger(bom, { tz: 'UTC', now, env: {} })
  assert.deepEqual({ fault: b.fault, today: b.today() }, { fault: undefined, today: 3 })
})

test('K4: a missing ledger next to a good backup starts from the backup, not from zero (ledger_kurtarma line); MCMATE_LEDGER_BAK_RESTORE=0 is the old behaviour', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  const first = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  first.add('player', 1.5)
  first.add('advisor', 0.5)
  fs.rmSync(file) // a crash between "move the corrupt file" and "write the repaired one", or a deleted file
  // Read-only view (doctor): the backup's numbers, and nothing is created.
  const sum = spendSummary(file, { tz: 'UTC', at: NOW, monthlyUsd: 450, env: {} })
  assert.deepEqual({ spent: sum.spent, exists: sum.exists, fault: sum.fault }, { spent: 2, exists: false, fault: undefined })
  assert.equal(fs.existsSync(file), false)
  // Old behaviour behind the flag (checked before the restore writes the file back).
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: { MCMATE_LEDGER_BAK_RESTORE: '0' }, readOnly: true }).today(), 0)
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  // Görev 29 Z01: restored, but held until the owner confirms the totals (deletes the hold marker).
  assert.deepEqual({ fault: l.fault, today: l.today(), reason: l.recoveredReason }, { fault: 'held', today: 2, reason: 'missing' })
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).days[DAY].player, 1.5, 'written back')
  const s = fakeSup()
  attachRuntimePolicy(s, policy(l), { onStop: () => assert.fail('no stop'), tickMs: 3600_000, env: {} })()
  assert.deepEqual(s.lines.filter((x) => x.t === 'ledger_kurtarma'), [{ t: 'ledger_kurtarma', kaynak: 'bak', neden: 'missing' }])
  // A running process whose file disappears keeps the totals too, and its own later spend.
  fs.rmSync(file)
  l.add('player', 1)
  assert.equal(l.today(), 3)
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {} }).today(), 3)
  // No backup (fresh install) and an unusable backup: an empty ledger, no fault.
  const fresh = path.join(tmp(), 'spend-ledger.json')
  fs.writeFileSync(`${fresh}.bak`, '{')
  const f = new SpendLedger(fresh, { tz: 'UTC', now, env: {} })
  assert.deepEqual({ fault: f.fault, today: f.today(), reason: f.recoveredReason }, { fault: undefined, today: 0, reason: undefined })
})

test('K4: repairing a corrupt ledger never leaves the path empty: a failed write keeps the fault (closed) instead of a missing file (zero)', () => {
  const dir = tmp()
  const file = path.join(dir, 'spend-ledger.json')
  const first = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  first.add('player', 2)
  fs.writeFileSync(file, 'not json at all')
  const broken = () => {
    throw Object.assign(new Error('disk'), { code: 'EIO' })
  }
  const l = new SpendLedger(file, { tz: 'UTC', now, env: {}, renameSync: broken })
  // Görev 29 Z01: the backup was chosen, so the ledger is held (in memory: the hold marker could not be written
  // either); a hold outranks the write problem. Closed either way.
  assert.equal(l.fault, 'held')
  assert.equal(fs.readFileSync(file, 'utf8'), 'not json at all', 'the corrupt file is still in place (it used to be moved away first)')
  ;(l as unknown as { sync(): boolean }).sync() // the retry does not pile up copies
  assert.equal(fs.readdirSync(dir).filter((f) => f.includes('.corrupt-')).length, 1)
  // A restart with the write still failing is closed again; once the disk works the backup takes over.
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {}, renameSync: broken }).fault, 'held')
  const r = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  assert.deepEqual({ fault: r.fault, today: r.today(), reason: r.recoveredReason }, { fault: 'held', today: 2, reason: 'corrupt' })
  fs.rmSync(`${file}.hold`) // the owner confirmed the totals
  assert.equal(r.fault, undefined)
  assert.ok(r.recoveredFrom && fs.readFileSync(r.recoveredFrom, 'utf8') === 'not json at all')
})

test('K4: a lock file stamped in the future (clock set back) goes stale like an old one', () => {
  const file = path.join(tmp(), 'spend-ledger.json')
  const a = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  a.add('player', 1)
  fs.writeFileSync(`${file}.lock`, '')
  const future = new Date(Date.now() + 3600_000)
  fs.utimesSync(`${file}.lock`, future, future)
  for (let i = 0; i < 3; i++) a.add('player', 1)
  assert.equal(a.fault, undefined, 'the simulation ended in a permanent write-failed here')
  assert.equal(new SpendLedger(file, { tz: 'UTC', now, env: {} }).today(), 4)
  assert.equal(fs.existsSync(`${file}.lock`), false)
})
