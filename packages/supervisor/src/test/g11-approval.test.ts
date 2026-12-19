// Görev 11 md. 1-2: onay mesajının bekleyen plana bağlanması (yeni danışma yok), sema onayı, eksik malzeme
// seçenekleri ve ikame (degistir), inşa sürerken alan sınırı / kökene dönüş / schematic_cancel. Demo senaryosunun
// (supervisor-2026-12-16.jsonl 04:51-04:58Z) sahte tekrarı. Gerçek model/sunucu YOK.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import nbt from 'prismarine-nbt'
import { DANISMAN_VARSAYILAN, Danisman, danismanAyari, onayMesajiMi, planaBagliEki, type CagriSonucu, type DanismanAyar, type Plan } from '../advisor.js'
import { SemaInsa } from '../schematic-build.js'
import { esdegerMi, eksikSecenekleri, ikameDenetle, uretimYolu } from '../schematic-substitute.js'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { Supervisor, type SupervisorConfig } from '../supervisor.js'
import { parseEvent } from '../event-queue.js'
import { loadKisiler } from '../people.js'
import { isToolAllowed } from '../permissions.js'
import type { McpDurum } from '../status.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const DOSYA = 'plains_small_house_1-4.nbt'
const PLAN = JSON.stringify({
  hedef: 'Küçük ev planını (7x7x7) indirip inşa etmek',
  gerekce: 'Arkadaş küçük ev planı istedi.',
  adimlar: [
    { beceri: 'schematic_info', parametre: { file: DOSYA }, basari: 'malzeme listesi' },
    { beceri: 'crafting.craft', parametre: { item: 'oak_stairs' }, basari: 'merdiven' },
    { beceri: 'schematic_build', parametre: { file: DOSYA, part: 1 }, basari: '1. parça' },
  ],
  birakma: ['gece'],
  arkadasa: 'Planı buldum, onay verirsen kurarım.',
  dosyalar: [DOSYA],
})
const sonuc = (metin = PLAN): CagriSonucu => ({ metin, model: 'claude-sonnet-5-5', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, usd: 0.01 })

/** Vanilla yapı .nbt (gzip): palet adları + [x,y,z,durum] blokları. */
/** Kosul beklemesi (G17 EK 2): sabit uyku yerine kosul saglanana kadar kisa araliklarla bakar; yuk altinda da kararli. */
async function bekleKadar<T>(f: () => T | undefined | null | false, ad: string, ms = 10_000): Promise<T> {
  const son = Date.now() + ms
  for (;;) {
    const v = f()
    if (v) return v
    if (Date.now() > son) throw new Error(`bekleKadar zaman asimi (${ms} ms): ${ad}`)
    await new Promise((r) => setTimeout(r, 5))
  }
}

function yapiNbt(palet: string[], bloklar: [number, number, number, number][], boyut: [number, number, number]): Buffer {
  const yazi = nbt.writeUncompressed({
    type: 'compound',
    name: '',
    value: {
      size: { type: 'list', value: { type: 'int', value: boyut } },
      palette: { type: 'list', value: { type: 'compound', value: palet.map((ad) => ({ Name: { type: 'string', value: `minecraft:${ad}` } })) } },
      blocks: {
        type: 'list',
        value: {
          type: 'compound',
          value: bloklar.map(([x, y, z, st]) => ({ pos: { type: 'list', value: { type: 'int', value: [x, y, z] } }, state: { type: 'int', value: st } })),
        },
      },
    },
  } as any)
  return zlib.gzipSync(yazi)
}

/** 4 stripped_oak_log + 2 glass + 4 stone (x 0..9, tek sıra). */
function evNbt(): Buffer {
  const b: [number, number, number, number][] = []
  for (let x = 0; x < 4; x++) b.push([x, 0, 0, 0])
  for (let x = 4; x < 6; x++) b.push([x, 0, 0, 1])
  for (let x = 6; x < 10; x++) b.push([x, 0, 0, 2])
  return yapiNbt(['stripped_oak_log', 'glass', 'stone'], b, [10, 1, 1])
}

// ---- onayMesajiMi ----

