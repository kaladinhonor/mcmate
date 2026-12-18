// Gorev 10 YERLESTIRME: sunucusuz kapi, Grim RotationPlace (building.build_house, 60 dk tur 2026-12-16 01:21:04Z).
// Grim kosulu RotationPlace.java:83-133 burada birebir modellenir (tam kup, goz 1.62/1.27/0.4, son gonderilen
// yaw/pitch + lastYaw/lastPitch, BLOCK_INTERACTION_RANGE 4.5 isin parcasi; ReachUtils.calculateIntercept).
//  1. Menzil: yer seviyesinden bir blok asagidaki bot (turdaki gibi) cati/ust duvar destegini 4.5-5.0 arasindaki
//     yuz noktasindan seciyordu (visibleBlockFaceDelta(..., 5.0)); Grim isini 4.5'te bitiyor -> "not looking at it".
//  2. Bakis sirasinda kayma: bakis bir kez eski konumdan hesaplanip ayni blok/yuz yollaniyordu; yeni yol nisangahi
//     son gonderilen donusle dogrular, tutmazsa yeniden nisan alir.
// Gercek kod: MineflayerBody.visibleBlockFaceDelta/raycastHitsBlock (yamali yol) + place-aim.ts; dunya isini
// prismarine-world WorldSync.raycast'in kendisi.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { Vec3 } from 'vec3'
import { aimAtFace, blockInteractionRange, crosshairHit, hitsFace, LEGACY_PLACE_REACH, placeAimLegacy, placeReach, sentRotation, trackSentRotation, type Rotation } from './place-aim.js'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const rootRequire = createRequire(join(repo, 'package.json'))
const fromMineflayer = createRequire(rootRequire.resolve('mineflayer/package.json'))
const mcData = rootRequire('minecraft-data')('26.3')
const Block = fromMineflayer('prismarine-block')('26.3')
const WorldSync = fromMineflayer('prismarine-world/src/worldsync.js')

const stateOf = (name: string): any => Block.fromStateId(mcData.blocksByName[name].minStateId, 0)
const STONE = stateOf('stone')
const AIR = stateOf('air')
type V = { x: number; y: number; z: number }
const key = (p: V): string => `${p.x},${p.y},${p.z}`

function makeWorld (solid: Set<string>): any {
  const world: any = {
    getBlock: (pos: V) => {
      const x = Math.floor(pos.x), y = Math.floor(pos.y), z = Math.floor(pos.z)
      const b = Object.create(solid.has(`${x},${y},${z}`) ? STONE : AIR)
      b.position = new Vec3(x, y, z)
      return b
    }
  }
  world.raycast = (from: any, dir: any, range: number) => WorldSync.prototype.raycast.call(world, from, dir, range)
  return world
}

function makeBot (solid: Set<string>, feet: V): any {
  const world = makeWorld(solid)
  const writes: Array<[string, any]> = []
  return {
    entity: { position: new Vec3(feet.x, feet.y, feet.z), eyeHeight: 1.62, yaw: 0, pitch: 0, onGround: true },
    world,
    blockAt: (p: V) => world.getBlock(p),
    game: { gameMode: 'survival' },
    _client: { write: (name: string, params: any) => { writes.push([name, params]) } },
    writes
  }
}

