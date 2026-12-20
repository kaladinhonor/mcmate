// Görev 44: Codex 12 findings D1 (long queue), D3/D4 (queue lines and end of the queue), D6 (B1 one reader, B2 sign).
// Each test first failed on the Görev 43 code (red), then on the fix (green). Fake clocks and fake bots; no server.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { queueWaitMin, queueWaitMs, waitForSpawn } from './body/connection.js'
import {
  applyVanillaProtocolFixes, claimOnUpdateSign, installVanillaSignEditor, parseQueueMessage, QueueTracker, SIGN_IDLE_CLOSE_MS,
  trackServerQueue, type SignUpdate
} from './body/vanilla-client.js'
import { classifyKick, isPermanentStop } from './kick-policy.js'
import { createConnection } from './mcp/connection.js'
import { activeServerQueue, createSafeQuitAndStatus } from './mcp/lifecycle.js'

const nodeRequire = createRequire(import.meta.url)
const protocolRequire = createRequire(nodeRequire.resolve('minecraft-protocol'))

/** A clock whose timers fire in order while it advances (the same clock feeds `now`). */
function fakeClock () {
  const list: Array<{ fn: () => void; at: number; id: number }> = []
  let now = 0
  let id = 0
  return {
    now: () => now,
    timers: { set: (fn: () => void, ms: number) => { list.push({ fn, at: now + ms, id: ++id }); return id }, clear: (h: unknown) => { const i = list.findIndex((t) => t.id === h); if (i >= 0) list.splice(i, 1) } },
    advance (ms: number) {
      const end = now + ms
      for (;;) {
        const next = list.filter((t) => t.at <= end).sort((a, b) => a.at - b.at)[0]
        if (!next) break
        list.splice(list.indexOf(next), 1)
        now = next.at
        next.fn()
      }
      now = end
    }
  }
}

// ------------------------------------------------------------------------------------------------ D3

test('D3: a queue line must be the whole line; a player-prefixed line is no queue line', () => {
  for (const line of ['<Ali> Sıran: 12', '[Discord] Ali: Sıran: 5/9', 'Ali » sıran: 3', 'Ali: Sıran: 3', '<Ali> Position in queue: 4', '[Staff] Queue position: 2/9', 'Ahmet: sıran gelince söyle', 'sıran 12 oldu ama sen yine de bekle bence', 'selam']) {
    assert.equal(parseQueueMessage(line), undefined, line)
  }
  const ok = (line: string): any => parseQueueMessage(line, 7)
  assert.equal(ok('Sıraya alındın. Sıran: 733')?.position, 733)
  const q = ok('Sıran: 647/711 - Tahmini süre: 10 dk 47 sn')!
  assert.deepEqual([q.position, q.total, q.etaSec], [647, 711, 647])
  assert.equal(ok('§aSıran: 12')?.position, 12, 'colour codes are stripped')
  assert.equal(ok('Sıran: 3/9')?.total, 9)
  assert.equal(ok('Position in queue: 12 of 40')?.total, 40)
  assert.equal(ok('Queue position: 3/9')?.position, 3)
  assert.equal(ok('You are #3 in the queue')?.position, 3)
  assert.equal(ok('You are now 5 of 8 in the queue.')?.total, 8)
  assert.equal(ok('Position in queue: 9 - ETA: 3 min')?.etaSec, 180)
})

test('D3: the tracker takes queue lines only before the first real spawn', () => {
  let now = 0
  const t = new QueueTracker(() => now)
  assert.equal(t.onText('<Ali> Sıran: 12'), undefined)
  assert.equal(t.current(), undefined)
  assert.equal(t.onText('Sıran: 12')?.position, 12)
  t.onSpawn()
  assert.equal(t.onText('Sıran: 11'), undefined, 'in the game a queue-looking line changes nothing')
  assert.equal(t.current(), undefined)
})

// ------------------------------------------------------------------------------------------------ D4

const queueLine = (n: number): string => `Sıran: ${n}/737 - Tahmini süre: ${Math.max(1, Math.round(n / 60))} dk`

