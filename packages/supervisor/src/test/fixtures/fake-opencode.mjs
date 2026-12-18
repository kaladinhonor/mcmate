// Fake `opencode serve` (Task 15 harness tests; no network, no model). Usage: node fake-opencode.mjs serve --hostname
// 127.0.0.1 --port 0. Speaks the subset of the OpenCode v1 HTTP API the harness driver uses, reads OPENCODE_CONFIG
// for the MCP endpoints (remote, bearer via {env:...}) and calls them with a real MCP client.
// Prompt scripts (text of a reply prompt):
//   "CALL <server>_<tool> <json>"  → one tool step via MCP, then a text step "done: <tool result text>"
//   "SLOW"                         → stays busy until /abort
//   "FAIL"                         → assistant message with an APIError
//   "RETRY"                        → session.status retry (free tier limit, next in 1 h)
//   anything else                  → text reply "echo: <text>"
import fs from 'node:fs'
import http from 'node:http'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'

const pw = process.env.OPENCODE_SERVER_PASSWORD ?? ''
const cfg = JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG, 'utf8'))
const AUTH = 'Basic ' + Buffer.from(`opencode:${pw}`).toString('base64')
const sessions = new Map()
const clients = new Set()
let seq = 0
const id = (p) => `${p}_${String(++seq).padStart(6, '0')}fake`
const log = (o) => fs.appendFileSync(process.env.FAKE_OPENCODE_LOG ?? 'NUL', JSON.stringify(o) + '\n')
log({ t: 'start', cfgAgent: Object.keys(cfg.agent ?? {}), mcp: Object.keys(cfg.mcp ?? {}), claudeOff: process.env.OPENCODE_DISABLE_CLAUDE_CODE, promptHasFile: String(cfg.agent?.['mcmate-player']?.prompt ?? '').startsWith('{file:') })

function emit(type, properties) {
  const data = `data: ${JSON.stringify({ id: id('evt'), type, properties })}\n\n`
  for (const r of clients) r.write(data)
}

async function mcpCall(server, tool, args) {
  const m = cfg.mcp?.[server]
  if (!m) return `no mcp ${server}`
  const tokenEnv = /\{env:([A-Z_]+)\}/.exec(m.headers.Authorization)?.[1]
  const headers = { Authorization: `Bearer ${process.env[tokenEnv] ?? ''}` }
  const c = new Client({ name: 'fake-opencode', version: '1' })
  await c.connect(new StreamableHTTPClientTransport(new URL(m.url), { requestInit: { headers } }))
  const tools = await c.listTools()
  log({ t: 'tools', server, tools: tools.tools.map((t) => t.name) })
  const r = await c.callTool({ name: tool, arguments: args })
  await c.close()
  return (r.content ?? []).map((b) => b.text ?? '').join(' | ') + (r.isError ? ' [isError]' : '')
}

function assistantMsg(s, parentID, model) {
  return { id: id('msg'), sessionID: s.id, role: 'assistant', parentID, modelID: model.modelID, providerID: model.providerID, mode: 'mcmate-player', agent: 'mcmate-player', path: { cwd: '.', root: '/' }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, time: { created: Date.now() } }
}
function complete(s, info, tokens, cost, error) {
  Object.assign(info, { tokens, cost, time: { ...info.time, completed: Date.now() }, ...(error ? { error } : {}) })
  emit('message.updated', { sessionID: s.id, info })
}