test('onayMesajiMi: onay/takip kalıpları true; olumsuzlar ve yeni istekler false', () => {
  for (const t of [
    'danışmanın planıyla yap, onay veriyorum',
    'onay',
    'Onaylıyorum',
    'evet',
    'tamam',
    'Botley tamam yap',
    'olur, başla',
    'devam et',
    'yapabilirsin',
    'o planı uygula',
    'bu planla devam',
    'plana göre kur',
  ])
    assert.equal(onayMesajiMi(t), true, `onay: ${t}`)
  for (const t of [
    'hayır',
    'yapma',
    'iptal et',
    'bekle',
    'dur',
    'onaylamıyorum',
    'onay vermiyorum, bekle',
    'Botley küçük bir ev planı bul ve yap',
    'Botley ev yap',
    'tamam ama önce odun getir',
    'tamam şimdi bir kule yap',
    'nasılsın',
    '',
  ])
    assert.equal(onayMesajiMi(t), false, `onay değil: ${t}`)
})

// ---- Danisman: plana bağlama ----

function kur(o: { ayar?: Partial<DanismanAyar>; bekle?: Promise<void> } = {}) {
  const loglar: Record<string, any>[] = []
  const iletilen: string[] = []
  const onaylar: { plan: Plan; kisi?: string }[] = []
  let cagri = 0
  const d = new Danisman({
    ayar: { ...DANISMAN_VARSAYILAN, ...o.ayar },
    yaz: (x) => loglar.push(x),
    ilet: (m) => iletilen.push(m),
    cagirici: async () => {
      cagri++
      if (o.bekle) await o.bekle
      return sonuc()
    },
    planOnayi: (b) => onaylar.push(b),
    zamanla: () => () => {},
  })
  return { d, loglar, iletilen, onaylar, cagri: () => cagri }
}

const istek = (text: string) => ({ text, user: 'Alice', dogrulandi: true, source: 'discord_text' })

test('Danisman: plan gelince onay mesajı yeni danışma açmaz → plana_bagli; aktif plan aynı; log + planOnayi', async () => {
  const k = kur()
  const r1 = k.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))
  assert.equal(r1?.karar, 'cagrildi')
  await r1!.is
  const once = k.d.planOzeti()
  assert.match(once, /Küçük ev planını/)
  const r2 = k.d.insanIstegi(istek('danışmanın planıyla yap, onay veriyorum'))
  assert.equal(r2?.karar, 'plana_bagli')
  assert.equal(r2?.tetik, 'karmasik_istek')
  assert.equal(r2?.plan?.dosyalar?.[0], DOSYA)
  assert.equal(r2?.is, undefined)
  assert.equal(k.cagri(), 1, 'ikinci danışma yok')
  assert.equal(k.d.planOzeti(), once, 'aktif plan ezilmedi')
  const l = k.loglar.find((x) => x.t === 'danisma_plana_bagli')!
  assert.equal(l.kisi, 'Alice')
  assert.deepEqual(l.dosyalar, [DOSYA])
  assert.equal(k.onaylar.length, 1)
  assert.equal(k.loglar.filter((x) => x.t === 'danisma_atla').length, 0)
  // Olumsuz mesaj bağlanmaz; karmaşık değilse null
  assert.equal(k.d.insanIstegi(istek('hayır yapma')), null)
  // Kısa "evet" de bağlanır
  assert.equal(k.d.insanIstegi(istek('evet'))?.karar, 'plana_bagli')
})

// Görev 31: MCMATE_APPROVAL_PLAN_BIND was removed; set to 0 or not, an approval binds to the plan (no second advisor call).
test('Danisman: plan yoksa eski davranış; MCMATE_APPROVAL_PLAN_BIND=0 tanımlı olsa da onay plana bağlanır (kaldırıldı)', async () => {
  const k = kur()
  assert.equal(k.d.insanIstegi(istek('evet')), null)
  const r = k.d.insanIstegi(istek('danışmanın planıyla yap, onay veriyorum'))
  assert.equal(r?.karar, 'cagrildi')
  await r!.is

  assert.equal('onayPlanaBagla' in danismanAyari(undefined, { MCMATE_APPROVAL_PLAN_BIND: '0' }), false, 'the setting is gone')
  const eski = kur({ ayar: danismanAyari(undefined, { MCMATE_APPROVAL_PLAN_BIND: '0' }) })
  await eski.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))!.is
  const r2 = eski.d.insanIstegi(istek('danışmanın planıyla yap, onay veriyorum'))
  assert.equal(r2?.karar, 'plana_bagli')
  assert.equal(eski.cagri(), 1)
  assert.equal(eski.loglar.filter((x) => x.t === 'danisma_plana_bagli').length, 1)
})