function queueBot () {
  const clock = fakeClock()
  const bot = new EventEmitter()
  const queue = new QueueTracker(clock.now)
  const log: string[] = []
  let dropped = 0
  trackServerQueue(bot, queue, { log: (l) => log.push(l), onEnd: () => { dropped++ } })
  return { clock, bot, queue, log, dropped: () => dropped }
}

test('D4: a respawn 1.8 s after the last queue line does not end the queue (was: it did, or not, by a 2 s rule)', () => {
  const { clock, bot, queue } = queueBot()
  bot.emit('messagestr', 'Sıraya alındın. Sıran: 733', 'system')
  clock.advance(1_800)
  bot.emit('respawn')
  ;(bot as any).emit('respawn', {})
  assert.equal(queue.current()?.position, 733)
  clock.advance(5_000)
  bot.emit('respawn')
  assert.equal(queue.current()?.position, 733, 'a late respawn neither')
})

test('D4: silence is no proof of being in the game: still queued after 90 s, 30 min and 3 h, with the age of the last line', () => {
  const { clock, bot, queue } = queueBot()
  bot.emit('messagestr', queueLine(600), 'system')
  clock.advance(90_001)
  assert.equal(queue.current()?.position, 600)
  assert.equal(queue.current()?.ageSec, 90)
  clock.advance(30 * 60_000)
  assert.equal(queue.current()?.position, 600)
  assert.equal(queue.current()?.ageSec, 1_890)
  clock.advance(3 * 3600_000)
  assert.equal(queue.current()?.position, 600)
  assert.equal(queue.current()?.ageSec, 12_690)
})

test('D4: player chat never feeds the queue; the real spawn ends it', () => {
  const { bot, queue, log } = queueBot()
  bot.emit('messagestr', 'Sıran: 5', 'chat')
  assert.equal(queue.current(), undefined)
  bot.emit('messagestr', 'Sıran: 5', 'system')
  bot.emit('messagestr', 'Sıran: 4', 'game_info')
  assert.equal(queue.current()?.position, 4)
  bot.emit('spawn')
  assert.equal(queue.current(), undefined)
  assert.ok(log.some((l) => /queue over/.test(l)))
})

test('D4: a kick (and an end) clears the tracker and drops body.serverQueue once', () => {
  const a = queueBot()
  a.bot.emit('messagestr', queueLine(500), 'system')
  a.bot.emit('kicked', 'You are banned')
  a.bot.emit('end', 'socketClosed')
  assert.equal(a.queue.current(), undefined)
  assert.equal(a.dropped(), 1)
  const b = queueBot()
  b.bot.emit('messagestr', queueLine(500), 'system')
  b.bot.emit('end', 'socketClosed')
  assert.equal(b.queue.current(), undefined)
  assert.equal(b.dropped(), 1)
})

function statusCtx (over: Record<string, unknown> = {}) {
  const status = { health: 20, food: 20, position: { x: 1, y: 64, z: 2 }, dimension: 'overworld', inventory: [], nearby: { visiblePlayers: [] }, timeOfDay: 1000, dayPhase: 'day', skyLight: 15, activeAction: null }
  const rawBody: any = { serverQueue: undefined, username: () => 'Bot', quickStatus: () => status, loginQuietRemainingMs: () => 0 }
  const ctx: any = { connectionState: 'reconnecting', rawBody, backgroundJob: undefined, reflexSupervisorRunning: false, activeMcpControllers: new Set(), ...over }
  return { ctx, rawBody }
}
async function statusOf (ctx: any): Promise<any> {
  const before = process.env.STATUS_PORT
  process.env.STATUS_PORT = '0'
  try { return createSafeQuitAndStatus(ctx).statusBody() } finally { if (before === undefined) delete process.env.STATUS_PORT; else process.env.STATUS_PORT = before }
}

