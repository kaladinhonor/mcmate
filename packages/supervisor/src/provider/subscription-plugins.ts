// Portions adapted from opencodex (https://github.com/lidge-jun/opencodex) v2.100.27, Copyright (c) 2026 opencodex contributors, MIT License. See THIRD_PARTY_NOTICES.md.
// Source (commit cbf9de29): src/providers/openai-forward-destination.ts:1 (ChatGPT subscription Responses endpoint),
// src/codex/warmup.ts:31-33, 250-265 (request headers / body shape, default model ids). Modified for mc-ai.
//
// Subscription-login adapters (TASARIM §20.B): opt-in (`subscriptionLogin.acceptedRisk: true`), experimental.
// claude-login goes through the claude-agent adapter (auth 'claude-login', same opt-in check there).
//  - chatgpt-login: "Sign in with ChatGPT" tokens (auth/chatgpt.ts, auto refresh) → Responses API at the ChatGPT
//    Codex endpoint (the endpoint opencodex uses for ChatGPT subscriptions), via the Responses transport
//    (openai-compatible/responses.ts). complete() reuses the openai-compatible adapter.
//  - copilot-login: GitHub device login (auth/copilot.ts) → short-lived Copilot token → Copilot's OpenAI-compatible
//    chat endpoint (or its Responses endpoint with `wire: "responses"`), same adapter.
// Flat-rate subscriptions: costSource is always 'unknown' (only call limits apply). Tokens live only in the local
// secrets store (auth/store.ts) and never appear in errors or logs (safeErrors: HTTP status + allowlisted code).
// Antigravity internal endpoints: intentionally absent (no adapter, no code path).
import type { ModelInfo } from './model-info.js'
import { ChatGptAuth, SecretsStore } from './auth/chatgpt.js'
import { CopilotAuth } from './auth/copilot.js'
import { defaultSecretsFile, SECRETS_KEYS } from './auth/store.js'
import { ChatClient } from './openai-compatible/http.js'
import { OpenAiCompatibleProvider } from './openai-compatible/index.js'
import { ResponsesTransport } from './openai-compatible/responses.js'
import { defineProvider, type ProviderPlugin } from './registry.js'
import { requireSubscriptionOptIn } from './subscription.js'
import { ProviderError, type ProviderConfig } from './types.js'

/** ChatGPT subscription model endpoint (Responses API; `{base}/responses`). */
export const CHATGPT_CODEX_BASE_URL = 'https://chatgpt.com/backend-api/codex'
/** Seed list for `models` (the subscription roster endpoint is not used); any id the account allows works. */
export const CHATGPT_SEED_MODELS: readonly string[] = Object.freeze(['gpt-5.5', 'gpt-5.6-luna'])
const DEFAULT_INSTRUCTIONS = 'You are a helpful assistant.'

/** Kept for callers that still import it; subscription logins are available now. */
export class NotYetAvailableError extends ProviderError {
  constructor(message: string) {
    super('other', message)
    this.name = 'NotYetAvailableError'
  }
}

