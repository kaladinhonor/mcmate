// Gorev 7 (SONRAYA §0): geri cekme firtinasi bekcisi. Saat enjekte edilir; Mineflayer botu yerine sahte EventEmitter.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import net from 'node:net'
import {
  SetbackStormDetector, attachSetbackGuard, correctionDelta, parseCountWindow, setbackStormOptionsFromEnv,
  setbackStormPushEnabled, setbackStormPushEvent, type SetbackStormInfo
} from './setback-storm.js'
import { MineflayerBody } from './mineflayer-body.js'

const clock = (start = 1_000_000) => {
  let t = start
  return { now: () => t, advance: (ms: number) => { t += ms } }
}
const small = (dist = 0.05) => ({ dist, horiz: dist, dy: 0, controls: 'forward' })

test('D5 benzeri seri: 1 sn icinde 5. duzeltmede firtina', () => {
  const c = clock()
  const d = new SetbackStormDetector({ graceMs: 0 }, c.now)
  const results = []
  for (let i = 0; i < 5; i++) { results.push(d.record(small(i % 2 ? 0.098 : 0.045))); c.advance(50) }
  assert.equal(results.slice(0, 4).every((r) => r.counted && !('storm' in r && r.storm)), true)
  const last = results[4]!
  assert.ok(last.counted && last.storm)
  const storm = last.storm as SetbackStormInfo
  assert.equal(storm.rule, 'burst')
  assert.equal(storm.count, 5)
  assert.equal(storm.spanMs, 200)
  assert.equal(storm.holdMs, 1500)
  assert.equal(storm.recent.length, 5)
  assert.equal(storm.recent[1]!.dtMs, 50)
  assert.equal(storm.maxDist, 0.098)
  assert.ok(d.holding())
})

test('tek tuk duzeltme (normal oyun) firtina degil', () => {
  const c = clock()
  const d = new SetbackStormDetector({ graceMs: 0 }, c.now)
  // 30 dk boyunca her 40 sn'de bir, ara sira 2-3'lu kucuk seriler
  for (let i = 0; i < 45; i++) {
    const n = i % 5 === 0 ? 3 : 1
    for (let k = 0; k < n; k++) { const r = d.record(small()); assert.ok(!(r.counted && r.storm)); c.advance(50) }
    c.advance(40_000)
  }
  assert.equal(d.stats().storms, 0)
})

test('4 duzeltme / 1 sn firtina degil; yavas ama uzun seri (5 sn de 8) firtina', () => {
  const c = clock()
  const d = new SetbackStormDetector({ graceMs: 0 }, c.now)
  for (let i = 0; i < 4; i++) { assert.ok(!(d.record(small()) as any).storm); c.advance(100) }
  c.advance(1_000)
  // her 600 ms'de bir: kisa kural hic tutmaz, 8. duzeltmede uzun kural
  let storm: SetbackStormInfo | undefined
  for (let i = 0; i < 10 && !storm; i++) {
    const r = d.record(small())
    if (r.counted && r.storm) storm = r.storm
    c.advance(600)
  }
  assert.ok(storm)
  assert.equal(storm!.rule, 'long')
  assert.ok(storm!.count >= 8)
})

test('giris/dogma muafiyeti ve buyuk isinlanma sayilmaz', () => {
  const c = clock()
  const d = new SetbackStormDetector({}, c.now)
  d.noteGrace() // spawn
  for (let i = 0; i < 10; i++) { const r = d.record(small()); assert.deepEqual(r, { counted: false, reason: 'grace' }); c.advance(50) }
  c.advance(8_000)
  // AuthMe / /tp / boyut degisimi: 8 bloktan uzak
  for (let i = 0; i < 10; i++) { const r = d.record({ dist: 120 }); assert.deepEqual(r, { counted: false, reason: 'big_teleport' }); c.advance(50) }
  assert.equal(d.stats().storms, 0)
  assert.equal(d.stats().grace, 10)
  assert.equal(d.stats().bigTeleport, 10)
})

test('buyuk isinlanma onceki kucuk seriyi siler', () => {
  const c = clock()
  const d = new SetbackStormDetector({ graceMs: 0 }, c.now)
  for (let i = 0; i < 4; i++) { d.record(small()); c.advance(50) }
  d.record({ dist: 50 })
  const r = d.record(small())
  assert.ok(r.counted && !r.storm)
})

