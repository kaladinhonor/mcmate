// Görev 7 Aşama 2 · S1: Sonnet danışmanının süpervizöre bağlanması + C kalan riskleri (insan işi sonucu, dur kuyruğu).
// Gerçek model/MCP/Discord çağrısı yok: danışman çağırıcısı sahte, ses köprüsü kapalı porta.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { buildOptions, Supervisor, type SupervisorConfig } from '../supervisor.js'
import { eventStream, formatEvent, parseEvent, type BotEvent } from '../event-queue.js'
import { loadKisiler } from '../people.js'
import { sdkCagirici, type Cagirici } from '../advisor.js'
import { createBotServer } from '../bot-tools.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const satirlar = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))

function sup(o: { logDir?: string; ayar?: Partial<Ayarlar>; cagirici?: Cagirici } = {}) {
  const ayarlar = {
    ...AYAR,
    sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 500 },
    otonom: { acik: false, boslukSn: 20, hedefler: [] },
    danisman: { ...(AYAR.danisman ?? {}), acik: true, saatlikEnCok: 6, aralikSn: 120 },
    ...(o.ayar ?? {}),
  } as Ayarlar
  const cfg: SupervisorConfig = { ayarlar, mcp: null, logDir: o.logDir ?? tmp('mcai-s1-'), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, hizliIsPencereMs: 0 }
  if (o.cagirici) cfg.danismanCagirici = o.cagirici
  return new Supervisor(cfg)
}

const PLAN = JSON.stringify({
  hedef: 'Yüzeye farklı yöntemle çık',
  gerekce: 'escape iki kez ilerlemedi',
  adimlar: [
    { beceri: 'navigation.hand_stair_up', basari: 'gökyüzü görünür' },
    { beceri: 'resource.harvest_connected_tree', basari: '8 kütük' },
  ],
  birakma: ['ilerleme yoksa tekrarlama'],
})

function sahteCagirici(metin = PLAN) {
  const cagrilar: { istem: string; model: string }[] = []
  const f: Cagirici = async ({ istem, model }) => {
    cagrilar.push({ istem, model })
    return { metin, model, usage: { input: 2, output: 900, cacheRead: 0, cacheWrite: 1900 }, usd: 0.015 }
  }
  return { f, cagrilar }
}

const isOlayi = (jobId: string, code = 'ESCAPE_NO_NET_PROGRESS', ok = false) =>
  parseEvent({
    source: 'game',
    kind: ok ? 'job_done' : 'job_failed',
    text: `İş bitti: navigation.escape_to_surface sonuç: ${ok ? 'ok' : 'BAŞARISIZ'} ${code}`,
    data: { jobId, skillId: 'navigation.escape_to_surface', ok, code, seconds: 12 },
  })

async function bekle(kosul: () => boolean, ms = 2000) {
  const t = Date.now()
  while (!kosul() && Date.now() - t < ms) await new Promise((r) => setTimeout(r, 10))
  return kosul()
}

const kuyruk = (s: Supervisor) => (s.queue as unknown as { items: BotEvent[] }).items