test('D4 /status: kick or stopped state > real spawn (connected) > queued; an old tracker cannot hide a stop', async () => {
  let now = 0
  const queue = new QueueTracker(() => now)
  queue.onText('Sıran: 12/40')
  now += 20_000
  const { ctx, rawBody } = statusCtx()
  rawBody.serverQueue = queue
  rawBody.quickStatus = () => { throw new Error('not connected') }
  // queued: connected false, state queued, the age of the last queue line
  let s = await statusOf(ctx)
  assert.equal(s.connected, false)
  assert.equal(s.connectionState, 'queued')
  assert.deepEqual([s.queue.position, s.queue.total, s.queue.ageSec], [12, 40, 20])
  // silence: still queued
  now += 30 * 60_000
  s = await statusOf(ctx)
  assert.equal(s.connectionState, 'queued')
  assert.equal(s.queue.ageSec, 1_820)
  // a kick: the stopped state shows even though the tracker was not cleared yet
  ctx.connectionState = 'stopped_kicked'
  s = await statusOf(ctx)
  assert.equal(s.connectionState, 'stopped_kicked')
  assert.equal(s.queue, undefined)
  assert.equal(s.connected, false)
  assert.equal(activeServerQueue(ctx), undefined)
  // the real spawn (G�rev 45 item 4: connected needs the body's spawn signal AND connectionState 'connected')
  ctx.connectionState = 'connected'
  rawBody.hasSpawned = true
  queue.onSpawn()
  rawBody.quickStatus = () => ({ health: 20, food: 20, position: { x: 1, y: 64, z: 2 }, dimension: 'overworld', inventory: [], nearby: { visiblePlayers: [] }, timeOfDay: 1000, dayPhase: 'day', skyLight: 15, activeAction: null })
  s = await statusOf(ctx)
  assert.equal(s.connected, true)
  assert.notEqual(s.connectionState, 'queued')
})

// ------------------------------------------------------------------------------------------------ D1

test('D1 acceptance: 65 min of queue lines every 16 s, then the real spawn: one connection, no re-login, success only after the spawn', async () => {
  const { clock, bot, queue, log } = queueBot()
  let settled: 'pending' | 'resolved' | 'rejected' = 'pending'
  const waiting = waitForSpawn(bot, queue, { queueWaitMs: queueWaitMs({}), now: clock.now, timers: clock.timers })
  waiting.then(() => { settled = 'resolved' }, () => { settled = 'rejected' })
  clock.advance(1_000)
  let n = 733
  bot.emit('messagestr', 'Sıraya alındın. Sıran: 733', 'system')
  for (let t = 1_000; t < 65 * 60_000; t += 16_000) {
    clock.advance(16_000)
    bot.emit('messagestr', queueLine(--n), 'system')
    if (t % (10 * 60_000) < 16_000) { await Promise.resolve(); assert.equal(settled, 'pending', `still waiting at ${Math.round(t / 60_000)} min`) }
  }
  await Promise.resolve()
  assert.equal(settled, 'pending', 'no success and no failure before the spawn')
  assert.ok(queue.current(), 'queued')
  assert.equal(bot.listenerCount('end') >= 1, true, 'the same connection is still waited on')
  bot.emit('spawn')
  await waiting
  assert.equal(settled, 'resolved')
  assert.equal(queue.current(), undefined)
  assert.ok(log.some((l) => /spawned in the game/.test(l)))
})

test('D1: the hard limit ends the wait with QUEUE_TIMEOUT exactly at the limit (not rounded to the 20 s check)', async () => {
  const { clock, bot, queue } = queueBot()
  const got: { error?: Error } = {}
  const waiting = waitForSpawn(bot, queue, { queueWaitMs: 5 * 60_000 + 7_000, now: clock.now, timers: clock.timers }).catch((e) => { got.error = e })
  bot.emit('messagestr', queueLine(700), 'system')
  clock.advance(5 * 60_000 + 6_999)
  await Promise.resolve()
  assert.equal(got.error, undefined, 'one ms before the limit')
  clock.advance(1)
  await waiting
  assert.match((got as { error?: Error }).error?.message ?? '', /^QUEUE_TIMEOUT: .*5 min/)
})

