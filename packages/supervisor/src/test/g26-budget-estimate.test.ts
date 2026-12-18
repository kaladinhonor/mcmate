// Release fix 26, round 3 (adversarial review K4 / K8): what a turn WITHOUT a result costs, a budget check that
// throws, the one-time "no estimate for this model" line and the hourly counter file's validation.
// No network, no real model: the supervisor's handle() is fed with fake SDK messages; temp folders only.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { Supervisor } from '../supervisor.js'
import { type SupervisorConfig } from '../supervisor/setup.js'
import { SpendLedger } from '../spend-ledger.js'
import { HourlyStats } from '../gate.js'
import { RuntimePolicy, attachRuntimePolicy, privateLogLine, LEDGER_FAULT_REASON } from '../runtime-policy.js'

const tmp = (p = 'mcmate-g26-estimate-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const DAY_MS = 24 * 3600_000
const lines = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>))

function cfg(o: { logDir?: string; extra?: Partial<SupervisorConfig> } = {}): SupervisorConfig {
  // The hourly ceilings are out of the way: these tests are about the day/month ledger.
  const ayarlar = { ...AYAR, saatlikTurSiniri: 100_000, saatlikUsdSiniri: undefined, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  return {
    ayarlar,
    mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: '9' } } },
    logDir: o.logDir ?? tmp(),
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
    hizliIsPencereMs: 0,
    ...(o.extra ?? {}),
  }
}
const RESULT = (o: Record<string, unknown> = {}) =>
  ({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, ...o }) as any
/** One model call of ~0.003 USD at the haiku-4 list price (2000 in, 200 out). */
const ASSISTANT = (id: string, model = 'claude-haiku-4-5') => ({ type: 'assistant', message: { id, model, content: [], usage: { input_tokens: 2000, output_tokens: 200 } } }) as any
async function withEnv<T>(name: string, value: string, fn: () => T | Promise<T>): Promise<T> {
  const old = process.env[name]
  process.env[name] = value
  try {
    return await fn()
  } finally {
    if (old === undefined) delete process.env[name]
    else process.env[name] = old
  }
}
const near = (a: number, b: number, msg?: string) => assert.ok(Math.abs(a - b) < 1e-6, `${msg ?? ''} ${a} != ${b}`)

/** A supervisor with a day/month budget and a turn of `calls` model calls that has not sent a result. */
function openTurn(o: { calls: number; dailyUsd?: number; monthlyUsd?: number; model?: string; extra?: Partial<SupervisorConfig> }) {
  const dir = tmp()
  const clock = { at: new Date('2026-12-17T10:00:00Z') }
  const now = () => clock.at
  const s = new Supervisor(cfg({ logDir: dir, ...(o.extra ? { extra: o.extra } : {}) }))
  const file = path.join(tmp(), 'spend-ledger.json')
  const ledger = new SpendLedger(file, { tz: 'UTC', now, env: {} })
  const p = new RuntimePolicy(
    { ...(o.dailyUsd !== undefined ? { dailyUsd: o.dailyUsd } : {}), ...(o.monthlyUsd !== undefined ? { monthlyUsd: o.monthlyUsd } : {}), onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now },
    {},
  )
  const detach = attachRuntimePolicy(s, p, { onStop: () => assert.fail('pause'), tickMs: 3600_000, env: {} })
  let interrupts = 0
  const q = { interrupt: async () => void interrupts++ }
  ;(s as any).q = q
  for (let i = 0; i < o.calls; i++) (s as any).handle(ASSISTANT(`msg_${i}`, o.model))
  const end = async () => {
    detach()
    await s.stop()
    return lines(dir)
  }
  return { s, q, dir, file, ledger, p, clock, now, end, interrupts: () => interrupts }
}

// ---------------------------------------------------------------- item 1: a turn without a result

test('K4 (1): 300 model calls without a result, then the query ends: the estimate is booked as player spend and survives a restart', async () => {
  const r = openTurn({ calls: 300, dailyUsd: 100 })
  assert.equal(r.interrupts(), 0)
  assert.equal(r.ledger.today(), 0, 'while the turn runs the estimate is only pending')
  near(r.p.pendingUsd, 0.9)
  ;(r.s as any).q = undefined // the run loop drops the query before it closes the turn
  r.s.turKapat('query_bitti')
  near(r.ledger.today(), 0.9, 'booked')
  assert.equal(r.p.pendingUsd, 0, 'pending ends with the turn')
  near(new SpendLedger(r.file, { tz: 'UTC', now: r.now, env: {} }).today(), 0.9, 'a restarted process sees the spend')
  near((r.s as any).stats.currentUsd, 0.9, 'the hourly USD counter has it too')
  r.s.turKapat('query_bitti') // closing twice books nothing twice
  near(r.ledger.today(), 0.9)
  const l = await r.end()
  const tahmin = l.filter((x) => x.t === 'sonuc_tahmini')
  assert.deepEqual(tahmin.map((x) => ({ usd: x.usd, tahmini: x.tahmini, neden: x.neden })), [{ usd: 0.9, tahmini: true, neden: 'query_bitti' }])
  near(r.ledger.today(), 0.9, 'stop() after a closed turn adds nothing')
})

