// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Sources (npm @bitkyc08/opencodex 2.100.27): src/protocols/codecs/messages-ir.ts (messagesConversationToIr: user /
// assistant / tool_result walk, tool_result content with the "[tool error]" prefix, tool catalog), src/claude/inbound.ts
// (anthropicImageBlockUrl, request shape checks), src/claude/inbound-content-options.ts (systemToInstructions with the
// billing-header strip, toolChoiceToResponses), src/claude/inbound-model-options.ts (effortForThinkingBudget,
// effortFromOutputConfig), src/adapters/openai-chat/messages.ts (messagesToChatFormat: missing tool results,
// tool-result images in a follow-up user message, deferred user text after a tool batch), src/adapters/openai-chat/
// tool-schema.ts (toolsToChatFormat, toolChoiceToChatFormat). Modified for mc-ai: one direct Messages → Chat
// Completions pass (no Responses/IR hop, no reasoning envelopes, no skills elision, no hosted web search, no
// documents/audio/video), our own schema sanitizer (openai-compatible/schema.ts) and tool-name aliasing.
//
// Anthropic Messages request → Chat Completions request body (gateway for the Claude Agent SDK player).
import type { Effort } from '../types.js'
import { functionName, sanitizeSchema, type SchemaProfile } from '../openai-compatible/schema.js'

type Rec = Record<string, unknown>

export function isRec(v: unknown): v is Rec {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

/** Bad request (→ HTTP 400 invalid_request_error). Messages never contain request content. */
export class AnthropicRequestError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'AnthropicRequestError'
  }
}

/** Two-way tool name map: Anthropic name ↔ Chat function name (`^[A-Za-z_][A-Za-z0-9_-]{0,63}$`). */
export class ToolNames {
  private readonly toWire = new Map<string, string>()
  private readonly fromWire = new Map<string, string>()
  private readonly taken = new Set<string>()

  wire(name: string): string {
    let w = this.toWire.get(name)
    if (w === undefined) {
      w = functionName(name, this.taken)
      this.taken.add(w)
      this.toWire.set(name, w)
      this.fromWire.set(w, name)
    }
    return w
  }

  /** Wire name → original name (unknown names pass through). */
  original(wire: string): string {
    return this.fromWire.get(wire) ?? wire
  }
}

/** Claude Code opens its system prompt with a per-request billing line; it would break prefix caching upstream. */
function stripBillingHeader(text: string): string {
  return text.replace(/^x-anthropic-billing-header:[^\n]*\n*/, '')
}

export function systemText(system: unknown): string {
  if (typeof system === 'string') return stripBillingHeader(system)
  if (!Array.isArray(system)) return ''
  const parts: string[] = []
  for (const b of system) {
    if (!isRec(b) || b.type !== 'text' || typeof b.text !== 'string') continue
    const t = parts.length === 0 ? stripBillingHeader(b.text) : b.text
    if (t) parts.push(t)
  }
  return parts.join('\n\n')
}

/** Anthropic image block → data/remote URL (null: unsupported source). */
export function imageBlockUrl(block: Rec): string | null {
  const s = block.source
  if (!isRec(s)) return null
  if (s.type === 'base64' && typeof s.data === 'string') return `data:${typeof s.media_type === 'string' ? s.media_type : 'image/png'};base64,${s.data}`
  if (s.type === 'url' && typeof s.url === 'string') return s.url
  if (s.type === 'file') throw new AnthropicRequestError('file-backed images are not supported by the translation gateway; send base64 or url images')
  return null
}

/** Thinking budget → effort tier (budget_tokens is never forwarded raw). */
export function effortForThinkingBudget(budget: number): Effort {
  if (budget <= 4096) return 'low'
  if (budget <= 16384) return 'medium'
  return 'high'
}