test('D1: no queue line and no spawn within 20 s is still the old initial-spawn timeout (transient)', async () => {
  const { clock, bot, queue } = queueBot()
  let error = undefined as Error | undefined
  const waiting = waitForSpawn(bot, queue, { queueWaitMs: 120 * 60_000, now: clock.now, timers: clock.timers }).catch((e) => { error = e })
  clock.advance(20_000)
  await waiting
  assert.equal(error?.message, 'Timed out waiting for initial spawn')
  assert.equal(classifyKick(error).reconnect, true)
})

test('D1: QUEUE_TIMEOUT is stopped_queue_timeout, never a reconnect, and not a permanent stop', () => {
  const error = new Error('QUEUE_TIMEOUT: still in the server queue after 120 min (MCMATE_QUEUE_WAIT_MIN); not logging in again, a new login would start at the back of the queue')
  const c = classifyKick(error)
  assert.equal(c.category, 'queue_timeout')
  assert.equal(c.reconnect, false)
  assert.equal(c.stopState, 'stopped_queue_timeout')
  assert.equal(isPermanentStop('stopped_queue_timeout'), false)
  assert.equal(classifyKick(new Error(`Error: ${error.message}`)).stopState, 'stopped_queue_timeout')
})

const ENV_KEYS = ['MINECRAFT_HOST', 'MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MINECRAFT_USERNAME', 'FORBIDDEN_ACCOUNTS', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'MCMATE_CONNECTION_LOCK', 'MCAI_BAGLANTI_KILIDI']
function connectionCtx (connect: () => Promise<void>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g44-conn-'))
  for (const k of ENV_KEYS) delete process.env[k]
  process.env.MINECRAFT_HOST = '127.0.0.1'
  process.env.MINECRAFT_USERNAME = 'Probe'
  const stateFile = path.join(dir, 'state.json')
  process.env.MCMATE_STATE_FILE = stateFile
  const calls = { connect: 0, events: [] as string[] }
  const ctx: any = {
    serverProfile: { strict: false, name: 'local', limits: { reconnectScheduleMs: [10_000, 30_000], reconnectMaxConsecutive: 3 } },
    patchStatus: undefined, connectionState: 'idle', stopping: false, reconnecting: false, connectPromise: undefined, reconnectTimer: undefined, runtimeVersion: '26.3',
    notifier: { markConnected: () => undefined },
    body: { connect: async () => { calls.connect++; await connect() } },
    rawBody: {
      setConnectionState: () => undefined,
      emitSystemEvent: (type: string, subject: string) => { calls.events.push(`${type}:${subject}`) },
      registrySnapshot: () => ({ version: '26.3' }), onLifecycle: () => undefined, lastDisconnectInfo: () => undefined, getConnectionState: () => 'connected'
    }
  }
  return { ctx, calls, stateFile, cleanup: () => { if (ctx.reconnectTimer) clearTimeout(ctx.reconnectTimer); for (const k of ENV_KEYS) delete process.env[k] } }
}

test('D1: after the limit the MCP stops (stopped_queue_timeout), schedules no reconnect, logs in once; the state file says not permanent', async () => {
  const { clock, bot, queue } = queueBot()
  const { ctx, calls, stateFile, cleanup } = connectionCtx(() => waitForSpawn(bot, queue, { queueWaitMs: 5 * 60_000, now: clock.now, timers: clock.timers }))
  try {
    const conn = createConnection(ctx, { checkPatches: () => ({ ok: true, checked: 1, problems: [] }) })
    conn.startConnection()
    bot.emit('messagestr', queueLine(300), 'system')
    for (let t = 0; t < 5 * 60_000; t += 16_000) { clock.advance(Math.min(16_000, 5 * 60_000 - t)); bot.emit('messagestr', queueLine(300 - t / 16_000), 'system') }
    await (ctx.connectPromise as Promise<unknown>).catch(() => undefined)
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(ctx.connectionState, 'stopped_queue_timeout')
    assert.equal(ctx.reconnectTimer, undefined, 'no reconnect timer')
    assert.equal(calls.connect, 1, 'one login, no re-login')
    assert.ok(calls.events.some((e) => e.startsWith('connection_stopped:stopped_queue_timeout')), calls.events.join(','))
    assert.ok(!calls.events.some((e) => e.startsWith('connection_reconnect_scheduled')))
    const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'))
    assert.equal(saved.state, 'stopped_queue_timeout')
    assert.equal(saved.permanent, false)
    assert.match(saved.reason, /queue_timeout/)
  } finally { cleanup() }
})

