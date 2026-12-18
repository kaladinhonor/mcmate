// Görev 7 E6: istek defteri (request-ledger.ts). Sahte iki arkadaş isteği + sahte durum ucu; gerçek model/MCP yok.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { IstekDefteri, kisaMetin, sureMetni } from '../request-ledger.js'

const IS = (skillId: string, id = 'j1') => ({ connected: true, activity: `job:${skillId}`, job: { id, skillId, state: 'running' } })
const BOS = { connected: true, activity: 'idle', job: null }

test('E6: kısa metin koordinatsız, tek satır, ≤60; süre metni', () => {
  assert.equal(kisaMetin('120 64 -30 noktasına git'), '… noktasına git')
  assert.equal(kisaMetin('x: 12, -40 civarı\nodun'), 'x: … civarı odun')
  assert.equal(kisaMetin('a'.repeat(100)).length, 60)
  assert.equal(sureMetni(42_000), '42 sn')
  assert.equal(sureMetni(150_000), '3 dk')
})

test('E6: başka arkadaşın işi sürerken yeni istek → ek + istek_cakisma; aynı kişide ek yok', () => {
  const loglar: Record<string, unknown>[] = []
  const d = new IstekDefteri({ env: {}, yaz: (l) => loglar.push(l) })
  const t0 = 1_000_000
  assert.equal(d.istek('Bobby', 'odun getir', t0), undefined)
  d.isDurumu(IS('resource.harvest_connected_tree'), t0 + 5_000)
  assert.deepEqual(d.durum().is, { etiket: 'resource.harvest_connected_tree', sahip: 'Bobby' })
  assert.equal(d.istek('bobby', 'bir de taş', t0 + 30_000), undefined) // kendi işi
  const ek = d.istek('Owner', 'gel buraya', t0 + 125_000)
  assert.equal(ek, "[açık istek / süren iş: Bobby «odun getir», 2 dk önce; iş: resource.harvest_connected_tree, 2 dk'dır]")
  assert.equal(loglar.length, 1)
  assert.equal(loglar[0]!.t, 'istek_cakisma')
  assert.equal(loglar[0]!.onceki, 'Bobby')
  assert.ok(!/\d+\s*,\s*-?\d+/.test(ek!))
})

test('E6: iş bitince / iptalde kapanır; yeni iş yeni isteğe bağlanır; refleks ve cevapsız durum işi bozmaz', () => {
  const d = new IstekDefteri({ env: {} })
  const t0 = 0
  d.istek('Bobby', 'odun getir', t0)
  d.isDurumu(IS('resource.harvest_connected_tree'), t0 + 1000)
  d.isDurumu({ connected: true, activity: 'reflex' }, t0 + 2000)
  d.isDurumu(null, t0 + 3000)
  assert.equal(d.durum().is?.sahip, 'Bobby')
  d.isDurumu(BOS, t0 + 60_000) // bitti
  assert.equal(d.durum().is, undefined)
  assert.equal(d.istek('Owner', 'gel', t0 + 61_000), undefined)
  // Owner'ın isteğiyle yeni iş başlar → Owner'a bağlanır; sonra Bobby isterse Owner eki
  d.isDurumu(IS('movement.follow', 'j2'), t0 + 62_000)
  assert.equal(d.durum().is?.sahip, 'Owner')
  assert.match(d.istek('Bobby', 'dur bekle', t0 + 70_000)!, /Owner «gel»/)
  // iş değişti (Bobby için yeni iş) → sahip Bobby
  d.isDurumu(IS('resource.mine', 'j3'), t0 + 75_000)
  assert.equal(d.durum().is?.sahip, 'Bobby')
  // iptal
  d.kapat()
  assert.equal(d.durum().is, undefined)
  assert.equal(d.istek('Owner', 'x', t0 + 80_000), undefined)
})

test('E6: 10 dk pencereden eski istek işe bağlanmaz (otonom iş); kapalıyken ek yok', () => {
  const d = new IstekDefteri({ env: {} })
  d.istek('Bobby', 'odun getir', 0)
  d.isDurumu(IS('resource.mine'), 11 * 60_000)
  assert.equal(d.durum().is?.sahip, undefined)
  assert.equal(d.istek('Owner', 'gel', 11 * 60_000 + 1000), undefined)
  const k = new IstekDefteri({ env: { MCMATE_REQUEST_LEDGER: '0' } })
  k.istek('Bobby', 'odun', 0)
  k.isDurumu(IS('resource.mine'), 1000)
  assert.equal(k.istek('Owner', 'gel', 2000), undefined)
})
