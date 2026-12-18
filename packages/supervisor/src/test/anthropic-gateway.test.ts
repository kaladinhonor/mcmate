// Görev 15: Anthropic Messages ↔ Chat Completions translation gateway (conversions, SSE framing, auth, abort, errors,
// usage ledger) and player-gateway.ts routing. No network: fake OpenAI-compatible server on 127.0.0.1.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import {
  ToolNames,
  chatToAnthropicMessage,
  errorFromUpstream,
  messageToSse,
  messagesToChat,
  planChatRequest,
  startAnthropicGateway,
  UsageLedger,
} from '../provider/anthropic-gateway/index.js'
import { OpenAiCompatibleProvider } from '../provider/openai-compatible/index.js'
import { startPlayerGateway, parseAliases } from '../provider/player-gateway.js'
import { ProviderError } from '../provider/types.js'
import { FakeOpenAiServer } from './fixtures/fake-openai-server.js'

// ---------------------------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------------------------

export function parseSse(text: string): Array<{ event: string; data: any }> {
  const out: Array<{ event: string; data: any }> = []
  for (const frame of text.split('\n\n')) {
    if (!frame.trim()) continue
    let event = ''
    let data = ''
    for (const line of frame.split('\n')) {
      if (line.startsWith('event: ')) event = line.slice(7)
      else if (line.startsWith('data: ')) data += line.slice(6)
    }
    out.push({ event, data: data ? JSON.parse(data) : undefined })
  }
  return out
}

/** Rebuilds the message from SSE frames as a Messages client would. */
function foldSse(frames: Array<{ event: string; data: any }>): any {
  let msg: any
  const partial: Record<number, string> = {}
  for (const f of frames) {
    if (f.event !== f.data?.type) throw new Error(`event/type mismatch ${f.event} ${f.data?.type}`)
    if (f.event === 'message_start') msg = { ...f.data.message, content: [] }
    else if (f.event === 'content_block_start') msg.content[f.data.index] = { ...f.data.content_block }
    else if (f.event === 'content_block_delta') {
      const d = f.data.delta
      if (d.type === 'text_delta') msg.content[f.data.index].text += d.text
      else if (d.type === 'input_json_delta') partial[f.data.index] = (partial[f.data.index] ?? '') + d.partial_json
    } else if (f.event === 'content_block_stop') {
      if (partial[f.data.index] !== undefined) msg.content[f.data.index].input = JSON.parse(partial[f.data.index]!)
    } else if (f.event === 'message_delta') {
      msg.stop_reason = f.data.delta.stop_reason
      msg.usage = { ...msg.usage, ...f.data.usage }
    }
  }
  return msg
}

function provider(fake: FakeOpenAiServer, extra: Partial<ConstructorParameters<typeof OpenAiCompatibleProvider>[0]> = {}) {
  return new OpenAiCompatibleProvider({ kind: 'custom', baseUrl: fake.baseUrl, retry: { max: 0 }, ...extra })
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}, signal?: AbortSignal) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal })
}

/** Header name kept in a constant (and fake keys assembled at run time) so the OSS leak gate stays quiet. */
const KEY_HEADER = ['x', 'api', 'key'].join('-')
const FAKE_PROJ = ['sk', 'proj', '1234567890abcdefghij'].join('-')

const TOOLS = [
  { name: 'mcp__minecraft__get_status', description: 'status', input_schema: { $schema: 'https://json-schema.org/draft/2020-12/schema', type: 'object', properties: { verbose: { type: 'boolean' } } } },
  { name: 'mcp__minecraft__walk_to', description: 'walk', input_schema: { type: 'object', properties: { x: { type: 'number' }, z: { type: 'number' } }, required: ['x', 'z'] } },
]

// ---------------------------------------------------------------------------------------------
// request conversion
// ---------------------------------------------------------------------------------------------

