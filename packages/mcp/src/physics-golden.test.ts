// A09-3: serverless golden tests for the PATCHED prismarine-physics (vendor/yamalar/prismarine-physics-index.js).
// A fake world + PlayerState, tick by tick. Two layers:
//  1. vanilla invariants (jump first dy 0.42 / apex 1.2522, walk/sprint speed, step <= 0.6, no 0.42+step merge)
//  2. golden trajectories (fixtures/physics-golden.json, tolerance 1e-9; rewrite with UPDATE_GOLDEN=1)
// and proof that the old algorithms are told apart: env fallbacks (MCAI_STEP_OLD, MCAI_AXIS_XZ, MCAI_NO_XZ_OFFSET)
// and the unpatched upstream file (vendor/yamalar/prismarine-physics-index.orijinal.js) give different results.
// Golden = "current, Grim-accepted behaviour" (live package: live-grim-regresyon.ts), not an independent truth.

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
const patched = fromMineflayer('prismarine-physics')
const GOLDEN_FILE = join(repo, 'fixtures', 'physics-golden.json')
const ORIGINAL_FILE = join(repo, '..', 'vendor', 'yamalar', 'prismarine-physics-index.orijinal.js')

/** The unpatched upstream module, compiled next to the installed one so its relative requires resolve. */
function loadOriginal(): any {
  const m = new (Module as any)(join(dirname(physicsFile), '__orijinal.js'))
  m.filename = join(dirname(physicsFile), '__orijinal.js')
  m.paths = (Module as any)._nodeModulePaths(dirname(physicsFile))
  m._compile(readFileSync(ORIGINAL_FILE, 'utf8'), m.filename)
  return m.exports
}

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
const SLAB = stateOf('stone_slab', { type: 'bottom', waterlogged: 'false' })
const TIP = stateOf('pointed_dripstone', { thickness: 'tip', vertical_direction: 'up', waterlogged: 'false' })

type Layout = (x: number, y: number, z: number) => any
const world = (layout: Layout): any => ({
  getBlock: (pos: any) => {
    const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
    const b = layout(x, y, z) ?? (y < 60 ? STONE : AIR)
    const c = Object.create(b); c.position = new Vec3(x, y, z); return c
  }
})

interface Run { pos: number[][]; vel: number[][]; ground: boolean[]; sprint?: boolean[] }
interface Spec { x?: number; y?: number; z?: number; onGround?: boolean; yaw: number; ticks: number; layout?: Layout; controls: (t: number) => Partial<Record<'forward' | 'back' | 'left' | 'right' | 'jump' | 'sprint' | 'sneak', boolean>> }

function simulate(spec: Spec, lib: any = patched): Run {
  const w = world(spec.layout ?? (() => undefined))
  const physics = lib.Physics(mcData, w)
  const bot: any = {
    entity: { position: new Vec3(spec.x ?? 0.5, spec.y ?? 60, spec.z ?? 0.5), velocity: new Vec3(0, 0, 0), onGround: spec.onGround ?? true, isInWater: false, isInLava: false, isInWeb: false, isCollidedHorizontally: false, isCollidedVertically: true, elytraFlying: false, yaw: spec.yaw, pitch: 0, effects: {} },
    jumpTicks: 0, jumpQueued: false, fireworkRocketDuration: 0, inventory: { slots: [] }, game: { gameMode: 'survival' }, registry: mcData, version: '26.3', supportFeature: () => false
  }
  const run: Run = { pos: [], vel: [], ground: [] }
  for (let t = 0; t < spec.ticks; t++) {
    const c = { forward: false, back: false, left: false, right: false, jump: false, sprint: false, sneak: false, ...spec.controls(t) }
    const state = new lib.PlayerState(bot, c)
    physics.simulatePlayer(state, w).apply(bot)
    const p = bot.entity.position, v = bot.entity.velocity
    run.pos.push([p.x, p.y, p.z]); run.vel.push([v.x, v.y, v.z]); run.ground.push(Boolean(bot.entity.onGround))
    ;(run.sprint ??= []).push(Boolean(bot.entity.isSprinting))
  }
  return run
}

