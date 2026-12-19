// Görev 7 Ajan C: Görev 6 önerileri (Ö2-Ö7, Ö10-Ö12) ve §10 hata bulguları. Gerçek model ya da MCP çağrısı yok.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { buildInput, voiceFile } from './fixtures/build-input.js'
import { MINECRAFT_TOOL_NAMES } from '../permissions.js'
import { EYLEM_ARACLARI, Supervisor } from '../supervisor.js'
import { formatEvent, parseEvent } from '../event-queue.js'
import { durIstegiMi } from '../status.js'
import { loadKisiler } from '../people.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
export const satirlar = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))

export function sup(o: { logDir?: string; ayar?: Partial<Ayarlar>; mcp?: boolean } = {}) {
  // Ses köprüsü sahte/kapalı porta: testler gerçek köprüye (Discord) asla ulaşmaz.
  const ayarlar = { ...AYAR, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 500 }, otonom: { acik: false, boslukSn: 20, hedefler: [] }, ...(o.ayar ?? {}) } as Ayarlar
  return new Supervisor({
    ayarlar,
    mcp: o.mcp === false ? null : { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: '9' } } },
    logDir: o.logDir ?? tmp('mcai-g7c-'),
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
    hizliIsPencereMs: 0,
  })
}

test('Ö4: dürtü eylem sınıflandırması izin listesi; okuma araçları eylem sayılmaz; MCMATE_ACTION_LEGACY=1 eski', () => {
  for (const ad of EYLEM_ARACLARI) assert.ok((MINECRAFT_TOOL_NAMES as readonly string[]).includes(ad), `${ad} gerçek araç adı`)
  const e = (n: string, env: NodeJS.ProcessEnv = {}) => Supervisor.eylemAraci(`mcp__minecraft__${n}`, env)
  for (const n of ['run_skill', 'cancel_action', 'mark_location', 'grant_permission', 'revoke_permission']) assert.equal(e(n), true, n)
  for (const n of ['query_blocks', 'query_entities', 'query_inventory', 'query_containers', 'query_locations', 'knowledge_obtain', 'quick_status', 'catalog_search', 'connection_status', 'semantic_search', 'observe_summary', 'recent_events', 'find_location', 'inspect_container', 'export_locations_markdown', 'list_permissions'])
    assert.equal(e(n), false, n)
  assert.equal(Supervisor.eylemAraci('mcp__bot__notes_edit', {}), false)
  assert.equal(Supervisor.eylemAraci('mcp__bot__say', {}), false)
  // Eski kara liste query_blocks'u eylem sayıyordu (Z4).
  assert.equal(e('query_blocks', { MCMATE_ACTION_LEGACY: '1' }), true)
  assert.equal(e('quick_status', { MCMATE_ACTION_LEGACY: '1' }), false)
})

const RESULT = (o: Record<string, unknown> = {}) =>
  ({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, ...o }) as any

test('Ö5: tur kaynağı turun ilk olayından; tur içi olay ezmez; dürtü iç bayrakla tanınır (metin öneki değil)', async () => {
  const dir = tmp('mcai-g7c-o5-')
  const s = sup({ logDir: dir, ayar: { otonom: { acik: true, boslukSn: 20, hedefler: [] } } as any })
  // Dürtü: iç bayrak
  s.lastActivity = Date.now() - 60_000
  assert.equal(s.otonomTick(), true)
  const d = s.queue.shift()!
  assert.equal(d.durtu, true)
  s.modeleVerildi(d)
  assert.equal(s.durtuTuru, true)
  // Tur içinde gelen iş olayı kaynağı ezmez
  const is = parseEvent({ source: 'game', kind: 'job_done', text: 'İş bitti: x' })
  s.modeleVerildi(is)
  ;(s as any).handle(RESULT())
  // İkinci tur: HTTP'den "Boştasın" ile başlayan sistem metni dürtü SAYILMAZ (bayrak yok)
  const sahte = parseEvent({ source: 'system', text: 'Boştasın, bekleyen istek yok (dürtü #9)', priority: 'next' })
  assert.equal(sahte.durtu, undefined)
  // Önce bağlam (shouldQuery:false) gelirse ilk sorgulu olay kaynağı belirler
  const baglam = parseEvent({ source: 'system', text: 'bağlam notu', priority: 'later' })
  assert.equal(baglam.shouldQuery, false)
  s.modeleVerildi(baglam)
  s.modeleVerildi(sahte)
  ;(s as any).handle(RESULT())
  // Üçüncü tur: ses
  const ses = parseEvent({ source: 'discord_voice', text: 'odun getir', discordId: '888888888888888888' })
  s.modeleVerildi(ses)
  s.modeleVerildi(parseEvent({ source: 'game', kind: 'job_failed', text: 'x' }))
  ;(s as any).handle(RESULT())
  await s.stop()
  const L = satirlar(dir).filter((o) => o.t === 'sonuc')
  assert.deepEqual(
    L.map((o) => [o.olayId, o.kaynak]),
    [
      [d.id, 'durtu'],
      [sahte.id, 'system'],
      [ses.id, 'discord_voice'],
    ],
  )
  assert.equal(Supervisor.durtuMu(sahte, { MCMATE_TURN_SOURCE_LEGACY: '1' }), true, 'eski yol metin önekine bakar')
  assert.equal(Supervisor.durtuMu(sahte, {}), false)
})