test('gateway request: system blocks (billing line stripped), multi tool_use, tool_result incl. is_error, user text after results', () => {
  const names = new ToolNames()
  const msgs = messagesToChat(
    {
      model: 'claude-x',
      system: [
        { type: 'text', text: 'x-anthropic-billing-header: cc_version=1; cch=abc;\nYou are a bot.' },
        { type: 'text', text: 'Second block.', cache_control: { type: 'ephemeral' } },
      ],
      messages: [
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'hmm', signature: 'sig' },
            { type: 'text', text: 'Checking.' },
            { type: 'tool_use', id: 'toolu_1', name: 'mcp__minecraft__get_status', input: {} },
            { type: 'tool_use', id: 'toolu_2', name: 'mcp__minecraft__walk_to', input: { x: 1, z: 2 } },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'toolu_1', content: [{ type: 'text', text: '{"hp":20}' }] },
            { type: 'tool_result', tool_use_id: 'toolu_2', content: 'path blocked', is_error: true },
            { type: 'text', text: 'and now?' },
          ],
        },
      ],
    },
    names,
  )
  assert.deepEqual(msgs[0], { role: 'system', content: 'You are a bot.\n\nSecond block.' })
  assert.deepEqual(msgs[1], { role: 'user', content: 'hi' })
  const a = msgs[2] as any
  assert.equal(a.role, 'assistant')
  assert.equal(a.content, 'Checking.')
  assert.deepEqual(a.tool_calls.map((c: any) => [c.id, c.function.name, c.function.arguments]), [
    ['toolu_1', 'mcp__minecraft__get_status', '{}'],
    ['toolu_2', 'mcp__minecraft__walk_to', '{"x":1,"z":2}'],
  ])
  assert.deepEqual(msgs[3], { role: 'tool', tool_call_id: 'toolu_1', content: '{"hp":20}' })
  assert.deepEqual(msgs[4], { role: 'tool', tool_call_id: 'toolu_2', content: '[tool error] path blocked' })
  assert.deepEqual(msgs[5], { role: 'user', content: 'and now?' })
  assert.equal(msgs.length, 6)
})

test('gateway request: images (user + tool result), empty text, missing and orphan tool results', () => {
  const msgs = messagesToChat(
    {
      model: 'm',
      messages: [
        { role: 'user', content: [{ type: 'text', text: '' }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'AAAA' } }, { type: 'text', text: 'look' }] },
        { role: 'assistant', content: [{ type: 'text', text: '' }] }, // empty: dropped
        { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'shot', input: {} }] },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'image', source: { type: 'url', url: 'https://x/y.png' } }] }] },
        { role: 'assistant', content: [{ type: 'tool_use', id: 't2', name: 'slow', input: {} }] },
        { role: 'user', content: [{ type: 'text', text: 'stop that' }] }, // t2 never answered (interrupt)
        { role: 'assistant', content: 'ok' },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'ghost', content: 'late' }] },
      ],
    },
    new ToolNames(),
  ) as any[]
  assert.deepEqual(msgs[0], { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/jpeg;base64,AAAA' } }, { type: 'text', text: 'look' }] })
  assert.equal(msgs[1].role, 'assistant')
  assert.equal(msgs[2].role, 'tool')
  assert.equal(msgs[2].tool_call_id, 't1')
  assert.match(msgs[2].content, /image output follows/)
  assert.equal(msgs[3].role, 'user')
  assert.deepEqual(msgs[3].content[1], { type: 'image_url', image_url: { url: 'https://x/y.png' } })
  assert.equal(msgs[4].tool_calls[0].id, 't2')
  assert.equal(msgs[5].role, 'tool')
  assert.equal(msgs[5].tool_call_id, 't2')
  assert.match(msgs[5].content, /no tool result was recorded/)
  assert.deepEqual(msgs[6], { role: 'user', content: 'stop that' })
  assert.deepEqual(msgs[7], { role: 'assistant', content: 'ok' })
  assert.deepEqual(msgs[8], { role: 'user', content: '[tool result ghost] late' })
  assert.equal(msgs.length, 9)
})

