// Görev 20 W9: süpervizör olay/tur/iş düzeltmeleri (C13, C14, C25, A25(2), A37(1a)(1c)(2c)(3a)(3b), C30, B1 grant limits).
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import { installSettings, loadAyarlar, setInstallSettings, type Ayarlar } from '../config.js'
import { parseSettings } from '../settings/schema.js'
import * as supMod from '../supervisor.js'
import { Supervisor, mcpEnv } from '../supervisor.js'
import { parseEvent, type BotEvent } from '../event-queue.js'
import { Gate } from '../gate.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const satirlar = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))

function sup(o: { logDir?: string; ayar?: Partial<Ayarlar> } = {}) {
  const ayarlar = { ...AYAR, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] }, ...(o.ayar ?? {}) } as Ayarlar
  return new Supervisor({
    ayarlar,
    mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: '9' } } },
    logDir: o.logDir ?? tmp('mcai-w9-'),
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
    hizliIsPencereMs: 0,
  })
}
const RESULT = (o: Record<string, unknown> = {}) =>
  ({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, ...o }) as any
const ASSISTANT = (id: string) => ({ type: 'assistant', message: { id, model: 'claude-haiku-5-5', content: [] } }) as any

test('C13: sohbet kanalından (web/Telegram) "dur" o kişinin kuyruktaki eski sohbet isteğini düşürür; MCMATE_STOP_QUEUE_CHAT=0 tanımlı olsa da (Görev 31)', async () => {
  const s = sup()
  s.pushEvent(parseEvent({ source: 'chat', channel: 'web', userRef: 'web:panel', text: 'git elmas kaz' }))
  const r = s.pushEvent(parseEvent({ source: 'chat', channel: 'web', userRef: 'web:panel', text: 'dur' }))
  assert.equal(r.modelsizDur, true)
  assert.equal(s.queue.snapshot().some((x) => x.shouldQuery && x.text === 'git elmas kaz'), false, 'eski istek düştü')
  await s.sonModelsizDur
  process.env.MCMATE_STOP_QUEUE_CHAT = '0'
  try {
    const s2 = sup()
    s2.pushEvent(parseEvent({ source: 'chat', channel: 'web', userRef: 'web:panel', text: 'git elmas kaz' }))
    s2.pushEvent(parseEvent({ source: 'chat', channel: 'web', userRef: 'web:panel', text: 'dur' }))
    assert.equal(s2.queue.snapshot().some((x) => x.shouldQuery && x.text === 'git elmas kaz'), false, 'the removed switch keeps nothing')
    await s2.sonModelsizDur
    await s2.stop()
  } finally {
    delete process.env.MCMATE_STOP_QUEUE_CHAT
  }
  await s.stop()
})

test('C14: cevap hedefi olay başına; turda iki farklı hedef varsa say hedefi açıkça istenir, tur kapanınca sıradaki hedefe geçilir; MCMATE_REPLY_FALLBACK_DISCORD=1 eski', async () => {
  const s = sup()
  const al = (e: BotEvent) => {
    s.pushEvent(e)
    const x = s.queue.shift((y) => y.id === e.id)!
    s.modeleVerildi(x)
    return x
  }
  al(parseEvent({ source: 'chat', channel: 'web', userRef: 'web:panel', replyTo: 'web:panel', istekId: 'web-AAAA', text: 'bugün ne yaptın' }))
  al(parseEvent({ source: 'chat', channel: 'telegram', userRef: 'telegram:42', displayName: 'Carol', replyTo: 'telegram:42', istekId: 'tg-BBBB', text: 'bana odun getir' }))
  const sh = (to?: string) => (s as any).sayHedefi(to)
  assert.ok('hata' in sh(), 'iki hedef: hedefsiz say reddedilir (A’nın paneline gitmez)')
  assert.deepEqual(sh('OwnerMc'), { istekId: 'web-AAAA', replyTo: 'web:panel' })
  ;(s as any).handle(RESULT())
  assert.deepEqual(sh(), { istekId: 'tg-BBBB', replyTo: 'telegram:42' }, 'A turu kapandı: sıradaki hedef B')
  ;(s as any).handle(RESULT())
  assert.deepEqual(sh(), {}, 'hedef kalmadı (dürtü turu varsayılan kanala)')
  process.env.MCMATE_REPLY_FALLBACK_DISCORD = '1'
  try {
    al(parseEvent({ source: 'chat', channel: 'web', userRef: 'web:panel', replyTo: 'web:panel', istekId: 'web-CCCC', text: 'selam' }))
    al(parseEvent({ source: 'chat', channel: 'telegram', userRef: 'telegram:42', replyTo: 'telegram:42', istekId: 'tg-DDDD', text: 'selam 2' }))
    assert.deepEqual(sh(), { istekId: 'web-CCCC' })
  } finally {
    delete process.env.MCMATE_REPLY_FALLBACK_DISCORD
  }
  await s.stop()
})

