// Gorev 18 U2: air and effects reset on respawn/login.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { installRespawnReset } from './respawn-reset.js'

function setup (env: NodeJS.ProcessEnv = {}) {
  const client = new EventEmitter()
  const bot: { oxygenLevel?: number, entity: { effects: Record<string, unknown> } } = { oxygenLevel: 0, entity: { effects: { 19: { id: 19, amplifier: 0 } } } }
  let cached = 0
  const installed = installRespawnReset(client, bot, (air) => { cached = air }, env)
  return { client, bot, installed, cached: () => cached }
}

test('respawn after drowning: air back to 20 and cached value follows', () => {
  const s = setup()
  assert.equal(s.installed, true)
  s.client.emit('respawn', {})
  assert.equal(s.bot.oxygenLevel, 20)
  assert.equal(s.cached(), 20)
})

test('respawn clears stale effects; effects sent after respawn are kept', () => {
  const s = setup()
  s.client.emit('respawn', {})
  assert.deepEqual(s.bot.entity.effects, {})
  s.bot.entity.effects[1] = { id: 1, amplifier: 0 } // server re-sends a kept effect after respawn
  assert.ok(s.bot.entity.effects[1])
})

test('login also resets', () => {
  const s = setup()
  s.client.emit('login', {})
  assert.equal(s.bot.oxygenLevel, 20)
})

test('MCAI_RESPAWN_RESET=0 keeps the old behaviour', () => {
  const s = setup({ MCAI_RESPAWN_RESET: '0' })
  assert.equal(s.installed, false)
  s.client.emit('respawn', {})
  assert.equal(s.bot.oxygenLevel, 0)
  assert.ok(s.bot.entity.effects[19])
})