test('tutma suresinde gelen duzeltmeler ayri sayilir; tekrar eden firtinada tutma ikiye katlanir', () => {
  const c = clock()
  const d = new SetbackStormDetector({ graceMs: 0 }, c.now)
  const burst = (): SetbackStormInfo | undefined => {
    let s: SetbackStormInfo | undefined
    for (let i = 0; i < 5; i++) { const r = d.record(small()); if (r.counted && r.storm) s = r.storm; c.advance(50) }
    return s
  }
  const first = burst()
  assert.equal(first?.holdMs, 1500)
  assert.equal(first?.repeat, 1)
  // tutma suresince (1,25 sn kaldi) gelenler
  const during = d.record(small())
  assert.deepEqual(during, { counted: false, reason: 'holding' })
  // Gorev 9: 5 sn icindeki ikinci firtina VL butcesi kuralina girer (setback-water.test.ts); iki kat kurali icin 5 sn bekle.
  c.advance(5_000)
  assert.equal(d.holding(), false)
  const second = burst()
  assert.equal(second?.repeat, 2)
  assert.equal(second?.holdMs, 3000)
  c.advance(40_000)
  const third = burst()
  assert.equal(third?.repeat, 1, '30 sn sonra tekrar sayaci sifirlanir')
  assert.equal(d.stats().duringHold, 1)
})

test('kapali bekci hicbir sey saymaz', () => {
  const d = new SetbackStormDetector({}, () => 0, false)
  assert.deepEqual(d.record(small()), { counted: false, reason: 'disabled' })
})

test('ortam degiskenleri: varsayilan acik, MCMATE_SETBACK_GUARD=0 kapali, esikler ayarlanabilir', () => {
  assert.equal(setbackStormOptionsFromEnv({}).enabled, true)
  assert.equal(setbackStormOptionsFromEnv({ MCMATE_SETBACK_GUARD: '0' }).enabled, false)
  const o = setbackStormOptionsFromEnv({ MCAI_SETBACK_BURST: '6/800', MCAI_SETBACK_LONG: '10/4000', MCAI_SETBACK_HOLD_MS: '2000' }).options
  assert.equal(o.burstCount, 6); assert.equal(o.burstWindowMs, 800)
  assert.equal(o.longCount, 10); assert.equal(o.longWindowMs, 4000)
  assert.equal(o.holdMs, 2000)
  assert.deepEqual(parseCountWindow('abc', [5, 1000]), [5, 1000])
  assert.deepEqual(parseCountWindow('1/1000', [5, 1000]), [5, 1000])
})

test('correctionDelta: mutlak ve goreli bayraklar', () => {
  const pos = { x: 10, y: 64, z: 10 }
  assert.deepEqual(correctionDelta(pos, { x: 10.05, y: 64, z: 9.9, flags: { x: false, y: false, z: false } }), { dx: 10.05 - 10, dy: 0, dz: 9.9 - 10 })
  assert.deepEqual(correctionDelta(pos, { x: 0.1, y: -0.2, z: 0, flags: { x: true, y: true, z: true } }), { dx: 0.1, dy: -0.2, dz: 0 })
  assert.deepEqual(correctionDelta(pos, { x: 0.1, y: 60, z: 0, flags: 1 | 4 }), { dx: 0.1, dy: -4, dz: 0 })
  assert.equal(correctionDelta(pos, { x: NaN, y: 0, z: 0, flags: 0 }), undefined)
})

function fakeBot() {
  const bot: any = new EventEmitter()
  bot._client = new EventEmitter()
  bot.entity = { position: { x: 0, y: 64, z: 0 }, velocity: { x: 0.2, y: 0, z: 0 }, onGround: true }
  bot.controlState = { forward: true, back: false, left: false, right: false, jump: true, sprint: false, sneak: false }
  bot.health = 20
  bot.cleared = 0
  bot.clearControlStates = () => { bot.cleared++; for (const k of Object.keys(bot.controlState)) bot.controlState[k] = false }
  bot.pathfinder = { goal: { x: 1 }, setGoal(g: unknown) { this.goal = g } }
  // Physics plugin listener (registered first, like Mineflayer): applies the teleport.
  bot._client.on('position', (p: any) => { bot.entity.position = { x: p.x, y: p.y, z: p.z } })
  return bot
}