test('K4 (1): MCMATE_BUDGET_BOOK_ESTIMATE=0 is the old behaviour (the estimate is lost, pending stays)', async () => {
  await withEnv('MCMATE_BUDGET_BOOK_ESTIMATE', '0', async () => {
    const r = openTurn({ calls: 300, dailyUsd: 100 })
    ;(r.s as any).q = undefined
    r.s.turKapat('query_bitti')
    assert.equal(r.ledger.today(), 0)
    near(r.p.pendingUsd, 0.9)
    const l = await r.end()
    assert.equal(l.filter((x) => x.t === 'sonuc_tahmini').length, 0)
  })
})

test('K4 (2): a budget cut whose result never comes does not keep the gate closed for good: it opens when the day changes', async () => {
  const r = openTurn({ calls: 50, dailyUsd: 0.01 })
  assert.equal(r.interrupts(), 1, 'cut inside the turn')
  assert.equal(r.p.block()?.kind, 'dailyUsd')
  ;(r.s as any).q = undefined
  r.s.turKapat('query_bitti')
  assert.equal(r.p.pendingUsd, 0)
  assert.ok(r.ledger.today() >= 0.01, 'the estimate is today\'s spend now')
  assert.equal(r.p.block()?.kind, 'dailyUsd', 'still over the limit today')
  r.clock.at = new Date(r.clock.at.getTime() + DAY_MS)
  assert.equal(r.p.block(), null, 'next day: free')
  r.clock.at = new Date('2027-01-20T10:00:00Z')
  assert.equal(r.p.block(), null, 'next month: free')
  await r.end()

  // The old behaviour (flag): the pending amount outlives the turn and blocks every later day.
  await withEnv('MCMATE_BUDGET_BOOK_ESTIMATE', '0', async () => {
    const o = openTurn({ calls: 50, dailyUsd: 0.01 })
    ;(o.s as any).q = undefined
    o.s.turKapat('query_bitti')
    o.clock.at = new Date(o.clock.at.getTime() + DAY_MS)
    assert.equal(o.p.block()?.kind, 'dailyUsd')
    await o.end()
  })
})

test('K4 (1): the normal result path books the real cost once; no estimate line', async () => {
  const r = openTurn({ calls: 10, dailyUsd: 100 })
  ;(r.s as any).handle(RESULT({ total_cost_usd: 0.02 }))
  near(r.ledger.today(), 0.02)
  assert.equal(r.p.pendingUsd, 0)
  r.s.turKapat('query_bitti')
  near(r.ledger.today(), 0.02, 'closing after the result adds nothing')
  const l = await r.end()
  near(r.ledger.today(), 0.02, 'stopping after the result adds nothing')
  assert.equal(l.filter((x) => x.t === 'sonuc_tahmini').length, 0)
  assert.equal(l.find((x) => x.t === 'sonuc')?.tahminDusulen, undefined)
})

