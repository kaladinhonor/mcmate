// Task 14 item 1: subscription logins wired to model calls — chatgpt-login (Responses API over SSE, token refresh),
// copilot-login (GitHub device flow, Copilot token exchange, chat / responses wire), login status. Everything runs
// against local fake HTTP servers (127.0.0.1); no real network, no real tokens.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { SecretsStore } from '../provider/auth/chatgpt.js'
import { CopilotAuth, CopilotAuthError, validateCopilotApiBaseUrl } from '../provider/auth/copilot.js'
import { defaultSecretsFile } from '../provider/auth/store.js'
import { chatToResponsesBody, responsesToChat } from '../provider/openai-compatible/responses.js'
import { createChatGptLoginProvider, createCopilotLoginProvider } from '../provider/subscription-plugins.js'
import { subscriptionLoginStatus } from '../provider/subscription-status.js'
import { SubscriptionRiskError } from '../provider/subscription.js'
import { ProviderError, type ProviderConfig } from '../provider/types.js'

const OPT_IN = { acceptedRisk: true, acceptedAt: '2026-12-16T00:00:00Z' }
const signal = () => new AbortController().signal

// ---------------------------------------------------------------------------------------------
// Fake HTTP server
// ---------------------------------------------------------------------------------------------

interface Req {
  method: string
  path: string
  headers: IncomingMessage['headers']
  body: any
}
interface Reply {
  status?: number
  headers?: Record<string, string>
  json?: unknown
  /** SSE events (each becomes one `data:` frame). */
  sse?: unknown[]
}

async function fakeHttp(handler: (r: Req) => Reply) {
  const reqs: Req[] = []
  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    let raw = ''
    for await (const c of req) raw += c
    const ct = req.headers['content-type'] ?? ''
    const body = !raw ? undefined : ct.includes('json') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw))
    const r: Req = { method: req.method ?? '', path: (req.url ?? '').split('?')[0]!, headers: req.headers, body }
    reqs.push(r)
    const out = handler(r)
    if (out.sse) {
      res.writeHead(out.status ?? 200, { 'content-type': 'text/event-stream', ...out.headers })
      // Split frames across chunks to exercise the stream parser.
      for (const ev of out.sse) {
        const frame = `event: ${(ev as { type?: string }).type ?? 'message'}\ndata: ${JSON.stringify(ev)}\n\n`
        res.write(frame.slice(0, 7))
        res.write(frame.slice(7))
      }
      res.end()
      return
    }
    res.writeHead(out.status ?? 200, { 'content-type': 'application/json', ...out.headers }).end(JSON.stringify(out.json ?? {}))
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  return { url, reqs, stop: () => new Promise<void>((r) => (server.closeAllConnections(), server.close(() => r()))) }
}

function tmpSecrets() {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcai-sublogin-'))
  return { dir, file: path.join(dir, 'secrets', 'subscriptions.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

function sseResponse(o: { text?: string; calls?: Array<{ id: string; name: string; args: unknown }>; usage?: unknown; model?: string; outputInCompleted?: boolean }) {
  const items: unknown[] = []
  if (o.text) items.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: o.text }] })
  for (const c of o.calls ?? []) items.push({ type: 'function_call', call_id: c.id, name: c.name, arguments: JSON.stringify(c.args) })
  return [
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_text.delta', delta: o.text ?? '' },
    { type: 'response.output_item.done', item: { type: 'reasoning', summary: [] } },
    ...items.map((item) => ({ type: 'response.output_item.done', item })),
    { type: 'response.completed', response: { id: 'resp_1', model: o.model ?? 'gpt-5.5', output: o.outputInCompleted ? items : [], usage: o.usage ?? { input_tokens: 10, output_tokens: 2 } } },
  ]
}

function chatgptCfg(url: string, extra: Partial<ProviderConfig> = {}): ProviderConfig & { id: string } {
  return { id: 'chatgpt-subscription', kind: 'openai', adapter: 'chatgpt-login', baseUrl: `${url}/backend-api/codex`, loginUrls: { auth: url }, subscriptionLogin: OPT_IN, ...extra }
}

