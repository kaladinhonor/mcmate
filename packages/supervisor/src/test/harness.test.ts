// Task 15 EK 1: harness driver player mode (OpenCode serve, Codex app-server). Fake harness processes only:
// no network, no model, no Minecraft. The fakes call our MCP tools through the real loopback gateway.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSdkMcpServer, query, tool, type Options, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { buildOpenCodeConfig, OpenCodeDriver, OpenCodeEventMapper, OpenCodeProvider } from '../provider/harness/opencode.js'
import { CodexDriver, CodexEventMapper, CodexProvider, codexConfigArgs } from '../provider/harness/codex.js'
import { McpGateway } from '../provider/harness/mcp-gateway.js'
import { harnessQuery, TurnAccounting } from '../provider/harness/query-adapter.js'
import { isHarnessAdapter, playerQuery } from '../provider/harness/index.js'
import { classifyHarnessError, splitModel } from '../provider/harness/driver.js'
import { playerRoleProblem, resolveRoles } from '../provider/roles.js'
import { createProviderRegistry } from '../provider/builtin.js'
import { parseSettings, defaultSettings } from '../settings/schema.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FIX = path.resolve(HERE, '../../src/test/fixtures')
const FAKE_OC = path.join(FIX, 'fake-opencode.mjs')
const FAKE_CODEX = path.join(FIX, 'fake-codex-app-server.mjs')
const FAKE_MCP = path.join(FIX, 'fake-mcp-server.mjs')

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), `mcmate-g15-${prefix}-`))
}

/** Streaming input like supervisor's eventStream. */
class Input implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = []
  private waiter: (() => void) | undefined
  private done = false
  push(text: string, shouldQuery = true): void {
    this.items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, shouldQuery, priority: 'next' } as SDKUserMessage)
    this.waiter?.()
  }
  end(): void {
    this.done = true
    this.waiter?.()
  }
  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (true) {
      const m = this.items.shift()
      if (m) {
        yield m
        continue
      }
      if (this.done) return
      await new Promise<void>((r) => (this.waiter = r))
      this.waiter = undefined
    }
  }
}

/** Collects messages; waitFor(pred) resolves when a matching message arrives. */
function collector(q: AsyncIterable<SDKMessage>) {
  const msgs: SDKMessage[] = []
  const waiters: { pred: (m: SDKMessage) => boolean; r: (m: SDKMessage) => void }[] = []
  let error: unknown
  const done = (async () => {
    try {
      for await (const m of q) {
        msgs.push(m)
        for (const w of [...waiters]) if (w.pred(m)) waiters.splice(waiters.indexOf(w), 1), w.r(m)
      }
    } catch (e) {
      error = e
    }
  })()
  return {
    msgs,
    done,
    get error() {
      return error
    },
    waitFor(pred: (m: any) => boolean, ms = 15_000): Promise<any> {
      const found = msgs.find(pred)
      if (found) return Promise.resolve(found)
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`timeout waiting; got ${msgs.map((m: any) => m.type + ':' + (m.subtype ?? '')).join(',')}`)), ms)
        waiters.push({ pred, r: (m) => (clearTimeout(t), resolve(m)) })
      })
    },
  }
}

function playerOptions(extra: Partial<Options> = {}, calls: string[] = []): Options {
  const bot = createSdkMcpServer({
    name: 'bot',
    version: '1.0.0',
    tools: [tool('say', 'Say something', { text: z.string() }, async (a) => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true, said: a.text }) }] }))],
  })
  return {
    model: 'opencode/fake',
    effort: 'high',
    systemPrompt: { type: 'custom', prompt: 'You are the test player.' } as any,
    mcpServers: { fake: { type: 'stdio', command: process.execPath, args: [FAKE_MCP] }, bot },
    allowedTools: ['mcp__fake__echo', 'mcp__bot__say'],
    disallowedTools: ['Bash'],
    canUseTool: async (name: string, input: Record<string, unknown>) => {
      calls.push(`canUseTool:${name}`)
      if (name === 'mcp__fake__add') return { behavior: 'allow', updatedInput: { ...input, b: 40 } }
      return { behavior: 'deny', message: `denied ${name}` }
    },
    hooks: {
      PreToolUse: [
        {
          hooks: [
            async (input: any) => {
              calls.push(`pre:${input.tool_name}`)
              if (input.tool_name === 'mcp__fake__echo' && input.tool_input.text === 'rewrite')
                return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'allow', updatedInput: { text: 'rewritten' } } }
              return {}
            },
          ],
        },
      ],
      PostToolUse: [{ hooks: [async (input: any) => (calls.push(`post:${input.tool_name}:${input.tool_use_id}`), { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: '[supervisor] extra context' } })] }],
      SessionStart: [{ hooks: [async (input: any) => (calls.push(`session:${input.source}`), input.source === 'compact' ? { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'COMPACT SUMMARY' } } : {})] }],
      PreCompact: [{ hooks: [async (input: any) => (calls.push(`precompact:${input.trigger}`), {})] }],
    } as any,
    ...extra,
  }
}

