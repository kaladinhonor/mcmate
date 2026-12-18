// C40-a / A34-4: the voice bridge (@discordjs/voice) needs Node 24.17+, the rest Node 24+. doctor says so.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runDoctor, VOICE_MIN_NODE } from '../mcmate/doctor.mjs'

async function doctorWith(cfg, nodeVersion) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-node-'))
  const configFile = path.join(root, 'config.json')
  fs.writeFileSync(configFile, JSON.stringify({ version: 1, ...cfg }))
  return runDoctor({ root, configFile, env: {}, quick: true, portCheck: async () => true, nodeVersion })
}

// Görev 26 B7: "voice on" means Discord voice is really used (channels.discord with a voice channel, not switched
// off). There is no voice.enabled setting (the schema refuses it), so a `voice` section alone asks for nothing.
const DISCORD = { tokenEnv: 'DISCORD_TOKEN', guildId: '111111111111111111', voiceChannelId: '222222222222222222', textChannelId: '333333333333333333' }

test('Discord voice + Node 24.15 fails the node.voice check; Node 24.17, no voice channel or Discord off passes', async () => {
  assert.equal(VOICE_MIN_NODE, '24.17.0')
  const old = await doctorWith({ voice: { language: 'en' }, channels: { discord: DISCORD } }, '24.15.0')
  const c = old.checks.find((x) => x.id === 'node.voice')
  assert.equal(c?.level, 'fail')
  assert.equal(c.key, 'doctor.node.voiceOld')
  assert.equal((await doctorWith({ voice: { language: 'en' }, channels: { discord: DISCORD } }, '24.17.0')).checks.find((x) => x.id === 'node.voice'), undefined)
  assert.equal((await doctorWith({}, '24.15.0')).checks.find((x) => x.id === 'node.voice'), undefined)
  assert.equal((await doctorWith({ voice: { language: 'en' } }, '24.15.0')).checks.find((x) => x.id === 'node.voice'), undefined)
  assert.equal((await doctorWith({ channels: { discord: { ...DISCORD, enabled: false } } }, '24.15.0')).checks.find((x) => x.id === 'node.voice'), undefined)
})
