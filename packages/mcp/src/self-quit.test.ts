import test from 'node:test'
import assert from 'node:assert/strict'
import { DEFAULT_SELF_QUIT_OPTIONS, SELF_QUIT_STATE, selfQuitDecision, selfQuitFriendText, selfQuitOptionsFromEnv } from './self-quit.js'
import { SetbackStormDetector, type SetbackStormInfo } from './setback-storm.js'
import { isPermanentStop } from './kick-policy.js'

const storm = (extra: Partial<SetbackStormInfo> = {}): SetbackStormInfo => ({ rule: 'burst', count: 5, windowMs: 1000, spanMs: 800, holdMs: 1500, repeat: 1, recent: [], meanDist: 0.05, maxDist: 0.08, ...extra })

test('kendi cikis: tek firtina (kucuk patlama) cikmaz, kritik firtina cikar', () => {
  const o = DEFAULT_SELF_QUIT_OPTIONS
  assert.deepEqual(selfQuitDecision({ storm: storm(), recentCorrections: 5 }, o), { quit: false })
  assert.deepEqual(selfQuitDecision({ storm: storm({ repeat: 2 }), recentCorrections: 13 }, o), { quit: false }, '30 sn icinde ikinci ama 5 sn disinda: kritik degil')
  const d = selfQuitDecision({ storm: storm({ budget: 'critical', repeat: 2 }), recentCorrections: 10 }, o)
  assert.equal(d.quit, true)
  assert.equal(d.quit && d.reason, 'kritik_firtina')
})

test('kendi cikis: VL butcesi 300 sn icinde 100 geri cekme, firtinasiz da', () => {
  const o = DEFAULT_SELF_QUIT_OPTIONS
  assert.deepEqual(selfQuitDecision({ recentCorrections: 99 }, o), { quit: false })
  const d = selfQuitDecision({ recentCorrections: 100 }, o)
  assert.equal(d.quit && d.reason, 'vl_butcesi')
  assert.ok(o.budgetCorrections < 150, 'esik Grim kick sinirinin (150) altinda')
})

test('kendi cikis: kapali ve yalniz-butce bayraklari', () => {
  const kapali = selfQuitOptionsFromEnv({ MCMATE_SELF_QUIT: '0' })
  assert.deepEqual(selfQuitDecision({ storm: storm({ budget: 'critical' }), recentCorrections: 500 }, kapali), { quit: false })
  const butce = selfQuitOptionsFromEnv({ MCMATE_SELF_QUIT_CRITICAL: '0' })
  assert.deepEqual(selfQuitDecision({ storm: storm({ budget: 'critical' }), recentCorrections: 10 }, butce), { quit: false })
})

test('kendi cikis: ortam esikleri sinirli (150 ve ustu kabul edilmez)', () => {
  assert.equal(selfQuitOptionsFromEnv({ MCMATE_SELF_QUIT_BUDGET: '60' }).budgetCorrections, 60)
  assert.equal(selfQuitOptionsFromEnv({ MCMATE_SELF_QUIT_BUDGET: '150' }).budgetCorrections, 100)
  assert.equal(selfQuitOptionsFromEnv({ MCMATE_SELF_QUIT_BUDGET: 'x' }).budgetCorrections, 100)
  assert.equal(selfQuitOptionsFromEnv({ MCMATE_SELF_QUIT_WINDOW_SEC: '120' }).budgetWindowMs, 120_000)
  assert.equal(selfQuitOptionsFromEnv({}).maxWaitSec, 15)
})

test('kendi cikis: durum kalici, arkadas metni kisa ve koordinatsiz', () => {
  assert.equal(SELF_QUIT_STATE, 'stopped_selfquit')
  assert.ok(isPermanentStop(SELF_QUIT_STATE))
  for (const r of ['kritik_firtina', 'vl_butcesi'] as const) {
    for (const owner of ['Owner', '']) {
      const t = selfQuitFriendText(r, owner)
      assert.ok(t.length < 140, t)
      assert.doesNotMatch(t, /\d/)
      assert.doesNotMatch(t, /\(/, 'game-events parantezden sonrasini kesiyor')
      assert.match(t, owner ? /Owner bakmalı\.$/ : /sahibim bakmalı\.$/)
    }
  }
})

test('dedektor: recentCorrections tutma sirasindakileri sayar, muafiyet ve buyuk isinlanmayi saymaz, pencere kayar', () => {
  let now = 1_000_000
  const d = new SetbackStormDetector({}, () => now)
  d.noteGrace(1000)
  d.record({ dist: 0.05 }) // muafiyet
  now += 2000
  d.record({ dist: 20 }) // isinlanma
  assert.equal(d.recentCorrections(300_000), 0)
  for (let i = 0; i < 5; i++) { now += 100; d.record({ dist: 0.05 }) } // firtina -> tutma
  assert.ok(d.holding())
  now += 100; assert.deepEqual(d.record({ dist: 0.05 }), { counted: false, reason: 'holding' })
  assert.equal(d.recentCorrections(300_000), 6)
  now += 301_000
  assert.equal(d.recentCorrections(300_000), 0)
  now += 100; d.record({ dist: 0.05 })
  assert.equal(d.recentCorrections(300_000), 1)
})

test('dedektor + karar: yavas seri (firtina esiginin altinda) 300 sn icinde butceyi doldurunca cikar', () => {
  let now = 5_000_000
  const d = new SetbackStormDetector({}, () => now)
  const o = DEFAULT_SELF_QUIT_OPTIONS
  let quitAt = -1
  // 2,5 sn'de bir geri cekme: 1 sn'de 5 ya da 5 sn'de 8 kuralina hic ulasmaz.
  for (let i = 0; i < 140 && quitAt < 0; i++) {
    now += 2500
    const out = d.record({ dist: 0.03 })
    assert.equal(out.counted && 'storm' in out && out.storm !== undefined, false)
    const k = selfQuitDecision({ recentCorrections: d.recentCorrections(o.budgetWindowMs) }, o)
    if (k.quit) quitAt = i + 1
  }
  assert.equal(quitAt, 100)
})
