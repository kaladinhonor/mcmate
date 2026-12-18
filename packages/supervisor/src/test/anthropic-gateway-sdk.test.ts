// Görev 15 contract test: the REAL Claude Agent SDK query() (bundled Claude Code CLI) against the translation gateway,
// with a fake OpenAI-compatible server as the upstream model. Scripted: the model calls an in-process SDK MCP tool,
// then answers with text. Proves: the CLI sends Messages requests to ANTHROPIC_BASE_URL with our ANTHROPIC_AUTH_TOKEN
// (not the machine's Claude login), tool_use → MCP tool → tool_result round trip, and the usage ledger.
// Run this after every @anthropic-ai/claude-agent-sdk pin bump (docs/providers.md "Agent SDK version").
// Skips: MCMATE_SKIP_SDK_IT=1, or when the platform CLI binary of the SDK is not installed.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSdkMcpServer, query, tool, type SDKMessage } from '@anthropic-ai/claude-agent-sdk'
import { z } from 'zod'
import { buildChildEnv } from '../env.js'
import { startPlayerGateway } from '../provider/player-gateway.js'
import { FakeOpenAiServer, type RecordedRequest } from './fixtures/fake-openai-server.js'
import { removeTempDir, sdkCliSkipReason, sdkTempDir } from './fixtures/sdk-cli.js'

const skip = sdkCliSkipReason()

test('real Agent SDK player loop through the gateway: MCP tool call round trip, our token, usage ledger', { skip: skip ?? false, timeout: 180_000 }, async (t) => {
  const fake = await new FakeOpenAiServer().start()
  const hasToolResult = (r: RecordedRequest) => Array.isArray(r.body?.messages) && r.body.messages.some((m: any) => m.role === 'tool')
  const offersTool = (r: RecordedRequest) => Array.isArray(r.body?.tools) && r.body.tools.some((t: any) => /echo_coords/.test(t.function?.name ?? ''))
  let toolTurns = 0
  // Every request is answered from its content (the CLI may also send side requests such as a title or quota probe).
  const answer = (r: RecordedRequest) => {
    if (hasToolResult(r)) return { text: 'Done: the tool answered.', usage: { prompt_tokens: 200, completion_tokens: 6 } }
    if (offersTool(r) && toolTurns === 0) {
      toolTurns++
      return { toolCalls: [{ id: 'call_gw_1', name: r.body.tools.find((t: any) => /echo_coords/.test(t.function.name)).function.name, arguments: { x: 12, z: -7 } }], usage: { prompt_tokens: 150, completion_tokens: 12 } }
    }
    return { text: 'ok', usage: { prompt_tokens: 5, completion_tokens: 1 } }
  }
  for (let i = 0; i < 20; i++) fake.push(answer)

  // Isolated CLAUDE_CONFIG_DIR of the gateway player, in a temp folder (default: <install root>/.runtime/claude-config).
  const cfgDir = sdkTempDir('gw-cfg-')
  const pg = await startPlayerGateway(
    { roles: { player: { provider: 'local', model: 'fake-player-model' } }, providers: { local: { kind: 'custom', adapter: 'openai-compatible', baseUrl: fake.baseUrl } } },
    { MCMATE_CLAUDE_CONFIG_DIR: cfgDir },
  )
  const gw = pg.gateway!

  const calls: Array<{ x: number; z: number }> = []
  const server = createSdkMcpServer({
    name: 'gwtest',
    version: '1.0.0',
    tools: [
      tool('echo_coords', 'Echo the given coordinates back.', { x: z.number(), z: z.number() }, async (args) => {
        calls.push(args)
        return { content: [{ type: 'text', text: `coords ${args.x},${args.z}` }] }
      }),
    ],
  })
  const cwd = sdkTempDir('gw-sdk-')
  const stderr: string[] = []
  const messages: SDKMessage[] = []
  try {
    const q = query({
      prompt: 'Call echo_coords with x=12 z=-7, then say done.',
      options: {
        model: 'fake-player-model',
        cwd,
        settingSources: [],
        systemPrompt: 'You are a test agent.',
        tools: [],
        mcpServers: { gwtest: server },
        strictMcpConfig: true,
        allowedTools: ['mcp__gwtest__echo_coords'],
        permissionMode: 'default',
        maxTurns: 4,
        persistSession: false,
        // Same env path as the supervisor player: buildChildEnv strips inherited keys, the gateway env is added on top.
        env: buildChildEnv(process.env, pg.env),
        stderr: (s) => stderr.push(s),
        title: 'gateway contract test',
      },
    })
    for await (const m of q) messages.push(m)
  } finally {
    await pg.close()
    await fake.stop()
    removeTempDir(cwd)
    removeTempDir(cfgDir)
  }
  const result = messages.find((m) => m.type === 'result') as any
  const diag = () => `stderr: ${stderr.join('').slice(-1500)}\nresult: ${JSON.stringify(result)?.slice(0, 800)}`
  assert.ok(fake.requests.length >= 2, `upstream got ${fake.requests.length} requests\n${diag()}`)
  // The CLI talked to our gateway with OUR token: the gateway accepts only that exact token (constant-time compare);
  // no request was refused, and every model call was answered by the fake upstream (never api.anthropic.com).
  assert.equal(gw.rejected, 0, diag())
  assert.equal(gw.ledger.totals().errors, 0, diag())
  assert.equal(gw.ledger.totals().requests, fake.requests.length)
  // tool_use → in-process MCP tool → tool_result → final text
  assert.deepEqual(calls, [{ x: 12, z: -7 }], diag())
  const toolMsg = fake.requests.flatMap((r) => r.body.messages ?? []).find((m: any) => m.role === 'tool' && m.tool_call_id === 'call_gw_1')
  assert.ok(toolMsg, 'tool result was sent upstream')
  assert.match(String(toolMsg.content), /coords 12,-7/)
  assert.equal(result?.subtype, 'success', diag())
  assert.match(String(result?.result ?? ''), /Done: the tool answered/)
  // every upstream call used the configured player model
  assert.ok(fake.requests.every((r) => r.body.model === 'fake-player-model'))
  // usage ledger
  const totals = gw.ledger.totals()
  assert.ok(totals.requests >= 2)
  assert.ok(totals.usage.input >= 350 && totals.usage.output >= 18, JSON.stringify(totals.usage))
  t.diagnostic(`upstream requests: ${fake.requests.length} (with tools: ${fake.requests.filter(offersTool).length}), ledger: ${JSON.stringify(totals.usage)}`)
})