// ---------------------------------------------------------------- Grim model --
// RotationPlace.didRayTraceHit (RotationPlace.java:83-133), 1.21+ client, not point-three (threshold 0.0002).
const toGrim = (r: Rotation): { yaw: number; pitch: number } => ({ yaw: Math.fround(180 - r.yaw * 180 / Math.PI), pitch: Math.fround(-r.pitch * 180 / Math.PI) })
function inter (o: V, e: V, axis: 'x' | 'y' | 'z', v: number): V | null {
  const d = { x: e.x - o.x, y: e.y - o.y, z: e.z - o.z }
  if (d[axis] * d[axis] < 1.0000000116860974e-7) return null
  const t = (v - o[axis]) / d[axis]
  return t >= 0 && t <= 1 ? { x: o.x + d.x * t, y: o.y + d.y * t, z: o.z + d.z * t } : null
}
function interceptsCube (cell: V, o: V, e: V): boolean {
  const box = { minX: cell.x, minY: cell.y, minZ: cell.z, maxX: cell.x + 1, maxY: cell.y + 1, maxZ: cell.z + 1 }
  const inYZ = (p: V | null) => p && p.y >= box.minY && p.y <= box.maxY && p.z >= box.minZ && p.z <= box.maxZ
  const inXZ = (p: V | null) => p && p.x >= box.minX && p.x <= box.maxX && p.z >= box.minZ && p.z <= box.maxZ
  const inXY = (p: V | null) => p && p.x >= box.minX && p.x <= box.maxX && p.y >= box.minY && p.y <= box.maxY
  return Boolean(inYZ(inter(o, e, 'x', box.minX)) || inYZ(inter(o, e, 'x', box.maxX)) || inXZ(inter(o, e, 'y', box.minY)) ||
    inXZ(inter(o, e, 'y', box.maxY)) || inXY(inter(o, e, 'z', box.minZ)) || inXY(inter(o, e, 'z', box.maxZ)))
}
/** True when Grim's RotationPlace accepts a click on `clicked` from `feet` with the sent rotation `now` (previous `last`). */
function grimAccepts (feet: V, clicked: V, now: Rotation, last: Rotation = now, range = 4.5): boolean {
  const heights = [1.62, 1.27, 0.4]
  const t = 0.0002
  const eyeBox = { minX: feet.x - t, maxX: feet.x + t, minY: feet.y + 0.4 - t, maxY: feet.y + 1.62 + t, minZ: feet.z - t, maxZ: feet.z + t }
  if (eyeBox.maxX > clicked.x && eyeBox.minX < clicked.x + 1 && eyeBox.maxY > clicked.y && eyeBox.minY < clicked.y + 1 && eyeBox.maxZ > clicked.z && eyeBox.minZ < clicked.z + 1) return true
  const n = toGrim(now), l = toGrim(last)
  const dirs = [[n.yaw, n.pitch], [l.yaw, n.pitch], [l.yaw, l.pitch]]
  for (const h of heights) {
    for (const [yaw, pitch] of dirs) {
      const rx = Math.fround(yaw! * Math.PI / 180), ry = Math.fround(pitch! * Math.PI / 180)
      const xz = Math.cos(ry)
      const d = { x: -xz * Math.sin(rx), y: -Math.sin(ry), z: xz * Math.cos(rx) }
      const o = { x: feet.x, y: feet.y + h, z: feet.z }
      if (interceptsCube(clicked, o, { x: o.x + d.x * range, y: o.y + d.y * range, z: o.z + d.z * range })) return true
    }
  }
  return false
}

// mineflayer lookAt + physics look (vendor mineflayer-physics.js:571-605): change rounded to 0.15 deg, the sent
// rotation ends on the target; written as a look packet (notchian degrees) like updatePosition() does.
const SENS = (0.15 * Math.PI) / 180
function physicsLookAt (bot: any, point: V): void {
  const eye = bot.entity.position.offset(0, bot.entity.eyeHeight, 0)
  const d = { x: point.x - eye.x, y: point.y - eye.y, z: point.z - eye.z }
  const yaw = Math.atan2(-d.x, -d.z)
  const pitch = Math.atan2(d.y, Math.hypot(d.x, d.z))
  bot.entity.yaw += Math.round((yaw - bot.entity.yaw) / SENS) * SENS
  bot.entity.pitch += Math.round((pitch - bot.entity.pitch) / SENS) * SENS
  bot._client.write('look', { yaw: Math.fround(180 - bot.entity.yaw * 180 / Math.PI), pitch: Math.fround(-bot.entity.pitch * 180 / Math.PI) })
}

