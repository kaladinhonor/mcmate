// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Sources (npm @bitkyc08/opencodex 2.100.27): src/claude/outbound.ts (anthropicErrorType, anthropicErrorBody,
// claudePromptTooLongMessage, isContextOverflowText, isThroughputLimitText, anthropicUsage, sseFrame, messageSnapshot,
// responsesJsonToAnthropicMessage stop_reason mapping), src/protocols/encoders/messages.ts (Messages SSE frame order:
// message_start + ping, content_block_start / content_block_delta (text_delta, input_json_delta) /
// content_block_stop per block, message_delta with stop_reason + usage, message_stop; keepalive pings).
// Modified for mc-ai: input is one complete Chat Completions response (non-streaming upstream), no thinking /
// web-search / reasoning-envelope blocks, our own ProviderError → HTTP status mapping and secret-free messages.
//
// Chat Completions response → Anthropic Messages JSON / SSE; ProviderError → Anthropic error JSON.
import { randomUUID } from 'node:crypto'
import type { ChatResponse } from '../openai-compatible/http.js'
import { ProviderError, type Usage } from '../types.js'
import { isRec, type ToolNames } from './request.js'

type Rec = Record<string, unknown>

export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop_sequence' | 'refusal'

export type ContentBlock = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: unknown }

export interface AnthropicMessage {
  id: string
  type: 'message'
  role: 'assistant'
  model: string
  content: ContentBlock[]
  stop_reason: StopReason
  stop_sequence: string | null
  usage: AnthropicUsage
}

export interface AnthropicUsage {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

export function messageId(): string {
  return `msg_${randomUUID().replace(/-/g, '')}`
}

function toolUseId(): string {
  return `toolu_${randomUUID().replace(/-/g, '').slice(0, 24)}`
}

export function anthropicUsage(u: Usage): AnthropicUsage {
  return { input_tokens: u.input, output_tokens: u.output, cache_read_input_tokens: u.cacheRead, cache_creation_input_tokens: u.cacheWrite }
}

function textOf(c: unknown): string {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.map((p) => (isRec(p) && typeof p.text === 'string' && (p.type === undefined || p.type === 'text' || p.type === 'output_text') ? p.text : '')).join('')
}

/** Tool call arguments (JSON text) → input object; unparseable text is handed to the tool as `_raw` so validation fails visibly. */
export function parseArguments(args: unknown): unknown {
  if (isRec(args)) return args
  if (typeof args !== 'string' || !args.trim()) return {}
  try {
    const v = JSON.parse(args)
    return isRec(v) ? v : { value: v }
  } catch {
    return { _raw: args.slice(0, 10_000) }
  }
}

/** Chat Completions response → Anthropic message (model = the model name the client asked for). */
export function chatToAnthropicMessage(resp: ChatResponse, o: { model: string; usage: Usage; names: ToolNames; stop?: string[] }): AnthropicMessage {
  const choice = resp.choices?.[0]
  if (!choice) throw new ProviderError('other', 'upstream response has no choices')
  const msg = (choice.message ?? {}) as Rec
  const content: ContentBlock[] = []
  const text = textOf(msg.content)
  if (text) content.push({ type: 'text', text })
  const calls = Array.isArray(msg.tool_calls) ? (msg.tool_calls as unknown[]) : []
  const fr = choice.finish_reason
  // Görev 20 C28: a cut-off (length) or filtered answer is not a finished tool call: its arguments may be truncated JSON
  // and a tool with optional fields would run with defaults. Such calls are dropped (a short note stays visible) and the
  // stop reason says why, so the CLI asks again. MCMATE_GATEWAY_TRUNCATED_TOOL=legacy: old behaviour (tool_use wins).
  const cut = (fr === 'length' || fr === 'content_filter') && process.env.MCMATE_GATEWAY_TRUNCATED_TOOL !== 'legacy'
  const dropped: string[] = []
  for (const c of calls) {
    if (!isRec(c) || !isRec(c.function) || typeof c.function.name !== 'string' || !c.function.name) continue
    const name = o.names.original(c.function.name)
    if (cut) {
      dropped.push(name)
      continue
    }
    content.push({ type: 'tool_use', id: typeof c.id === 'string' && c.id ? c.id : toolUseId(), name, input: parseArguments(c.function.arguments) })
  }
  if (dropped.length) content.push({ type: 'text', text: `[tool call not run: the model output was ${fr === 'length' ? 'cut off at the token limit' : 'filtered'} (${dropped.join(', ').slice(0, 200)})]` })
  let stop: StopReason
  if (content.some((b) => b.type === 'tool_use')) stop = 'tool_use'
  else if (fr === 'length') stop = 'max_tokens'
  else if (fr === 'content_filter') stop = 'refusal'
  else stop = 'end_turn'
  return { id: messageId(), type: 'message', role: 'assistant', model: o.model, content, stop_reason: stop, stop_sequence: null, usage: anthropicUsage(o.usage) }
}

export function sseFrame(name: string, data: Rec): string {
  return `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`
}

/** message_start (+ ping): sent once the stream is committed (before the upstream answer when it is slow). */
export function sseStart(id: string, model: string, inputTokenFloor: number): string {
  const message = { id, type: 'message', role: 'assistant', model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: inputTokenFloor, output_tokens: 0 } }
  return sseFrame('message_start', { type: 'message_start', message }) + sseFrame('ping', { type: 'ping' })
}

const TEXT_CHUNK = 2048

