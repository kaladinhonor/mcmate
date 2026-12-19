// Loopback Anthropic Messages endpoint in front of an OpenAI-compatible provider (Görev 15). The Claude Agent SDK player
// keeps its loop (events, interrupt, compaction, hooks, MCP); only the model call is redirected here through
// ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN. Each Messages request becomes one non-streaming Chat Completions call on
// the player's provider transport (API key, ChatGPT/Codex Responses, Copilot); the answer goes back as Messages JSON
// or a Messages SSE stream.
// Security: binds 127.0.0.1 on a random port, requires a random bearer token (x-api-key or Authorization: Bearer,
// constant-time compare) and a loopback Host header (DNS rebinding). Upstream keys never reach the client: provider
// errors are already scrubbed by the transport and scrubbed again here.
// Interrupt: when the client disconnects (SDK interrupt / "dur"), the upstream fetch is aborted.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import type { ChatTransport } from '../openai-compatible/http.js'
import { parseUsage, validSessionId } from '../openai-compatible/http.js'
import type { SchemaProfile } from '../openai-compatible/schema.js'
import { ProviderError, type CostSource, type Effort, type Pricing, type ProviderKind, type Usage } from '../types.js'
import { UsageLedger, type LedgerEntry } from './ledger.js'
import { AnthropicRequestError, estimateInputTokens, planChatRequest, ToolNames, isRec } from './request.js'
import { chatToAnthropicMessage, errorBody, errorFromUpstream, messageId, scrubSecrets, sseBody, sseFrame, sseStart, type GatewayError } from './response.js'

/** What the gateway needs from the player's provider (OpenAiCompatibleProvider satisfies it). */
export interface GatewayUpstream {
  readonly kind: ProviderKind
  readonly transport: ChatTransport
  readonly schemaProfile: SchemaProfile
  buildBody(model: string, messages: any[], extra?: { effort?: Effort }): Record<string, unknown>
  pricing(model: string): Pricing | null
  cost(usage: Usage, providerUsd: number | null, pricing: Pricing | null): { costUsd: number | null; costSource: CostSource }
  /** Görev 20 A22(3): reasoning model (catalog): temperature / top_p / stop are not sent upstream. */
  isReasoning?(model: string): boolean
  /** Session header(s) for one conversation (Command Code Provider API); undefined when the provider needs none. */
  sessionHeaders?(id?: string): Record<string, string> | undefined
}

/** Görev 20 C30: admission check before each upstream call (hourly budgets); a refusal becomes HTTP 429. */
export type GatewayAdmit = () => { ok: true } | { ok: false; retryAfterSec: number; message: string }

/** Upstream fields that must come back on the next request (DeepSeek reasoning_content, Gemini thought_signature). */
interface ReasoningMemo {
  reasoning?: unknown
  extra?: unknown
}
const REASONING_MEMO_MAX = 256

export interface AnthropicGatewayOptions {
  upstream: GatewayUpstream
  /** Configured player model: every requested model maps here unless `aliases` names it. */
  model: string
  /** Requested model → upstream model (exact names; e.g. a cheaper model for haiku-class side tasks). */
  aliases?: Record<string, string>
  /** Default effort when the request carries none (role effort). */
  effort?: Effort
  /** Bearer token (default: 32 random bytes, hex). */
  authToken?: string
  /** Upper bound for max_tokens sent upstream (some providers reject Claude-sized values). */
  maxTokensCap?: number
  /** Streams wait this long for the upstream answer before committing to HTTP 200 + pings (default 15 s). */
  streamCommitMs?: number
  /** Keepalive ping interval once a stream is committed (default 10 s). */
  pingMs?: number
  /** Request body limit (default 32 MiB). */
  maxBodyBytes?: number
  ledger?: UsageLedger
  /** Görev 20 C30: budget gate checked before every upstream call (MCMATE_GATEWAY_BUDGET_GATE=0 disables it in player-gateway.ts). */
  admit?: GatewayAdmit
  /** One line per request (no content, no secrets). */
  log?: (o: Record<string, unknown>) => void
  port?: number
}

export interface AnthropicGateway {
  readonly url: string
  readonly port: number
  readonly authToken: string
  readonly ledger: UsageLedger
  /** Upstream calls in flight (tests). */
  readonly inFlight: number
  /** Requests refused for a missing/wrong token or a non-loopback Host header. */
  readonly rejected: number
  close(): Promise<void>
}

const DEFAULT_BODY_LIMIT = 32 * 1024 * 1024

