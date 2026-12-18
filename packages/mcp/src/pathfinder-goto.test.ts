// Gorev 18 A.3-3 (upstream mineflayer-pathfinder #375 / 84c3bd2): goto must reject an unreachable goal with NoPath
// (it resolved on the empty best-node path), must not resolve while the search is still slicing ('partial'), and an
// idle stop() must not latch and kill the next goal. Old behaviour: MCAI_PATHFINDER_GOTO_LEGACY=1.
// Real (patched) pathfinder index.js + lib/goto.js on a fake flat-world bot; no server.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { MineflayerBody } from './mineflayer-body.js'
import { isNoPathError } from './body/navigation.js'
import { classifyPathError } from './mcp-guards.js'

const require = createRequire(import.meta.url)
const { Vec3 } = require('vec3')
const { pathfinder, goals, Movements } = require('mineflayer-pathfinder')
const registry = require('prismarine-registry')('26.3')
const Block = require('prismarine-block')(registry)

function fakeBot(): any {
  const bot: any = new EventEmitter()
  bot.registry = registry
  bot.version = '26.3'
  bot.supportFeature = () => false
  bot.entity = { position: new Vec3(0.5, 1, 0.5), velocity: new Vec3(0, 0, 0), effects: {}, height: 1.8, width: 0.6, onGround: true, yaw: 0, pitch: 0 }
  bot.entities = {}
  bot.inventory = { items: () => [], slots: [] }
  bot.game = { gameMode: 'survival' }
  bot.controlState = {}
  bot.setControlState = () => {}
  bot.clearControlStates = () => {}
  bot.lookAt = async () => {}
  bot.look = async () => {}
  // Flat stone floor at y<=0, air above: the bot stands at y=1 and cannot build or climb.
  bot.blockAt = (p: any) => {
    const b = Block.fromStateId(p.y <= 0 ? registry.blocksByName.stone.defaultState : registry.blocksByName.air.defaultState, 0)
    b.position = new Vec3(Math.floor(p.x), Math.floor(p.y), Math.floor(p.z))
    return b
  }
  bot.world = { getBlock: bot.blockAt }
  pathfinder(bot)
  const movements = new Movements(bot)
  movements.canDig = false
  movements.allow1by1towers = false
  movements.scafoldingBlocks = []
  bot.pathfinder.setMovements(movements)
  return bot
}

async function withLegacy<T>(legacy: boolean, run: () => Promise<T>): Promise<T> {
  const prev = process.env.MCAI_PATHFINDER_GOTO_LEGACY
  if (legacy) process.env.MCAI_PATHFINDER_GOTO_LEGACY = '1'
  else delete process.env.MCAI_PATHFINDER_GOTO_LEGACY
  try { return await run() } finally {
    if (prev === undefined) delete process.env.MCAI_PATHFINDER_GOTO_LEGACY
    else process.env.MCAI_PATHFINDER_GOTO_LEGACY = prev
  }
}

/** Drive physics ticks until the promise settles (or maxTicks). */
async function settle(bot: any, promise: Promise<unknown>, maxTicks = 200): Promise<{ ok: boolean; error?: any; ticks: number }> {
  let state: { ok: boolean; error?: any } | undefined
  promise.then(() => { state = { ok: true } }, (error) => { state = { ok: false, error } })
  let ticks = 0
  while (!state && ticks < maxTicks) {
    bot.emit('physicsTick')
    ticks++
    await new Promise((r) => setTimeout(r, 1))
  }
  await new Promise((r) => setTimeout(r, 2))
  return { ...(state ?? { ok: false, error: new Error('did not settle') }), ticks }
}

const unreachable = () => new goals.GoalBlock(0, 6, 0) // five blocks straight up, nothing to build or climb

