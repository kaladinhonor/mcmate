// Görev 18: plugin-mode advisor (ask_advisor via the hub) and idle nudge, with the fake provider.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { saglayiciCagirici } from '../advisor/prompt.js'
import { FakeProvider } from '../provider/fake.js'
import { IdleNudger, PluginAdvisor, createPluginAdvisor, nudgeSettings, resolvePluginAdvisor, type PluginState } from '../plugin-companion.js'
import { durtuIpucu } from '../status.js'

const PLAN = JSON.stringify({ hedef: 'odun ve kazma', gerekce: 'kazma yok', adimlar: [{ beceri: 'resource.harvest_connected_tree', parametre: {}, basari: '8 log' }, { beceri: 'danisman_iste', parametre: {} }], birakma: ['gece'] })
const SETTINGS = { enabled: true, budgetPerHour: 2, minIntervalSec: 0, timeoutSec: 5, model: 'fake-advisor', effort: 'medium' as const }

test('resolvePluginAdvisor: roles.advisor, then roles.player; auto model needs claude-agent', () => {
  const providers = { oc: { kind: 'custom' as const, adapter: 'openai-compatible' as const, baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: 'X_KEY' } }
  const a = resolvePluginAdvisor({ roles: { advisor: { provider: 'oc', model: 'm1' } }, providers, advisor: { budgetPerHour: 3, maxUsdPerHour: 0.5 } }, {})
  assert.equal(a.problem, undefined)
  assert.equal(a.provider?.id, 'oc')
  assert.equal(a.settings.model, 'm1')
  assert.equal(a.settings.budgetPerHour, 3)
  assert.equal(a.settings.maxUsdPerHour, 0.5)
  const p = resolvePluginAdvisor({ roles: { player: { provider: 'oc', model: 'p1' } }, providers }, {})
  assert.equal(p.settings.model, 'p1')
  assert.match(resolvePluginAdvisor({ roles: { advisor: { provider: 'oc' } }, providers }, {}).problem ?? '', /concrete model/)
  assert.match(resolvePluginAdvisor({}, {}).problem ?? '', /not set/)
  assert.match(resolvePluginAdvisor({ roles: { advisor: { provider: 'nope', model: 'x' } } }, {}).problem ?? '', /not defined/)
  assert.equal(resolvePluginAdvisor({ roles: { advisor: { provider: 'oc', model: 'm' } }, providers }, { MCMATE_ADVISOR: '0' }).settings.enabled, false)
})

test('PluginAdvisor: plan from the fake provider, sanitised, cost counted; call budget -> ADVISOR_BUDGET', async () => {
  const fake = new FakeProvider({ script: [{ text: PLAN, costUsd: 0.01 }, { text: PLAN, costUsd: 0.02 }] })
  let t = 1_000_000
  const adv = new PluginAdvisor({ settings: SETTINGS, caller: saglayiciCagirici(fake), now: () => t })
  const r = await adv.ask({ question: 'build a house at 100, 64, -200', from: 'OwnerMc', state: { connected: true, activity: 'idle', health: 20, food: 18 }, events: ['friend joined'] })
  assert.equal(r.ok, true)
  if (!r.ok) return
  assert.equal(r.plan.adimlar.length, 1, 'danisman_iste is dropped by the sanitiser')
  assert.equal(r.dropped > 0, true)
  assert.equal(r.usd, 0.01)
  assert.match(r.text, /resource\.harvest_connected_tree/)
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0]!.model, 'fake-advisor')
  assert.doesNotMatch(String(fake.calls[0]!.prompt), /-200/, 'coordinates are removed from the prompt')
  assert.match(String(fake.calls[0]!.prompt), /OwnerMc/)
  t += 1000
  assert.equal((await adv.ask({ question: 'next?' })).ok, true)
  t += 1000
  const over = await adv.ask({ question: 'again' })
  assert.equal(over.ok, false)
  if (!over.ok) {
    assert.equal(over.code, 'ADVISOR_BUDGET')
    assert.ok((over.retryAfterSec ?? 0) > 3500)
  }
  const u = adv.usage()
  assert.equal(u.callsThisHour, 2)
  assert.equal(u.usdThisHour, 0.03)
  assert.equal(u.total.refused, 1)
  t += 3_600_000
  assert.equal(adv.usage().callsThisHour, 0, 'rolling hour')
})

