// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Source (commit cbf9de29): src/chat/inbound.ts:225-245, 490-650 (Chat Completions messages/tools → Responses
// `instructions` / `input` items / function tools, `store: false`), src/adapters/openai-responses/usage.ts:5-34
// (Responses usage fields), src/codex/warmup.ts:80-100, 176-185 (SSE frame parsing, terminal events
// response.completed / response.failed / response.incomplete / error). Modified for mc-ai: no reasoning or media
// items, no legacy `function` role, our own error mapping (allowlisted codes only) and output → Chat mapping.
//
// Responses API transport behind the Chat Completions-shaped adapter: the openai-compatible adapter builds a Chat
// body (buildBody) and reads a Chat response; this transport converts both ways so complete() and the Anthropic
// translation gateway share one Chat-shaped path (the SDK-free player loop was removed in G22).
//  - Chat `system` → `instructions`; user / assistant text → `message` items; assistant `tool_calls` →
//    `function_call` items; `tool` messages → `function_call_output` items.
//  - Output `message` / `function_call` items → choices[0].message { content, tool_calls }; usage → prompt/completion
//    tokens (+ cached tokens).
//  - Streamed (SSE) and plain JSON response bodies are both accepted.
import { ProviderError, type ProviderErrorKind } from '../types.js'
import { ChatClient, safeErrorCode, SAFE_ERROR_CODES, type ChatClientOptions, type ChatMessage, type ChatResponse, type ChatToolCall, type ChatTransport, type RetryInfo } from './http.js'

type Rec = Record<string, unknown>

function isRec(v: unknown): v is Rec {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function contentText(c: unknown): string {
  if (typeof c === 'string') return c
  if (!Array.isArray(c)) return ''
  return c.map((p) => (isRec(p) && typeof p.text === 'string' ? p.text : '')).join('')
}

export interface ResponsesBodyOptions {
  /** Request a server-sent event stream (ChatGPT's Codex endpoint requires it). */
  stream: boolean
  /** Used when the Chat body has no system message (some endpoints require non-empty instructions). */
  defaultInstructions?: string
  /** Görev 20 A22(4): send `max_output_tokens` (default true; the ChatGPT Codex endpoint does not accept it). */
  maxOutputTokens?: boolean
}

/** MCMATE_RESPONSES_LEGACY=1: old Responses conversion (text-only user input, Chat-shaped tool_choice, no token cap). */
function legacyResponses(): boolean {
  return process.env.MCMATE_RESPONSES_LEGACY === '1'
}

/** Chat user content → Responses input parts (text + images). */
function userParts(c: unknown): Rec[] {
  if (typeof c === 'string') return c ? [{ type: 'input_text', text: c }] : []
  if (!Array.isArray(c)) return []
  const out: Rec[] = []
  for (const p of c) {
    if (!isRec(p)) continue
    if (typeof p.text === 'string' && (p.type === undefined || p.type === 'text' || p.type === 'input_text')) {
      if (p.text) out.push({ type: 'input_text', text: p.text })
    } else if (p.type === 'image_url') {
      const iu = p.image_url
      const url = typeof iu === 'string' ? iu : isRec(iu) && typeof iu.url === 'string' ? iu.url : undefined
      if (url) out.push({ type: 'input_image', image_url: url, ...(isRec(iu) && typeof iu.detail === 'string' ? { detail: iu.detail } : {}) })
    }
  }
  return out
}

/** Chat tool_choice → Responses tool_choice (`{type:'function',function:{name}}` → `{type:'function',name}`). */
function responsesToolChoice(tc: unknown): unknown {
  if (isRec(tc) && tc.type === 'function' && isRec(tc.function) && typeof tc.function.name === 'string') return { type: 'function', name: tc.function.name }
  return tc
}

/** Chat Completions request body (as built by OpenAiCompatibleProvider.buildBody) → Responses request body. */
export function chatToResponsesBody(chat: Rec, o: ResponsesBodyOptions): Rec {
  const messages = Array.isArray(chat.messages) ? (chat.messages as ChatMessage[]) : []
  const system: string[] = []
  const input: Rec[] = []
  for (const m of messages) {
    if (!isRec(m)) continue
    switch (m.role) {
      case 'system': {
        const t = contentText(m.content).trim()
        if (!t) break
        // Leading system text is the request's instructions; a later one keeps its position as a developer message.
        if (input.length === 0) system.push(t)
        else input.push({ type: 'message', role: 'developer', content: [{ type: 'input_text', text: t }] })
        break
      }
      case 'user': {
        if (legacyResponses()) {
          const t = contentText(m.content)
          if (t) input.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: t }] })
          break
        }
        // Görev 20 A22(4): images (screenshots, map tool results the gateway moves into user messages) are kept.
        const parts = userParts(m.content)
        if (parts.length) input.push({ type: 'message', role: 'user', content: parts })
        break
      }
      case 'assistant': {
        const t = contentText(m.content)
        if (t) input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: t }] })
        for (const tc of m.tool_calls ?? []) {
          if (!isRec(tc) || !isRec(tc.function) || typeof tc.function.name !== 'string') continue
          const args = typeof tc.function.arguments === 'string' ? tc.function.arguments : JSON.stringify(tc.function.arguments ?? {})
          input.push({ type: 'function_call', call_id: tc.id, name: tc.function.name, arguments: args })
        }
        break
      }
      case 'tool':
        input.push({ type: 'function_call_output', call_id: m.tool_call_id, output: contentText(m.content) })
        break
      default:
        break
    }
  }
  const body: Rec = { model: chat.model, input, store: false, stream: o.stream }
  const instructions = system.join('\n\n') || o.defaultInstructions
  if (instructions) body.instructions = instructions
  if (Array.isArray(chat.tools) && chat.tools.length) {
    body.tools = (chat.tools as Rec[])
      .filter((t) => isRec(t) && isRec(t.function))
      .map((t) => {
        const f = t.function as Rec
        return { type: 'function', name: f.name, ...(typeof f.description === 'string' ? { description: f.description } : {}), parameters: f.parameters ?? { type: 'object', properties: {} }, strict: false }
      })
    body.tool_choice = legacyResponses() ? (chat.tool_choice ?? 'auto') : (responsesToolChoice(chat.tool_choice) ?? 'auto')
    body.parallel_tool_calls = chat.parallel_tool_calls ?? false
  }
  const cap = typeof chat.max_completion_tokens === 'number' ? chat.max_completion_tokens : typeof chat.max_tokens === 'number' ? chat.max_tokens : undefined
  if (cap !== undefined && cap > 0 && o.maxOutputTokens !== false && !legacyResponses()) body.max_output_tokens = Math.floor(cap)
  const effort = typeof chat.reasoning_effort === 'string' ? chat.reasoning_effort : isRec(chat.reasoning) && typeof chat.reasoning.effort === 'string' ? chat.reasoning.effort : undefined
  if (effort) body.reasoning = { effort }
  const rf = chat.response_format
  if (isRec(rf) && rf.type === 'json_schema' && isRec(rf.json_schema)) {
    const js = rf.json_schema
    body.text = { format: { type: 'json_schema', name: typeof js.name === 'string' ? js.name : 'response', schema: js.schema, strict: js.strict === true } }
  }
  return body
}

