// Provider layer contract (Görev 12 B1, TASARIM §2.2; kod-envanteri A9).
// SDK-free: nothing here imports @anthropic-ai/claude-agent-sdk. Adapters (claude-agent, fake,
// later openai-compatible) implement ModelProvider; roles (player/advisor/researcher/summarizer)
// pick a provider + model independently (roles.ts).
import type { ModelInfo, ModelPricing, ProviderKind } from './model-info.js'

export type { ModelInfo, ModelPricing, ProviderKind }

export type Role = 'player' | 'advisor' | 'researcher' | 'summarizer'
export const ROLES: readonly Role[] = Object.freeze(['player', 'advisor', 'researcher', 'summarizer'] as const)

/**
 * Adapter ids. 'cli-subprocess' runs the user's own logged-in official CLI (complete() only).
 * 'chatgpt-login' / 'copilot-login' are subscription-login adapters (opt-in, experimental; see subscription.ts).
 */
export type AdapterId =
  | 'claude-agent'
  | 'openai-compatible'
  | 'fake'
  | 'cli-subprocess'
  | 'chatgpt-login'
  | 'copilot-login'
  /** Task 15: the user's logged-in harness run headless as the player (provider/harness/; experimental). */
  | 'opencode-serve'
  | 'codex-app-server'
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** Token usage (same shape as advisor.ts `Kullanim`). Always a DELTA for one turn / one complete(). */
export interface Usage {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
}

export type CostSource = 'provider' | 'estimated' | 'unknown'
export type ProviderErrorKind = 'rate_limit' | 'auth' | 'billing' | 'max_turns' | 'aborted' | 'other'

export interface TurnEnd {
  /** Delta usage of this turn (not cumulative). */
  usage: Usage
  /** Delta cost; null when unknown (USD limits can't apply, only call limits). */
  costUsd: number | null
  costSource: CostSource
  model: string
  /** Distinct model API calls in this turn (unique assistant message ids). */
  apiCalls: number
  durationMs: number
  error?: { kind: ProviderErrorKind; message: string; resetsAt?: number }
}

export interface ToolCall {
  id: string
  name: string
  input: unknown
}

export interface CompleteRequest {
  system: string
  prompt: string
  model: string
  effort?: Effort
  signal: AbortSignal
  /** Default 'none' (single-shot, tool-less). */
  tools?: 'none' | { web: boolean; maxTurns: number }
  /**
   * Optional JSON Schema (draft-07) for the answer. claude-agent: SDK `outputFormat` (StructuredOutput tool); the text
   * of CompleteResult is then the JSON of the validated object. Other providers ignore it (the caller still parses).
   */
  jsonSchema?: object
  /** Optional provider-side spend cap for this one call (USD). claude-agent: SDK `maxBudgetUsd`. Others ignore it. */
  maxBudgetUsd?: number
}

export interface CompleteResult {
  text: string
  end: TurnEnd
  toolCounts?: Record<string, number>
  webSearches?: number
}

export interface ProviderCapabilities {
  webSearch: boolean
  promptCache: boolean
  streamingInputPriority: boolean
  subscriptionQuota: boolean
}

/**
 * Providers are complete()-only. The player loop is the Claude Agent SDK (supervisor.ts), optionally behind the
 * Anthropic translation gateway or a harness driver. The SDK-free player loop (`startAgent()`, OpenAiAgentSession +
 * McpPool) was removed in G22 (history: tag gorev22-oncesi). Plugin manifests may still carry the free-form
 * capability `startAgent: false` (always false; kept so existing third-party manifests stay valid).
 */
export interface ModelProvider {
  /** Adapter id: 'claude-agent' | 'openai-compatible' | 'fake' (fake may carry a suffix: 'fake:openai'). */
  readonly id: string
  readonly kind: ProviderKind
  readonly capabilities: ProviderCapabilities
  listModels(signal?: AbortSignal): Promise<ModelInfo[]>
  complete(req: CompleteRequest): Promise<CompleteResult>
}