test('Danisman: danışma sürerken gelen onay yeni danışma açmaz (bekliyor); plan gelince onaylı iletilir', async () => {
  let birak!: () => void
  const k = kur({ bekle: new Promise<void>((r) => (birak = r)) })
  const r1 = k.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))
  assert.equal(r1?.karar, 'cagrildi')
  const r2 = k.d.insanIstegi(istek('onay veriyorum, planla yap'))
  assert.equal(r2?.karar, 'plana_bagli')
  assert.equal(r2?.bekliyor, true)
  assert.match(planaBagliEki(r2!), /plan gelince onu uygula/)
  assert.equal(k.cagri(), 1)
  birak()
  await r1!.is
  assert.equal(k.iletilen.length, 1)
  assert.match(k.iletilen[0]!, /bu planı önceden onayladı/)
  assert.match(k.iletilen[0]!, new RegExp(`schematic_build \\{"file":"${DOSYA.replace(/\./g, '\\.')}","part":1\\}`))
  assert.equal(k.loglar.find((x) => x.t === 'danisma_plan')!.onayli, true)
  assert.equal(k.onaylar.length, 1)
})

test('planaBagliEki: dosyalı plan schematic_build yönergesi; dosyasız plan sıradaki adım; koordinat yok', () => {
  const p: Plan = { hedef: 'Ev kur 100 64 200', gerekce: '', adimlar: [{ beceri: 'crafting.craft', basari: 'x' }, { beceri: 'building.build_house', basari: 'ev' }], birakma: [], dosyalar: [DOSYA] }
  const e = planaBagliEki({ plan: p, adim: 0 })
  assert.match(e, /bekleyen danışman planına onay/)
  assert.match(e, /Dosya: plains_small_house_1-4\.nbt/)
  assert.match(e, /building\.build_house kullanma/)
  assert.ok(e.includes(`schematic_build {"file":"${DOSYA}","part":1}`), e)
  assert.doesNotMatch(e, /100 64 200/)
  const e2 = planaBagliEki({ plan: { ...p, dosyalar: undefined }, adim: 1 })
  assert.match(e2, /sıradaki adım 2\/2: building\.build_house/)
  assert.doesNotMatch(e2, /schematic_build/)
})

// ---- SemaInsa: onay, eksik seçenekleri, ikame ----

function semaKur(o: { buyukEsik?: number; env?: NodeJS.ProcessEnv } = {}) {
  const kok = tmp('mcai-g11s-')
  fs.writeFileSync(path.join(kok, 'ev.nbt'), evNbt())
  const durum: McpDurum & { position?: { x: number; y: number; z: number } | null } = {
    connected: true,
    activity: 'idle',
    position: { x: 100.5, y: 64, z: 200.5 },
    inventorySummary: [
      { name: 'oak_log', count: 10 },
      { name: 'stone', count: 4 },
      { name: 'dirt', count: 30 },
      { name: 'diamond_block', count: 1 },
    ],
  }
  const satirlar: Record<string, any>[] = []
  const si = new SemaInsa({ kok, durum: () => durum, yaz: (s) => satirlar.push(s), parcaEnCok: 4, buyukEsik: o.buyukEsik, env: o.env ?? {} })
  const [bilgi, insa, iptal] = si.araclar()
  const metin = (r: any) => String(r.content[0].text)
  return { si, durum, satirlar, bilgi: bilgi!, insa: insa!, iptal: iptal!, metin }
}