// ------------------------------------------------------ incident replica scenes --
// The place primitive's support order and the strict guard (eye -> reference cell <= 4.0, strict-guards.ts:167-168).
const OFFSETS: V[] = [{ x: 0, y: -1, z: 0 }, { x: 0, y: 1, z: 0 }, { x: -1, y: 0, z: 0 }, { x: 1, y: 0, z: 0 }, { x: 0, y: 0, z: -1 }, { x: 0, y: 0, z: 1 }]
function nearestCellDistance (eye: V, cell: V): number {
  const c = (v: number, lo: number) => Math.max(lo, Math.min(lo + 1, v))
  return Math.hypot(eye.x - c(eye.x, cell.x), eye.y - c(eye.y, cell.y), eye.z - c(eye.z, cell.z))
}
async function bodyHelper (): Promise<any> {
  const { MineflayerBody } = await import('./mineflayer-body.js')
  return new MineflayerBody({ host: '127.0.0.1', username: 'place-aim-test', auth: 'offline', version: '26.3', perceptionMode: 'human_equivalent' } as any) as any
}
function chooseSupport (body: any, bot: any, target: V, reach: number): { ref: any; face: Vec3; delta: Vec3; dist: number } | undefined {
  const eye = bot.entity.position.offset(0, 1.62, 0)
  for (const o of OFFSETS) {
    const ref = bot.blockAt({ x: target.x + o.x, y: target.y + o.y, z: target.z + o.z })
    if (!ref || ref.boundingBox === 'empty' || ref.name === 'air') continue
    const face = new Vec3(-o.x, -o.y, -o.z)
    const delta = body.visibleBlockFaceDelta(bot, ref, face, reach)
    if (!delta) continue
    if (nearestCellDistance(eye, ref.position) > 4.0) continue // strict guard: OUT_OF_REACH, next support
    return { ref, face, delta, dist: eye.distanceTo(ref.position.plus(delta)) }
  }
  return undefined
}
const exactAim = (feet: V, point: V): Rotation => {
  const d = { x: point.x - feet.x, y: point.y - feet.y - 1.62, z: point.z - feet.z }
  return { yaw: Math.round(Math.atan2(-d.x, -d.z) / SENS) * SENS, pitch: Math.round(Math.atan2(d.y, Math.hypot(d.x, d.z)) / SENS) * SENS }
}

// Vanilla jump from the ground: y offset per tick (0.42 then (v - 0.08) * 0.98) until landing.
const JUMP: number[] = (() => { const ys = [0]; let y = 0, v = 0.42; for (;;) { y += v; v = (v - 0.08) * 0.98; if (y <= 0) { ys.push(0); return ys } ys.push(y) } })()

// Tour: plan origin (397,93,266) size 5 (bot y 93 at 01:20:56), Grim saw the bot at (397.7, 92, 266.4) and
// quick_status 01:21:09 y 92.4: one block under the plan floor in a cave, jumping. goCentre -> goto (centre y 93,
// tolerance 0.8) -> directWalkToward presses jump (target.y > y + 0.45) and returns at 3D distance <= 0.8, i.e. in
// the air on the way up; the next place primitive aims from there and the bot falls while the look turns.
// Scene: cave floor top y 92 with a 1x1 pit at the centre column (bot stands in it on y 91), outer cave ring at
// distance 3, ceiling y 97, house walls h=0..1 (y 93-94) up; to place: walls h=2 (y 95) and the roof (y 96).
function pitScene (): { solid: Set<string>; targets: V[]; feet: V } {
  const solid = new Set<string>()
  for (let x = 390; x <= 404; x++) for (let z = 259; z <= 273; z++) {
    solid.add(key({ x, y: 91, z }))
    if (!(x === 397 && z === 266)) solid.add(key({ x, y: 92, z }))
    solid.add(key({ x, y: 97, z }))
    if (Math.max(Math.abs(x - 397), Math.abs(z - 266)) >= 3) for (let y = 92; y < 97; y++) solid.add(key({ x, y, z }))
  }
  const targets: V[] = []
  for (let x = 395; x <= 399; x++) for (let z = 264; z <= 268; z++) {
    const ring = x === 395 || x === 399 || z === 264 || z === 268
    if (ring && !(x === 397 && z === 268)) { solid.add(key({ x, y: 93, z })); solid.add(key({ x, y: 94, z })); targets.push({ x, y: 95, z }) }
    targets.push({ x, y: 96, z })
  }
  return { solid, targets, feet: { x: 397.7, y: 92, z: 266.4 } }
}

test('Grim modeli: 4.5 isin parcasi ve tam kup (RotationPlace.java:120-129)', () => {
  const feet = { x: 0.5, y: 0, z: 0.5 }
  const north: Rotation = { yaw: 0, pitch: 0 } // facing -z
  assert.equal(grimAccepts(feet, { x: 0, y: 1, z: -4 }, north), true) // face z=-3 at 3.5
  assert.equal(grimAccepts(feet, { x: 0, y: 1, z: -6 }, north), false) // face z=-5 at 5.5: past the 4.5 segment
  assert.equal(grimAccepts(feet, { x: 0, y: 1, z: -4 }, { yaw: Math.PI / 2, pitch: 0 }), false) // looking west
  assert.equal(grimAccepts(feet, { x: 0, y: 1, z: -4 }, { yaw: Math.PI / 2, pitch: 0 }, north), true) // lastYaw/lastPitch candidate
})

