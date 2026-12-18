// Gorev 20 A38(1) (sky column), A38(3) (bot state reset on disconnect), C32 (short-walk box check for
// every hazard, not only lava).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { outUnderSky } from './navigation-skills.js'
import { directWalkRouteSafe } from './body/navigation.js'
import { disconnect } from './body/connection.js'
import { MineflayerBody } from './mineflayer-body.js'

// A38(1): a cave ceiling 60 blocks up is solid in the client world but not visible from the bot's eye
// (human_equivalent drops it from queryBlocks), so the visibility-filtered scan called it open sky.
function caveBody(ceilingY: number): any {
  return {
    queryBlocks: async () => [],
    solidAt: (p: { x: number; y: number; z: number }) => p.y === ceilingY || p.y === 63
  }
}

test('A38(1) outUnderSky: gorunmeyen ama katı 60 blok yukarıdaki tavan acik gok sayilmaz', async () => {
  const state = { position: { x: 0.1, y: 64, z: 0.1 }, skyLight: 0 }
  assert.equal(await outUnderSky(caveBody(124), state), false)
  process.env.MCAI_SKY_COLUMN_LEGACY = '1'
  try {
    assert.equal(await outUnderSky(caveBody(124), state), true, 'eski davranis: gorunurluk suzgecli tarama')
  } finally { delete process.env.MCAI_SKY_COLUMN_LEGACY }
})

test('A38(1) outUnderSky: yapraklar (gorunur) tavan sayilmaz, acik sutun acik', async () => {
  const leaves: any = {
    queryBlocks: async (q: any) => q.center.y === 70 && q.center.x === 0 && q.center.z === 0
      ? [{ name: 'oak_leaves', position: { x: 0, y: 70, z: 0 }, collision: true }]
      : [],
    solidAt: (p: { x: number; y: number; z: number }) => p.y === 70 && p.x === 0 && p.z === 0
  }
  assert.equal(await outUnderSky(leaves, { position: { x: 0.5, y: 64, z: 0.5 }, skyLight: 0 }), true)
  const open: any = { queryBlocks: async () => [], solidAt: () => false }
  assert.equal(await outUnderSky(open, { position: { x: 0.5, y: 64, z: 0.5 }, skyLight: 0 }), true)
})

// C32
const solid = (name: string) => ({ name, boundingBox: 'block' })
const air = { name: 'air', boundingBox: 'empty' }
function walkBot(side?: { name: string; boundingBox: string }): any {
  return {
    entity: { position: { x: 0.5, y: 64, z: 0.94 } },
    blockAt: (p: { x: number; y: number; z: number }) => {
      if (p.y <= 63) return solid('stone')
      if (side && p.x === 1 && p.y === 64 && p.z === 1) return side
      return air
    }
  }
}
const target = { x: 2.5, y: 64, z: 0.94 } as any

test('C32 directWalkRouteSafe: kutunun degdigi yan hucredeki kaktus/dut/ates kisa yuruyusu reddeder', () => {
  assert.equal(directWalkRouteSafe({} as any, walkBot(), target), true, 'duz zemin')
  for (const hazard of [solid('cactus'), { name: 'sweet_berry_bush', boundingBox: 'empty' }, { name: 'fire', boundingBox: 'empty' }, { name: 'lava', boundingBox: 'empty' }]) {
    assert.equal(directWalkRouteSafe({} as any, walkBot(hazard), target), false, hazard.name)
  }
  process.env.MCAI_SHORTWALK_BOX_LEGACY = '1'
  try {
    assert.equal(directWalkRouteSafe({} as any, walkBot(solid('cactus')), target), true, 'eski davranis yalniz lav kutusu')
    assert.equal(directWalkRouteSafe({} as any, walkBot({ name: 'lava', boundingBox: 'empty' }), target), false)
  } finally { delete process.env.MCAI_SHORTWALK_BOX_LEGACY }
})

test('A38(3) disconnect: guard, yogunluk onbellegi ve kapi kapatma durumu sifirlanir', async () => {
  const body = new MineflayerBody({ host: '127.0.0.1', port: 1, username: 'reset-test', auth: 'offline', version: '26.3' })
  const bot: any = new EventEmitter()
  bot.deactivateItem = () => undefined
  bot.moveVehicle = () => undefined
  bot.clearControlStates = () => undefined
  bot.quit = () => { bot.emit('end', 'quit') }
  bot.end = () => undefined
  body.bot = bot
  let uninstalled = 0
  body.strictGuards = { uninstall: () => { uninstalled++ } } as any
  body.densityIds = { bot, ids: [1, 2] }
  body.closingDoor = true
  body.doorsToClose.set('1,64,1', { position: { x: 1, y: 64, z: 1 } as any, at: Date.now() })
  await disconnect(body)
  assert.equal(uninstalled, 1)
  assert.equal(body.strictGuards, undefined)
  assert.equal(body.densityIds, undefined)
  assert.equal(body.closingDoor, false)
  assert.equal(body.doorsToClose.size, 0)
})
