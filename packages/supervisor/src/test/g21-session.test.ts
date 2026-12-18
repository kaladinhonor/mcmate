// Görev 21 EK 4: oyuncu oturum kimliği diskte (.runtime/player-session.json, atomik), yeniden başlayınca resume.
// Sahte oyuncu sorgusu; gerçek SDK/CLI süreci ve model yok.
// Release fix 26 (B3/Y01): no path of a developer checkout. The bot folder (with its CLAUDE.md), the profile and the
// record all live under os.tmpdir(), so the file passes in a fresh clone under any root and with an empty HOME.
import './fixtures/settings-fixture.js'
import { after, test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, settingsToAyarlar, type Ayarlar } from '../config.js'
import { Supervisor } from '../supervisor.js'
import { Gate, MaliyetFarki, ModelKullanimFarki } from '../gate.js'
import { parseSettings } from '../settings/schema.js'
import { devamKarari, oturumKaydiOku, oturumKaydiYaz, transkriptBoyutu, TRANSKRIPT_VARSAYILAN_MB } from '../player-session.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
/** A bot folder of this test run: the supervisor reads <botDir>/CLAUDE.md for the system prompt. */
const BOT = path.join(tmp('g21-bot-'), 'bot')
fs.mkdirSync(BOT, { recursive: true })
fs.writeFileSync(path.join(BOT, 'CLAUDE.md'), 'Test bot {{BOT_ADI}}.\n')
/** The same path with the letter case swapped (Windows paths compare case-insensitively). */
const harfDegistir = (p: string) => p.replace(/[a-z]/gi, (c) => (c === c.toLowerCase() ? c.toUpperCase() : c.toLowerCase()))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const AYAR = loadAyarlar()
const ID1 = '11111111-2222-3333-4444-555555555555'
const ID2 = '66666666-7777-8888-9999-000000000000'
const satirlar = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))

function transkript(profil: string, id: string, bayt = 1000): void {
  const d = path.join(profil, '.claude', 'projects', 'test-bot-project')
  fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(d, `${id}.jsonl`), 'x'.repeat(bayt))
}

test('G21 EK4: player-session kayıt/okuma ve devam kararı (kayıt, klasör, model, transkript yok/büyük)', () => {
  const dir = tmp('g21-ps-')
  const file = path.join(dir, '.runtime', 'player-session.json')
  const profil = tmp('g21-prof-')
  const o = { cwd: BOT, model: 'claude-haiku-5-5', profilDir: profil, enCokBayt: 5000 }
  assert.equal(devamKarari(file, o).neden, 'kayit_yok')
  oturumKaydiYaz(file, { sessionId: ID1, cwd: o.cwd, model: o.model, totalCostUsd: 0.3 })
  assert.equal(oturumKaydiOku(file)?.sessionId, ID1)
  assert.equal(fs.readdirSync(path.dirname(file)).filter((f) => f.endsWith('.tmp')).length, 0, 'atomik: geçici dosya kalmaz')
  assert.equal(devamKarari(file, o).neden, 'transkript_yok')
  transkript(profil, ID1, 1000)
  const k = devamKarari(file, o)
  assert.equal(k.neden, 'tamam')
  assert.equal(k.kayit?.totalCostUsd, 0.3)
  assert.equal(k.bayt, 1000)
  assert.equal(devamKarari(file, { ...o, cwd: path.join(path.dirname(BOT), 'baska') }).neden, 'cwd_farkli')
  assert.equal(devamKarari(file, { ...o, cwd: harfDegistir(BOT) }).neden, 'tamam', 'Windows yolu büyük/küçük harf duyarsız')
  assert.equal(devamKarari(file, { ...o, model: 'claude-sonnet-5-5' }).neden, 'model_farkli')
  assert.equal(devamKarari(file, { ...o, enCokBayt: 999 }).neden, 'transkript_buyuk')
  assert.equal(devamKarari(file, { ...o, enCokBayt: 0 }).neden, 'tamam', '0: sınır yok')
  // Bozuk kayıt ve yol enjeksiyonu: kimlik reddedilir.
  fs.writeFileSync(file, '{bozuk')
  assert.deepEqual(devamKarari(file, o), { neden: 'kayit_yok', kayitSorunu: 'corrupt' })
  fs.writeFileSync(file, JSON.stringify({ v: 1, sessionId: '../../x', cwd: o.cwd, model: o.model }))
  assert.equal(oturumKaydiOku(file), null)
  assert.equal(transkriptBoyutu('../x', profil), null)
  assert.equal(TRANSKRIPT_VARSAYILAN_MB, 8)
})