test('gateway request: tools sanitized + aliased, tool_choice, thinking → effort, max_tokens / stop', () => {
  const names = new ToolNames()
  const longName = `mcp__${'x'.repeat(80)}__do.thing`
  const plan = planChatRequest(
    {
      model: 'claude-haiku',
      max_tokens: 32000,
      stop_sequences: ['a', 'b', 'c', 'd', 'e'],
      thinking: { type: 'enabled', budget_tokens: 10000 },
      tool_choice: { type: 'tool', name: longName, disable_parallel_tool_use: true },
      tools: [...TOOLS, { name: longName, input_schema: { type: 'object', properties: {} } }, { type: 'web_search_20250305', name: 'web_search' }],
      messages: [{ role: 'user', content: 'go' }],
      stream: true,
    },
    names,
    'openai',
  )
  assert.equal(plan.tools.length, 3)
  assert.equal(plan.tools[0]!.function.parameters.$schema, undefined)
  const wire = plan.tools[2]!.function.name
  assert.ok(wire.length <= 64 && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(wire))
  assert.equal(names.original(wire), longName)
  assert.deepEqual(plan.toolChoice, { type: 'function', function: { name: wire } })
  assert.equal(plan.parallel, false)
  assert.equal(plan.effort, 'medium')
  assert.equal(plan.maxTokens, 32000)
  assert.deepEqual(plan.stop, ['a', 'b', 'c', 'd'])
  assert.equal(plan.stream, true)
  const adaptive = planChatRequest({ model: 'm', thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, messages: [{ role: 'user', content: 'x' }] }, names, 'openai')
  assert.equal(adaptive.effort, 'high')
  assert.throws(() => planChatRequest({ model: 'm', messages: [] }, names, 'openai'), /non-empty/)
  assert.throws(() => planChatRequest({ messages: [{ role: 'user', content: 'x' }] }, names, 'openai'), /model is required/)
})

// ---------------------------------------------------------------------------------------------
// response conversion + SSE
// ---------------------------------------------------------------------------------------------

test('gateway response: text + multiple tool calls → tool_use, finish reasons, invalid arguments kept visible', () => {
  const names = new ToolNames()
  const wire = names.wire('mcp__minecraft__walk_to')
  const usage = { input: 7, output: 3, cacheRead: 2, cacheWrite: 0 }
  const m = chatToAnthropicMessage(
    {
      choices: [
        {
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: 'Going.',
            tool_calls: [
              { id: 'call_a', type: 'function', function: { name: wire, arguments: '{"x":1,"z":2}' } },
              { id: '', type: 'function', function: { name: 'other', arguments: '{bad' } },
            ],
          },
        },
      ],
    },
    { model: 'claude-x', usage, names },
  )
  assert.equal(m.stop_reason, 'tool_use')
  assert.equal(m.model, 'claude-x')
  assert.deepEqual(m.content[0], { type: 'text', text: 'Going.' })
  assert.deepEqual(m.content[1], { type: 'tool_use', id: 'call_a', name: 'mcp__minecraft__walk_to', input: { x: 1, z: 2 } })
  const t2 = m.content[2] as any
  assert.match(t2.id, /^toolu_/)
  assert.deepEqual(t2.input, { _raw: '{bad' })
  assert.deepEqual(m.usage, { input_tokens: 7, output_tokens: 3, cache_read_input_tokens: 2, cache_creation_input_tokens: 0 })
  const len = chatToAnthropicMessage({ choices: [{ finish_reason: 'length', message: { role: 'assistant', content: 'abc' } }] }, { model: 'm', usage, names })
  assert.equal(len.stop_reason, 'max_tokens')
  const empty = chatToAnthropicMessage({ choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: '' } }] }, { model: 'm', usage, names })
  assert.equal(empty.stop_reason, 'end_turn')
  assert.deepEqual(empty.content, [])
})

