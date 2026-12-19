// Command Code Provider API session id (CommandCode-Session-Id; required for GOAT / Pro / Max from 2026-12-23 00:00 UTC):
// one stable id per conversation on direct model calls (complete) and on player chat through the Anthropic gateway.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startAnthropicGateway } from '../provider/anthropic-gateway/index.js'
import { OpenAiCompatibleProvider } from '../provider/openai-compatible/index.js'
import { COMMANDCODE_SESSION_HEADER, sessionHeaderFor, validSessionId } from '../provider/openai-compatible/http.js'
import { FakeOpenAiServer } from './fixtures/fake-openai-server.js'

const H = COMMANDCODE_SESSION_HEADER.toLowerCase()
const KEY_HEADER = ['x', 'api', 'key'].join('-')
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

test('commandcode session: only the Command Code host gets the header; ids are printable ASCII up to 256', () => {
  assert.equal(sessionHeaderFor('https://api.commandcode.ai/provider/v1'), 'CommandCode-Session-Id')
  assert.equal(sessionHeaderFor('https://API.CommandCode.ai/provider/v1/'), 'CommandCode-Session-Id')
  assert.equal(sessionHeaderFor('https://api.openai.com/v1'), undefined)
  assert.equal(sessionHeaderFor('https://api.commandcode.ai.example.com/v1'), undefined)
  assert.equal(sessionHeaderFor(undefined), undefined)
  assert.equal(new OpenAiCompatibleProvider({ kind: 'custom', baseUrl: 'https://api.commandcode.ai/provider/v1' }).sessionHeader, 'CommandCode-Session-Id')
  assert.equal(new OpenAiCompatibleProvider({ kind: 'custom', baseUrl: 'https://example.com/v1' }).sessionHeader, undefined)
  assert.equal(validSessionId('abc-123'), 'abc-123')
  assert.equal(validSessionId('x'.repeat(257)), undefined)
  assert.equal(validSessionId('a\nb'), undefined)
  assert.equal(validSessionId(['a']), undefined)
  assert.equal(validSessionId(''), undefined)
})

test('commandcode session: each direct call is its own conversation, a retry keeps the id, other providers send none', async () => {
  const fake = await new FakeOpenAiServer().start()
  try {
    const sig = new AbortController().signal
    const cc = new OpenAiCompatibleProvider({ kind: 'custom', baseUrl: fake.baseUrl, sessionHeader: COMMANDCODE_SESSION_HEADER, retry: { max: 1, baseDelayMs: 1, maxDelayMs: 1 } })
    fake.push({ text: 'a' }, { status: 503 }, { text: 'b' })
    await cc.complete({ system: 's', prompt: 'p', model: 'm', signal: sig })
    await cc.complete({ system: 's', prompt: 'p', model: 'm', signal: sig })
    const ids = fake.requests.map((r) => r.headers[H])
    assert.equal(ids.length, 3)
    for (const id of ids) assert.match(String(id), UUID)
    assert.notEqual(ids[0], ids[1])
    assert.equal(ids[1], ids[2], 'a retry belongs to the same conversation')
    const plain = new OpenAiCompatibleProvider({ kind: 'custom', baseUrl: fake.baseUrl, retry: { max: 0 } })
    fake.push({ text: 'c' })
    await plain.complete({ system: 's', prompt: 'p', model: 'm', signal: sig })
    assert.equal(fake.requests[3]!.headers[H], undefined)
  } finally {
    await fake.stop()
  }
})

test('commandcode session: player chat forwards the Claude Code session id; without one the gateway id stays stable', async () => {
  const fake = await new FakeOpenAiServer().start()
  const upstream = new OpenAiCompatibleProvider({ kind: 'custom', baseUrl: fake.baseUrl, sessionHeader: COMMANDCODE_SESSION_HEADER, retry: { max: 0 } })
  const gw = await startAnthropicGateway({ upstream, model: 'm' })
  try {
    const send = async (extra: Record<string, string>) => {
      fake.push({ text: 'ok' })
      const r = await fetch(`${gw.url}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', [KEY_HEADER]: gw.authToken, ...extra },
        body: JSON.stringify({ model: 'c', max_tokens: 64, messages: [{ role: 'user', content: 'x' }] }),
      })
      const t = await r.text()
      assert.equal(r.status, 200, t)
    }
    await send({ 'x-claude-code-session-id': 'cc-sess-1' })
    await send({ 'x-claude-code-session-id': 'cc-sess-1' })
    await send({ 'x-claude-code-session-id': 'cc-sess-2' })
    await send({})
    await send({})
    const ids = fake.requests.map((r) => r.headers[H])
    assert.deepEqual(ids.slice(0, 3), ['cc-sess-1', 'cc-sess-1', 'cc-sess-2'])
    assert.match(String(ids[3]), UUID)
    assert.equal(ids[3], ids[4])
  } finally {
    await gw.close()
    await fake.stop()
  }
})
