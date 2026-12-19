// Görev 7 E2: MCP bekçisi (mcp-watchdog.ts). Sahte SDK durumu ve sahte reconnect; gerçek MCP yok.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { McpBekci, bekciBekleme, baglantiDosyasi, kaliciDurdurmaOku, type SdkMcpDurumu } from '../mcp-watchdog.js'

function kur(o: { sdk?: SdkMcpDurumu; hata?: boolean; kalici?: string | null; env?: NodeJS.ProcessEnv } = {}) {
  const loglar: Record<string, unknown>[] = []
  const s = { sdk: ('sdk' in o ? o.sdk : 'failed') as SdkMcpDurumu, cagri: 0, sdkSoru: 0 }
  const b = new McpBekci(
    {
      sdkDurum: async () => {
        s.sdkSoru++
        return s.sdk
      },
      yenidenBaglan: async () => {
        s.cagri++
        if (o.hata) throw new Error('reconnect failed')
      },
      yaz: (l) => loglar.push(l),
      kaliciDurdurma: () => o.kalici ?? null,
      env: o.env ?? {},
    },
    0,
  )
  return { b, s, loglar }
}
const CEVAPSIZ = { durumUcu: null, sonCevapMs: 1000 }

test('E2: bekleme üstel 30 sn → 5 dk', () => {
  assert.deepEqual([1, 2, 3, 4, 5, 9].map(bekciBekleme), [30_000, 60_000, 120_000, 240_000, 300_000, 300_000])
})

test('E2: durum ucu cevap veriyorsa SDK sorulmaz; eşik altında beklenir', async () => {
  const { b, s } = kur()
  assert.equal((await b.kontrol(100_000, { durumUcu: { connected: true }, sonCevapMs: 100_000 })).eylem, 'saglikli')
  assert.equal((await b.kontrol(110_000, { durumUcu: null, sonCevapMs: 100_000 })).eylem, 'bekle')
  assert.equal(s.sdkSoru, 0)
  assert.equal(s.cagri, 0)
})

test('E2: failed + 30 sn cevapsız → reconnect; geri çekilme ve saatte en çok 3', async () => {
  const { b, s, loglar } = kur({ hata: true })
  const t0 = 60_000
  assert.equal((await b.kontrol(t0, CEVAPSIZ)).eylem, 'yeniden_baglan')
  assert.equal(s.cagri, 1)
  // 30 sn dolmadan tekrar yok
  assert.equal((await b.kontrol(t0 + 10_000, CEVAPSIZ)).eylem, 'bekle')
  assert.equal((await b.kontrol(t0 + 30_000, CEVAPSIZ)).eylem, 'yeniden_baglan')
  // ikinciden sonra 60 sn
  assert.equal((await b.kontrol(t0 + 80_000, CEVAPSIZ)).eylem, 'bekle')
  assert.equal((await b.kontrol(t0 + 90_000, CEVAPSIZ)).eylem, 'yeniden_baglan')
  assert.equal(s.cagri, 3)
  // saatlik sınır
  const k = await b.kontrol(t0 + 30 * 60_000, CEVAPSIZ)
  assert.deepEqual(k, { eylem: 'atla', neden: 'saatlik_sinir' })
  assert.equal(s.cagri, 3)
  // aynı atlama nedeni tekrar loglanmaz
  await b.kontrol(t0 + 31 * 60_000, CEVAPSIZ)
  assert.equal(loglar.filter((l) => l.olay === 'atla').length, 1)
  // bir saat sonra yine denenebilir
  assert.equal((await b.kontrol(t0 + 61 * 60_000, CEVAPSIZ)).eylem, 'yeniden_baglan')
  assert.ok(loglar.every((l) => l.t === 'mcp_bekci'))
  assert.equal(loglar.filter((l) => l.olay === 'hata').length, 4)
})

