// Gorev 10 SU: sunucusuz kapi, yamali prismarine-physics'in su/kabarcik duzeltmeleri (vendor/yamalar/prismarine-physics-index.js).
// Sahte dunya + PlayerState, tik tik (physics-golden.test.ts ile ayni duzen; o dosyaya dokunulmaz).
// Altin izler: fixtures/physics-g10-water.json (tolerans 1e-9; UPDATE_GOLDEN=1 ile yeniden yazilir).
//  - kabarcik_magma_inis: magma (asagi) sutununda inis. Grim BlockEffectsResolverV1_21_10.forEachBlockIntersectedBetween
//    hucreleri hareket yonunde gezer (dy < 0: ustten alta). Yuzey hucresi (ustu hava, tavan -0.9) once, ic hucreler -0.3'te
//    keser. Eski alttan-uste sira -0.33 veriyordu (canli: Grim Simulation 0.03, notlar/gorev10/su/olcum/kb2-tppos).
//    Geri donus: MCAI_BUBBLE_ORDER_LEGACY=1 (kirmizi vermeli).

import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rootRequire = createRequire(join(repo, 'package.json'))
const fromMineflayer = createRequire(rootRequire.resolve('mineflayer/package.json'))
const mcData = rootRequire('minecraft-data')('26.3')
const Block = fromMineflayer('prismarine-block')('26.3')
const { Vec3 } = rootRequire('vec3')
const physicsLib = fromMineflayer('prismarine-physics')
const GOLDEN_FILE = join(repo, 'fixtures', 'physics-g10-water.json')

const stateOf = (name: string, props: Record<string, string> = {}): any => {
  const b = mcData.blocksByName[name]
  for (let s = b.minStateId; s <= b.maxStateId; s++) {
    const block = Block.fromStateId(s, 0)
    const p = block.getProperties()
    if (Object.entries(props).every(([k, v]) => String(p[k]) === v)) return block
  }
  throw new Error(`state not found: ${name} ${JSON.stringify(props)}`)
}
const STONE = stateOf('stone')
const AIR = stateOf('air')
const BUBBLE_DOWN = stateOf('bubble_column', { drag: 'true' })
const BUBBLE_UP = stateOf('bubble_column', { drag: 'false' })

type Layout = (x: number, y: number, z: number) => any
const world = (layout: Layout): any => ({
  getBlock: (pos: any) => {
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    const b = layout(x, y, z) ?? (y < 40 ? STONE : AIR)
    const c = Object.create(b); c.position = new Vec3(x, y, z); return c
  }
})

interface Run { pos: number[][]; vel: number[][]; ground: boolean[] }
interface Spec { x?: number; y: number; z?: number; vy?: number; yaw?: number; ticks: number; layout: Layout; controls?: (t: number) => Record<string, boolean> }

function simulate (spec: Spec): Run {
  const w = world(spec.layout)
  const physics = physicsLib.Physics(mcData, w)
  const bot: any = {
    entity: { position: new Vec3(spec.x ?? 0.5, spec.y, spec.z ?? 0.5), velocity: new Vec3(0, spec.vy ?? 0, 0), onGround: false, isInWater: false, isInLava: false, isInWeb: false, isCollidedHorizontally: false, isCollidedVertically: false, elytraFlying: false, yaw: spec.yaw ?? -Math.PI / 2, pitch: 0, effects: {} },
    jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0, inventory: { slots: [] }, game: { gameMode: 'survival' }, registry: mcData, version: '26.3', supportFeature: () => false
  }
  const run: Run = { pos: [], vel: [], ground: [] }
  for (let t = 0; t < spec.ticks; t++) {
    const c = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false, ...(spec.controls?.(t) ?? {}) }
    const state = new physicsLib.PlayerState(bot, c)
    physics.simulatePlayer(state, w).apply(bot)
    const p = bot.entity.position, v = bot.entity.velocity
    run.pos.push([p.x, p.y, p.z]); run.vel.push([v.x, v.y, v.z]); run.ground.push(Boolean(bot.entity.onGround))
  }
  return run
}

function withEnv<T> (env: Record<string, string>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v }
  try { return fn() } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}

// 1x1 kuyu: x=0,z=0 hucresinde y50..62 sutun (y62 yuzey hucresi, ustu y63 hava), etrafi tas, tabani y49 tas.
const kuyu = (sutun: any): Layout => (x, y, z) => {
  if (x === 0 && z === 0) return y >= 50 && y <= 62 ? sutun : y === 49 ? STONE : undefined
  return Math.abs(x) <= 1 && Math.abs(z) <= 1 && y >= 49 && y <= 63 ? STONE : undefined
}
// Selale cikisi: dusen su sutunu (0,50..52,0; seviye 8, etrafi tas -> dikey akinti -0,014), +x yonunde tas basamak y<=52.
const WATER_FALL = stateOf('water', { level: '8' })
const selale: Layout = (x, y, z) => {
  if (x === 0 && z === 0) return y >= 50 && y <= 52 ? WATER_FALL : y === 49 ? STONE : undefined
  if (x === 1 && z === 0) return y >= 49 && y <= 52 ? STONE : undefined
  return Math.abs(x) <= 1 && Math.abs(z) <= 1 && y >= 49 && y <= 52 ? STONE : undefined
}
const SPECS: Record<string, Spec> = {
  // Su yuzeyinde basamaga ileri+zipla: yuzme sicramasi (0,3F) ve sonraki tik (Grim: y tam 0,3F, taban tik itmesi yok).
  selale_sicrama: { x: 0.69, y: 52.3, ticks: 14, layout: selale, controls: () => ({ forward: true, jump: true }) },
  // Yuzeyden (ust hucre y62 kutuda) inis: ilk tiklerde kutu yuzey + 2 ic hucreyi kapsar ve hiz -0.3 tavanina ulasir.
  kabarcik_magma_inis: { y: 61.4, vy: -0.2, ticks: 12, layout: kuyu(BUBBLE_DOWN) },
  // Yukari sutunda yukselis (dy > 0: alttan uste, eski sirayla ayni) - degismemeli.
  kabarcik_ruh_kumu_yukselis: { y: 50.0, ticks: 20, layout: kuyu(BUBBLE_UP) }
}

