// Gorev 10: kazi paketi bayat/siviya donen bloga gitmez (vendor/yamalar/mineflayer-digging.js, MCAI_DIG_STALE_LEGACY).
// Gercek (yamali) digging eklentisi sahte bot uzerinde: START=0, FINISH=3 (26.3 eylem kimlikleri; CHANGE_DESTROY_DIRECTION id 1'e girdi).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const inject = require('mineflayer/lib/plugins/digging.js')
const { Vec3 } = require('vec3')
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

const POS = new Vec3(0, 1, 0)
const block = (name: string, type: number, ms = 30): any => ({ name, type, position: POS, digTime: () => ms, shapes: [[0, 0, 0, 1, 1, 1]] })

function fakeBot(): { bot: any; sent: number[]; world: Map<string, any> } {
  const world = new Map<string, any>()
  const sent: number[] = []
  const bot: any = new EventEmitter()
  // sunucu gibi: FINISH (3) gelince blok kirilir, blockUpdate (hava) yollanir; dig() sozu bununla biter
  bot._client = { write: (name: string, packet: any) => {
    if (name !== 'block_dig') return
    sent.push(packet.status)
    if (packet.status === 3) setImmediate(() => { const air = block('air', 0); world.set(String(POS), air); bot.emit(`blockUpdate:${POS}`, null, air) })
  } }
  bot.supportFeature = () => true
  bot.heldItem = null
  bot.getEquipmentDestSlot = () => 5
  bot.inventory = { slots: [] }
  bot.game = { gameMode: 'survival' }
  bot.entity = { position: new Vec3(0.5, 1, 2.5), eyeHeight: 1.62, onGround: true, effects: {} }
  bot.blockAt = (p: any) => world.get(String(p)) ?? null
  bot._nextSequence = () => 1
  bot.swingArm = () => undefined
  bot._updateBlockState = () => undefined
  inject(bot)
  return { bot, sent, world }
}

function withEnv(value: string | undefined, run: () => Promise<void>): Promise<void> {
  const old = process.env.MCAI_DIG_STALE_LEGACY
  if (value === undefined) delete process.env.MCAI_DIG_STALE_LEGACY
  else process.env.MCAI_DIG_STALE_LEGACY = value
  return run().finally(() => { if (old === undefined) delete process.env.MCAI_DIG_STALE_LEGACY; else process.env.MCAI_DIG_STALE_LEGACY = old })
}

for (const now of [['air', 0], ['water', 86], ['bubble_column', 87]] as const) {
  test(`bayat Block, dunyada artik ${now[0]}: paket yok, dig hemen doner`, () => withEnv(undefined, async () => {
    const { bot, sent, world } = fakeBot()
    world.set(String(POS), block(now[0], now[1]))
    const t = Date.now()
    await bot.dig(block('stone', 1, 300), 'ignore')
    assert.ok(Date.now() - t < 100)
    await sleep(350)
    assert.deepEqual(sent, [])
  }))
}

test('kazarken blok suya donerse kazi biter, FINISH gitmez', () => withEnv(undefined, async () => {
  const { bot, sent, world } = fakeBot()
  world.set(String(POS), block('stone', 1, 300))
  const digging = bot.dig(block('stone', 1, 300), 'ignore')
  await sleep(50)
  const water = block('water', 86)
  world.set(String(POS), water)
  bot.emit(`blockUpdate:${POS}`, block('stone', 1), water)
  await digging
  await sleep(350)
  assert.deepEqual(sent, [0])
}))

test('normal kazi: START + FINISH', () => withEnv(undefined, async () => {
  const { bot, sent, world } = fakeBot()
  world.set(String(POS), block('dirt', 10, 30))
  await bot.dig(block('dirt', 10, 30), 'ignore')
  assert.deepEqual(sent, [0, 3])
}))

test('eski davranis (MCAI_DIG_STALE_LEGACY=1): bayat bloga START + FINISH gider', () => withEnv('1', async () => {
  const { bot, sent, world } = fakeBot()
  world.set(String(POS), block('air', 0))
  await bot.dig(block('stone', 1, 30), 'ignore')
  assert.deepEqual(sent, [0, 3])
}))

test('kazi baslamadan bot isinlandiysa (erisim disi) START gitmez, dig hata verir', () => withEnv(undefined, async () => {
  const { bot, sent, world } = fakeBot()
  world.set(String(POS), block('stone', 1, 30))
  bot.entity.position = new Vec3(200.5, 1, 0.5)
  await assert.rejects(bot.dig(block('stone', 1, 30), 'ignore'), /out of reach/)
  await sleep(100)
  assert.deepEqual(sent, [])
}))