test('K4 (1): stop path: the estimate is booked at the safe exit; a result that still arrives through the same query books only the rest', async () => {
  // Real cost above the estimate: the ledger ends at the real cost, not at estimate + real.
  const a = openTurn({ calls: 10, dailyUsd: 100 })
  a.s.write({ t: 'guvenli_cikis', denendi: false }) // what stop() writes after the interrupt and the safe exit
  near(a.ledger.today(), 0.03)
  assert.equal(a.p.pendingUsd, 0)
  ;(a.s as any).handle(RESULT({ subtype: 'error_during_execution', is_error: true, total_cost_usd: 0.05 }))
  near(a.ledger.today(), 0.05, 'max(estimate, real), never the sum')
  const la = await a.end()
  const sonuc = la.find((x) => x.t === 'sonuc')!
  assert.deepEqual({ usdFark: sonuc.usdFark, tahminDusulen: sonuc.tahminDusulen, cost: sonuc.cost }, { usdFark: 0.02, tahminDusulen: 0.03, cost: 0.05 })
  assert.deepEqual(la.filter((x) => x.t === 'sonuc_tahmini').map((x) => x.neden), ['stop'])

  // Real cost below the estimate: nothing more is booked.
  const b = openTurn({ calls: 10, dailyUsd: 100 })
  assert.equal(b.s.flushTurnEstimate('stop'), 0.03)
  ;(b.s as any).handle(RESULT({ total_cost_usd: 0.01 }))
  near(b.ledger.today(), 0.03)
  await b.end()

  // A result of ANOTHER query is another turn: booked in full.
  const c = openTurn({ calls: 10, dailyUsd: 100 })
  c.s.flushTurnEstimate('stop')
  ;(c.s as any).q = { interrupt: async () => {} }
  ;(c.s as any).handle(RESULT({ total_cost_usd: 0.05 }))
  near(c.ledger.today(), 0.08)
  await c.end()

  // The real stop(): a turn that is still open when the supervisor stops is booked before the process ends.
  const d = openTurn({ calls: 10, dailyUsd: 100 })
  const ld = await d.end()
  near(d.ledger.today(), 0.03)
  assert.deepEqual(ld.filter((x) => x.t === 'sonuc_tahmini').map((x) => ({ neden: x.neden, usd: x.usd })), [{ neden: 'stop', usd: 0.03 }])
  const sira = ld.map((x) => x.t)
  assert.ok(sira.indexOf('sonuc_tahmini') < sira.indexOf('guvenli_cikis'), 'written before the exit line')
})

test('K4 (1): gateway player: the un-booked gateway cost of a turn without a result is booked (real cost) and pending ends', async () => {
  let unbooked = 0
  const playerCost = { takeDelta: () => { const d = unbooked; unbooked = 0; return d }, source: 'gateway' }
  const r = openTurn({ calls: 0, monthlyUsd: 2, extra: { playerCost } })
  ;(r.s as any).state = 'busy'
  unbooked = 0.4
  assert.equal(r.s.turIciButceDenetimi('gecit', 0.4), null)
  near(r.p.pendingUsd, 0.4)
  ;(r.s as any).q = undefined
  r.s.turKapat('query_bitti')
  near(r.ledger.thisMonth(), 0.4)
  assert.equal(r.p.pendingUsd, 0)
  ;(r.s as any).handle(RESULT({ total_cost_usd: 9 })) // the CLI's own number is not used for a gateway player
  near(r.ledger.thisMonth(), 0.4, 'the gateway delta was taken once')
  const l = await r.end()
  assert.deepEqual(l.filter((x) => x.t === 'sonuc_tahmini').map((x) => ({ usd: x.usd, tahmini: x.tahmini, costSource: x.costSource })), [{ usd: 0.4, tahmini: false, costSource: 'gateway' }])
})

test('K4 (1): the new lines pass the private log filter with their numbers and codes', () => {
  assert.deepEqual(privateLogLine({ t: 'sonuc_tahmini', usd: 0.9, tahmini: true, neden: 'query_bitti', olayId: 'e1' }), { t: 'sonuc_tahmini', usd: 0.9, tahmini: true, neden: 'query_bitti', olayId: 'e1' })
  assert.deepEqual(privateLogLine({ t: 'butce_tahmin_yok', model: 'glm-4.6' }), { t: 'butce_tahmin_yok', model: 'glm-4.6' })
  assert.deepEqual(privateLogLine({ t: 'butce_denetim_hata', kaynak: 'gecit', msg: 'some error text', kapali: true }), { t: 'butce_denetim_hata', kaynak: 'gecit', msgLen: 15, kapali: true })
})

// ---------------------------------------------------------------- item 2: a budget check that throws

