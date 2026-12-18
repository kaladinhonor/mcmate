// Release fix 26 (classes 5 and 6), advisor side.
//  - A role block that cannot be resolved no longer selects the default Claude login silently: the selection is
//    'disabled', the caller refuses every call and the advisor stays closed with one `yapilandirma` error line.
//  - The cost of a failed consultation is recorded exactly once on every failure path (the `danisma` line or one late
//    `danisma_maliyet` line), never zero times when it is known and never twice.
// No network, no real provider: callers are in-memory functions.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Danisman, danismanAyari } from '../advisor.js'
import { advisorCallerKind, advisorDisabledReason, advisorRoleProblem, selectAdvisorCaller } from '../advisor/caller-select.js'

const anthropic = { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login' }
const SIFIR = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
/** Roles that name a provider id the settings do not define (a typo in roles.advisor.provider). */
const BROKEN = { providers: { anthropic }, roles: { player: { provider: 'anthropic', model: 'm-player' }, advisor: { provider: 'missing-provider', model: 'm-advisor' } } } as any
const GOOD = { providers: { anthropic }, roles: { player: { provider: 'anthropic', model: 'm-player' }, advisor: { provider: 'anthropic', model: 'm-advisor' } } } as any

function sessiz<T>(f: () => T): { deger: T; satirlar: string[] } {
  const eski = console.error
  const satirlar: string[] = []
  console.error = (...a: unknown[]) => void satirlar.push(a.map(String).join(' '))
  try {
    return { deger: f(), satirlar }
  } finally {
    console.error = eski
  }
}

test('class 5: unresolved advisor role -> kind "disabled" (not the default login), with the reason', () => {
  assert.equal(advisorCallerKind(BROKEN, {}), 'disabled')
  assert.match(advisorRoleProblem(BROKEN) ?? '', /missing-provider/)
  // No roles block at all is the legacy default configuration, not an error.
  assert.equal(advisorCallerKind({}, {}), 'sdk')
  assert.equal(advisorRoleProblem({}), null)
  assert.equal(advisorCallerKind(GOOD, {}), 'sdk')
  assert.equal(advisorRoleProblem(GOOD), null)
  // Rollback flag: the old silent fallback.
  assert.equal(advisorCallerKind(BROKEN, { MCMATE_ADVISOR_ROLE_FALLBACK: '1' }), 'sdk')
})

test('class 5: the disabled selection never builds the SDK caller and its caller refuses without reaching a provider', async () => {
  let sdkKuruldu = 0
  let sorgu = 0
  const queryImpl = (() => {
    sorgu++
    throw new Error('query must not be called')
  }) as any
  const { deger: sec, satirlar } = sessiz(() =>
    selectAdvisorCaller(BROKEN, {
      env: {},
      queryImpl,
      sdk: () => {
        sdkKuruldu++
        return async () => ({ metin: '', model: 'x', usage: SIFIR, usd: null })
      },
    }),
  )
  assert.equal(sec.kind, 'disabled')
  assert.match(sec.problem ?? '', /missing-provider/)
  assert.equal(sdkKuruldu, 0, 'the default-login SDK caller is not built')
  assert.match(advisorDisabledReason(sec.caller) ?? '', /missing-provider/)
  assert.ok(satirlar.some((s) => /advisor disabled: role configuration error/.test(s)), 'said out loud on stderr')
  await assert.rejects(() => sec.caller({ sistem: 's', istem: 'i', model: 'm', effort: 'medium', signal: new AbortController().signal }), /advisor_config/)
  assert.equal(sorgu, 0)
  // A working selection carries no marker.
  const iyi = selectAdvisorCaller(GOOD, { env: {}, sdk: () => async () => ({ metin: '', model: 'x', usage: SIFIR, usd: null }) })
  assert.equal(iyi.kind, 'sdk')
  assert.equal(advisorDisabledReason(iyi.caller), undefined)
  assert.equal(iyi.problem, undefined)
})

test('class 5: the advisor given the refusing caller is closed: no call, a `yapilandirma` error line, no danisman_iste tool', () => {
  const { deger: sec } = sessiz(() => selectAdvisorCaller(BROKEN, { env: {} }))
  const yaz: any[] = []
  const d = new Danisman({ ayar: { ...danismanAyari({}), acik: true }, yaz: (o: any) => yaz.push(o), ilet: () => {}, cagirici: sec.caller } as any)
  assert.equal(d.acik, false)
  assert.match(d.yapilandirmaHatasi ?? '', /missing-provider/)
  const satir = yaz.find((o) => o.t === 'yapilandirma')
  assert.ok(satir, 'one configuration error line')
  assert.equal(satir.hatalar.length, 1)
  assert.match(satir.hatalar[0], /advisor disabled: role configuration error: .*missing-provider/)
  const r = d.tetikle('haiku_istegi', 'ev planı')
  assert.equal(r.karar, 'atlandi')
  assert.equal(r.neden, 'kapali')
  assert.equal(d.sayac.cagri, 0)
  assert.equal(d.ozet().acik, false)
  assert.equal((d.ozet() as any).hata, 'yapilandirma')
  // Control: the same advisor with a working caller is open and writes no configuration line.
  const yaz2: any[] = []
  const d2 = new Danisman({ ayar: { ...danismanAyari({}), acik: true }, yaz: (o: any) => yaz2.push(o), ilet: () => {}, cagirici: async () => ({ metin: 'x', model: 'x', usage: SIFIR, usd: null }) } as any)
  assert.equal(d2.acik, true)
  assert.equal(yaz2.filter((o) => o.t === 'yapilandirma').length, 0)
})

// ---- class 6: cost of a failed consultation, once on every path ----

interface Kurulum {
  d: Danisman
  yaz: any[]
  zamanAsimi: () => void
}
function kur(cagirici: (g: { signal: AbortSignal }) => Promise<any>): Kurulum {
  const yaz: any[] = []
  let tetik: (() => void) | undefined
  const d = new Danisman({
    ayar: { ...danismanAyari({ zamanAsimiSn: 30 }), acik: true },
    yaz: (o: any) => yaz.push(o),
    ilet: () => {},
    cagirici,
    zamanla: (f: () => void) => ((tetik = f), () => {}),
  } as any)
  return { d, yaz, zamanAsimi: () => tetik!() }
}
/** Every recorded USD for the consultation: the `danisma` line plus late `danisma_maliyet` lines. */
const kayitli = (yaz: any[]) =>
  yaz.filter((o) => (o.t === 'danisma' || o.t === 'danisma_maliyet') && typeof o.usd === 'number' && o.usd > 0).map((o) => ({ t: o.t, usd: o.usd, neden: o.neden }))
const bekle = () => new Promise((r) => setTimeout(r, 15))
const hataKullanimli = (mesaj: string, usd: number, tahmini = false) => Object.assign(new Error(mesaj), { kullanim: { usage: SIFIR, usd, ...(tahmini ? { tahmini: true } : {}) } })

test('class 6: timeout, then the call rejects late with a cost -> one danisma_maliyet line', async () => {
  let reddet!: (e: unknown) => void
  const k = kur(() => new Promise((_, red) => (reddet = red)))
  const r = k.d.tetikle('haiku_istegi', 'x') as any
  k.zamanAsimi()
  assert.equal((await r.is).hata, 'zaman_asimi')
  assert.deepEqual(kayitli(k.yaz), [], 'nothing known yet')
  reddet(hataKullanimli('aborted', 0.07, true))
  await bekle()
  assert.deepEqual(kayitli(k.yaz), [{ t: 'danisma_maliyet', usd: 0.07, neden: 'zaman_asimi' }])
  assert.equal(k.yaz.find((o) => o.t === 'danisma_maliyet').tahmini, true)
})

test('class 6: timeout, then the call resolves late with a cost -> one danisma_maliyet line', async () => {
  let coz!: (v: unknown) => void
  const k = kur(() => new Promise((res) => (coz = res)))
  const r = k.d.tetikle('haiku_istegi', 'x') as any
  k.zamanAsimi()
  await r.is
  coz({ metin: '{}', model: 'm', usage: SIFIR, usd: 0.04 })
  await bekle()
  assert.deepEqual(kayitli(k.yaz), [{ t: 'danisma_maliyet', usd: 0.04, neden: 'zaman_asimi' }])
})

test('class 6: the call itself fails with a cost -> on the danisma line, and NOT repeated as danisma_maliyet', async () => {
  const k = kur(async () => {
    throw hataKullanimli('sdk_error_max_budget_usd', 0.1)
  })
  const r = k.d.tetikle('haiku_istegi', 'x') as any
  assert.equal((await r.is).ok, false)
  await bekle()
  assert.deepEqual(kayitli(k.yaz), [{ t: 'danisma', usd: 0.1, neden: undefined }])
})

test('class 6: shutdown cancels a running call that reports its partial cost -> once, on the danisma line (hata: kapandi)', async () => {
  const k = kur(({ signal }) => new Promise((_, red) => signal.addEventListener('abort', () => red(hataKullanimli('aborted', 0.03, true)))))
  const r = k.d.tetikle('haiku_istegi', 'x') as any
  k.d.kapat()
  const s = await r.is
  assert.equal(s.hata, 'kapandi')
  await bekle()
  assert.deepEqual(kayitli(k.yaz), [{ t: 'danisma', usd: 0.03, neden: undefined }])
})

test('class 6: shutdown, the call ignores the cancel, the timer ends the wait, the cost arrives later -> one danisma_maliyet line', async () => {
  let coz!: (v: unknown) => void
  const k = kur(() => new Promise((res) => (coz = res)))
  const r = k.d.tetikle('haiku_istegi', 'x') as any
  k.d.kapat()
  k.zamanAsimi()
  assert.equal((await r.is).hata, 'kapandi')
  coz({ metin: '{}', model: 'm', usage: SIFIR, usd: 0.05 })
  await bekle()
  assert.deepEqual(kayitli(k.yaz), [{ t: 'danisma_maliyet', usd: 0.05, neden: 'zaman_asimi' }])
})

test('class 6: a failure without any cost information writes no cost line, and a throwing log sink does not escape as an unhandled rejection', async () => {
  const k = kur(async () => {
    throw new Error('network')
  })
  const r = k.d.tetikle('haiku_istegi', 'x') as any
  await r.is
  await bekle()
  assert.deepEqual(kayitli(k.yaz), [])
  // Late cost + a log sink that throws on that line: swallowed (the test process would fail on an unhandled rejection).
  let coz!: (v: unknown) => void
  let tetik: (() => void) | undefined
  let denendi = 0
  const d = new Danisman({
    ayar: { ...danismanAyari({ zamanAsimiSn: 30 }), acik: true },
    yaz: (o: any) => {
      if (o.t === 'danisma_maliyet') {
        denendi++
        throw new Error('log closed')
      }
    },
    ilet: () => {},
    cagirici: () => new Promise((res) => (coz = res)),
    zamanla: (f: () => void) => ((tetik = f), () => {}),
  } as any)
  const r2 = d.tetikle('haiku_istegi', 'x') as any
  tetik!()
  await r2.is
  coz({ metin: '{}', model: 'm', usage: SIFIR, usd: 0.02 })
  await bekle()
  assert.equal(denendi, 1)
})