// ---------------------------------------------------------------------------------------------
// Responses mapping (pure)
// ---------------------------------------------------------------------------------------------

test('responses mapping: chat body → instructions / input items / flat function tools; output → chat message', () => {
  const body = chatToResponsesBody(
    {
      model: 'm',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'hi' },
        { role: 'assistant', content: 'calling', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'mcp__x__echo', arguments: '{"a":1}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: 'echo 1' },
        { role: 'system', content: 'later note' },
      ],
      tools: [{ type: 'function', function: { name: 'mcp__x__echo', description: 'd', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      reasoning_effort: 'high',
      response_format: { type: 'json_schema', json_schema: { name: 'plan', schema: { type: 'object' }, strict: false } },
    },
    { stream: true },
  )
  assert.equal(body.instructions, 'sys')
  assert.equal(body.store, false)
  assert.equal(body.stream, true)
  assert.deepEqual(body.input, [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] },
    { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'calling' }] },
    { type: 'function_call', call_id: 'c1', name: 'mcp__x__echo', arguments: '{"a":1}' },
    { type: 'function_call_output', call_id: 'c1', output: 'echo 1' },
    { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'later note' }] },
  ])
  assert.deepEqual(body.tools, [{ type: 'function', name: 'mcp__x__echo', description: 'd', parameters: { type: 'object', properties: {} }, strict: false }])
  assert.equal(body.parallel_tool_calls, false)
  assert.deepEqual(body.reasoning, { effort: 'high' })
  assert.deepEqual(body.text, { format: { type: 'json_schema', name: 'plan', schema: { type: 'object' }, strict: false } })
  const chat = responsesToChat({
    id: 'r',
    model: 'gpt-5.5',
    output: [
      { type: 'reasoning', summary: [] },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'a' }, { type: 'output_text', text: 'b' }] },
      { type: 'function_call', call_id: 'k1', name: 'f', arguments: '{}' },
    ],
    usage: { input_tokens: 50, input_tokens_details: { cached_tokens: 30 }, output_tokens: 4 },
  })
  assert.deepEqual(chat.choices![0]!.message, { role: 'assistant', content: 'ab', tool_calls: [{ id: 'k1', type: 'function', function: { name: 'f', arguments: '{}' } }] })
  assert.deepEqual(chat.usage, { prompt_tokens: 50, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 30, cache_write_tokens: 0 } })
})

// ---------------------------------------------------------------------------------------------
// chatgpt-login
// ---------------------------------------------------------------------------------------------

test('chatgpt-login: opt-in refused without acceptedRisk (no request made); not signed in → auth error', async () => {
  const sec = tmpSecrets()
  const srv = await fakeHttp(() => ({ status: 500 }))
  try {
    assert.throws(() => createChatGptLoginProvider({ ...chatgptCfg(srv.url), subscriptionLogin: undefined }, { secretsFile: sec.file }), SubscriptionRiskError)
    assert.throws(() => createChatGptLoginProvider({ ...chatgptCfg(srv.url), subscriptionLogin: { acceptedRisk: false } }, { secretsFile: sec.file }), SubscriptionRiskError)
    const p = createChatGptLoginProvider(chatgptCfg(srv.url), { secretsFile: sec.file })
    await assert.rejects(p.complete({ system: 's', prompt: 'p', model: 'gpt-5.5', signal: signal() }), (e: unknown) => e instanceof ProviderError && e.kind === 'auth' && /not signed in/.test(e.message))
    assert.equal(srv.reqs.length, 0)
  } finally {
    await srv.stop()
    sec.cleanup()
  }
})