test('SemaInsa: onayVer → schematic_info "arkadaş onayladı"; eksikler için üretim/eşdeğer seçenekleri ve arkadaşa sor', async () => {
  const k = semaKur({ buyukEsik: 2 })
  const m0 = k.metin(await k.bilgi.handler({ file: 'ev.nbt' }, {}))
  assert.match(m0, /onay gelmeden schematic_build çağırma/)
  assert.match(m0, /Eksikler için seçenek: 4 stripped_oak_log: üretilemez \(oak_log balta ile soyulur ama botta soyma becerisi yok\); yerine oak_log \(envanterde 10\)/)
  assert.match(m0, /2 glass: üret: sand eritilir/)
  assert.match(m0, /yerine glass_pane/)
  assert.match(m0, /Arkadaşa sor: "eksikleri üreteyim mi, yoksa stripped_oak_log yerine oak_log mi koyayım\?"/)
  assert.match(m0, /substitute \{"stripped_oak_log":"oak_log"/)
  k.si.onayVer('EV.nbt', 'Alice')
  assert.equal(k.si.onayliMi('ev.nbt'), true)
  const m1 = k.metin(await k.bilgi.handler({ file: 'ev.nbt' }, {}))
  assert.match(m1, /BÜYÜK YAPI: arkadaş onayladı/)
  assert.doesNotMatch(m1, /onay gelmeden/)
  assert.deepEqual(k.satirlar.find((s) => s.t === 'sema_onay'), { t: 'sema_onay', dosya: 'EV.nbt', kisi: 'Alice' })
})

test('sema-ikame: eşdeğer tablosu, üretim yolu, ikame denetimi (değerli/blok olmayan/eşdeğer olmayan ret)', () => {
  assert.equal(esdegerMi('stripped_oak_log', 'oak_log'), true)
  assert.equal(esdegerMi('oak_planks', 'spruce_planks'), true)
  assert.equal(esdegerMi('glass', 'glass_pane'), true)
  assert.equal(esdegerMi('red_stained_glass', 'glass'), true)
  assert.equal(esdegerMi('stone_bricks', 'cobblestone'), true)
  assert.equal(esdegerMi('stone', 'gold_block'), false)
  assert.equal(uretimYolu('oak_stairs')?.uretilir, true)
  assert.equal(uretimYolu('stripped_spruce_log')?.uretilir, false)
  assert.equal(uretimYolu('beacon'), null)
  const env = [{ name: 'dirt', count: 5 }, { name: 'diamond_block', count: 1 }, { name: 'bread', count: 3 }]
  const k = ikameDenetle({ 'minecraft:stripped_oak_log': 'oak_log', glass: 'diamond_block', stone: 'dirt', torch: 'bread', cobblestone: 'emerald_ore', 'kötü ad': 'x' }, env)
  assert.deepEqual(k.kabul, { stripped_oak_log: 'oak_log', stone: 'dirt' })
  assert.deepEqual(
    k.red.map((r) => r.neden),
    ['degerli', 'blok_degil', 'degerli', 'gecersiz_ad'],
  )
  assert.equal(eksikSecenekleri([], env), '')
})

test('SemaInsa: degistir parca 1 yerleşimlere uygulanır (genislet çıktısı); reddedilen yazılır; sema_ikame log', async () => {
  const k = semaKur()
  const r = k.metin(await k.insa.handler({ file: 'ev.nbt', part: 1, substitute: { stripped_oak_log: 'oak_log', glass: 'diamond_block' } }, {}))
  assert.match(r, /İkame: stripped_oak_log→oak_log \(4 blok/)
  assert.match(r, /Reddedilen ikame: glass→diamond_block \(değerli blok\)/)
  assert.match(r, /Parça 1\/3: 4 blok \(4 oak_log\)/)
  const g = k.si.genislet('building.place_blueprint_resilient', { sema: 'ev.nbt', parca: 1 })
  assert.ok(g && g.ok)
  if (!g || !g.ok) return
  const pl = g.params.placements as { item: string }[]
  assert.ok(pl.every((p) => p.item === 'oak_log'))
  const l = k.satirlar.find((s) => s.t === 'sema_ikame')!
  assert.deepEqual(l.uygulanan, { stripped_oak_log: 'oak_log' })
  assert.equal(l.adet, 4)
  assert.equal(l.reddedilen[0].neden, 'degerli')
  // parca 2'de glass → glass_pane (eşdeğer değil ama envanterde de yok → ret); glass → red_stained_glass eşdeğer → kabul
  const r2 = k.metin(await k.insa.handler({ file: 'ev.nbt', part: 2, substitute: { glass: 'red_stained_glass' } }, {}))
  assert.match(r2, /glass→red_stained_glass/)
  const g2 = k.si.genislet('building.place_blueprint_resilient', { sema: 'ev.nbt', parca: 2 })
  assert.ok(g2 && g2.ok && (g2.params.placements as { item: string }[]).some((p) => p.item === 'red_stained_glass'))
})

// ---- SemaInsa: alan sınırı, dönüş, bitiş, iptal ----

test('SemaInsa: inşa sürerken uzaklaştıran beceri reddedilir; yakın hedef serbest; son parça job_done ya da schematic_cancel sınırı kaldırır', async () => {
  const k = semaKur()
  assert.equal(k.si.alanDenetimi('exploration.explore', {}), null, 'inşa yokken serbest')
  await k.insa.handler({ file: 'ev.nbt', part: 1 }, {})
  assert.equal(k.si.insaSuruyor(), true)
  const red = k.si.alanDenetimi('exploration.explore', { blocks: ['water'] })
  assert.match(red!, /İnşa sürüyor \(ev\.nbt/)
  assert.match(red!, /schematic_cancel/)
  assert.match(k.si.alanDenetimi('resource.search_animals', {})!, /uzaklaştırır/)
  assert.match(k.si.alanDenetimi('navigation.travel', { x: 200, z: 200 })!, /blok uzakta \(sınır 32\)/)
  assert.equal(k.si.alanDenetimi('navigation.travel', { x: 110, z: 205 }), null)
  assert.equal(k.si.alanDenetimi('movement.goto', { x: 101, y: 64, z: 200 }), null)
  assert.equal(k.si.alanDenetimi('resource.mine_block', { block: 'stone' }), null)
  assert.match(k.si.alanDenetimi(undefined, undefined, [{ skillId: 'crafting.craft', params: {} }, { skillId: 'exploration.explore', params: {} }])!, /exploration\.explore/)
  assert.ok(k.satirlar.some((s) => s.t === 'sema_alan_red' && s.beceri === 'exploration.explore'))
  // Bayrak kapalı: serbest
  const kapali = semaKur({ env: { MCMATE_BLUEPRINT_AREA: '0' } })
  await kapali.insa.handler({ file: 'ev.nbt', part: 1 }, {})
  assert.equal(kapali.si.alanDenetimi('exploration.explore', {}), null)
  // Son parça bitmeden job_done: sürer; son parça job_done: biter
  k.si.genislet('building.place_blueprint_resilient', { sema: 'ev.nbt', parca: 2 })
  k.si.isSonucu({ ok: true, skill: 'building.place_blueprint_resilient' })
  assert.equal(k.si.insaSuruyor(), true)
  k.si.genislet('building.place_blueprint_resilient', { sema: 'ev.nbt', parca: 3 })
  k.si.isSonucu({ ok: false, skill: 'building.place_blueprint_resilient' })
  assert.equal(k.si.insaSuruyor(), true, 'başarısız son parça: inşa sürer')
  k.si.isSonucu({ ok: true, skill: 'building.place_blueprint_resilient' })
  assert.equal(k.si.insaSuruyor(), false)
  assert.ok(k.satirlar.some((s) => s.t === 'sema_bitti'))
  assert.equal(k.si.alanDenetimi('exploration.explore', {}), null)
  // schematic_cancel
  const k2 = semaKur()
  await k2.insa.handler({ file: 'ev.nbt', part: 1 }, {})
  assert.ok(k2.si.alanDenetimi('exploration.explore', {}))
  assert.match(k2.metin(await k2.iptal.handler({ reason: 'arkadaş vazgeçti' }, {})), /bırakıldı/)
  assert.equal(k2.si.alanDenetimi('exploration.explore', {}), null)
  assert.equal(k2.satirlar.at(-1)!.t, 'sema_iptal')
  assert.match(k2.metin(await k2.iptal.handler({ reason: 'x' }, {})), /Süren plan inşası yok/)
})

test('SemaInsa: parca>1 isteğinde bot uzaksa önce kökene dönüş yönergesi (yakın: goto, uzak: travel)', async () => {
  const k = semaKur()
  await k.insa.handler({ file: 'ev.nbt', part: 1 }, {}) // köken x=102, merkez x=106.5, z=200
  assert.doesNotMatch(k.metin(await k.insa.handler({ file: 'ev.nbt', part: 2 }, {})), /inşa alanına dön/)
  k.durum.position = { x: 126, y: 64, z: 200 }
  const m1 = k.metin(await k.insa.handler({ file: 'ev.nbt', part: 2 }, {}))
  assert.ok(m1.includes('ÖNCE inşa alanına dön (20 blok uzaktasın): run_skill {"skillId":"movement.goto","params":{"x":100,"y":64,"z":200,"tolerance":2}}'), m1)
  assert.ok(m1.indexOf('ÖNCE') < m1.indexOf('TAM OLARAK'))
  k.durum.position = { x: 160, y: 70, z: 200 }
  const m2 = k.metin(await k.insa.handler({ file: 'ev.nbt', part: 3 }, {}))
  assert.match(m2, /run_skill \{"skillId":"navigation\.travel","params":\{"x":100,"z":200,"y":64,"arriveRadius":3\},"background":true\}/)
  assert.equal(k.satirlar.filter((s) => s.t === 'sema_donus').length, 2)
  // Bayrak kapalı: yönerge yok
  const kapali = semaKur({ env: { MCMATE_BLUEPRINT_AREA: '0' } })
  await kapali.insa.handler({ file: 'ev.nbt', part: 1 }, {})
  kapali.durum.position = { x: 160, y: 70, z: 200 }
  assert.doesNotMatch(kapali.metin(await kapali.insa.handler({ file: 'ev.nbt', part: 2 }, {})), /inşa alanına dön/)
})

// ---- Süpervizör: demo senaryosunun sahte tekrarı ----

function sup(kok: string, cagirici: any) {
  const ayarlar = { ...loadAyarlar(), sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 500 }, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  const cfg: SupervisorConfig = { ayarlar, mcp: null, logDir: tmp('mcai-g11-'), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, hizliIsPencereMs: 0, indirmeKoku: kok, danismanCagirici: cagirici }
  return new Supervisor(cfg)
}
const satirlar = (dir: string) =>
  fs.readdirSync(dir).flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
const kancaGirdisi = (tool_input: unknown) =>
  ({ hook_event_name: 'PreToolUse', tool_name: 'mcp__minecraft__run_skill', tool_input, tool_use_id: 't1', session_id: 's', transcript_path: '', cwd: '' }) as any

test('Demo tekrarı: plan gelir → "danışmanın planıyla yap, onay veriyorum" → yeni danışma YOK, ek schematic_build yönergesi, aktif plan aynı, sema onayı', async () => {
  const kok = tmp('mcai-g11k-')
  fs.writeFileSync(path.join(kok, DOSYA), evNbt())
  const cagrilar: any[] = []
  const s = sup(kok, async (g: any) => {
    cagrilar.push(g)
    return sonuc()
  })
  assert.equal(isToolAllowed('mcp__bot__schematic_cancel'), true)
  // Görev 20 A2(1)/C20: web araştırması 'research' izni ister (owner/trusted); friend rolü araştırmasız hızlı plan alır.
  const id = loadKisiler().find((x) => x.mc === 'OwnerMc')!.discordId!
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'Botley küçük bir ev planı bul ve yap' }))
  // Plan olayi danisma (arastirma + indirme) bitince kuyruga girer; sabit 50 ms yuk altinda yetmiyordu (planOlayi undefined).
  const planOlayi = await bekleKadar(() => s.queue.snapshot().find((e) => e.source === 'system' && e.text.startsWith('[danışman planı')), 'danışman planı olayı')
  assert.equal(cagrilar.length, 1)
  assert.ok(cagrilar[0].arastirma, 'ilk danışma araştırmalı')
  assert.match(planOlayi.text, /Dosya: plains_small_house_1-4\.nbt/)
  const once = s.danisman.planOzeti()
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'danışmanın planıyla yap, onay veriyorum' }))
  const onay = await bekleKadar(() => s.queue.snapshot().find((e) => e.source === 'discord_text' && e.text.includes('onay veriyorum')), 'onay mesajı kuyrukta')
  assert.equal(cagrilar.length, 1, 'ikinci danışma açılmadı')
  assert.equal(onay.source, 'discord_text')
  assert.ok(onay.ek?.includes('[bu mesaj bekleyen danışman planına onay: Küçük ev planını (7x7x7) indirip inşa etmek; Dosya: plains_small_house_1-4.nbt.'), onay.ek)
  assert.ok(onay.ek?.includes(`schematic_build {"file":"${DOSYA}","part":1}`), onay.ek)
  assert.match(onay.ek!, /ask_advisor ve building\.build_house kullanma/)
  assert.doesNotMatch(onay.ek!, /plan hazırlıyor|araştırıyor/)
  assert.equal(s.danisman.planOzeti(), once, 'aktif plan aynı')
  assert.equal(s.semaInsa.onayliMi(DOSYA), true)
  // schematic_build → inşa sürer → keşif reddedilir (kanca), son parça bitince serbest
  s.sonMcpDurum = { ts: Date.now(), d: { connected: true, activity: 'idle', position: { x: 0.5, y: 64, z: 0.5 }, inventorySummary: [] } as any }
  const arac = s.ekBotAraclari().find((t) => t.name === 'schematic_build')!
  await (arac as any).handler({ file: DOSYA, part: 1 }, {})
  const sinyal = { signal: new AbortController().signal }
  const red: any = await s.semaGenisletKancasi(kancaGirdisi({ skillId: 'exploration.explore', params: { blocks: ['water'] }, background: true }), 't1', sinyal)
  assert.equal(red.hookSpecificOutput.permissionDecision, 'deny')
  assert.match(red.hookSpecificOutput.permissionDecisionReason, /İnşa sürüyor/)
  const ok: any = await s.semaGenisletKancasi(kancaGirdisi({ skillId: 'resource.mine_block', params: { block: 'stone' } }), 't1', sinyal)
  assert.deepEqual(ok, {})
  for (const parca of [1]) {
    const g: any = await s.semaGenisletKancasi(kancaGirdisi({ skillId: 'building.place_blueprint_resilient', params: { sema: DOSYA, parca } }), 't1', sinyal)
    assert.equal(g.hookSpecificOutput.permissionDecision, 'allow', JSON.stringify(g))
  }
  s.isSonucYaz({ ok: true, skill: 'building.place_blueprint_resilient', code: 'OK', sureSn: 3, jobId: 'j-son', kaynak: 'mcp' })
  assert.deepEqual(await s.semaGenisletKancasi(kancaGirdisi({ skillId: 'exploration.explore', params: {} }), 't1', sinyal), {})
  await s.stop()
  const l = await bekleKadar(() => { const x = satirlar(s.logDir); return x.some((y) => y.t === 'sema_bitti') && x }, 'log satırları yazıldı')
  assert.equal(l.filter((x) => x.t === 'danisma').length, 1)
  assert.ok(l.some((x) => x.t === 'danisma_plana_bagli' && x.kisi === 'OwnerMc'))
  assert.ok(l.some((x) => x.t === 'sema_onay' && x.dosya === DOSYA))
  assert.ok(l.some((x) => x.t === 'sema_alan_red'))
  assert.ok(l.some((x) => x.t === 'sema_bitti'))
})