test('harness: pure helpers (config, names, classification)', () => {
  const c = buildOpenCodeConfig({ mcp: { minecraft: { url: 'http://127.0.0.1:1/mcp/minecraft', bearer: 'SECRETKEY', timeoutMs: 130000 } }, playerPromptFile: 'C:\\x\\p.md' }) as any
  assert.equal(c.mcp.minecraft.type, 'remote')
  assert.equal(c.mcp.minecraft.oauth, false)
  assert.equal(c.mcp.minecraft.timeout, 130000)
  assert.ok(!JSON.stringify(c).includes('SECRETKEY'), 'gateway key must not be written into the config file')
  assert.match(c.mcp.minecraft.headers.Authorization, /^Bearer \{env:MCMATE_HARNESS_MCP_TOKEN\}$/)
  const ag = c.agent['mcmate-player']
  assert.deepEqual(ag.tools, { '*': false, 'minecraft_*': true })
  assert.deepEqual(ag.permission, { '*': 'deny', 'minecraft_*': 'allow' })
  assert.equal(ag.prompt, '{file:C:/x/p.md}')
  assert.deepEqual(c.agent['mcmate-advisor'].tools, { '*': false })
  assert.deepEqual(c.instructions, [])

  assert.deepEqual(splitModel('opencode/deepseek/v4'), { providerID: 'opencode', modelID: 'deepseek/v4' })
  assert.throws(() => splitModel('big-pickle'))
  assert.equal(classifyHarnessError('Free usage exceeded, subscribe to Go'), 'rate_limit')
  assert.equal(classifyHarnessError('401 Unauthorized'), 'auth')
  assert.deepEqual(codexConfigArgs({ minecraft: { url: 'http://127.0.0.1:5/mcp/minecraft', bearer: 'K', timeoutMs: 130000 } }), [
    '-c',
    'mcp_servers.minecraft.url=http://127.0.0.1:5/mcp/minecraft',
    '-c',
    'mcp_servers.minecraft.bearer_token_env_var=MCMATE_HARNESS_MCP_TOKEN',
    '-c',
    'mcp_servers.minecraft.tool_timeout_sec=130',
  ])
  assert.ok(isHarnessAdapter('opencode-serve') && isHarnessAdapter('codex-app-server') && !isHarnessAdapter('claude-agent'))
})