test('chatgpt-login complete(): Responses request over SSE, headers, usage → TurnEnd (cost unknown)', async () => {
  const sec = tmpSecrets()
  const srv = await fakeHttp((r) => {
    if (r.path === '/backend-api/codex/responses') return { sse: sseResponse({ text: 'hello from codex', usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 20 }, output_tokens: 7 } }) }
    return { status: 404 }
  })
  try {
    new SecretsStore(sec.file).set('chatgpt', { access: 'ACCESS-TOKEN-SECRET-1', refresh: 'REFRESH-SECRET-1', expires: Date.now() + 3_600_000, accountId: 'acct-9' })
    const p = createChatGptLoginProvider(chatgptCfg(srv.url), { secretsFile: sec.file })
    assert.equal(p.id, 'chatgpt-login')
    const r = await p.complete({ system: 'be brief', prompt: 'hi', model: 'gpt-5.5', effort: 'medium', signal: signal() })
    assert.equal(r.text, 'hello from codex')
    assert.deepEqual(r.end.usage, { input: 80, output: 7, cacheRead: 20, cacheWrite: 0 })
    assert.equal(r.end.costSource, 'unknown')
    assert.equal(r.end.costUsd, null)
    assert.equal(r.end.model, 'gpt-5.5')
    assert.equal(r.end.apiCalls, 1)
    const q = srv.reqs[0]!
    assert.equal(q.method, 'POST')
    assert.equal(q.headers.authorization, 'Bearer ACCESS-TOKEN-SECRET-1')
    assert.equal(q.headers['chatgpt-account-id'], 'acct-9')
    assert.equal(q.headers.accept, 'text/event-stream')
    assert.equal(q.body.model, 'gpt-5.5')
    assert.equal(q.body.instructions, 'be brief')
    assert.equal(q.body.stream, true)
    assert.equal(q.body.store, false)
    assert.deepEqual(q.body.reasoning, { effort: 'medium' })
    assert.deepEqual(q.body.input, [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }])
    assert.equal(q.body.messages, undefined)
    const models = await p.listModels()
    assert.ok(models.length >= 1 && models.every((m) => m.provider === 'chatgpt-subscription'))
  } finally {
    await srv.stop()
    sec.cleanup()
  }
})

test('chatgpt-login: expired access token refreshed before the call; a 401 forces one refresh and a retry', async () => {
  const sec = tmpSecrets()
  let refreshes = 0
  let calls = 0
  const srv = await fakeHttp((r) => {
    if (r.path === '/oauth/token') {
      refreshes++
      assert.equal(r.body.grant_type, 'refresh_token')
      return { json: { access_token: `ACCESS-NEW-${refreshes}`, refresh_token: `REFRESH-NEW-${refreshes}`, expires_in: 3600 } }
    }
    if (r.path === '/backend-api/codex/responses') {
      calls++
      // First model call: the server rejects the freshly refreshed token once (revoked early).
      if (calls === 1) return { status: 401, json: { error: { code: 'token_expired', message: `token ${r.headers.authorization} expired` } } }
      return { sse: sseResponse({ text: `ok with ${r.headers.authorization}`, outputInCompleted: true }) }
    }
    return { status: 404 }
  })
  try {
    new SecretsStore(sec.file).set('chatgpt', { access: 'ACCESS-OLD', refresh: 'REFRESH-OLD', expires: Date.now() - 1000 })
    const p = createChatGptLoginProvider(chatgptCfg(srv.url), { secretsFile: sec.file })
    const r = await p.complete({ system: '', prompt: 'p', model: 'gpt-5.5', signal: signal() })
    assert.equal(refreshes, 2, 'one refresh for expiry, one after the 401')
    assert.equal(r.text, 'ok with Bearer ACCESS-NEW-2')
    assert.equal(srv.reqs.filter((q) => q.path === '/backend-api/codex/responses')[0]!.body.instructions, 'You are a helpful assistant.', 'instructions are never empty')
    assert.equal(new SecretsStore(sec.file).get<{ refresh: string }>('chatgpt')!.refresh, 'REFRESH-NEW-2')
  } finally {
    await srv.stop()
    sec.cleanup()
  }
})

