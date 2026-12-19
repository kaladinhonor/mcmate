// Görev 7 Aşama 2b I1: E1/E2/E3/E6 süpervizör bağlaması + setback_storm olayı. Gerçek model/MCP/sunucu yok.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import type { AddressInfo } from 'node:net'
import { loadAyarlar, BOT_DIR, type Ayarlar } from '../config.js'
import { parseEvent } from '../event-queue.js'
import { loadKisiler } from '../people.js'
import { Supervisor, mcpEnv } from '../supervisor.js'
import { VARSAYILAN_TABLO, loadTablo } from '../notifications.js'
import { clearHumanRequests, decide } from '../permissions.js'
import { HourlyStats } from '../gate.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const satirlar = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))

function sup(env: Record<string, string>, logDir = tmp('mcai-i1-')) {
  const ayarlar = { ...AYAR, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  return new Supervisor({
    ayarlar,
    mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env } },
    logDir,
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
  })
}

/** Yalnız 127.0.0.1'de dinleyen sahte durum ucu; /safe-quit isteklerini kaydeder. */
async function sahteUc(cevap: (req: http.IncomingMessage) => { kod: number; govde?: unknown }) {
  const gelen: { yol: string; anahtar: string | undefined; govde: string; an: number }[] = []
  const srv = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => {
      gelen.push({ yol: req.url ?? '', anahtar: req.headers['x-mcmate-cancel-key'] as string | undefined, govde: b, an: Date.now() })
      const c = cevap(req)
      res.writeHead(c.kod, { 'content-type': 'application/json' })
      res.end(c.govde === undefined ? '' : JSON.stringify(c.govde))
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as AddressInfo).port
  return { port, gelen, kapat: () => new Promise<void>((r) => srv.close(() => r())) }
}

test('I1 setback_storm: iki tabloda da model:baglam (tur açmaz), routeGameEvent shouldQuery:false', () => {
  assert.deepEqual(VARSAYILAN_TABLO.turler.setback_storm, { bildirim: null, model: 'baglam' })
  const { tablo, hata } = loadTablo(BOT_DIR)
  assert.equal(hata, undefined)
  assert.deepEqual(tablo.turler.setback_storm, { bildirim: null, model: 'baglam' })
  const s = sup({ STATUS_PORT: '0' })
  const r = s.routeGameEvent(
    parseEvent({ source: 'game', kind: 'setback_storm', priority: 'later', text: 'setback fırtınası', data: { rule: 'r', count: 6 } }),
  )
  assert.equal(r.accepted, true)
  const q = s.queue.snapshot().find((e) => e.kind === 'setback_storm')
  assert.ok(q, 'bağlam olarak kuyruğa girdi')
  assert.equal(q!.shouldQuery, false)
})

test('I1 setback_storm: mcpEnv MCMATE_SETBACK_EVENT=1 verir; profil değeri korunur; süreç ortamı 0 kapatır', () => {
  const eski = { n: process.env.MCMATE_SETBACK_EVENT, o: process.env.MCAI_SETBACK_OLAY }
  try {
    delete process.env.MCMATE_SETBACK_EVENT
    delete process.env.MCAI_SETBACK_OLAY
    assert.equal(mcpEnv({}, BOT_DIR).MCMATE_SETBACK_EVENT, '1')
    assert.equal(mcpEnv({}, BOT_DIR).MCAI_SETBACK_OLAY, '1', 'G31: eski ad da yazılır (bir sürüm)')
    assert.equal(mcpEnv({ MCMATE_SETBACK_EVENT: '0' }, BOT_DIR).MCMATE_SETBACK_EVENT, '0')
    assert.equal(mcpEnv({ MCAI_SETBACK_OLAY: '0' }, BOT_DIR).MCMATE_SETBACK_EVENT, '0', 'G31: profildeki eski ad hâlâ geçerli')
    process.env.MCMATE_SETBACK_EVENT = '0'
    assert.equal(mcpEnv({}, BOT_DIR).MCMATE_SETBACK_EVENT, '0')
    delete process.env.MCMATE_SETBACK_EVENT
    process.env.MCAI_SETBACK_OLAY = '0'
    assert.equal(mcpEnv({}, BOT_DIR).MCMATE_SETBACK_EVENT, '0', 'G31: süreç ortamındaki eski ad hâlâ geçerli')
  } finally {
    if (eski.n === undefined) delete process.env.MCMATE_SETBACK_EVENT
    else process.env.MCMATE_SETBACK_EVENT = eski.n
    if (eski.o === undefined) delete process.env.MCAI_SETBACK_OLAY
    else process.env.MCAI_SETBACK_OLAY = eski.o
  }
})