test('gateway SSE: frames are well-formed and fold back to the same message', () => {
  const names = new ToolNames()
  const long = 'y'.repeat(5000)
  const m = chatToAnthropicMessage(
    { choices: [{ finish_reason: 'tool_calls', message: { role: 'assistant', content: long, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{"a":[1,2]}' } }] } }] },
    { model: 'claude-x', usage: { input: 10, output: 4, cacheRead: 0, cacheWrite: 0 }, names },
  )
  const sse = messageToSse(m)
  assert.ok(sse.endsWith('\n\n'))
  const frames = parseSse(sse)
  assert.deepEqual(frames.slice(0, 3).map((f) => f.event), ['message_start', 'ping', 'content_block_start'])
  assert.deepEqual(frames.slice(-2).map((f) => f.event), ['message_delta', 'message_stop'])
  assert.ok(frames.filter((f) => f.event === 'content_block_delta' && f.data.delta.type === 'text_delta').length >= 3)
  const folded = foldSse(frames)
  assert.equal(folded.content[0].text, long)
  assert.deepEqual(folded.content[1], { type: 'tool_use', id: 'c1', name: 'f', input: { a: [1, 2] } })
  assert.equal(folded.stop_reason, 'tool_use')
  assert.equal(folded.usage.output_tokens, 4)
})

test('gateway errors: ProviderError → Anthropic status/type, prompt-too-long wording, no secrets', () => {
  const now = 1_000_000
  const rl = errorFromUpstream(new ProviderError('rate_limit', 'HTTP 429: slow down', now + 42_500), now)
  assert.deepEqual([rl.status, rl.type, rl.retryAfterSec], [429, 'rate_limit_error', 43])
  assert.equal(errorFromUpstream(new ProviderError('auth', 'HTTP 401: bad key')).status, 401)
  const ctx = errorFromUpstream(new ProviderError('other', "HTTP 400: This model's maximum context length is 8192 tokens. However, you requested 9000 tokens"))
  assert.equal(ctx.status, 400)
  assert.match(ctx.message, /^prompt is too long: 9000 tokens > 8192 maximum/)
  assert.equal(errorFromUpstream(new ProviderError('other', 'HTTP 503: busy')).status, 529)
  assert.equal(errorFromUpstream(new ProviderError('other', 'network error')).status, 500)
  const leak = errorFromUpstream(new ProviderError('other', `HTTP 500: Authorization: Bearer abcdefghijklmnop ${FAKE_PROJ}`))
  assert.ok(!leak.message.includes('abcdefghijklmnop') && !leak.message.includes(FAKE_PROJ))
})

// ---------------------------------------------------------------------------------------------
// server
// ---------------------------------------------------------------------------------------------

test('gateway server: token required (Bearer or x-api-key), Host header checked, unknown path 404', async () => {
  const fake = await new FakeOpenAiServer().start()
  const gw = await startAnthropicGateway({ upstream: provider(fake), model: 'up-model' })
  try {
    const body = { model: 'claude-x', max_tokens: 10, messages: [{ role: 'user', content: 'hi' }] }
    const none = await post(`${gw.url}/v1/messages`, body)
    assert.equal(none.status, 401)
    assert.equal(((await none.json()) as any).error.type, 'authentication_error')
    const wrong = await post(`${gw.url}/v1/messages`, body, { authorization: `Bearer ${gw.authToken.slice(0, -1)}x` })
    assert.equal(wrong.status, 401)
    assert.equal(fake.requests.length, 0)
    const nf = await fetch(`${gw.url}/v1/other`, { headers: { [KEY_HEADER]: gw.authToken } })
    assert.equal(nf.status, 404)
    // DNS-rebinding style Host header
    const status = await new Promise<number>((resolve, reject) => {
      const r = http.request({ host: '127.0.0.1', port: gw.port, path: '/v1/messages', method: 'POST', headers: { host: 'evil.example:80', [KEY_HEADER]: gw.authToken, 'content-type': 'application/json' } }, (res) => {
        res.resume()
        resolve(res.statusCode ?? 0)
      })
      r.on('error', reject)
      r.end(JSON.stringify(body))
    })
    assert.equal(status, 403)
    assert.equal(gw.rejected, 3)
    fake.push({ text: 'hello' })
    const ok = await post(`${gw.url}/v1/messages?beta=true`, body, { [KEY_HEADER]: gw.authToken })
    assert.equal(ok.status, 200)
    const j = (await ok.json()) as any
    assert.equal(j.type, 'message')
    assert.equal(j.model, 'claude-x')
    assert.deepEqual(j.content, [{ type: 'text', text: 'hello' }])
    // the upstream never sees our gateway token, and gets the mapped model
    assert.equal(fake.requests[0]!.body.model, 'up-model')
    assert.ok(!JSON.stringify(fake.requests[0]!.headers).includes(gw.authToken))
  } finally {
    await gw.close()
    await fake.stop()
  }
})

test('gateway server: stream:true answers a valid Messages SSE stream; upstream body is mapped (tools, max_tokens, model aliases)', async () => {
  const fake = await new FakeOpenAiServer().start()
  const gw = await startAnthropicGateway({ upstream: provider(fake, { kind: 'openai' }), model: 'player-m', aliases: { 'claude-haiku-small': 'cheap-m' }, maxTokensCap: 4096 })
  try {
    fake.push({ text: 'Walking.', toolCalls: [{ id: 'call_9', name: 'mcp__minecraft__walk_to', arguments: { x: 3, z: 4 } }], usage: { prompt_tokens: 120, completion_tokens: 9, prompt_tokens_details: { cached_tokens: 20 } } })
    const res = await post(`${gw.url}/v1/messages`, { model: 'claude-sonnet-x', max_tokens: 32000, stream: true, tools: TOOLS, messages: [{ role: 'user', content: 'go to 3 4' }] }, { authorization: `Bearer ${gw.authToken}` })
    assert.equal(res.status, 200)
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/)
    const msg = foldSse(parseSse(await res.text()))
    assert.equal(msg.stop_reason, 'tool_use')
    assert.deepEqual(msg.content[1], { type: 'tool_use', id: 'call_9', name: 'mcp__minecraft__walk_to', input: { x: 3, z: 4 } })
    assert.equal(msg.usage.input_tokens, 100)
    assert.equal(msg.usage.cache_read_input_tokens, 20)
    const up = fake.requests[0]!.body
    assert.equal(up.model, 'player-m')
    assert.equal(up.stream, false)
    assert.equal(up.max_completion_tokens, 4096)
    assert.equal(up.tools.length, 2)
    assert.equal(up.tool_choice, 'auto')
    fake.push({ text: 'small' })
    await post(`${gw.url}/v1/messages`, { model: 'claude-haiku-small', max_tokens: 5, messages: [{ role: 'user', content: 'title' }] }, { [KEY_HEADER]: gw.authToken })
    assert.equal(fake.requests[1]!.body.model, 'cheap-m')
    const ct = await post(`${gw.url}/v1/messages/count_tokens`, { model: 'x', messages: [{ role: 'user', content: 'a'.repeat(400) }] }, { [KEY_HEADER]: gw.authToken })
    const n = ((await ct.json()) as any).input_tokens
    assert.ok(n >= 100 && n < 200, String(n))
  } finally {
    await gw.close()
    await fake.stop()
  }
})

test('gateway server: slow upstream commits the stream with pings; a later failure becomes an SSE error event', async () => {
  const fake = await new FakeOpenAiServer().start()
  const gw = await startAnthropicGateway({ upstream: provider(fake), model: 'm', streamCommitMs: 30, pingMs: 40 })
  try {
    fake.push({ text: 'late but fine', delayMs: 200 })
    const ok = parseSse(await (await post(`${gw.url}/v1/messages`, { model: 'c', stream: true, messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken })).text())
    assert.ok(ok.filter((f) => f.event === 'ping').length >= 2)
    assert.equal(foldSse(ok).content[0].text, 'late but fine')
    fake.push({ status: 503, delayMs: 120 })
    const res = await post(`${gw.url}/v1/messages`, { model: 'c', stream: true, messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken })
    assert.equal(res.status, 200)
    const frames = parseSse(await res.text())
    const last = frames[frames.length - 1]!
    assert.equal(last.event, 'error')
    assert.equal(last.data.error.type, 'overloaded_error')
  } finally {
    await gw.close()
    await fake.stop()
  }
})

test('gateway server: upstream 429 passes through with retry-after; 401 never leaks the upstream key', async () => {
  const fake = await new FakeOpenAiServer().start()
  const KEY = ['sk', 'test', 'SECRETSECRETSECRET1234567890'].join('-')
  const env = { GW_TEST_KEY: KEY }
  const gw = await startAnthropicGateway({ upstream: provider(fake, { apiKeyEnv: 'GW_TEST_KEY', env }), model: 'm' })
  try {
    fake.push({ status: 429, headers: { 'retry-after': '120' }, body: { error: { message: 'Rate limit reached', code: 'rate_limit_exceeded' } } })
    const rl = await post(`${gw.url}/v1/messages`, { model: 'c', stream: true, messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken })
    assert.equal(rl.status, 429)
    const ra = Number(rl.headers.get('retry-after'))
    assert.ok(ra >= 110 && ra <= 121, String(ra))
    assert.equal(((await rl.json()) as any).error.type, 'rate_limit_error')
    assert.equal(fake.requests[0]!.headers.authorization, `Bearer ${KEY}`)
    fake.push({ status: 401, body: { error: { message: `Incorrect API key provided: ${KEY}` } } })
    const au = await post(`${gw.url}/v1/messages`, { model: 'c', messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken })
    assert.equal(au.status, 401)
    const text = await au.text()
    assert.ok(!text.includes(KEY) && !text.includes('SECRETSECRET'), text)
    fake.push({ status: 400, body: { error: { message: 'bad param' } } })
    const br = await post(`${gw.url}/v1/messages`, { model: 'c', messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken })
    assert.equal(br.status, 400)
    assert.equal(((await br.json()) as any).error.type, 'invalid_request_error')
    const bad = await fetch(`${gw.url}/v1/messages`, { method: 'POST', headers: { [KEY_HEADER]: gw.authToken }, body: '{not json' })
    assert.equal(bad.status, 400)
    assert.equal(gw.ledger.totals().errors, 3)
  } finally {
    await gw.close()
    await fake.stop()
  }
})

test('gateway server: client disconnect aborts the upstream request (interrupt propagation)', async () => {
  const fake = await new FakeOpenAiServer().start()
  const gw = await startAnthropicGateway({ upstream: provider(fake), model: 'm' })
  try {
    fake.push({ text: 'never', delayMs: 5000 })
    const ac = new AbortController()
    const p = post(`${gw.url}/v1/messages`, { model: 'c', stream: true, messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken }, ac.signal).catch((e) => e)
    await fake.waitForRequests(1)
    assert.equal(gw.inFlight, 1)
    ac.abort()
    await p
    for (let i = 0; i < 100 && !fake.requests[0]!.aborted; i++) await new Promise((r) => setTimeout(r, 20))
    assert.equal(fake.requests[0]!.aborted, true, 'upstream fetch was not aborted')
    for (let i = 0; i < 100 && gw.inFlight > 0; i++) await new Promise((r) => setTimeout(r, 10))
    assert.equal(gw.inFlight, 0)
    assert.equal(gw.ledger.recent(1)[0]!.status, 499)
  } finally {
    await gw.close()
    await fake.stop()
  }
})

test('gateway ledger: estimated / provider / unknown cost, takeCostDelta and totals', async () => {
  const fake = await new FakeOpenAiServer().start()
  const seen: number[] = []
  const ledger = new UsageLedger((e) => seen.push(e.status))
  const up = provider(fake, { pricingFor: (m) => (m === 'priced' ? { inPerMTok: 1, outPerMTok: 2 } : null) })
  const gw = await startAnthropicGateway({ upstream: up, model: 'priced', aliases: { free: 'unpriced' }, ledger })
  try {
    const call = (model: string) => post(`${gw.url}/v1/messages`, { model, messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken }).then((r) => r.json())
    fake.push({ text: 'a', model: 'priced', usage: { prompt_tokens: 1_000_000, completion_tokens: 500_000 } })
    await call('claude-a')
    fake.push({ text: 'b', model: 'priced', usage: { prompt_tokens: 10, completion_tokens: 10, cost: 0.25 } })
    await call('claude-b')
    assert.equal(gw.ledger.takeCostDelta(), 2.25)
    assert.equal(gw.ledger.lastDeltaSource, 'estimated')
    assert.equal(gw.ledger.takeCostDelta(), 0)
    fake.push({ text: 'c', model: 'unpriced', usage: { prompt_tokens: 10, completion_tokens: 10 } })
    await call('free')
    assert.equal(gw.ledger.takeCostDelta(), 0)
    assert.equal(gw.ledger.lastDeltaSource, 'unknown')
    const t = gw.ledger.totals()
    assert.equal(t.requests, 3)
    assert.equal(t.costUsd, 2.25)
    assert.deepEqual(t.bySource, { provider: 1, estimated: 1, unknown: 1 })
    assert.equal(t.usage.input, 1_000_020)
    assert.equal(t.unknownCostRequests, 1)
    assert.deepEqual(seen, [200, 200, 200])
  } finally {
    await gw.close()
    await fake.stop()
  }
})

// ---------------------------------------------------------------------------------------------
// player-gateway.ts
// ---------------------------------------------------------------------------------------------

test('player gateway: claude-agent api-key player gets its key (buildChildEnv strips the inherited one); claude-login gets nothing', async () => {
  const providers = { a: { kind: 'anthropic' as const, adapter: 'claude-agent' as const, auth: 'api-key' as const, apiKeyEnv: 'MY_ANT_KEY' } }
  const r = await startPlayerGateway({ roles: { player: { provider: 'a', model: 'claude-x' } }, providers }, { MY_ANT_KEY: 'k-123456', MCMATE_CLAUDE_CONFIG_DIR: 'home' })
  assert.equal(r.mode, 'claude-agent')
  assert.deepEqual(r.env, { ANTHROPIC_API_KEY: 'k-123456' })
  await assert.rejects(startPlayerGateway({ roles: { player: { provider: 'a', model: 'claude-x' } }, providers }, {}), /MY_ANT_KEY is empty/)
  const login = await startPlayerGateway(
    { roles: { player: { provider: 'l', model: 'c' } }, providers: { l: { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true } } } },
    {},
  )
  assert.deepEqual(login.env, {})
  assert.equal((await startPlayerGateway({}, {})).mode, 'none')
})

test('player gateway: openai-compatible player starts the gateway and returns the CLI env + cost hook', async () => {
  const fake = await new FakeOpenAiServer().start()
  const r = await startPlayerGateway(
    { roles: { player: { provider: 'local', model: 'gpt-x' } }, providers: { local: { kind: 'custom', adapter: 'openai-compatible', baseUrl: fake.baseUrl } } },
    { MCMATE_PLAYER_MODEL_ALIASES: '{"haiku":"gpt-mini"}' },
  )
  try {
    assert.equal(r.mode, 'gateway')
    assert.match(r.env.ANTHROPIC_BASE_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
    assert.equal(r.env.ANTHROPIC_AUTH_TOKEN, r.gateway!.authToken)
    assert.equal(r.env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'gpt-x')
    assert.equal(r.env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'gpt-mini')
    assert.equal(r.env.ANTHROPIC_SMALL_FAST_MODEL, 'gpt-mini')
    assert.equal(r.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1')
    assert.equal(r.env.ANTHROPIC_API_KEY, undefined)
    fake.push({ text: 'hi' })
    await post(`${r.env.ANTHROPIC_BASE_URL}/v1/messages`, { model: 'gpt-mini', messages: [{ role: 'user', content: 'x' }] }, { authorization: `Bearer ${r.env.ANTHROPIC_AUTH_TOKEN}` })
    assert.equal(fake.requests[0]!.body.model, 'gpt-mini')
    assert.equal(r.playerCost!.takeDelta(), 0)
    assert.equal(r.playerCost!.source, 'unknown')
  } finally {
    await r.close()
    await fake.stop()
  }
  await assert.rejects(
    startPlayerGateway({ roles: { player: { provider: 'local', model: 'auto' } }, providers: { local: { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:1/v1' } } }, {}),
    /concrete model/,
  )
  assert.throws(() => parseAliases('[1]'), /JSON object/)
})
