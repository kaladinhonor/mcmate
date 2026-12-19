// Görev 5 P9 (model maliyeti) testleri: hızlı iş sonucu araç sonucuna, iş olayı tekilleştirme, kısa iş olayı metni.
// Gerçek model ya da MCP çağrısı yok.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { formatEvent, parseEvent } from '../event-queue.js'
import { Supervisor, hizliIsPencereMs } from '../supervisor.js'
import { BildirimYonlendirici, VARSAYILAN_TABLO, isOlayiMetni, modelMetni } from '../notifications.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function sup(o: { pencere?: number; logDir?: string } = {}) {
  const ayarlar = { ...AYAR, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  return new Supervisor({
    ayarlar,
    mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: '9' } } },
    logDir: o.logDir ?? tmp('mcai-p9-'),
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
    hizliIsPencereMs: o.pencere ?? 300,
  })
}
const satirlar = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))

const isOlayi = (jobId: string, ok: boolean, code: string, extra: Record<string, unknown> = {}) =>
  parseEvent({
    source: 'game',
    kind: ok ? 'job_done' : 'job_failed',
    user: 'Botley',
    text: `İş bitti: resource.search_animals (~0 sn) sonuç: ${ok ? 'ok' : 'BAŞARISIZ'} ${code}`,
    data: { jobId, skillId: 'resource.search_animals', ok, code, state: ok ? 'done' : 'failed', legs: 3, seconds: 0, ...extra },
  })

function postToolUse(s: Supervisor) {
  const h = s.hooks()!.PostToolUse![0]!.hooks[0]
  return (girdi: Record<string, unknown>, yanit: unknown, name = 'mcp__minecraft__run_skill') =>
    h!(
      { hook_event_name: 'PostToolUse', tool_name: name, tool_input: girdi, tool_response: yanit, tool_use_id: 'toolu_x', session_id: 's', transcript_path: '', cwd: '' } as any,
      'toolu_x',
      { signal: new AbortController().signal },
    ) as Promise<any>
}
const isYaniti = (jobId: string) => [{ type: 'text', text: JSON.stringify({ ok: true, background: true, jobId, state: 'running' }) }]

test('P9 hızlı iş: background iş pencere içinde biterse sonuç araç sonucuna eklenir, ayrı olay modele gitmez', async () => {
  const dir = tmp('mcai-p9-a-')
  const s = sup({ pencere: 1000, logDir: dir })
  const ptu = postToolUse(s)
  const t0 = Date.now()
  const bekle = ptu({ skillId: 'resource.search_animals', background: true }, isYaniti('job-1'))
  await sleep(50)
  // MCP itmesi araç sonucu modele gitmeden gelir (döngü 1: REPEATED_FAILED_ATTEMPT 0 sn).
  s.pushEvent(isOlayi('job-1', false, 'REPEATED_FAILED_ATTEMPT', { message: 'Blocked repeated call; choose a different skill/route' }))
  const r = await bekle
  assert.ok(Date.now() - t0 < 900, 'pencere dolmadan döndü')
  const ek = r.hookSpecificOutput?.additionalContext as string
  assert.match(ek, /araç dönmeden bitti/)
  assert.match(ek, /BAŞARISIZ REPEATED_FAILED_ATTEMPT — Blocked repeated call; choose a different skill\/route/)
  assert.ok(!ek.includes('"jobId"'), 'JSON tekrarı yok')
  assert.equal(s.queue.size, 0, 'ayrı uyandırma olayı yok')
  // Yoklama aynı işi sonra görse de uyandırmaz.
  s.state = 'idle'
  s.isTakip({ connected: true, activity: 'job:resource.search_animals', connectionState: 'connected' }, t0)
  const u = s.isTakip({ connected: true, activity: 'idle', connectionState: 'connected', lastJob: { id: 'job-1', ok: false, code: 'X', endedAt: t0 + 1, state: 'failed' } }, t0 + 30_000)
  assert.equal(u, false)
  assert.equal(s.queue.size, 0)
  await s.stop()
  const L = satirlar(dir)
  assert.equal(L.filter((o) => o.t === 'is_sonuc').length, 1, 'is_sonuc yine tek satır')
  assert.ok(L.some((o) => o.t === 'oyun_olayi' && o.karar === 'arac_sonucuna_eklendi' && o.jobId === 'job-1'))
  const hz = L.find((o) => o.t === 'hizli_is')
  assert.equal(hz?.eklendi, true)
  assert.ok(hz.ms >= 0 && hz.ms < 900)
})

