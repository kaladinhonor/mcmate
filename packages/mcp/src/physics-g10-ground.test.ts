// Gorev 10 ZEMIN: sunucusuz kapi, yamali prismarine-physics (vendor/yamalar/prismarine-physics-index.js) kuru zemin.
//  1. Carpisma epsilon'u (G5 D5): z=512,3'teki oyuncunun kutusu 511,99999999999994'ten baslar; z=511 blogunun yuzu
//     (512) Grim/vanilla icin "temas" (COLLISION_EPSILON 1e-7), lib/aabb.js icin "ic ice" sayiliyordu -> duvara yuruyordu.
//  2. Egilme yavaslamasi bir tik gecikmeli (A04-6): shift'e basilan ilk tik yavaslamaz, birakilan ilk tik hala yavas.
// Altin izler fixtures/physics-g10-ground.json (1e-9; UPDATE_GOLDEN=1 yeniden yazar).
import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import Module, { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rootRequire = createRequire(join(repo, 'package.json'))
const fromMineflayer = createRequire(rootRequire.resolve('mineflayer/package.json'))
const mcData = rootRequire('minecraft-data')('26.3')
const Block = fromMineflayer('prismarine-block')('26.3')
const { Vec3 } = rootRequire('vec3')
const physicsFile = fromMineflayer.resolve('prismarine-physics')
const lib = fromMineflayer('prismarine-physics')
const GOLDEN_FILE = join(repo, 'fixtures', 'physics-g10-ground.json')

const stateOf = (name: string): any => Block.fromStateId(mcData.blocksByName[name].minStateId, 0)
const STONE = stateOf('stone')
const AIR = stateOf('air')
const TERRACOTTA = stateOf('terracotta')

type Layout = (x: number, y: number, z: number) => any
const world = (layout: Layout): any => ({
  getBlock: (pos: any) => {
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    const b = layout(x, y, z) ?? (y < 60 ? STONE : AIR)
    const c = Object.create(b); c.position = new Vec3(x, y, z); return c
  }
})
type Keys = Partial<Record<'forward' | 'back' | 'left' | 'right' | 'jump' | 'sprint' | 'sneak', boolean>>
interface Run { pos: number[][]; vel: number[][] }
function simulate (spec: { x: number; z: number; yaw: number; ticks: number; layout?: Layout; controls: (t: number) => Keys }): Run {
  const w = world(spec.layout ?? (() => undefined))
  const physics = lib.Physics(mcData, w)
  const bot: any = {
    entity: { position: new Vec3(spec.x, 60, spec.z), velocity: new Vec3(0, 0, 0), onGround: true, isInWater: false, isInLava: false, isInWeb: false, isCollidedHorizontally: false, isCollidedVertically: true, elytraFlying: false, yaw: spec.yaw, pitch: 0, effects: {} },
    jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0, inventory: { slots: [] }, game: { gameMode: 'survival' }, registry: mcData, version: '26.3', supportFeature: () => false
  }
  const run: Run = { pos: [], vel: [] }
  for (let t = 0; t < spec.ticks; t++) {
    const c = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false, ...spec.controls(t) }
    physics.simulatePlayer(new lib.PlayerState(bot, c), w).apply(bot)
    const p = bot.entity.position, v = bot.entity.velocity
    run.pos.push([p.x, p.y, p.z]); run.vel.push([v.x, v.y, v.z])
  }
  return run
}
function withEnv<T> (env: Record<string, string>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v }
  try { return fn() } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}
/** lib/aabb.js as shipped (exact comparisons), compiled fresh so the epsilon prototype patch does not apply. */
function freshAabb (): any {
  const f = join(dirname(physicsFile), 'lib', 'aabb.js')
  const m = new (Module as any)(f + '.g10'); m.filename = f + '.g10'; m.paths = (Module as any)._nodeModulePaths(dirname(f))
  m._compile(readFileSync(f, 'utf8'), m.filename)
  return m.exports
}

// z=511'de 1 yuksek terracotta duvar (x 0..9), oyuncu x 4,22404905564395 z 512,3 (D5 giris konumu gibi), kuzeye (-z) bakar.
const duvar: Layout = (x, y, z) => (y === 60 && z === 511 && x >= 0 && x <= 9 ? TERRACOTTA : undefined)
const SC: Record<string, () => Run> = {
  yuz_kuzey: () => simulate({ x: 4.22404905564395, z: 512.3, yaw: 0, ticks: 20, layout: duvar, controls: () => ({ forward: true }) }),
  yuz_capraz: () => simulate({ x: 4.22404905564395, z: 512.3, yaw: Math.PI / 4, ticks: 20, layout: duvar, controls: () => ({ forward: true }) }),
  // 10 tik ileri (+x), sonra ayni tikte egilerek geri 6 tik, sonra yalniz geri 4 tik (pathfinder moveToEdge benzeri)
  egil_geri: () => simulate({ x: 0.5, z: 0.5, yaw: -Math.PI / 2, ticks: 20, controls: (t) => (t < 10 ? { forward: true } : t < 16 ? { back: true, sneak: true } : { back: true }) })
}