// ---- Ö3: modelsiz dur ----
// Shared stop corpus of the voice bridge: private layout ../ses/test, open-source layout ../voice/test.
// Release fix 26 (Y02): resolved from the package root, not from the working directory. With `process.cwd()` the file
// threw at load time (taking every test in it down) whenever the suite was started from another folder, e.g. from the
// checkout root. A missing corpus now fails only this test.
const DERLEM_GIRDI = buildInput('voice stop corpus (test/stop-corpus.json)', voiceFile(path.join('test', 'stop-corpus.json')))

test('Ö3: durIstegiMi ses köprüsüyle ortak derlem (her söyleyiş dur; uzun cümle/soru/durum değil)', () => {
  const DERLEM = JSON.parse(fs.readFileSync(DERLEM_GIRDI.path(), 'utf8')) as { dur: string[]; degil: string[] }
  for (const s of DERLEM.dur) assert.equal(durIstegiMi(s), true, `dur olmalı: ${s}`)
  for (const s of DERLEM.degil) assert.equal(durIstegiMi(s), false, `dur DEĞİL: ${s}`)
  // Botun oyun adı da uyandırma sayılır
  assert.equal(durIstegiMi('Madenci42 dur', ['Madenci42']), true)
  assert.equal(durIstegiMi('Madenci42 dur', []), false)
  // Eski kalıp "botleyim dur"u tanımıyordu (Z3). Görev 31: eski kalıp bayrağı kaldırıldı; tanımlı olsa da güncel kural karar verir.
  assert.equal(durIstegiMi('botleyim dur', ['Botley'], { MCMATE_STOP_LEGACY: '1' }), true)
})

