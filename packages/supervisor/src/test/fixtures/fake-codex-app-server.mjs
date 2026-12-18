// Fake `codex app-server` (Task 15 harness tests; no network, no model). Usage:
//   node fake-codex-app-server.mjs [-c mcp_servers.<name>.url=<url> -c ...bearer_token_env_var=<ENV>]... app-server
// JSON-RPC over stdio, one JSON object per line, no "jsonrpc" field (as documented for codex app-server).
// Turn scripts (text of the last input item): "CALL <server> <tool> <json>", "SLOW" (until turn/interrupt),
// "APPROVE" (asks the client for a command approval first), anything else → agentMessage "echo: <text>".
import fs from 'node:fs'
import readline from 'node:readline'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const mcp = {}
const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++)
  if (argv[i] === '-c') {
    const m = /^mcp_servers\.(\w+)\.(\w+)=(.*)$/.exec(argv[++i])
    if (m) (mcp[m[1]] ??= {})[m[2]] = m[3]
  }
const log = (o) => fs.appendFileSync(process.env.FAKE_CODEX_LOG ?? (process.platform === 'win32' ? 'NUL' : '/dev/null'), JSON.stringify(o) + '\n')
log({ t: 'start', argv, hasToken: !!process.env.MCMATE_HARNESS_MCP_TOKEN })
const send = (o) => process.stdout.write(JSON.stringify(o) + '\n')
let seq = 0
const nid = (p) => `${p}_${++seq}`
const threads = new Map()
const pendingReq = new Map()
let total = { totalTokens: 0, inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0 }

async function mcpCall(server, tool, args) {
  const m = mcp[server]
  const c = new Client({ name: 'fake-codex', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(m.url), { requestInit: { headers: { Authorization: `Bearer ${process.env[m.bearer_token_env_var] ?? ''}` } } }))
  const r = await c.callTool({ name: tool, arguments: args })
  await c.close()
  return r
}

function usage(threadId, turnId, inp, cached, out) {
  total = { totalTokens: total.totalTokens + inp + out, inputTokens: total.inputTokens + inp, cachedInputTokens: total.cachedInputTokens + cached, outputTokens: total.outputTokens + out, reasoningOutputTokens: 0 }
  send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: { total, last: { inputTokens: inp, cachedInputTokens: cached, outputTokens: out }, modelContextWindow: 200000 } } })
}

function request(method, params) {
  const id = 1000 + ++seq
  send({ id, method, params })
  return new Promise((r) => pendingReq.set(id, r))
}

async function runTurn(t, turnId, text) {
  send({ method: 'turn/started', params: { threadId: t.id, turn: { id: turnId, status: 'inProgress' } } })
  let status = 'completed'
  const m = /^CALL (\w+) (\w+) (.*)$/s.exec(text)
  if (m) {
    const item = { type: 'mcpToolCall', id: nid('item'), server: m[1], tool: m[2], arguments: JSON.parse(m[3]), status: 'inProgress' }
    send({ method: 'item/started', params: { threadId: t.id, turnId, item } })
    const r = await mcpCall(m[1], m[2], item.arguments)
    send({ method: 'item/completed', params: { threadId: t.id, turnId, item: { ...item, status: 'completed', result: r } } })
    usage(t.id, turnId, 120, 20, 15)
    const txt = (r.content ?? []).map((b) => b.text).join(' | ')
    send({ method: 'item/completed', params: { threadId: t.id, turnId, item: { type: 'agentMessage', id: nid('item'), text: `done: ${txt}` } } })
    usage(t.id, turnId, 150, 100, 5)
  } else if (text === 'SLOW') {
    t.interrupt = false
    while (!t.interrupt) await new Promise((r) => setTimeout(r, 30))
    status = 'interrupted'
  } else if (text === 'APPROVE') {
    const r = await request('item/commandExecution/requestApproval', { threadId: t.id, turnId, itemId: nid('item'), command: 'rm -rf /' })
    send({ method: 'item/completed', params: { threadId: t.id, turnId, item: { type: 'agentMessage', id: nid('item'), text: `approval: ${r?.decision}` } } })
  } else {
    send({ method: 'item/completed', params: { threadId: t.id, turnId, item: { type: 'agentMessage', id: nid('item'), text: `echo: ${text}` } } })
    usage(t.id, turnId, 50, 0, 5)
  }
  t.active = undefined
  send({ method: 'turn/completed', params: { threadId: t.id, turn: { id: turnId, status } } })
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  const msg = JSON.parse(line)
  if (msg.jsonrpc !== undefined) log({ t: 'jsonrpc_field_present' })
  if (msg.id !== undefined && !msg.method) {
    pendingReq.get(msg.id)?.(msg.result)
    return
  }
  log({ t: 'rpc', method: msg.method, params: msg.params })
  const ok = (result) => msg.id !== undefined && send({ id: msg.id, result })
  const p = msg.params ?? {}
  switch (msg.method) {
    case 'initialize':
      return ok({ userAgent: 'fake-codex/0.0.1' })
    case 'initialized':
      return
    case 'thread/start': {
      const t = { id: nid('thr'), base: p.baseInstructions, model: p.model }
      threads.set(t.id, t)
      return ok({ thread: { id: t.id } })
    }
    case 'thread/resume': {
      const t = threads.get(p.threadId)
      if (!t) return send({ id: msg.id, error: { code: -32602, message: 'thread not found' } })
      return ok({ thread: { id: t.id } })
    }
    case 'turn/start': {
      const t = threads.get(p.threadId)
      const turnId = nid('turn')
      t.active = turnId
      ok({ turn: { id: turnId, status: 'inProgress' } })
      const text = p.input.map((x) => x.text).join('\n')
      void runTurn(t, turnId, p.input[p.input.length - 1].text, text)
      return
    }
    case 'turn/steer': {
      const t = threads.get(p.threadId)
      if (!t.active || t.active !== p.expectedTurnId) return send({ id: msg.id, error: { code: -32600, message: 'no active turn' } })
      return ok({ turnId: t.active })
    }
    case 'turn/interrupt': {
      const t = threads.get(p.threadId)
      t.interrupt = true
      return ok({})
    }
    case 'thread/compact/start': {
      ok({})
      send({ method: 'item/completed', params: { threadId: p.threadId, turnId: 'c', item: { type: 'contextCompaction', id: nid('item') } } })
      return
    }
    default:
      if (msg.id !== undefined) send({ id: msg.id, error: { code: -32601, message: 'unknown' } })
  }
})
