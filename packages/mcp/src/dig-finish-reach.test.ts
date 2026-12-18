// Gorev 20 A28(4): the patched digging.js must not send FINISH for a block the bot drifted out of reach of during the
// dig (water push / knockback, no forcedMove). Vanilla continueAttack: crosshair lost -> ABORT (face DOWN).
// Old: MCAI_DIG_FINISH_REACH_LEGACY=1.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const inject = require('mineflayer/lib/plugins/digging.js')
const { Vec3 } = require('vec3')
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

function setup() {
  const sent: Array<{ status: number; face: number }> = []
  const bot: any = new EventEmitter()
  // pre-26.3 action ids: START 0, ABORT 1, FINISH 2
  bot.supportFeature = () => false
  bot._client = { write: (name: string, p: any) => { if (name === 'block_dig') sent.push({ status: p.status, face: p.face }) } }
  bot.entity = { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62, onGround: true, effects: {} }
  bot.heldItem = null
  bot.inventory = { slots: [] }
  bot.getEquipmentDestSlot = () => 5
  bot.game = { gameMode: 'survival' }
  const target = { name: 'stone', type: 1, position: new Vec3(2, 64, 0), digTime: () => 120, shapes: [[0, 0, 0, 1, 1, 1]] }
  bot.blockAt = (p: any) => p.equals(target.position) ? target : { name: 'air', type: 0, position: p }
  bot.swingArm = () => {}
  bot._nextSequence = () => 1
  bot._updateBlockState = () => {}
  inject(bot)
  return { bot, sent, target }
}

async function drift(legacy: boolean) {
  const old = process.env.MCAI_DIG_FINISH_REACH_LEGACY
  if (legacy) process.env.MCAI_DIG_FINISH_REACH_LEGACY = '1'; else delete process.env.MCAI_DIG_FINISH_REACH_LEGACY
  try {
    const { bot, sent, target } = setup()
    const digging = bot.dig(target, 'ignore')
    const outcome = digging.then(() => 'done', (error: Error) => `rejected: ${error.message}`)
    await sleep(40)
    bot.entity.position = new Vec3(-5, 64, 0.5) // 7.6 blocks from the block centre, no forcedMove
    await sleep(250)
    return { sent, outcome: await Promise.race([outcome, sleep(200).then(() => 'pending')]) }
  } finally {
    if (old === undefined) delete process.env.MCAI_DIG_FINISH_REACH_LEGACY; else process.env.MCAI_DIG_FINISH_REACH_LEGACY = old
  }
}

test('A28(4): kazi sirasinda erisim disina suruklenince FINISH yerine ABORT (yuz 0) gider, dig reddedilir', async () => {
  const { sent, outcome } = await drift(false)
  assert.equal(sent[0]?.status, 0, 'START')
  assert.ok(!sent.some((p) => p.status === 2), `FINISH gitmemeli: ${JSON.stringify(sent)}`)
  const abort = sent.find((p) => p.status === 1)
  assert.ok(abort, `ABORT gitmeli: ${JSON.stringify(sent)}`)
  assert.equal(abort!.face, 0)
  assert.match(String(outcome), /rejected/)
})

test('A28(4): MCAI_DIG_FINISH_REACH_LEGACY=1 eski davranis (FINISH gider)', async () => {
  const { sent } = await drift(true)
  assert.ok(sent.some((p) => p.status === 2), JSON.stringify(sent))
})
