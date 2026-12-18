// Release fix 26 (Y08, Y13 + A37(1a) + C30, Y19): budgets inside a running turn and for late advisor costs.
// No network, no real model: the supervisor's handle() is fed with fake SDK messages, the advisor caller is a fake.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { Supervisor, buildOptions } from '../supervisor.js'
import { playerMaxTurns, PLAYER_MAX_TURNS_DEFAULT, type SupervisorConfig } from '../supervisor/setup.js'
import { SpendLedger } from '../spend-ledger.js'
import { RuntimePolicy, attachRuntimePolicy } from '../runtime-policy.js'
import { PluginAdvisor } from '../plugin-companion.js'
import { budgetGate } from '../provider/player-gateway.js'

const tmp = (p = 'mcmate-g26-turn-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const NOW = new Date('2026-12-17T10:00:00Z')
const now = () => NOW
const lines = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>))

function cfg(o: { logDir?: string; ayar?: Partial<Ayarlar>; extra?: Partial<SupervisorConfig> } = {}): SupervisorConfig {
  const ayarlar = { ...AYAR, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] }, ...(o.ayar ?? {}) } as Ayarlar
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
function withEnv<T>(name: string, value: string, fn: () => T): T {
  const old = process.env[name]
  process.env[name] = value
  try {
    return fn()
  } finally {
    if (old === undefined) delete process.env[name]
    else process.env[name] = old
  }
}
function fakeSup() {
  const out: Record<string, unknown>[] = []
  const blocks: [number, string][] = []
  return { lines: out, blocks, write: (o: Record<string, unknown>) => void out.push(o), gate: { blockFor: (ms: number, r: string) => void blocks.push([ms, r]) } }
}

// ---------------------------------------------------------------- Y08 + B13(2)

test('Y08: a late advisor cost (danisma_maliyet) closes the gate in the same call, not at the next tick', () => {
  const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', now, env: {} })
  const s = fakeSup()
  const p = new RuntimePolicy({ dailyUsd: 1, onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now }, {})
  const detach = attachRuntimePolicy(s, p, { onStop: () => assert.fail('pause'), tickMs: 3600_000, env: {} })
  assert.equal(s.blocks.length, 0)
  s.write({ t: 'danisma_maliyet', tetik: 'haiku_istegi', usd: 1.2, tahmini: true, neden: 'zaman_asimi' })
  detach()
  assert.equal(s.blocks.length, 1, 'blocked right after the line')
  assert.equal(s.blocks[0]![1], 'günlük bütçe')
  assert.deepEqual(s.lines.map((l) => l.t), ['danisma_maliyet', 'calisma_siniri'])
  assert.equal(s.lines[1]!.neden, 'dailyUsd')
})

// ---------------------------------------------------------------- Y13 (a) maxTurns

test('Y13 (a): the player query has maxTurns (default 200, session.maxTurnsPerQuery, 0 = none); MCMATE_PLAYER_MAX_TURNS=0 is the old behaviour', () => {
  const extra = { botServer: {} as never, hooks: {} }
  assert.equal(PLAYER_MAX_TURNS_DEFAULT, 200)
  assert.equal(buildOptions(cfg(), extra).maxTurns, 200)
  assert.equal(buildOptions(cfg({ ayar: { maxTurnsPerQuery: 5 } }), extra).maxTurns, 5)
  assert.equal(buildOptions(cfg({ ayar: { maxTurnsPerQuery: 0 } }), extra).maxTurns, undefined)
  assert.equal(buildOptions(cfg({ extra: { maxTurnsPerQuery: 3 } }), extra).maxTurns, 3, 'test override wins')
  assert.equal(playerMaxTurns(cfg(), { MCMATE_PLAYER_MAX_TURNS: '0' }), undefined)
  assert.equal(playerMaxTurns(cfg({ ayar: { maxTurnsPerQuery: 5 } }), { MCMATE_PLAYER_MAX_TURNS: '0' }), undefined)
  assert.equal(buildOptions(cfg(), extra).maxBudgetUsd, undefined, 'no cumulative budget on the long-lived player query')
})