test('harness: OpenCode event mapper (tool names, usage, retry, idle)', () => {
  const m = new OpenCodeEventMapper('ses_1', ['minecraft', 'bot'])
  assert.deepEqual(m.map({ type: 'message.part.updated', properties: { sessionID: 'ses_2', part: {} } }), [])
  assert.deepEqual(m.map({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'busy' } } }), [])
  const t = m.map({ type: 'message.part.updated', properties: { sessionID: 'ses_1', part: { type: 'tool', callID: 'c1', messageID: 'm1', tool: 'minecraft_run_skill', state: { status: 'running', input: { skillId: 'x' } } } } })
  assert.equal(t[0]!.type, 'assistant')
  assert.equal((t[0] as any).toolCalls[0].name, 'mcp__minecraft__run_skill')
  // same call again (completed): no duplicate tool_use
  assert.deepEqual(m.map({ type: 'message.part.updated', properties: { sessionID: 'ses_1', part: { type: 'tool', callID: 'c1', messageID: 'm1', tool: 'minecraft_run_skill', state: { status: 'completed', input: {} } } } }), [])
  m.map({ type: 'message.part.updated', properties: { sessionID: 'ses_1', part: { type: 'text', id: 'p1', messageID: 'm1', text: 'hello' } } })
  const done = m.map({ type: 'message.updated', properties: { sessionID: 'ses_1', info: { id: 'm1', role: 'assistant', providerID: 'opencode', modelID: 'x', cost: 0.25, tokens: { input: 10, output: 2, reasoning: 3, cache: { read: 4, write: 1 } }, time: { created: 1, completed: 2 } } } })
  assert.deepEqual(done[0], { type: 'assistant', messageId: 'm1', model: 'opencode/x', text: ['hello'], toolCalls: [] })
  assert.deepEqual(done[1], { type: 'usage', messageId: 'm1', model: 'opencode/x', usage: { input: 10, output: 5, cacheRead: 4, cacheWrite: 1 }, costUsd: 0.25 })
  const r = m.map({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'retry', attempt: 1, message: 'Free usage exceeded', action: { reason: 'free_tier_limit' }, next: Date.now() + 60_000 } } })
  assert.equal(r[0]!.type, 'retry')
  assert.equal((r[0] as any).kind, 'rate_limit')
  assert.deepEqual(m.map({ type: 'session.status', properties: { sessionID: 'ses_1', status: { type: 'idle' } } }), [{ type: 'idle' }])
  // session.idle right after: no second idle
  assert.deepEqual(m.map({ type: 'session.idle', properties: { sessionID: 'ses_1' } }), [])
  assert.deepEqual(m.map({ type: 'session.compacted', properties: { sessionID: 'ses_1' } }), [{ type: 'compacted' }])
})

test('harness: Codex event mapper (usage deltas from totals, tool items, interrupted turn)', () => {
  const m = new CodexEventMapper('thr_1', 'gpt-x')
  m.map('turn/started', { threadId: 'thr_1', turn: { id: 't1' } })
  assert.equal(m.activeTurn, 't1')
  const tc = m.map('item/started', { threadId: 'thr_1', item: { type: 'mcpToolCall', id: 'i1', server: 'minecraft', tool: 'query_state', arguments: { a: 1 } } })
  assert.equal((tc[0] as any).toolCalls[0].name, 'mcp__minecraft__query_state')
  assert.deepEqual(m.map('item/completed', { threadId: 'thr_1', item: { type: 'mcpToolCall', id: 'i1', server: 'minecraft', tool: 'query_state' } }), [])
  const u1 = m.map('thread/tokenUsage/updated', { threadId: 'thr_1', turnId: 't1', tokenUsage: { total: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 10 } } })
  assert.deepEqual((u1[0] as any).usage, { input: 60, output: 10, cacheRead: 40, cacheWrite: 0 })
  const u2 = m.map('thread/tokenUsage/updated', { threadId: 'thr_1', turnId: 't1', tokenUsage: { total: { inputTokens: 150, cachedInputTokens: 50, outputTokens: 12 } } })
  assert.deepEqual((u2[0] as any).usage, { input: 40, output: 2, cacheRead: 10, cacheWrite: 0 })
  const end = m.map('turn/completed', { threadId: 'thr_1', turn: { id: 't1', status: 'interrupted' } })
  assert.deepEqual(end, [{ type: 'error', message: 'interrupted', kind: 'aborted' }, { type: 'idle' }])
  assert.equal(m.activeTurn, undefined)
})

test('harness: TurnAccounting → SDK result (per-turn usage, cumulative cost/modelUsage)', () => {
  const a = new TurnAccounting()
  a.begin(1000)
  a.step({ type: 'assistant', messageId: 'm1', model: 'p/m', text: ['hi'], toolCalls: [] })
  a.addUsage({ type: 'usage', messageId: 'm1', model: 'p/m', usage: { input: 10, output: 2, cacheRead: 1, cacheWrite: 0 }, costUsd: 0.5 })
  const r1 = a.finish('S', 1500) as any
  assert.equal(r1.subtype, 'success')
  assert.equal(r1.num_turns, 1)
  assert.equal(r1.duration_ms, 500)
  assert.equal(r1.total_cost_usd, 0.5)
  assert.deepEqual(r1.usage, { input_tokens: 10, output_tokens: 2, cache_read_input_tokens: 1, cache_creation_input_tokens: 0 })
  a.addUsage({ type: 'usage', messageId: 'm2', model: 'p/m', usage: { input: 5, output: 1, cacheRead: 0, cacheWrite: 0 }, costUsd: 0.25 })
  a.error('rate limit: boom')
  const r2 = a.finish('S') as any
  assert.equal(r2.is_error, true)
  assert.deepEqual(r2.errors, ['rate limit: boom'])
  assert.equal(r2.total_cost_usd, 0.75, 'cumulative like the SDK')
  assert.equal(r2.modelUsage['p/m'].inputTokens, 15)
  assert.deepEqual(r2.usage.input_tokens, 5, 'usage is per turn')
})