export interface RoleConfig {
  /** Key into `providers`. */
  provider: string
  model: string | 'auto'
  effort?: Effort
  autoUpgrade?: boolean
}
export type RolesConfig = Partial<Record<Role, RoleConfig>>

export interface ProviderConfig {
  kind: ProviderKind
  adapter: AdapterId
  /** claude-agent only: 'claude-login' (subscription, keys stripped) | 'api-key'. */
  auth?: 'claude-login' | 'api-key'
  /** Name of the env var holding the key (never the key itself). */
  apiKeyEnv?: string
  baseUrl?: string
  /** Preset id: presets/providers/<id>.json (openai-compatible) or presets/cli/<id>.json (cli-subprocess). */
  preset?: string
  /** openai-compatible: model list URL when it is not `{baseUrl}/models`. */
  modelsUrl?: string
  /** openai-compatible: tool schema dialect (default from kind: gemini → 'gemini', else 'openai'). */
  schemaDialect?: 'openai' | 'gemini'
  /** 'unknown' forces costSource unknown (flat-rate subscriptions: only call limits apply). Default 'auto'. */
  costMode?: 'auto' | 'unknown'
  /** Subscription-login opt-in (TASARIM §20.B). Required for claude-login, chatgpt-login, copilot-login. */
  subscriptionLogin?: { acceptedRisk: boolean; acceptedAt?: string }
  /**
   * chatgpt-login / copilot-login: login endpoint overrides (tests, proxies). `auth`: OAuth issuer (ChatGPT) or
   * GitHub web base (Copilot device flow); `exchange`: Copilot token exchange URL. `baseUrl` overrides the model endpoint.
   */
  loginUrls?: { auth?: string; exchange?: string }
  /** copilot-login: wire protocol (default 'chat'; 'responses' for models that only accept the Responses API). */
  wire?: 'chat' | 'responses'
  /** cli-subprocess only: overrides merged over the CLI preset. */
  cli?: { command?: string; args?: string[]; timeoutSec?: number }
  /** opencode-serve / codex-app-server only: harness binary and start options (provider/harness/). */
  harness?: { command?: string; args?: string[]; startupTimeoutSec?: number }
}

/** USD per million tokens (= model-info.ts ModelPricing). Missing cache prices fall back to the input price (conservative). */
export type Pricing = ModelPricing

/**
 * Pure cost estimate: catalog price × tokens, cache read/write priced separately (TASARIM §2.4).
 * null when pricing is unknown (→ costSource 'unknown'; USD limit can't apply). Rounded to 6 decimals.
 */
export function estimateCost(usage: Usage, pricing: Pricing | null | undefined): number | null {
  if (!pricing) return null
  const p = (v: number | undefined) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null)
  const pin = p(pricing.inPerMTok)
  const pout = p(pricing.outPerMTok)
  if (pin === null || pout === null) return null
  const n = (v: number) => (Number.isFinite(v) && v > 0 ? v : 0)
  const usd =
    (n(usage.input) * pin +
      n(usage.output) * pout +
      n(usage.cacheRead) * (p(pricing.cacheReadPerMTok) ?? pin) +
      n(usage.cacheWrite) * (p(pricing.cacheWritePerMTok) ?? pin)) /
    1_000_000
  return Number(usd.toFixed(6))
}

/** Cost + source for a turn: provider-reported value wins, else estimate, else unknown. */
export function resolveCost(usage: Usage, providerUsd: number | null | undefined, pricing?: Pricing | null): { costUsd: number | null; costSource: CostSource } {
  if (typeof providerUsd === 'number' && Number.isFinite(providerUsd) && providerUsd >= 0) return { costUsd: providerUsd, costSource: 'provider' }
  const est = estimateCost(usage, pricing)
  return est === null ? { costUsd: null, costSource: 'unknown' } : { costUsd: est, costSource: 'estimated' }
}

/** Typed provider error (rate_limit / auth / ...). */
export class ProviderError extends Error {
  constructor(
    readonly kind: ProviderErrorKind,
    message: string,
    readonly resetsAt?: number,
  ) {
    super(message)
    this.name = 'ProviderError'
  }
}