test('Y13 (b): error_max_turns is our own ceiling: no gate back-off, no error streak, a tur_siniri line; old behaviour counts it as a failure', async () => {
  const dir = tmp()
  const s = new Supervisor(cfg({ logDir: dir }))
  ;(s as any).handle(RESULT({ subtype: 'error_max_turns', is_error: true, num_turns: 61 }))
  assert.equal(s.gate.errors, 0)
  assert.equal(s.gate.state().blocked, false, 'the next event is handled right away')
  await s.stop()
  const l = lines(dir)
  assert.deepEqual(l.filter((x) => x.t === 'tur_siniri').map((x) => ({ turns: x.turns, sinir: x.sinir })), [{ turns: 61, sinir: PLAYER_MAX_TURNS_DEFAULT }])
  assert.equal(l.filter((x) => x.t === 'bekleme').length, 0)
  assert.equal(l.find((x) => x.t === 'sonuc')?.subtype, 'error_max_turns')
  // A real error still backs off.
  const dir2 = tmp()
  const s2 = new Supervisor(cfg({ logDir: dir2 }))
  ;(s2 as any).handle(RESULT({ subtype: 'error_during_execution', is_error: true }))
  assert.equal(s2.gate.errors, 1)
  await s2.stop()
  // Flag: no ceiling configured by us → the SDK's error_max_turns is an error like before.
  const dir3 = tmp()
  await withEnv('MCMATE_PLAYER_MAX_TURNS', '0', async () => {
    const s3 = new Supervisor(cfg({ logDir: dir3 }))
    ;(s3 as any).handle(RESULT({ subtype: 'error_max_turns', is_error: true }))
    assert.equal(s3.gate.errors, 1)
    await s3.stop()
  })
  assert.equal(lines(dir3).filter((x) => x.t === 'tur_siniri').length, 0)
})

// ---------------------------------------------------------------- Y13 (b/c) mid-turn day/month budget

function runawayTurn(o: { model?: string; calls?: number } = {}) {
  const dir = tmp()
  const s = new Supervisor(cfg({ logDir: dir }))
  const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', now, env: {} })
  const p = new RuntimePolicy({ dailyUsd: 0.01, onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now })
  const detach = attachRuntimePolicy(s, p, { onStop: () => assert.fail('pause'), tickMs: 3600_000 })
  let interrupts = 0
  ;(s as any).q = { interrupt: async () => void interrupts++ }
  // A turn that never sends a result: 50 model calls.
  for (let i = 0; i < (o.calls ?? 50); i++) (s as any).handle(ASSISTANT(`msg_${i}`, o.model))
  return { s, dir, ledger, p, detach, interrupts: () => interrupts }
}

test('Y13 (c): 50 model calls without a result hit budgets.dailyUsd inside the turn: the turn is cut and the gate closes', async () => {
  const r = runawayTurn()
  assert.equal(r.interrupts(), 1, 'cut once')
  assert.equal(r.ledger.today(), 0, 'nothing booked yet: the estimate is pending, not spend')
  assert.ok(r.p.pendingUsd >= 0.01)
  assert.deepEqual({ blocked: r.s.gate.state().blocked, reason: r.s.gate.state().reason }, { blocked: true, reason: 'günlük bütçe' })
  // The interrupted turn's result is not a failure and books the real cost; the estimate ends.
  ;(r.s as any).handle(RESULT({ subtype: 'error_during_execution', is_error: true, total_cost_usd: 0.02 }))
  assert.equal(r.s.gate.errors, 0)
  assert.equal(r.p.pendingUsd, 0)
  assert.equal(r.ledger.today(), 0.02)
  r.detach()
  await r.s.stop()
  const l = lines(r.dir)
  const kesme = l.filter((x) => x.t === 'butce_tur_kesme')
  assert.equal(kesme.length, 1)
  assert.deepEqual({ neden: kesme[0]!.neden, kaynak: kesme[0]!.kaynak, kesildi: kesme[0]!.kesildi }, { neden: 'dailyUsd', kaynak: 'tahmin', kesildi: true })
  assert.ok(l.some((x) => x.t === 'calisma_siniri' && x.neden === 'dailyUsd'))
  assert.equal(l.find((x) => x.t === 'sonuc')?.kasitliKesme, true)
})