test('harness: MCP gateway auth, guard and in-process upstream', async () => {
  const bot = createSdkMcpServer({ name: 'bot', version: '1.0.0', tools: [tool('say', 'say', { text: z.string() }, async (a) => ({ content: [{ type: 'text', text: `said ${a.text}` }] }))] })
  const seen: string[] = []
  const gw = new McpGateway({
    upstreams: { bot: { type: 'in-process', instance: (bot as any).instance } },
    guard: {
      async before(name, input) {
        seen.push(name)
        return input.text === 'no' ? { allow: false, reason: 'nope' } : { allow: true, input: { text: String(input.text).toUpperCase() } }
      },
      async after() {
        return { appendContext: 'ctx' }
      },
    },
  })
  await gw.start()
  try {
    assert.deepEqual(gw.toolNames(), ['mcp__bot__say'])
    assert.deepEqual(gw.status(), [{ name: 'bot', status: 'connected' }])
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    const h = { 'content-type': 'application/json', accept: 'application/json, text/event-stream' }
    assert.equal((await fetch(gw.url('bot'), { method: 'POST', headers: h, body })).status, 401)
    assert.equal((await fetch(gw.url('bot'), { method: 'POST', headers: { ...h, authorization: 'Bearer wrong' }, body })).status, 401)
    const ok = await fetch(gw.url('bot'), { method: 'POST', headers: { ...h, authorization: `Bearer ${gw.key}` }, body })
    assert.equal(ok.status, 200)
    assert.match(await ok.text(), /"say"/)
    assert.equal((await fetch(gw.url('nope'), { method: 'POST', headers: { ...h, authorization: `Bearer ${gw.key}` }, body })).status, 404)
    const r = await gw.callTool('bot', 'say', { text: 'hi' })
    assert.deepEqual(r.content, [{ type: 'text', text: 'said HI' }, { type: 'text', text: 'ctx' }])
    const d = await gw.callTool('bot', 'say', { text: 'no' })
    assert.equal(d.isError, true)
    assert.deepEqual(d.content, [{ type: 'text', text: 'nope' }])
    await gw.reconnect('bot')
    assert.equal((await gw.callTool('bot', 'say', { text: 'again' })).content.length, 2)
  } finally {
    await gw.close()
  }
})

