// Gorev 20 A27(1)(2)(4), C33, A29(2c)(2e): model-facing event/reflex views, invisible entities, sound-based hearing,
// death cause 'void' and lastHurtBy reset on respawn (body/events.ts).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import * as fairplay from './fairplay.js'
import { fairStatusView } from './fairplay.js'
import { nearbyHazardEvent } from './reflexes.js'
import { MineflayerBody, entityInLineOfSight } from './mineflayer-body.js'
import { attachEvents, compactRecentEvents, pushEvent } from './body/events.js'
import type { QuickStatus } from './mineflayer-body.js'

const fp = fairplay as any

const base = (patch: Partial<QuickStatus> = {}): QuickStatus => ({
  sampledAt: 1, sessionInstanceId: 's', stateRevision: 9, dimension: 'overworld',
  position: { x: 0, y: 64, z: 0 }, velocity: { x: 0, y: 0, z: 0 },
  health: 20, food: 20, air: 20, onGround: true, onFire: false, inWater: false, eyeInWater: false, inLava: false, inWeb: false,
  biome: 'forest', weather: 'clear', timeOfDay: 6000, blockLight: 0, skyLight: 15,
  dayPhase: 'day', isNight: false, canSleepNow: false, nightPrepRecommended: false, ticksUntilNight: 7000, realSecondsUntilNight: 350, ticksUntilDawn: 17000,
  lifeState: 'alive', justRespawned: false, deathSequence: 0, safeFoodCount: 0, heldItem: null,
  inventorySlotsUsed: 0, inventory: [], equipment: {},
  activeAction: null as any,
  localBlocks: { below: 'stone', feet: 'air', head: 'air' },
  mobility: { verticalClearanceUp: 2, scaffoldItems: [], canPillarUp: false, upwardOptions: [] },
  nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [], visibleItems: [] },
  alerts: [],
  recentEvents: [],
  ...patch
})

function fakeEventBody(): any {
  return { bot: { entity: { position: { x: 0, y: 64, z: 0 } }, game: { dimension: 'overworld' } }, eventBuffer: [], eventBufferStart: 0, eventCounter: 0, eventSessionId: 's', stateRevision: 0, eventListeners: [] }
}

// Sparse block world with a ray marcher (worldsync.raycast contract).
function rayWorld(blocks: Map<string, string>) {
  return {
    raycast(from: Vec3, dir: Vec3, range: number, matcher?: (block: any) => boolean) {
      for (let t = 0; t <= range; t += 0.05) {
        const p = from.plus(dir.scaled(t)).floored()
        const name = blocks.get(`${p.x},${p.y},${p.z}`)
        if (!name) continue
        const block = { name, boundingBox: 'block', position: p }
        if (!matcher || matcher(block)) return block
      }
      return null
    }
  }
}

function eventsBot(blocks = new Map<string, string>()) {
  const body = new MineflayerBody({ host: '127.0.0.1', port: 1, username: 'fair-test', auth: 'offline', version: '26.3' })
  const bot: any = new EventEmitter()
  bot._client = Object.assign(new EventEmitter(), { write: () => undefined })
  bot.entity = { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 }
  bot.entities = {}
  bot.players = {}
  bot.game = { dimension: 'overworld', minY: -64 }
  bot.inventory = { items: () => [], slots: [] }
  bot.health = 20
  bot.food = 20
  bot.world = rayWorld(blocks)
  bot.blockAt = (p: any) => ({ name: blocks.get(`${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`) ?? 'air', position: p })
  body.bot = bot
  attachEvents(body, bot)
  return { body, bot }
}

// --------------------------------------------------------------- A27(1) --

test('A27(1): gizli varlik olayi quick_status olaylarinda konumsuz (yakin: yon, uzak: yok); refleks ham konumu gorur', () => {
  const body = fakeEventBody()
  pushEvent(body, 'entity_spawn', 'zombie', { x: 25, y: 64, z: 3 }, { entityId: 7, visible: false })
  pushEvent(body, 'entity_spawn', 'zombie', { x: 6, y: 64, z: 0 }, { entityId: 8, visible: false })
  pushEvent(body, 'block_update', 'air->fire', { x: 1, y: 64, z: 0 }, { visible: false })
  pushEvent(body, 'entity_spawn', 'skeleton', { x: 3, y: 64, z: 0 }, { entityId: 9 })
  const raw = compactRecentEvents(body, 6)
  // reflex (raw) keeps the hazard position even when the fire is behind a wall
  assert.ok(nearbyHazardEvent(raw, { x: 0.5, y: 64, z: 0.5 }), 'refleks ham olayi okur')
  const view = fairStatusView(base({ recentEvents: raw }), {})
  const text = view.recentEvents.join(' | ')
  assert.ok(!/25\.0,64\.0,3\.0/.test(text), `uzak gizli zombi konumu sizmamali: ${text}`)
  assert.ok(!/6\.0,64\.0,0\.0/.test(text), `yakin gizli zombi konumu sizmamali: ${text}`)
  assert.ok(view.recentEvents.includes('entity_spawn:zombie heard:east'), text)
  assert.ok(view.recentEvents.includes('entity_spawn:skeleton' + '@3.0,64.0,0.0'), 'gorulen olay aynen')
  assert.ok(!view.recentEvents.some((e) => e.includes('#')), 'ic isaret modele gitmez')
})