const EFFORTS: Record<string, Effort> = { minimal: 'low', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max', ultra: 'max' }

/** Effort requested by the client: output_config.effort (adaptive thinking), else thinking.budget_tokens. */
export function requestedEffort(raw: Rec): Effort | undefined {
  const oc = raw.output_config
  if (isRec(oc) && typeof oc.effort === 'string' && EFFORTS[oc.effort]) return EFFORTS[oc.effort]
  const th = raw.thinking
  if (isRec(th) && th.type === 'enabled' && typeof th.budget_tokens === 'number' && th.budget_tokens > 0) return effortForThinkingBudget(th.budget_tokens)
  return undefined
}

type ToolResult = { text: string; images: string[] }

/** tool_result content → text (+ image URLs); errors are prefixed so the model sees the failure. */
function toolResultContent(block: Rec): ToolResult {
  const isError = block.is_error === true
  const c = block.content
  const texts: string[] = []
  const images: string[] = []
  if (typeof c === 'string') texts.push(c)
  else if (Array.isArray(c)) {
    for (const item of c) {
      if (!isRec(item)) continue
      if (item.type === 'text' && typeof item.text === 'string') texts.push(item.text)
      else if (item.type === 'image') {
        const url = imageBlockUrl(item)
        if (url) images.push(url)
      } else if (item.type === 'tool_reference' && typeof item.tool_name === 'string' && item.tool_name) texts.push(`Tool loaded: ${item.tool_name}\n`)
      else if (item.type === 'document') texts.push('[document]')
    }
  }
  let text = texts.join('')
  if (isError) text = text ? `[tool error] ${text}` : '[tool error]'
  else if (!text.trim()) text = images.length ? '[image output follows]' : '(empty tool output)'
  return { text, images }
}

export interface ChatTool {
  type: 'function'
  function: { name: string; description?: string; parameters: Rec }
}

/** Anthropic tool catalog → Chat function tools (server tools such as web_search_* are skipped). */
export function toolsToChat(raw: unknown, names: ToolNames, profile: SchemaProfile): ChatTool[] {
  if (!Array.isArray(raw)) return []
  const out: ChatTool[] = []
  const seen = new Set<string>()
  for (const t of raw) {
    if (!isRec(t)) continue
    const type = typeof t.type === 'string' ? t.type : ''
    if (type && type !== 'custom') continue // hosted/server tools (web_search_20250305, bash_2025…, text_editor…) have no Chat form
    if (typeof t.name !== 'string' || !t.name || !isRec(t.input_schema)) continue
    if (seen.has(t.name)) continue
    seen.add(t.name)
    out.push({
      type: 'function',
      function: {
        name: names.wire(t.name),
        ...(typeof t.description === 'string' && t.description ? { description: t.description } : {}),
        parameters: sanitizeSchema(t.input_schema, profile),
      },
    })
  }
  return out
}

/** Anthropic tool_choice → Chat tool_choice (+ parallel_tool_calls:false for disable_parallel_tool_use). */
export function toolChoiceToChat(choice: unknown, names: ToolNames): { toolChoice?: unknown; parallel?: false } {
  if (!isRec(choice)) return {}
  const parallel = choice.disable_parallel_tool_use === true ? ({ parallel: false } as const) : {}
  switch (choice.type) {
    case 'auto':
      return { toolChoice: 'auto', ...parallel }
    case 'none':
      return { toolChoice: 'none', ...parallel }
    case 'any':
      return { toolChoice: 'required', ...parallel }
    case 'tool':
      if (typeof choice.name !== 'string' || !choice.name) throw new AnthropicRequestError('tool_choice.tool requires a name')
      return { toolChoice: { type: 'function', function: { name: names.wire(choice.name) } }, ...parallel }
    default:
      return parallel
  }
}

type ChatPart = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } }
export type ChatMsg =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string | ChatPart[] }
  | { role: 'assistant'; content: string | null; tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> }
  | { role: 'tool'; tool_call_id: string; content: string }

function userMsg(parts: ChatPart[]): ChatMsg | null {
  if (!parts.length) return null
  if (parts.every((p) => p.type === 'text')) {
    const text = parts.map((p) => (p as { text: string }).text).join('\n')
    return text ? { role: 'user', content: text } : null
  }
  return { role: 'user', content: parts }
}

/**
 * Messages conversation → Chat messages. Tool pairing rules (Chat Completions requires every assistant tool call to be
 * answered by a `tool` message before the next user/assistant message):
 *  - tool_result blocks become `tool` messages right after their call; text in the same user turn follows them;
 *  - a call left without a result (interrupted turn) gets a neutral placeholder result;
 *  - a tool_result whose call is not pending (orphan) becomes plain user text instead of an invalid `tool` message;
 *  - images inside tool results ride in a follow-up user message (role:"tool" is text-only).
 */