function sahteSunucu(cevap = 200) {
  const gelen: { url?: string; h: http.IncomingHttpHeaders; govde: string; t: number }[] = []
  const srv = http.createServer((req, res) => {
    let g = ''
    req.on('data', (c) => (g += c))
    req.on('end', () => {
      gelen.push({ url: req.url, h: req.headers, govde: g, t: Date.now() })
      res.writeHead(cevap, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  return new Promise<{ srv: http.Server; port: number; gelen: typeof gelen }>((r) => srv.listen(0, '127.0.0.1', () => r({ srv, port: (srv.address() as any).port, gelen })))
}

test('Ö3: doğrulanmış dur → /cancel + modelsiz "Durdum." (ses), modele yalnız bağlam; model turu 0; yazıda yazı kanalı', async () => {
  const mcp = await sahteSunucu()
  const kopru = await sahteSunucu()
  const dir = tmp('mcai-g7c-dur-')
  const ayar = { sesKoprusu: { url: `http://127.0.0.1:${kopru.port}`, zamanAsimiMs: 2000 } } as Partial<Ayarlar>
  const s = new Supervisor({
    ayarlar: { ...AYAR, ...ayar, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar,
    mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: String(mcp.port) } } },
    logDir: dir,
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
  })
  const id = loadKisiler().find((x) => x.mc === 'Alice')!.discordId!
  const t0 = Date.now()
  const r = s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'botleyim dur' }))
  assert.equal(r.modelsizDur, true)
  await s.sonModelsizDur
  const iptalMs = mcp.gelen[0]!.t - t0
  assert.equal(mcp.gelen.length, 1)
  assert.equal(mcp.gelen[0]!.url, '/cancel')
  assert.equal(kopru.gelen.length, 1)
  assert.deepEqual(JSON.parse(kopru.gelen[0]!.govde), { text: 'Durdum.', channel: 'voice' })
  assert.ok(iptalMs < 200, `iptal ${iptalMs} ms`)
  // Modele giden: yalnız bağlam, tur açmaz
  assert.equal(s.queue.size, 1)
  const b = s.queue.shift()!
  assert.equal(b.shouldQuery, false)
  assert.equal(b.priority, 'later')
  assert.match(formatEvent(b), /Alice dur dedi; süren iş modelsiz iptal edildi/)
  // bağlam turu açmaz: state boşta kalır
  s.modeleVerildi(b)
  assert.equal(s.state, 'idle')
  // Yazı kanalı: aynı yol, cevap yazıya
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'DUR!' }))
  await s.sonModelsizDur
  assert.deepEqual(JSON.parse(kopru.gelen[1]!.govde), { text: 'Durdum.', channel: 'text' })
  // "dur bakalım ne var" modele normal istek olarak gider
  s.queue.shift()
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'dur bakalım ne var' }))
  assert.equal(s.queue.shift()!.shouldQuery, true)
  assert.equal(mcp.gelen.length, 2)
  // Görev 31: MCMATE_STOP_TO_MODEL=1 (eski yol: iptal + model turu) kaldırıldı; tanımlı olsa da dur modelsiz kalır.
  process.env.MCMATE_STOP_TO_MODEL = '1'
  try {
    const r3 = s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'botley dur' }))
    assert.equal(r3.modelsizDur, true)
    const e = s.queue.shift()!
    assert.equal(e.shouldQuery, false)
    assert.doesNotMatch(formatEvent(e), /kısaca onayla/)
    await s.sonModelsizDur
  } finally {
    delete process.env.MCMATE_STOP_TO_MODEL
  }
  await new Promise((r) => setTimeout(r, 100))
  await s.stop()
  mcp.srv.close()
  kopru.srv.close()
  const L = satirlar(dir)
  const md = L.filter((o) => o.t === 'modelsiz_dur')
  assert.equal(md.length, 3, 'the third stop (flag set) is model-free too (Görev 31)')
  assert.equal(md[0].ok, true)
  assert.equal(L.filter((o) => o.t === 'modelsiz_iptal').length, 3)
})

test('Ö3: oyun içi doğrulanmış arkadaşın fısıltı "dur"u da modelsiz; doğrulanmamışınki routeGameEvent', async () => {
  const s = sup()
  const r = s.pushEvent(parseEvent({ source: 'game', kind: 'whisper', user: 'Alice', text: 'botley dur', data: { identityVerified: true, friend: true } }))
  assert.equal(r.modelsizDur, true)
  const r2 = s.pushEvent(parseEvent({ source: 'game', kind: 'whisper', user: 'Alice', text: 'botley dur', data: { identityVerified: false } }))
  assert.equal(r2.modelsizDur, undefined)
  await s.sonModelsizDur
  await s.stop()
})

// ---- Ö2: saatlik sınırda insan istisnası ----
const asis = (id: string) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text: 'x' }] }, parent_tool_use_id: null }) as any
async function akistanAl(s: Supervisor, ms = 300): Promise<string[]> {
  // eventStream'i süpervizörün filtresiyle çalıştır; ms içinde verilen olayların kaynaklarını döndür.
  const { eventStream } = await import('../event-queue.js')
  const ac = new AbortController()
  const alinan: string[] = []
  const it = eventStream(s.queue, () => s.gate.wait(), (e) => alinan.push(e.durtu ? 'durtu' : `${e.source}${e.kind ? ':' + e.kind : ''}`), undefined, ac.signal, () => s.modeleFiltre())
  const dongu = (async () => {
    for await (const _ of it) {
      /* tüket */
    }
  })()
  await new Promise((r) => setTimeout(r, ms))
  ac.abort()
  s.queue.close()
  await dongu
  return alinan
}