function withEnv<T>(env: Record<string, string>, fn: () => T): T {
  const saved: Record<string, string | undefined> = {}
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v }
  try { return fn() } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v } }
}

const maxDy = (run: Run, from = 60): number => { let prev = from, m = 0; for (const p of run.pos) { m = Math.max(m, (p[1] ?? 0) - prev); prev = p[1] ?? 0 } return m }
const JUMP = Math.fround(0.42)
const diff = (a: Run, b: Run): number => { let m = 0; a.pos.forEach((p, i) => p.forEach((x, k) => { m = Math.max(m, Math.abs(x - (b.pos[i]?.[k] ?? NaN))) })); return Number.isNaN(m) ? Infinity : m }

// Checkerboard of dripstone tips (0.6875 high) - the Gorev 4 "tarla" field.
const tarla: Layout = (x, y, z) => (y === 60 && x >= 2 && x % 2 === 0 && z % 2 === 0 ? TIP : undefined)
// One pointed-dripstone row the player rubs along (XZ offset per position).
const damla: Layout = (x, y, z) => (y === 60 && z === 1 && x >= 2 ? TIP : undefined)
// A lone stone pillar whose corner the player walks into diagonally (axis order).
const kose: Layout = (x, y, z) => (y >= 60 && y <= 61 && x === 3 && z === 2 ? STONE : undefined)
// Bottom slab step at x=3.
const basamak: Layout = (x, y) => (y === 60 && x >= 3 ? SLAB : undefined)

const SCENARIOS: Record<string, Spec> = {
  zipla: { yaw: -Math.PI / 2 - 0.7, ticks: 40, controls: () => ({ forward: true, jump: true }) },
  yerde_zipla: { yaw: 0, ticks: 14, controls: () => ({ jump: true }) },
  yuru: { yaw: -Math.PI / 2, ticks: 40, controls: () => ({ forward: true }) },
  kos: { yaw: -Math.PI / 2, ticks: 40, controls: () => ({ forward: true, sprint: true }) },
  // Walk mostly along +x with a small z component, then release: velocity decays with friction until the
  // 1.21.5 horizontal threshold zeroes x and z together.
  surtunme_dur: { yaw: -Math.PI / 2 - 0.05, ticks: 30, controls: (t) => ({ forward: t < 15 }) },
  tarla: { yaw: -Math.PI / 2 - 0.7, ticks: 60, layout: tarla, controls: () => ({ forward: true, jump: true }) },
  damla: { yaw: -Math.PI / 2 - 0.3, ticks: 60, layout: damla, controls: () => ({ forward: true }) },
  kose: { yaw: -Math.PI / 2 - 0.55, ticks: 30, layout: kose, controls: () => ({ forward: true, sprint: true }) },
  basamak: { yaw: -Math.PI / 2, ticks: 30, layout: basamak, controls: () => ({ forward: true }) }
}

const round = (run: Run): Run => ({ pos: run.pos.map((p) => p.map((x) => +x.toFixed(12))), vel: run.vel.map((v) => v.map((x) => +x.toFixed(12))), ground: run.ground })

