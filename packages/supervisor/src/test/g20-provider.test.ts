// Görev 20 (W6, model/sağlayıcı katmanı): doğrulanan bulguları yeniden üreten testler (A4, A5, A6, A22, A23, A24, A43,
// C28, C29, C30, pace ön ayar adı). Ağ yok: sahte HTTP sunucusu / sahte süreç / sahte fetch.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createProviderRegistry } from '../provider/builtin.js'
import { Registry, defineProvider, type ProviderPlugin } from '../provider/registry.js'
import { advisorCallerKind, selectAdvisorCaller } from '../advisor/caller-select.js'
import { resolveRoles } from '../provider/roles.js'
import { oyuncuTemposu } from '../provider/pace.js'
import { startAnthropicGateway, chatToAnthropicMessage, ToolNames } from '../provider/anthropic-gateway/index.js'
import { OpenAiCompatibleProvider, parseUsage, sanitizeSchema } from '../provider/openai-compatible/index.js'
import { chatToResponsesBody, readResponsesStream, responsesToChat } from '../provider/openai-compatible/responses.js'
import { startPlayerGateway } from '../provider/player-gateway.js'
import { OpenCodeServer } from '../provider/harness/opencode.js'
import { harnessQuery, TurnAccounting } from '../provider/harness/query-adapter.js'
import { Channel, type HarnessDriver, type HarnessEvent, type HarnessSession } from '../provider/harness/driver.js'
import { McpGateway } from '../provider/harness/mcp-gateway.js'
import { ChatGptAuth, SecretsStore } from '../provider/auth/chatgpt.js'
import { chatGptAuthFor, copilotAuthFor } from '../provider/subscription-plugins.js'
import { FakeOpenAiServer } from './fixtures/fake-openai-server.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const KEY_HEADER = ['x', 'api', 'key'].join('-')

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `g20w6-${prefix}-`))
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const old: Record<string, string | undefined> = {}
  for (const k of Object.keys(vars)) {
    old[k] = process.env[k]
    if (vars[k] === undefined) delete process.env[k]
    else process.env[k] = vars[k]
  }
  try {
    return await fn()
  } finally {
    for (const k of Object.keys(old)) {
      if (old[k] === undefined) delete process.env[k]
      else process.env[k] = old[k]
    }
  }
}