test('Ö2: sınır dolu + dürtü/iş olayı → modele gitmez; doğrulanmış [ses]/[discord]/oyun içi arkadaş → gider; kapı açık kalır', async () => {
  const dir = tmp('mcai-g7c-o2-')
  const s = sup({ logDir: dir, ayar: { saatlikTurSiniri: 3, saatlikInsanCagriSiniri: 6, saatlikUsdSiniri: 100, otonom: { acik: true, boslukSn: 20, hedefler: [] } } as any })
  for (const id of ['a', 'b', 'c']) (s as any).handle(asis(id))
  ;(s as any).handle(RESULT())
  assert.equal(s.saatlikInsanModu, true)
  assert.equal(s.gate.state().blocked, false, 'kapı kapanmaz (insan isteği geçebilsin)')
  // dürtü üretilmez
  s.lastActivity = Date.now() - 3600_000
  assert.equal(s.otonomTick(), false)
  const id = loadKisiler().find((x) => x.mc === 'Alice')!.discordId!
  s.pushEvent(parseEvent({ source: 'game', kind: 'job_done', text: 'İş bitti: x', data: { jobId: 'j1', ok: true } }))
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: '333333333333333333', text: 'misafir sesi' }))
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'odun getir' }))
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'nerdesin' }))
  s.pushEvent(parseEvent({ source: 'game', kind: 'whisper', user: 'Alice', text: 'gel buraya', data: { identityVerified: true, friend: true } }))
  const alinan = await akistanAl(s)
  assert.deepEqual(alinan, ['discord_voice', 'discord_text', 'game:whisper'])
  assert.equal(s.queue.size, 2, 'iş olayı ve misafir sesi saat sonunu bekler')
  const h = s.health()
  assert.equal(h.ok, true)
  assert.equal((h as any).saatlikSinir, 'yalniz_insan')
  await s.stop()
  const L = satirlar(dir).filter((o) => o.t === 'saatlik_sinir')
  assert.equal(L.length, 1)
  assert.equal(L[0].mod, 'insan')
})

test('Ö2: insan tavanı da dolunca kapı kapanır, insan isteğine tek modelsiz "kotam doldu" (10 dk\'da bir); USD tavanı da aynı', async () => {
  const kopru = await sahteSunucu()
  const dir = tmp('mcai-g7c-o2b-')
  const s = sup({ logDir: dir, ayar: { saatlikTurSiniri: 2, saatlikInsanCagriSiniri: 3, saatlikUsdSiniri: 100, sesKoprusu: { url: `http://127.0.0.1:${kopru.port}`, zamanAsimiMs: 1000 } } as any })
  for (const id of ['a', 'b']) (s as any).handle(asis(id))
  ;(s as any).handle(RESULT())
  assert.equal(s.saatlikInsanModu, true)
  ;(s as any).handle(asis('c'))
  ;(s as any).handle(RESULT())
  assert.equal(s.gate.state().blocked, true)
  assert.equal(s.gate.state().reason, 'saatlik sınır')
  const id = loadKisiler().find((x) => x.mc === 'Alice')!.discordId!
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'odun getir' }))
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'taş getir' }))
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'neredesin' }))
  await new Promise((r) => setTimeout(r, 200))
  assert.equal(kopru.gelen.length, 1, 'tek bildirim')
  assert.match(JSON.parse(kopru.gelen[0]!.govde).text, /saatlik kotam doldu/)
  assert.equal(JSON.parse(kopru.gelen[0]!.govde).channel, 'voice')
  await s.stop()
  kopru.srv.close()
  // USD
  const s2 = sup({ ayar: { saatlikTurSiniri: 1000, saatlikUsdSiniri: 0.05, saatlikInsanUsdSiniri: 0.1 } as any })
  ;(s2 as any).handle(RESULT({ total_cost_usd: 0.06 }))
  assert.equal(s2.saatlikInsanModu, true)
  assert.equal(s2.gate.state().blocked, false)
  ;(s2 as any).handle(RESULT({ total_cost_usd: 0.11 }))
  assert.equal(s2.gate.state().reason, 'saatlik sınır')
  // İnsan tavanı verilmezse 1,5 × sınır
  const s3 = sup({ ayar: { saatlikTurSiniri: 4, saatlikUsdSiniri: 100, saatlikInsanCagriSiniri: undefined } as any })
  for (let i = 0; i < 5; i++) (s3 as any).handle(asis('m' + i))
  ;(s3 as any).handle(RESULT())
  assert.equal(s3.gate.state().blocked, false)
  ;(s3 as any).handle(asis('m6'))
  ;(s3 as any).handle(RESULT())
  assert.equal(s3.gate.state().blocked, true, '6 = 1,5 × 4')
  await s2.stop()
  await s3.stop()
})