function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.destroyed) return
  const text = JSON.stringify(body)
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), ...headers })
  res.end(text)
}

function sendError(res: ServerResponse, err: GatewayError): void {
  const headers: Record<string, string> = {}
  if (err.retryAfterSec !== undefined) headers['retry-after'] = String(err.retryAfterSec)
  // x-should-retry lets the Anthropic SDK honour our decision. Görev 20 A22(1): the provider transport has already
  // retried (bounded backoff, Retry-After), so the CLI must not multiply it with its own retries: always 'false'.
  // MCMATE_GATEWAY_RETRY=legacy: old behaviour (rate limits / overload / 5xx: 'true').
  const legacy = process.env.MCMATE_GATEWAY_RETRY === 'legacy'
  headers['x-should-retry'] = legacy && (err.status === 429 || err.status === 529 || err.status >= 500) ? 'true' : 'false'
  sendJson(res, err.status, errorBody(err), headers)
}

function tokenOk(req: IncomingMessage, expected: Buffer): boolean {
  const auth = req.headers.authorization
  const key = req.headers['x-api-key']
  const given = typeof auth === 'string' && /^bearer\s+/i.test(auth) ? auth.replace(/^bearer\s+/i, '').trim() : typeof key === 'string' ? key.trim() : ''
  const g = Buffer.from(given)
  return g.length === expected.length && timingSafeEqual(g, expected)
}