async function post(url: string, body: unknown, headers: Record<string, string> = {}) {
  return fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---------------------------------------------------------------------------------------------
// A4: production provider gets catalog pricing / model facts (reasoning_effort)
// ---------------------------------------------------------------------------------------------

function writeCatalogRoot(): string {
  const root = tmp('root')
  fs.mkdirSync(path.join(root, '.runtime'), { recursive: true })
  const cache = {
    version: 1,
    providers: {},
    enrichment: {
      fetchedAt: new Date().toISOString(),
      vendors: { openai: { 'gpt-g20-test': { id: 'gpt-g20-test', reasoning: true, structuredOutput: true, pricing: { inPerMTok: 1.25, outPerMTok: 10 } } } },
    },
  }
  fs.writeFileSync(path.join(root, '.runtime', 'models-cache.json'), JSON.stringify(cache))
  return root
}

test('A4: registry-built openai-compatible provider uses catalog pricing and sends reasoning_effort', async () => {
  const root = writeCatalogRoot()
  await withEnv({ MCMATE_ROOT: root, MCMATE_PROVIDER_CATALOG: undefined }, () => {
    const p = createProviderRegistry().require('openai-compatible').create({ id: 'openai', kind: 'openai', adapter: 'openai-compatible', apiKeyEnv: 'G20_NO_KEY' }) as OpenAiCompatibleProvider
    assert.deepEqual(p.pricing('gpt-g20-test'), { inPerMTok: 1.25, outPerMTok: 10 })
    const body = p.buildBody('gpt-g20-test', [{ role: 'user', content: 'x' }], { effort: 'high' })
    assert.equal(body.reasoning_effort, 'high')
    assert.equal(p.pricing('unknown-model'), null)
  })
  await withEnv({ MCMATE_ROOT: root, MCMATE_PROVIDER_CATALOG: '0' }, () => {
    const p = createProviderRegistry().require('openai-compatible').create({ id: 'openai', kind: 'openai', adapter: 'openai-compatible', apiKeyEnv: 'G20_NO_KEY' }) as OpenAiCompatibleProvider
    assert.equal(p.pricing('gpt-g20-test'), null, 'MCMATE_PROVIDER_CATALOG=0: old behaviour')
    assert.equal(p.buildBody('gpt-g20-test', [], { effort: 'high' }).reasoning_effort, undefined)
  })
})

test('A23(4): harness turn without a provider cost reports costSource unknown; catalog pricing gives an estimate', () => {
  const a = new TurnAccounting()
  a.step({ type: 'assistant', messageId: 'm1', model: 'gpt-g20-test', text: ['ok'], toolCalls: [] })
  a.addUsage({ type: 'usage', messageId: 'm1', model: 'gpt-g20-test', usage: { input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }, costUsd: null })
  const r = a.finish('s') as any
  assert.equal(r.cost_source, 'unknown')
  const b = new (TurnAccounting as any)({ pricingFor: () => ({ inPerMTok: 1, outPerMTok: 2 }) }) as TurnAccounting
  b.step({ type: 'assistant', messageId: 'm1', model: 'gpt-g20-test', text: ['ok'], toolCalls: [] })
  b.addUsage({ type: 'usage', messageId: 'm1', model: 'gpt-g20-test', usage: { input: 1_000_000, output: 1_000_000, cacheRead: 0, cacheWrite: 0 }, costUsd: null })
  const r2 = b.finish('s') as any
  assert.equal(r2.total_cost_usd, 3)
  assert.equal(r2.cost_source, 'estimated')
})

// ---------------------------------------------------------------------------------------------
// A5: advisor calls harness / CLI adapters through their own complete(); claude-agent keeps its auth settings
// ---------------------------------------------------------------------------------------------

test('A5: opencode / codex / cli advisor -> provider caller (own complete()); MCMATE_ADVISOR_HARNESS_SDK=1 restores sdk', async () => {
  for (const adapter of ['opencode-serve', 'codex-app-server', 'cli-subprocess']) {
    const src = { providers: { h: { kind: 'custom', adapter } }, roles: { player: { provider: 'h', model: 'opencode/big-pickle' } } } as any
    await withEnv({ MCMATE_ADVISOR_HARNESS_SDK: undefined }, () => assert.equal(advisorCallerKind(src), 'provider', adapter))
    await withEnv({ MCMATE_ADVISOR_HARNESS_SDK: '1' }, () => assert.equal(advisorCallerKind(src), 'sdk', `${adapter} legacy`))
  }
  const calls: any[] = []
  const reg = new Registry<ProviderPlugin>('provider')
  reg.register(
    defineProvider({ id: 'opencode-serve' }, () => ({
      id: 'opencode-serve',
      kind: 'custom',
      capabilities: { webSearch: false, promptCache: false, streamingInputPriority: false, subscriptionQuota: false },
      complete: async (req: any) => {
        calls.push(req)
        return { text: 'PLAN ok', end: { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: null, costSource: 'unknown', model: req.model, apiCalls: 1, durationMs: 1 } }
      },
    }) as any),
  )
  const src = { providers: { oc: { kind: 'custom', adapter: 'opencode-serve' } }, roles: { player: { provider: 'oc', model: 'opencode/big-pickle' } } } as any
  const { kind, caller } = await withEnv({ MCMATE_ADVISOR_HARNESS_SDK: undefined }, () => selectAdvisorCaller(src, { registry: reg, sdk: () => { throw new Error('sdk must not be used') } }))
  assert.equal(kind, 'provider')
  const r = await caller({ sistem: 's', istem: 'p', model: 'opencode/big-pickle', effort: 'medium', signal: new AbortController().signal } as any)
  assert.equal(r.metin, 'PLAN ok')
  assert.equal(calls.length, 1)
})

test('A5: claude-agent advisor keeps auth / apiKeyEnv / baseUrl (env reaches the SDK child)', async () => {
  const seen: any[] = []
  const queryImpl = ((args: any) => {
    seen.push(args.options)
    return (async function* () {
      yield { type: 'result', subtype: 'success', is_error: false, result: 'PLAN', total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 1 }, num_turns: 1 }
    })()
  }) as any
  const src = {
    providers: { gw: { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'G20_GW_KEY', baseUrl: 'http://127.0.0.1:9/anthropic' } },
    roles: { player: { provider: 'gw', model: 'claude-haiku-x' } },
  } as any
  await withEnv({ G20_GW_KEY: 'gw-secret-value', MCMATE_CLAUDE_CONFIG_DIR: 'home' }, async () => {
    const { kind, caller } = selectAdvisorCaller(src, { queryImpl } as any)
    assert.equal(kind, 'sdk')
    await caller({ sistem: 's', istem: 'p', model: 'claude-haiku-x', effort: 'low', signal: new AbortController().signal } as any)
  })
  assert.equal(seen.length, 1)
  assert.equal(seen[0].env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9/anthropic')
  assert.equal(seen[0].env.ANTHROPIC_AUTH_TOKEN, 'gw-secret-value')
})

// ---------------------------------------------------------------------------------------------
// A6: presets merged in production; forbidden endpoints rejected; pace preset id alias
// ---------------------------------------------------------------------------------------------

test('A6: role resolution merges the named preset and rejects forbidden endpoints', () => {
  const r = resolveRoles({ providers: { k: { kind: 'custom', adapter: 'openai-compatible', preset: 'kimi' } }, roles: { player: { provider: 'k', model: 'm' } } } as any)
  assert.equal(r.player.provider.baseUrl, 'https://api.kimi.com/coding/v1')
  assert.equal(r.player.provider.apiKeyEnv, 'KIMI_API_KEY')
  const own = resolveRoles({ providers: { k: { kind: 'custom', adapter: 'openai-compatible', preset: 'kimi', baseUrl: 'https://example.test/v1' } }, roles: { player: { provider: 'k', model: 'm' } } } as any)
  assert.equal(own.player.provider.baseUrl, 'https://example.test/v1', 'explicit fields win')
  const alias = resolveRoles({ providers: { cc: { kind: 'custom', adapter: 'openai-compatible', preset: 'command-code' } }, roles: { player: { provider: 'cc', model: 'm' } } } as any)
  assert.equal(alias.player.provider.baseUrl, 'https://api.commandcode.ai/provider/v1')
  assert.throws(
    () => resolveRoles({ providers: { x: { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'https://cloudcode-pa.googleapis.com/v1internal' } }, roles: { player: { provider: 'x', model: 'm' } } } as any),
    /Antigravity internal endpoints are not supported/,
  )
})

test('pace: provider id command-code finds the commandcode preset pace', () => {
  const presets = new Map<string, any>([['commandcode', { id: 'commandcode', pace: { maxTurnSec: 99, maxToolsPerTurn: 7 } }]])
  const t = oyuncuTemposu({ providers: { 'command-code': { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'https://api.commandcode.ai/provider/v1' } }, roles: { player: { provider: 'command-code', model: 'deepseek/x' } } } as any, {}, presets)
  assert.equal(t.turSureSn, 99)
  assert.equal(t.turAracSiniri, 7)
})

// ---------------------------------------------------------------------------------------------
// A22 / C28 / C29 / C30: translation gateway
// ---------------------------------------------------------------------------------------------

test('A22(1): gateway does not ask the CLI to retry what the transport already retried (MCMATE_GATEWAY_RETRY=legacy restores)', async () => {
  const fake = await new FakeOpenAiServer().start()
  const up = new OpenAiCompatibleProvider({ kind: 'custom', baseUrl: fake.baseUrl, retry: { max: 3, baseDelayMs: 1, maxDelayMs: 5 } })
  const gw = await startAnthropicGateway({ upstream: up, model: 'm' })
  try {
    for (let i = 0; i < 8; i++) fake.push({ status: 500, body: { error: { message: 'boom' } } })
    const r = await withEnv({ MCMATE_GATEWAY_RETRY: undefined }, () => post(`${gw.url}/v1/messages`, { model: 'c', messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken }))
    assert.ok(r.status >= 500)
    assert.equal(r.headers.get('x-should-retry'), 'false')
    assert.equal(fake.requests.length, 4, 'transport retried (1 + 3)')
    const r2 = await withEnv({ MCMATE_GATEWAY_RETRY: 'legacy' }, () => post(`${gw.url}/v1/messages`, { model: 'c', messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken }))
    assert.equal(r2.headers.get('x-should-retry'), 'true')
  } finally {
    await gw.close()
    await fake.stop()
  }
})

test('A22(2)/C29: reasoning_content and thought_signature come back on the next upstream request', async () => {
  const fake = await new FakeOpenAiServer().start()
  const up = new OpenAiCompatibleProvider({ kind: 'custom', baseUrl: fake.baseUrl, retry: { max: 0 } })
  const gw = await startAnthropicGateway({ upstream: up, model: 'm' })
  const tools = [{ name: 'mcp__minecraft__get_status', description: 'status', input_schema: { type: 'object', properties: {} } }]
  try {
    fake.push((req) => ({
      body: {
        model: 'm',
        choices: [
          {
            finish_reason: 'tool_calls',
            message: { role: 'assistant', content: null, reasoning_content: 'THINK', tool_calls: [{ id: 'call_g20', type: 'function', function: { name: req.body.tools[0].function.name, arguments: '{}' }, extra_content: { google: { thought_signature: 'SIG' } } }] },
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 2 },
      },
    }))
    fake.push({ text: 'done' })
    const r1 = await post(`${gw.url}/v1/messages`, { model: 'c', tools, messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken })
    const m1 = (await r1.json()) as any
    const tu = m1.content.find((b: any) => b.type === 'tool_use')
    assert.equal(tu.id, 'call_g20')
    const r2 = await post(
      `${gw.url}/v1/messages`,
      {
        model: 'c',
        tools,
        messages: [
          { role: 'user', content: 'x' },
          { role: 'assistant', content: [tu] },
          { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call_g20', content: 'ok' }] },
        ],
      },
      { [KEY_HEADER]: gw.authToken },
    )
    assert.equal(r2.status, 200)
    const asst = fake.requests[1]!.body.messages.find((m: any) => m.role === 'assistant')
    assert.equal(asst.reasoning_content, 'THINK')
    assert.equal(asst.tool_calls[0].extra_content.google.thought_signature, 'SIG')
  } finally {
    await gw.close()
    await fake.stop()
  }
})

test('A22(3): reasoning model upstream gets no temperature / top_p / stop', async () => {
  const fake = await new FakeOpenAiServer().start()
  const up = new OpenAiCompatibleProvider({ kind: 'openai', baseUrl: fake.baseUrl, retry: { max: 0 }, modelInfoFor: () => ({ reasoning: true }) })
  const gw = await startAnthropicGateway({ upstream: up, model: 'm' })
  try {
    fake.push({ text: 'ok' })
    await post(`${gw.url}/v1/messages`, { model: 'c', temperature: 0.5, top_p: 0.9, stop_sequences: ['X'], messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: gw.authToken })
    const b = fake.requests[0]!.body
    assert.equal(b.temperature, undefined)
    assert.equal(b.top_p, undefined)
    assert.equal(b.stop, undefined)
  } finally {
    await gw.close()
    await fake.stop()
  }
})

test('A22(4): Responses body keeps images, flattens tool_choice, maps max tokens; incomplete keeps partial output (MCMATE_RESPONSES_LEGACY=1 restores)', async () => {
  const chat = {
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'look' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }] }],
    tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }],
    tool_choice: { type: 'function', function: { name: 'f' } },
    max_completion_tokens: 100,
  }
  await withEnv({ MCMATE_RESPONSES_LEGACY: undefined }, async () => {
    const b = chatToResponsesBody(chat, { stream: true }) as any
    const parts = b.input[0].content
    assert.ok(parts.some((p: any) => p.type === 'input_image' && p.image_url === 'data:image/png;base64,AAAA'), JSON.stringify(parts))
    assert.deepEqual(b.tool_choice, { type: 'function', name: 'f' })
    assert.equal(b.max_output_tokens, 100)
    const sse =
      `data: ${JSON.stringify({ type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'partial' }] } })}\n\n` +
      `data: ${JSON.stringify({ type: 'response.incomplete', response: { incomplete_details: { reason: 'max_output_tokens' }, output: [] } })}\n\n`
    const { response, items } = await readResponsesStream(new Response(sse, { headers: { 'content-type': 'text/event-stream' } }))
    const c = responsesToChat(response, items)
    assert.equal(c.choices![0]!.finish_reason, 'length')
    assert.equal(c.choices![0]!.message!.content, 'partial')
  })
  await withEnv({ MCMATE_RESPONSES_LEGACY: '1' }, () => {
    const b = chatToResponsesBody(chat, { stream: true }) as any
    assert.ok(!b.input[0].content.some((p: any) => p.type === 'input_image'))
  })
})

