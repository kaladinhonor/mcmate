// Gorev 20 W10: small MCP follow-ups (server-login position, whisper result, coordinates setting, play hours, protected centres).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { serverLoginText } from './body/connection.js'
import { runInteractPrimitive } from './body/primitives-interact.js'
import { chatSafetyDenial } from './chat-safety.js'
import { PluginGuard, pluginModeFromEnv } from './plugin-mode.js'
import { parsePlayHours, playHoursOpen } from './play-hours.js'
import { PolicyBody, defaultAgentPolicy } from './policy.js'
import { MockBody } from './core-fixtures.js'

function withEnv<T> (vars: Record<string, string | undefined>, fn: () => T): T {
  const old: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) { old[k] = process.env[k]; if (vars[k] === undefined) delete process.env[k]; else process.env[k] = vars[k] }
  try { return fn() } finally { for (const k of Object.keys(old)) { if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k] } }
}

test('A18(2): the login listener receives the messagestr position', () => {
  const bot = new EventEmitter()
  const seen: Array<[string, string | undefined]> = []
  const off = serverLoginText(bot as any, (text, position) => seen.push([text, position]))
  bot.emit('messagestr', '[Rank] Bob: wrong password', 'chat')
  bot.emit('messagestr', 'Wrong password!', 'system')
  off()
  bot.emit('messagestr', 'after off', 'chat')
  assert.deepEqual(seen, [['[Rank] Bob: wrong password', 'chat'], ['Wrong password!', 'system']])
})

test('A46(6): a whisper the guarded chat did not send is reported as failed', async () => {
  const mk = (lastChatResult: unknown) => ({
    body: { strictGuards: { lastChatResult }, fail: (startedAt: number, code: string, message: string, retryable: boolean) => ({ ok: false, code, message, startedAt, endedAt: startedAt, evidence: {}, retryable }) } as any,
    bot: { whisper: () => undefined } as any
  })
  const action = { type: 'whisper', username: 'Alice', message: 'hi' } as const
  const quiet = mk({ accepted: false, code: 'LOGIN_QUIET', text: '', delayMs: 4000 })
  const denied = await runInteractPrimitive(quiet.body, quiet.bot, action, 1, new AbortController().signal)
  assert.equal(denied?.ok, false)
  assert.equal(denied?.code, 'LOGIN_QUIET')
  const full = mk({ accepted: false, code: 'CHAT_QUEUE_FULL', text: '', delayMs: 0 })
  assert.equal((await runInteractPrimitive(full.body, full.bot, action, 1, new AbortController().signal))?.retryable, true)
  const sent = mk({ accepted: true, code: 'SENT', text: '/tell Alice hi', delayMs: 0 })
  assert.equal(await runInteractPrimitive(sent.body, sent.bot, action, 1, new AbortController().signal), undefined, 'accepted: falls through to the generic OK result')
})

test('W4: MCMATE_COORDS_GAME_CHAT=0 blocks coordinates on the local profile; unset keeps the old behaviour; strict always blocks', () => {
  const text = 'base at 120 64 -300'
  withEnv({ MCMATE_COORDS_GAME_CHAT: undefined }, () => assert.equal(chatSafetyDenial(text, { strict: false }), undefined))
  withEnv({ MCMATE_COORDS_GAME_CHAT: '1' }, () => assert.equal(chatSafetyDenial(text, { strict: false }), undefined))
  withEnv({ MCMATE_COORDS_GAME_CHAT: '0' }, () => {
    assert.equal(chatSafetyDenial(text, { strict: false })?.code, 'CHAT_COORDINATES_BLOCKED')
    assert.equal(chatSafetyDenial('hello there', { strict: false }), undefined)
  })
  withEnv({ MCMATE_COORDS_GAME_CHAT: '1' }, () => assert.equal(chatSafetyDenial(text, { strict: true })?.code, 'CHAT_COORDINATES_BLOCKED'))
})