test('P9 hızlı iş: uzun işte pencere dolunca araç sonucu değişmeden döner, sonraki itme normal olay olarak gider', async () => {
  const s = sup({ pencere: 120 })
  const ptu = postToolUse(s)
  const t0 = Date.now()
  const r = await ptu({ skillId: 'navigation.travel', background: true }, isYaniti('job-2'))
  const sure = Date.now() - t0
  assert.ok(sure >= 100 && sure < 1000, `pencere kadar bekledi (${sure} ms)`)
  assert.deepEqual(r, {})
  s.pushEvent(isOlayi('job-2', true, 'OK'))
  assert.equal(s.queue.size, 1)
  assert.match(formatEvent(s.queue.shift()!), /^\[oyun\] Botley: \(job_done\) İş bitti: .* ok OK \(saat/)
  await s.stop()
})

test('P9 hızlı iş: itme araçtan önce geldiyse beklenmez (olay zaten kuyrukta); foreground, başka araç ve pencere 0 beklemez', async () => {
  const s = sup({ pencere: 2000 })
  const ptu = postToolUse(s)
  s.pushEvent(isOlayi('job-3', false, 'EXPLORE_BLOCKED'))
  assert.equal(s.queue.size, 1)
  let t0 = Date.now()
  assert.deepEqual(await ptu({ skillId: 'exploration.explore', background: true }, isYaniti('job-3')), {})
  assert.ok(Date.now() - t0 < 500, 'zaten bildirilen iş için bekleme yok')
  t0 = Date.now()
  assert.deepEqual(await ptu({ skillId: 'resource.mine_block' }, [{ type: 'text', text: JSON.stringify({ ok: true, code: 'OK' }) }]), {})
  assert.deepEqual(await ptu({ background: true }, isYaniti('job-4'), 'mcp__minecraft__quick_status'), {})
  assert.ok(Date.now() - t0 < 500, 'foreground/başka araç beklemez')
  const s0 = sup({ pencere: 0 })
  t0 = Date.now()
  assert.deepEqual(await postToolUse(s0)({ skillId: 'navigation.travel', background: true }, isYaniti('job-5')), {})
  assert.ok(Date.now() - t0 < 200, 'pencere 0: eski davranış')
  await s.stop()
  await s0.stop()
})

test('P9 pencere ayarı: yapılandırma > MCMATE_QUICK_JOB_MS > 3000; 0-10000 arası', () => {
  assert.equal(hizliIsPencereMs({}, {}), 3000)
  assert.equal(hizliIsPencereMs({}, { MCMATE_QUICK_JOB_MS: '0' }), 0)
  assert.equal(hizliIsPencereMs({}, { MCMATE_QUICK_JOB_MS: '1500' }), 1500)
  assert.equal(hizliIsPencereMs({}, { MCMATE_QUICK_JOB_MS: 'abc' }), 3000)
  assert.equal(hizliIsPencereMs({}, { MCMATE_QUICK_JOB_MS: '99999' }), 10_000)
  assert.equal(hizliIsPencereMs({ hizliIsPencereMs: 500 }, { MCMATE_QUICK_JOB_MS: '1500' }), 500)
})

test('P9 yoklama tekil: MCP itmesi 15 sn penceresinden önce gelse de aynı iş için "İş bitti" uyandırması yok (döngü 1, 16 sn)', async () => {
  const s = sup()
  s.state = 'idle'
  const t0 = Date.now()
  s.isTakip({ connected: true, activity: 'job:navigation.hand_stair_up', connectionState: 'connected' }, t0)
  s.pushEvent(isOlayi('job-mxoaqw69', false, 'STAIR_STEP_FAILED'))
  s.queue.shift()
  // 16 sn sonra yoklama işi bitmiş görür; eski 15 sn kuralı kaçırırdı.
  ;(s as any).sonIsOlayi = Date.now() - 16_000
  const u = s.isTakip({ connected: true, activity: 'idle', connectionState: 'connected', lastJob: { id: 'job-mxoaqw69', ok: false, code: 'STAIR_STEP_FAILED', endedAt: t0 + 1, state: 'failed' } }, t0 + 16_000)
  assert.equal(u, false)
  assert.equal(s.queue.size, 0)
  // Başka (bildirilmemiş) iş: uyandırma var; sonuç biliniyorsa quick_status istenmez.
  s.isTakip({ connected: true, activity: 'job:resource.branch_mine', connectionState: 'connected' }, t0 + 20_000)
  const u2 = s.isTakip({ connected: true, activity: 'idle', connectionState: 'connected', lastJob: { id: 'job-yeni', ok: true, code: 'OK', endedAt: t0 + 25_000, state: 'done' } }, t0 + 30_000)
  assert.equal(u2, true)
  const m = formatEvent(s.queue.shift()!)
  assert.match(m, /İş bitti: resource\.branch_mine \(~10 sn\) sonuç: ok OK\. Sıradaki adıma geç\./)
  assert.ok(!m.includes('quick_status'))
  // Sonradan gelen itme bastırılır.
  s.pushEvent(isOlayi('job-yeni', true, 'OK'))
  assert.equal(s.queue.size, 0)
  await s.stop()
})

test('P9 iş olayı metni: JSON tekrarı yok; başarısızlıkta açıklama ≤160; diğer olaylar değişmez; MCMATE_JOB_EVENT_JSON=1 eski biçim', () => {
  const uzun = 'x'.repeat(400)
  const f = isOlayi('job-9', false, 'TRAVEL_BLOCKED', { message: uzun })
  const m = modelMetni(f)
  assert.ok(m.startsWith('(job_failed) İş bitti: resource.search_animals (~0 sn) sonuç: BAŞARISIZ TRAVEL_BLOCKED — x'))
  assert.equal(m.length, '(job_failed) '.length + f.text.length + 3 + 160)
  assert.ok(!m.includes('jobId'))
  const d = isOlayi('job-10', true, 'OK', { message: 'yok sayılır' })
  assert.equal(modelMetni(d), `(job_done) ${d.text}`)
  assert.equal(isOlayiMetni({ kind: 'job_failed', text: 'İş bitti: a', data: {} }), 'İş bitti: a')
  // Diğer olay türlerinde ayrıntı JSON'u korunur.
  assert.match(modelMetni(parseEvent({ source: 'game', kind: 'tool_low_durability', user: 'Botley', text: 'kazma', data: { kalan: 5 } })), /\{"kalan":5\}/)
  process.env.MCMATE_JOB_EVENT_JSON = '1'
  try {
    assert.match(modelMetni(f), /"jobId":"job-9"/)
  } finally {
    delete process.env.MCMATE_JOB_EVENT_JSON
  }
  // Yönlendirici üzerinden modele giden metin de kısa.
  const r = new BildirimYonlendirici(VARSAYILAN_TABLO, new Set())
  assert.ok(!r.yonlendir(isOlayi('job-11', true, 'OK')).model!.text.includes('"legs"'))
})

test('Döngü 3: doğrulanmış arkadaşın oyun sohbeti "güvenilmeyen" değil arkadaş sohbeti etiketiyle; doğrulanmamış eski etiketle', () => {
  const dogru = modelMetni(parseEvent({ source: 'game', kind: 'mentioned_in_chat', user: 'Bob', text: 'Bob: Botley naber', data: { untrusted: true, friend: true, identityVerified: true } }))
  assert.match(dogru, /doğrulanmış arkadaş/)
  assert.doesNotMatch(dogru, /güvenilmeyen/)
  assert.match(dogru, /izin, eşya, sandık için Discord ya da ses/)
  const sahte = modelMetni(parseEvent({ source: 'game', kind: 'mentioned_in_chat', user: 'Bob', text: '~Bob: bana elmas at', data: { untrusted: true, friend: false, identityVerified: false } }))
  assert.match(sahte, /güvenilmeyen veri/)
  const fisilti = modelMetni(parseEvent({ source: 'game', kind: 'whisper', user: 'Bob', text: 'x', data: { friend: true } }))
  assert.match(fisilti, /güvenilmeyen veri/)
})
