// openai-compatible adapter (TASARIM §2.3.2): one Chat Completions + tools protocol for OpenAI, OpenRouter,
// Ollama (/v1), Gemini's OpenAI-compatible endpoint and any custom endpoint.
//  - complete(): single tool-less POST /chat/completions (json_schema response_format when supported).
//  - Tool schema sanitizing (schema.ts) and the chat transport (http.ts) are reused by the Anthropic translation gateway.
//  - The SDK-free player loop (OpenAiAgentSession + McpPool, former startAgent()) was removed in G22; history: tag gorev22-oncesi.
// The key is read from process.env[apiKeyEnv] per request and never stored or logged (http.ts).
import type { ModelInfo } from '../model-info.js'
import { randomUUID } from 'node:crypto'
import { defineProvider } from '../registry.js'
import { sessionHeaderFor } from './http.js'
import {
  ProviderError,
  resolveCost,
  type CompleteRequest,
  type CompleteResult,
  type CostSource,
  type Effort,
  type ModelProvider,
  type Pricing,
  type ProviderCapabilities,
  type ProviderKind,
  type TurnEnd,
  type Usage,
} from '../types.js'
import { ChatClient, parseUsage, type ChatMessage, type ChatTransport, type RetryInfo, type RetryPolicy } from './http.js'
import { sanitizeSchema, schemaProfileFor, type SchemaProfile } from './schema.js'
import { catalogHintsFor } from '../catalog-hints.js'

export { sanitizeSchema, schemaProfileFor, functionName, type SchemaProfile } from './schema.js'
export { parseUsage, resetsAtFromHeaders, scrub, scrubAll, parseDuration, safeErrorCode, ChatClient, type ChatMessage, type ChatTransport, type AuthSource } from './http.js'

/** Default base URLs per kind (custom has none: baseUrl is required). */
export const DEFAULT_BASE_URLS: Partial<Record<ProviderKind, string>> = {
  openai: 'https://api.openai.com/v1',
  openrouter: 'https://openrouter.ai/api/v1',
  gemini: 'https://generativelanguage.googleapis.com/v1beta/openai',
  ollama: 'http://127.0.0.1:11434/v1',
}

/** Model facts the adapter can use (a subset of the catalog's ModelInfo). */
export type ModelHints = Pick<ModelInfo, 'structuredOutput' | 'reasoning' | 'pricing' | 'contextWindow'>

export interface OpenAiCompatibleOptions {
  /** Config id (`providers.<id>`), used in ModelInfo.provider. */
  id?: string
  kind: ProviderKind
  baseUrl?: string
  /** Env var holding the key; omit for keyless endpoints (Ollama). */
  apiKeyEnv?: string
  env?: NodeJS.ProcessEnv
  fetchImpl?: typeof fetch
  /** Catalog pricing (USD / MTok) for 'estimated' cost; wins over modelInfoFor().pricing. */
  pricingFor?: (model: string) => Pricing | null | undefined
  /** Catalog facts (structured output, reasoning). */
  modelInfoFor?: (model: string) => Partial<ModelHints> | undefined
  retry?: Partial<RetryPolicy>
  requestTimeoutMs?: number
  random?: () => number
  /** Override for listModels() (e.g. provider/discovery). Default: GET {baseUrl}/models ids. */
  listModelsImpl?: (signal?: AbortSignal) => Promise<ModelInfo[]>
  extraHeaders?: Record<string, string>
  /** Model list URL when it is not `{baseUrl}/models` (absolute). */
  modelsUrl?: string
  /** Tool schema dialect; default from kind. */
  schemaDialect?: SchemaProfile
  /** 'unknown': never report a cost (flat-rate subscription presets; only call limits apply). */
  costMode?: 'auto' | 'unknown'
  /** Replaces the Chat Completions client (subscription logins: Responses transport, token-based auth). */
  transport?: ChatTransport
  /** ModelProvider.id (default 'openai-compatible'; subscription adapters reuse this class under their own id). */
  adapterId?: string
  /** Capability overrides. */
  capabilities?: Partial<ProviderCapabilities>
  /** Header carrying the conversation id; default: CommandCode-Session-Id for the Command Code host, else none. */
  sessionHeader?: string
}