test('I1 E3: kurucu MCP profilinin strict olduğunu permissions katmanına bildirir', () => {
  clearHumanRequests()
  const RS = 'mcp__minecraft__run_skill'
  sup({ STATUS_PORT: '0', SERVER_PROFILE: 'public_strict' })
  assert.equal(decide(RS, { skillId: 'gui.click_slot', params: {} }, {}).behavior, 'deny')
  sup({ STATUS_PORT: '0', SERVER_PROFILE: 'local' })
  assert.equal(decide(RS, { skillId: 'gui.click_slot', params: {} }, {}).behavior, 'allow')
})

test('I1 E6: başka arkadaşın işi sürerken doğrulanmış isteğe çakışma eki eklenir; misafirinkine eklenmez', async () => {
  const kisiler = loadKisiler().filter((k) => k.arkadas !== false && k.discordId)
  assert.ok(kisiler.length >= 1, 'kisiler.json: discordId li arkadaş gerekli')
  const k = kisiler[0]!
  const dir = tmp('mcai-i1-e6-')
  const s = sup({ STATUS_PORT: '0' }, dir)
  s.istekDefteri.istek('Bobby', 'odun getir')
  s.istekDefteri.isDurumu({ connected: true, activity: 'job:resource.harvest_connected_tree', job: { id: 'j1' } })
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: k.discordId, text: 'bana ekmek getir' }))
  const e = s.queue.snapshot().find((x) => x.text === 'bana ekmek getir')
  assert.ok(e)
  assert.match(e!.ek ?? '', /açık istek \/ süren iş: Bobby/)
  // Doğrulanmamış misafirin isteği deftere girmez, ek almaz.
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: '999', user: 'yabanci', text: 'bana da getir' }))
  const m = s.queue.snapshot().find((x) => x.text === 'bana da getir')
  assert.equal(m?.ek, undefined)
  await s.stop()
  assert.equal(satirlar(dir).filter((o) => o.t === 'istek_cakisma').length, 1)
})

test('I1 E1: stop() 404 veren uçta guvenli_cikis hata yazar ve kapanış biter', async () => {
  const uc = await sahteUc(() => ({ kod: 404 }))
  const dir = tmp('mcai-i1-e1-')
  try {
    const s = sup({ STATUS_PORT: String(uc.port) }, dir)
    await s.stop()
    assert.equal(s.state, 'stopped')
    const g = satirlar(dir).find((o) => o.t === 'guvenli_cikis')
    assert.equal(g?.durum, 'hata')
    assert.equal(g?.hata, 'http_404')
    assert.equal(uc.gelen[0]?.yol, '/safe-quit')
    assert.equal(uc.gelen[0]?.anahtar, s.iptalAnahtari)
  } finally {
    await uc.kapat()
  }
})

test('I1 E1: /safe-quit interrupt sonrası, q.close öncesi çağrılır; ok cevabı loglanır', async () => {
  const sira: string[] = []
  const uc = await sahteUc(() => {
    sira.push('safe-quit')
    return { kod: 200, govde: { ok: true, bekledMs: 0, neden: 'temiz' } }
  })
  const dir = tmp('mcai-i1-e1b-')
  try {
    const s = sup({ STATUS_PORT: String(uc.port) }, dir)
    ;(s as any).q = { interrupt: async () => void sira.push('interrupt'), close: () => void sira.push('close') }
    await s.stop()
    assert.deepEqual(sira, ['interrupt', 'safe-quit', 'close'])
    const g = satirlar(dir).find((o) => o.t === 'guvenli_cikis')
    assert.equal(g?.durum, 'ok')
    assert.equal(g?.neden, 'temiz')
    assert.equal(JSON.parse(uc.gelen[0]!.govde).maxBekleSn, 60)
  } finally {
    await uc.kapat()
  }
})