test('W4: play hours rule (same windows as the supervisor): same day, across midnight, days name the start day, from == to is all day', () => {
  const at = (iso: string): Date => new Date(iso)
  const day = parsePlayHours(JSON.stringify([{ from: '10:00', to: '12:00' }]))
  assert.equal(playHoursOpen(day, at('2026-12-16T11:00:00Z'), 'UTC'), true)
  assert.equal(playHoursOpen(day, at('2026-12-16T12:00:00Z'), 'UTC'), false)
  const night = parsePlayHours(JSON.stringify([{ days: ['fri'], from: '22:00', to: '02:00' }]))
  assert.equal(playHoursOpen(night, at('2026-12-18T23:00:00Z'), 'UTC'), true, 'Friday 23:00')
  assert.equal(playHoursOpen(night, at('2026-12-19T01:00:00Z'), 'UTC'), true, 'Saturday 01:00 belongs to Friday')
  assert.equal(playHoursOpen(night, at('2026-12-19T23:00:00Z'), 'UTC'), false, 'Saturday 23:00')
  assert.equal(playHoursOpen(parsePlayHours('[{"from":"00:00","to":"00:00"}]'), at('2026-12-16T03:00:00Z'), 'UTC'), true)
  assert.equal(playHoursOpen([], at('2026-12-16T03:00:00Z'), 'UTC'), true)
  assert.deepEqual(parsePlayHours('not json'), [])
  assert.deepEqual(parsePlayHours('[{"from":"25:00","to":"01:00"}]'), [])
  // the time zone moves the window
  assert.equal(playHoursOpen(day, at('2026-12-16T08:00:00Z'), 'Asia/Tokyo'), false, '17:00 in Tokyo')
  assert.equal(playHoursOpen(day, at('2026-12-16T02:00:00Z'), 'Asia/Tokyo'), true, '11:00 in Tokyo')
})

test('W4: plugin guard refuses action tools outside MCMATE_PLAY_HOURS, read-only tools still pass; MCMATE_RUNTIME_POLICY=0 restores the old behaviour', () => {
  const env = { MCMATE_PLUGIN_MODE: '1', MCMATE_PLAY_HOURS: JSON.stringify([{ from: '10:00', to: '12:00' }]), MCMATE_TIMEZONE: 'UTC' }
  const cfg = pluginModeFromEnv(env)
  assert.equal(cfg.playHours?.length, 1)
  assert.equal(cfg.timeZone, 'UTC')
  const closed = Date.parse('2026-12-16T15:00:00Z')
  const g = new PluginGuard(cfg, () => closed)
  const refused = g.check('goto')
  assert.equal(refused?.code, 'PLUGIN_PLAY_HOURS')
  assert.equal(g.actionBlock(), 'PLUGIN_PLAY_HOURS')
  assert.equal(g.check('recall'), undefined)
  const open = new PluginGuard(cfg, () => Date.parse('2026-12-16T11:00:00Z'))
  assert.equal(open.check('goto'), undefined)
  assert.equal(pluginModeFromEnv({ ...env, MCMATE_RUNTIME_POLICY: '0' }).playHours, undefined)
  assert.equal(pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1' }).playHours, undefined)
})

test('W4: a protected centre refuses mining, placing and interacting but not walking or looking; MCMATE_PROTECT_MOVE_LEGACY=1 refuses all', async () => {
  const policy = { ...defaultAgentPolicy, protectedCenters: [{ center: { x: 10, y: 64, z: 10 }, radius: 4 }] }
  const pos = { x: 10, y: 64, z: 10 }
  const run = async (action: any) => new PolicyBody(new MockBody(), policy).executePrimitive(action)
  assert.equal((await run({ type: 'goto', position: pos, tolerance: 1 })).ok, true)
  assert.equal((await run({ type: 'look_at', position: pos })).ok, true)
  assert.equal((await run({ type: 'mine', position: pos })).code, 'POLICY_DENIED')
  assert.equal((await run({ type: 'interact_block', position: pos })).code, 'POLICY_DENIED')
  process.env.MCMATE_PROTECT_MOVE_LEGACY = '1'
  try {
    assert.equal((await run({ type: 'goto', position: pos, tolerance: 1 })).code, 'POLICY_DENIED')
  } finally { delete process.env.MCMATE_PROTECT_MOVE_LEGACY }
})