test('PluginAdvisor: USD budget, min interval, busy, no plan, provider error, off, no provider', async () => {
  let t = 5_000_000
  const fake = new FakeProvider({ script: [{ text: PLAN, costUsd: 0.3 }, { text: PLAN, costUsd: 0.3 }] })
  const adv = new PluginAdvisor({ settings: { ...SETTINGS, budgetPerHour: 10, maxUsdPerHour: 0.5, minIntervalSec: 60 }, caller: saglayiciCagirici(fake), now: () => t })
  assert.equal((await adv.ask({ question: 'q1' })).ok, true)
  t += 10_000
  const soon = await adv.ask({ question: 'q2' })
  assert.equal(soon.ok === false && soon.code, 'ADVISOR_TOO_SOON')
  t += 60_000
  assert.equal((await adv.ask({ question: 'q2 later' })).ok, true)
  t += 60_000
  const usd = await adv.ask({ question: 'q3' })
  assert.equal(usd.ok === false && usd.code, 'ADVISOR_USD_BUDGET')

  const fake2 = new FakeProvider({ script: [{ text: 'no json here' }, { error: { kind: 'rate_limit' } }, { text: PLAN, delayMs: 200 }] })
  const adv2 = new PluginAdvisor({ settings: SETTINGS, caller: saglayiciCagirici(fake2), now: () => t })
  const np = await adv2.ask({ question: 'x' })
  assert.equal(np.ok === false && np.code, 'ADVISOR_NO_PLAN')
  const fail = await adv2.ask({ question: 'y' })
  assert.equal(fail.ok === false && fail.code, 'ADVISOR_FAILED')
  if (!fail.ok) assert.match(fail.message, /rate_limit/)
  const over = await adv2.ask({ question: 'z' })
  assert.equal(over.ok === false && over.code, 'ADVISOR_BUDGET', 'failed calls count against the budget too')
  const adv3 = new PluginAdvisor({ settings: { ...SETTINGS, budgetPerHour: 5 }, caller: saglayiciCagirici(fake2), now: () => t })
  const p1 = adv3.ask({ question: 'slow' })
  const busy = await adv3.ask({ question: 'parallel' })
  assert.equal(busy.ok === false && busy.code, 'ADVISOR_BUSY')
  assert.equal((await p1).ok, true)

  const off = new PluginAdvisor({ settings: { ...SETTINGS, enabled: false }, caller: saglayiciCagirici(fake2) })
  assert.equal((await off.ask({ question: 'q' })).ok === false, true)
  const none = createPluginAdvisor({}, { env: {} })
  const r = await none.ask({ question: 'q' })
  assert.equal(r.ok === false && r.code, 'ADVISOR_NO_PROVIDER')
  assert.match(none.usage().problem ?? '', /not set/)
})

test('PluginAdvisor: timeout', async () => {
  const fake = new FakeProvider({ script: [{ text: PLAN, delayMs: 10_000 }] })
  const adv = new PluginAdvisor({ settings: { ...SETTINGS, timeoutSec: 0.05 }, caller: saglayiciCagirici(fake) })
  const r = await adv.ask({ question: 'q' })
  assert.equal(r.ok === false && r.code, 'ADVISOR_TIMEOUT')
})

test('createPluginAdvisor builds the configured adapter (fake id) through the registry', async () => {
  const adv = createPluginAdvisor({ roles: { advisor: { provider: 'fake', model: 'x' } } }, { env: {} })
  assert.equal(adv.usage().problem, null)
  // The registry's fake adapter has an empty script: a real call fails cleanly.
  const r = await adv.ask({ question: 'q' })
  assert.equal(r.ok === false && r.code, 'ADVISOR_FAILED')
})

