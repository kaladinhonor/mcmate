// Görev 36 (canlı duman testi bulgusu): ayarlardaki botName ve uyandırma sözcükleri MCP'ye MCMATE_BOT_NAMES olarak
// gider; MCP bunları oyun sohbetinde anma sayar ("Mate dur"). Canlıda yalnız hesabın kullanıcı adı tanınıyordu.
import test from 'node:test'
import assert from 'node:assert/strict'
import { settingsMcpEnv } from '../settings/runtime.js'

test('G36: botName and voice wake words reach the MCP as MCMATE_BOT_NAMES (both modes, no duplicates)', () => {
  const cfg = { botName: 'Mate', voice: { wakeWords: ['Mate', 'Arkadaş'] } }
  assert.equal(settingsMcpEnv(cfg, 'standalone', {}).MCMATE_BOT_NAMES, 'Mate,Arkadaş')
  assert.equal(settingsMcpEnv(cfg, 'plugin', {}).MCMATE_BOT_NAMES, 'Mate,Arkadaş')
})

test('G36: no name in the settings: MCMATE_BOT_NAMES is not set; names with a comma are dropped', () => {
  assert.equal(settingsMcpEnv({}, 'standalone', {}).MCMATE_BOT_NAMES, undefined)
  assert.equal(settingsMcpEnv({ botName: 'a,b', voice: { wakeWords: [' Mate '] } }, 'standalone', {}).MCMATE_BOT_NAMES, 'Mate')
})