test('C28: truncated (length) / filtered tool calls are not executed (MCMATE_GATEWAY_TRUNCATED_TOOL=legacy restores)', async () => {
  const names = new ToolNames()
  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }
  const resp = (fr: string) => ({ choices: [{ finish_reason: fr, message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'walk', arguments: '{"x": 12, "y": 6' } }] } }] }) as any
  await withEnv({ MCMATE_GATEWAY_TRUNCATED_TOOL: undefined }, () => {
    const a = chatToAnthropicMessage(resp('length'), { model: 'm', usage, names })
    assert.equal(a.stop_reason, 'max_tokens')
    assert.ok(!a.content.some((b) => b.type === 'tool_use'))
    const f = chatToAnthropicMessage(resp('content_filter'), { model: 'm', usage, names })
    assert.equal(f.stop_reason, 'refusal')
    assert.ok(!f.content.some((b) => b.type === 'tool_use'))
  })
  await withEnv({ MCMATE_GATEWAY_TRUNCATED_TOOL: 'legacy' }, () => {
    assert.equal(chatToAnthropicMessage(resp('length'), { model: 'm', usage, names }).stop_reason, 'tool_use')
  })
})

test('C30: player gateway refuses upstream calls over the hourly call budget (MCMATE_GATEWAY_BUDGET_GATE=0 restores)', async () => {
  const fake = await new FakeOpenAiServer().start()
  const src = {
    providers: { p: { kind: 'custom', adapter: 'openai-compatible', baseUrl: fake.baseUrl, apiKeyEnv: 'G20_K' } },
    roles: { player: { provider: 'p', model: 'm' } },
    budgets: { player: { maxCallsPerHour: 2 } },
  } as any
  const run = async (gate: string | undefined) => {
    const before = fake.requests.length
    const pg = await startPlayerGateway(src, { G20_K: 'k', MCMATE_CLAUDE_CONFIG_DIR: 'home', ...(gate ? { MCMATE_GATEWAY_BUDGET_GATE: gate } : {}) }, { upstream: new OpenAiCompatibleProvider({ kind: 'custom', baseUrl: fake.baseUrl, retry: { max: 0 } }) })
    try {
      const statuses: number[] = []
      for (let i = 0; i < 3; i++) {
        fake.push({ text: 'ok' })
        const r = await post(`${pg.env.ANTHROPIC_BASE_URL}/v1/messages`, { model: 'c', messages: [{ role: 'user', content: 'x' }] }, { [KEY_HEADER]: pg.env.ANTHROPIC_AUTH_TOKEN! })
        statuses.push(r.status)
        await r.text()
      }
      return { statuses, upstream: fake.requests.length - before }
    } finally {
      await pg.close()
    }
  }
  try {
    const on = await run(undefined)
    assert.deepEqual(on.statuses, [200, 200, 429])
    assert.equal(on.upstream, 2)
    const off = await run('0')
    assert.deepEqual(off.statuses, [200, 200, 200])
  } finally {
    await fake.stop()
  }
})