// ---- Gorev 9: water (Grim 2.3.74 EntityFluidInteraction / PlayerBaseTick.updateFluidInteraction / MovementTicker) ----
const WATER_SRC = stateOf('water', { level: '0' })
const water = (level: number): any => stateOf('water', { level: String(level) })
const BUBBLE_UP = stateOf('bubble_column', { drag: 'false' })
const F08 = Math.fround(0.8)
const F04 = Math.fround(0.04)
// Aquifer: still source water two deep (y59-60) with a stone block at (1,60,0) that has water UNDER it.
// Vanilla/Grim: no current anywhere (a blocking neighbour is skipped). Upstream looked under the solid
// neighbour and pushed the idle player 0.014 a tick toward the stone (the Gorev 7 A1 "0.014 every tick").
const akifer: Layout = (x, y, z) => {
  const inside = Math.abs(x) <= 3 && Math.abs(z) <= 3
  if (Math.abs(x) === 4 || Math.abs(z) === 4) return y >= 59 && y <= 61 && Math.abs(x) <= 4 && Math.abs(z) <= 4 ? STONE : undefined
  if (!inside) return undefined
  if (y === 59) return WATER_SRC
  if (y === 60) return x === 1 && z === 0 ? STONE : WATER_SRC
  return undefined
}
// One-wide channel at y60 along +x (floor y59), walls at z=+-1; the player's cell x=0 has level L, level grows
// by one per block toward +x (source at the upstream end), so the flow in the cell is exactly +x.
const kanal = (L: number): Layout => (x, y, z) => {
  if (y < 60 || y > 61) return undefined
  if (Math.abs(z) === 1) return STONE
  if (z !== 0 || y !== 60) return undefined
  const lv = L + x
  if (lv < 0) return STONE
  return lv <= 7 ? water(lv) : undefined
}
// Single cell of thin flowing water (level 6, height 2/9) boxed in by stone: no current.
const sig: Layout = (x, y, z) => (y === 60 && x === 0 && z === 0 ? water(6) : y >= 60 && y <= 61 && Math.abs(x) + Math.abs(z) === 1 ? STONE : undefined)
// Deep pool y60-62.
const havuz: Layout = (x, y, z) => {
  if (y < 60 || y > 63) return undefined
  if (Math.abs(x) === 4 || Math.abs(z) === 4) return Math.abs(x) <= 4 && Math.abs(z) <= 4 ? STONE : undefined
  return Math.abs(x) <= 3 && Math.abs(z) <= 3 && y <= 62 ? WATER_SRC : undefined
}
// One deep pool (x -3..0) with a stone bank at x >= 1 (top at 61).
const kiyi: Layout = (x, y, z) => {
  if (y === 60 && x >= 1) return STONE
  if (y === 60 && x >= -3 && Math.abs(z) <= 2) return WATER_SRC
  if (y >= 60 && y <= 61 && (x === -4 || Math.abs(z) === 3) && x <= 0) return STONE
  return undefined
}
// Upward bubble column (soul sand below) y60-62, stone around, air above.
const kabarcik: Layout = (x, y, z) => (x === 0 && z === 0 && y >= 60 && y <= 62 ? BUBBLE_UP : y >= 60 && y <= 63 && Math.abs(x) + Math.abs(z) === 1 ? STONE : undefined)

const SU: Record<string, Spec> = {
  su_akifer_bosta: { y: 59, yaw: 0, ticks: 20, layout: akifer, controls: () => ({}) },
  ...Object.fromEntries([1, 2, 3, 4, 5, 6, 7].map((L) => [`su_akinti_${L}`, { yaw: 0, ticks: 3, layout: kanal(L), controls: () => ({}) } as Spec])),
  su_yuzey_zipla: { yaw: 0, ticks: 40, layout: havuz, controls: () => ({ jump: true }) },
  su_sig_zipla: { yaw: 0, ticks: 12, layout: sig, controls: () => ({ jump: true }) },
  su_kiyi_cikis: { x: -0.5, yaw: -Math.PI / 2, ticks: 60, layout: kiyi, controls: () => ({ forward: true, jump: true }) },
  su_kabarcik: { yaw: 0, ticks: 30, layout: kabarcik, controls: () => ({}) },
  su_kos: { yaw: -Math.PI / 2, ticks: 20, layout: havuz, x: -2.5, controls: () => ({ forward: true, sprint: true }) },
  su_egil_bat: { y: 61, onGround: false, yaw: 0, ticks: 10, layout: havuz, controls: () => ({ sneak: true }) },
  su_dusus_akinti: { y: 60.95, onGround: false, yaw: 0, ticks: 8, layout: kanal(2), controls: () => ({}) }
}
Object.assign(SCENARIOS, SU)