test('olay kopyasi (magarada cukurda ziplarken koyma): eski yol Grim reddi uretir, yeni yol hic', async () => {
  const body = await bodyHelper()
  const { solid, targets, feet } = pitScene()
  const at = (tick: number): V => ({ x: feet.x, y: feet.y + (JUMP[Math.min(tick, JUMP.length - 1)] ?? 0), z: feet.z })
  let legacyFlags = 0, legacyTotal = 0
  const legacyDetail: string[] = []
  const fresh = { checked: 0, flags: 0, placed: 0 } // re-aim without landing wait
  const settled = { checked: 0, flags: 0, placed: 0 } // default: re-aim after landing (<= 6 ticks)
  for (const turnTicks of [1, 2, 3]) {
    for (let aimTick = 1; aimTick + turnTicks < JUMP.length; aimTick++) {
      for (const target of targets) {
        // Old: support and rotation from the eye at aimTick, block_place judged at aimTick + turnTicks.
        const legacy = makeBot(solid, at(aimTick))
        const pick = chooseSupport(body, legacy, target, LEGACY_PLACE_REACH)
        if (pick) {
          legacyTotal++
          if (!grimAccepts(at(aimTick + turnTicks), pick.ref.position, exactAim(at(aimTick), pick.ref.position.plus(pick.delta)))) {
            legacyFlags++
            if (legacyDetail.length < 3) legacyDetail.push(`${key(target)} yuz ${key(pick.face)} dusus ${(at(aimTick).y - at(aimTick + turnTicks).y).toFixed(2)}`)
          }
        }
        // New, without and with the landing wait.
        for (const [settleTicks, out] of [[0, fresh], [6, settled]] as const) {
          const bot = makeBot(solid, at(aimTick))
          let tick = aimTick
          const advance = (n: number): void => { tick += n; const p = at(tick); bot.entity.position.y = p.y; bot.entity.onGround = tick >= JUMP.length - 1 }
          bot.entity.onGround = false
          trackSentRotation(bot)
          const reach = placeReach(bot)
          const first = chooseSupport(body, bot, target, reach)
          if (!first) continue
          let usedFirst = false
          const aim = await aimAtFace(bot, first.ref.position, first.face, reach, {
            pickDelta: () => { if (!usedFirst) { usedFirst = true; if (tick === aimTick) return first.delta } return body.visibleBlockFaceDelta(bot, first.ref, first.face, reach) },
            lookAt: async (p) => { physicsLookAt(bot, p); advance(turnTicks) },
            waitTick: async () => advance(1)
          }, 3, settleTicks)
          out.checked++
          if (!aim.cursor) continue
          out.placed++
          if (!grimAccepts(bot.entity.position, first.ref.position, sentRotation(bot))) out.flags++
        }
      }
    }
  }
  console.log(`eski: ${legacyFlags}/${legacyTotal} Grim reddi (${legacyDetail.join(' | ')}); yeni (yeniden nisanda inis beklemesiz): ${fresh.placed}/${fresh.checked} koyma ${fresh.flags} red; yeni (varsayilan): ${settled.placed}/${settled.checked} koyma ${settled.flags} red`)
  assert.ok(legacyFlags >= 1, 'eski yol olay sahnesinde RotationPlace uretmeli')
  assert.equal(fresh.flags, 0)
  assert.equal(settled.flags, 0)
  // Lost clicks are cells whose support is no longer visible/in reach once the bot is back in the pit: the primitive
  // then tries the next support or reports it, and build_house walks closer (vanilla: you cannot click it either).
  assert.ok(settled.placed >= settled.checked * 0.85, `koyma orani ${settled.placed}/${settled.checked}`)
})