const IDLE: PluginState = { connected: true, activity: 'idle', health: 20, food: 20, inventorySummary: [{ name: 'oak_log', count: 3 }], queuePending: 0, stopped: null, actionBlock: null, lastBusyAt: 0, lastActionAt: 0 }

test('IdleNudger: blocks (off, unknown, not connected, job, queue, stopped, budget) and the doubling wait', () => {
  let t = 100_000
  const n = new IdleNudger({ enabled: true, idleSec: 20, goals: ['build a base'], language: 'en' }, () => t)
  assert.equal(n.check(null), null)
  assert.equal(n.lastBlock, 'mcp_yok')
  assert.equal(n.check({ ...IDLE, connected: false }), null)
  assert.equal(n.lastBlock, 'bagli_degil')
  assert.equal(n.check({ ...IDLE, activity: 'resource.mine_block' }), null)
  assert.equal(n.lastBlock, 'is_suruyor')
  assert.equal(n.check({ ...IDLE, queuePending: 2 }), null)
  assert.equal(n.lastBlock, 'kuyruk')
  assert.equal(n.check({ ...IDLE, stopped: 'friend' }), null)
  assert.equal(n.lastBlock, 'durduruldu')
  assert.equal(n.check({ ...IDLE, actionBlock: 'PLUGIN_ACTION_BUDGET' }), null)
  assert.equal(n.lastBlock, 'butce')
  assert.equal(n.check(IDLE, t - 60_000), null, 'stale state')
  assert.equal(n.check({ ...IDLE, lastBusyAt: t - 5_000 }), null, 'busy 5 s ago: not idle long enough')
  const first = n.check({ ...IDLE, lastBusyAt: t - 25_000 })
  assert.ok(first)
  assert.equal(first!.n, 1)
  assert.match(first!.text, /Idle: nobody needs you/)
  assert.match(first!.text, /Priority hint: no pickaxe; craft/)
  assert.match(first!.text, /Goals: 1\. build a base/)
  // No action after the nudge: the next wait doubles (40 s), then 80 s.
  t += 25_000
  assert.equal(n.check(IDLE), null)
  t += 20_000
  const second = n.check(IDLE)
  assert.ok(second)
  assert.equal(second!.series, 1)
  t += 40_000
  assert.equal(n.check(IDLE), null)
  t += 41_000
  const third = n.check(IDLE)
  assert.equal(third!.series, 2)
  assert.match(third!.text, /no game action after the last 2 nudges/)
  // An action resets the series.
  t += 5_000
  assert.equal(n.check({ ...IDLE, lastActionAt: t, lastBusyAt: t }), null)
  t += 21_000
  const reset = n.check({ ...IDLE, lastActionAt: t - 21_000, lastBusyAt: t - 21_000 })
  assert.ok(reset)
  assert.equal(reset!.series, 0)
  assert.equal(new IdleNudger({ enabled: false, idleSec: 20, goals: [], language: 'en' }).check(IDLE), null)
})

test('nudgeSettings: autonomy.enabled/idleSec/goals; MCMATE_PLUGIN_IDLE_NUDGE=0 turns it off', () => {
  const s = nudgeSettings({ autonomy: { enabled: true, idleSec: 2, goals: ['a', ''] }, language: 'tr' }, {})
  assert.deepEqual(s, { enabled: true, idleSec: 5, goals: ['a'], language: 'tr' })
  assert.equal(nudgeSettings({ autonomy: { enabled: true } }, { MCMATE_PLUGIN_IDLE_NUDGE: '0' }).enabled, false)
  assert.equal(nudgeSettings({}, {}).enabled, false)
})

test('durtuIpucu: Turkish default unchanged, English variant', () => {
  const d = { connected: true, activity: 'idle', inventorySummary: [] }
  assert.equal(durtuIpucu(d), 'Öncelik ipucu: kazma yok; önce odun topla.')
  assert.equal(durtuIpucu(d, 'en'), 'Priority hint: no pickaxe; gather wood first.')
  assert.equal(durtuIpucu({ ...d, advice: ['eat'] }, 'en'), 'Priority hint (MCP): eat')
})