// ---------------------------------------------------------------------------------------------
// A23: harness process / stream handling
// ---------------------------------------------------------------------------------------------

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('A23(1): opencode serve that never listens is killed on startup timeout', async () => {
  const dir = tmp('oc')
  const script = path.join(dir, 'silent.mjs')
  fs.writeFileSync(script, 'setInterval(() => {}, 1000)\n')
  const s = new OpenCodeServer({ command: process.execPath, prefixArgs: [script], cwd: dir, configFile: path.join(dir, 'c.json'), startupTimeoutMs: 400 })
  await assert.rejects(s.start(), /did not start/)
  const pid = (s as any).child.pid as number
  const t0 = Date.now()
  while (alive(pid) && Date.now() - t0 < 4000) await sleep(100)
  assert.equal(alive(pid), false, 'child process must be gone after the startup timeout')
})

test('A23(2): writing to a dead codex app-server does not crash the supervisor (stdin error listener)', () => {
  const dir = tmp('cx')
  const codexUrl = pathToFileURL(path.resolve(HERE, '../provider/harness/codex.js')).href
  const script = path.join(dir, 'epipe.mjs')
  fs.writeFileSync(
    script,
    `import { spawn } from 'node:child_process'
import { JsonRpcStdio } from ${JSON.stringify(codexUrl)}
const child = spawn(process.execPath, ['-e', 'setTimeout(()=>process.exit(1),150)'], { stdio: ['pipe', 'pipe', 'pipe'] })
const rpc = new JsonRpcStdio(child)
let n = 0
const iv = setInterval(() => { n++; rpc.request('x', { pad: 'x'.repeat(65536) }, 500).catch(() => {}) }, 20)
setTimeout(() => { clearInterval(iv); console.log('SURVIVED', n); process.exit(0) }, 1500)
`,
  )
  const r = spawnSync(process.execPath, [script], { encoding: 'utf8', timeout: 20_000 })
  assert.equal(r.status, 0, r.stderr)
  assert.match(r.stdout, /SURVIVED/)
})