test('A27(1): MCAI_FAIRPLAY=0 iken olay isaretsiz/eski metin', () => {
  const body = fakeEventBody()
  const old = process.env.MCAI_FAIRPLAY
  process.env.MCAI_FAIRPLAY = '0'
  try {
    pushEvent(body, 'entity_spawn', 'zombie', { x: 25, y: 64, z: 3 }, { entityId: 7, visible: false })
    assert.deepEqual(compactRecentEvents(body, 6), ['entity_spawn:zombie' + '@25.0,64.0,3.0'])
  } finally {
    if (old === undefined) delete process.env.MCAI_FAIRPLAY; else process.env.MCAI_FAIRPLAY = old
  }
})

test('A27(1): recent_events (kalici olay) gorunmeyen olayda konum yok, duyulan yon var', () => {
  assert.equal(typeof fp.fairEventView, 'function', 'fairEventView yok')
  const hidden = { id: 'a', at: 1, type: 'entity_spawn', subject: 'zombie', position: { x: 6, y: 64, z: 0 }, payload: { visible: false, heard: 'east', distanceAtEvent: 6 } }
  const far = { id: 'b', at: 2, type: 'entity_spawn', subject: 'player', position: { x: 120, y: 70, z: -40 }, payload: { visible: false, distanceAtEvent: 126 } }
  const seen = { id: 'c', at: 3, type: 'entity_spawn', subject: 'cow', position: { x: 1, y: 64, z: 0 }, payload: {} }
  const out = [hidden, far, seen].map((e) => fp.fairEventView(e, {})).filter(Boolean)
  assert.equal(out.length, 2)
  assert.equal(out[0].position, undefined)
  assert.equal(out[0].payload.heard, 'east')
  assert.deepEqual(out[1], seen)
  assert.deepEqual(fp.fairEventView(far, { MCAI_FAIRPLAY: '0' }), far)
})

test('A27(1): attachEvents gizli varlik dogusunu visible:false ile isaretler (olay aninda isin)', () => {
  const wall = new Map<string, string>()
  for (let y = 60; y < 70; y++) for (let z = -5; z <= 5; z++) wall.set(`3,${y},${z}`, 'stone')
  const { body, bot } = eventsBot(wall)
  try {
    bot.emit('entitySpawn', { id: 7, name: 'zombie', type: 'hostile', position: new Vec3(6.5, 64, 0.5), height: 1.95 })
    bot.emit('entitySpawn', { id: 8, name: 'zombie', type: 'hostile', position: new Vec3(-4.5, 64, 0.5), height: 1.95 })
    const spawns = body.eventBuffer.filter((e: any) => e.type === 'entity_spawn')
    assert.equal(spawns.length, 2)
    assert.equal(spawns[0]!.payload.visible, false, 'duvar arkasi')
    assert.equal(spawns[0]!.payload.heard, 'east')
    assert.notEqual(spawns[1]!.payload.visible, false, 'acikta gorulur')
  } finally {
    bot.emit('end', 'test')
  }
})

// --------------------------------------------------------------- A27(2) --

test('A27(2): gorunmezlik iksirli mob ve izleyici (spectator) oyuncu gorunur sayilmaz; zirhli gorunmez gorunur', () => {
  const bot: any = { entity: { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 }, world: rayWorld(new Map()), players: { Spec: { gamemode: 3 }, Norm: { gamemode: 0 } } }
  const mob = (patch: any = {}): any => ({ position: new Vec3(6.5, 64, 0.5), height: 1.95, metadata: [0], ...patch })
  assert.equal(entityInLineOfSight(bot, mob()), true)
  assert.equal(entityInLineOfSight(bot, mob({ metadata: [0x20] })), false, 'invisible bayragi')
  assert.equal(entityInLineOfSight(bot, mob({ metadata: [0x20], equipment: [null, null, { name: 'iron_helmet' }] })), true, 'zirh gorunur')
  assert.equal(entityInLineOfSight(bot, mob({ type: 'player', username: 'Spec' })), false, 'spectator')
  assert.equal(entityInLineOfSight(bot, mob({ type: 'player', username: 'Norm' })), true)
  const old = process.env.MCAI_LOS_INVIS_LEGACY
  process.env.MCAI_LOS_INVIS_LEGACY = '1'
  try {
    assert.equal(entityInLineOfSight(bot, mob({ metadata: [0x20] })), true, 'eski davranis')
  } finally {
    if (old === undefined) delete process.env.MCAI_LOS_INVIS_LEGACY; else process.env.MCAI_LOS_INVIS_LEGACY = old
  }
})

// --------------------------------------------------------------- A27(4) --