test('menzil: merkezden <= 1,2 kayik bot catı koselerine 4,5-5,0 bandindan tikliyordu; yeni menzil + nisangah Grim icinde', async () => {
  const body = await bodyHelper()
  // Cave ceiling y 4 over the plan floor y 0, outer ring at distance 3, house walls up; roof (y 3) to place.
  const solid = new Set<string>()
  for (let x = -6; x <= 6; x++) for (let z = -6; z <= 6; z++) {
    solid.add(key({ x, y: -1, z })); solid.add(key({ x, y: 4, z }))
    const r = Math.max(Math.abs(x), Math.abs(z))
    if (r >= 3) for (let y = 0; y < 4; y++) solid.add(key({ x, y, z }))
    if (r === 2) for (let y = 0; y < 3; y++) solid.add(key({ x, y, z }))
  }
  let legacyFlags = 0, legacyBand = 0, newFlags = 0, newPlaced = 0
  for (let fx = -1.2; fx <= 1.21; fx += 0.3) for (let fz = -1.2; fz <= 1.21; fz += 0.3) {
    if (Math.hypot(fx, fz) > 1.2) continue
    const feet = { x: 0.5 + fx, y: 0, z: 0.5 + fz }
    for (const target of [{ x: 2, y: 3, z: 2 }, { x: -2, y: 3, z: 2 }, { x: 2, y: 3, z: -2 }, { x: -2, y: 3, z: -2 }, { x: 2, y: 3, z: 1 }, { x: 1, y: 3, z: 2 }, { x: -2, y: 3, z: -1 }, { x: -1, y: 3, z: -2 }]) {
      const legacy = makeBot(solid, feet)
      const pick = chooseSupport(body, legacy, target, LEGACY_PLACE_REACH)
      if (pick) {
        if (pick.dist > 4.5) legacyBand++
        if (!grimAccepts(feet, pick.ref.position, exactAim(feet, pick.ref.position.plus(pick.delta)))) legacyFlags++
      }
      const bot = makeBot(solid, feet)
      trackSentRotation(bot)
      const reach = placeReach(bot)
      const sel = chooseSupport(body, bot, target, reach)
      if (!sel) continue
      assert.ok(sel.dist <= reach + 1e-9)
      const aim = await aimAtFace(bot, sel.ref.position, sel.face, reach, { pickDelta: () => sel.delta, lookAt: async (p) => physicsLookAt(bot, p), waitTick: async () => undefined })
      if (!aim.cursor) continue
      newPlaced++
      if (!grimAccepts(feet, sel.ref.position, sentRotation(bot))) newFlags++
    }
  }
  console.log(`eski: ${legacyFlags} Grim reddi, ${legacyBand} secim 4,5'in otesinde; yeni: ${newPlaced} koyma, ${newFlags} red`)
  assert.ok(legacyFlags >= 1)
  assert.equal(newFlags, 0)
  // live-grim-ev.ts sahne A'nin dort noktasi: eski yol dordunde de Grim reddi, yeni yol dordunde de koyar ve gecer.
  const sceneA: Array<[V, V]> = [[{ x: -0.5, y: 0, z: 0 }, { x: 2, y: 3, z: 2 }], [{ x: 1.5, y: 0, z: 1 }, { x: -2, y: 3, z: -2 }], [{ x: 0, y: 0, z: 1.5 }, { x: 2, y: 3, z: -2 }], [{ x: 1, y: 0, z: -0.5 }, { x: -2, y: 3, z: 2 }]]
  for (const [feet, target] of sceneA) {
    const legacy = makeBot(solid, feet)
    const pick = chooseSupport(body, legacy, target, LEGACY_PLACE_REACH)!
    assert.ok(pick && pick.dist > 4.5, `eski secim ${pick?.dist}`)
    assert.equal(grimAccepts(feet, pick.ref.position, exactAim(feet, pick.ref.position.plus(pick.delta))), false, `eski ${key(target)}`)
    const bot = makeBot(solid, feet)
    trackSentRotation(bot)
    const reach = placeReach(bot)
    const sel = chooseSupport(body, bot, target, reach)!
    assert.ok(sel, `yeni destek ${key(target)}`)
    const aim = await aimAtFace(bot, sel.ref.position, sel.face, reach, { pickDelta: () => sel.delta, lookAt: async (p) => physicsLookAt(bot, p), waitTick: async () => undefined })
    assert.ok(aim.cursor, `yeni nisangah ${key(target)}`)
    assert.equal(grimAccepts(feet, sel.ref.position, sentRotation(bot)), true, `yeni ${key(target)}`)
  }
})