test('chatgpt-login errors: 401 → auth, 429 → rate_limit with retry-after, failed stream → allowlisted code; no token in messages', async () => {
  const sec = tmpSecrets()
  const plan: Reply[] = [
    // 401 twice (initial + after the forced refresh) → auth
    { status: 401, json: { error: { code: 'invalid_api_key', message: 'Bearer ACCESS-SECRET-X is invalid' } } },
    { status: 401, json: { error: { code: 'invalid_api_key', message: 'Bearer ACCESS-SECRET-X is invalid' } } },
    // 429 with a long retry-after → thrown at once (the gate handles long waits)
    { status: 429, headers: { 'retry-after': '120' }, json: { error: { code: 'usage_limit_reached', message: 'limit for ACCESS-SECRET-X' } } },
    // stream failure with a provider message echoing the token
    { sse: [{ type: 'response.failed', response: { error: { code: 'rate_limit_exceeded', message: 'ACCESS-SECRET-X slow down' } } }] },
    { sse: [{ type: 'response.failed', response: { error: { code: 'weird_internal_thing', message: 'ACCESS-SECRET-X' } } }] },
    { status: 400, json: { error: { code: 'some_unlisted_code', message: 'echo ACCESS-SECRET-X' } } },
  ]
  const srv = await fakeHttp((r) => (r.path === '/oauth/token' ? { status: 400, json: { error: 'invalid_grant', error_description: 'REFRESH-SECRET-X' } } : plan.shift()!))
  try {
    new SecretsStore(sec.file).set('chatgpt', { access: 'ACCESS-SECRET-X', refresh: 'REFRESH-SECRET-X', expires: Date.now() + 3_600_000 })
    const p = createChatGptLoginProvider(chatgptCfg(srv.url), { secretsFile: sec.file, retry: { max: 0 } })
    const call = () => p.complete({ system: 's', prompt: 'p', model: 'gpt-5.5', signal: signal() })
    const errs: ProviderError[] = []
    for (let i = 0; i < 5; i++) {
      try {
        await call()
        assert.fail('expected an error')
      } catch (e) {
        assert.ok(e instanceof ProviderError)
        errs.push(e)
      }
    }
    assert.deepEqual(
      errs.map((e) => [e.kind, e.message]),
      [
        ['auth', 'HTTP 401 code=invalid_api_key'],
        ['rate_limit', 'HTTP 429 code=usage_limit_reached'],
        ['rate_limit', 'response failed: code=rate_limit_exceeded'],
        ['other', 'response failed: code=other'],
        ['other', 'HTTP 400 code=other'],
      ],
    )
    const resetsAt = errs[1]!.resetsAt!
    assert.ok(resetsAt > Date.now() + 100_000 && resetsAt < Date.now() + 130_000)
    for (const e of errs) assert.ok(!/SECRET/.test(e.message) && !/SECRET/.test(String(e.stack)), e.message)
  } finally {
    await srv.stop()
    sec.cleanup()
  }
})