class ScriptedDriver implements HarnessDriver {
  readonly id = 'codex' as const
  ch = new Channel<HarnessEvent>()
  sent: string[] = []
  async start(): Promise<HarnessSession> {
    const self = this
    return {
      sessionId: 'sess-1',
      model: 'm',
      resumed: false,
      events: () => self.ch,
      send: async (text: string) => {
        self.sent.push(text)
        if (text === 'q1') {
          self.ch.push({ type: 'assistant', messageId: 'm1', model: 'm', text: ['cevap1'], toolCalls: [] })
          self.ch.push({ type: 'idle' })
          // Trailing text of the finished turn (e.g. an interrupted partial answer) arrives after its result.
          setTimeout(() => self.ch.push({ type: 'assistant', messageId: 'm-old', model: 'm', text: ['ESKI TURDAN ARTIK'], toolCalls: [] }), 400)
        } else if (text === 'q2') {
          setTimeout(() => {
            self.ch.push({ type: 'assistant', messageId: 'm2', model: 'm', text: ['yeni cevap'], toolCalls: [] })
            self.ch.push({ type: 'idle' })
          }, 50)
        }
      },
      interrupt: async () => {},
      compact: async () => {},
      close: async () => self.ch.end(),
    }
  }
}

test('A23(3): trailing text after a result does not leak into the next turn; a finite prompt stream waits for its last result', async () => {
  const d = new ScriptedDriver()
  const rt = tmp('qa')
  let firstDone!: () => void
  const first = new Promise<void>((r) => (firstDone = r))
  async function* input() {
    yield { type: 'user', message: { role: 'user', content: 'q1' }, parent_tool_use_id: null, session_id: '' } as any
    await first
    await sleep(700)
    yield { type: 'user', message: { role: 'user', content: 'q2' }, parent_tool_use_id: null, session_id: '' } as any
  }
  const q = harnessQuery({ prompt: input(), options: { model: 'm', mcpServers: {} } as any }, { driver: d, runtimeDir: () => rt })
  const results: any[] = []
  const done = (async () => {
    for await (const m of q as any) {
      if (m.type === 'result') {
        results.push(m)
        if (results.length === 1) firstDone()
      }
    }
  })()
  await Promise.race([done, sleep(8000)])
  ;(q as any).close?.()
  assert.equal(results.length, 2, `results: ${JSON.stringify(results.map((r) => r.result))}`)
  assert.equal(results[0].result, 'cevap1')
  assert.equal(results[1].result, 'yeni cevap')
})