function hostOk(req: IncomingMessage, port: number): boolean {
  const h = (req.headers.host ?? '').toLowerCase()
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}`
}

async function readBody(req: IncomingMessage, limit: number): Promise<string> {
  const chunks: Buffer[] = []
  let n = 0
  for await (const c of req) {
    n += (c as Buffer).length
    if (n > limit) throw new GatewayHttpError({ status: 413, type: 'request_too_large', message: 'request body too large' })
    chunks.push(c as Buffer)
  }
  return Buffer.concat(chunks).toString('utf8')
}

class GatewayHttpError extends Error {
  constructor(readonly err: GatewayError) {
    super(err.message)
  }
}

export async function startAnthropicGateway(o: AnthropicGatewayOptions): Promise<AnthropicGateway> {
  const authToken = o.authToken ?? randomBytes(32).toString('hex')
  // Command Code Provider API: one stable session id per conversation. Claude Code sends its own
  // (X-Claude-Code-Session-Id); a client without one shares this gateway's id.
  const gatewaySessionId = randomUUID()
  const tokenBuf = Buffer.from(authToken)
  const ledger = o.ledger ?? new UsageLedger()
  const names = new ToolNames()
  const limit = o.maxBodyBytes ?? DEFAULT_BODY_LIMIT
  const commitMs = o.streamCommitMs ?? 15_000
  const pingMs = o.pingMs ?? 10_000
  const controllers = new Set<AbortController>()
  // Görev 20 A22(2)/C29: tool call id → reasoning fields of the upstream answer (memory only, bounded, never logged).
  const memo = new Map<string, ReasoningMemo>()
  const passthru = () => process.env.MCMATE_GATEWAY_REASONING_PASSTHRU !== '0'
  const remember = (resp: { choices?: Array<{ message?: unknown }> }): void => {
    const m = resp.choices?.[0]?.message as Record<string, unknown> | undefined
    const calls = Array.isArray(m?.tool_calls) ? (m!.tool_calls as Array<Record<string, unknown>>) : []
    for (const c of calls) {
      if (!isRec(c)) continue
      // Every call gets a stable id here so the Messages tool_use id and the memo key are the same.
      if (typeof c.id !== 'string' || !c.id) c.id = `toolu_${randomBytes(12).toString('hex')}`
      if (!passthru()) continue
      const reasoning = m!.reasoning_content
      const extra = c.extra_content
      if ((typeof reasoning !== 'string' || !reasoning) && extra === undefined) continue
      memo.delete(c.id as string)
      memo.set(c.id as string, { ...(typeof reasoning === 'string' && reasoning ? { reasoning } : {}), ...(extra !== undefined ? { extra } : {}) })
      while (memo.size > REASONING_MEMO_MAX) memo.delete(memo.keys().next().value as string)
    }
  }
  const restore = (messages: any[]): void => {
    if (!passthru() || !memo.size) return
    for (const msg of messages) {
      if (!isRec(msg) || msg.role !== 'assistant' || !Array.isArray(msg.tool_calls)) continue
      for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
        const r = typeof tc?.id === 'string' ? memo.get(tc.id) : undefined
        if (!r) continue
        if (r.reasoning !== undefined && msg.reasoning_content === undefined) msg.reasoning_content = r.reasoning
        if (r.extra !== undefined) tc.extra_content = r.extra
      }
    }
  }
  let port = 0
  let rejected = 0
  const log = (x: Record<string, unknown>) => {
    try {
      o.log?.(x)
    } catch {
      /* ignore */
    }
  }

  // Alias targets are known upstream models: a request naming one directly (ANTHROPIC_DEFAULT_HAIKU_MODEL = target) keeps it.
  const aliasTargets = new Set(Object.values(o.aliases ?? {}).filter((v) => typeof v === 'string' && v))
  const upstreamModel = (requested: string): string => {
    const a = o.aliases
    if (a && Object.prototype.hasOwnProperty.call(a, requested) && a[requested]) return a[requested]!
    if (aliasTargets.has(requested)) return requested
    return o.model
  }

  const handleMessages = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const t0 = Date.now()
    let raw: unknown
    try {
      raw = JSON.parse(await readBody(req, limit))
    } catch (e) {
      if (e instanceof GatewayHttpError) return sendError(res, e.err)
      return sendError(res, { status: 400, type: 'invalid_request_error', message: 'request body is not valid JSON' })
    }
    let plan
    try {
      plan = planChatRequest(raw, names, o.upstream.schemaProfile)
    } catch (e) {
      if (e instanceof AnthropicRequestError) return sendError(res, { status: 400, type: 'invalid_request_error', message: e.message })
      throw e
    }
    const requested = (raw as { model: string }).model
    const model = upstreamModel(requested)
    restore(plan.messages)
    const body = o.upstream.buildBody(model, plan.messages, { effort: plan.effort ?? o.effort })
    body.stream = false
    if (plan.tools.length) {
      body.tools = plan.tools
      body.tool_choice = plan.toolChoice ?? 'auto'
      if (plan.parallel === false) body.parallel_tool_calls = false
      else if (o.upstream.kind === 'openai' || o.upstream.kind === 'openrouter' || o.upstream.kind === 'custom') body.parallel_tool_calls = false
    }
    if (plan.maxTokens !== undefined) {
      const mt = o.maxTokensCap ? Math.min(plan.maxTokens, o.maxTokensCap) : plan.maxTokens
      body[o.upstream.kind === 'openai' ? 'max_completion_tokens' : 'max_tokens'] = mt
    }
    // Görev 20 A22(3): reasoning models reject sampling knobs other than their defaults; the catalog decides.
    const reasoningModel = o.upstream.isReasoning?.(model) === true
    if (!reasoningModel) {
      if (plan.stop) body.stop = plan.stop
      if (plan.temperature !== undefined) body.temperature = plan.temperature
      if (plan.topP !== undefined) body.top_p = plan.topP
    }
    const gate = o.admit?.()
    if (gate && !gate.ok) {
      log({ t: 'gateway', model, requested, status: 429, error: 'budget', ms: Date.now() - t0 })
      return sendError(res, { status: 429, type: 'rate_limit_error', message: gate.message, retryAfterSec: gate.retryAfterSec })
    }

    const ac = new AbortController()
    controllers.add(ac)
    const onClose = () => {
      if (!res.writableFinished) ac.abort()
    }
    res.on('close', onClose)
    const floor = estimateInputTokens(raw)
    const id = messageId()
    let committed = false
    let ping: NodeJS.Timeout | undefined
    const commit = () => {
      if (committed || res.destroyed) return
      committed = true
      res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' })
      res.write(sseStart(id, requested, floor))
      ping = setInterval(() => {
        if (!res.destroyed) res.write(sseFrame('ping', { type: 'ping' }))
      }, pingMs)
    }
    const commitTimer = plan.stream ? setTimeout(commit, commitMs) : undefined
    const entry = (status: number, usage: Usage, cost: { costUsd: number | null; costSource: CostSource }): LedgerEntry => ({
      at: t0,
      requestedModel: requested,
      model,
      usage,
      costUsd: cost.costUsd,
      costSource: cost.costSource,
      durationMs: Date.now() - t0,
      status,
      stream: plan.stream,
    })
    const zero: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    try {
      const sid = validSessionId(req.headers['x-claude-code-session-id']) ?? gatewaySessionId
      const resp = await o.upstream.transport.post(body, ac.signal, undefined, o.upstream.sessionHeaders?.(sid))
      const { usage, costUsd } = parseUsage(resp.usage)
      const respModel = typeof resp.model === 'string' && resp.model ? resp.model : model
      const cost = o.upstream.cost(usage, costUsd, o.upstream.pricing(respModel) ?? o.upstream.pricing(model))
      remember(resp)
      const msg = chatToAnthropicMessage(resp, { model: requested, usage, names, stop: plan.stop })
      msg.id = id
      ledger.record(entry(200, usage, cost))
      log({ t: 'gateway', model, requested, status: 200, stop: msg.stop_reason, blocks: msg.content.length, usage, costUsd: cost.costUsd, costSource: cost.costSource, ms: Date.now() - t0 })
      if (res.destroyed) return
      if (!plan.stream) return sendJson(res, 200, msg)
      commit()
      res.end(sseBody(msg))
    } catch (e) {
      if (ac.signal.aborted || (e instanceof ProviderError && e.kind === 'aborted')) {
        ledger.record(entry(499, zero, { costUsd: null, costSource: 'unknown' }))
        log({ t: 'gateway', model, requested, status: 499, aborted: true, ms: Date.now() - t0 })
        if (!res.destroyed) res.destroy()
        return
      }
      const err = errorFromUpstream(e)
      err.message = scrubSecrets(err.message, [authToken])
      ledger.record(entry(err.status, zero, { costUsd: null, costSource: 'unknown' }))
      log({ t: 'gateway', model, requested, status: err.status, error: err.type, ms: Date.now() - t0 })
      if (committed) {
        // Stream already open: Anthropic mid-stream error event (the SDK raises it as an API error).
        if (!res.destroyed) res.end(sseFrame('error', errorBody(err)))
      } else sendError(res, err)
    } finally {
      if (commitTimer) clearTimeout(commitTimer)
      if (ping) clearInterval(ping)
      controllers.delete(ac)
      res.off('close', onClose)
    }
  }

  const handleCount = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    let raw: unknown
    try {
      raw = JSON.parse(await readBody(req, limit))
    } catch (e) {
      if (e instanceof GatewayHttpError) return sendError(res, e.err)
      return sendError(res, { status: 400, type: 'invalid_request_error', message: 'request body is not valid JSON' })
    }
    if (!isRec(raw)) return sendError(res, { status: 400, type: 'invalid_request_error', message: 'request body must be a JSON object' })
    sendJson(res, 200, { input_tokens: estimateInputTokens(raw) })
  }

  const server: Server = createServer((req, res) => {
    void (async () => {
      try {
        if (!hostOk(req, port)) {
          rejected++
          return sendError(res, { status: 403, type: 'permission_error', message: 'host not allowed' })
        }
        if (!tokenOk(req, tokenBuf)) {
          rejected++
          return sendError(res, { status: 401, type: 'authentication_error', message: 'invalid gateway token' })
        }
        const path = (req.url ?? '/').split('?')[0]
        if (req.method === 'POST' && path === '/v1/messages') return await handleMessages(req, res)
        if (req.method === 'POST' && path === '/v1/messages/count_tokens') return await handleCount(req, res)
        if (req.method === 'GET' && path === '/v1/models') {
          const ids = [...new Set([o.model, ...Object.keys(o.aliases ?? {})])]
          return sendJson(res, 200, { data: ids.map((id) => ({ type: 'model', id, display_name: id, created_at: '1970-01-01T00:00:00Z' })), has_more: false, first_id: ids[0], last_id: ids[ids.length - 1] })
        }
        return sendError(res, { status: 404, type: 'not_found_error', message: 'not found' })
      } catch (e) {
        log({ t: 'gateway', status: 500, error: scrubSecrets((e as Error)?.message ?? String(e), [authToken]) })
        if (!res.headersSent) sendError(res, { status: 500, type: 'api_error', message: 'gateway internal error' })
        else res.destroy()
      }
    })()
  })
  server.headersTimeout = 60_000
  server.requestTimeout = 0 // long model calls; aborts come from the client
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(o.port ?? 0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  port = (server.address() as AddressInfo).port
  return {
    url: `http://127.0.0.1:${port}`,
    port,
    authToken,
    ledger,
    get inFlight() {
      return controllers.size
    },
    get rejected() {
      return rejected
    },
    close: async () => {
      for (const c of controllers) c.abort()
      server.closeAllConnections?.()
      await new Promise<void>((r) => server.close(() => r()))
    },
  }
}