test('water: still aquifer water does not push an idle player (upstream pushed 0.014/tick toward the wall)', () => {
  const run = simulate(SU.su_akifer_bosta!)
  for (const p of run.pos) { assert.equal(p[0], 0.5); assert.equal(p[2], 0.5); assert.ok(Math.abs((p[1] ?? 0) - 59) < 1e-9) }
  const old = withEnv({ MCAI_WATER_PUSH_LEGACY: '1' }, () => simulate(SU.su_akifer_bosta!))
  assert.ok((old.pos[4]?.[0] ?? 0) - 0.5 > 0.01, `legacy x ${old.pos[4]?.[0]}`)
})

test('water: flowing current per level 1-7 = player rule (average, depth<0.4 scale, min 0.0045) x 0.014', () => {
  for (let L = 1; L <= 7; L++) {
    const run = simulate(SU[`su_akinti_${L}`]!)
    const depth = (8 - L) / 9
    const p = 0.014 * (depth < 0.4 ? depth : 1)
    let x = 0.5, vx = 0
    for (let t = 0; t < 3; t++) {
      const push = Math.abs(vx) < 0.003 && p < 0.0045 ? 0.0045 : p
      vx += push; x += vx; vx *= F08
      assert.ok(Math.abs((run.pos[t]?.[0] ?? 0) - x) < 1e-9, `L${L} tick ${t} x ${run.pos[t]?.[0]} != ${x}`)
      assert.ok(Math.abs((run.vel[t]?.[0] ?? 0) - vx) < 1e-9, `L${L} tick ${t} vx`)
      assert.equal(run.pos[t]?.[2], 0.5)
    }
  }
  const old = withEnv({ MCAI_WATER_PUSH_LEGACY: '1' }, () => simulate(SU.su_akinti_6!))
  assert.ok(Math.abs((old.pos[0]?.[0] ?? 0) - 0.514) < 1e-9, 'legacy normalises x 0.014')
})

test('water: jumping in deep water is +0.04F (jumpInLiquid), in water <= 0.4 deep on the ground a 0.42 jump', () => {
  const deep = simulate(SU.su_yuzey_zipla!)
  assert.ok(Math.abs((deep.pos[0]?.[1] ?? 0) - 60 - F04) < 1e-12, `deep first dy ${(deep.pos[0]?.[1] ?? 0) - 60}`)
  assert.ok(Math.abs((deep.vel[0]?.[1] ?? 0) - (F04 * F08 - 0.005)) < 1e-12)
  const top = Math.max(...deep.pos.map((p) => p[1] ?? 0))
  // rises to the surface (6/9.. top of the y62 source at 62.889) and bobs a little above it
  assert.ok(top > 62 && top < 63.5, `surface bob top ${top}`)
  const thin = simulate(SU.su_sig_zipla!)
  assert.ok(Math.abs((thin.pos[0]?.[1] ?? 0) - 60 - JUMP) < 1e-12, `thin first dy ${(thin.pos[0]?.[1] ?? 0) - 60}`)
  assert.ok(Math.abs((thin.vel[0]?.[1] ?? 0) - (JUMP * F08 - 0.005)) < 1e-12)
  const old = withEnv({ MCAI_WATER_JUMP_LEGACY: '1' }, () => simulate(SU.su_sig_zipla!))
  assert.ok(Math.abs((old.pos[0]?.[1] ?? 0) - 60.04) < 1e-9, 'legacy +0.04')
})

test('water: swimming into a bank hops out (y velocity 0.3F) and ends on the bank', () => {
  const run = simulate(SU.su_kiyi_cikis!)
  assert.ok(run.vel.some((v) => v[1] === Math.fround(0.3)), 'no 0.3F hop')
  assert.ok(run.pos.some((p, i) => run.ground[i] && (p[0] ?? 0) > 1.3 && Math.abs((p[1] ?? 0) - 61) < 1e-9), 'never stood on the bank')
})