test('D1: a queue of 65 min that ends in a real spawn is one login and the state is connected afterwards', async () => {
  const { clock, bot, queue } = queueBot()
  const { ctx, calls, cleanup } = connectionCtx(() => waitForSpawn(bot, queue, { queueWaitMs: queueWaitMs({}), now: clock.now, timers: clock.timers }))
  try {
    const conn = createConnection(ctx, { checkPatches: () => ({ ok: true, checked: 1, problems: [] }) })
    conn.startConnection()
    bot.emit('messagestr', 'Sıraya alındın. Sıran: 733', 'system')
    for (let t = 0; t < 65 * 60_000; t += 16_000) { clock.advance(16_000); bot.emit('messagestr', queueLine(500), 'system') }
    assert.notEqual(ctx.connectionState, 'connected', 'not connected before the spawn')
    bot.emit('spawn')
    await ctx.connectPromise
    assert.equal(ctx.connectionState, 'connected')
    assert.equal(calls.connect, 1)
    assert.equal(ctx.reconnectTimer, undefined)
  } finally { cleanup() }
})

test('D1: the minute value is one whole number (the Colab CLI sends the same one to the VM)', () => {
  assert.equal(queueWaitMin({}), 120)
  assert.equal(queueWaitMin({ MCMATE_QUEUE_WAIT_MIN: '0.4' }), 1)
  assert.equal(queueWaitMin({ MCMATE_QUEUE_WAIT_MIN: '1599.6' }), 1440)
  assert.equal(queueWaitMin({ MCMATE_QUEUE_WAIT_MIN: '-5' }), 120)
})

// ------------------------------------------------------------------------------------------------ D6 B1

test('D6 B1: ONE reader reads the real login packet and then a respawn with previousGamemode -1', () => {
  const LOGIN_HEX = '32000000010103136d696e6563726166743a6f766572776f726c64146d696e6563726166743a7468655f6e6574686572116d696e6563726166743a7468655f656e64010a0901000000136d696e6563726166743a6f766572776f726c64d15a6c310f2d5ffb00ffffffff0f00000000000101'
  applyVanillaProtocolFixes('26.3', (v) => protocolRequire('minecraft-data')(v).protocol)
  // minecraft-protocol caches compiled protocols per state/direction/version: compile from the fixed data, then use one reader.
  try {
    const cachePath = protocolRequire.resolve('minecraft-protocol/src/transforms/serializer.js')
    delete nodeRequire.cache[cachePath]
    delete protocolRequire.cache[cachePath]
  } catch { /* layout without that file */ }
  const { createDeserializer, createSerializer } = protocolRequire('minecraft-protocol/src/transforms/serializer.js')
  const reader = createDeserializer({ state: 'play', isServer: false, version: '26.3' })
  const writer = createSerializer({ state: 'play', isServer: true, version: '26.3' })

  const loginBuf = Buffer.from(LOGIN_HEX, 'hex')
  const login = reader.parsePacketBuffer(loginBuf)
  assert.equal(login.metadata.size, loginBuf.length)
  assert.equal(login.data.name, 'login')
  assert.equal(login.data.params.worldState.previousGamemode, -1)

  // The respawn packet is built from the 26.3 packet definition with the serializer (same SpawnInfo as login).
  const spawnInfo = { ...login.data.params.worldState, name: 'minecraft:overworld', seaLevel: 63 }
  const respawnBuf = writer.createPacketBuffer({ name: 'respawn', params: { worldState: spawnInfo, copyMetadata: 1 } })
  assert.ok(respawnBuf.length > 10)
  assert.ok(respawnBuf.includes(Buffer.from('ffffffff0f', 'hex')), 'previousGamemode -1 is written as a 5-byte varint')
  const respawn = reader.parsePacketBuffer(respawnBuf) // the SAME reader, after the login packet
  assert.equal(respawn.metadata.size, respawnBuf.length, 'the whole respawn packet is consumed')
  assert.equal(respawn.data.name, 'respawn')
  assert.equal(respawn.data.params.worldState.previousGamemode, -1)
  assert.equal(respawn.data.params.worldState.gamemode, 'survival')
  assert.equal(respawn.data.params.worldState.name, 'minecraft:overworld')
  assert.equal(respawn.data.params.worldState.seaLevel, 63)
  assert.equal(respawn.data.params.copyMetadata, 1)
  // and the login again, after the respawn
  assert.equal(reader.parsePacketBuffer(loginBuf).data.params.worldState.previousGamemode, -1)
})