test('Y13: MCMATE_BUDGET_MIDTURN=0 is the old behaviour (the running turn is not cut); unpriced foreign model names are not estimated', async () => {
  await withEnv('MCMATE_BUDGET_MIDTURN', '0', async () => {
    const r = runawayTurn()
    assert.equal(r.interrupts(), 0)
    assert.equal(r.s.gate.state().blocked, false)
    r.detach()
    await r.s.stop()
  })
  const h = runawayTurn({ model: 'some-harness-model' })
  assert.equal(h.interrupts(), 0, 'no list price, not a Claude model: no estimate (the result books the real cost)')
  h.detach()
  await h.s.stop()
})

test('Y13: the hourly USD limit also sees the running turn (pending estimate)', async () => {
  const dir = tmp()
  const s = new Supervisor(cfg({ logDir: dir, ayar: { saatlikUsdSiniri: 0.01, saatlikInsanUsdSiniri: 0.012 } as Partial<Ayarlar> }))
  let interrupts = 0
  ;(s as any).q = { interrupt: async () => void interrupts++ }
  for (let i = 0; i < 10; i++) (s as any).handle(ASSISTANT(`m_${i}`))
  assert.equal(interrupts, 1)
  assert.equal(s.gate.state().reason, 'saatlik sınır')
  await s.stop()
  assert.ok(lines(dir).some((x) => x.t === 'saatlik_sinir' && x.turOrtasi === true && x.neden === 'insan_usd'))
})

// ---------------------------------------------------------------- Y13 (c) gateway admission

test('Y13 (c): the player gateway asks the day/month budget before every upstream call, with its un-booked cost', () => {
  const seen: number[] = []
  let refuse = false
  const g = budgetGate(undefined, () => 1_000, { spendCheck: (usd) => (seen.push(usd), refuse ? { message: 'player spend limit reached (dailyUsd)', retryAfterSec: 60 } : null) })
  assert.ok(g, 'the gate exists without an hourly limit')
  assert.deepEqual(g!.admit(), { ok: true })
  g!.record({ costUsd: 0.4 } as never)
  g!.record({ costUsd: 0.1 } as never)
  assert.deepEqual(g!.admit(), { ok: true })
  refuse = true
  assert.deepEqual(g!.admit(), { ok: false, retryAfterSec: 60, message: 'player spend limit reached (dailyUsd)' })
  g!.taken() // the supervisor booked the turn
  g!.admit()
  assert.deepEqual(seen, [0, 0.5, 0.5, 0])
  // A check that throws refuses (fail closed). No check and no hourly limit: no gate (old behaviour).
  const t = budgetGate(undefined, () => 1, { spendCheck: () => { throw new Error('x') } })
  assert.equal(t!.admit().ok, false)
  assert.equal(budgetGate(undefined), undefined)
  assert.equal(budgetGate({ maxCallsPerHour: 1 })!.admit().ok, true)
})

test('Y13 (c): gateway cost reported through the supervisor cuts the running turn at the day limit', async () => {
  const dir = tmp()
  const s = new Supervisor(cfg({ logDir: dir }))
  const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', now, env: {} })
  const detach = attachRuntimePolicy(s, new RuntimePolicy({ monthlyUsd: 2, onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now }), { onStop: () => assert.fail('pause'), tickMs: 3600_000 })
  let interrupts = 0
  ;(s as any).q = { interrupt: async () => void interrupts++ }
  ;(s as any).state = 'busy'
  assert.equal(s.turIciButceDenetimi('gecit', 1.5), null)
  assert.equal(s.turIciButceDenetimi('gecit', 2.5), 'monthlyUsd')
  assert.equal(interrupts, 1)
  assert.equal(s.gate.state().reason, 'aylık bütçe')
  detach()
  await s.stop()
})