/** Responses usage → Chat Completions usage (prompt tokens include cached tokens, as in Chat Completions). */
export function responsesUsageToChat(u: unknown): Rec | undefined {
  if (!isRec(u)) return undefined
  const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0)
  const details = isRec(u.input_tokens_details) ? u.input_tokens_details : {}
  return {
    prompt_tokens: n(u.input_tokens),
    completion_tokens: n(u.output_tokens),
    prompt_tokens_details: { cached_tokens: n(details.cached_tokens), cache_write_tokens: n(details.cache_write_tokens) },
  }
}

/** Responses result (output items, usage) → Chat Completions response. Reasoning items are dropped. */
export function responsesToChat(resp: Rec, extraItems: readonly Rec[] = []): ChatResponse {
  const output = Array.isArray(resp.output) && resp.output.length ? (resp.output as Rec[]) : extraItems
  const text: string[] = []
  const toolCalls: ChatToolCall[] = []
  for (const item of output) {
    if (!isRec(item)) continue
    if (item.type === 'message' && (item.role === undefined || item.role === 'assistant')) {
      for (const p of Array.isArray(item.content) ? (item.content as Rec[]) : []) {
        if (isRec(p) && (p.type === 'output_text' || p.type === 'text') && typeof p.text === 'string') text.push(p.text)
      }
    } else if (item.type === 'function_call' && typeof item.name === 'string') {
      const id = typeof item.call_id === 'string' && item.call_id ? item.call_id : typeof item.id === 'string' ? item.id : `call_${toolCalls.length}`
      const args = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {})
      toolCalls.push({ id, type: 'function', function: { name: item.name, arguments: args } })
    }
  }
  const incomplete = resp.incomplete === true || (resp.status === 'incomplete' && isRec(resp.incomplete_details) && resp.incomplete_details.reason === 'max_output_tokens')
  const message = { role: 'assistant' as const, content: text.join('') || null, ...(toolCalls.length ? { tool_calls: toolCalls } : {}) }
  const out: ChatResponse = { choices: [{ message, finish_reason: incomplete ? 'length' : toolCalls.length ? 'tool_calls' : 'stop' }] }
  if (typeof resp.id === 'string') out.id = resp.id
  if (typeof resp.model === 'string') out.model = resp.model
  const usage = responsesUsageToChat(resp.usage)
  if (usage) out.usage = usage
  return out
}

function kindForCode(code: string | undefined): ProviderErrorKind {
  if (!code) return 'other'
  if (/rate_limit|usage_limit|quota/.test(code)) return 'rate_limit'
  if (/auth|api_key|unauthorized|forbidden|token_expired/.test(code)) return 'auth'
  return 'other'
}

