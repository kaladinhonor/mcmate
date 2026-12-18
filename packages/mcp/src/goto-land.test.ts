// Gorev 11: goto/directWalkToward judge arrival on the ground (SONUC.md: "vardim" on the first jump tick, y+0.42).
import test from 'node:test'
import assert from 'node:assert/strict'
import { directArrival, gotoLandLegacy, isAirborne, LANDING_MAX_TICKS, waitUntilLanded, type LandBot } from './goto-land.js'

// Vanilla jump from y=92: velocity 0.42, gravity 0.08, drag 0.98 per tick; lands back on y=93 (a 1-block step up)
// or on y=92 (pit) depending on `floor`.
function jumpingBot(startY: number, floor: number, feet = 'air'): LandBot & { ticks: number } {
  let vy = 0.42
  const bot = {
    ticks: 0,
    entity: { onGround: false, position: { x: 0.5, y: startY + 0.42, z: 0.5 } } as any,
    blockAt: () => ({ name: feet }),
    async waitForTicks(n: number) {
      for (let i = 0; i < n; i++) {
        bot.ticks++
        vy = (vy - 0.08) * 0.98
        const next = bot.entity.position.y + vy
        if (next <= floor && vy < 0) { bot.entity.position.y = floor; bot.entity.onGround = true; vy = 0 } else bot.entity.position.y = next
      }
    }
  }
  return bot
}

test('isAirborne: ground, fluids, cobweb and climbables are not "in the air"', () => {
  const b = jumpingBot(92, 93)
  assert.equal(isAirborne(b), true)
  b.entity.onGround = true
  assert.equal(isAirborne(b), false)
  b.entity.onGround = false
  b.entity.isInWater = true
  assert.equal(isAirborne(b), false)
  b.entity.isInWater = false
  for (const name of ['ladder', 'vine', 'scaffolding', 'twisting_vines_plant', 'cave_vines']) assert.equal(isAirborne(jumpingBot(92, 93, name)), false, name)
  // Unknown onGround (no physics yet) is not treated as airborne.
  assert.equal(isAirborne({ entity: { position: { x: 0, y: 0, z: 0 } }, blockAt: () => null, waitForTicks: async () => {} }), false)
})

test('jump onto the next step: goto waits for the landing, then the measurement is on the ground', async () => {
  const b = jumpingBot(92, 93)
  const target = { x: 0.5, y: 93, z: 0.5 }
  const dist = (): number => Math.abs(b.entity.position.y - target.y)
  // Old rule: first jump tick, 0.58 <= 0.8 -> "arrived" mid-air.
  assert.equal(directArrival(dist(), 0.8, isAirborne(b), true), 'arrived')
  assert.equal(directArrival(dist(), 0.8, isAirborne(b), false), 'land')
  const landed = await waitUntilLanded(b)
  assert.deepEqual({ wasAirborne: landed.wasAirborne, landed: landed.landed }, { wasAirborne: true, landed: true })
  assert.ok(landed.ticks <= 12, `landing took ${landed.ticks} ticks`)
  assert.equal(b.entity.position.y, 93)
  assert.equal(directArrival(dist(), 0.8, isAirborne(b), false), 'arrived')
})

test('jump inside a pit falls back below the target: no arrival after landing', async () => {
  const b = jumpingBot(92, 92)
  const dist = (): number => Math.abs(b.entity.position.y - 93)
  assert.equal(directArrival(dist(), 0.8, isAirborne(b), false), 'land')
  await waitUntilLanded(b)
  assert.equal(b.entity.position.y, 92)
  assert.equal(directArrival(dist(), 0.8, isAirborne(b), false), 'walk')
})

test('landing wait is bounded (30 ticks) and stops on abort', async () => {
  const falling: LandBot & { ticks: number } = { ticks: 0, entity: { onGround: false, position: { x: 0, y: 200, z: 0 } }, blockAt: () => ({ name: 'air' }), async waitForTicks() { falling.ticks++ } }
  const r = await waitUntilLanded(falling)
  assert.equal(r.landed, false)
  assert.equal(r.ticks, LANDING_MAX_TICKS)
  const ac = new AbortController()
  ac.abort()
  falling.ticks = 0
  const aborted = await waitUntilLanded(falling, { signal: ac.signal })
  assert.equal(aborted.ticks, 0)
  // Already on the ground: no wait at all.
  falling.entity.onGround = true
  assert.deepEqual(await waitUntilLanded(falling), { wasAirborne: false, landed: true, ticks: 0 })
})

test('MCAI_GOTO_LAND_LEGACY=1 keeps the old mid-air arrival', () => {
  const old = process.env.MCAI_GOTO_LAND_LEGACY
  try {
    process.env.MCAI_GOTO_LAND_LEGACY = '1'
    assert.equal(gotoLandLegacy(), true)
    assert.equal(directArrival(0.5, 0.8, true), 'arrived')
    delete process.env.MCAI_GOTO_LAND_LEGACY
    assert.equal(directArrival(0.5, 0.8, true), 'land')
    assert.equal(directArrival(1.0, 0.8, false), 'walk')
  } finally {
    if (old === undefined) delete process.env.MCAI_GOTO_LAND_LEGACY
    else process.env.MCAI_GOTO_LAND_LEGACY = old
  }
})