/** Content blocks + message_delta + message_stop for a finished message (after sseStart). */
export function sseBody(m: AnthropicMessage): string {
  let out = ''
  m.content.forEach((b, index) => {
    if (b.type === 'text') {
      out += sseFrame('content_block_start', { type: 'content_block_start', index, content_block: { type: 'text', text: '' } })
      for (let i = 0; i < b.text.length; i += TEXT_CHUNK) {
        out += sseFrame('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'text_delta', text: b.text.slice(i, i + TEXT_CHUNK) } })
      }
    } else {
      out += sseFrame('content_block_start', { type: 'content_block_start', index, content_block: { type: 'tool_use', id: b.id, name: b.name, input: {} } })
      out += sseFrame('content_block_delta', { type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(b.input ?? {}) } })
    }
    out += sseFrame('content_block_stop', { type: 'content_block_stop', index })
  })
  out += sseFrame('message_delta', { type: 'message_delta', delta: { stop_reason: m.stop_reason, stop_sequence: m.stop_sequence }, usage: m.usage })
  out += sseFrame('message_stop', { type: 'message_stop' })
  return out
}

/** Whole Messages SSE stream for a finished message. */
export function messageToSse(m: AnthropicMessage, inputTokenFloor = m.usage.input_tokens): string {
  return sseStart(m.id, m.model, inputTokenFloor) + sseBody(m)
}

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------

/** HTTP status → Anthropic error type. */
export function anthropicErrorType(status: number): string {
  switch (status) {
    case 400:
      return 'invalid_request_error'
    case 401:
      return 'authentication_error'
    case 402:
      return 'billing_error'
    case 403:
      return 'permission_error'
    case 404:
      return 'not_found_error'
    case 413:
      return 'request_too_large'
    case 429:
      return 'rate_limit_error'
    case 504:
      return 'timeout_error'
    case 529:
      return 'overloaded_error'
    default:
      return status >= 500 ? 'api_error' : 'invalid_request_error'
  }
}

const THROUGHPUT_LIMIT_TEXT_RE = /\bper (?:second|minute|hour|day)\b|\brate limit|\bquota\b|\btpm\b/i
const CONTEXT_OVERFLOW_TEXT_RE = /prompt is too long|input is too long|context window|context length|maximum context|too many tokens|model token limit|context_length_exceeded/i
const STATED_CONTEXT_LIMIT_RE = /maximum context length is (\d+) tokens/i
const STATED_REQUEST_COUNT_RE = /(?:resulted in|you requested) (\d+) tokens/i

/** Claude Code compacts only when an oversized-prompt refusal is worded as Anthropic words it. */
export function promptTooLongMessage(message: string): string {
  if (/prompt is too long/i.test(message)) return message
  const limit = STATED_CONTEXT_LIMIT_RE.exec(message)
  const requested = limit && STATED_REQUEST_COUNT_RE.exec(message.slice(limit.index + limit[0].length))
  if (limit && requested) return `prompt is too long: ${requested[1]} tokens > ${limit[1]} maximum`
  return `prompt is too long: ${message}`
}

export interface GatewayError {
  status: number
  type: string
  message: string
  /** Seconds (Retry-After header) for 429 / 529. */
  retryAfterSec?: number
}

/** Status embedded in our transport messages ("HTTP 503: ...", "HTTP 400 code=..."). */
function statusFromMessage(m: string): number | undefined {
  const r = /\bHTTP (\d{3})\b/.exec(m)
  return r ? Number(r[1]) : undefined
}

/**
 * Upstream failure → Anthropic error. ProviderError messages are already secret-free (http.ts scrubs keys and bearer
 * tokens); they are scrubbed once more here. Rate limits keep the upstream reset time as Retry-After.
 */
export function errorFromUpstream(e: unknown, now = Date.now()): GatewayError {
  const pe = e instanceof ProviderError ? e : undefined
  const raw = scrubSecrets(pe ? pe.message : e instanceof Error ? e.message : String(e))
  if (pe?.kind === 'rate_limit') {
    const retryAfterSec = pe.resetsAt !== undefined ? Math.max(1, Math.ceil((pe.resetsAt - now) / 1000)) : undefined
    return { status: 429, type: 'rate_limit_error', message: `upstream rate limit: ${raw}`, ...(retryAfterSec !== undefined ? { retryAfterSec } : {}) }
  }
  if (pe?.kind === 'auth') return { status: 401, type: 'authentication_error', message: `upstream authentication failed: ${raw}` }
  if (pe?.kind === 'billing') return { status: 402, type: 'billing_error', message: `upstream billing: ${raw}` }
  const st = statusFromMessage(raw)
  if (st !== undefined && st >= 400 && st < 500 && st !== 408 && st !== 409) {
    if (CONTEXT_OVERFLOW_TEXT_RE.test(raw) && !THROUGHPUT_LIMIT_TEXT_RE.test(raw)) return { status: 400, type: 'invalid_request_error', message: promptTooLongMessage(raw) }
    const status = st === 404 ? 404 : st === 413 ? 413 : st === 403 ? 403 : 400
    return { status, type: anthropicErrorType(status), message: `upstream rejected the request: ${raw}` }
  }
  if (st === 503 || st === 529) return { status: 529, type: 'overloaded_error', message: `upstream overloaded: ${raw}` }
  return { status: 500, type: 'api_error', message: `upstream error: ${raw}` }
}

export function errorBody(err: Pick<GatewayError, 'type' | 'message'>): Rec {
  return { type: 'error', error: { type: err.type, message: err.message } }
}

/** Last-line defence: bearer tokens and common key shapes never leave the gateway. */
export function scrubSecrets(text: string, extra: readonly string[] = []): string {
  let t = text.replace(/(bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1***').replace(/\b(sk|or|AIza|ghu|gho|ghp)[-_A-Za-z0-9]{16,}/g, '***')
  for (const s of extra) if (s && s.length >= 4) t = t.split(s).join('***')
  return t.slice(0, 2000)
}
