// Loopback MCP gateway for harness-driven players (Task 15, EK 1).
//
// A harness (OpenCode serve, Codex app-server) runs in its own process and cannot reach the supervisor's in-process
// SDK MCP server (bot tools: say, notes_*, danisman_iste, sema_*). It also bypasses the Agent SDK's permission
// pipeline (canUseTool + PreToolUse/PostToolUse hooks). This gateway solves both:
//  - it connects to every upstream MCP server itself (stdio child processes, or in-process McpServer instances via
//    an in-memory transport),
//  - it serves each upstream as a Streamable HTTP MCP endpoint `http://127.0.0.1:<port>/mcp/<name>` (loopback only,
//    random port, random bearer key checked with timingSafeEqual, Host header checked),
//  - every tools/call passes through a ToolGuard (the supervisor's own permission/hook logic) before and after the
//    upstream call, so permission rules, input rewriting (blueprint expansion) and PostToolUse context work exactly
//    as with the Agent SDK.
// Stateless HTTP mode: one short-lived MCP Server + transport per request (the upstream connections stay open).
import crypto from 'node:crypto'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { Server } from '@modelcontextprotocol/sdk/server/index.js'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from '@modelcontextprotocol/sdk/types.js'
import { childEnv } from '../../child-env.js'
import { configuredSecretNames } from '../../env.js'

/** Upstream MCP server: stdio process, or an in-process MCP server object exposing `connect(transport)`. */
export type GatewayUpstream =
  | { type: 'stdio'; command: string; args?: string[]; env?: Record<string, string>; timeoutMs?: number }
  | { type: 'in-process'; instance: { connect(t: unknown): Promise<void>; close?(): Promise<void> }; timeoutMs?: number }

export interface ToolCallContent {
  content: unknown[]
  isError?: boolean
  [k: string]: unknown
}

/** Permission + hook bridge. `fullName` is the Agent SDK tool name: `mcp__<server>__<tool>`. */
export interface ToolGuard {
  before(fullName: string, input: Record<string, unknown>, callId: string): Promise<{ allow: true; input: Record<string, unknown> } | { allow: false; reason: string }>
  after?(fullName: string, input: Record<string, unknown>, result: ToolCallContent, callId: string): Promise<{ appendContext?: string } | void>
}

export type UpstreamStatus = 'pending' | 'connected' | 'failed'

export interface GatewayOptions {
  upstreams: Record<string, GatewayUpstream>
  guard: ToolGuard
  /** Maps a call to the harness's own call id when known (correlation in logs); default `gw_<n>`. */
  callId?: (fullName: string, input: Record<string, unknown>) => string | undefined
  log?: (o: Record<string, unknown>) => void
}

/**
 * Release fix 26 (B4b): environment of a stdio MCP upstream. The gateway runs inside the supervisor, whose own
 * environment holds provider keys, channel tokens and voice keys; the MCP server reads none of them. Selection is
 * child-env.ts role `mcp` (system baseline + the names the MCP server reads); `specEnv` (profile values, event and
 * cancel keys, blanks) is applied last, unfiltered. Rollback: MCMATE_MCP_ENV_LEGACY=1 (whole supervisor environment).
 *
 * `secretNames`: the key names the settings point at (apiKeyEnv / tokenEnv / passwordEnv; default: the install's
 * settings). The role passes project-prefixed names, so a key stored under a name like MCMATE_MYROUTER, which does
 * not look like a secret, reached the MCP server without this list.
 */
export function stdioUpstreamEnv(
  specEnv: Record<string, string> | undefined,
  base: NodeJS.ProcessEnv = process.env,
  secretNames: readonly string[] = configuredSecretNames(),
): Record<string, string> {
  return childEnv('mcp', base, { extra: specEnv ?? {}, secretNames, legacy: base.MCMATE_MCP_ENV_LEGACY === '1' ? true : undefined })
}

/** tools/list pages read per upstream (a misbehaving server cannot loop forever). */
const MAX_TOOL_PAGES = 50

export const mcpToolName = (server: string, tool: string) => `mcp__${server}__${tool}`

interface UpstreamState {
  name: string
  spec: GatewayUpstream
  client?: Client
  status: UpstreamStatus
  error?: string
  tools: Tool[]
}