// ---- Ö6: ölçüm ----
test('Ö6: sonuc.modelUsage tur başı model fark (Haiku/Sonnet ayrı), rate_limit surpassedThreshold, model_degisti, kota satırı', async () => {
  const dir = tmp('mcai-g7c-o6-')
  const s = sup({ logDir: dir })
  const h = (m: any) => (s as any).handle(m)
  const mu = (hi: number, hc: number, si = 0, sc = 0) => ({
    'claude-haiku-5-5': { inputTokens: hi, outputTokens: hi / 10, cacheReadInputTokens: hi * 10, cacheCreationInputTokens: 5, costUSD: hc, webSearchRequests: 0, contextWindow: 0, maxOutputTokens: 0 },
    ...(si ? { 'claude-sonnet-5-5': { inputTokens: si, outputTokens: 7, cacheReadInputTokens: 0, cacheCreationInputTokens: 100, costUSD: sc, webSearchRequests: 0, contextWindow: 0, maxOutputTokens: 0 } } : {}),
  })
  h({ type: 'assistant', message: { id: 'a', model: 'claude-haiku-5-5', content: [] }, parent_tool_use_id: null })
  h(RESULT({ modelUsage: mu(100, 0.01) }))
  h({ type: 'assistant', message: { id: 'b', model: 'claude-sonnet-5-5', content: [] }, parent_tool_use_id: null })
  h(RESULT({ modelUsage: mu(150, 0.015, 40, 0.2) }))
  h({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.81, surpassedThreshold: 0.8 } })
  // kota: SDK usage_EXPERIMENTAL sahte
  ;(s as any).q = {
    usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET: async () => ({
      rate_limits_available: true,
      subscription_type: 'team',
      rate_limits: { five_hour: { utilization: 12, utilization_precise: 12.4, resets_at: '2026-12-15T18:00:00Z' }, seven_day: { utilization: 3 } },
    }),
  }
  ;(s as any).sonKotaOkuma = 0
  await s.kotaOku()
  await s.kotaOku() // saatte bir: ikinci okuma yok
  ;(s as any).q = undefined
  await s.stop()
  const L = satirlar(dir)
  const so = L.filter((o) => o.t === 'sonuc')
  assert.deepEqual(so[0].modelUsage, { 'claude-haiku-5-5': { input: 100, output: 10, cacheRead: 1000, cacheWrite: 5, costUSD: 0.01 } })
  assert.deepEqual(so[1].modelUsage['claude-haiku-5-5'], { input: 50, output: 5, cacheRead: 500, cacheWrite: 0, costUSD: 0.005 })
  assert.deepEqual(so[1].modelUsage['claude-sonnet-5-5'], { input: 40, output: 7, cacheRead: 0, cacheWrite: 100, costUSD: 0.2 })
  const rl = L.find((o) => o.t === 'rate_limit')
  assert.equal(rl.surpassedThreshold, 0.8)
  assert.equal(rl.util, 0.81)
  const md = L.filter((o) => o.t === 'model_degisti')
  assert.equal(md.length, 1, 'ayarlı modelin ilk görülmesi yazılmaz; Sonnet\'e geçiş yazılır')
  assert.equal(md[0].to, 'claude-sonnet-5-5')
  const k = L.filter((o) => o.t === 'kota')
  assert.equal(k.length, 1)
  assert.equal(k[0].fiveHourPct, 12.4)
  assert.equal(k[0].sevenDayPct, 3)
  assert.equal(k[0].kaynak, 'sdk')
})

