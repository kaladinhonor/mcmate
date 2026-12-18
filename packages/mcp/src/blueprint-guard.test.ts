// Gorev 11 demo bulgusu: yapi bosluga tasinca iskele sutunu + temizlikte botun altindaki destegin kazilmasi (dusus, olum).
import test from 'node:test'
import assert from 'node:assert/strict'
import { botunAltindaMi, korumaAcik, tabanZemindeMi, zeminsizTaban, zeminYok } from './blueprint-guard.js'

// 7x7 taban, y=100; zemin (y=99) yalniz x <= 6025 (hazirlanmis duzluk), dogusu 30 blok bosluk (demo: koken 6027).
const taban = (x0: number) => Array.from({ length: 49 }, (_, i) => ({ x: x0 + (i % 7), y: 100, z: 5975 + Math.floor(i / 7) }))
const duzluk = (x: number, y: number) => y === 99 && x <= 6025

test('blueprint-guard: demo kokeni (6027) bosluga tasiyor -> BLUEPRINT_NO_GROUND; duzlukte (6010) insa edilir', () => {
  const a = zeminsizTaban(taban(6027), (x, y) => duzluk(x, y))
  assert.equal(a.taban.length, 49)
  assert.equal(a.zeminsiz.length, 49)
  assert.equal(zeminYok(a.taban.length, a.zeminsiz.length), true)
  const b = zeminsizTaban(taban(6010), (x, y) => duzluk(x, y))
  assert.equal(b.zeminsiz.length, 0)
  assert.equal(zeminYok(b.taban.length, b.zeminsiz.length), false)
  // Kenara tasan bir iki sutun (<= %25) engel degil
  const c = zeminsizTaban(taban(6020), (x, y) => duzluk(x, y))
  assert.equal(c.zeminsiz.length, 7)
  assert.equal(zeminYok(c.taban.length, c.zeminsiz.length), false)
})

test('blueprint-guard: ayni sutunda alttaki plan blogu ve 3 blok icindeki zemin destek sayilir; ust parca denetlenmez', () => {
  const p = [{ x: 0, y: 64, z: 0 }, { x: 0, y: 63, z: 0 }, { x: 1, y: 63, z: 0 }]
  const r = zeminsizTaban(p, (x, y) => y === 60) // zemin 3 blok asagida
  assert.equal(r.taban.length, 2)
  assert.equal(r.zeminsiz.length, 0)
  assert.equal(zeminsizTaban([{ x: 0, y: 64, z: 0 }], (_x, y) => y === 59).zeminsiz.length, 1, '4 blok asagisi zemin sayilmaz')
  assert.equal(tabanZemindeMi(p, 64.0), true)
  assert.equal(tabanZemindeMi([{ x: 0, y: 70, z: 0 }], 64.0), false, 'cati parcasi: denetim yok')
})

test('blueprint-guard: temizlikte botun kutusu altindaki destek kazilmaz', () => {
  const bot = { x: 6029.5, y: 100, z: 5977.2 }
  assert.equal(botunAltindaMi({ x: 6029, y: 99, z: 5977 }, bot), true)
  assert.equal(botunAltindaMi({ x: 6029, y: 96, z: 5977 }, bot), true)
  assert.equal(botunAltindaMi({ x: 6029, y: 95, z: 5977 }, bot), false, '4 bloktan derin degil')
  assert.equal(botunAltindaMi({ x: 6030, y: 99, z: 5977 }, bot), false, 'yan sutun')
  assert.equal(botunAltindaMi({ x: 6029, y: 100, z: 5977 }, bot), false, 'ayak hizasi/ustu')
  // Kutu iki hucreye tasiyorsa ikisi de korunur
  assert.equal(botunAltindaMi({ x: 6030, y: 99, z: 5977 }, { x: 6029.85, y: 100, z: 5977.5 }), true)
})

test('blueprint-guard: MCAI_BLUEPRINT_GUARD_LEGACY=1 korumayi kapatir', () => {
  assert.equal(korumaAcik({}), true)
  assert.equal(korumaAcik({ MCAI_BLUEPRINT_GUARD_LEGACY: '1' }), false)
})

test('blueprint-guard: beceri, strict PolicyBody sarmalayicisindan solidAt ile duz zemini gorur (demo 3-4 yanlis alarmi)', async () => {
  const { createAdvancedSkillPack } = await import('./advanced-skills.js')
  const { PolicyBody } = await import('./policy.js')
  const skill = createAdvancedSkillPack().find((s) => s.id === 'building.place_blueprint_resilient')!
  const yerlesim = Array.from({ length: 9 }, (_, i) => ({ item: 'cobblestone', x: 10 + (i % 3), y: 100, z: 10 + Math.floor(i / 3) }))
  const kosu = async (zeminY: number | null) => {
    const inner: any = {
      id: 'sahte',
      observe: async () => ({ position: { x: 8.5, y: 100, z: 8.5 }, inventory: [] }),
      // Strict algi: gomulu zemin queryBlocks'ta gorunmez
      queryBlocks: async () => [],
      solidAt: (p: { y: number }) => (zeminY !== null && p.y === zeminY),
      executePrimitive: async () => ({ ok: true, code: 'OK', message: '', evidence: {} })
    }
    const body = new PolicyBody(inner)
    return skill.execute({ body } as any, skill.params.parse({ placements: yerlesim, cleanup: false }))
  }
  const duz = await kosu(99)
  assert.equal(duz.ok, true, `duz zeminde insa: ${duz.code}`)
  const bosluk = await kosu(null)
  assert.equal(bosluk.code, 'BLUEPRINT_NO_GROUND')
})