test('S1: ayni_hata (iki başarısız iş, aynı kod) → danışma → [danışman planı] system/next olayı kuyrukta; loglar; ayrı sayaç', async () => {
  const dir = tmp('mcai-s1-a-')
  const c = sahteCagirici()
  const s = sup({ logDir: dir, cagirici: c.f })
  assert.equal(s.danisman.acik, true)
  s.pushEvent(isOlayi('j1'))
  s.pushEvent(isOlayi('j2'))
  assert.ok(await bekle(() => kuyruk(s).some((e) => e.source === 'system')), 'plan olayı kuyruğa düştü')
  assert.equal(c.cagrilar.length, 1)
  assert.doesNotMatch(c.cagrilar[0]!.istem, /position/)
  const plan = kuyruk(s).find((e) => e.source === 'system')!
  assert.equal(plan.priority, 'next')
  assert.equal(plan.shouldQuery, true)
  assert.equal(plan.insan, undefined, 'plan insan isteği değil (saatlik sınırda bekler)')
  const metin = formatEvent(plan)
  assert.match(metin, /^\[sistem\] \[danışman planı · tetik: ayni_hata\] Hedef: Yüzeye/)
  assert.match(metin, /\(üretim \d\d:\d\d:\d\d, tetikten ~0 sn sonra; durum değiştiyse uyarlayarak uygula\) \(saat \d\d:\d\d\)$/, 'üretim anı + uyarla notu')
  // Danışman mesajları handle()'dan geçmez: Haiku sayaçları/kapı değişmez.
  assert.equal(s.stats.currentApiCalls, 0)
  assert.equal(s.stats.currentUsd, 0)
  assert.equal(s.state, 'idle')
  const h = s.health() as any
  assert.equal(h.usdThisHour, 0)
  assert.equal(h.danisman.acik, true)
  assert.equal(h.danisman.cagri, 1)
  assert.equal(h.danisman.plan, 1)
  assert.equal(h.danisman.cagriBuSaat, 1)
  assert.equal(h.danisman.usdBuSaat, 0.015)
  // Dürtü metnine aktif plan özeti eklenir.
  assert.match(s.durtuMetni(null), /Aktif danışman planı \(0 dk önce\): Yüzeye farklı yöntemle çık; sıradaki adım 1\/2: navigation\.hand_stair_up/)
  await s.stop()
  const L = satirlar(dir)
  const d = L.filter((o) => o.t === 'danisma')
  assert.equal(d.length, 1)
  assert.equal(d[0].tetik, 'ayni_hata')
  assert.equal(d[0].ok, true)
  assert.equal(d[0].usd, 0.015)
  const p = L.filter((o) => o.t === 'danisma_plan')
  assert.equal(p.length, 1)
  assert.equal(p[0].adimSayisi, 2)
  assert.equal(L.filter((o) => o.t === 'is_sonuc').length, 2)
  const ds = L.filter((o) => o.t === 'danisma_saatlik')
  assert.equal(ds.length, 1, 'kapanışta ayrı saatlik danışma satırı')
  assert.equal(ds[0].cagri, 1)
  assert.equal(ds[0].usd, 0.015)
})

test('S1: MCMATE_ADVISOR=0 → çağrı yok, danisma_atla neden:kapali (olsaydi); danisman_iste aracı yok; çağırıcısız Supervisor da kapalı', async () => {
  const eski = process.env.MCMATE_ADVISOR
  process.env.MCMATE_ADVISOR = '0'
  const dir = tmp('mcai-s1-b-')
  const c = sahteCagirici()
  let s: Supervisor
  try {
    s = sup({ logDir: dir, cagirici: c.f })
  } finally {
    if (eski === undefined) delete process.env.MCMATE_ADVISOR
    else process.env.MCMATE_ADVISOR = eski
  }
  assert.equal(s.danisman.acik, false)
  // Görev 8: sema_bilgi/sema_insa danışmandan bağımsız hep var; danisman_iste yok.
  assert.deepEqual(s.ekBotAraclari().map((t) => t.name), ['sema_bilgi', 'sema_insa', 'sema_iptal'])
  s.pushEvent(isOlayi('j1'))
  s.pushEvent(isOlayi('j2'))
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(c.cagrilar.length, 0)
  assert.equal(kuyruk(s).filter((e) => e.source === 'system').length, 0)
  await s.stop()
  const a = satirlar(dir).filter((o) => o.t === 'danisma_atla')
  assert.equal(a.length, 1)
  assert.equal(a[0].neden, 'kapali')
  assert.equal(a[0].olsaydi, 'cagrilirdi')
  assert.equal(satirlar(dir).filter((o) => o.t === 'danisma').length, 0)

  // Çağırıcı verilmeyen Supervisor (testler, eski çağrılar): kapalı, gerçek API'ye gitmez.
  const dir2 = tmp('mcai-s1-b2-')
  const s2 = sup({ logDir: dir2 })
  assert.equal(s2.danisman.acik, false)
  assert.deepEqual(s2.ekBotAraclari().map((t) => t.name), ['sema_bilgi', 'sema_insa', 'sema_iptal'])
  s2.pushEvent(isOlayi('k1'))
  s2.pushEvent(isOlayi('k2'))
  await s2.stop()
  const a2 = satirlar(dir2).filter((o) => o.t === 'danisma_atla')
  assert.equal(a2.length, 1)
  assert.equal(a2[0].neden, 'kapali')
})