const round = (run: Run): Run => ({ pos: run.pos.map((p) => p.map((x) => +x.toFixed(12))), vel: run.vel.map((v) => v.map((x) => +x.toFixed(12))), ground: run.ground })
const maxDiff = (a: number[][], b: number[][]): number => { let m = 0; a.forEach((r, i) => r.forEach((x, k) => { m = Math.max(m, Math.abs(x - (b[i]?.[k] ?? NaN))) })); return Number.isNaN(m) ? Infinity : m }

test('kabarcik: magma sutununda inerken hiz -0.3 altina inmez (yuzey hucresi once, Grim hareket yonu sirasi)', () => {
  const run = simulate(SPECS.kabarcik_magma_inis!)
  // Kutu ic hucrelerdeyken tavan -0.3; yuzey hucresi once uygulandigi icin -0.33 olusmaz.
  const minVy = Math.min(...run.vel.map((v) => v[1]!))
  assert.ok(minVy >= -0.3 - 1e-12, `min vy ${minVy}`)
  const old = withEnv({ MCAI_BUBBLE_ORDER_LEGACY: '1' }, () => simulate(SPECS.kabarcik_magma_inis!))
  const oldMin = Math.min(...old.vel.map((v) => v[1]!))
  assert.ok(oldMin < -0.3 - 0.01, `eski sira -0.33'e inmeli (kirmizi kanit), min vy ${oldMin}`)
})

test('kabarcik: ruh kumu sutununda yukselis sirasi degismedi (dy > 0)', () => {
  const run = simulate(SPECS.kabarcik_ruh_kumu_yukselis!)
  const old = withEnv({ MCAI_BUBBLE_ORDER_LEGACY: '1' }, () => simulate(SPECS.kabarcik_ruh_kumu_yukselis!))
  assert.equal(maxDiff(run.pos, old.pos), 0)
  assert.ok(run.pos[run.pos.length - 1]![1]! > 52, 'yukari itildi')
})

test('selale: yuzme sicramasindan sonraki tik dikey hiz 0,3F (taban tik akintisi y\'ye eklenmez, Grim Swimhop)', () => {
  const run = simulate(SPECS.selale_sicrama!)
  const hop = run.vel.findIndex((v) => v[1] === Math.fround(0.3))
  assert.ok(hop >= 0 && hop + 1 < run.pos.length, `sicrama yok: ${JSON.stringify(run.vel.map((v) => v[1]))}`)
  const dy = run.pos[hop + 1]![1]! - run.pos[hop]![1]!
  // ziplama basili: 0,3F + suda ziplama 0,04F (Grim Swimhop + addJumpsToPossibilities)
  const beklenen = Math.fround(0.3) + Math.fround(0.04)
  assert.ok(Math.abs(dy - beklenen) < 1e-9, `sicrama sonrasi dy ${dy}`)
  const old = withEnv({ MCAI_SWIM_HOP_LEGACY: '1' }, () => simulate(SPECS.selale_sicrama!))
  const dyOld = old.pos[hop + 1]![1]! - old.pos[hop]![1]!
  assert.ok(Math.abs(dyOld - beklenen) > 0.005, `eski davranis akintiyi eklemeli (kirmizi kanit), dy ${dyOld}`)
})

test('altin izler: fixtures/physics-g10-water.json (1e-9)', () => {
  const now: Record<string, Run> = {}
  for (const [k, s] of Object.entries(SPECS)) now[k] = round(simulate(s))
  if (process.env.UPDATE_GOLDEN === '1' || !existsSync(GOLDEN_FILE)) {
    writeFileSync(GOLDEN_FILE, JSON.stringify({ aciklama: 'Gorev 10 SU altin izleri (physics-g10-water.test.ts); UPDATE_GOLDEN=1 ile yazilir', izler: now }, null, 1) + '\n')
  }
  const golden = JSON.parse(readFileSync(GOLDEN_FILE, 'utf8')).izler as Record<string, Run>
  for (const k of Object.keys(SPECS)) {
    assert.ok(golden[k], `altin iz yok: ${k}`)
    assert.ok(maxDiff(now[k]!.pos, golden[k]!.pos) < 1e-9, `${k} konum`)
    assert.ok(maxDiff(now[k]!.vel, golden[k]!.vel) < 1e-9, `${k} hiz`)
  }
})