// ---------------------------------------------------------------- Y19

const SETTINGS = { enabled: true, budgetPerHour: 6, minIntervalSec: 0, timeoutSec: 0.02, model: 'm', effort: 'medium' as const, maxUsdPerCall: 0.1 }
const answer = (usd: number) => ({ metin: 'no plan', model: 'm', usd, usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }) as never

test('Y19: a consultation that answers after the timeout is still paid for (booked once) and holds a reserve until then', async () => {
  const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', env: {} })
  let calls = 0
  let budget: unknown
  const caller = async (o: { maxBudgetUsd?: number }) => {
    calls++
    budget = o.maxBudgetUsd
    await sleep(60)
    return answer(1.25)
  }
  const adv = new PluginAdvisor({ settings: { ...SETTINGS, maxUsdPerHour: 0.05 }, caller: caller as never, ledger: { ledger, dailyUsd: 1 }, env: {} })
  const r1 = await adv.ask({ question: 'plan a house' })
  assert.equal('code' in r1 && r1.code, 'ADVISOR_TIMEOUT')
  assert.equal(budget, 0.1, 'the call carries maxBudgetUsd')
  // Not settled yet: the reserve already counts against the hourly USD limit.
  assert.equal(ledger.today(), 0)
  assert.equal(adv.usage().reservedUsdThisHour, 0.1)
  assert.equal(adv.refusal()?.code, 'ADVISOR_USD_BUDGET')
  await sleep(120)
  assert.equal(ledger.today(), 1.25, 'the late cost is in the ledger')
  assert.equal(adv.usage().usdThisHour, 1.25)
  assert.equal(adv.usage().reservedUsdThisHour, 0)
  assert.equal(adv.total.usd, 1.25)
  const r2 = await adv.ask({ question: 'plan a farm' })
  assert.equal('code' in r2 && r2.code, 'ADVISOR_USD_BUDGET')
  assert.equal(calls, 1, 'no second provider call')
})

test('Y19: a failed call with partial usage is booked; an in-time answer is booked exactly once; flag restores the old behaviour', async () => {
  const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', env: {} })
  const failing = async () => {
    throw Object.assign(new Error('boom'), { kind: 'other', kullanim: { usd: 0.03 } })
  }
  const adv = new PluginAdvisor({ settings: { ...SETTINGS, timeoutSec: 5 }, caller: failing as never, ledger: { ledger, dailyUsd: 10 }, env: {} })
  const r = await adv.ask({ question: 'plan a house' })
  assert.equal('code' in r && r.code, 'ADVISOR_FAILED')
  assert.equal(ledger.today(), 0.03)
  const ok = new PluginAdvisor({ settings: { ...SETTINGS, timeoutSec: 5 }, caller: (async () => answer(0.07)) as never, ledger: { ledger, dailyUsd: 10 }, env: {} })
  await ok.ask({ question: 'plan a house' })
  await sleep(10)
  assert.equal(Number(ledger.today().toFixed(6)), 0.1, '0.03 + 0.07, not twice')
  assert.equal(ok.total.usd, 0.07)
  // Old behaviour: the late cost is lost and nothing is reserved.
  const l2 = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', env: {} })
  let budget: unknown = 'unset'
  const slow = async (o: { maxBudgetUsd?: number }) => {
    budget = o.maxBudgetUsd
    await sleep(40)
    return answer(1.25)
  }
  const eski = new PluginAdvisor({ settings: SETTINGS, caller: slow as never, ledger: { ledger: l2, dailyUsd: 1 }, env: { MCMATE_PLUGIN_ADVISOR_RESERVE: '0' } })
  await eski.ask({ question: 'plan a house' })
  await sleep(80)
  assert.equal(l2.today(), 0)
  assert.equal(budget, undefined)
  assert.equal(eski.refusal(), null)
})