export class McpGateway {
  readonly key = crypto.randomBytes(24).toString('hex')
  private server: http.Server | undefined
  private port = 0
  private readonly ups = new Map<string, UpstreamState>()
  private seq = 0
  private closed = false

  constructor(private readonly o: GatewayOptions) {
    for (const [name, spec] of Object.entries(o.upstreams)) {
      if (!/^[A-Za-z0-9_-]{1,40}$/.test(name)) throw new Error(`mcp gateway: invalid server name '${name}'`)
      this.ups.set(name, { name, spec, status: 'pending', tools: [] })
    }
  }

  /** Connects every upstream (failures are recorded, not thrown) and starts the loopback HTTP listener. */
  async start(): Promise<void> {
    await Promise.all([...this.ups.values()].map((u) => this.connect(u)))
    this.server = http.createServer((req, res) => void this.onRequest(req, res))
    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject)
      this.server!.listen(0, '127.0.0.1', () => resolve())
    })
    this.port = (this.server.address() as AddressInfo).port
  }

  get baseUrl(): string {
    return `http://127.0.0.1:${this.port}`
  }

  url(name: string): string {
    return `${this.baseUrl}/mcp/${name}`
  }

  names(): string[] {
    return [...this.ups.keys()]
  }

  /** Agent SDK shaped status list (`mcpServerStatus()`). */
  status(): { name: string; status: UpstreamStatus; error?: string }[] {
    return [...this.ups.values()].map((u) => ({ name: u.name, status: u.status, ...(u.error ? { error: u.error } : {}) }))
  }

  /** `mcp__<server>__<tool>` of every connected upstream. */
  toolNames(): string[] {
    return [...this.ups.values()].flatMap((u) => u.tools.map((t) => mcpToolName(u.name, t.name)))
  }

  async reconnect(name: string): Promise<void> {
    const u = this.ups.get(name)
    if (!u) throw new Error(`mcp gateway: unknown server '${name}'`)
    await this.disconnect(u)
    await this.connect(u)
    if (u.status !== 'connected') throw new Error(`mcp gateway: reconnect '${name}' failed: ${u.error ?? '?'}`)
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const srv = this.server
    if (srv) {
      srv.closeAllConnections?.()
      await new Promise<void>((r) => srv.close(() => r()))
    }
    await Promise.all([...this.ups.values()].map((u) => this.disconnect(u)))
  }

  private async connect(u: UpstreamState): Promise<void> {
    const client = new Client({ name: 'mcmate-gateway', version: '1.0.0' })
    try {
      if (u.spec.type === 'stdio') {
        const env = stdioUpstreamEnv(u.spec.env)
        await client.connect(new StdioClientTransport({ command: u.spec.command, args: u.spec.args ?? [], env, stderr: 'ignore' }))
      } else {
        const [a, b] = InMemoryTransport.createLinkedPair()
        // An in-process McpServer accepts one transport at a time: drop a previous gateway's connection first.
        try {
          await u.spec.instance.close?.()
        } catch {}
        await u.spec.instance.connect(b)
        await client.connect(a)
      }
      // Görev 20 A43(3): every page of tools/list (nextCursor), bounded.
      const tools: Tool[] = []
      let cursor: string | undefined
      for (let page = 0; page < MAX_TOOL_PAGES; page++) {
        const r = await client.listTools(cursor ? { cursor } : undefined)
        tools.push(...r.tools)
        cursor = typeof r.nextCursor === 'string' && r.nextCursor ? r.nextCursor : undefined
        if (!cursor) break
      }
      u.client = client
      u.tools = tools
      u.status = 'connected'
      u.error = undefined
    } catch (e) {
      u.status = 'failed'
      u.error = String((e as Error)?.message ?? e).slice(0, 300)
      u.tools = []
      try {
        await client.close()
      } catch {}
      this.o.log?.({ t: 'harness_mcp_hata', server: u.name, msg: u.error })
    }
  }

  private async disconnect(u: UpstreamState): Promise<void> {
    const c = u.client
    u.client = undefined
    u.status = 'pending'
    if (c)
      try {
        await c.close()
      } catch {}
  }

  private authorized(req: http.IncomingMessage): boolean {
    const host = String(req.headers.host ?? '')
    if (host !== `127.0.0.1:${this.port}` && host !== `localhost:${this.port}`) return false
    const h = String(req.headers.authorization ?? '')
    const m = /^Bearer (.+)$/.exec(h)
    if (!m) return false
    const a = Buffer.from(m[1])
    const b = Buffer.from(this.key)
    return a.length === b.length && crypto.timingSafeEqual(a, b)
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    try {
      if (!this.authorized(req)) {
        res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}')
        return
      }
      const m = /^\/mcp\/([A-Za-z0-9_-]+)\/?(?:\?.*)?$/.exec(req.url ?? '')
      const u = m ? this.ups.get(m[1]) : undefined
      if (!u) {
        res.writeHead(404).end()
        return
      }
      if (req.method !== 'POST') {
        // Stateless mode: no standalone SSE stream / session deletion.
        res.writeHead(405, { allow: 'POST' }).end()
        return
      }
      let body: unknown
      const chunks: Buffer[] = []
      let size = 0
      for await (const c of req) {
        size += (c as Buffer).length
        if (size > 4 * 1024 * 1024) {
          res.writeHead(413).end()
          return
        }
        chunks.push(c as Buffer)
      }
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      } catch {
        res.writeHead(400).end()
        return
      }
      const server = this.mcpServerFor(u)
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })
      res.on('close', () => {
        void transport.close()
        void server.close()
      })
      await server.connect(transport)
      await transport.handleRequest(req, res, body)
    } catch (e) {
      this.o.log?.({ t: 'harness_mcp_hata', msg: String((e as Error)?.message ?? e).slice(0, 300) })
      if (!res.headersSent) res.writeHead(500).end()
    }
  }

  private mcpServerFor(u: UpstreamState): Server {
    const s = new Server({ name: u.name, version: '1.0.0' }, { capabilities: { tools: {} } })
    s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: u.tools }))
    s.setRequestHandler(CallToolRequestSchema, async (rq, extra) => this.callTool(u, rq.params.name, (rq.params.arguments ?? {}) as Record<string, unknown>, extra.signal))
    return s
  }

  /** One guarded tool call (public for tests). */
  async callTool(u: UpstreamState | string, tool: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolCallContent> {
    const up = typeof u === 'string' ? this.ups.get(u) : u
    if (!up) return { content: [{ type: 'text', text: `unknown MCP server '${String(u)}'` }], isError: true }
    const fullName = mcpToolName(up.name, tool)
    // The harness may publish its own call id slightly after calling us: ask again after the call if unknown.
    const known = this.o.callId?.(fullName, input)
    let callId = known ?? `gw_${++this.seq}`
    // Görev 20 A43(3): a throwing guard denies the call (fail closed) instead of surfacing as a JSON-RPC error.
    let d: Awaited<ReturnType<ToolGuard['before']>>
    try {
      d = await this.o.guard.before(fullName, input, callId)
    } catch (e) {
      this.o.log?.({ t: 'harness_guard_hata', stage: 'before', tool: fullName, msg: String((e as Error)?.message ?? e).slice(0, 200) })
      return { content: [{ type: 'text', text: `Tool call refused: permission check failed for ${fullName}` }], isError: true }
    }
    if (!d.allow) return { content: [{ type: 'text', text: d.reason }], isError: true }
    if (!up.client || up.status !== 'connected') return { content: [{ type: 'text', text: `MCP server '${up.name}' is not connected` }], isError: true }
    let result: ToolCallContent
    try {
      result = (await up.client.callTool({ name: tool, arguments: d.input }, undefined, {
        timeout: up.spec.timeoutMs ?? 120_000,
        ...(signal ? { signal } : {}),
      })) as ToolCallContent
    } catch (e) {
      result = { content: [{ type: 'text', text: `tool error: ${String((e as Error)?.message ?? e).slice(0, 500)}` }], isError: true }
    }
    if (!Array.isArray(result.content)) result = { ...result, content: [] }
    if (!known) callId = this.o.callId?.(fullName, input) ?? callId
    // The tool already ran: a failing after-hook must not lose its result (logged, result kept).
    let after: { appendContext?: string } | void = undefined
    try {
      after = await this.o.guard.after?.(fullName, d.input, result, callId)
    } catch (e) {
      this.o.log?.({ t: 'harness_guard_hata', stage: 'after', tool: fullName, msg: String((e as Error)?.message ?? e).slice(0, 200) })
    }
    if (after && after.appendContext) result = { ...result, content: [...result.content, { type: 'text', text: after.appendContext }] }
    return result
  }
}