// ------------------------------------------------------------------------------------------------ D6 B2

function signClient () {
  return Object.assign(new EventEmitter(), { sent: [] as SignUpdate[], write (_n: string, p: any) { this.sent.push(p) } })
}

test('D6 B2: the automatic close waits 10 s by default (a human needs time to type)', () => {
  assert.equal(SIGN_IDLE_CLOSE_MS, 10_000)
  const client = signClient()
  const clock = fakeClock()
  installVanillaSignEditor(client, { timers: clock.timers })
  client.emit('open_sign_entity', { location: { x: 1, y: 2, z: 3 }, isFrontText: true })
  clock.advance(9_900)
  assert.equal(client.sent.length, 0)
  clock.advance(200)
  assert.equal(client.sent.length, 1)
})

test('D6 B2: claim(location) cancels the pending close of exactly that sign', () => {
  const client = signClient()
  const clock = fakeClock()
  const editor = installVanillaSignEditor(client, { timers: clock.timers })
  const here = { x: 1, y: 2, z: 3 }
  client.emit('open_sign_entity', { location: here, isFrontText: true })
  assert.equal(editor.claim({ x: 9, y: 9, z: 9 }), false, 'another sign: nothing claimed')
  clock.advance(5_000)
  assert.equal(editor.claim({ ...here }), true)
  clock.advance(60_000)
  assert.equal(client.sent.length, 0, 'the bot wrote the sign itself: no second, unchanged answer')
  assert.equal(editor.claim(here), false, 'nothing pending any more')
  // a later sign is closed as before
  client.emit('open_sign_entity', { location: { x: 4, y: 4, z: 4 }, isFrontText: true })
  clock.advance(10_001)
  assert.equal(client.sent.length, 1)
})

test('D6 B2: bot.updateSign is wrapped so that it claims the sign after the call went out; a throwing call claims nothing', () => {
  const client = signClient()
  const clock = fakeClock()
  const editor = installVanillaSignEditor(client, { timers: clock.timers })
  const order: string[] = []
  const bot: any = { updateSign: (block: any, text: string, back?: boolean) => { order.push(`update:${block.position.x}:${text}:${back ?? false}`); if (text === 'boom') throw new Error('no sign'); return 'sent' } }
  assert.equal(claimOnUpdateSign(bot, editor), true)
  client.emit('open_sign_entity', { location: { x: 1, y: 2, z: 3 }, isFrontText: true })
  assert.throws(() => bot.updateSign({ position: { x: 1, y: 2, z: 3 } }, 'boom'), /no sign/)
  clock.advance(5_000)
  assert.equal(editor.claim({ x: 1, y: 2, z: 3 }), true, 'the failed call claimed nothing; this claim finds the pending close')
  client.emit('open_sign_entity', { location: { x: 1, y: 2, z: 3 }, isFrontText: true })
  assert.equal(bot.updateSign({ position: { x: 1, y: 2, z: 3 } }, 'Merhaba', true), 'sent')
  clock.advance(60_000)
  assert.equal(client.sent.length, 0, 'claimed by the bot\'s own updateSign')
  assert.deepEqual(order, ['update:1:boom:false', 'update:1:Merhaba:true'])
  assert.equal(claimOnUpdateSign({}, editor), false, 'a bot without updateSign is left alone')
})