test('zemin: z=512,3 oyuncu z=511 blogunun yuzune (512) yaslanir, icine yurumez (D5)', () => {
  for (const k of ['yuz_kuzey', 'yuz_capraz']) {
    const r = SC[k]!()
    for (const p of r.pos) assert.ok((p[2] ?? 0) - 0.3 >= 512 - 1e-7, `${k}: z ${p[2]} duvarin icinde`)
  }
  // capraz: duvar boyunca (+x... yaw PI/4 = -x,-z) kayar
  const c = SC.yuz_capraz!()
  assert.ok(Math.abs((c.pos.at(-1)?.[0] ?? 0) - 4.22404905564395) > 1, 'duvar boyunca kaymadi')
})

test('zemin: AABB epsilon Grim SimpleCollisionBox.collideZ ile ayni, eski lib/aabb.js farkli', () => {
  const AABB = fromMineflayer('prismarine-physics/lib/aabb')
  const blok = new AABB(4, 60, 511, 5, 61, 512)
  const oyuncu = new AABB(-0.3, 0, -0.3, 0.3, 1.8, 0.3).offset(4.22404905564395, 60, 512.3)
  assert.ok(oyuncu.minZ < 512, 'test kosulu: kutu 512nin hemen altindan baslamali')
  const yeni = blok.computeOffsetZ(oyuncu, -0.098)
  assert.ok(Math.abs(yeni) < 1e-7, `yeni: ${yeni}`)
  const Eski = freshAabb()
  const eski = new Eski(4, 60, 511, 5, 61, 512).computeOffsetZ(new Eski(-0.3, 0, -0.3, 0.3, 1.8, 0.3).offset(4.22404905564395, 60, 512.3), -0.098)
  assert.equal(eski, -0.098, 'eski aabb yuzu kacirmaliydi')
  // 1e-7'den az yan temas carpisma sayilmaz (Grim: diger eksenlerde > 1e-7 ortusme)
  const yan = new AABB(5 - 0.5e-7, 60, 511, 6, 61, 512)
  assert.equal(yan.computeOffsetZ(new AABB(4.4, 60, 512, 5, 61.8, 512.6), -0.1), -0.1)
})

test('zemin: egilme yavaslamasi bir tik gecikmeli (A04-6)', () => {
  const yeni = SC.egil_geri!()
  const referansGeri = simulate({ x: 0.5, z: 0.5, yaw: -Math.PI / 2, ticks: 11, controls: (t) => (t < 10 ? { forward: true } : { back: true }) })
  const dx = (r: Run, t: number): number => (r.pos[t]?.[0] ?? 0) - (r.pos[t - 1]?.[0] ?? 0)
  // basildigi ilk tik (t=10): yavaslamamis geri ile ayni
  assert.ok(Math.abs(dx(yeni, 10) - dx(referansGeri, 10)) < 1e-12, `ilk egilme tiki ${dx(yeni, 10)} vs ${dx(referansGeri, 10)}`)
  // ikinci tik: yavas (hiz farki = ivme 0.098*0.3)
  const ivme2 = yeni.vel[10]?.[0] ?? 0 // onceki tikin sonundaki hiz (surtunme uygulanmis) + bu tikin ivmesi = hareket
  assert.ok(Math.abs(dx(yeni, 11) - ivme2 - -0.098 * 0.3) < 2e-6, `ikinci tik ivmesi ${dx(yeni, 11) - ivme2}`)
  // birakilan ilk tik (t=16) hala yavas
  const iv16 = dx(yeni, 16) - (yeni.vel[15]?.[0] ?? 0)
  assert.ok(Math.abs(iv16 - -0.098 * 0.3) < 2e-6, `birakilan ilk tik ivmesi ${iv16}`)
  const iv17 = dx(yeni, 17) - (yeni.vel[16]?.[0] ?? 0)
  assert.ok(Math.abs(iv17 - -0.098) < 2e-6, `birakmadan sonraki tik ivmesi ${iv17}`)
  // eski davranis: ilk tik yavas -> farkli
  const eski = withEnv({ MCAI_SNEAK_DELAY_LEGACY: '1' }, () => SC.egil_geri!())
  assert.ok(Math.abs(dx(eski, 10) - dx(yeni, 10)) > 0.05, 'MCAI_SNEAK_DELAY_LEGACY=1 ayni sonucu verdi')
})

test('zemin: altin izler (fixtures/physics-g10-ground.json)', () => {
  const now: Record<string, Run> = {}
  for (const [k, f] of Object.entries(SC)) now[k] = f()
  if (process.env.UPDATE_GOLDEN === '1' || !existsSync(GOLDEN_FILE)) {
    writeFileSync(GOLDEN_FILE, JSON.stringify(now, null, 1))
    return
  }
  const gold = JSON.parse(readFileSync(GOLDEN_FILE, 'utf8')) as Record<string, Run>
  for (const k of Object.keys(SC)) {
    const a = now[k]!, b = gold[k]
    assert.ok(b, `altin iz yok: ${k}`)
    a.pos.forEach((p, i) => p.forEach((x, j) => assert.ok(Math.abs(x - (b!.pos[i]?.[j] ?? NaN)) < 1e-9, `${k} tik ${i} eksen ${j}: ${x} vs ${b!.pos[i]?.[j]}`)))
  }
})