test('water: bubble column (up) applies after friction, once per column cell in the box (1.21.2+ block effects)', () => {
  const run = simulate(SU.su_kabarcik!)
  let y = 60, vy = 0
  for (let t = 0; t < 3; t++) {
    const falling = vy <= 0
    y += vy
    vy *= F08
    vy = falling && Math.abs(vy - 0.005) >= 0.003 && Math.abs(vy - 0.005) < 0.003 ? -0.003 : vy - 0.005
    const cells = Math.floor(y + 1.8 - 0.001) - Math.floor(y + 0.001) + 1
    const lowest = Math.floor(y + 0.001)
    // the top column cell (y62) has air above: surface rule +0.1 (max 1.8)
    for (let c = 0; c < cells; c++) vy = lowest + c === 62 ? Math.min(1.8, vy + 0.1) : lowest + c < 62 ? Math.min(0.7, vy + 0.06) : vy
    assert.ok(Math.abs((run.pos[t]?.[1] ?? 0) - y) < 1e-9, `tick ${t} y ${run.pos[t]?.[1]} != ${y}`)
    assert.ok(Math.abs((run.vel[t]?.[1] ?? 0) - vy) < 1e-9, `tick ${t} vy ${run.vel[t]?.[1]} != ${vy}`)
  }
  const old = withEnv({ MCAI_BUBBLE_LEGACY: '1' }, () => simulate(SU.su_kabarcik!))
  assert.ok(Math.abs((old.vel[0]?.[1] ?? 0) - (run.vel[0]?.[1] ?? 0)) > 0.01, 'legacy order differs')
})

test('water: no sprint in water (vanilla stops it at the surface, Grim SprintG); sneaking sinks 0.04F', () => {
  const run = simulate(SU.su_kos!)
  assert.ok(run.sprint!.every((s) => !s), 'sprinting in water')
  const old = withEnv({ MCAI_WATER_SPRINT_LEGACY: '1' }, () => simulate(SU.su_kos!))
  assert.ok(old.sprint!.some((s) => s), 'legacy keeps sprint')
  const sink = simulate(SU.su_egil_bat!)
  assert.ok(Math.abs((sink.pos[0]?.[1] ?? 0) - (61 - F04)) < 1e-12, `sneak first y ${sink.pos[0]?.[1]}`)
  assert.ok(Math.abs((sink.vel[0]?.[1] ?? 0) - (-F04 * F08 - 0.005)) < 1e-12)
  const noSink = withEnv({ MCAI_WATER_SNEAK_LEGACY: '1' }, () => simulate(SU.su_egil_bat!))
  assert.equal(noSink.pos[0]?.[1], 61)
})

test('water: falling into a current pushes after the move on the entry tick (26.1-26.3 post-move fluid update)', () => {
  const run = simulate(SU.su_dusus_akinti!)
  // ticks 0-2 in the air (feet above the 6/9 surface), tick 3 enters: current 0.014 x depth 0.18 -> raised to
  // 0.0045 (still), then air friction 0.91
  const entry = run.vel.findIndex((_, i) => (run.pos[i]?.[1] ?? 99) <= 60 + 6 / 9)
  assert.equal(entry, 3)
  assert.ok(Math.abs((run.vel[entry]?.[0] ?? 0) - 0.0045 * 0.91) < 1e-12, `entry vx ${run.vel[entry]?.[0]}`)
  assert.equal(run.pos[entry]?.[0], 0.5)
  const old = withEnv({ MCAI_WATER_PUSH_LEGACY: '1' }, () => simulate(SU.su_dusus_akinti!))
  assert.equal(old.vel[entry]?.[0], 0)
})

test('vanilla jump: first tick dy 0.42 (float), apex 1.2522 (flat ground)', () => {
  const run = simulate(SCENARIOS.yerde_zipla!)
  assert.ok(Math.abs((run.pos[0]?.[1] ?? 0) - 60 - Math.fround(0.42)) < 1e-12, `first dy ${(run.pos[0]?.[1] ?? 0) - 60}`)
  const apex = Math.max(...run.pos.map((p) => p[1] ?? 0)) - 60
  assert.ok(Math.abs(apex - 1.2522) < 1e-4, `apex ${apex}`)
})

