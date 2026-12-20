// Görev 45 items 4 and 5 (Codex 13): /status says "connected" only after the real spawn AND connectionState 'connected';
// the sign claim wrapper is installed when mineflayer's plugins are loaded (not at createBot time).
// Each test first failed on the Görev 44 code (red), then on the fix (green). No server, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { resetBotState } from './body/connection.js'
import { claimOnUpdateSign, installSignClaimWhenReady } from './body/vanilla-client.js'
import { createSafeQuitAndStatus } from './mcp/lifecycle.js'

const nodeRequire = createRequire(import.meta.url)

// ------------------------------------------------------------------------------------------------ item 4

const readableStatus = { health: 20, food: 20, position: { x: 1, y: 64, z: 2 }, dimension: 'overworld', inventory: [], nearby: { visiblePlayers: [] }, timeOfDay: 1000, dayPhase: 'day', skyLight: 15, activeAction: null }

function statusCtx (over: { connectionState: string; hasSpawned?: boolean }) {
  const rawBody: any = { serverQueue: undefined, username: () => 'Bot', quickStatus: () => readableStatus, loginQuietRemainingMs: () => 0 }
  if (over.hasSpawned !== undefined) rawBody.hasSpawned = over.hasSpawned
  const ctx: any = { connectionState: over.connectionState, rawBody, backgroundJob: undefined, reflexSupervisorRunning: false, activeMcpControllers: new Set() }
  return { ctx, rawBody }
}
function statusOf (ctx: any): any {
  const before = process.env.STATUS_PORT
  process.env.STATUS_PORT = '0'
  try { return createSafeQuitAndStatus(ctx).statusBody() } finally { if (before === undefined) delete process.env.STATUS_PORT; else process.env.STATUS_PORT = before }
}

test('G45-4 /status: a readable world is not "connected" while reconnecting / connecting / stopped_* (even after an old spawn)', () => {
  for (const state of ['reconnecting', 'connecting', 'disconnected', 'stopped_kicked', 'stopped_duplicate_login', 'stopped_queue_timeout', 'stopped']) {
    for (const hasSpawned of [false, true]) {
      const { ctx } = statusCtx({ connectionState: state, hasSpawned })
      const s = statusOf(ctx)
      assert.equal(s.connected, false, `${state} spawned=${hasSpawned}`)
      assert.equal(s.connectionState, state)
    }
  }
})

test('G45-4 /status: state connected but no real spawn yet (the bot is reachable before spawn) is not connected', () => {
  const { ctx } = statusCtx({ connectionState: 'connected', hasSpawned: false })
  assert.equal(statusOf(ctx).connected, false)
  const noSignal = statusCtx({ connectionState: 'connected' }) // a body without the signal never counts as spawned
  assert.equal(statusOf(noSignal.ctx).connected, false)
})

test('G45-4 /status: real spawn + connectionState connected is connected, with the full body', () => {
  const { ctx } = statusCtx({ connectionState: 'connected', hasSpawned: true })
  const s = statusOf(ctx)
  assert.equal(s.connected, true)
  assert.equal(s.connectionState, 'connected')
  assert.deepEqual(s.position, { x: 1, y: 64, z: 2 })
})

test('G45-4 the spawn signal is dropped when the bot state is reset (a failed connect after spawn must not leave it set)', () => {
  const body: any = { hasSpawned: true, doorsToClose: new Set(), closingDoor: false }
  resetBotState(body)
  assert.equal(body.hasSpawned, false)
})

// ------------------------------------------------------------------------------------------------ item 5

const spyEditor = () => { const claims: any[] = []; return { claims, claim: (loc: any) => { claims.push(loc); return true } } }

/** Imitates mineflayer's lib/loader.js + plugin_loader.js: plugins (here: updateSign) are injected on `inject_allowed`, emitted on the next tick. */
function delayedPluginBot () {
  const bot: any = new EventEmitter()
  bot.once('inject_allowed', () => { bot.updateSign = (block: any, text: string) => { bot.sentSigns = [...(bot.sentSigns ?? []), `${block.position.x}:${text}`]; return 'sent' } })
  setTimeout(() => bot.emit('inject_allowed'), 0)
  return bot
}

