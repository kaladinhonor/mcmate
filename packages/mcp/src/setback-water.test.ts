// Gorev 9 (madde 5): su savunma katmani - bekcide VL butcesi, sudan kiyiya kisa cikis, nefes kapisi,
// mesaj. Saat enjekte edilir; Mineflayer botu yerine sahte EventEmitter + blok haritasi.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import {
  SETBACK_CRITICAL_AIR, SetbackStormDetector, attachSetbackGuard, botInWater, emergencyMoveAllowed, holdBlocksSwimJump,
  setbackHoldView, setbackStormMessage, setbackWaterExitEnabled, waterExitCells, waterExitStep, type SetbackStormInfo
} from './setback-storm.js'

const clock = (start = 1_000_000) => {
  let t = start
  return { now: () => t, advance: (ms: number) => { t += ms } }
}
const small = () => ({ dist: 0.014, horiz: 0.014, dy: 0, controls: '-' })
const burst = (d: SetbackStormDetector, c: ReturnType<typeof clock>): SetbackStormInfo | undefined => {
  let storm: SetbackStormInfo | undefined
  for (let i = 0; i < 5; i++) { const r = d.record(small()); if (r.counted && r.storm) storm = r.storm; c.advance(50) }
  return storm
}

test("VL butcesi: 5 sn icinde 2. firtina 'critical', tutma hemen azami (8 sn); seyrek firtinada yok", () => {
  const c = clock()
  const d = new SetbackStormDetector({ graceMs: 0 }, c.now)
  const first = burst(d, c)
  assert.ok(first)
  assert.equal(first.budget, undefined)
  assert.equal(first.holdMs, 1_500)
  c.advance(1_500) // B': ikinci firtina birinciden 1,7 sn sonra
  const second = burst(d, c)
  assert.ok(second)
  assert.equal(second.budget, 'critical')
  assert.equal(second.holdMs, 8_000)
  // seyrek: 10 sn arayla (30 sn tekrar penceresinde ama 5 sn butce penceresi disinda)
  const c2 = clock()
  const d2 = new SetbackStormDetector({ graceMs: 0 }, c2.now)
  burst(d2, c2)
  c2.advance(10_000)
  const later = burst(d2, c2)
  assert.ok(later)
  assert.equal(later.budget, undefined)
  assert.equal(later.holdMs, 3_000, 'eski tekrar kurali (iki kat) korunur')
})

test('SETBACK_STORM mesaji: tutma bitene kadar hareket becerisi (escape_danger dahil) yok; 600 karaktere sigar', () => {
  const info: SetbackStormInfo = { rule: 'burst', count: 5, windowMs: 1000, spanMs: 200, holdMs: 8000, repeat: 2, recent: [], meanDist: 0.014, maxDist: 0.014, budget: 'critical', water: { inWater: true, exit: 'planned' } }
  const m = setbackStormMessage(info)
  assert.match(m, /Until the hold ends call no movement skill \(escape_danger included\)/)
  assert.match(m, /VL budget critical/)
  assert.match(m, /nearest shore/)
  assert.ok(m.length <= 600, `uzunluk ${m.length}`)
  assert.ok(m.indexOf('escape_danger') < 300, 'kural 300 karakterlik eski kesimden once gelir')
  const dry = setbackStormMessage({ ...info, budget: undefined, water: { inWater: false, exit: 'dry' } })
  assert.doesNotMatch(dry, /In water|VL budget/)
  assert.match(setbackStormMessage({ ...info, water: { inWater: true, exit: 'no_target' } }), /no shore in reach/)
})

test('acil hareket kurali: lav hep, su yalniz hava < 4 kabarcikta; eski kural bayrakla', () => {
  assert.equal(SETBACK_CRITICAL_AIR, 4)
  assert.equal(emergencyMoveAllowed('escape_hazard', 20, {}), true)
  assert.equal(emergencyMoveAllowed('escape_water', 3, {}), true)
  assert.equal(emergencyMoveAllowed('escape_water', 4, {}), false)
  assert.equal(emergencyMoveAllowed('escape_water', 9, {}), false, "B': hava 9 iken breathe ziplamasi tutmayi delmez")
  assert.equal(emergencyMoveAllowed('escape_water', undefined, {}), false)
  assert.equal(emergencyMoveAllowed('retreat', 0, {}), false)
  assert.equal(emergencyMoveAllowed('escape_water', 15, { MCMATE_SETBACK_WATER_REFLEX_LEGACY: '1' }), true)
})