/** Error from a failed stream event (allowlisted code only, never provider text). */
function streamError(ev: Rec, label: string): ProviderError {
  const r = isRec(ev.response) ? ev.response : undefined
  const e = isRec(r?.error) ? r.error : isRec(ev.error) ? ev.error : ev
  const raw = typeof e.code === 'string' ? e.code : typeof e.type === 'string' && e.type !== 'error' ? e.type : undefined
  const code = raw && SAFE_ERROR_CODES.has(raw) ? raw : undefined
  if (label === 'incomplete') {
    const reason = isRec(r?.incomplete_details) && typeof r.incomplete_details.reason === 'string' && /^[a-z_]{1,64}$/.test(r.incomplete_details.reason) ? r.incomplete_details.reason : 'other'
    return new ProviderError('other', `response incomplete: reason=${reason}`)
  }
  return new ProviderError(kindForCode(code), `response ${label}: code=${code ?? 'other'}`)
}

/** Max bytes read from one streamed response. */
export const MAX_STREAM_BYTES = 32 * 1024 * 1024

/**
 * Reads a Responses SSE stream: collects `response.output_item.done` items and returns the `response.completed`
 * response (its output, or the collected items when the completed event carries none).
 */
export async function readResponsesStream(res: Response): Promise<{ response: Rec; items: Rec[] }> {
  if (!res.body) throw new ProviderError('other', 'empty response stream')
  const reader = res.body.getReader()
  const decoder = new TextDecoder()
  const items: Rec[] = []
  let buf = ''
  let total = 0
  const handle = (frame: string): Rec | null => {
    const data = frame
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trimStart())
      .join('\n')
      .trim()
    if (!data || data === '[DONE]') return null
    let ev: unknown
    try {
      ev = JSON.parse(data)
    } catch {
      throw new ProviderError('other', 'invalid response stream')
    }
    if (!isRec(ev)) return null
    switch (ev.type) {
      case 'response.output_item.done':
        if (isRec(ev.item)) items.push(ev.item)
        return null
      case 'response.completed':
      case 'response.done':
        return isRec(ev.response) ? ev.response : {}
      case 'response.failed':
        throw streamError(ev, 'failed')
      case 'response.incomplete': {
        // Görev 20 A22(4): a token-limit stop keeps the collected output (finish_reason 'length') instead of failing.
        const r = isRec(ev.response) ? ev.response : {}
        const reason = isRec(r.incomplete_details) ? r.incomplete_details.reason : undefined
        if (reason === 'max_output_tokens' && !legacyResponses()) return { ...r, incomplete: true }
        throw streamError(ev, 'incomplete')
      }
      case 'error':
        throw streamError(ev, 'error')
      default:
        return null
    }
  }
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > MAX_STREAM_BYTES) throw new ProviderError('other', 'response stream too large')
      buf += decoder.decode(value, { stream: true })
      for (let m = /\r?\n\r?\n/.exec(buf); m; m = /\r?\n\r?\n/.exec(buf)) {
        const frame = buf.slice(0, m.index)
        buf = buf.slice(m.index + m[0].length)
        const r = handle(frame)
        if (r) return { response: r, items }
      }
    }
    buf += decoder.decode()
    const r = buf.trim() ? handle(buf) : null
    if (r) return { response: r, items }
    throw new ProviderError('other', 'response stream ended before completion')
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export interface ResponsesTransportOptions extends ChatClientOptions {
  /** Path appended to the base URL (default '/responses'). */
  path?: string
  /** Ask for an SSE stream (default true). */
  stream?: boolean
  defaultInstructions?: string
  /** false: never send `max_output_tokens` (ChatGPT Codex endpoint). */
  maxOutputTokens?: boolean
}

/** ChatTransport over the Responses API (Chat body in, Chat response out). */
export class ResponsesTransport implements ChatTransport {
  readonly client: ChatClient
  constructor(private readonly o: ResponsesTransportOptions) {
    this.client = new ChatClient(o)
  }

  async post(body: Record<string, unknown>, signal: AbortSignal, onRetry?: (r: RetryInfo) => void): Promise<ChatResponse> {
    const stream = this.o.stream ?? true
    const rb = chatToResponsesBody(body, { stream, defaultInstructions: this.o.defaultInstructions, ...(this.o.maxOutputTokens === false ? { maxOutputTokens: false } : {}) })
    return this.client.postRaw(
      this.o.path ?? '/responses',
      rb,
      signal,
      onRetry,
      async (res) => {
        const ct = res.headers.get('content-type') ?? ''
        if (ct.includes('text/event-stream')) {
          const { response, items } = await readResponsesStream(res)
          return responsesToChat(response, items)
        }
        const text = await res.text()
        let json: unknown
        try {
          json = JSON.parse(text)
        } catch {
          throw new ProviderError('other', `invalid JSON response (HTTP ${res.status})`)
        }
        if (!isRec(json)) throw new ProviderError('other', 'invalid response')
        if (isRec(json.error) && !Array.isArray(json.output)) {
          const code = safeErrorCode(text)
          throw new ProviderError(kindForCode(code), `provider error code=${code ?? 'other'}`)
        }
        return responsesToChat(json)
      },
      stream ? { accept: 'text/event-stream' } : undefined,
    )
  }

  getJson(path: string, signal?: AbortSignal): Promise<unknown> {
    return this.client.getJson(path, signal)
  }
}