/** Test / embedding hooks for the subscription adapters (defaults: real fetch, secrets file of the install). */
export interface SubscriptionDeps {
  secretsFile?: string
  fetchImpl?: typeof fetch
  now?: () => number
  env?: NodeJS.ProcessEnv
  random?: () => number
  retry?: { max?: number; baseDelayMs?: number; maxDelayMs?: number }
  /** Device-flow poll wait (tests). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

type Cfg = ProviderConfig & { id: string }

function store(deps: SubscriptionDeps): SecretsStore {
  return new SecretsStore(deps.secretsFile ?? defaultSecretsFile(deps.env ?? process.env))
}

/**
 * Görev 20 A24(1): OAuth client ids. The defaults in auth/chatgpt.ts and auth/copilot.ts are the PUBLIC client ids of
 * the official Codex CLI and the VS Code GitHub app (public OAuth clients: no secret, PKCE / device flow); they are not
 * credentials. Using them from a third-party tool may conflict with the provider's terms, which is why subscription
 * logins stay an explicit, warned opt-in (`subscriptionLogin.acceptedRisk` + the risk phrase). Deployments that have
 * their own registered client set MCMATE_CHATGPT_CLIENT_ID / MCMATE_COPILOT_CLIENT_ID instead.
 */
function clientIdFrom(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const v = env[name]?.trim()
  return v && /^[A-Za-z0-9._-]{1,128}$/.test(v) ? v : undefined
}

export function chatGptAuthFor(cfg: Pick<Cfg, 'loginUrls'>, deps: SubscriptionDeps = {}): ChatGptAuth {
  const clientId = clientIdFrom(deps.env ?? process.env, 'MCMATE_CHATGPT_CLIENT_ID')
  return new ChatGptAuth({ store: store(deps), key: SECRETS_KEYS.chatgpt, issuer: cfg.loginUrls?.auth, fetchImpl: deps.fetchImpl, now: deps.now, ...(clientId ? { clientId } : {}) })
}

export function copilotAuthFor(cfg: Pick<Cfg, 'loginUrls' | 'baseUrl'>, deps: SubscriptionDeps = {}): CopilotAuth {
  const clientId = clientIdFrom(deps.env ?? process.env, 'MCMATE_COPILOT_CLIENT_ID')
  return new CopilotAuth({
    ...(clientId ? { clientId } : {}),
    store: store(deps),
    key: SECRETS_KEYS.copilot,
    githubUrl: cfg.loginUrls?.auth,
    tokenExchangeUrl: cfg.loginUrls?.exchange,
    apiBaseUrl: cfg.baseUrl,
    fetchImpl: deps.fetchImpl,
    now: deps.now,
    sleep: deps.sleep,
  })
}

/** chatgpt-login provider (opt-in checked). */
export function createChatGptLoginProvider(cfg: Cfg, deps: SubscriptionDeps = {}): OpenAiCompatibleProvider {
  requireSubscriptionOptIn(cfg)
  const auth = chatGptAuthFor(cfg, deps)
  const baseUrl = cfg.baseUrl ?? CHATGPT_CODEX_BASE_URL
  const transport = new ResponsesTransport({
    baseUrl,
    auth: auth.authSource(),
    safeErrors: true,
    stream: true,
    defaultInstructions: DEFAULT_INSTRUCTIONS,
    // The ChatGPT Codex endpoint rejects `max_output_tokens` (Görev 20 A22(4): only other Responses endpoints get it).
    maxOutputTokens: false,
    fetchImpl: deps.fetchImpl,
    random: deps.random,
    retry: deps.retry,
  })
  return new OpenAiCompatibleProvider({
    id: cfg.id,
    adapterId: 'chatgpt-login',
    kind: cfg.kind ?? 'openai',
    baseUrl,
    transport,
    costMode: 'unknown',
    capabilities: { promptCache: true, subscriptionQuota: false },
    // Subscription models are reasoning models: map `effort` to Responses `reasoning.effort`.
    modelInfoFor: () => ({ reasoning: true, structuredOutput: true }),
    listModelsImpl: async (): Promise<ModelInfo[]> => {
      const fetchedAt = new Date().toISOString()
      return CHATGPT_SEED_MODELS.map((id) => ({ id, provider: cfg.id, fetchedAt }))
    },
  })
}

/** copilot-login provider (opt-in checked). */
export function createCopilotLoginProvider(cfg: Cfg, deps: SubscriptionDeps = {}): OpenAiCompatibleProvider {
  requireSubscriptionOptIn(cfg)
  const auth = copilotAuthFor(cfg, deps)
  const common = { baseUrl: cfg.baseUrl ?? '', auth: auth.authSource(), safeErrors: true, fetchImpl: deps.fetchImpl, random: deps.random, retry: deps.retry }
  const transport = cfg.wire === 'responses' ? new ResponsesTransport({ ...common, stream: false }) : new ChatClient(common)
  return new OpenAiCompatibleProvider({
    id: cfg.id,
    adapterId: 'copilot-login',
    kind: cfg.kind ?? 'custom',
    baseUrl: cfg.baseUrl,
    transport,
    costMode: 'unknown',
    schemaDialect: cfg.schemaDialect ?? 'openai',
    ...(cfg.modelsUrl ? { modelsUrl: cfg.modelsUrl } : {}),
  })
}

export const chatGptLoginProviderPlugin = defineProvider(
  { id: 'chatgpt-login', stability: 'experimental', capabilities: { complete: true, startAgent: false, subscriptionLogin: true } },
  (cfg) => createChatGptLoginProvider(cfg),
)

export const copilotLoginProviderPlugin = defineProvider(
  { id: 'copilot-login', stability: 'experimental', capabilities: { complete: true, startAgent: false, subscriptionLogin: true } },
  (cfg) => createCopilotLoginProvider(cfg),
)

export const subscriptionLoginPlugins: readonly ProviderPlugin[] = Object.freeze([chatGptLoginProviderPlugin, copilotLoginProviderPlugin])