export function messagesToChat(raw: Rec, names: ToolNames): ChatMsg[] {
  if (!Array.isArray(raw.messages) || raw.messages.length === 0) throw new AnthropicRequestError('messages must be a non-empty array')
  const out: ChatMsg[] = []
  const sys = systemText(raw.system)
  if (sys) out.push({ role: 'system', content: sys })
  let pending: Array<{ id: string; name: string }> = []
  let deferred: ChatMsg[] = []
  let toolImages: string[] = []

  const flushImages = () => {
    if (!toolImages.length) return
    out.push({ role: 'user', content: [{ type: 'text', text: 'Image output from the preceding tool result(s):' }, ...toolImages.map((url) => ({ type: 'image_url' as const, image_url: { url } }))] })
    toolImages = []
  }
  const closeBatch = () => {
    for (const c of pending) out.push({ role: 'tool', tool_call_id: c.id, content: `[no tool result was recorded for "${c.name}"; execution status unknown]` })
    pending = []
    flushImages()
    out.push(...deferred)
    deferred = []
  }
  const pushUser = (m: ChatMsg | null) => {
    if (!m) return
    if (pending.length) deferred.push(m)
    else out.push(m)
  }

  for (const message of raw.messages) {
    if (!isRec(message)) throw new AnthropicRequestError('each message must be an object')
    const content = message.content
    if (message.role === 'user') {
      if (typeof content === 'string') {
        closeBatch()
        pushUser(content ? { role: 'user', content } : null)
        continue
      }
      if (!Array.isArray(content)) continue
      let parts: ChatPart[] = []
      for (const block of content) {
        if (!isRec(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') {
          if (block.text) parts.push({ type: 'text', text: block.text })
        } else if (block.type === 'image') {
          const url = imageBlockUrl(block)
          if (url) parts.push({ type: 'image_url', image_url: { url } })
        } else if (block.type === 'document') {
          parts.push({ type: 'text', text: '[document attachment omitted]' })
        } else if (block.type === 'tool_result') {
          if (typeof block.tool_use_id !== 'string' || !block.tool_use_id) throw new AnthropicRequestError('tool_result requires tool_use_id')
          const r = toolResultContent(block)
          const i = pending.findIndex((c) => c.id === block.tool_use_id)
          if (i >= 0) {
            pending.splice(i, 1)
            out.push({ role: 'tool', tool_call_id: block.tool_use_id, content: r.text })
            toolImages.push(...r.images)
          } else {
            // Orphan result: keep the information as user text (a `tool` message without its call is a 400 upstream).
            parts.push({ type: 'text', text: `[tool result ${block.tool_use_id}] ${r.text}` })
            for (const url of r.images) parts.push({ type: 'image_url', image_url: { url } })
          }
        }
      }
      const m = userMsg(parts)
      parts = []
      if (pending.length === 0) {
        flushImages()
        out.push(...deferred)
        deferred = []
        if (m) out.push(m)
      } else pushUser(m)
    } else if (message.role === 'assistant') {
      closeBatch()
      const texts: string[] = []
      const calls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }> = []
      if (typeof content === 'string') {
        if (content) texts.push(content)
      } else if (Array.isArray(content)) {
        for (const block of content) {
          if (!isRec(block)) continue
          if (block.type === 'text' && typeof block.text === 'string') {
            if (block.text) texts.push(block.text)
          } else if (block.type === 'tool_use') {
            if (typeof block.id !== 'string' || !block.id || typeof block.name !== 'string' || !block.name) throw new AnthropicRequestError('tool_use requires id and name')
            calls.push({ id: block.id, type: 'function', function: { name: names.wire(block.name), arguments: JSON.stringify(block.input ?? {}) } })
          }
          // thinking / redacted_thinking: dropped (no Chat representation; signatures are Anthropic-only).
        }
      }
      if (!texts.length && !calls.length) continue
      out.push({ role: 'assistant', content: texts.length ? texts.join('') : null, ...(calls.length ? { tool_calls: calls } : {}) })
      pending = calls.map((c) => ({ id: c.id, name: c.function.name }))
    } else if (message.role === 'system') {
      const t = systemText(content)
      if (t) pushUser({ role: 'system', content: t })
    } else throw new AnthropicRequestError('unsupported message role')
  }
  closeBatch()
  return out
}

export interface ChatRequestPlan {
  messages: ChatMsg[]
  tools: ChatTool[]
  toolChoice?: unknown
  parallel?: false
  effort?: Effort
  maxTokens?: number
  stop?: string[]
  temperature?: number
  topP?: number
  stream: boolean
}

/** Validates the Messages body and plans the Chat request (model and provider-specific fields are added by the caller). */
export function planChatRequest(raw: unknown, names: ToolNames, profile: SchemaProfile): ChatRequestPlan {
  if (!isRec(raw)) throw new AnthropicRequestError('request body must be a JSON object')
  if (typeof raw.model !== 'string' || !raw.model) throw new AnthropicRequestError('model is required')
  const tools = toolsToChat(raw.tools, names, profile)
  const messages = messagesToChat(raw, names)
  const plan: ChatRequestPlan = { messages, tools, stream: raw.stream === true }
  if (tools.length) Object.assign(plan, toolChoiceToChat(raw.tool_choice, names))
  const effort = requestedEffort(raw)
  if (effort) plan.effort = effort
  if (typeof raw.max_tokens === 'number' && raw.max_tokens > 0) plan.maxTokens = Math.floor(raw.max_tokens)
  if (Array.isArray(raw.stop_sequences)) {
    const s = raw.stop_sequences.filter((x): x is string => typeof x === 'string' && x.length > 0).slice(0, 4)
    if (s.length) plan.stop = s
  }
  if (typeof raw.temperature === 'number') plan.temperature = raw.temperature
  if (typeof raw.top_p === 'number') plan.topP = raw.top_p
  return plan
}

/** Rough token estimate (~4 chars per token) for count_tokens and the message_start floor. */
export function estimateInputTokens(raw: unknown): number {
  if (!isRec(raw)) return 0
  let chars = 0
  const add = (v: unknown) => {
    if (v === undefined) return
    chars += typeof v === 'string' ? v.length : JSON.stringify(v).length
  }
  add(raw.system)
  add(raw.messages)
  add(raw.tools)
  return Math.max(1, Math.ceil(chars / 4))
}