test('E2: SDK connected/pending ya da sorgu yoksa yeniden bağlanmaz; listede yoksa bağlanır', async () => {
  for (const sdk of ['connected', 'pending', 'disabled', null] as SdkMcpDurumu[]) {
    const { b, s } = kur({ sdk })
    assert.equal((await b.kontrol(60_000, CEVAPSIZ)).eylem, 'bekle', String(sdk))
    assert.equal(s.cagri, 0)
  }
  const { b, s } = kur({ sdk: 'yok' })
  assert.equal((await b.kontrol(60_000, CEVAPSIZ)).eylem, 'yeniden_baglan')
  assert.equal(s.cagri, 1)
})

test('E2: stopped_* görüldüyse ya da baglanti.json kalıcıysa ASLA yeniden bağlanmaz', async () => {
  for (const st of ['stopped_duplicate_login', 'stopped_anticheat', 'stopped_real_server_locked']) {
    const { b, s, loglar } = kur()
    await b.kontrol(1000, { durumUcu: { connected: false, connectionState: st }, sonCevapMs: 1000 })
    const k = await b.kontrol(10 * 60_000, CEVAPSIZ)
    assert.deepEqual(k, { eylem: 'atla', neden: `durdurma:${st}` })
    assert.equal(s.cagri, 0)
    assert.equal(s.sdkSoru, 0)
    assert.equal(loglar[0]?.olay, 'atla')
  }
  const { b, s } = kur({ kalici: 'stopped_banned' })
  assert.deepEqual(await b.kontrol(10 * 60_000, CEVAPSIZ), { eylem: 'atla', neden: 'kalici:stopped_banned' })
  assert.equal(s.cagri, 0)
})

test('E2: sağlığa dönünce ardışık sayaç sıfırlanır; MCMATE_MCP_WATCHDOG=0 kapalı', async () => {
  const { b, s, loglar } = kur()
  await b.kontrol(60_000, CEVAPSIZ)
  await b.kontrol(70_000, { durumUcu: { connected: true, connectionState: 'online' }, sonCevapMs: 70_000 })
  assert.equal(loglar.at(-1)?.olay, 'saglikli')
  // yeni çöküş: geri çekilme baştan (30 sn), son denemeden 30 sn geçti
  assert.equal((await b.kontrol(110_000, { durumUcu: null, sonCevapMs: 70_000 })).eylem, 'yeniden_baglan')
  assert.equal(s.cagri, 2)
  const kapali = kur({ env: { MCMATE_MCP_WATCHDOG: '0' } })
  assert.deepEqual(await kapali.b.kontrol(60_000, CEVAPSIZ), { eylem: 'atla', neden: 'kapali' })
  assert.equal(kapali.s.cagri, 0)
})

test('E2: baglanti.json yolu ve kalıcı durdurma okuma', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-e2-'))
  assert.equal(baglantiDosyasi({ AGENT_DB: 'veri/a.sqlite' }, d), path.join(d, 'veri', 'a.sqlite.baglanti.json'))
  assert.equal(baglantiDosyasi({ MCMATE_STATE_FILE: 'x.json', AGENT_DB: 'a' }, d), path.join(d, 'x.json'))
  assert.equal(baglantiDosyasi({ MCAI_STATE_FILE: 'x.json', AGENT_DB: 'a' }, d), path.join(d, 'x.json'), 'G31: the old name still works')
  assert.equal(baglantiDosyasi({ MCAI_STATE_FILE: 'eski.json', MCMATE_STATE_FILE: 'yeni.json', AGENT_DB: 'a' }, d), path.join(d, 'yeni.json'), 'G31: the new name wins')
  const f = path.join(d, 'b.json')
  assert.equal(kaliciDurdurmaOku(f), null)
  fs.writeFileSync(f, JSON.stringify({ state: 'online', permanent: false }))
  assert.equal(kaliciDurdurmaOku(f), null)
  fs.writeFileSync(f, JSON.stringify({ state: 'stopped_duplicate_login', permanent: true }))
  assert.equal(kaliciDurdurmaOku(f), 'stopped_duplicate_login')
  fs.writeFileSync(f, '{bozuk')
  assert.equal(kaliciDurdurmaOku(f), null)
})