test('nefes kapisi: tutmada jump yok, hava kritikse (< 4) istisna', () => {
  assert.equal(holdBlocksSwimJump(false, 1), false)
  assert.equal(holdBlocksSwimJump(true, 10), true)
  assert.equal(holdBlocksSwimJump(true, 4), true)
  assert.equal(holdBlocksSwimJump(true, 3), false)
  assert.equal(holdBlocksSwimJump(true, undefined), true)
})

// Blok haritasi: varsayilan hava; y=63 tas zemin; su havuzu x -3..1, y 64-65; kiyi x >= 2 (y=64 kuru, zemin y=63 tas).
type B = { name: string; boundingBox: string }
const air: B = { name: 'air', boundingBox: 'empty' }
const stone: B = { name: 'stone', boundingBox: 'block' }
const water: B = { name: 'water', boundingBox: 'empty' }
function pond(opts: { bankRaised?: boolean; noShore?: boolean } = {}) {
  return (x: number, y: number, z: number): B => {
    if (y <= 62) return stone
    const inPond = opts.noShore ? true : x <= 1
    if (y === 63) return inPond ? water : stone
    if (inPond && (y === 64 || y === 65)) return water
    if (!inPond && opts.bankRaised && y === 64) return stone
    void z
    return air
  }
}

test('sudaki bot ve kiyi hucresi: en yakin kuru zemin; acik suda hedef yok', () => {
  const pos = { x: 0.5, y: 63.2, z: 0.5 }
  const blockAt = pond()
  assert.equal(botInWater(blockAt, pos), true)
  assert.equal(botInWater(blockAt, { x: 3.5, y: 64, z: 0.5 }), false)
  assert.equal(botInWater(() => air, pos, true), true, 'fizik bayragi da sayilir')
  const cells = waterExitCells(blockAt, pos)
  assert.ok(cells.length > 0)
  assert.equal(cells[0]!.x, 2)
  assert.equal(cells[0]!.z, 0)
  assert.equal(cells[0]!.y, 64, 'zemin y=63 tas, ayak y=64 (bir yukari: kiyi)')
  assert.equal(waterExitCells(pond({ noShore: true }), pos).length, 0)
})

test('kiyiya cikis adimi: yalniz ileri, kosu yok; ziplama yalniz kiyi dibinde ve hedef yuksekse; sudan cikinca biter', () => {
  const target = { x: 2, y: 64, z: 0 }
  const far = waterExitStep({ x: 0.5, y: 63.2, z: 0.5 }, target, 0, true)
  assert.equal(far.done, false)
  assert.equal(far.forward, true)
  assert.equal(far.jump, false, 'uzakta ziplama yok')
  // yaw: hedef +X yonunde -> mineflayer yaw = atan2(-dx, -dz) = -pi/2
  assert.ok(Math.abs(far.yaw - (-Math.PI / 2)) < 1e-9)
  const bank = waterExitStep({ x: 1.6, y: 63.2, z: 0.5 }, target, 5, true)
  assert.equal(bank.jump, true, 'kiyi dibinde bir blok yukari: zipla')
  const level = waterExitStep({ x: 1.6, y: 64.0, z: 0.5 }, { x: 2, y: 64, z: 0 }, 5, true)
  assert.equal(level.jump, false, 'ayni seviyede ziplama yok')
  assert.equal(waterExitStep({ x: 1.6, y: 63.2, z: 0.5 }, target, 5, false).done, true, 'sudan cikti')
  assert.equal(waterExitStep({ x: 0.5, y: 63.2, z: 0.5 }, target, 40, true).done, true, 'en cok 40 tik (2 sn)')
})