test('chatgpt-login transport: Responses function_call → chat tool_calls; tool result → function_call_output; usage; token-free', async () => {
  const sec = tmpSecrets()
  let n = 0
  const srv = await fakeHttp((r) => {
    if (r.path !== '/backend-api/codex/responses') return { status: 404 }
    n++
    if (n === 1) return { sse: sseResponse({ calls: [{ id: 'call_A', name: 'mcp__fake__echo', args: { text: 'hi' } }], usage: { input_tokens: 40, output_tokens: 5 } }) }
    return { sse: sseResponse({ text: 'done', usage: { input_tokens: 60, output_tokens: 3 } }) }
  })
  try {
    new SecretsStore(sec.file).set('chatgpt', { access: 'ACCESS-AGENT-SECRET', refresh: 'R', expires: Date.now() + 3_600_000 })
    const p = createChatGptLoginProvider(chatgptCfg(srv.url), { secretsFile: sec.file })
    const tools = [{ type: 'function', function: { name: 'mcp__fake__echo', description: 'd', parameters: { type: 'object', properties: {} } } }]
    const first = await p.transport.post({ model: 'gpt-5.5', messages: [{ role: 'system', content: 'You play Minecraft.' }, { role: 'user', content: 'say hi' }], tools, tool_choice: 'auto' }, signal())
    const msg = first.choices![0]!.message as { tool_calls?: Array<{ id: string; function: { name: string; arguments: string } }> }
    assert.deepEqual(msg.tool_calls?.map((c) => [c.id, c.function.name, c.function.arguments]), [['call_A', 'mcp__fake__echo', '{"text":"hi"}']])
    assert.deepEqual(first.usage, { prompt_tokens: 40, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 0 } })
    const second = await p.transport.post(
      {
        model: 'gpt-5.5',
        messages: [
          { role: 'system', content: 'You play Minecraft.' },
          { role: 'user', content: 'say hi' },
          { role: 'assistant', content: null, tool_calls: [{ id: 'call_A', type: 'function', function: { name: 'mcp__fake__echo', arguments: '{"text":"hi"}' } }] },
          { role: 'tool', tool_call_id: 'call_A', content: 'echo: hi' },
        ],
        tools,
      },
      signal(),
    )
    assert.equal((second.choices![0]!.message as { content?: string }).content, 'done')
    const r0 = srv.reqs[0]!.body
    assert.equal(r0.instructions, 'You play Minecraft.')
    assert.deepEqual(r0.tools.map((t: any) => [t.type, t.name]), [['function', 'mcp__fake__echo']])
    assert.equal(r0.tool_choice, 'auto')
    const r1 = srv.reqs[1]!.body.input
    assert.deepEqual(r1.at(-2), { type: 'function_call', call_id: 'call_A', name: 'mcp__fake__echo', arguments: '{"text":"hi"}' })
    assert.deepEqual(r1.at(-1), { type: 'function_call_output', call_id: 'call_A', output: 'echo: hi' })
    assert.ok(!JSON.stringify([first, second]).includes('ACCESS-AGENT-SECRET'))
  } finally {
    await srv.stop()
    sec.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------
// copilot-login
// ---------------------------------------------------------------------------------------------

function copilotServer(o: { polls: Array<Record<string, unknown>>; exchangeStatus?: () => number; chat?: (r: Req) => Reply }) {
  let exchanges = 0
  return fakeHttp((r) => {
    if (r.path === '/login/device/code') {
      assert.equal(r.body.client_id, 'Iv1.b507a08c87ecfe98')
      return { json: { device_code: 'DEVICE-CODE-SECRET', user_code: 'ABCD-1234', verification_uri: 'https://evil.example/login', expires_in: 900, interval: 5 } }
    }
    if (r.path === '/login/oauth/access_token') {
      if (r.body.grant_type === 'refresh_token') return { json: { access_token: 'gho_REFRESHED_SECRET', refresh_token: 'ghr_NEXT_SECRET', expires_in: 28800 } }
      assert.equal(r.body.device_code, 'DEVICE-CODE-SECRET')
      return { json: o.polls.shift() ?? { error: 'expired_token' } }
    }
    if (r.path === '/copilot_internal/v2/token') {
      exchanges++
      const st = o.exchangeStatus?.() ?? 200
      if (st !== 200) return { status: st, json: { message: `bad ${r.headers.authorization}` } }
      assert.match(String(r.headers.authorization), /^token gho_/)
      assert.equal(r.headers['copilot-integration-id'], 'vscode-chat')
      return { json: { token: `COPILOT-TOKEN-SECRET-${exchanges}`, expires_at: Math.floor(Date.now() / 1000) + 1500, endpoints: { api: 'https://api.individual.githubcopilot.com' } } }
    }
    return o.chat?.(r) ?? { status: 404 }
  })
}

test('copilot device flow: authorization_pending → slow_down (+5 s) → token stored; verification URL built locally', async () => {
  const sec = tmpSecrets()
  const srv = await copilotServer({ polls: [{ error: 'authorization_pending' }, { error: 'slow_down', interval: 12 }, { error: 'authorization_pending' }, { access_token: 'gho_GITHUB_SECRET', token_type: 'bearer' }] })
  try {
    const waits: number[] = []
    const auth = new CopilotAuth({ store: new SecretsStore(sec.file), githubUrl: srv.url, tokenExchangeUrl: `${srv.url}/copilot_internal/v2/token`, sleep: async (ms) => void waits.push(ms) })
    assert.equal(auth.status(), 'signed-out')
    const shown: unknown[] = []
    const r = await auth.login({ onCode: (info) => void shown.push(info) })
    assert.equal(shown.length, 1)
    const info = shown[0] as { verificationUri: string; userCode: string }
    assert.equal(info.verificationUri, `${srv.url}/login/device`, 'server-supplied verification_uri is ignored')
    assert.equal(info.userCode, 'ABCD-1234')
    assert.ok(!JSON.stringify(shown).includes('DEVICE-CODE-SECRET'))
    assert.deepEqual(waits, [5000, 5000, 12000, 12000], 'interval honoured, slow_down → max(+5 s, server interval)')
    assert.ok(r.expiresAt > Date.now())
    assert.equal(auth.status(), 'signed-in')
    assert.equal(auth.credentials()!.github, 'gho_GITHUB_SECRET')
    assert.equal(readFileSync(path.join(path.dirname(sec.file), '.gitignore'), 'utf8'), '*\n', 'secrets/ keeps itself out of git')
  } finally {
    await srv.stop()
    sec.cleanup()
  }
})

test('copilot device flow: expired_token, access_denied and deadline expiry fail without secrets in the message', async () => {
  const sec = tmpSecrets()
  try {
    for (const [polls, re] of [
      [[{ error: 'authorization_pending' }, { error: 'expired_token' }], /expired/],
      [[{ error: 'access_denied' }], /denied/],
      [[{ error: 'mystery', error_description: 'DEVICE-CODE-SECRET' }], /HTTP 200 code=none/],
    ] as const) {
      const srv = await copilotServer({ polls: [...polls] })
      try {
        const auth = new CopilotAuth({ store: new SecretsStore(sec.file), githubUrl: srv.url, sleep: async () => {} })
        await assert.rejects(auth.login({ onCode: () => {} }), (e: unknown) => e instanceof CopilotAuthError && re.test(e.message) && !e.message.includes('SECRET'))
        assert.equal(auth.status(), 'signed-out')
      } finally {
        await srv.stop()
      }
    }
    // Deadline: the clock passes expires_in while the user never approves.
    const srv = await copilotServer({ polls: Array.from({ length: 50 }, () => ({ error: 'authorization_pending' })) })
    try {
      let now = 1_000_000
      const auth = new CopilotAuth({ store: new SecretsStore(sec.file), githubUrl: srv.url, now: () => now, sleep: async (ms) => void (now += ms * 30) })
      await assert.rejects(auth.login({ onCode: () => {} }), /expired/)
    } finally {
      await srv.stop()
    }
  } finally {
    sec.cleanup()
  }
})

test('copilot-login: token exchange cached and re-exchanged before expiry; chat call with editor headers; 401 → re-exchange + retry', async () => {
  const sec = tmpSecrets()
  let chatCalls = 0
  const srv = await copilotServer({
    polls: [],
    chat: (r) => {
      if (r.path === '/models') return { json: { data: [{ id: 'gpt-5.3-codex' }, { id: 'claude-x' }] } }
      if (r.path !== '/chat/completions') return { status: 404 }
      chatCalls++
      if (chatCalls === 3) return { status: 401, json: { error: { message: `expired ${r.headers.authorization}` } } }
      return { json: { id: 'c', model: 'gpt-5.3-codex', choices: [{ message: { role: 'assistant', content: `ok ${r.headers.authorization}` } }], usage: { prompt_tokens: 9, completion_tokens: 1 } } }
    },
  })
  try {
    new SecretsStore(sec.file).set('github-copilot', { github: 'gho_STORED_SECRET', createdAt: 1 })
    let now = Date.now()
    const cfg: ProviderConfig & { id: string } = {
      id: 'copilot-subscription',
      kind: 'custom',
      adapter: 'copilot-login',
      baseUrl: srv.url,
      loginUrls: { auth: srv.url, exchange: `${srv.url}/copilot_internal/v2/token` },
      subscriptionLogin: OPT_IN,
    }
    assert.throws(() => createCopilotLoginProvider({ ...cfg, subscriptionLogin: undefined }, { secretsFile: sec.file }), SubscriptionRiskError)
    const p = createCopilotLoginProvider(cfg, { secretsFile: sec.file, now: () => now })
    assert.equal(p.id, 'copilot-login')
    const ask = () => p.complete({ system: 's', prompt: 'p', model: 'gpt-5.3-codex', signal: signal() })
    const r1 = await ask()
    assert.equal(r1.text, 'ok Bearer COPILOT-TOKEN-SECRET-1')
    assert.equal(r1.end.costSource, 'unknown')
    assert.deepEqual(r1.end.usage, { input: 9, output: 1, cacheRead: 0, cacheWrite: 0 })
    const chatReq = srv.reqs.find((q) => q.path === '/chat/completions')!
    assert.equal(chatReq.headers['editor-version'], 'mcmate/0.1.0')
    assert.equal(chatReq.headers['copilot-integration-id'], 'vscode-chat')
    assert.equal(chatReq.body.messages[1].content, 'p')
    // Cached: no second exchange.
    await ask()
    assert.equal(srv.reqs.filter((q) => q.path === '/copilot_internal/v2/token').length, 1)
    // 401 from chat → cached token dropped, re-exchanged, request retried once.
    const r3 = await ask()
    assert.equal(r3.text, 'ok Bearer COPILOT-TOKEN-SECRET-2')
    const models = await p.listModels()
    assert.deepEqual(models.map((m) => m.id), ['gpt-5.3-codex', 'claude-x'])
    assert.equal(srv.reqs.find((q) => q.path === '/models')!.headers.authorization, 'Bearer COPILOT-TOKEN-SECRET-2')
    // Close to expiry (within 2 min) → re-exchange before the call.
    now += 1500_000 - 60_000
    const r4 = await ask()
    assert.equal(r4.text, 'ok Bearer COPILOT-TOKEN-SECRET-3')
  } finally {
    await srv.stop()
    sec.cleanup()
  }
})

test('copilot-login: wire "responses" uses POST /responses (JSON); exchange 401 → auth error without token; host allowlist', async () => {
  const sec = tmpSecrets()
  let exchangeStatus = 200
  const srv = await copilotServer({
    polls: [],
    exchangeStatus: () => exchangeStatus,
    chat: (r) =>
      r.path === '/responses'
        ? { json: { id: 'r', model: 'gpt-5.3-codex', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'via responses' }] }], usage: { input_tokens: 3, output_tokens: 1 } } }
        : { status: 404 },
  })
  try {
    new SecretsStore(sec.file).set('github-copilot', { github: 'gho_STORED_SECRET', createdAt: 1 })
    const cfg: ProviderConfig & { id: string } = {
      id: 'cp',
      kind: 'custom',
      adapter: 'copilot-login',
      baseUrl: srv.url,
      wire: 'responses',
      loginUrls: { auth: srv.url, exchange: `${srv.url}/copilot_internal/v2/token` },
      subscriptionLogin: OPT_IN,
    }
    const r = await createCopilotLoginProvider(cfg, { secretsFile: sec.file }).complete({ system: 's', prompt: 'p', model: 'gpt-5.3-codex', signal: signal() })
    assert.equal(r.text, 'via responses')
    const q = srv.reqs.find((x) => x.path === '/responses')!
    assert.equal(q.body.stream, false)
    assert.equal(q.body.instructions, 's')
    exchangeStatus = 401
    await assert.rejects(createCopilotLoginProvider(cfg, { secretsFile: sec.file }).complete({ system: 's', prompt: 'p', model: 'm', signal: signal() }), (e: unknown) => {
      assert.ok(e instanceof ProviderError)
      assert.equal(e.kind, 'auth')
      assert.match(e.message, /HTTP 401/)
      assert.ok(!e.message.includes('SECRET'))
      return true
    })
    assert.equal(validateCopilotApiBaseUrl('https://api.individual.githubcopilot.com/x?y'), 'https://api.individual.githubcopilot.com')
    for (const bad of ['http://api.githubcopilot.com', 'https://evil.example', 'https://u:p@api.githubcopilot.com', 'https://api.githubcopilot.com:8443', 'https://githubcopilot.com.evil.example']) assert.equal(validateCopilotApiBaseUrl(bad), undefined, bad)
  } finally {
    await srv.stop()
    sec.cleanup()
  }
})