test('attachSetbackGuard: eski konumla fark olcer, firtinada tuslari ve pathfinderi birakir, tutmada tik basina birakir', () => {
  const c = clock()
  const d = new SetbackStormDetector({}, c.now)
  const bot = fakeBot()
  const storms: SetbackStormInfo[] = []
  let allow = false
  const detach = attachSetbackGuard(bot, d, { onStorm: (s) => storms.push(s), activeSkill: () => 'exploration.explore', movementAllowed: () => allow })
  // attach starts a grace window (login); spawn later too
  c.advance(9_000)
  for (let i = 0; i < 5; i++) {
    // bot moves 0.05 forward, server pulls it back to x=0
    bot.entity.position = { x: 0.05, y: 64, z: 0 }
    bot._client.emit('position', { x: 0, y: 64, z: 0, flags: { x: false, y: false, z: false }, teleportId: i })
    c.advance(50)
  }
  assert.equal(storms.length, 1)
  assert.equal(storms[0]!.skill, 'exploration.explore')
  assert.equal(storms[0]!.recent[0]!.controls, 'forward+jump')
  assert.equal(storms[0]!.recent[0]!.dist, 0.05)
  assert.equal(bot.pathfinder.goal, null)
  assert.ok(bot.cleared >= 1)
  // something tries to walk during the hold -> released on the next physics tick
  bot.controlState.forward = true
  const before = bot.cleared
  bot.emit('physicsTick')
  assert.equal(bot.controlState.forward, false)
  assert.equal(bot.cleared, before + 1)
  // emergency reflex may move during a hold
  allow = true
  bot.controlState.forward = true
  bot.emit('physicsTick')
  assert.equal(bot.controlState.forward, true)
  // after the hold, nothing is released
  allow = false
  c.advance(2_000)
  bot.emit('physicsTick')
  assert.equal(bot.controlState.forward, true)
  // respawn starts a new grace window
  bot.emit('respawn')
  for (let i = 0; i < 6; i++) { bot.entity.position = { x: 0.05, y: 64, z: 0 }; bot._client.emit('position', { x: 0, y: 64, z: 0, flags: {} }); c.advance(50) }
  assert.equal(storms.length, 1)
  detach()
  assert.equal(bot._client.listenerCount('position'), 1)
  // idempotent per bot
  const again = attachSetbackGuard(bot, d, { onStorm: () => undefined })
  const twice = attachSetbackGuard(bot, d, { onStorm: () => undefined })
  assert.equal(bot._client.listenerCount('position'), 2)
  again(); twice()
})

test('Gorev 7 M1: MineflayerBody onBotCreated sees every created bot before login (guard attaches there)', async () => {
  const srv = net.createServer()
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const port = (srv.address() as net.AddressInfo).port
  await new Promise<void>((r) => srv.close(() => r()))
  const seen: any[] = []
  const body = new MineflayerBody({ host: '127.0.0.1', port, username: 'hook-test', auth: 'offline', version: '26.3', onBotCreated: (bot) => { seen.push(bot); throw new Error('a throwing hook must not break connect') } })
  await assert.rejects(body.connect())
  assert.equal(seen.length, 1)
  assert.equal(typeof seen[0]._client?.on, 'function', 'raw client present: the guard can hook position packets')
})

test('Gorev 7 M1: setback_storm push event is off by default, has no coordinates', () => {
  assert.equal(setbackStormPushEnabled({}), false, 'unknown kinds open a model turn in the supervisor table: off until it has an entry')
  assert.equal(setbackStormPushEnabled({ MCMATE_SETBACK_EVENT: '1' }), true)
  const info: SetbackStormInfo = { rule: 'burst', count: 6, windowMs: 1000, spanMs: 900, holdMs: 1500, repeat: 1, recent: [{ dtMs: 50, dist: 0.3 }], meanDist: 0.3, maxDist: 0.4, skill: 'exploration.explore' }
  const e = setbackStormPushEvent(info, 'Bot')
  assert.equal(e.kind, 'setback_storm')
  assert.equal(e.priority, 'later')
  assert.match(e.text, /6 kez geri cekti \(0\.9 sn, burst\).*1\.5 sn.*exploration\.explore/)
  assert.equal('recent' in e.data, false)
  assert.ok(!/x[:=]|pos/i.test(JSON.stringify(e)))
})