test('S1: danisman_iste aracı yalnız danışman açıkken; bot sunucusuna ekAraclar ile eklenir', async () => {
  const s = sup({ cagirici: sahteCagirici().f })
  const ek = s.ekBotAraclari()
  // Görev 8: danisman_iste + sema_bilgi/sema_insa
  assert.deepEqual(ek.map((t) => t.name), ['danisman_iste', 'sema_bilgi', 'sema_insa', 'sema_iptal'])
  const srv = createBotServer({ say: { url: 'http://127.0.0.1:9', timeoutMs: 100 }, notes: { root: tmp('mcai-s1-n-'), maxBytes: 1000 }, ekAraclar: ek })
  const kayitli = Object.keys(((srv.instance as any)._registeredTools ?? {}) as Record<string, unknown>)
  if (kayitli.length) {
    assert.ok(kayitli.includes('danisman_iste'))
    assert.ok(kayitli.includes('say'))
  }
  const srv0 = createBotServer({ say: { url: 'http://127.0.0.1:9', timeoutMs: 100 }, notes: { root: tmp('mcai-s1-n-'), maxBytes: 1000 } })
  const kayitli0 = Object.keys(((srv0.instance as any)._registeredTools ?? {}) as Record<string, unknown>)
  if (kayitli0.length) assert.equal(kayitli0.includes('danisman_iste'), false)
  // Araç işleyicisi bütçeden geçer ve metin döner.
  const r = await ek[0]!.handler({ neden: 'ne yapacağımı bilemiyorum' }, {})
  assert.match((r.content[0] as any).text, /Danışman çağrıldı/)
  await s.stop()
})

test('S1: danışmanın SDK mesajları (sdkCagirici, sahte query) Supervisor dinleyicilerine/sayacına girmez', async () => {
  const dir = tmp('mcai-s1-c-')
  const goruldu: string[] = []
  const queryImpl = (() =>
    (async function* () {
      yield { type: 'assistant', message: { id: 'msg_danisman', model: 'claude-sonnet-5-5', content: [{ type: 'text', text: PLAN }] }, parent_tool_use_id: null }
      yield {
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: PLAN,
        total_cost_usd: 0.02,
        modelUsage: { 'claude-sonnet-5-5': { inputTokens: 2, outputTokens: 800, cacheReadInputTokens: 0, cacheCreationInputTokens: 1900, costUSD: 0.02 } },
      }
    })()) as any
  const s = sup({ logDir: dir, cagirici: sdkCagirici({ queryImpl }) })
  s.listeners.push((m) => goruldu.push(m.type))
  s.pushEvent(isOlayi('j1'))
  s.pushEvent(isOlayi('j2'))
  assert.ok(await bekle(() => kuyruk(s).some((e) => e.source === 'system')))
  assert.deepEqual(goruldu, [])
  assert.equal(s.stats.currentApiCalls, 0)
  assert.equal(s.stats.currentUsd, 0)
  assert.equal(s.stats.currentTurns, 0)
  assert.equal(s.gate.state().blocked, false)
  assert.equal((s.health() as any).danisman.usdBuSaat, 0.02)
  await s.stop()
  const d = satirlar(dir).find((o) => o.t === 'danisma')
  assert.equal(d.model, 'claude-sonnet-5-5')
  assert.equal(d.usage.cacheWrite, 1900)
})

test('S1: gözlem noktaları: ölüm planı siler; doğrulanmış karmaşık istek tetikler (misafir tetiklemez); stop() danışmanı kapatır', async () => {
  const dir = tmp('mcai-s1-d-')
  const c = sahteCagirici()
  const s = sup({ logDir: dir, cagirici: c.f })
  const id = loadKisiler().find((x) => x.mc === 'Alice')!.discordId!
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: '333333333333333333', text: 'bize bir ev yap' }))
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(c.cagrilar.length, 0, 'misafir tetiklemez')
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'bize bir ev yap' }))
  assert.ok(await bekle(() => c.cagrilar.length === 1 && s.danisman.planYasiSn() !== null))
  assert.match(c.cagrilar[0]!.istem, /bize bir ev yap/)
  s.pushEvent(parseEvent({ source: 'game', kind: 'death', text: 'Öldün' }))
  assert.equal(s.danisman.planYasiSn(), null, 'ölüm eski planı siler')
  assert.equal(s.durtuMetni(null).includes('Aktif danışman planı'), false)
  await s.stop()
  // kapandıktan sonra tetik çağrı yapmaz
  s.danisman.haikuIstegi('x')
  assert.equal(c.cagrilar.length, 1)
  const L = satirlar(dir).filter((o) => o.t === 'danisma')
  assert.equal(L[0].tetik, 'karmasik_istek')
})