test('harness: OpenCode player end-to-end through the fake server (tools, guard, usage, interrupt, compact)', { timeout: 60_000 }, async () => {
  const logFile = path.join(tmp('oclog'), 'fake.log')
  process.env.FAKE_OPENCODE_LOG = logFile
  const calls: string[] = []
  const input = new Input()
  const opts = playerOptions({ env: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: '1000' } }, calls)
  const runtime = tmp('ocrt')
  const q = harnessQuery({ prompt: input, options: opts }, { driver: new OpenCodeDriver({ command: process.execPath, prefixArgs: [FAKE_OC] }), runtimeDir: () => runtime })
  const c = collector(q)
  try {
    const init = await c.waitFor((m) => m.type === 'system' && m.subtype === 'init')
    assert.ok(init.session_id.startsWith('ses_'))
    assert.ok(init.tools.includes('mcp__fake__echo') && init.tools.includes('mcp__bot__say'), init.tools.join(','))
    assert.deepEqual(init.mcp_servers, [{ name: 'fake', status: 'connected' }, { name: 'bot', status: 'connected' }])
    assert.equal(init.claude_code_version, 'harness:opencode')
    assert.equal(init.model, 'opencode/fake')
    assert.ok(calls.includes('session:startup'))
    assert.ok(fs.existsSync(path.join(runtime, 'player-prompt.md')))
    assert.equal(fs.readFileSync(path.join(runtime, 'player-prompt.md'), 'utf8'), 'You are the test player.')

    // 1) allowed tool with PreToolUse input rewrite + PostToolUse context
    input.push('CALL fake_echo {"text":"rewrite"}')
    const r1 = await c.waitFor((m) => m.type === 'result')
    const tu = c.msgs.find((m: any) => m.type === 'assistant' && m.message.content.some((b: any) => b.type === 'tool_use')) as any
    const block = tu.message.content.find((b: any) => b.type === 'tool_use')
    assert.equal(block.name, 'mcp__fake__echo')
    assert.match(r1.result, /done: .*rewritten.*\[supervisor\] extra context/s)
    assert.equal(r1.subtype, 'success')
    assert.equal(r1.num_turns, 2)
    assert.deepEqual(r1.usage, { input_tokens: 300, output_tokens: 35, cache_read_input_tokens: 50, cache_creation_input_tokens: 10 })
    assert.equal(r1.total_cost_usd, 0.003)
    assert.ok(r1.modelUsage['opencode/fake'])
    assert.ok(calls.includes('pre:mcp__fake__echo'))
    assert.ok(!calls.includes('canUseTool:mcp__fake__echo'), 'hook allow / allowedTools skip canUseTool')
    assert.ok(calls.some((s) => s.startsWith(`post:mcp__fake__echo:${block.id}`)), 'PostToolUse gets the harness call id: ' + calls.join(','))

    // 3) tool outside allowedTools → canUseTool (allow with updatedInput)
    input.push('CALL fake_add {"a":2}')
    const r2 = await c.waitFor((m) => m.type === 'result' && m !== r1)
    assert.match(r2.result, /42/)
    assert.ok(calls.includes('canUseTool:mcp__fake__add'))
    assert.equal(r2.total_cost_usd, 0.006, 'cumulative')
    // 4) denied tool
    input.push('CALL fake_hidden {}')
    const r3 = await c.waitFor((m) => m.type === 'result' && m !== r1 && m !== r2)
    assert.match(r3.result, /denied mcp__fake__hidden.*isError/s)
    // 5) in-process bot tool (memory/notes path) through the gateway
    input.push('CALL bot_say {"text":"merhaba"}')
    const r4 = await c.waitFor((m) => m.type === 'result' && ![r1, r2, r3].includes(m))
    assert.match(r4.result, /"said":"merhaba"/)
    // 6) context without a turn (shouldQuery false)
    input.push('[context only]', false)
    // 7) interrupt ("dur")
    input.push('SLOW')
    await new Promise((r) => setTimeout(r, 300))
    await q.interrupt()
    const r5 = await c.waitFor((m) => m.type === 'result' && ![r1, r2, r3, r4].includes(m))
    assert.equal(r5.is_error, false, 'interrupt is not a failure (gate must not back off)')
    assert.equal(r5.result, '[interrupted]')
    // 8) explicit compaction: a reply whose context exceeds the window
    input.push('CALL fake_echo {"text":"big"}')
    await c.waitFor((m) => m.type === 'system' && m.subtype === 'compact_boundary')
    assert.ok(calls.includes('precompact:auto'))
    assert.ok(calls.includes('session:compact'))
    // 9) failure surfaces as an error result
    await new Promise((r) => setTimeout(r, 200))
    input.push('FAIL')
    const r6 = await c.waitFor((m) => m.type === 'result' && m.is_error)
    assert.deepEqual(r6.errors, ['upstream exploded'])
    // 10) free-tier retry → api_retry (rate_limit) + turn stopped with a quota error
    input.push('RETRY')
    const retry = await c.waitFor((m) => m.type === 'system' && m.subtype === 'api_retry')
    assert.equal(retry.error, 'rate_limit')
    const r7 = await c.waitFor((m) => m.type === 'result' && m.is_error && m !== r6)
    assert.match(r7.errors[0], /rate limit/i)
    const st = await q.mcpServerStatus()
    assert.equal(st.length, 2)
    await q.reconnectMcpServer('fake')
  } finally {
    input.end()
    q.close()
    await c.done
    delete process.env.FAKE_OPENCODE_LOG
  }
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const start = lines.find((l) => l.t === 'start')
  assert.deepEqual(start.cfgAgent, ['mcmate-player', 'mcmate-advisor'])
  assert.equal(start.claudeOff, '1')
  assert.equal(start.promptHasFile, true)
  const prompts = lines.filter((l) => l.t === 'prompt_async')
  assert.ok(prompts.every((p) => p.body.agent === 'mcmate-player' && p.body.model.providerID === 'opencode' && p.body.model.modelID === 'fake'))
  assert.equal(prompts[0].body.variant, 'high', 'effort → model variant when the model has it')
  assert.ok(prompts.some((p) => p.body.noReply === true && p.body.parts[0].text === '[context only]'))
  assert.ok(prompts.some((p) => p.body.noReply === true && p.body.parts[0].text === 'COMPACT SUMMARY'), 'SessionStart(compact) context is sent after compaction')
  assert.ok(lines.some((l) => l.t === 'abort'))
  assert.ok(lines.some((l) => l.t === 'summarize' && l.body.modelID === 'fake'))
  assert.ok(!fs.existsSync(runtime), 'runtime dir removed on close')
})