test('A37(2c): kota/çalışma sınırı uyarısı soran kanala gider (istekId + replyTo)', async () => {
  const s = sup()
  const cagri: unknown[][] = []
  ;(s as any).notifyVoice = async (...a: unknown[]) => void cagri.push(a)
  s.gate.blockFor(60_000, 'saatlik sınır')
  s.pushEvent(parseEvent({ source: 'chat', channel: 'web', userRef: 'web:panel', replyTo: 'web:panel', istekId: 'web-EEEE', text: 'neredesin' }))
  assert.equal(cagri.length, 1)
  assert.equal(cagri[0]![2], 'web-EEEE')
  assert.equal(cagri[0]![3], 'web:panel')
  await s.stop()
})

test('C25: iş kimlikli job_done küresel 15 sn susturmasına takılmaz (A uyandırması sonrası B sonucu modele gider); MCMATE_JOB_DEDUP_LEGACY=1 eski', async () => {
  const s = sup()
  ;(s as any).sonIsUyandirma = Date.now()
  s.pushEvent(parseEvent({ source: 'game', kind: 'job_done', text: 'iş bitti', data: { jobId: 'job-B', ok: true, skillId: 'mining.collect' } }))
  assert.equal(s.queue.snapshot().some((x) => x.source === 'game' && x.kind === 'job_done'), true, 'B sonucu kuyrukta')
  assert.equal((s as any).bildirilenIsler.has('job-B'), true)
  process.env.MCMATE_JOB_DEDUP_LEGACY = '1'
  try {
    const s2 = sup()
    ;(s2 as any).sonIsUyandirma = Date.now()
    s2.pushEvent(parseEvent({ source: 'game', kind: 'job_done', text: 'iş bitti', data: { jobId: 'job-C', ok: true } }))
    assert.equal(s2.queue.size, 0)
    await s2.stop()
  } finally {
    delete process.env.MCMATE_JOB_DEDUP_LEGACY
  }
  await s.stop()
})

test('A25(2): query tur ortasında çökerse tur kapanır (state idle, aktif olay ve dürtü turu temizlenir)', async () => {
  const s = sup()
  let n = 0
  ;(s.cfg as any).oyuncuSorgusu = () => {
    n++
    async function* g() {
      yield ASSISTANT('m-crash')
      throw new Error('boom')
    }
    return Object.assign(g(), { interrupt: async () => {}, close() {} })
  }
  const dongu = s.run()
  for (let i = 0; i < 100 && !satirlar(s.logDir).some((x) => x.t === 'query_hata'); i++) await sleep(20)
  assert.ok(n >= 1)
  assert.equal(s.state, 'idle')
  assert.equal(s.durtuTuru, false)
  await s.stop()
  await Promise.race([dongu, sleep(3000)])
})