async function run(s, text, body) {
  const model = body.model ?? { providerID: 'opencode', modelID: 'fake' }
  s.busy = true
  s.abort = false
  emit('session.status', { sessionID: s.id, status: { type: 'busy' } })
  const userId = id('msg')
  try {
    if (text === 'SLOW') {
      const a = assistantMsg(s, userId, model)
      emit('message.updated', { sessionID: s.id, info: a })
      while (!s.abort) await new Promise((r) => setTimeout(r, 50))
      complete(s, a, { input: 10, output: 1, reasoning: 0, cache: { read: 0, write: 0 } }, 0, { name: 'MessageAbortedError', data: { message: 'aborted' } })
      emit('session.error', { sessionID: s.id, error: { name: 'MessageAbortedError', data: { message: 'aborted' } } })
    } else if (text === 'RETRY') {
      emit('session.status', { sessionID: s.id, status: { type: 'retry', attempt: 1, message: 'Free usage exceeded, subscribe to Go', action: { reason: 'free_tier_limit', provider: 'opencode', title: 'Free limit reached', message: 'x', label: 'subscribe' }, next: Date.now() + 3600_000 } })
      while (!s.abort) await new Promise((r) => setTimeout(r, 50))
    } else if (text === 'FAIL') {
      const a = assistantMsg(s, userId, model)
      complete(s, a, { input: 5, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }, 0, { name: 'APIError', data: { message: 'upstream exploded' } })
    } else {
      const m = /^CALL (\w+?)_(\w+) (.*)$/s.exec(text)
      let reply = `echo: ${text}`
      if (m) {
        const a = assistantMsg(s, userId, model)
        emit('message.updated', { sessionID: s.id, info: a })
        const callID = id('call')
        const input = JSON.parse(m[3])
        emit('message.part.updated', { sessionID: s.id, part: { id: id('prt'), sessionID: s.id, messageID: a.id, type: 'tool', callID, tool: `${m[1]}_${m[2]}`, state: { status: 'running', input, time: { start: Date.now() } } }, time: Date.now() })
        const out = await mcpCall(m[1], m[2], input)
        emit('message.part.updated', { sessionID: s.id, part: { id: id('prt'), sessionID: s.id, messageID: a.id, type: 'tool', callID, tool: `${m[1]}_${m[2]}`, state: { status: 'completed', input, output: out, time: { start: 1, end: 2 } } }, time: Date.now() })
        complete(s, a, { input: 100, output: 20, reasoning: 5, cache: { read: 50, write: 10 } }, 0.001)
        reply = `done: ${out}`
      }
      const b = assistantMsg(s, userId, model)
      emit('message.updated', { sessionID: s.id, info: b })
      emit('message.part.updated', { sessionID: s.id, part: { id: id('prt'), sessionID: s.id, messageID: b.id, type: 'text', text: reply, time: { start: Date.now() } }, time: Date.now() })
      complete(s, b, { input: text.includes('big') ? 5000 : 200, output: 10, reasoning: 0, cache: { read: 0, write: 0 } }, 0.002)
      s.lastReply = reply
    }
  } catch (e) {
    log({ t: 'run_error', msg: String(e?.message ?? e) })
  }
  s.busy = false
  emit('session.status', { sessionID: s.id, status: { type: 'idle' } })
  emit('session.idle', { sessionID: s.id })
}

async function readBody(req) {
  let b = ''
  for await (const c of req) b += c
  return b ? JSON.parse(b) : {}
}

const srv = http.createServer(async (req, res) => {
  if (req.headers.authorization !== AUTH) return res.writeHead(401).end()
  const u = new URL(req.url, 'http://x')
  const json = (code, o) => res.writeHead(code, { 'content-type': 'application/json' }).end(o === undefined ? '' : JSON.stringify(o))
  const p = u.pathname
  let m
  if (req.method === 'GET' && p === '/event') {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(`data: ${JSON.stringify({ id: id('evt'), type: 'server.connected', properties: {} })}\n\n`)
    clients.add(res)
    req.on('close', () => clients.delete(res))
    return
  }
  if (req.method === 'GET' && p === '/provider')
    return json(200, { connected: ['opencode'], all: [{ id: 'opencode', models: { fake: { name: 'Fake', cost: { input: 0, output: 0 }, limit: { context: 1000 }, variants: { high: {}, low: {} } } } }] })
  if (req.method === 'POST' && p === '/session') {
    const s = { id: id('ses'), busy: false, prompts: [] }
    sessions.set(s.id, s)
    return json(200, { id: s.id })
  }
  if ((m = /^\/session\/([^/]+)$/.exec(p))) {
    const s = sessions.get(decodeURIComponent(m[1]))
    if (req.method === 'DELETE') return json(200, true)
    return s ? json(200, { id: s.id }) : json(404, { name: 'NotFoundError' })
  }
  if ((m = /^\/session\/([^/]+)\/(prompt_async|message|abort|summarize)$/.exec(p)) && req.method === 'POST') {
    const s = sessions.get(m[1])
    if (!s) return json(404, {})
    const body = await readBody(req)
    log({ t: m[2], body })
    if (m[2] === 'abort') {
      s.abort = true
      return json(200, true)
    }
    if (m[2] === 'summarize') {
      emit('session.status', { sessionID: s.id, status: { type: 'busy' } })
      const a = assistantMsg(s, 'x', { providerID: body.providerID, modelID: body.modelID })
      complete(s, a, { input: 300, output: 30, reasoning: 0, cache: { read: 0, write: 0 } }, 0)
      emit('session.compacted', { sessionID: s.id })
      emit('session.status', { sessionID: s.id, status: { type: 'idle' } })
      return json(200, true)
    }
    const text = (body.parts ?? []).map((x) => x.text).join('')
    if (m[2] === 'message') {
      // sync (advisor): direct answer
      const info = assistantMsg(s, 'u', body.model)
      Object.assign(info, { tokens: { input: 40, output: 8, reasoning: 2, cache: { read: 0, write: 0 } }, cost: 0.0005, time: { created: 1, completed: 2 } })
      return json(200, { info, parts: [{ type: 'text', text: `advice for: ${text} | system: ${body.system}` }] })
    }
    s.prompts.push({ text, noReply: !!body.noReply })
    json(204)
    if (!body.noReply) void run(s, text, body)
    return
  }
  json(404, {})
})
srv.listen(0, '127.0.0.1', () => {
  process.stdout.write(`opencode server listening on http://127.0.0.1:${srv.address().port}\n`)
})
