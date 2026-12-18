// Görev 18 (K4): openai-compatible danışman kendi başına modda sağlayıcının complete() yolunu kullanır.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { advisorCallerKind, selectAdvisorCaller } from '../advisor/caller-select.js'
import { FakeOpenAiServer } from './fixtures/fake-openai-server.js'

const anthropic = { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login' }
const cc = { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKeyEnv: 'COMMANDCODE_API_KEY', costMode: 'unknown' }

test('advisor caller kind: claude-agent advisor -> sdk; openai-compatible advisor (also inherited from the player) -> provider', () => {
  assert.equal(advisorCallerKind({}), 'sdk')
  assert.equal(advisorCallerKind({ providers: { anthropic }, roles: { player: { provider: 'anthropic', model: 'claude-haiku-5-5' }, advisor: { provider: 'anthropic', model: 'claude-sonnet-5-5' } } } as any), 'sdk')
  assert.equal(advisorCallerKind({ providers: { anthropic, cc }, roles: { player: { provider: 'cc', model: 'deepseek/x' }, advisor: { provider: 'anthropic', model: 'claude-sonnet-5-5' } } } as any), 'sdk', 'K5: DeepSeek player + Sonnet advisor')
  assert.equal(advisorCallerKind({ providers: { cc }, roles: { player: { provider: 'cc', model: 'deepseek/x' }, advisor: { provider: 'cc', model: 'deepseek/x' } } } as any), 'provider', 'K4')
  assert.equal(advisorCallerKind({ providers: { cc }, roles: { player: { provider: 'cc', model: 'deepseek/x' } } } as any), 'provider', 'advisor follows the player')
})

test('openai-compatible advisor answers through the provider (no Claude Code involved)', async () => {
  const server = await new FakeOpenAiServer().push({ text: 'PLAN: 1) odun 2) tas alet' }).start()
  process.env.ADV_TEST_KEY = 'k'
  try {
    const provider = { kind: 'custom', adapter: 'openai-compatible', baseUrl: server.baseUrl, apiKeyEnv: 'ADV_TEST_KEY', costMode: 'unknown' }
    const { kind, caller } = selectAdvisorCaller({ providers: { p: provider }, roles: { player: { provider: 'p', model: 'm1' }, advisor: { provider: 'p', model: 'm1' } } } as any, { sdk: () => { throw new Error('sdk must not be used') } })
    assert.equal(kind, 'provider')
    const r = await caller({ sistem: 'plan', istem: 'what next?', model: 'm1', effort: 'medium', signal: new AbortController().signal } as any)
    assert.match(r.metin, /PLAN/)
    assert.equal(server.requests.length, 1)
    assert.equal(server.requests[0]!.body.model, 'm1')
  } finally {
    delete process.env.ADV_TEST_KEY
    await server.stop()
  }
})