test('Demo tekrarı, MCMATE_APPROVAL_PLAN_BIND=0 tanımlı olsa da (Görev 31: kaldırıldı) onay mesajı plana bağlanır, ikinci danışma yok', async () => {
  const eski = process.env.MCMATE_APPROVAL_PLAN_BIND
  process.env.MCMATE_APPROVAL_PLAN_BIND = '0'
  let s: Supervisor
  const cagrilar: any[] = []
  try {
    s = sup(tmp('mcai-g11k-'), async (g: any) => {
      cagrilar.push(g)
      return sonuc()
    })
  } finally {
    if (eski === undefined) delete process.env.MCMATE_APPROVAL_PLAN_BIND
    else process.env.MCMATE_APPROVAL_PLAN_BIND = eski
  }
  const id = loadKisiler().find((x) => x.mc === 'Alice')!.discordId!
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'Botley küçük bir ev planı bul ve yap' }))
  await bekleKadar(() => s.queue.snapshot().find((e) => e.source === 'system' && e.text.startsWith('[danışman planı')), 'danışman planı olayı')
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'danışmanın planıyla yap, onay veriyorum' }))
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(cagrilar.length, 1)
  assert.match(s.queue.snapshot().filter((e) => e.source === 'discord_text').at(-1)!.ek ?? '', /bekleyen danışman planına onay/)
  await s.stop()
})