test('K4 (8): a budget check that throws fails closed (turn cut, gate closed, gateway refused); MCMATE_BUDGET_CHECK_FAIL_OPEN=1 is the old behaviour', async () => {
  const warn = console.warn
  const warned: string[] = []
  console.warn = (m: unknown) => void warned.push(String(m))
  try {
    const dir = tmp()
    const s = new Supervisor(cfg({ logDir: dir }))
    let interrupts = 0
    ;(s as any).q = { interrupt: async () => void interrupts++ }
    ;(s as any).state = 'busy'
    s.turIciButce = () => {
      throw new Error('ledger exploded')
    }
    assert.equal(s.turIciButceDenetimi('gecit', 1), 'ledgerFault', 'the gateway admit check gets a reason and refuses')
    assert.equal(interrupts, 1, 'the running turn is cut')
    assert.deepEqual({ blocked: s.gate.state().blocked, reason: s.gate.state().reason }, { blocked: true, reason: LEDGER_FAULT_REASON })
    // Every later check of the same turn still refuses, without another cut or another warning.
    assert.equal(s.turIciButceDenetimi('gecit', 1.1), 'ledgerFault')
    ;(s as any).handle(ASSISTANT('m1'))
    assert.equal(interrupts, 1)
    assert.equal(warned.filter((w) => /spend limit check failed/.test(w)).length, 1)
    // Even when the log line itself cannot be written the answer stays "closed".
    const s2 = new Supervisor(cfg())
    s2.turIciButce = () => {
      throw new Error('x')
    }
    ;(s2 as any).write = () => {
      throw new Error('disk')
    }
    assert.equal(s2.turIciButceDenetimi('tahmin', 1), 'ledgerFault')
    assert.equal(s2.gate.state().blocked, true)
    delete (s2 as any).write
    await s2.stop()
    await s.stop()
    const l = lines(dir)
    assert.deepEqual(l.filter((x) => x.t === 'butce_denetim_hata').map((x) => ({ kaynak: x.kaynak, kapali: x.kapali })), [{ kaynak: 'gecit', kapali: true }])
    assert.equal(l.filter((x) => x.t === 'butce_tur_kesme').length, 1)

    await withEnv('MCMATE_BUDGET_CHECK_FAIL_OPEN', '1', async () => {
      const o = new Supervisor(cfg())
      let cut = 0
      ;(o as any).q = { interrupt: async () => void cut++ }
      ;(o as any).state = 'busy'
      o.turIciButce = () => {
        throw new Error('x')
      }
      assert.equal(o.turIciButceDenetimi('gecit', 1), null)
      assert.equal(cut, 0)
      assert.equal(o.gate.state().blocked, false)
      await o.stop()
    })
  } finally {
    console.warn = warn
  }
})

// ---------------------------------------------------------------- item 6: no estimate for an unpriced model

test('K4: a model without a list price gets no mid-turn estimate; with a day/month limit configured that is said once per process', async () => {
  const r = openTurn({ calls: 50, dailyUsd: 0.01, model: 'glm-4.6' })
  assert.equal(r.interrupts(), 0, 'behaviour unchanged: no estimate, no cut')
  assert.equal(r.p.pendingUsd, 0)
  const l = await r.end()
  assert.deepEqual(l.filter((x) => x.t === 'butce_tahmin_yok').map((x) => x.model), ['glm-4.6'])
  assert.equal(l.filter((x) => x.t === 'sonuc_tahmini').length, 0)

  // No budget configured (or no policy at all): nothing to warn about. A Claude model: estimated, no warning.
  const dir = tmp()
  const s = new Supervisor(cfg({ logDir: dir }))
  for (let i = 0; i < 5; i++) (s as any).handle(ASSISTANT(`a_${i}`, 'glm-4.6'))
  const dir2 = tmp()
  const s2 = new Supervisor(cfg({ logDir: dir2 }))
  const detach = attachRuntimePolicy(s2, new RuntimePolicy({ onLimit: 'pause', persistTranscripts: true, logLevel: 'normal' }, {}), { onStop: () => {}, env: {} })
  for (let i = 0; i < 5; i++) (s2 as any).handle(ASSISTANT(`b_${i}`, 'glm-4.6'))
  detach()
  await s.stop()
  await s2.stop()
  assert.equal(lines(dir).some((x) => x.t === 'butce_tahmin_yok'), false)
  assert.equal(lines(dir2).some((x) => x.t === 'butce_tahmin_yok'), false)
  const c = openTurn({ calls: 2, dailyUsd: 100 })
  ;(c.s as any).handle(RESULT({ total_cost_usd: 0.01 }))
  assert.equal((await c.end()).some((x) => x.t === 'butce_tahmin_yok'), false)
})

// ---------------------------------------------------------------- item 3: hourly counter file (gate.ts)

const HOUR_AT = new Date(2026, 11, 17, 10, 30, 0) // local time: the counter keys are local
const hourNow = () => HOUR_AT
const p2 = (n: number) => String(n).padStart(2, '0')
const HOUR_KEY = `${HOUR_AT.getFullYear()}-${p2(HOUR_AT.getMonth() + 1)}-${p2(HOUR_AT.getDate())}T${p2(HOUR_AT.getHours())}`
const hourFile = (dir: string) => path.join(dir, `saatlik-${HOUR_KEY.slice(0, 10)}.jsonl`)
function quietWarn<T>(fn: () => T): { out: T; warned: string[] } {
  const warn = console.warn
  const warned: string[] = []
  console.warn = (m: unknown) => void warned.push(String(m))
  try {
    return { out: fn(), warned }
  } finally {
    console.warn = warn
  }
}