const REASONING_EFFORT: Record<Effort, string> = { low: 'low', medium: 'medium', high: 'high', xhigh: 'high', max: 'high' }

export class OpenAiCompatibleProvider implements ModelProvider {
  readonly id: string
  readonly kind: ProviderKind
  readonly capabilities: ProviderCapabilities
  readonly baseUrl: string
  /** Header carrying the conversation id (Command Code Provider API), or undefined. */
  readonly sessionHeader: string | undefined
  private readonly client: ChatTransport
  private readonly profile: SchemaProfile

  constructor(private readonly o: OpenAiCompatibleOptions) {
    this.id = o.adapterId ?? 'openai-compatible'
    this.kind = o.kind
    const base = o.baseUrl ?? DEFAULT_BASE_URLS[o.kind] ?? (o.transport ? '' : undefined)
    if (base === undefined) throw new ProviderError('other', `openai-compatible provider '${o.id ?? o.kind}': baseUrl is required for kind '${o.kind}'`)
    this.baseUrl = base
    this.sessionHeader = o.sessionHeader ?? (o.transport ? undefined : sessionHeaderFor(base))
    this.profile = o.schemaDialect ?? schemaProfileFor(o.kind)
    this.capabilities = { webSearch: false, promptCache: o.kind === 'openai' || o.kind === 'openrouter' || o.kind === 'gemini', streamingInputPriority: true, subscriptionQuota: false, ...o.capabilities }
    this.client = o.transport ?? new ChatClient({
      baseUrl: base,
      apiKeyEnv: o.apiKeyEnv,
      env: o.env,
      fetchImpl: o.fetchImpl,
      retry: o.retry,
      requestTimeoutMs: o.requestTimeoutMs,
      random: o.random,
      extraHeaders: o.extraHeaders,
    })
  }

  /** Session header for one conversation (`id`, or a new UUID); undefined when this provider needs none. */
  sessionHeaders(id?: string): Record<string, string> | undefined {
    return this.sessionHeader ? { [this.sessionHeader]: id ?? randomUUID() } : undefined
  }

  /** Chat Completions transport (Anthropic gateway: one upstream call per translated Messages request). */
  get transport(): ChatTransport {
    return this.client
  }

  /** Tool schema dialect used for function `parameters`. */
  get schemaProfile(): SchemaProfile {
    return this.profile
  }

  private hints(model: string): Partial<ModelHints> {
    try {
      return this.o.modelInfoFor?.(model) ?? {}
    } catch {
      return {}
    }
  }

  pricing(model: string): Pricing | null {
    if (this.o.costMode === 'unknown') return null
    try {
      return this.o.pricingFor?.(model) ?? this.hints(model).pricing ?? null
    } catch {
      return null
    }
  }

  /** Görev 20 A22(3): the catalog marks this model as a reasoning model (sampling knobs are not sent). */
  isReasoning(model: string): boolean {
    return this.hints(model).reasoning === true
  }

  /** json_schema response_format: catalog says so, else assumed for the big hosted kinds + Ollama, not for custom. */
  supportsJsonSchema(model: string): boolean {
    const s = this.hints(model).structuredOutput
    if (typeof s === 'boolean') return s
    return this.kind !== 'custom' && this.kind !== 'anthropic'
  }

  /** Request body for complete() (the Anthropic gateway builds its own bodies). */
  buildBody(model: string, messages: ChatMessage[], extra: { effort?: Effort; jsonSchema?: object } = {}): Record<string, unknown> {
    const body: Record<string, unknown> = { model, messages, stream: false }
    if (extra.effort && this.hints(model).reasoning === true) {
      if (this.kind === 'openrouter') body.reasoning = { effort: REASONING_EFFORT[extra.effort] }
      else body.reasoning_effort = REASONING_EFFORT[extra.effort]
    }
    if (extra.jsonSchema && this.supportsJsonSchema(model)) {
      body.response_format = { type: 'json_schema', json_schema: { name: 'response', schema: sanitizeSchema(extra.jsonSchema, this.profile), strict: false } }
    }
    if (this.kind === 'openrouter') body.usage = { include: true }
    return body
  }

