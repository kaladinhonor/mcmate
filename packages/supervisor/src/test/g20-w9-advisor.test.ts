// Görev 20 W9: danışman sırası (C27), eklenti danışmanı zaman aşımı (C26), eklenti danışman USD'si gün/ay defterine (B2).
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Danisman, DANISMAN_VARSAYILAN, type CagriSonucu } from '../advisor.js'
import { PluginAdvisor, createPluginAdvisor } from '../plugin-companion.js'
import { SpendLedger } from '../spend-ledger.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const PLAN = JSON.stringify({
  hedef: 'Taş kazma yap',
  gerekce: 'Gerekli.',
  adimlar: [{ beceri: 'crafting.craft_item', params: { item: 'stone_pickaxe' }, neden: 'kazma' }],
  arkadasa: 'Yapıyorum.',
})
const SONUC = (usd: number | null = 0.01): CagriSonucu => ({ metin: PLAN, model: 'm', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, usd })

function kur() {
  const bekleyen: Array<{ kisi: string; birak: () => void }> = []
  const bildirimler: string[] = []
  const loglar: Record<string, any>[] = []
  const d = new Danisman({
    ayar: { ...DANISMAN_VARSAYILAN, acik: true, saatlikEnCok: 30, aralikSn: 0 },
    yaz: (x) => loglar.push(x),
    ilet: () => {},
    bildir: (m) => bildirimler.push(m),
    cagirici: (g) =>
      new Promise<CagriSonucu>((r) => {
        const kisi = /kisi[^\n]*?(Alice|Bob|Carol|Dave|Eve)/.exec(g.istem)?.[1] ?? /(Alice|Bob|Carol|Dave|Eve)/.exec(g.istem)?.[1] ?? '?'
        bekleyen.push({ kisi, birak: () => r(SONUC()) })
      }),
  })
  const iste = (kisi: string) => d.tetikle('karmasik_istek', `${kisi} istedi`, { metin: `${kisi} için ev planı yap`, kisi })
  return { d, iste, bekleyen, bildirimler, loglar }
}

async function bitir(k: ReturnType<typeof kur>, i: number) {
  k.bekleyen[i]!.birak()
  for (let n = 0; n < 50 && k.bekleyen.length <= i + 1; n++) await sleep(5)
}

test('C27: danışman sırası FIFO; üst üste gelen arkadaş istekleri düşmez (A, B, C → sırayla B ve C danışılır)', async () => {
  const k = kur()
  assert.equal(k.iste('Alice').karar, 'cagrildi')
  assert.equal(k.iste('Bob').karar, 'sirada')
  assert.equal(k.iste('Carol').karar, 'sirada')
  await bitir(k, 0)
  assert.equal(k.bekleyen[1]?.kisi, 'Bob', 'ikinci danışma Bob')
  await bitir(k, 1)
  assert.equal(k.bekleyen[2]?.kisi, 'Carol', 'üçüncü danışma Carol')
  k.bekleyen[2]!.birak()
})

test('C27: sıra dolunca ya da yeniden tetikleme reddedilince istek sahibine (oyuncu modele) not gider; MCMATE_ADVISOR_QUEUE_SIZE=1 eski tek yer', async () => {
  const k = kur()
  k.iste('Alice')
  for (const p of ['Bob', 'Carol', 'Dave', 'Eve']) k.iste(p)
  assert.equal(k.bildirimler.length, 1, 'sıra (3) taştı: en eski (Bob) için not')
  assert.match(k.bildirimler[0]!, /Bob/)
  // bütçe: sıradakiler yeniden tetiklenirken reddedilirse not
  ;(k.d as any).ayar.saatlikEnCok = 1
  await bitir(k, 0)
  await sleep(10)
  assert.ok(k.bildirimler.length >= 2, 'bütçe reddinde not')
  process.env.MCMATE_ADVISOR_QUEUE_SIZE = '1'
  try {
    const k2 = kur()
    k2.iste('Alice')
    k2.iste('Bob')
    k2.iste('Carol')
    await bitir(k2, 0)
    assert.equal(k2.bekleyen[1]?.kisi, 'Carol', 'eski: tek yer, son gelen')
    k2.bekleyen[1]!.birak()
  } finally {
    delete process.env.MCMATE_ADVISOR_QUEUE_SIZE
  }
})

test('C26: eklenti danışmanında zaman aşımı beklemeyi gerçekten bitirir; çağırıcı sinyali yok saysa da ikinci istek BUSY almaz', async () => {
  const a = new PluginAdvisor({
    settings: { enabled: true, budgetPerHour: 10, minIntervalSec: 0, timeoutSec: 0.02, maxUsdPerCall: 0, model: 'm', effort: 'low' },
    caller: () => new Promise<CagriSonucu>(() => {}),
  })
  const t0 = Date.now()
  const r = await Promise.race([a.ask({ question: 'ev planı' }), sleep(800).then(() => null)])
  assert.ok(r, 'ask asılı kalmadı')
  assert.equal(r!.ok, false)
  assert.equal((r as any).code, 'ADVISOR_TIMEOUT')
  assert.ok(Date.now() - t0 < 500)
  const r2 = await Promise.race([a.ask({ question: 'ikinci' }), sleep(800).then(() => null)])
  assert.notEqual((r2 as any)?.code, 'ADVISOR_BUSY')
})

test('B2: eklenti danışmanının USD’si budgets.dailyUsd/monthlyUsd için gün/ay defterine yazılır; gün sınırı dolunca danışma reddedilir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-w9-ledger-'))
  const file = path.join(dir, 'spend-ledger.json')
  const a = createPluginAdvisor(
    { advisor: { enabled: true, minIntervalSec: 0 }, roles: { advisor: { provider: 'fake', model: 'm' } }, budgets: { dailyUsd: 0.5 } } as any,
    { caller: async () => SONUC(0.3), ledgerFile: file, env: {} } as any,
  )
  const r = await a.ask({ question: 'ev planı' })
  assert.equal(r.ok, true)
  assert.ok(Math.abs(new SpendLedger(file).today() - 0.3) < 1e-9)
  await a.ask({ question: 'ikinci' })
  const r3 = await a.ask({ question: 'üçüncü' })
  assert.equal(r3.ok, false)
  assert.equal((r3 as any).code, 'ADVISOR_USD_BUDGET')
})