test('bakis sirasinda dusen bot: eski yol eski gozden nisan alip ayni yuzu yolluyor, yeni yol yeniden nisan alir', async () => {
  // Support: stone at (0,1,-3) side face south (+z), target (0,1,-2); bot at (0.5, 1, 0.5) on a floor that
  // vanishes during the turn (falls to y 0: one block lower, like the bot in the tour).
  const solid = new Set<string>([key({ x: 0, y: 1, z: -3 }), key({ x: 0, y: -1, z: 0 }), key({ x: 0, y: -1, z: -1 })])
  const face = new Vec3(0, 0, 1)
  const ref = { x: 0, y: 1, z: -3 }
  const point = { x: 0.5, y: 1.5, z: -2.001 }
  // Old: rotation aimed from y 1, packet judged at y 0.
  const legacy = makeBot(solid, { x: 0.5, y: 1, z: 0.5 })
  physicsLookAt(legacy, point)
  legacy.entity.position.y = 0
  assert.equal(grimAccepts(legacy.entity.position, ref, { yaw: legacy.entity.yaw, pitch: legacy.entity.pitch }), false)
  // New: the first crosshair check fails at y 0, the bot re-aims from where it is.
  const bot = makeBot(solid, { x: 0.5, y: 1, z: 0.5 })
  trackSentRotation(bot)
  let looks = 0
  const aim = await aimAtFace(bot, ref, face, placeReach(bot), {
    pickDelta: () => ({ x: 0.5, y: 0.5, z: 0.999 }),
    lookAt: async (p) => { physicsLookAt(bot, p); if (looks++ === 0) bot.entity.position.y = 0 },
    waitTick: async () => undefined
  })
  assert.equal(aim.aims, 2)
  assert.ok(aim.cursor)
  assert.equal(grimAccepts(bot.entity.position, ref, sentRotation(bot)), true)
  assert.ok(Math.abs(aim.cursor!.z - 1) < 1e-9, 'imlec yuzun uzerinde (z = 1)')
})

test('nisangah: menzil disi bos, baska yuz ya da blok eslesmez', () => {
  const solid = new Set<string>([key({ x: 0, y: 1, z: -5 })])
  const bot = makeBot(solid, { x: 0.5, y: 0, z: 0.5 })
  bot.entity.yaw = 0; bot.entity.pitch = 0 // facing -z at eye height 1.62 -> face z=-4 at 4.5
  assert.equal(crosshairHit(bot, 4.45), undefined)
  const far = crosshairHit(bot, 4.6)
  assert.ok(far && Math.abs(far.distance - 4.5) < 1e-9)
  assert.equal(hitsFace(far, { x: 0, y: 1, z: -5 }, { x: 0, y: 0, z: 1 }), true)
  assert.equal(hitsFace(far, { x: 0, y: 1, z: -5 }, { x: 0, y: 1, z: 0 }), false)
  assert.equal(hitsFace(far, { x: 0, y: 2, z: -5 }, { x: 0, y: 0, z: 1 }), false)
})

test('gonderilen donus izleyicisi ve bayraklar', () => {
  const bot = makeBot(new Set(), { x: 0, y: 0, z: 0 })
  bot.entity.yaw = 1; bot.entity.pitch = 0.2
  trackSentRotation(bot)
  assert.deepEqual(sentRotation(bot), { yaw: 1, pitch: 0.2 }) // nothing sent yet: look target
  bot._client.write('position_look', { x: 0, y: 0, z: 0, yaw: 90, pitch: -30 })
  const r = sentRotation(bot)
  assert.ok(Math.abs(r.yaw - Math.PI / 2) < 1e-12 && Math.abs(r.pitch - Math.PI / 6) < 1e-12)
  assert.equal(bot.writes.length, 1, 'paket alttaki yaziciya gider')
  // Another layer replaced client.write (strict-guards uninstall): stale value dropped, reinstall works.
  bot._client.write = (name: string, params: any) => { bot.writes.push([name, params]) }
  assert.deepEqual(sentRotation(bot), { yaw: 1, pitch: 0.2 })
  trackSentRotation(bot)
  bot._client.write('look', { yaw: 0, pitch: 0 })
  assert.ok(Math.abs(sentRotation(bot).yaw - Math.PI) < 1e-12)
  trackSentRotation(bot) // idempotent
  bot._client.write('look', { yaw: 180, pitch: 0 })
  assert.equal(bot.writes.length, 3)
  assert.equal(blockInteractionRange(bot), 4.5)
  bot.entity.attributes = { 'minecraft:block_interaction_range': { value: 6 } }
  assert.equal(blockInteractionRange(bot), 6)
  assert.equal(placeReach(bot), 5.95)
  assert.equal(placeAimLegacy({ MCAI_PLACE_AIM_LEGACY: '1' }), true)
  assert.equal(placeAimLegacy({}), false)
})