test('G21 EK4: fark sayaçları kayıtlı kümülatif tabandan başlar (resume sonrası çift sayım yok)', () => {
  const m = new MaliyetFarki()
  m.taban(0.3)
  assert.equal(Number(m.fark(0.35).toFixed(6)), 0.05)
  const u = new ModelKullanimFarki()
  u.taban({ h: { inputTokens: 10, outputTokens: 5, cacheReadInputTokens: 100, cacheCreationInputTokens: 20, costUSD: 0.3 } })
  assert.deepEqual(u.fark({ h: { inputTokens: 12, outputTokens: 6, cacheReadInputTokens: 150, cacheCreationInputTokens: 20, costUSD: 0.35 } }), { h: { input: 2, output: 1, cacheRead: 50, cacheWrite: 0, costUSD: 0.05 } })
})

type Kos = { opts: any[]; s: Supervisor; logDir: string }
// Every supervisor is stopped when the file ends, also after a failed assertion (a query loop left running would keep
// the test process alive).
const acik: Supervisor[] = []
after(async () => {
  for (const s of acik) await s.stop()
})
function sup(o: { file: string; profil: string; ayar?: Partial<Ayarlar>; adim: (n: number, opts: any) => AsyncGenerator<any> }): Kos {
  const logDir = tmp('g21-sup-')
  const ayarlar = { ...AYAR, model: 'claude-haiku-5-5', sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] }, ...(o.ayar ?? {}) } as Ayarlar
  const opts: any[] = []
  const s = new Supervisor({
    ayarlar,
    mcp: null,
    logDir,
    syncOnExit: false,
    botAdi: 'Botley',
    yerlerAraligiMs: 0,
    hizliIsPencereMs: 0,
    oturumDosyasi: o.file,
    oturumProfilDir: o.profil,
    botDir: BOT,
    oyuncuSorgusu: (p) => {
      opts.push(p.options)
      return Object.assign(o.adim(opts.length, p.options), { interrupt: async () => {}, close() {} }) as any
    },
  })
  ;(s as any).gate = new Gate(1, 5)
  acik.push(s)
  return { opts, s, logDir }
}
const INIT = (id: string) => ({ type: 'system', subtype: 'init', session_id: id, model: 'claude-haiku-5-5', tools: [], mcp_servers: [] })
const RESULT = (usd: number, id: string) => ({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: usd, usage: {}, session_id: id, modelUsage: { 'claude-haiku-5-5': { inputTokens: 1, outputTokens: 1, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: usd } } })
async function bekle(f: () => boolean, ms = 3000) {
  for (let t = 0; t < ms && !f(); t += 20) await sleep(20)
}

test('G21 EK4: kimlik ve kümülatif toplam diske yazılır; yeniden başlayınca resume edilir ve önceki harcama ikinci kez sayılmaz', async () => {
  const dir = tmp('g21-run-')
  const file = path.join(dir, '.runtime', 'player-session.json')
  const profil = tmp('g21-prof-')
  // 1. süreç: yeni oturum.
  const a = sup({
    file,
    profil,
    adim: async function* () {
      yield INIT(ID1)
      yield RESULT(0.3, ID1)
      await sleep(10_000)
    },
  })
  const d1 = a.s.run()
  await bekle(() => oturumKaydiOku(file)?.totalCostUsd === 0.3)
  assert.equal(a.opts[0].resume, undefined)
  assert.equal(oturumKaydiOku(file)?.sessionId, ID1)
  await a.s.stop()
  await Promise.race([d1, sleep(3000)])
  // 2. süreç: transkript var → resume; ilk sonucun kümülatifi 0,35 → fark 0,05.
  transkript(profil, ID1)
  const b = sup({
    file,
    profil,
    adim: async function* () {
      yield INIT(ID1)
      yield RESULT(0.35, ID1)
      await sleep(10_000)
    },
  })
  const d2 = b.s.run()
  await bekle(() => satirlar(b.logDir).some((x) => x.t === 'sonuc'))
  assert.equal(b.opts[0].resume, ID1)
  const L = satirlar(b.logDir)
  assert.deepEqual(L.find((x) => x.t === 'oturum_devam'), { ...L.find((x) => x.t === 'oturum_devam'), neden: 'tamam', resume: ID1 })
  assert.equal(L.find((x) => x.t === 'sonuc').usdFark, 0.05)
  await b.s.stop()
  await Promise.race([d2, sleep(3000)])
})

