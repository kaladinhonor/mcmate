// Görev 14/15: doctor fails when roles.player cannot drive the player (no silent fallback); gateway players are WARN (experimental).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runDoctor } from '../mcmate/doctor.mjs'

async function check(cfg) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-player-'))
  try {
    const configFile = path.join(root, 'config.json')
    fs.writeFileSync(configFile, JSON.stringify(cfg))
    const r = await runDoctor({ root, configFile, env: {}, quick: true, portCheck: async () => true, home: root })
    return r.checks.find((c) => c.id === 'role.player')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}

test('doctor: openai-compatible player is an experimental WARN (translation gateway); fake player fails; claude-agent passes', async () => {
  const gw = await check({ version: 1, providers: { local: { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' } }, roles: { player: { provider: 'local', model: 'm' } } })
  assert.equal(gw?.level, 'warn')
  assert.equal(gw?.key, 'doctor.player.experimental')
  const bad = await check({ version: 1, providers: {}, roles: { player: { provider: 'fake', model: 'm' } } })
  assert.equal(bad?.level, 'fail')
  assert.equal(bad?.key, 'doctor.player.adapter')
  const ok = await check({ version: 1, providers: { a: { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' } }, roles: { player: { provider: 'a', model: 'm' } } })
  assert.equal(ok, undefined)
})