test('I1 E1: son durum bağlı değilse istek atılmaz (atlandi/bagli_degil)', async () => {
  const uc = await sahteUc(() => ({ kod: 200, govde: { ok: true, bekledMs: 0, neden: 'temiz' } }))
  const dir = tmp('mcai-i1-e1c-')
  try {
    const s = sup({ STATUS_PORT: String(uc.port) }, dir)
    s.sonMcpDurum = { ts: Date.now(), d: { connected: false } as any }
    await s.stop()
    const g = satirlar(dir).find((o) => o.t === 'guvenli_cikis')
    assert.deepEqual({ durum: g?.durum, neden: g?.neden }, { durum: 'atlandi', neden: 'bagli_degil' })
    assert.equal(uc.gelen.length, 0)
  } finally {
    await uc.kapat()
  }
})

test('I1 E2: zamanlayıcı bekçiyi çalıştırır: SDK failed + uç cevapsız → reconnectMcpServer; kalıcı durdurmada asla', async () => {
  // Kapalı port: durum ucu cevapsız.
  const uc = await sahteUc(() => ({ kod: 200 }))
  const port = uc.port
  await uc.kapat()
  const dir = tmp('mcai-i1-e2-')
  const s = sup({ STATUS_PORT: String(port) }, dir)
  const yeniden: string[] = []
  ;(s as any).q = {
    mcpServerStatus: async () => [{ name: 'minecraft', status: 'failed' }],
    reconnectMcpServer: async (ad: string) => void yeniden.push(ad),
  }
  await s.zamanlayici(Date.now() + 60_000)
  await sleep(50)
  assert.deepEqual(yeniden, ['minecraft'])
  const L = satirlar(dir).filter((o) => o.t === 'mcp_bekci')
  assert.ok(L.some((o) => o.olay === 'yeniden_baglan'))
  assert.ok(L.some((o) => o.olay === 'basarili'))
  ;(s as any).q = undefined

  // baglanti.json kalıcı durdurma → atla, bağlanma yok.
  const dir2 = tmp('mcai-i1-e2b-')
  const durumDosyasi = path.join(dir2, 'baglanti.json')
  fs.writeFileSync(durumDosyasi, JSON.stringify({ state: 'stopped_duplicate_login', permanent: true }))
  const s2 = sup({ STATUS_PORT: String(port), MCMATE_STATE_FILE: durumDosyasi }, dir2)
  const yeniden2: string[] = []
  ;(s2 as any).q = {
    mcpServerStatus: async () => [{ name: 'minecraft', status: 'failed' }],
    reconnectMcpServer: async (ad: string) => void yeniden2.push(ad),
  }
  await s2.zamanlayici(Date.now() + 60_000)
  await sleep(50)
  assert.deepEqual(yeniden2, [])
  assert.ok(satirlar(dir2).some((o) => o.t === 'mcp_bekci' && o.olay === 'atla' && o.neden === 'kalici:stopped_duplicate_login'))
  ;(s2 as any).q = undefined
})

test('I1 gate: saatlik dosyada danışma alanı; Haiku currentUsd değişmez; yeniden açılışta yüklenir; saat dönünce sıfır', () => {
  const d = tmp('mcai-i1-saat-')
  let now = new Date(2026, 11, 15, 17, 10)
  const h = new HourlyStats(d, () => now)
  h.record({ durationMs: 1000, apiMs: 500, error: false, usdFark: 0.01 })
  h.recordDanisma(0.05)
  h.recordDanisma(null)
  assert.equal(h.currentUsd, 0.01)
  h.flush()
  const satir = () => fs.readFileSync(path.join(d, 'saatlik-2026-12-15.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.deepEqual(satir().at(-1).danisma, { cagri: 2, usd: 0.05 })
  const h2 = new HourlyStats(d, () => now)
  h2.recordDanisma(0.01)
  h2.flush()
  assert.deepEqual(satir().at(-1).danisma, { cagri: 3, usd: 0.06 })
  now = new Date(2026, 11, 15, 18, 1)
  h2.record({ durationMs: 0, apiMs: 0, error: false })
  h2.flush()
  assert.equal(satir().at(-1).saat, '2026-12-15T18')
  assert.equal(satir().at(-1).danisma, undefined)
})