test('harness: OpenCode resume keeps the session; unknown session starts a new one', { timeout: 30_000 }, async () => {
  const driver = new OpenCodeDriver({ command: process.execPath, prefixArgs: [FAKE_OC] })
  const s = await driver.start({ model: 'opencode/fake', systemPrompt: 'x', mcp: {}, cwd: tmp('ocres'), resume: 'ses_unknown' })
  try {
    assert.equal(s.resumed, false)
    assert.notEqual(s.sessionId, 'ses_unknown')
  } finally {
    await s.close()
  }
})

test('harness: OpenCode advisor complete() (tool-less, usage + cost)', { timeout: 30_000 }, async () => {
  const p = new OpenCodeProvider({ id: 'oc', kind: 'custom', adapter: 'opencode-serve' })
  p.testOptions = { command: process.execPath, prefixArgs: [FAKE_OC] }
  try {
    const r = await p.complete({ system: 'SYS', prompt: 'plan please', model: 'opencode/fake', effort: 'high', signal: new AbortController().signal })
    assert.equal(r.text, 'advice for: plan please | system: SYS')
    assert.deepEqual(r.end.usage, { input: 40, output: 10, cacheRead: 0, cacheWrite: 0 })
    assert.equal(r.end.costUsd, 0.0005)
    assert.equal(r.end.costSource, 'provider')
    const models = await p.listModels()
    assert.equal(models[0]!.id, 'opencode/fake')
    await assert.rejects(p.complete({ system: 's', prompt: 'p', model: 'opencode/fake', signal: new AbortController().signal, tools: { web: true, maxTurns: 2 } }))
  } finally {
    await p.close()
  }
})

test('harness: Codex player end-to-end through the fake app-server (tools, steer, approvals, interrupt, compact)', { timeout: 60_000 }, async () => {
  const logFile = path.join(tmp('cxlog'), 'fake.log')
  process.env.FAKE_CODEX_LOG = logFile
  const calls: string[] = []
  const input = new Input()
  const opts = playerOptions({ model: 'gpt-fake' }, calls)
  const q = harnessQuery({ prompt: input, options: opts }, { driver: new CodexDriver({ command: process.execPath, prefixArgs: [FAKE_CODEX] }), runtimeDir: () => tmp('cxrt') })
  const c = collector(q)
  try {
    const init = await c.waitFor((m) => m.type === 'system' && m.subtype === 'init')
    assert.ok(init.session_id.startsWith('thr_'))
    assert.equal(init.claude_code_version, 'harness:codex')
    input.push('context first', false)
    input.push('CALL fake echo {"text":"hey"}')
    const r1 = await c.waitFor((m) => m.type === 'result')
    assert.match(r1.result, /done: echo: hey.*extra context/s)
    assert.deepEqual(r1.usage, { input_tokens: 150, output_tokens: 20, cache_read_input_tokens: 120, cache_creation_input_tokens: 0 })
    assert.equal(r1.total_cost_usd, 0, 'subscription harness: cost unknown → 0 (call limits still apply)')
    const tu = c.msgs.find((m: any) => m.type === 'assistant' && m.message.content.some((b: any) => b.type === 'tool_use')) as any
    assert.equal(tu.message.content[0].name, 'mcp__fake__echo')
    input.push('APPROVE')
    const r2 = await c.waitFor((m) => m.type === 'result' && m !== r1)
    assert.equal(r2.result, 'approval: decline')
    input.push('SLOW')
    await new Promise((r) => setTimeout(r, 300))
    input.push('steer me') // goes to turn/steer while SLOW runs
    await new Promise((r) => setTimeout(r, 300))
    await q.interrupt()
    const r3 = await c.waitFor((m) => m.type === 'result' && m !== r1 && m !== r2)
    assert.equal(r3.result, '[interrupted]')
  } finally {
    input.end()
    q.close()
    await c.done
    delete process.env.FAKE_CODEX_LOG
  }
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.ok(!lines.some((l) => l.t === 'jsonrpc_field_present'))
  assert.equal(lines.find((l) => l.t === 'start').hasToken, true)
  const ts = lines.find((l) => l.method === 'thread/start')
  assert.equal(ts.params.approvalPolicy, 'never')
  assert.equal(ts.params.sandbox, 'read-only')
  assert.equal(ts.params.baseInstructions, 'You are the test player.')
  const first = lines.find((l) => l.method === 'turn/start')
  assert.deepEqual(first.params.input.map((x: any) => x.text), ['context first', 'CALL fake echo {"text":"hey"}'], 'reply=false context travels with the next turn')
  assert.equal(first.params.effort, 'high')
  assert.ok(lines.some((l) => l.method === 'turn/steer' && l.params.input[0].text === 'steer me'))
  assert.ok(lines.some((l) => l.method === 'turn/interrupt'))
})