test('hourly counter: with strictFlush a killed process restarts with the real count (old cadence: zero)', () => {
  const dir = tmp()
  const a = new HourlyStats(dir, hourNow)
  a.strictFlush = true
  for (let i = 0; i < 7; i++) a.recordApiCall()
  a.record({ durationMs: 1000, apiMs: 500, error: false, usdFark: 0.3 })
  a.recordEstimate(0.2)
  // no flush(), no stop(): the process is "killed" here
  const b = new HourlyStats(dir, hourNow)
  assert.deepEqual({ api: b.currentApiCalls, usd: b.currentUsd, problem: b.loadProblem }, { api: 7, usd: 0.5, problem: undefined })
  const dir2 = tmp()
  const c = new HourlyStats(dir2, hourNow)
  for (let i = 0; i < 7; i++) c.recordApiCall()
  assert.equal(new HourlyStats(dir2, hourNow).currentApiCalls, 0, 'old cadence: nothing on disk yet')
})

test('hourly counter: a row with a negative / non-numeric counter is skipped and reported; unparsable content is reported as corrupt', async () => {
  const row = (o: Record<string, unknown>) => JSON.stringify({ saat: HOUR_KEY, apiCagri: 5, sonuc: 1, sureSn: 1, apiSn: 1, hata: 0, usd: 0.1, ...o })
  const load = (text: string) => {
    const dir = tmp()
    fs.writeFileSync(hourFile(dir), text)
    const r = quietWarn(() => new HourlyStats(dir, hourNow))
    return { api: r.out.currentApiCalls, usd: r.out.currentUsd, problem: r.out.loadProblem, warned: r.warned.length }
  }
  assert.deepEqual(load(row({}) + '\n'), { api: 5, usd: 0.1, problem: undefined, warned: 0 })
  // The simulation's row: -500 calls and a string USD value switched both hourly limits off for the hour.
  assert.deepEqual(load(row({ apiCagri: -500, usd: 'cok' }) + '\n'), { api: 0, usd: 0, problem: 'invalid-counters', warned: 1 })
  for (const bad of [{ usd: 'cok' }, { usd: -1 }, { apiCagri: '7' }, { sonuc: null }, { hata: -2 }, { usage: { input: 'x' } }, { usage: [] }, { danisma: { usd: -3 } }])
    assert.equal(load(row(bad) + '\n').problem, 'invalid-counters', JSON.stringify(bad))
  // Second review: one bad field does not drop the valid counters of the row (the call count used to restart at 0).
  assert.deepEqual(load(row({ usd: null }) + '\n'), { api: 5, usd: 0, problem: 'invalid-counters', warned: 1 })
  assert.deepEqual(load(row({ apiCagri: '7' }) + '\n'), { api: 0, usd: 0.1, problem: 'invalid-counters', warned: 1 })
  assert.deepEqual(load(row({ usage: { input: 'x' } }) + '\n'), { api: 5, usd: 0.1, problem: 'invalid-counters', warned: 1 })
  // A good earlier row of the hour stays loaded when a later one is bad.
  assert.deepEqual(load(row({ apiCagri: 3 }) + '\n' + row({ apiCagri: -1 }) + '\n'), { api: 3, usd: 0.1, problem: 'invalid-counters', warned: 1 })
  // Content that is not the counter format: reported (it used to count from zero without a word).
  assert.deepEqual(load('this is not json\n'), { api: 0, usd: 0, problem: 'corrupt', warned: 1 })
  assert.deepEqual(load('[1,2]\n'), { api: 0, usd: 0, problem: 'corrupt', warned: 1 })
  assert.deepEqual(load(row({ apiCagri: 4 }) + '\n' + `{"saat":"${HOUR_KEY}","apiCagri":39`), { api: 4, usd: 0.1, problem: 'corrupt', warned: 1 }, 'a torn last line of this hour')
  // Not a problem: an empty file, rows of other hours, an old-format row without the call counter.
  assert.equal(load('').problem, undefined)
  assert.equal(load('\n\n').problem, undefined)
  assert.equal(load(JSON.stringify({ saat: '2020-01-01T00', apiCagri: 9 }) + '\n').problem, undefined)
  assert.equal(load(JSON.stringify({ saat: HOUR_KEY, tur: 3 }) + '\n').problem, undefined)
  // Old unchecked load behind the flag.
  await withEnv('MCMATE_HOURLY_LOAD_LEGACY', '1', () => {
    const l = load(row({ apiCagri: -500 }) + '\n')
    assert.deepEqual({ api: l.api, problem: l.problem }, { api: -500, problem: undefined })
  })
})