test('G21 EK4: üç hata koruması kalır (3 açılamama → oturum_sifirla + kayıt silinir); büyük transkript ve transkriptSakla=false resume etmez', async () => {
  const dir = tmp('g21-err-')
  const file = path.join(dir, '.runtime', 'player-session.json')
  const profil = tmp('g21-prof-')
  transkript(profil, ID1)
  const c = sup({
    file,
    profil,
    adim: async function* (_n, opts) {
      if (opts.resume) throw new Error('No conversation found with session ID')
      yield INIT(ID2)
      yield RESULT(0.01, ID2)
      await sleep(10_000)
    },
  })
  // Release fix 26 (Y14): a record resumes only in the context it was written under, so this one carries the
  // context of the supervisor that is about to read it.
  const baglam = (c.s as any).sessionContextNow()
  oturumKaydiYaz(file, { sessionId: ID1, cwd: BOT, model: 'claude-haiku-5-5', baglam: baglam.digest, baglamAlanlari: baglam.fields })
  const d = c.s.run()
  await bekle(() => oturumKaydiOku(file)?.sessionId === ID2, 5000)
  // The log is a write stream: the line can reach the file a moment after the record does.
  await bekle(() => {
    try {
      return satirlar(c.logDir).some((x) => x.t === 'oturum_sifirla')
    } catch {
      return false // a line that is still being written
    }
  }, 5000)
  const L = satirlar(c.logDir)
  assert.equal(c.opts.filter((o) => o.resume === ID1).length, 3)
  assert.ok(L.some((x) => x.t === 'oturum_sifirla' && x.eski === ID1))
  assert.equal(oturumKaydiOku(file)?.sessionId, ID2, 'sıfırlama sonrası yeni oturum kaydedildi')
  assert.equal(oturumKaydiOku(file)?.baglam, baglam.digest, 'the session created after the reset is bound to the same context')
  await c.s.stop()
  await Promise.race([d, sleep(3000)])

  // Büyük transkript: resume yok.
  transkript(profil, ID2, 3 * 1024 * 1024)
  const e = sup({ file, profil, ayar: { devamTranskriptMb: 2 }, adim: async function* () { await sleep(10_000) } })
  const d3 = e.s.run()
  await bekle(() => e.opts.length > 0)
  assert.equal(e.opts[0].resume, undefined)
  assert.equal(satirlar(e.logDir).find((x) => x.t === 'oturum_devam')?.neden, 'transkript_buyuk')
  await e.s.stop()
  await Promise.race([d3, sleep(3000)])

  // privacy.persistModelTranscripts=false: kayıt silinir, yazılmaz, resume yok.
  const f = sup({ file, profil, ayar: { transkriptSakla: false }, adim: async function* () { yield INIT(ID1); yield RESULT(0.01, ID1); await sleep(10_000) } })
  const d4 = f.s.run()
  await bekle(() => satirlar(f.logDir).some((x) => x.t === 'sonuc'))
  assert.equal(f.opts[0].resume, undefined)
  assert.equal(fs.existsSync(file), false)
  await f.s.stop()
  await Promise.race([d4, sleep(3000)])
})

test('G21 EK4: ayar eşlemesi (session.resume, session.resumeMaxTranscriptMb) ve session.resume=false kaydı kapatır', async () => {
  const a = settingsToAyarlar(parseSettings({ version: 1, session: { resume: false, resumeMaxTranscriptMb: 4 } }))
  assert.equal(a.oturumDevam, false)
  assert.equal(a.devamTranskriptMb, 4)
  const dir = tmp('g21-off-')
  const file = path.join(dir, 'player-session.json')
  const g = sup({ file, profil: tmp('g21-prof-'), ayar: { oturumDevam: false }, adim: async function* () { yield INIT(ID1); yield RESULT(0.01, ID1); await sleep(10_000) } })
  const d = g.s.run()
  await bekle(() => satirlar(g.logDir).some((x) => x.t === 'sonuc'))
  assert.equal(fs.existsSync(file), false)
  await g.s.stop()
  await Promise.race([d, sleep(3000)])
})