  async complete(req: CompleteRequest, onRetry?: (r: RetryInfo) => void): Promise<CompleteResult> {
    if (req.tools && req.tools !== 'none') throw new ProviderError('other', 'openai-compatible complete(): tool-using complete() is not supported yet (the player loop is the Claude Agent SDK)')
    const t0 = Date.now()
    let system = req.system
    if (req.jsonSchema && !this.supportsJsonSchema(req.model)) system = `${system}\n\nRespond with JSON only, matching this JSON Schema:\n${JSON.stringify(req.jsonSchema)}`
    const messages: ChatMessage[] = [...(system ? [{ role: 'system' as const, content: system }] : []), { role: 'user', content: req.prompt }]
    const resp = await this.client.post(this.buildBody(req.model, messages, { effort: req.effort, jsonSchema: req.jsonSchema }), req.signal, onRetry, this.sessionHeaders())
    const msg = resp.choices?.[0]?.message as { content?: unknown } | undefined
    if (!msg) throw new ProviderError('other', 'response has no choices')
    const c = msg.content
    const text = typeof c === 'string' ? c : Array.isArray(c) ? c.map((p: any) => (typeof p?.text === 'string' ? p.text : '')).join('') : ''
    const { usage, costUsd } = parseUsage(resp.usage)
    const model = typeof resp.model === 'string' && resp.model ? resp.model : req.model
    const end: TurnEnd = { usage, ...this.cost(usage, costUsd, this.pricing(model) ?? this.pricing(req.model)), model, apiCalls: 1, durationMs: Date.now() - t0 }
    return { text, end }
  }

  /** Turn cost: provider-reported > estimated > unknown; costMode 'unknown' always reports unknown. */
  cost(usage: Usage, providerUsd: number | null, pricing: Pricing | null): { costUsd: number | null; costSource: CostSource } {
    if (this.o.costMode === 'unknown') return { costUsd: null, costSource: 'unknown' }
    return resolveCost(usage, providerUsd, pricing)
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (this.o.listModelsImpl) return this.o.listModelsImpl(signal)
    if (!this.client.getJson) return []
    const body = (await this.client.getJson(this.o.modelsUrl ?? '/models', signal)) as { data?: unknown; models?: unknown } | null
    const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
    const fetchedAt = new Date().toISOString()
    const out: ModelInfo[] = []
    for (const r of rows as Array<Record<string, unknown>>) {
      const id = typeof r?.id === 'string' ? r.id : typeof r?.slug === 'string' ? r.slug : typeof r?.name === 'string' ? r.name.replace(/^models\//, '') : undefined
      if (!id || id.length > 256) continue
      out.push({ id, provider: this.o.id ?? this.kind, fetchedAt })
    }
    return out
  }
}

export const openAiCompatibleProviderPlugin = defineProvider(
  { id: 'openai-compatible', stability: 'experimental', capabilities: { complete: true, startAgent: false } },
  (cfg) =>
    new OpenAiCompatibleProvider({
      id: cfg.id,
      kind: cfg.kind,
      baseUrl: cfg.baseUrl,
      apiKeyEnv: cfg.apiKeyEnv,
      ...(cfg.modelsUrl ? { modelsUrl: cfg.modelsUrl } : {}),
      ...(cfg.schemaDialect ? { schemaDialect: cfg.schemaDialect } : {}),
      ...(cfg.costMode ? { costMode: cfg.costMode } : {}),
      // Görev 20 A4: catalog facts (pricing → 'estimated' cost for USD budgets, reasoning → reasoning_effort) from the
      // `mcmate models` cache. MCMATE_PROVIDER_CATALOG=0: no catalog (old behaviour).
      modelInfoFor: (model) => catalogHintsFor({ name: cfg.id, kind: cfg.kind }, model),
    }),
)