function waterBot(blockAt: (x: number, y: number, z: number) => B) {
  const bot: any = new EventEmitter()
  bot._client = new EventEmitter()
  bot.entity = { position: { x: 0.5, y: 63.2, z: 0.5 }, velocity: { x: 0, y: 0, z: 0 }, onGround: false, yaw: 0 }
  bot.controlState = { forward: false, back: false, left: false, right: false, jump: true, sprint: false, sneak: false }
  bot.health = 20
  bot.clearControlStates = () => { for (const k of Object.keys(bot.controlState)) bot.controlState[k] = false }
  bot.setControlState = (k: string, v: boolean) => { bot.controlState[k] = v }
  bot.looks = [] as number[]
  bot.look = (yaw: number) => { bot.looks.push(yaw); return Promise.resolve() }
  bot.blockAt = (p: { x: number; y: number; z: number }) => blockAt(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
  bot.pathfinder = { goal: null, setGoal(g: unknown) { this.goal = g } }
  bot._client.on('position', (p: any) => { bot.entity.position = { x: p.x, y: p.y, z: p.z } })
  return bot
}
const stormIn = (bot: any, c: ReturnType<typeof clock>): void => {
  for (let i = 0; i < 5; i++) {
    const { x, y, z } = bot.entity.position
    bot._client.emit('position', { x: x - 0.014, y, z, flags: { x: false, y: false, z: false } })
    c.advance(50)
  }
}

test('bekci suda: firtinada kiyiya kisa cikis (ileri, kosu yok), cikinca durur; tutma gorunumu botta', () => {
  const c = clock()
  const d = new SetbackStormDetector({}, c.now)
  const bot = waterBot(pond())
  const storms: SetbackStormInfo[] = []
  attachSetbackGuard(bot, d, { onStorm: (s) => storms.push(s), movementAllowed: () => false, waterExit: true })
  c.advance(9_000)
  stormIn(bot, c)
  assert.equal(storms.length, 1)
  assert.deepEqual(storms[0]!.water, { inWater: true, exit: 'planned' })
  const view = setbackHoldView(bot)
  assert.ok(view)
  assert.equal(view.holding(), true)
  assert.equal(view.exitActive(), true)
  bot.emit('physicsTick')
  assert.equal(bot.controlState.forward, true)
  assert.equal(bot.controlState.sprint, false)
  assert.equal(bot.controlState.jump, false, 'kiyidan uzakta ziplama yok')
  assert.ok(bot.looks.length >= 1)
  // kiyiya vardi (kuru hucre): cikis biter, tutma kurali tuslari birakir
  bot.entity.position = { x: 2.5, y: 64, z: 0.5 }
  bot.emit('physicsTick')
  assert.equal(view.exitActive(), false)
  assert.equal(bot.controlState.forward, false)
  // tutma bitince hicbir sey birakilmaz
  c.advance(9_000)
  bot.controlState.forward = true
  bot.emit('physicsTick')
  assert.equal(bot.controlState.forward, true)
})

test('bekci suda, cikis kapali (MCMATE_SETBACK_WATER_EXIT=0) ya da kiyi yok: duz tutma', () => {
  assert.equal(setbackWaterExitEnabled({}), true, 'varsayilan acik')
  assert.equal(setbackWaterExitEnabled({ MCMATE_SETBACK_WATER_EXIT: '0' }), false)
  for (const [blockAt, exitOn, expected] of [[pond(), false, 'off'], [pond({ noShore: true }), true, 'no_target']] as const) {
    const c = clock()
    const d = new SetbackStormDetector({}, c.now)
    const bot = waterBot(blockAt)
    const storms: SetbackStormInfo[] = []
    attachSetbackGuard(bot, d, { onStorm: (s) => storms.push(s), movementAllowed: () => false, waterExit: exitOn })
    c.advance(9_000)
    stormIn(bot, c)
    assert.equal(storms[0]!.water?.exit, expected)
    bot.controlState.forward = true
    bot.emit('physicsTick')
    assert.equal(bot.controlState.forward, false)
  }
})