test('Danisman (G11 demo bulgusu): başka danışma sürerken gelen arkadaş isteği düşmez, sıraya alınır ve sonra çağrılır', async () => {
  let birak!: () => void
  const bekle = new Promise<void>((r) => (birak = r))
  const k = kur({ bekle })
  const r0 = k.d.hedefBitti('ilk kez envanterde: masa')
  assert.equal(r0.karar, 'cagrildi')
  const r1 = k.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))
  assert.equal(r1?.karar, 'sirada')
  assert.equal(r1?.arastirma, true)
  assert.equal(k.loglar.filter((x) => x.t === 'danisma_atla').length, 0, 'mesgul diye atlanmadı')
  assert.equal(k.loglar.find((x) => x.t === 'danisma_sira')?.suren, 'hedef_bitti')
  birak()
  await r0.is
  await new Promise((r) => setImmediate(r))
  assert.equal(k.cagri(), 2, 'sıradaki istek süren danışma bitince çağrıldı')
  // Eski davranış bayrağı
  process.env.MCMATE_ADVISOR_QUEUE = '0'
  try {
    let b2!: () => void
    const k2 = kur({ bekle: new Promise<void>((r) => (b2 = r)) })
    const s0 = k2.d.hedefBitti('x')
    assert.equal(k2.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))?.karar, 'atlandi')
    b2()
    await s0.is
  } finally {
    delete process.env.MCMATE_ADVISOR_QUEUE
  }
})

