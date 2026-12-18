// Görev 21 EK 2: botun kişisel API anahtarı için bütçe. Danışman VE araştırma harcaması gün/ay defterine yazılır
// (runtime-policy observe → spend-ledger), başarısız (maliyeti bilinen) danışma da sayılır; doctor'ın okuduğu
// spendSummary kalan aylık bütçeyi verir. Gerçek model/MCP/Discord yok: danışman çağırıcısı sahte.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { Supervisor, type SupervisorConfig } from '../supervisor.js'
import type { Cagirici } from '../advisor.js'
import { RuntimePolicy, attachRuntimePolicy } from '../runtime-policy.js'
import { SpendLedger, spendSummary } from '../spend-ledger.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const PLAN = JSON.stringify({
  hedef: 'Demir bul',
  gerekce: 'arkadaş istedi',
  adimlar: [{ beceri: 'resource.harvest_connected_tree', basari: '8 kütük' }],
  birakma: ['ilerleme yoksa bırak'],
})

function kur(cagirici: Cagirici) {
  const ayarlar = {
    ...AYAR,
    sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 500 },
    otonom: { acik: false, boslukSn: 20, hedefler: [] },
    danisman: { ...(AYAR.danisman ?? {}), acik: true, saatlikEnCok: 20, aralikSn: 0 },
  } as Ayarlar
  const cfg: SupervisorConfig = { ayarlar, mcp: null, logDir: tmp('mcai-g21-'), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, hizliIsPencereMs: 0, indirmeKoku: tmp('mcai-g21-ind-'), danismanCagirici: cagirici }
  return new Supervisor(cfg)
}

test('G21 EK 2: danışman + araştırma + başarısız danışma USD’si deftere advisor olarak yazılır; oyuncu sonucu player', async () => {
  const file = path.join(tmp('mcai-g21-l-'), 'spend-ledger.json')
  const now = new Date('2026-12-17T12:00:00Z')
  const ledger = new SpendLedger(file, { tz: 'UTC', now: () => now })
  let n = 0
  const cagirici: Cagirici = async (g) => {
    n++
    if (n === 3) throw Object.assign(new Error('boom'), { kullanim: { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, usd: 0.05 } })
    return { metin: PLAN, model: 'claude-sonnet-5-5', usage: { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 }, usd: g.arastirma ? 0.4 : 0.1 }
  }
  const s = kur(cagirici)
  attachRuntimePolicy(s, new RuntimePolicy({ monthlyUsd: 450, dailyUsd: 25, onLimit: 'stop', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now: () => now }), { onStop: () => {}, tickMs: 3600_000 })()

  // 1) hızlı danışma (0.1), 2) araştırmalı danışma (0.4), 3) başarısız ama maliyeti bilinen danışma (0.05)
  await s.danisman.tetikle('haiku_istegi', 'hızlı', undefined, {}).is
  const r2 = s.danisman.tetikle('haiku_istegi', 'araştır', undefined, { arastirma: true })
  assert.equal(r2.arastirma, true, 'araştırma yolu seçildi')
  await r2.is
  await s.danisman.tetikle('haiku_istegi', 'hata', undefined, {}).is
  // Oyuncu turu sonucu (turns.ts 'sonuc' satırı) da aynı yoldan sayılır.
  s.write({ t: 'sonuc', subtype: 'success', usdFark: 0.02 })

  const m = ledger.monthBreakdown(now)
  assert.equal(n, 3)
  assert.ok(Math.abs(m.advisor - 0.55) < 1e-9, `advisor ${m.advisor}`)
  assert.ok(Math.abs(m.player - 0.02) < 1e-9, `player ${m.player}`)
  assert.ok(Math.abs(ledger.today(now) - 0.57) < 1e-9)
  await s.stop()
})

test('G21 EK 2: spendSummary kalan aylık bütçeyi verir, dosyaya yazmaz; dosya yoksa sıfır', () => {
  const dir = tmp('mcai-g21-s-')
  const file = path.join(dir, 'spend-ledger.json')
  const bos = spendSummary(file, { tz: 'UTC', at: new Date('2026-12-17T10:00:00Z'), monthlyUsd: 450, dailyUsd: 25 })
  assert.deepEqual({ spent: bos.spent, left: bos.left, exists: bos.exists, month: bos.month }, { spent: 0, left: 450, exists: false, month: '2026-12' })
  assert.equal(fs.existsSync(file), false, 'okuma dosya oluşturmaz')
  const l = new SpendLedger(file, { tz: 'UTC' })
  l.add('player', 100, new Date('2026-12-02T10:00:00Z'))
  l.add('advisor', 20.5, new Date('2026-12-16T10:00:00Z'))
  l.add('advisor', 3, new Date('2026-12-17T09:00:00Z'))
  l.add('player', 999, new Date('2026-11-30T10:00:00Z')) // geçen ay sayılmaz
  const s = spendSummary(file, { tz: 'UTC', at: new Date('2026-12-17T10:00:00Z'), monthlyUsd: 450, dailyUsd: 25 })
  assert.equal(s.spent, 123.5)
  assert.equal(s.player, 100)
  assert.equal(s.advisor, 23.5)
  assert.equal(s.left, 326.5)
  assert.equal(s.today, 3)
  assert.equal(s.dailyUsd, 25)
  const asim = spendSummary(file, { tz: 'UTC', at: new Date('2026-12-17T10:00:00Z'), monthlyUsd: 100 })
  assert.equal(asim.left, 0, 'eksiye düşmez')
  assert.equal(spendSummary(file, { tz: 'UTC', at: new Date('2026-12-17T10:00:00Z') }).left, null, 'sınır yoksa null')
})