test('Ö7: [durum] eki tazelik eşiği 30 sn (MCMATE_STATUS_EXTRA_SEC=15 eski); koordinat yok', async () => {
  const { durumEkiTazelikMs } = await import('../supervisor.js')
  assert.equal(durumEkiTazelikMs({}), 30_000)
  assert.equal(durumEkiTazelikMs({ MCMATE_STATUS_EXTRA_SEC: '15' }), 15_000)
  const s = sup()
  const id = loadKisiler()[0]!.discordId!
  s.sonMcpDurum = { ts: Date.now() - 25_000, d: { connected: true, activity: 'idle', health: 20, food: 18, position: { x: 1, y: 2, z: 3 } } as any }
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'ne yapıyorsun' }))
  const m = formatEvent(s.queue.shift()!)
  assert.match(m, /\[durum 25 sn önce: can 20\/20/)
  s.sonMcpDurum = { ts: Date.now() - 31_000, d: { connected: true, activity: 'idle' } as any }
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'naber' }))
  assert.doesNotMatch(formatEvent(s.queue.shift()!), /\[durum/)
  await s.stop()
})

// ---- Ö10: olay API anahtarı ----
test('Ö10: /event anahtarsız 401, yanlış anahtar 401, doğru 202; /health anahtarsız; kaldırılan MCMATE_EVENT_NO_KEY=1 etkisiz; anahtar dosyası; MCP env', async () => {
  const { startEventApi, olayAnahtariHazirla, OLAY_BASLIK } = await import('../http-api.js')
  const { buildMcpServers } = await import('../supervisor.js')
  const { buildChildEnv } = await import('../env.js')
  const kok = tmp('mcai-g7c-kok-')
  const { anahtar, dosya } = olayAnahtariHazirla(kok, {})
  assert.match(anahtar, /^[0-9a-f]{48}$/)
  assert.equal(fs.readFileSync(dosya!, 'utf8').trim(), anahtar)
  assert.equal(olayAnahtariHazirla(kok, { MCMATE_EVENT_KEY: 'a'.repeat(32) }).anahtar, 'a'.repeat(32), 'ortamdaki anahtar kullanılır')
  assert.equal(olayAnahtariHazirla(kok, { MCAI_OLAY_ANAHTARI: 'c'.repeat(32) }).anahtar, 'c'.repeat(32), 'G31: eski ad hâlâ okunur')
  assert.equal(olayAnahtariHazirla(kok, { MCAI_OLAY_ANAHTARI: 'c'.repeat(32), MCMATE_EVENT_KEY: 'a'.repeat(32) }).anahtar, 'a'.repeat(32), 'G31: yeni ad kazanır')
  const gelen: unknown[] = []
  const srv = await startEventApi('127.0.0.1', 0, { onEvent: (e) => (gelen.push(e), { accepted: true }), health: () => ({ ok: true, state: 'idle', model: 'x' }) }, { anahtar })
  const port = (srv.address() as any).port
  const post = (h: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/event`, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify({ source: 'system', text: 'x' }) }).then((r) => r.status)
  assert.equal(await post(), 401)
  assert.equal(await post({ [OLAY_BASLIK]: 'b'.repeat(48) }), 401)
  assert.equal(await post({ [OLAY_BASLIK]: anahtar }), 202)
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
  // Görev 31: the old switch was removed; defined, the endpoint still wants the key.
  process.env.MCMATE_EVENT_NO_KEY = '1'
  try {
    assert.equal(await post(), 401)
  } finally {
    delete process.env.MCMATE_EVENT_NO_KEY
  }
  assert.equal(gelen.length, 1)
  srv.close()
  // MCP ortamına verilir; model (claude) sürecine geçmez
  const s = new Supervisor({
    ayarlar: AYAR,
    mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: {} } },
    logDir: tmp('mcai-g7c-o10-'),
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
    olayAnahtari: anahtar,
  })
  const m = buildMcpServers(s.cfg, { type: 'sdk', name: 'bot', instance: {} } as any) as any
  assert.equal(m.minecraft.env.MCMATE_EVENT_KEY, anahtar)
  assert.match(m.minecraft.env.MCMATE_SESSION_LABEL, /^sup-\d+$/)
  // G31: one release the old names are written too, with the same values (an older MCP reads only those).
  assert.equal(m.minecraft.env.MCAI_OLAY_ANAHTARI, anahtar)
  assert.equal(m.minecraft.env.MCAI_OTURUM_ETIKETI, m.minecraft.env.MCMATE_SESSION_LABEL)
  const ce = buildChildEnv({ MCMATE_EVENT_KEY: anahtar, MCMATE_CANCEL_KEY: 'x', MCAI_OLAY_ANAHTARI: anahtar, MCAI_IPTAL_ANAHTARI: 'x', PATH: 'p' })
  assert.equal(ce.MCMATE_EVENT_KEY, undefined)
  assert.equal(ce.MCMATE_CANCEL_KEY, undefined)
  assert.equal(ce.MCAI_OLAY_ANAHTARI, undefined)
  assert.equal(ce.MCAI_IPTAL_ANAHTARI, undefined)
  assert.equal(ce.PATH, 'p')
  await s.stop()
})

test('§10-5: say aracı köprü hatasını modele döner (502 → HATA), yazıya düşmede uyarı; eski köprü (durum yok) ok; MCMATE_SAY_WAIT=0 eski', async () => {
  const { sayViaBridge } = await import('../bot-tools.js')
  const yollar: string[] = []
  let cevap: { st: number; j: any } = { st: 200, j: { ok: true, durum: 'caliyor' } }
  const srv = http.createServer((req, res) => {
    let g = ''
    req.on('data', (c) => (g += c))
    req.on('end', () => {
      yollar.push(`${req.url} ${g}`)
      res.writeHead(cevap.st, { 'content-type': 'application/json' })
      res.end(JSON.stringify(cevap.j))
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const o = { url: `http://127.0.0.1:${(srv.address() as any).port}`, timeoutMs: 1000 }
  assert.deepEqual(await sayViaBridge(o, 'selam', 'voice', { bekle: true, istekId: 'abcd1234' }), { durum: 'caliyor' })
  assert.match(yollar[0]!, /^\/say\?bekle=1&ms=1500 .*"istekId":"abcd1234"/)
  cevap = { st: 200, j: { ok: true, durum: 'yaziya_dustu', hata: 'TTS: kapalı' } }
  assert.match((await sayViaBridge(o, 'x', 'voice', { bekle: true })).uyari!, /sesli söylenemedi \(TTS: kapalı\); yazılı kanala yazıldı/)
  cevap = { st: 502, j: { ok: false, durum: 'hata', hata: 'TTS: x; yazı: discord yok' } }
  await assert.rejects(sayViaBridge(o, 'x', 'voice', { bekle: true }), /ses köprüsü söyleyemedi: HTTP 502 \(TTS: x; yazı: discord yok\)/)
  cevap = { st: 200, j: { ok: true, atilan: 1 } }
  assert.match((await sayViaBridge(o, 'x', 'voice')).uyari!, /kuyruğu doluydu/)
  cevap = { st: 200, j: { ok: true } }
  assert.deepEqual(await sayViaBridge(o, 'x', 'voice', { bekle: true }), {})
  process.env.MCMATE_SAY_WAIT = '0'
  try {
    await sayViaBridge(o, 'x', 'voice', { bekle: true })
    assert.match(yollar[yollar.length - 1]!, /^\/say /)
  } finally {
    delete process.env.MCMATE_SAY_WAIT
  }
  srv.close()
})

test('§10-6: arkadaşın 30 sn içindeki FARKLI ikinci sohbet mesajı bastırılmaz; aynı metin bastırılır; diğer türler değişmez', async () => {
  const { BildirimYonlendirici, VARSAYILAN_TABLO } = await import('../notifications.js')
  let t = 0
  const r = new BildirimYonlendirici(VARSAYILAN_TABLO, new Set(['alice']), () => t)
  // Görev 20 A16(4): gerçek MCP fısıltı/anma olayı gibi UUID doğrulamalı (doğrulanmamış "arkadaş" yok sayılır).
  const ev = (kind: string, text: string) => parseEvent({ source: 'game', kind, user: 'Alice', text, data: { identityVerified: true } })
  assert.equal(r.yonlendir(ev('whisper', 'botley gel')).karar, 'yonlendir')
  t = 5_000
  assert.equal(r.yonlendir(ev('whisper', 'bir de odun getir')).karar, 'yonlendir', 'farklı mesaj gider')
  assert.equal(r.yonlendir(ev('whisper', 'Botley, gel!')).karar, 'bastirildi', 'aynı metin (noktalama/harf farkı) bastırılır')
  assert.equal(r.yonlendir(ev('mentioned_in_chat', 'botley nerdesin')).karar, 'yonlendir')
  assert.equal(r.yonlendir(ev('attacked_by_player', 'x')).karar, 'yonlendir')
  assert.equal(r.yonlendir(ev('attacked_by_player', 'y')).karar, 'bastirildi', 'sohbet dışı türler tür|kişi')
  process.env.MCMATE_CHAT_SUPPRESS_LEGACY = '1'
  try {
    t = 100_000
    assert.equal(r.yonlendir(ev('whisper', 'a')).karar, 'yonlendir')
    assert.equal(r.yonlendir(ev('whisper', 'b')).karar, 'bastirildi', 'eski: tür|kişi')
  } finally {
    delete process.env.MCMATE_CHAT_SUPPRESS_LEGACY
  }
})

test('§10-8: otonom_atla gerçek sayısı (neden başına sayaç, 10 dk özet + kapanışta)', async () => {
  const dir = tmp('mcai-g7c-atla-')
  const s = sup({ logDir: dir, ayar: { otonom: { acik: true, boslukSn: 20, hedefler: [] } } as any })
  const t0 = Date.now()
  s.lastActivity = t0 - 3600_000
  for (let i = 0; i < 3; i++) await s.otonomKontrolEt(t0, { connected: true, activity: 'job:x' })
  await s.otonomKontrolEt(t0, { connected: false, activity: null })
  s.atlamaOzetiYaz(t0 + 11 * 60_000)
  await s.otonomKontrolEt(t0, { connected: false, activity: null })
  await s.stop()
  const L = satirlar(dir)
  assert.equal(L.filter((o) => o.t === 'otonom_atla').length, 2, 'değişim satırı eskisi gibi')
  const oz = L.filter((o) => o.t === 'otonom_atla_ozet')
  assert.deepEqual(oz.map((o) => o.sayac), [{ is_suruyor: 3, bagli_degil: 1 }, { bagli_degil: 1 }])
})

test('Ö12: hızlı iş penceresi beceri türüne göre (anlık 3000, diğer 1000); MCMATE_QUICK_JOB_MS tek pencere (eski 3000)', async () => {
  const { hizliIsPencereMs } = await import('../supervisor.js')
  assert.equal(hizliIsPencereMs({}, {}, 'crafting.craft'), 3000)
  assert.equal(hizliIsPencereMs({}, {}, 'processing.smelt'), 3000)
  assert.equal(hizliIsPencereMs({}, {}, 'resource.branch_mine'), 1000)
  assert.equal(hizliIsPencereMs({}, {}, ''), 1000)
  assert.equal(hizliIsPencereMs({}, { MCMATE_QUICK_JOB_OTHER_MS: '0' }, 'exploration.explore'), 0)
  assert.equal(hizliIsPencereMs({}, { MCMATE_QUICK_JOB_MS: '3000' }, 'exploration.explore'), 3000, 'eski tek pencere')
  assert.equal(hizliIsPencereMs({ hizliIsPencereMs: 300 }, {}, 'crafting.craft'), 300)
})

// ---- Görev 17: harness oyuncusunda kota/ücretsiz katman reddi yalnız api_retry ile gelir ----
test('G17: api_retry rate_limit (uzun bekleme) kapıyı kapatır ve sahibe BİR kez bildirir; başarılı turdan sonra yeniden bildirir', async () => {
  const dir = tmp('mcai-g17-kota-')
  const s = sup({ logDir: dir })
  const sesler: string[] = []
  ;(s as any).notifyVoice = async (t: string) => void sesler.push(t)
  const h = (m: any) => (s as any).handle(m)
  const retry = (ms: number, error = 'rate_limit') => ({ type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 1, retry_delay_ms: ms, error, error_status: null })
  h(retry(5_000))
  assert.equal(sesler.length, 0, 'kısa bekleme bildirilmez')
  h(retry(4_216_998))
  h(retry(4_200_000))
  assert.equal(s.gate.state().blocked, true)
  assert.equal(sesler.length, 1, 'uzun bekleme bir kez bildirilir')
  assert.match(sesler[0]!, /sınır bildirdi, yaklaşık 71 dakika/)
  h(RESULT())
  h(retry(120_000, 'authentication_failed'))
  assert.equal(sesler.length, 2, 'başarılı turdan sonra yeni red yine bildirilir')
  assert.match(sesler[1]!, /erişemiyorum \(authentication_failed\)/)
  await s.stop()
  const L = satirlar(dir)
  assert.equal(L.filter((o) => o.t === 'kota_bildirim').length, 2)
})
