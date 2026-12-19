// Görev 31 B-HYG: critical swallowed errors now leave one log line (the result of the call does not change).
//  - advisor: a throwing caller callback (bildir / baglam / araclar.dosyalar / planOnayi) -> `danisma_geri_cagri_hata`.
//  - download: a cleanup removal that fails -> `indir_temizlik_hata` (relative path + code).
//  - harness: a failing SessionStart(compact) context re-send -> `harness_hook_hata`.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { zipSync } from 'fflate'
import { DANISMAN_VARSAYILAN, Danisman, type CagriSonucu, type DanismanSecenek } from '../advisor.js'
import { Indirici } from '../download.js'
import { harnessQuery } from '../provider/harness/query-adapter.js'
import type { HarnessDriver, HarnessEvent, HarnessSession } from '../provider/harness/driver.js'


const DOSYA = 'kucuk_ev.schem'
const PLAN = JSON.stringify({
  hedef: 'Küçük ev planını indirip inşa etmek',
  gerekce: 'Arkadaş küçük ev planı istedi.',
  adimlar: [{ beceri: 'crafting.craft', parametre: { item: 'oak_stairs' }, basari: 'merdiven' }],
  arkadasa: 'Planı buldum.',
  dosyalar: [DOSYA],
})
const sonuc = (metin = PLAN): CagriSonucu => ({ metin, model: 'm', usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, usd: 0.01 })
const istek = (text: string) => ({ text, user: 'Alice', dogrulandi: true, source: 'discord_text' })
const HATA = 'danisma_geri_cagri_hata'

function kur(o: Partial<DanismanSecenek> & { bildir?: (m: string, t: unknown) => void } = {}) {
  const loglar: Record<string, any>[] = []
  const iletilen: string[] = []
  const d = new Danisman({
    ayar: { ...DANISMAN_VARSAYILAN, acik: true, aralikSn: 0 },
    yaz: (x: Record<string, unknown>) => void loglar.push(x),
    ilet: (m: string) => iletilen.push(m),
    cagirici: async () => sonuc(),
    zamanla: () => () => {},
    ...o,
  } as any)
  return { d, loglar, iletilen }
}
const hatalar = (l: Record<string, any>[]) => l.filter((x) => x.t === HATA)

test('advisor: throwing planOnayi / baglam / araclar.dosyalar -> same result, one danisma_geri_cagri_hata line each', async () => {
  // planOnayi throws while the approval binds to the active plan
  const a = kur({ planOnayi: () => { throw new Error('onay patladi') } })
  await a.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))!.is
  const r = a.d.insanIstegi(istek('danışmanın planıyla yap, onay veriyorum'))
  assert.equal(r?.karar, 'plana_bagli')
  assert.equal(hatalar(a.loglar).length, 1)
  assert.equal(hatalar(a.loglar)[0]!.yer, 'planOnayi')
  assert.match(hatalar(a.loglar)[0]!.hata, /onay patladi/)

  // baglam throws: the consultation still produces its plan
  const b = kur({ baglam: () => { throw new Error('baglam patladi') } })
  const s = await b.d.tetikle('periyodik', 'x').is!
  assert.equal(s.ok, true)
  assert.equal(hatalar(b.loglar).length, 1)
  assert.equal(hatalar(b.loglar)[0]!.yer, 'baglam')

  // araclar.dosyalar() throws: the plan is kept as is
  const c = kur({
    arastirmaAraclari: { dosyalar: async () => { throw new Error('dosyalar patladi') }, indir: async () => ({ ok: true, mesaj: '' }), semaOzet: async () => '' } as any,
  })
  const s3 = await c.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))!.is!
  assert.equal(s3.ok, true)
  assert.equal(hatalar(c.loglar).length, 1)
  assert.equal(hatalar(c.loglar)[0]!.yer, 'dosyalar')
})