test('walk / sprint ground speed: vanilla 0.2158 and 0.2806 blocks per tick', () => {
  const speed = (run: Run): number => { const a = run.pos[38]!, b = run.pos[39]!; return Math.hypot(b[0]! - a[0]!, b[2]! - a[2]!) }
  assert.ok(Math.abs(speed(simulate(SCENARIOS.yuru!)) - 0.21585) < 0.001)
  assert.ok(Math.abs(speed(simulate(SCENARIOS.kos!)) - 0.2806) < 0.001)
})

test('step: a bottom slab is walked up (<= 0.6 per tick) without jumping', () => {
  const run = simulate(SCENARIOS.basamak!)
  assert.ok(maxDy(run) <= 0.6 + 1e-9)
  assert.ok(Math.abs((run.pos.at(-1)?.[1] ?? 0) - 60.5) < 1e-9, `end y ${run.pos.at(-1)?.[1]}`)
})

test('1.21 step algorithm: no jump+step merge on 0.6875 dripstone tips; MCAI_STEP_OLD=1 merges (> 0.42)', () => {
  const now = simulate(SCENARIOS.tarla!)
  assert.ok(maxDy(now) <= JUMP + 1e-12, `patched max dy ${maxDy(now)}`)
  const old = withEnv({ MCAI_STEP_OLD: '1' }, () => simulate(SCENARIOS.tarla!))
  assert.ok(maxDy(old) > 0.5, `MCAI_STEP_OLD max dy ${maxDy(old)}`)
})

test('old behaviour flags and the upstream file are told apart from the golden runs', { skip: !existsSync(ORIGINAL_FILE) && 'upstream original not shipped (open-source layout)' }, () => {
  const original = loadOriginal()
  assert.ok(diff(simulate(SCENARIOS.damla!), withEnv({ MCAI_NO_XZ_OFFSET: '1' }, () => simulate(SCENARIOS.damla!))) > 1e-3, 'XZ offset')
  assert.ok(diff(simulate(SCENARIOS.kose!), withEnv({ MCAI_AXIS_XZ: '1' }, () => simulate(SCENARIOS.kose!))) > 1e-3, 'axis order')
  assert.ok(diff(simulate(SCENARIOS.surtunme_dur!), simulate(SCENARIOS.surtunme_dur!, original)) > 1e-6, '9e-6 horizontal threshold')
  assert.ok(diff(simulate(SCENARIOS.damla!), simulate(SCENARIOS.damla!, original)) > 1e-3, 'upstream dripstone')
})

test('golden trajectories (fixtures/physics-golden.json; UPDATE_GOLDEN=1 rewrites)', () => {
  const runs: Record<string, Run> = {}
  // FIZIK_ALTIN_ORIJINAL=1: run the golden comparison against the unpatched upstream file (must go red).
  const lib = process.env.FIZIK_ALTIN_ORIJINAL === '1' ? loadOriginal() : patched
  for (const [name, spec] of Object.entries(SCENARIOS)) runs[name] = round(simulate(spec, lib))
  if (process.env.UPDATE_GOLDEN === '1' || !existsSync(GOLDEN_FILE)) {
    if (process.env.UPDATE_GOLDEN !== '1') assert.fail(`golden file missing: ${GOLDEN_FILE} (run once with UPDATE_GOLDEN=1)`)
    writeFileSync(GOLDEN_FILE, JSON.stringify({ aciklama: 'A09-3 physics-golden.test.ts: yamali prismarine-physics tik tik konum/hiz (26.3). Yenile: UPDATE_GOLDEN=1', runs }, null, 0).replace(/\],\[/g, '],\n['))
    return
  }
  const golden = JSON.parse(readFileSync(GOLDEN_FILE, 'utf8')).runs as Record<string, Run>
  for (const [name, run] of Object.entries(runs)) {
    const g = golden[name]
    assert.ok(g, `golden run missing: ${name}`)
    assert.equal(run.pos.length, g.pos.length, name)
    run.pos.forEach((p, i) => p.forEach((x, k) => {
      const want = g.pos[i]?.[k] ?? NaN
      assert.ok(Math.abs(x - want) <= 1e-9, `${name} tick ${i} axis ${k}: ${x} != ${want}`)
    }))
    assert.deepEqual(run.ground, g.ground, `${name} onGround`)
  }
})