// ---------------------------------------------------------------------------------------------
// A24: ChatGPT / Copilot subscription auth
// ---------------------------------------------------------------------------------------------

function tokenFetch(o: { delayMs?: number; onBody?: (b: any) => void } = {}) {
  let n = 0
  const impl = (async (_url: any, init: any) => {
    const body = typeof init?.body === 'string' && init.body.startsWith('{') ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(String(init?.body ?? '')))
    o.onBody?.(body)
    n++
    const i = n
    // Like real fetch: an aborted signal rejects the request (the token is then lost if the server already rotated it).
    const signal: AbortSignal | undefined = init?.signal
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(resolve, o.delayMs ?? 0)
      signal?.addEventListener('abort', () => {
        clearTimeout(t)
        reject(new DOMException('aborted', 'AbortError'))
      }, { once: true })
    })
    return new Response(JSON.stringify({ access_token: `ACCESS-NEW-${i}`, refresh_token: `REFRESH-NEW-${i}`, expires_in: 3600 }), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { impl, count: () => n }
}

test('A24(3a): two ChatGptAuth instances on one secrets file share one refresh', async () => {
  const dir = tmp('cg')
  const file = path.join(dir, 'subscriptions.json')
  new SecretsStore(file).set('chatgpt', { access: 'OLD', refresh: 'R0', expires: Date.now() - 1000 })
  const bodies: any[] = []
  const f = tokenFetch({ delayMs: 80, onBody: (b) => bodies.push(b) })
  const a = new ChatGptAuth({ store: new SecretsStore(file), fetchImpl: f.impl })
  const b = new ChatGptAuth({ store: new SecretsStore(file), fetchImpl: f.impl })
  const [ta, tb] = await Promise.all([a.accessToken(), b.accessToken()])
  assert.equal(f.count(), 1, `refresh token R0 sent ${f.count()} times`)
  assert.equal(ta, tb)
})