test('#375 goto: ulasilamaz hedef NoPath ile reddedilir; arama dilimlenirken (partial) resolve olmaz', async () => {
  await withLegacy(false, async () => {
    const bot = fakeBot()
    bot.pathfinder.searchRadius = 3 // small search space: A* exhausts it and reports 'noPath'
    const statuses: string[] = []
    bot.on('path_update', (r: any) => statuses.push(`${r.status}:${r.path.length}`))
    const result = await settle(bot, bot.pathfinder.goto(unreachable()))
    assert.equal(result.ok, false, `resolved after ${statuses.join(',')}`)
    assert.equal(result.error?.name, 'NoPath')
    assert.equal(isNoPathError(result.error), true)
    assert.equal(classifyPathError(result.error)?.code, 'PATH_NOT_FOUND')
    assert.ok(statuses.at(-1)?.startsWith('noPath:'), statuses.join(','))
  })
})

test('#375 goto: partial + bos yol beklenir, timeout reddedilir (genis arama)', async () => {
  await withLegacy(false, async () => {
    const bot = fakeBot()
    bot.pathfinder.thinkTimeout = 150
    bot.pathfinder.tickTimeout = 5
    const statuses: string[] = []
    bot.on('path_update', (r: any) => statuses.push(r.status))
    const result = await settle(bot, bot.pathfinder.goto(unreachable()), 2000)
    assert.ok(statuses.filter((s) => s === 'partial').length >= 1, `expected sliced search: ${statuses.join(',')}`)
    assert.equal(result.ok, false)
    assert.equal(result.error?.name, 'Timeout')
    assert.equal(classifyPathError(result.error)?.code, 'PATH_TIMEOUT')
  })
})

test('#375 duyarlilik: MCAI_PATHFINDER_GOTO_LEGACY=1 eski hatayi (ilk partial dilimde resolve) geri getirir', async () => {
  await withLegacy(true, async () => {
    const bot = fakeBot()
    bot.pathfinder.thinkTimeout = 150
    bot.pathfinder.tickTimeout = 5
    const statuses: string[] = []
    bot.on('path_update', (r: any) => statuses.push(r.status))
    const result = await settle(bot, bot.pathfinder.goto(unreachable()), 2000)
    assert.equal(result.ok, true, 'legacy goto resolves an unreachable goal')
    assert.deepEqual(statuses, ['partial'], 'and it does so on the first slice of a running search')
  })
})

test('#375 goto: hedefte zaten durulurken (success + bos yol) resolve', async () => {
  await withLegacy(false, async () => {
    const bot = fakeBot()
    const result = await settle(bot, bot.pathfinder.goto(new goals.GoalNear(0, 1, 0, 1)))
    assert.equal(result.ok, true, String(result.error))
  })
})

test('#375 stop(): bosta hemen biter, bayrak kalmaz; sonraki goal path_stop ile olmez', async () => {
  for (const legacy of [false, true]) {
    await withLegacy(legacy, async () => {
      const bot = fakeBot()
      let pathStops = 0
      bot.on('path_stop', () => { pathStops++ })
      bot.pathfinder.stop() // idle: nothing to stop
      assert.equal(pathStops, 0)
      bot.pathfinder.setGoal(new goals.GoalBlock(3, 1, 0))
      if (legacy) {
        assert.equal(pathStops, 1, 'legacy: the latched flag kills the next goal at once')
      } else {
        assert.equal(pathStops, 0, 'fixed: the next goal is not stopped')
        // A stop() while a goal is set still works.
        bot.pathfinder.stop()
        bot.pathfinder.setGoal(null)
        assert.equal(pathStops, 1)
      }
      bot.pathfinder.setGoal(null)
    })
  }
})

test('#375 sarmalayici: pathfinderGoto NoPath reddini gecirir (cagiran kendi mesafe denetimine duser)', async () => {
  await withLegacy(false, async () => {
    const body = new MineflayerBody({ host: '127.0.0.1', username: 'goto-test', auth: 'offline' })
    const bot = fakeBot()
    bot.pathfinder.searchRadius = 3
    const run = (body as any).pathfinderGoto(bot, unreachable(), new AbortController().signal, 5_000, 'test_goto') as Promise<void>
    const result = await settle(bot, run)
    assert.equal(result.ok, false)
    assert.equal(isNoPathError(result.error), true)
  })
})