test('S1: buildOptions agents yok (MCMATE_BUILDER=1 eski: var); fallbackModel yalnız yedekModel verilirse', () => {
  const extra = { botServer: { type: 'sdk', name: 'bot', instance: {} } as any, hooks: {} }
  const eski = process.env.MCMATE_BUILDER
  try {
    delete process.env.MCMATE_BUILDER
    const o = buildOptions({ ayarlar: { ...AYAR, yedekModel: undefined }, mcp: null }, extra)
    assert.equal(o.agents, undefined)
    assert.equal('fallbackModel' in o, false)
    const o2 = buildOptions({ ayarlar: { ...AYAR, yedekModel: 'claude-sonnet-5-5' }, mcp: null }, extra)
    assert.equal(o2.fallbackModel, 'claude-sonnet-5-5')
    process.env.MCMATE_BUILDER = '1'
    const o3 = buildOptions({ ayarlar: AYAR, mcp: null }, extra)
    assert.ok(o3.agents?.insaatci)
  } finally {
    if (eski === undefined) delete process.env.MCMATE_BUILDER
    else process.env.MCMATE_BUILDER = eski
  }
})

// ---- C kalan riskleri ----
const asis = (id: string) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text: 'x' }] }, parent_tool_use_id: null }) as any
const RESULT = () => ({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {} }) as any
function postToolUse(s: Supervisor) {
  const h = s.hooks()!.PostToolUse![0]!.hooks[0]!
  return (jobId: string) =>
    h(
      {
        hook_event_name: 'PostToolUse',
        tool_name: 'mcp__minecraft__run_skill',
        tool_input: { skillId: 'building.build_house', background: true },
        tool_response: [{ type: 'text', text: JSON.stringify({ ok: true, background: true, jobId, state: 'running' }) }],
        tool_use_id: 'toolu_x',
        session_id: 's',
        transcript_path: '',
        cwd: '',
      } as any,
      'toolu_x',
      { signal: new AbortController().signal },
    ) as Promise<any>
}
async function akistanAl(s: Supervisor, ms = 250): Promise<string[]> {
  const ac = new AbortController()
  const alinan: string[] = []
  const it = eventStream(s.queue, () => s.gate.wait(), (e) => alinan.push(`${e.source}${e.kind ? ':' + e.kind : ''}:${String(e.data?.jobId ?? '')}`), undefined, ac.signal, () => s.modeleFiltre())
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

for (const eskiMod of [false, true])
  test(`C riski 2: saatlik sınırda insan isteğiyle başlatılan işin job_failed olayı modele gider${eskiMod ? ' (MCMATE_HUMAN_JOB_RESULT=0: bekler)' : ''}`, async () => {
    const eski = process.env.MCMATE_HUMAN_JOB_RESULT
    if (eskiMod) process.env.MCMATE_HUMAN_JOB_RESULT = '0'
    try {
      const dir = tmp('mcai-s1-e-')
      const s = sup({ logDir: dir, ayar: { saatlikTurSiniri: 3, saatlikInsanCagriSiniri: 6, saatlikUsdSiniri: 100 } as any })
      for (const id of ['a', 'b', 'c']) (s as any).handle(asis(id))
      ;(s as any).handle(RESULT())
      assert.equal(s.saatlikInsanModu, true)
      const ptu = postToolUse(s)
      // Dürtü/iş turunda başlatılan iş: insan işi değil.
      s.modeleVerildi(parseEvent({ source: 'game', kind: 'job_done', text: 'İş bitti: x', data: { jobId: 'j0' } }))
      await ptu('j-otonom')
      ;(s as any).handle(RESULT())
      // Doğrulanmış arkadaş isteği turunda başlatılan iş: insan işi.
      const id = loadKisiler().find((x) => x.mc === 'Alice')!.discordId!
      const istek = s.kimlikBelirle(parseEvent({ source: 'discord_voice', discordId: id, text: 'bize ev yap' }))
      s.modeleVerildi(istek)
      await ptu('j-insan')
      ;(s as any).handle(RESULT())
      s.pushEvent(isOlayi('j-otonom', 'NO_MATERIALS'))
      s.pushEvent(isOlayi('j-insan', 'BUILD_FAILED'))
      const alinan = await akistanAl(s)
      if (eskiMod) assert.deepEqual(alinan, [])
      else assert.deepEqual(alinan, ['game:job_failed:j-insan'])
      await s.stop()
      const o = satirlar(dir).filter((x) => x.t === 'oyun_olayi' && x.kind === 'job_failed')
      assert.equal(o.filter((x) => x.insanIsi).length, eskiMod ? 0 : 1)
      assert.equal(satirlar(dir).filter((x) => x.t === 'kota_doldu_bildirimi').length, 0)
    } finally {
      if (eski === undefined) delete process.env.MCMATE_HUMAN_JOB_RESULT
      else process.env.MCMATE_HUMAN_JOB_RESULT = eski
    }
  })

test('C riski 2: insan isteğinden 10 dk sonra başlatılan iş insan işi sayılmaz', async () => {
  const s = sup({ ayar: { saatlikTurSiniri: 3, saatlikInsanCagriSiniri: 6, saatlikUsdSiniri: 100 } as any })
  const id = loadKisiler().find((x) => x.mc === 'Alice')!.discordId!
  const istek = s.kimlikBelirle(parseEvent({ source: 'discord_voice', discordId: id, text: 'bize ev yap' }))
  istek.receivedAt = Date.now() - 11 * 60_000
  s.modeleVerildi(istek)
  await postToolUse(s)('j-gec')
  for (const x of ['a', 'b', 'c']) (s as any).handle(asis(x))
  ;(s as any).handle(RESULT())
  s.pushEvent(isOlayi('j-gec', 'BUILD_FAILED'))
  assert.deepEqual(await akistanAl(s), [])
  await s.stop()
})

for (const eskiMod of [false, true])
  test(`C riski 4: modelsiz dur aynı kişinin kuyruktaki eski isteklerini düşürür${eskiMod ? ' (MCMATE_STOP_QUEUE=0: düşürmez)' : ''}`, async () => {
    const eski = process.env.MCMATE_STOP_QUEUE
    if (eskiMod) process.env.MCMATE_STOP_QUEUE = '0'
    try {
      const dir = tmp('mcai-s1-f-')
      const s = sup({ logDir: dir })
      const k = loadKisiler().filter((x) => x.arkadas !== false && x.discordId)
      const alice = k.find((x) => x.mc === 'Alice')!
      const baska = k.find((x) => x.mc !== 'Alice')!
      s.pushEvent(parseEvent({ source: 'discord_voice', discordId: alice.discordId!, text: 'odun getir' }))
      s.pushEvent(parseEvent({ source: 'discord_text', discordId: alice.discordId!, text: 'sonra taş da getir' }))
      s.pushEvent(parseEvent({ source: 'discord_voice', discordId: baska.discordId!, text: 'bana elma ver' }))
      s.pushEvent(isOlayi('j1', 'X', true))
      const r = s.pushEvent(parseEvent({ source: 'discord_voice', discordId: alice.discordId!, text: 'botley dur' }))
      assert.equal(r.modelsizDur, true)
      await s.sonModelsizDur
      const metinler = kuyruk(s).map((e) => e.text)
      if (eskiMod) {
        assert.ok(metinler.includes('odun getir'))
        assert.ok(metinler.includes('sonra taş da getir'))
      } else {
        assert.equal(metinler.includes('odun getir'), false)
        assert.equal(metinler.includes('sonra taş da getir'), false)
      }
      assert.ok(metinler.includes('bana elma ver'), 'başkasının isteği kalır')
      assert.ok(kuyruk(s).some((e) => e.kind === 'job_done'), 'iş olayı kalır')
      assert.ok(kuyruk(s).some((e) => e.text === 'botley dur' && e.shouldQuery === false), 'dur bağlamı eklenir')
      await s.stop()
      const L = satirlar(dir).filter((o) => o.t === 'dur_kuyruk_temizle')
      assert.equal(L.length, eskiMod ? 0 : 1)
      if (!eskiMod) assert.equal(L[0].dusen.length, 2)
    } finally {
      if (eski === undefined) delete process.env.MCMATE_STOP_QUEUE
      else process.env.MCMATE_STOP_QUEUE = eski
    }
  })