test('A24(3b): aborting one waiter does not fail the shared refresh; the new token is saved', async () => {
  const dir = tmp('cg')
  const file = path.join(dir, 'subscriptions.json')
  new SecretsStore(file).set('chatgpt', { access: 'OLD', refresh: 'R0', expires: Date.now() - 1000 })
  const f = tokenFetch({ delayMs: 120 })
  const a = new ChatGptAuth({ store: new SecretsStore(file), fetchImpl: f.impl })
  const b = new ChatGptAuth({ store: new SecretsStore(file), fetchImpl: f.impl })
  const ac = new AbortController()
  const pa = a.accessToken(ac.signal)
  const pb = b.accessToken()
  setTimeout(() => ac.abort(), 20)
  await assert.rejects(pa)
  assert.match(await pb, /^ACCESS-NEW-/)
  // single aborted caller: the refresh still completes and its rotated refresh token is stored
  new SecretsStore(file).set('chatgpt', { access: 'OLD2', refresh: 'R1', expires: Date.now() - 1000 })
  const ac2 = new AbortController()
  const p2 = a.accessToken(ac2.signal)
  setTimeout(() => ac2.abort(), 20)
  await assert.rejects(p2)
  await sleep(300)
  assert.match(new SecretsStore(file).get<any>('chatgpt').refresh, /^REFRESH-NEW-/)
})

test('A24(1): OAuth client ids can be overridden from the environment', async () => {
  const dir = tmp('cg')
  const file = path.join(dir, 'subscriptions.json')
  new SecretsStore(file).set('chatgpt', { access: 'OLD', refresh: 'R0', expires: Date.now() - 1000 })
  const bodies: any[] = []
  const f = tokenFetch({ onBody: (b) => bodies.push(b) })
  const auth = chatGptAuthFor({}, { secretsFile: file, fetchImpl: f.impl, env: { MCMATE_CHATGPT_CLIENT_ID: 'app_override' } })
  await auth.accessToken()
  assert.equal(bodies[0].client_id, 'app_override')
  const cp = copilotAuthFor({}, { secretsFile: file, env: { MCMATE_COPILOT_CLIENT_ID: 'Iv1.override' } })
  assert.equal((cp as any).clientId, 'Iv1.override')
})