test('A27(4): quick_status.reflex metni gizli tehdit icin ondalik mesafe ve threatId vermez', () => {
  assert.equal(typeof fp.fairReflexView, 'function', 'fairReflexView yok')
  const status = base({ nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [{ id: 8, name: 'skeleton', kind: 'mob', distance: 6.3, position: { x: 6, y: 64, z: 2 } }], visibleItems: [] } })
  const decision = { priority: 90, type: 'retreat', reason: 'Low health (5) with skeleton at 6.3m', threatId: 8 }
  const out = fp.fairReflexView(decision, status, {})
  assert.equal(out.threatId, undefined)
  assert.equal(out.reason, 'Low health (5) with skeleton at ~6m')
  assert.equal(decision.threatId, 8, 'ham karar degismez')
  const seen = base({ nearby: { visiblePlayers: [], visibleHostiles: [status.nearby.trackedHostiles[0]!], trackedHostiles: status.nearby.trackedHostiles, visibleItems: [] } })
  assert.deepEqual(fp.fairReflexView(decision, seen, {}), decision, 'gorulen tehdit aynen')
  assert.equal(fp.fairReflexView(decision, status, { MCAI_FAIRPLAY: '0' }), decision)
})

// ------------------------------------------------------------------ C33 --

const hidden = { id: 8, name: 'skeleton', kind: 'mob' as const, distance: 6.27, position: { x: 6, y: 64, z: 2 } }

test('C33: duvar arkasi dusman ses yoksa duyulmaz; ses varsa yon + kaba mesafe, id yok', () => {
  const silent = fairStatusView(base({ nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [hidden], visibleItems: [] } }), {})
  assert.equal(silent.nearby.trackedHostiles.length, 0, `ses yokken duyulmamali: ${JSON.stringify(silent.nearby.trackedHostiles)}`)
  const noisy = fairStatusView(base({ nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [hidden], visibleItems: [], heardEntityIds: [8] } as any }), {})
  const heard = noisy.nearby.trackedHostiles[0] as any
  assert.equal(heard.heard, 'east')
  assert.equal(heard.distance, 6)
  assert.equal('id' in heard, false, 'kalici id sizmaz')
  assert.equal('heardEntityIds' in noisy.nearby, false, 'ic alan modele gitmez')
})

test('C33: MCAI_FAIRPLAY_HEAR=proximity eski davranis (yakinlik, id korunur)', () => {
  const out = fairStatusView(base({ nearby: { visiblePlayers: [], visibleHostiles: [], trackedHostiles: [hidden], visibleItems: [] } }), { MCAI_FAIRPLAY_HEAR: 'proximity' })
  const heard = out.nearby.trackedHostiles[0] as any
  assert.equal(heard.id, 8)
  assert.equal(heard.heard, 'east')
})

test('C33: attachEvents ses olayini kaydeder; quickStatus heardEntityIds sesi varliga baglar', () => {
  const { body, bot } = eventsBot()
  try {
    assert.equal(typeof (body as any).heardEntityIds, 'function', 'heardEntityIds yok')
    const zombie = { id: 8, name: 'zombie', position: new Vec3(6.5, 64, 2.5) }
    bot.entities[8] = zombie
    bot.entities[9] = { id: 9, name: 'creeper', position: new Vec3(-6.5, 64, 2.5) }
    bot.emit('soundEffectHeard', 'minecraft:entity.zombie.step', new Vec3(6.4, 64, 2.4), 1, 1)
    const ids = (body as any).heardEntityIds(bot, [8, 9])
    assert.deepEqual([...ids], [8])
  } finally {
    bot.emit('end', 'test')
  }
})

// ------------------------------------------------------- A29(2c)(2e) --

test('A29(2c): dunya tabaninin altinda olum nedeni void (MCAI_DEATH_CAUSE_GATE=0 eski)', () => {
  const { body, bot } = eventsBot()
  try {
    bot.entity.position = new Vec3(10.5, -70, 0.5)
    bot.emit('death')
    const death = body.eventBuffer.find((e: any) => e.type === 'death')!
    assert.equal(death.payload.cause, 'void')
  } finally {
    bot.emit('end', 'test')
  }
  const old = process.env.MCAI_DEATH_CAUSE_GATE
  process.env.MCAI_DEATH_CAUSE_GATE = '0'
  const second = eventsBot()
  try {
    second.bot.entity.position = new Vec3(10.5, -70, 0.5)
    second.bot.emit('death')
    assert.equal(second.body.eventBuffer.find((e: any) => e.type === 'death')!.payload.cause, 'unknown')
  } finally {
    second.bot.emit('end', 'test')
    if (old === undefined) delete process.env.MCAI_DEATH_CAUSE_GATE; else process.env.MCAI_DEATH_CAUSE_GATE = old
  }
})

test('A29(2e): yeniden dogunca lastHurtBy temizlenir', () => {
  const { body, bot } = eventsBot()
  try {
    body.hasSpawned = true
    body.lastHurtBy = { name: 'Griefer', player: true, at: Date.now() }
    bot.emit('death')
    bot.emit('spawn')
    assert.equal(body.lastHurtBy, undefined)
  } finally {
    bot.emit('end', 'test')
  }
})