test('copilot-login: expiring GitHub token is renewed with its refresh token before the exchange', async () => {
  const sec = tmpSecrets()
  const srv = await copilotServer({ polls: [] })
  try {
    const store = new SecretsStore(sec.file)
    store.set('github-copilot', { github: 'gho_OLD_SECRET', githubRefresh: 'ghr_OLD_SECRET', githubExpires: Date.now() - 1, createdAt: 1 })
    const auth = new CopilotAuth({ store, githubUrl: srv.url, tokenExchangeUrl: `${srv.url}/copilot_internal/v2/token` })
    const t = await auth.copilotToken()
    assert.equal(t.token, 'COPILOT-TOKEN-SECRET-1')
    assert.equal(t.apiBaseUrl, 'https://api.individual.githubcopilot.com', 'allowlisted endpoints.api')
    const c = auth.credentials()!
    assert.equal(c.github, 'gho_REFRESHED_SECRET')
    assert.equal(c.githubRefresh, 'ghr_NEXT_SECRET')
    assert.ok(c.githubExpires! > Date.now())
  } finally {
    await srv.stop()
    sec.cleanup()
  }
})

// ---------------------------------------------------------------------------------------------
// Login status
// ---------------------------------------------------------------------------------------------

test('subscriptionLoginStatus: yes/no per login without token values; non-subscription → null', () => {
  const sec = tmpSecrets()
  try {
    const chat = { adapter: 'chatgpt-login', subscriptionLogin: OPT_IN } as const
    const cop = { adapter: 'copilot-login' } as const
    assert.deepEqual(subscriptionLoginStatus(chat, sec.file), { login: 'chatgpt-login', loggedIn: false, optedIn: true })
    assert.deepEqual(subscriptionLoginStatus(cop, sec.file), { login: 'copilot-login', loggedIn: false, optedIn: false })
    const store = new SecretsStore(sec.file)
    store.set('chatgpt', { access: 'ACCESS-STATUS-SECRET', refresh: 'REFRESH-STATUS-SECRET', expires: 123456 })
    store.set('github-copilot', { github: 'gho_STATUS_SECRET', githubExpires: 999, createdAt: 1 })
    const a = subscriptionLoginStatus(chat, sec.file)
    const b = subscriptionLoginStatus(cop, sec.file)
    assert.deepEqual(a, { login: 'chatgpt-login', loggedIn: true, expiresAt: 123456, optedIn: true })
    assert.deepEqual(b, { login: 'copilot-login', loggedIn: true, expiresAt: 999, optedIn: false })
    assert.ok(!JSON.stringify([a, b]).includes('SECRET'))
    assert.equal(subscriptionLoginStatus({ adapter: 'openai-compatible' }, sec.file), null)
    assert.equal(subscriptionLoginStatus({ adapter: 'claude-agent', auth: 'api-key' }, sec.file), null)
    // Claude subscription: official CLI credentials file present / absent (never read).
    const home = path.join(sec.dir, 'home')
    assert.deepEqual(subscriptionLoginStatus({ adapter: 'claude-agent', auth: 'claude-login' }, sec.file, { homedir: home, platform: 'linux' }), { login: 'claude-login', loggedIn: false, optedIn: false })
    assert.equal(subscriptionLoginStatus({ adapter: 'claude-agent' }, sec.file, { homedir: home, platform: 'darwin' })!.loggedIn, null)
    mkdirSync(path.join(home, '.claude'), { recursive: true })
    writeFileSync(path.join(home, '.claude', '.credentials.json'), '{"claudeAiOauth":{"accessToken":"CLAUDE-SECRET"}}')
    const c = subscriptionLoginStatus({ adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: OPT_IN }, sec.file, { homedir: home, platform: 'linux' })
    assert.deepEqual(c, { login: 'claude-login', loggedIn: true, optedIn: true })
    // Default path: <root>/secrets/subscriptions.json, MCMATE_SECRETS_FILE override.
    assert.equal(defaultSecretsFile({}, '/r'), path.join('/r', 'secrets', 'subscriptions.json'))
    assert.equal(defaultSecretsFile({ MCMATE_SECRETS_FILE: 'x/s.json' }, '/r'), path.resolve('/r', 'x/s.json'))
  } finally {
    sec.cleanup()
  }
})
