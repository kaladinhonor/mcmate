// Scripted fake provider (TASARIM §2.3.3): unit tests and mixed role pairings without any server/key.
// Identity suffix selects the kind it pretends to be: 'fake:openai', 'fake:anthropic' (plain 'fake' → custom).
import type { ModelInfo } from './model-info.js'
import { defineProvider } from './registry.js'
import {
  ProviderError,
  resolveCost,
  type CompleteRequest,
  type CompleteResult,
  type ModelProvider,
  type Pricing,
  type ProviderCapabilities,
  type ProviderErrorKind,
  type ProviderKind,
  type ToolCall,
  type TurnEnd,
  type Usage,
} from './types.js'

export interface FakeStep {
  text?: string
  usage?: Partial<Usage>
  /** Provider-reported cost; omitted → estimated from `pricing`, else unknown. */
  costUsd?: number | null
  model?: string
  /** Wait before answering; honours req.signal (abort → ProviderError('aborted')). */
  delayMs?: number
  /** Inject a failure (rate_limit / auth / ...). */
  error?: { kind: ProviderErrorKind; message?: string; resetsAt?: number }
  /** Recorded tool calls (for future startAgent scenarios). */
  toolCalls?: ToolCall[]
  /** Number of API calls this step represents (default 1). */
  apiCalls?: number
}

export interface FakeProviderOptions {
  /** 'fake' | 'fake:openai' | 'fake:anthropic' | 'fake:<kind>' */
  id?: string
  script?: FakeStep[]
  models?: ModelInfo[]
  pricing?: Pricing | null
  capabilities?: Partial<ProviderCapabilities>
}

const KINDS: readonly ProviderKind[] = ['anthropic', 'openai', 'openrouter', 'gemini', 'ollama', 'custom']

/** 'fake:openai' → 'openai'; unknown/missing suffix → 'custom'. */
export function fakeKind(id: string): ProviderKind {
  const s = id.startsWith('fake:') ? id.slice(5) : ''
  return (KINDS as readonly string[]).includes(s) ? (s as ProviderKind) : 'custom'
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new ProviderError('aborted', 'aborted'))
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(t)
      reject(new ProviderError('aborted', 'aborted'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export class FakeProvider implements ModelProvider {
  readonly id: string
  readonly kind: ProviderKind
  readonly capabilities: ProviderCapabilities
  /** Every complete() request, in order (including failed ones). */
  readonly calls: CompleteRequest[] = []
  private readonly queue: FakeStep[]

  constructor(private readonly o: FakeProviderOptions = {}) {
    this.id = o.id ?? 'fake'
    this.kind = fakeKind(this.id)
    this.queue = [...(o.script ?? [])]
    this.capabilities = {
      webSearch: false,
      promptCache: false,
      streamingInputPriority: false,
      subscriptionQuota: false,
      ...o.capabilities,
    }
  }

  /** Append scripted answers. */
  push(...steps: FakeStep[]): this {
    this.queue.push(...steps)
    return this
  }

  get remaining(): number {
    return this.queue.length
  }

  async listModels(signal?: AbortSignal): Promise<ModelInfo[]> {
    if (signal?.aborted) throw new ProviderError('aborted', 'aborted')
    return [...(this.o.models ?? [])]
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    this.calls.push(req)
    const t0 = Date.now()
    if (req.signal.aborted) throw new ProviderError('aborted', 'aborted')
    const step = this.queue.shift()
    if (!step) throw new ProviderError('other', `${this.id}: script exhausted`)
    if (step.delayMs && step.delayMs > 0) await sleep(step.delayMs, req.signal)
    if (step.error) throw new ProviderError(step.error.kind, step.error.message ?? step.error.kind, step.error.resetsAt)
    const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...step.usage }
    const cost = resolveCost(usage, step.costUsd, this.o.pricing)
    const end: TurnEnd = {
      usage,
      ...cost,
      model: step.model ?? req.model,
      apiCalls: step.apiCalls ?? 1,
      durationMs: Date.now() - t0,
    }
    return { text: step.text ?? '', end }
  }
}

export const fakeProviderPlugin = defineProvider(
  { id: 'fake', stability: 'stable', capabilities: { complete: true, startAgent: false } },
  (cfg) => new FakeProvider({ id: cfg.id.startsWith('fake') ? cfg.id : `fake:${cfg.kind}` }),
)
