// Görev 29 Y03: the bridge child gets only the token names of ENABLED channels.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { bridgeChildEnv, bridgeEnvNames } from '../mcmate/plugin-service.mjs'

const BASE = { PATH: 'p', DISCORD_TOKEN: 'x', MY_TG: 'x', MCMATE_TELEGRAM_TOKEN: 'x', MY_DC: 'x' }
const childNames = (config) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g29-bridge-env-'))
  try { return Object.keys(bridgeChildEnv({ root, baseEnv: BASE, planEnv: {}, names: bridgeEnvNames(config), platform: 'linux' })).sort() } finally { fs.rmSync(root, { recursive: true, force: true }) }
}
const DC = { guildId: '1', voiceChannelId: '2', textChannelId: '3' }

test('Y03: web only -> no Discord or Telegram token reaches the bridge', () => {
  assert.deepEqual(childNames({ channels: { web: { enabled: true } } }), ['PATH'])
})

test('Y03: web + discord -> only the Discord token (custom name honoured)', () => {
  assert.deepEqual(childNames({ channels: { web: { enabled: true }, discord: { ...DC } } }), ['DISCORD_TOKEN', 'PATH'])
  assert.deepEqual(childNames({ channels: { web: { enabled: true }, discord: { ...DC, tokenEnv: 'MY_DC' } } }), ['MY_DC', 'PATH'])
})

test('Y03: discord + telegram -> both; a disabled one is dropped', () => {
  const both = { channels: { discord: { ...DC }, telegram: { enabled: true, tokenEnv: 'MY_TG' } } }
  assert.deepEqual(childNames(both), ['DISCORD_TOKEN', 'MY_TG', 'PATH'])
  assert.deepEqual(childNames({ channels: { discord: { ...DC, enabled: false }, telegram: { enabled: true } } }), ['MCMATE_TELEGRAM_TOKEN', 'PATH'])
  assert.deepEqual(childNames({ channels: { discord: { ...DC }, telegram: { enabled: false } } }), ['DISCORD_TOKEN', 'PATH'])
})

test('Y03: no channel -> no chat token names', () => {
  assert.deepEqual(bridgeEnvNames({ channels: {} }), [])
  assert.deepEqual(bridgeEnvNames(null), [])
  assert.deepEqual(childNames({}), ['PATH'])
})

test('F4: --voice without channels.discord keeps the default Discord token (bridge tries Discord); enabled:false still drops it', () => {
  assert.deepEqual(bridgeEnvNames({ channels: { web: { enabled: true } } }, { voice: true }), ['DISCORD_TOKEN'])
  assert.deepEqual(bridgeEnvNames({}, { voice: true }), ['DISCORD_TOKEN'])
  assert.deepEqual(bridgeEnvNames({ channels: { discord: { enabled: false } } }, { voice: true }), [])
  assert.deepEqual(bridgeEnvNames({ channels: { web: { enabled: true } } }), [])
})

test('F4: an invalid Discord tokenEnv name falls back to the default; Telegram passes the raw name (same rules as bridgePlan / the bridge)', () => {
  assert.deepEqual(bridgeEnvNames({ channels: { discord: { ...DC, tokenEnv: 'MY-DC' } } }), ['DISCORD_TOKEN'])
  // V4: bridgePlan and the Telegram adapter use `tokenEnv || default` as is, so the bridge must get that same name.
  assert.deepEqual(bridgeEnvNames({ channels: { telegram: { enabled: true, tokenEnv: 'tg-token' } } }), ['tg-token'])
  assert.deepEqual(bridgeEnvNames({ channels: { telegram: { enabled: true } } }), ['MCMATE_TELEGRAM_TOKEN'])
})