test('A24(2): secrets file is readable only by the current user on Windows', { skip: process.platform !== 'win32' }, () => {
  const dir = tmp('acl')
  const file = path.join(dir, 'subscriptions.json')
  new SecretsStore(file).set('x', { a: 1 })
  const out = spawnSync('icacls', [file], { encoding: 'utf8' }).stdout
  assert.ok(!/BUILTIN\\Users|Everyone|Authenticated Users|NT AUTHORITY\\Authenticated/i.test(out), out)
})

test('A43(4): a forged callback with a wrong state does not cancel the ChatGPT login', async () => {
  const dir = tmp('cg')
  const file = path.join(dir, 'subscriptions.json')
  const f = tokenFetch()
  const auth = new ChatGptAuth({ store: new SecretsStore(file), fetchImpl: f.impl })
  const creds = await auth.login({
    port: 0,
    timeoutMs: 10_000,
    openUrl: async (u) => {
      const url = new URL(u)
      const redirect = url.searchParams.get('redirect_uri')!
      const state = url.searchParams.get('state')!
      const local = redirect.replace('localhost', '127.0.0.1')
      setTimeout(async () => {
        const bad = await fetch(`${local}?state=forged&code=evil`)
        assert.equal(bad.status, 400)
        await fetch(`${local}?state=${encodeURIComponent(state)}&code=good`)
      }, 10)
    },
  })
  assert.match(creds.access, /^ACCESS-NEW-/)
})

// ---------------------------------------------------------------------------------------------
// A43: Gemini schema, usage parsing, MCP gateway
// ---------------------------------------------------------------------------------------------

test('A43(1): Gemini schema resolves $ref inside a nullable anyOf', () => {
  const s = sanitizeSchema(
    { type: 'object', properties: { target: { anyOf: [{ $ref: '#/$defs/Pos' }, { type: 'null' }] } }, $defs: { Pos: { type: 'object', properties: { x: { type: 'number' }, y: { type: 'number' } } } } },
    'gemini',
  ) as any
  assert.equal(s.properties.target.type, 'object')
  assert.ok(s.properties.target.properties?.x, JSON.stringify(s.properties.target))
  assert.equal(s.properties.target.nullable, true)
})

test('A43(2): usage parsing: Anthropic-style input_tokens are not reduced by cache reads; DeepSeek cache hits counted', () => {
  assert.deepEqual(parseUsage({ input_tokens: 200, cache_read_input_tokens: 800, output_tokens: 5 }).usage, { input: 200, output: 5, cacheRead: 800, cacheWrite: 0 })
  assert.deepEqual(parseUsage({ prompt_tokens: 1000, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200, completion_tokens: 3 }).usage, { input: 200, output: 3, cacheRead: 800, cacheWrite: 0 })
  assert.deepEqual(parseUsage({ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 600 }, completion_tokens: 3 }).usage, { input: 400, output: 3, cacheRead: 600, cacheWrite: 0 })
})

test('A43(3): MCP gateway lists every tool page and survives a throwing guard', async () => {
  const srv = new Server({ name: 'up', version: '1.0.0' }, { capabilities: { tools: {} } })
  srv.setRequestHandler(ListToolsRequestSchema, async (rq) => {
    const cursor = (rq.params as any)?.cursor
    if (!cursor) return { tools: [{ name: 'a', inputSchema: { type: 'object' } }], nextCursor: 'p2' }
    return { tools: [{ name: 'b', inputSchema: { type: 'object' } }] }
  })
  srv.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'ran' }] }))
  let beforeThrows = false
  const gw = new McpGateway({
    upstreams: { up: { type: 'in-process', instance: srv as any } },
    guard: {
      before: async (_n, input) => {
        if (beforeThrows) throw new Error('guard broke')
        return { allow: true, input }
      },
      after: async () => {
        throw new Error('after broke')
      },
    },
  })
  await gw.start()
  try {
    assert.deepEqual(gw.toolNames().sort(), ['mcp__up__a', 'mcp__up__b'])
    const r = await gw.callTool('up', 'a', {})
    assert.equal((r.content[0] as any).text, 'ran', 'after() failure keeps the tool result')
    beforeThrows = true
    const d = await gw.callTool('up', 'a', {})
    assert.equal(d.isError, true, 'before() failure denies the call')
  } finally {
    await gw.close()
  }
})

// keep imports used on every platform
void http
void spawn