test('harness: Codex advisor complete() and compact', { timeout: 30_000 }, async () => {
  const p = new CodexProvider({ id: 'cx', kind: 'openai', adapter: 'codex-app-server' })
  p.testOptions = { command: process.execPath, prefixArgs: [FAKE_CODEX] }
  const r = await p.complete({ system: 'SYS', prompt: 'hello', model: 'gpt-fake', signal: new AbortController().signal })
  assert.equal(r.text, 'echo: hello')
  assert.deepEqual(r.end.usage, { input: 50, output: 5, cacheRead: 0, cacheWrite: 0 })
  assert.equal(r.end.costSource, 'unknown')
  const s = await new CodexDriver({ command: process.execPath, prefixArgs: [FAKE_CODEX] }).start({ model: 'gpt-fake', systemPrompt: 'x', mcp: {}, cwd: tmp('cxc') })
  try {
    const it = s.events()[Symbol.asyncIterator]()
    await s.compact()
    assert.deepEqual((await it.next()).value, { type: 'compacted' })
  } finally {
    await s.close()
  }
})

test('harness: settings, registry, player role guard and player query selection', () => {
  const providers = {
    oc: { kind: 'custom' as const, adapter: 'opencode-serve' as const, harness: { command: 'opencode' } },
    cx: { kind: 'openai' as const, adapter: 'codex-app-server' as const },
    an: { kind: 'anthropic' as const, adapter: 'claude-agent' as const, auth: 'api-key' as const, apiKeyEnv: 'ANTHROPIC_API_KEY' },
  }
  const s = parseSettings({ ...defaultSettings(), providers, roles: { player: { provider: 'oc', model: 'opencode/big-pickle', effort: 'medium' }, advisor: { provider: 'oc', model: 'opencode/big-pickle', effort: 'high' } } })
  assert.equal((s.providers as any).oc.harness.command, 'opencode')
  assert.throws(() => parseSettings({ ...defaultSettings(), providers: { oc: { kind: 'custom', adapter: 'opencode-serve', harness: { bogus: 1 } } } }))
  const reg = createProviderRegistry()
  assert.ok(reg.get('opencode-serve') && reg.get('codex-app-server'))
  assert.equal(reg.get('opencode-serve')!.manifest.stability, 'experimental')
  assert.equal(playerRoleProblem(resolveRoles({ roles: { player: { provider: 'oc', model: 'opencode/big-pickle' } }, providers })), null)
  assert.equal(playerRoleProblem(resolveRoles({ roles: { player: { provider: 'cx', model: 'gpt-5' } }, providers })), null)
  assert.match(playerRoleProblem(resolveRoles({ roles: { player: { provider: 'oc', model: 'auto' } }, providers })) ?? '', /concrete model/)
  assert.equal(playerQuery({ roles: { player: { provider: 'an', model: 'claude-x' } }, providers }), query)
  assert.equal(playerQuery({}), query)
  assert.notEqual(playerQuery({ roles: { player: { provider: 'oc', model: 'opencode/x' } }, providers }), query)
})