test('Danisman (G11 demo 3): arkadaş isteği için plan hazırlanırken arkadasPlaniHazirlaniyor true; hedef_bitti için false', async () => {
  let birak!: () => void
  const k = kur({ bekle: new Promise<void>((r) => (birak = r)) })
  const r0 = k.d.hedefBitti('x')
  assert.equal(k.d.arkadasPlaniHazirlaniyor(), false)
  k.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))
  assert.equal(k.d.arkadasPlaniHazirlaniyor(), true, 'sırada')
  birak()
  await r0.is
  await new Promise((r) => setImmediate(r))
  assert.equal(k.cagri(), 2, 'sıradaki arkadaş danışması çağrıldı')
  assert.equal(k.d.arkadasPlaniHazirlaniyor(), false, 'plan geldi; artık bekleme yok')
})

test('SemaInsa (G11 demo 5): aktif köken varken parca 1 yeniden çağrılınca köken taşınmaz; schematic_cancel sonrası yeniden sabitlenir', async () => {
  const k = semaKur()
  await k.si.insa('ev.nbt', 1)
  const ilk = k.satirlar.find((s) => s.t === 'sema_koken')!.koken
  k.durum.position = { x: 130.5, y: 70, z: 230.5 } // bot yarım yapının üstüne/başka yere geçti
  const m = (await k.si.insa('ev.nbt', 1)).metin
  assert.match(m, /Köken korundu/)
  assert.equal(k.satirlar.filter((s) => s.t === 'sema_koken').length, 1, 'yeni köken yok')
  assert.deepEqual(k.satirlar.find((s) => s.t === 'sema_koken_korundu')!.koken, ilk)
  k.si.iptal('test')
  await k.si.insa('ev.nbt', 1)
  const son = k.satirlar.filter((s) => s.t === 'sema_koken')
  assert.equal(son.length, 2)
  assert.equal(son[1]!.koken.x, 132)
})

test('SemaInsa (EK 8 md. 2): inşa sürerken açlık eşiğinde av serbest; tok iken ya da MCMATE_BLUEPRINT_HUNT=0 ile reddedilir', async () => {
  const k = semaKur()
  await k.insa.handler({ file: 'ev.nbt', part: 1 }, {})
  k.durum.food = 18
  assert.match(k.si.alanDenetimi('resource.hunt_food', {})!, /uzaklaştırır/)
  k.durum.food = 8
  assert.equal(k.si.alanDenetimi('resource.hunt_food', {}), null)
  assert.equal(k.si.alanDenetimi('resource.search_animals', {}), null)
  assert.match(k.si.alanDenetimi('exploration.explore', {})!, /uzaklaştırır/, 'yalnız av istisna')
  assert.ok(k.satirlar.some((s) => s.t === 'sema_alan_istisna' && s.beceri === 'resource.hunt_food'))
  const kapali = semaKur({ env: { MCMATE_BLUEPRINT_HUNT: '0' } })
  await kapali.insa.handler({ file: 'ev.nbt', part: 1 }, {})
  kapali.durum.food = 4
  assert.match(kapali.si.alanDenetimi('resource.hunt_food', {})!, /uzaklaştırır/)
})