test('G45-5 fake loader: at createBot time updateSign is missing; the wrapper is installed when the plugins are ready and claims once per call', async () => {
  const bot = delayedPluginBot()
  const editor = spyEditor()
  assert.equal(bot.updateSign, undefined)
  assert.equal(claimOnUpdateSign(bot, editor), false, 'the old, immediate installation cannot work')
  installSignClaimWhenReady(bot, editor)
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(typeof bot.updateSign, 'function')
  assert.equal(bot.updateSign({ position: { x: 1, y: 2, z: 3 } }, 'Merhaba'), 'sent')
  assert.deepEqual(bot.sentSigns, ['1:Merhaba'])
  assert.deepEqual(editor.claims, [{ x: 1, y: 2, z: 3 }])
})

test('G45-5 installed once: updateSign already there is wrapped at once; a second install does not double-claim', () => {
  const bot: any = new EventEmitter()
  bot.updateSign = () => 'ok'
  const editor = spyEditor()
  installSignClaimWhenReady(bot, editor)
  installSignClaimWhenReady(bot, editor)
  bot.updateSign({ position: { x: 5, y: 5, z: 5 } }, 'x')
  assert.equal(editor.claims.length, 1)
})

test('G45-5 a plugin that arrives a few ticks after inject_allowed is still wrapped (bounded retry), and a bot that never gets one is left alone', async () => {
  const late: any = new EventEmitter()
  const editor = spyEditor()
  installSignClaimWhenReady(late, editor, { retryMs: 1, maxRetries: 10 })
  late.emit('inject_allowed')
  setTimeout(() => { late.updateSign = () => 'late' }, 3)
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(late.updateSign({ position: { x: 1, y: 1, z: 1 } }, 'a'), 'late')
  assert.equal(editor.claims.length, 1)

  const never: any = new EventEmitter()
  installSignClaimWhenReady(never, spyEditor(), { retryMs: 1, maxRetries: 3 })
  never.emit('inject_allowed')
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(never.updateSign, undefined)
})

test('G45-5 REAL mineflayer 26.3 createBot (closed local port, no network): updateSign appears only after the plugins load; the call then claims exactly once', async () => {
  const mineflayer = nodeRequire('mineflayer') as typeof import('mineflayer')
  const closed = await new Promise<number>((resolve) => { const s = createServer(); s.listen(0, '127.0.0.1', () => { const port = (s.address() as any).port; s.close(() => resolve(port)) }) })
  const bot: any = mineflayer.createBot({ host: '127.0.0.1', port: closed, username: 'SignProbe', auth: 'offline', version: '26.3', logErrors: false, hideErrors: true } as any)
  bot.on('error', () => undefined)
  try {
    const written: any[] = []
    const realWrite = bot._client.write.bind(bot._client)
    bot._client.write = (name: string, params: any) => { if (name === 'update_sign') { written.push(params); return }; return realWrite(name, params) }
    const editor = spyEditor()
    assert.equal(bot.updateSign, undefined, 'mineflayer has not loaded its plugins when createBot returns')
    installSignClaimWhenReady(bot, editor)
    await new Promise((resolve) => setTimeout(resolve, 100))
    assert.equal(typeof bot.updateSign, 'function', 'plugins are loaded now')
    bot.updateSign({ position: { x: 7, y: 64, z: 9 } }, 'Merhaba')
    assert.equal(written.length, 1, 'the sign packet went out through the real updateSign')
    assert.deepEqual(editor.claims, [{ x: 7, y: 64, z: 9 }], 'claim count is 1')
  } finally {
    try { bot.end('test') } catch { /* closed */ }
    clearTimeout(bot._client?.closeTimer)
    try { bot._client?.socket?.destroy() } catch { /* closed */ }
  }
})