test('advisor: throwing bildir (failed consultation) is logged; a throwing log sink is swallowed', async () => {
  const k = kur({ cagirici: async () => { throw new Error('saglayici patladi') }, bildir: () => { throw new Error('bildir patladi') } })
  const s = await k.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))!.is!
  assert.equal(s.ok, false)
  const h = hatalar(k.loglar)
  assert.ok(h.length >= 1, 'the failure note throw is logged')
  assert.equal(h[0]!.yer, 'bildir')

  // the sink itself throws for that line: nothing escapes
  const k2 = kur({
    cagirici: async () => { throw new Error('saglayici patladi') },
    bildir: () => { throw new Error('bildir patladi') },
    yaz: (x: Record<string, unknown>) => { if (x.t === HATA) throw new Error('sink patladi') },
  })
  const s2 = await k2.d.insanIstegi(istek('Botley küçük bir ev planı bul ve yap'))!.is!
  assert.equal(s2.ok, false)
})

test('download: a failing cleanup removal (zip bomb) -> result unchanged + indir_temizlik_hata with relative path and code', async (t) => {
  const kok = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-hyg-'))
  t.after(() => fs.rmSync(kok, { recursive: true, force: true }))
  const bomba = new Uint8Array(zipSync({ 'sifir.txt': new Uint8Array(3_000_000) }, { level: 9 }))
  new DataView(bomba.buffer).setUint32(22, 10, true) // lie about the unpacked size
  const loglar: Record<string, any>[] = []
  const url = 'https://ornek.com/bomba.zip'
  const ind = new Indirici({
    kok,
    ayar: { zipEnCokAcikBayt: 1_000_000 },
    yaz: (s) => loglar.push(s),
    fetchImpl: (async () => new Response(bomba, { status: 200, headers: { 'content-length': String(bomba.length) } })) as typeof fetch,
    lookup: async () => [{ address: '8.8.8.8', family: 4 }],
  })
  const eski = fsp.rm
  ;(fsp as any).rm = async (p: string, o: any) => {
    if (String(p).startsWith(kok)) throw Object.assign(new Error('busy'), { code: 'EBUSY' })
    return eski(p, o)
  }
  try {
    const r = await ind.indir({ url, isteyen: 'd' })
    assert.equal(r.ok, false)
    assert.equal((r as any).hata, 'zip_bombasi')
  } finally {
    ;(fsp as any).rm = eski
  }
  const l = loglar.filter((x) => x.t === 'indir_temizlik_hata')
  assert.ok(l.length >= 1)
  assert.equal(l.at(-1)!.yol, 'bomba.zip')
  assert.equal(l.at(-1)!.kod, 'EBUSY')
  assert.ok(!path.isAbsolute(l[0]!.yol))
})

test('harness: failing SessionStart(compact) context re-send -> harness_hook_hata line, turn result unaffected', async () => {
  const loglar: Record<string, any>[] = []
  let kapat: () => void = () => {}
  const bitti = new Promise<void>((r) => (kapat = r))
  const session: HarnessSession = {
    sessionId: 'ses_1',
    model: 'fake/m',
    resumed: false,
    async *events(): AsyncIterable<HarnessEvent> {
      await new Promise((r) => setTimeout(r, 20))
      yield { type: 'compacted' }
      yield { type: 'idle' }
      await bitti
    },
    async send(_t, o) {
      if (!o.reply) throw new Error('send patladi')
    },
    async interrupt() {},
    async compact() {},
    async close() {
      kapat()
    },
  }
  const driver: HarnessDriver = { id: 'opencode', start: async () => session }
  const q = harnessQuery(
    { prompt: 'merhaba', options: { model: 'fake/m', hooks: { SessionStart: [{ hooks: [async (i: any) => (i.source === 'compact' ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'COMPACT SUMMARY' } } : {})] }] } } as any },
    { driver, log: (o) => loglar.push(o), runtimeDir: () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-hyg-rt-')) },
  )
  const tipler: string[] = []
  const bekle = setTimeout(() => q.close(), 3000)
  for await (const m of q as any) {
    tipler.push(m.type)
    if (m.type === 'result') break
  }
  clearTimeout(bekle)
  q.close()
  const h = loglar.filter((x) => x.t === 'harness_hook_hata' && x.hook === 'SessionStart')
  assert.equal(h.length, 1)
  assert.match(h[0]!.msg, /send patladi/)
})
