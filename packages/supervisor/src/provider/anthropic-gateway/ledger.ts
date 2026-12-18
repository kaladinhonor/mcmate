// Usage ledger of the Anthropic translation gateway: one entry per upstream request (tokens, cost, cost source).
// The supervisor reads per-turn cost with takeCostDelta() (budgets, logs) because the Claude CLI prices non-Claude
// model names with its own table (wrong or zero), while the gateway knows the provider's pricing.
import type { CostSource, Usage } from '../types.js'

export interface LedgerEntry {
  at: number
  /** Model the client asked for (e.g. a haiku-class side-task model). */
  requestedModel: string
  /** Model sent upstream. */
  model: string
  usage: Usage
  costUsd: number | null
  costSource: CostSource
  durationMs: number
  /** HTTP status returned to the client. */
  status: number
  stream: boolean
}

export interface LedgerTotals {
  requests: number
  errors: number
  usage: Usage
  /** Sum of known costs (estimated + provider-reported). */
  costUsd: number
  /** Requests whose cost could not be determined (no pricing, no provider cost). */
  unknownCostRequests: number
  bySource: Record<CostSource, number>
}

const MAX_ENTRIES = 500

export class UsageLedger {
  private readonly entries: LedgerEntry[] = []
  private readonly t: LedgerTotals = {
    requests: 0,
    errors: 0,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    costUsd: 0,
    unknownCostRequests: 0,
    bySource: { provider: 0, estimated: 0, unknown: 0 },
  }
  private pendingUsd = 0
  private pendingSources = new Set<CostSource>()
  private lastSource: CostSource = 'unknown'

  constructor(private readonly onEntry?: (e: LedgerEntry) => void) {}

  record(e: LedgerEntry): void {
    this.entries.push(e)
    if (this.entries.length > MAX_ENTRIES) this.entries.shift()
    const t = this.t
    t.requests++
    if (e.status >= 400) t.errors++
    t.usage.input += e.usage.input
    t.usage.output += e.usage.output
    t.usage.cacheRead += e.usage.cacheRead
    t.usage.cacheWrite += e.usage.cacheWrite
    if (e.status < 400) {
      t.bySource[e.costSource]++
      this.pendingSources.add(e.costSource)
      if (e.costUsd !== null) {
        t.costUsd = Number((t.costUsd + e.costUsd).toFixed(6))
        this.pendingUsd += e.costUsd
      } else t.unknownCostRequests++
    }
    try {
      this.onEntry?.(e)
    } catch {
      /* logging must not break the request path */
    }
  }

  /** Known cost (USD) recorded since the previous call; also fixes `lastDeltaSource`. */
  takeCostDelta(): number {
    const d = Number(this.pendingUsd.toFixed(6))
    const s = this.pendingSources
    this.lastSource = s.size === 0 ? this.lastSource : s.has('unknown') && d === 0 ? 'unknown' : s.size === 1 && s.has('provider') ? 'provider' : d > 0 || s.has('estimated') ? 'estimated' : 'unknown'
    this.pendingUsd = 0
    this.pendingSources = new Set()
    return d
  }

  /** Cost source of the last takeCostDelta() window ('estimated' when sources were mixed). */
  get lastDeltaSource(): CostSource {
    return this.lastSource
  }

  totals(): LedgerTotals {
    return { ...this.t, usage: { ...this.t.usage }, bySource: { ...this.t.bySource } }
  }

  recent(n = 20): LedgerEntry[] {
    return this.entries.slice(-n)
  }
}