test('A37(1a): saatlik tam tavan tur ortasında (assistant) uygulanır, süren tur kesilir; MCMATE_HOURLY_MIDTURN=0 eski', async () => {
  const kur = () => {
    const s = sup({ ayar: { saatlikTurSiniri: 3, saatlikInsanCagriSiniri: 3, saatlikUsdSiniri: undefined } })
    let kesildi = 0
    ;(s as any).q = { interrupt: async () => void kesildi++ }
    for (const id of ['a1', 'a2', 'a3']) (s as any).handle(ASSISTANT(id))
    return { s, kesildi: () => kesildi }
  }
  const k = kur()
  assert.equal(k.s.gate.state().reason, 'saatlik sınır')
  assert.equal(k.kesildi(), 1)
  await k.s.stop()
  process.env.MCMATE_HOURLY_MIDTURN = '0'
  try {
    const k2 = kur()
    assert.equal(k2.s.gate.state().blocked, false)
    await k2.s.stop()
  } finally {
    delete process.env.MCMATE_HOURLY_MIDTURN
  }
})

test('A37(1c): bağımsız yolda maliyeti bilinmeyen danışma sayılır ve /health’te görünür', async () => {
  const s = sup()
  ;(s as any).danismanYaz({ t: 'danisma', tetik: 'haiku_istegi', ok: false, ms: 10, usd: null })
  ;(s as any).danismanYaz({ t: 'danisma', tetik: 'haiku_istegi', ok: true, ms: 10, usd: 0.01 })
  assert.equal((s.health().danisman as any).bilinmeyenUsdBuSaat, 1)
  await s.stop()
})

test('C30: oyuncu tur maliyeti bilinmiyorsa (cost_source unknown) uyarı satırı ve /health sayacı; USD sınırı uygulanamaz uyarısı', async () => {
  const s = sup({ ayar: { saatlikUsdSiniri: 0.5 } })
  ;(s as any).handle(RESULT({ cost_source: 'unknown' }))
  ;(s as any).handle(RESULT({ cost_source: 'provider', total_cost_usd: 0.01 }))
  const h = s.health() as any
  assert.equal(h.fiyatBilinmiyor?.turBuSaat, 1)
  await s.stop()
  const l = satirlar(s.logDir).filter((x) => x.t === 'fiyat_bilinmiyor')
  assert.equal(l.length, 1)
  assert.equal(l[0].usdSiniriUygulanamaz, true)
})

test('A37(3a): oturum sonu kancası zaman aşımında, süreç SIGTERM’i yok saysa da beklemeyi bitirir', async () => {
  const p = Object.assign(new EventEmitter(), { sinyaller: [] as string[], kill(sig?: string) { this.sinyaller.push(sig ?? 'SIGTERM'); return true } })
  const t0 = Date.now()
  const r = await Promise.race([(supMod as any).zamanliSurecBekle(p as any, 30, 20), sleep(1000).then(() => 'asili')])
  assert.equal(r, null)
  assert.ok(Date.now() - t0 < 500)
  await sleep(40)
  assert.deepEqual(p.sinyaller, ['SIGTERM', 'SIGKILL'])
})

test('A37(3b): Gate.wait(signal) iptal edilince beklemeyi bırakır', async () => {
  const g = new Gate()
  g.blockFor(6_000, 'test')
  const ac = new AbortController()
  const p = (g as any).wait(ac.signal).then(() => 'bitti')
  ac.abort()
  assert.equal(await Promise.race([p, sleep(200).then(() => 'asili')]), 'bitti')
})

test('B1: MCMATE_GRANT_LIMITS süpervizörün MCP ortamına tek satır JSON olarak verilir (yalnız ayar verildiyse)', () => {
  const eski = installSettings()
  try {
    setInstallSettings(parseSettings(TEST_SETTINGS_INPUT))
    assert.equal(mcpEnv({}).MCMATE_GRANT_LIMITS, undefined, 'ayar yok: ortam yok')
    setInstallSettings(parseSettings({ ...TEST_SETTINGS_INPUT, permissions: { grant: { defaultMinutes: 10, maxMinutes: 60, maxRadius: 16 } } }))
    const v = mcpEnv({}).MCMATE_GRANT_LIMITS
    assert.ok(v && !v.includes('\n'))
    const j = JSON.parse(v!)
    assert.equal(j.defaultMinutes, 10)
    assert.equal(j.maxMinutes, 60)
    assert.equal(j.maxRadius, 16)
    assert.deepEqual(j.owners, ['OwnerMc'])
  } finally {
    setInstallSettings(eski.settings, eski.root)
  }
})
