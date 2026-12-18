// Görev 27: claude-agent "auto" never reaches the SDK as a model id.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { AUTO_DEFAULTS, cacheCatalogLookup, resolveAutoModels, type CatalogLookup } from '../provider/auto-model.js'

const anthropic = { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'ANTHROPIC_API_KEY' }
const none: CatalogLookup = async () => undefined

test('auto with an empty catalog -> role defaults (Haiku player, Sonnet advisor)', async () => {
  const r = await resolveAutoModels({ providers: { anthropic } as never, roles: { player: { provider: 'anthropic', model: 'auto' }, advisor: { provider: 'anthropic', model: 'auto' } } }, none, {})
  assert.deepEqual(r, { player: { model: AUTO_DEFAULTS.player, source: 'default' }, advisor: { model: AUTO_DEFAULTS.advisor, source: 'default' } })
  assert.equal(AUTO_DEFAULTS.player, 'claude-haiku-5-5')
  assert.equal(AUTO_DEFAULTS.advisor, 'claude-sonnet-5-5')
})

test('auto from the catalog wins; a concrete model and non-claude-agent roles are left alone', async () => {
  const seen: string[] = []
  const lookup: CatalogLookup = async (role, p) => { seen.push(`${role}:${p.id}`); return role === 'player' ? 'claude-haiku-9' : undefined }
  const r = await resolveAutoModels({
    providers: { anthropic, or: { kind: 'openrouter', adapter: 'openai-compatible', apiKeyEnv: 'K' } } as never,
    roles: { player: { provider: 'anthropic', model: 'auto' }, advisor: { provider: 'or', model: 'auto' } },
  }, lookup, {})
  assert.deepEqual(r, { player: { model: 'claude-haiku-9', source: 'catalog' } })
  assert.deepEqual(seen, ['player:anthropic'])
  const fixed = await resolveAutoModels({ providers: { anthropic } as never, roles: { player: { provider: 'anthropic', model: 'claude-x' } } }, lookup, {})
  assert.deepEqual(fixed, {}, 'a concrete player model is kept; the advisor follows it (not auto)')
})

test('an unreadable catalog falls back to the default with a note; legacy flag and invalid roles resolve nothing', async () => {
  const bad: CatalogLookup = async () => { throw new Error('boom') }
  const r = await resolveAutoModels({ providers: { anthropic } as never, roles: { player: { provider: 'anthropic', model: 'auto' } } }, bad, {})
  assert.equal(r.player?.model, AUTO_DEFAULTS.player)
  assert.match(r.player?.note ?? '', /catalog unreadable \(boom\)/)
  assert.equal(r.advisor?.model, AUTO_DEFAULTS.advisor, 'the advisor follows the player provider, also auto')
  assert.deepEqual(await resolveAutoModels({ providers: { anthropic } as never, roles: { player: { provider: 'anthropic', model: 'auto' } } }, none, { MCMATE_AUTO_MODEL_LEGACY: '1' }), {})
  assert.deepEqual(await resolveAutoModels({ providers: {}, roles: { player: { provider: 'missing', model: 'auto' } } }, none, {}), {})
})

test('cacheCatalogLookup: no cache file -> undefined, without network access', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g27-auto-'))
  try {
    const look = cacheCatalogLookup(root)
    assert.equal(await look('player', { id: 'anthropic', kind: 'anthropic' }), undefined)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
