// Player model routing for the Claude Agent SDK loop (Görev 15).
//  - claude-agent player: the SDK talks to Anthropic itself; this returns the auth env (authEnv) because
//    buildChildEnv() strips ANTHROPIC_API_KEY from the inherited environment (an `api-key` player had no key before).
//  - openai-compatible / chatgpt-login / copilot-login player (experimental): starts the loopback Anthropic
//    translation gateway (anthropic-gateway/) and returns ANTHROPIC_BASE_URL + ANTHROPIC_AUTH_TOKEN (+ model names) for
//    the CLI child, plus the gateway's usage ledger so budgets use the provider's pricing.
//    Both modes above also return CLAUDE_CONFIG_DIR (isolated folder) unless the player uses the subscription login.
//  - harness adapters (opencode-serve, codex-app-server) and missing player: nothing to do here.
import { authEnv, claudeConfigDirFor } from './claude-agent.js'
import { createProviderRegistry } from './builtin.js'
import type { ProviderPlugin, Registry } from './registry.js'
import { GATEWAY_PLAYER_ADAPTERS, resolveRoles, type RolesSource } from './roles.js'
import { startAnthropicGateway, UsageLedger, type AnthropicGateway, type GatewayAdmit, type GatewayUpstream, type LedgerEntry } from './anthropic-gateway/index.js'
import { ProviderError } from './types.js'

export { GATEWAY_PLAYER_ADAPTERS }

export interface PlayerCost {
  /** USD recorded since the previous call (budget delta for one SDK result). */
  takeDelta(): number
  /** Cost source of the last delta: provider | estimated | unknown. */
  readonly source: string
}

export interface PlayerGateway {
  mode: 'gateway' | 'claude-agent' | 'none'
  /** Extra env for the Claude CLI child (merged over buildChildEnv output). May contain secrets: never log values. */
  env: Record<string, string>
  ledger?: UsageLedger
  playerCost?: PlayerCost
  gateway?: AnthropicGateway
  close(): Promise<void>
}

export interface PlayerGatewayOptions {
  registry?: Registry<ProviderPlugin>
  /** Per-request gateway log line (no content, no secrets). */
  log?: (o: Record<string, unknown>) => void
  onEntry?: (e: LedgerEntry) => void
  /** Test injection: replaces the provider built from the registry. */
  upstream?: GatewayUpstream
  /**
   * Release fix 26 (Y13): day/month budget check before every upstream call. Gets the gateway cost (USD) that the
   * supervisor has not booked yet (recorded since the last takeDelta) and answers with a refusal or null. The
   * supervisor's runtime policy provides it (index.ts); without it only the hourly gate applies.
   */
  spendCheck?: SpendCheck
}

/** See PlayerGatewayOptions.spendCheck. */
export type SpendCheck = (pendingUsd: number) => { message: string; retryAfterSec?: number } | null

function isUpstream(p: unknown): p is GatewayUpstream {
  const x = p as Partial<GatewayUpstream> | null
  return !!x && typeof x.buildBody === 'function' && typeof x.pricing === 'function' && typeof x.cost === 'function' && !!x.transport && typeof x.schemaProfile === 'string'
}

/** MCMATE_PLAYER_MODEL_ALIASES: JSON object, requested model → upstream model; keys haiku/sonnet/opus/small also set the CLI's default model names. */
export function parseAliases(raw: string | undefined): Record<string, string> {
  if (!raw?.trim()) return {}
  let v: unknown
  try {
    v = JSON.parse(raw)
  } catch {
    throw new ProviderError('other', 'MCMATE_PLAYER_MODEL_ALIASES must be a JSON object of model names')
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw new ProviderError('other', 'MCMATE_PLAYER_MODEL_ALIASES must be a JSON object of model names')
  const out: Record<string, string> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) if (typeof val === 'string' && val.trim()) out[k] = val.trim()
  return out
}

const HOUR_MS = 3_600_000

/**
 * Görev 20 C30: hourly player budget (`budgets.player.maxCallsPerHour` / `maxUsdPerHour`) enforced before every upstream
 * call. The supervisor checks the same limits only when an SDK turn ends, so a long tool chain could overrun them inside
 * one turn. Rolling one-hour window over this gateway's own calls and known costs. MCMATE_GATEWAY_BUDGET_GATE=0: off.
 *
 * Release fix 26 (Y13): `o.spendCheck` adds the day/month budget (budgets.dailyUsd / monthlyUsd) to the same
 * admission: it gets the cost recorded since `taken()` (the supervisor booked everything before that) and may refuse
 * the call. With a spendCheck the gate exists even when no hourly limit is set.
 */
export function budgetGate(
  budget: { maxCallsPerHour?: number; maxUsdPerHour?: number } | undefined,
  now: () => number = Date.now,
  o: { spendCheck?: SpendCheck } = {},
): { admit: GatewayAdmit; record: (e: LedgerEntry) => void; taken: () => void } | undefined {
  const maxCalls = typeof budget?.maxCallsPerHour === 'number' && budget.maxCallsPerHour > 0 ? budget.maxCallsPerHour : undefined
  const maxUsd = typeof budget?.maxUsdPerHour === 'number' && budget.maxUsdPerHour > 0 ? budget.maxUsdPerHour : undefined
  if (maxCalls === undefined && maxUsd === undefined && !o.spendCheck) return undefined
  const calls: number[] = []
  const costs: Array<{ at: number; usd: number }> = []
  /** Known cost recorded since the supervisor last took the delta (not in the spend ledger yet). */
  let untaken = 0
  const prune = (t: number) => {
    while (calls.length && t - calls[0]! >= HOUR_MS) calls.shift()
    while (costs.length && t - costs[0]!.at >= HOUR_MS) costs.shift()
  }
  const wait = (since: number, t: number) => Math.max(1, Math.ceil((since + HOUR_MS - t) / 1000))
  return {
    admit: () => {
      const t = now()
      prune(t)
      if (maxCalls !== undefined && calls.length >= maxCalls) return { ok: false, retryAfterSec: wait(calls[0]!, t), message: `player hourly call budget reached (${maxCalls}/h)` }
      const usd = costs.reduce((a, c) => a + c.usd, 0)
      if (maxUsd !== undefined && usd >= maxUsd) return { ok: false, retryAfterSec: wait(costs[0]!.at, t), message: `player hourly spend limit reached ($${maxUsd}/h)` }
      // Y13: day/month budget with this turn's un-booked gateway cost. A check that throws refuses (fail closed).
      if (o.spendCheck) {
        let r: ReturnType<SpendCheck>
        try {
          r = o.spendCheck(untaken)
        } catch {
          r = { message: 'player spend check failed' }
        }
        if (r) return { ok: false, retryAfterSec: Math.max(1, Math.ceil(r.retryAfterSec ?? 60)), message: r.message }
      }
      calls.push(t)
      return { ok: true }
    },
    record: (e) => {
      if (typeof e.costUsd === 'number' && e.costUsd > 0) {
        costs.push({ at: now(), usd: e.costUsd })
        untaken += e.costUsd
      }
    },
    taken: () => {
      untaken = 0
    },
  }
}

const NONE: PlayerGateway = { mode: 'none', env: {}, close: async () => {} }

export async function startPlayerGateway(source: RolesSource, env: NodeJS.ProcessEnv = process.env, o: PlayerGatewayOptions = {}): Promise<PlayerGateway> {
  if (!source.roles?.player) return NONE
  const player = resolveRoles(source).player
  const p = player.provider
  if (p.adapter === 'claude-agent') return { mode: 'claude-agent', env: authEnv(p, env), close: async () => {} }
  if (!GATEWAY_PLAYER_ADAPTERS.has(p.adapter)) return NONE
  const model = player.model
  if (!model || model === 'auto') throw new ProviderError('other', `roles.player: provider '${p.id}' runs through the translation gateway and needs a concrete model name (not 'auto')`)
  const provider = o.upstream ?? (o.registry ?? createProviderRegistry()).require(p.adapter).create(p)
  if (!isUpstream(provider)) throw new ProviderError('other', `roles.player: adapter ${p.adapter} cannot be used through the translation gateway`)
  const aliases = parseAliases(env.MCMATE_PLAYER_MODEL_ALIASES)
  const cap = Number(env.MCMATE_GATEWAY_MAX_TOKENS)
  const budget = (source as { budgets?: { player?: { maxCallsPerHour?: number; maxUsdPerHour?: number } } }).budgets?.player
  // MCMATE_BUDGET_MIDTURN=0 keeps the hourly gate and drops the day/month check (old behaviour).
  const spendCheck = env.MCMATE_BUDGET_MIDTURN === '0' ? undefined : o.spendCheck
  const gate = env.MCMATE_GATEWAY_BUDGET_GATE === '0' ? undefined : budgetGate(budget, Date.now, spendCheck ? { spendCheck } : {})
  // Release fix 26 (B1): the CLI child of a gateway player never reads the OS profile's Claude login. Resolved before
  // the gateway starts so a folder error leaves no listener behind. MCMATE_CLAUDE_CONFIG_DIR=home: old behaviour.
  const configDir = claudeConfigDirFor(undefined, { gateway: true, env })
  const ledger = new UsageLedger((e) => {
    gate?.record(e)
    o.onEntry?.(e)
  })
  const gateway = await startAnthropicGateway({
    upstream: provider,
    model,
    aliases,
    ...(player.effort ? { effort: player.effort } : {}),
    ...(Number.isFinite(cap) && cap > 0 ? { maxTokensCap: Math.floor(cap) } : {}),
    ledger,
    ...(gate ? { admit: gate.admit } : {}),
    ...(o.log ? { log: o.log } : {}),
  })
  const small = aliases.small ?? aliases.haiku ?? model
  return {
    mode: 'gateway',
    env: {
      ANTHROPIC_BASE_URL: gateway.url,
      ANTHROPIC_AUTH_TOKEN: gateway.authToken,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: aliases.haiku ?? model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: aliases.sonnet ?? model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: aliases.opus ?? model,
      ANTHROPIC_SMALL_FAST_MODEL: small,
      CLAUDE_CODE_SUBAGENT_MODEL: model,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      DISABLE_TELEMETRY: '1',
      DISABLE_ERROR_REPORTING: '1',
      ...(configDir ? { CLAUDE_CONFIG_DIR: configDir } : {}),
    },
    ledger,
    playerCost: {
      takeDelta: () => {
        gate?.taken()
        return ledger.takeCostDelta()
      },
      get source() {
        return ledger.lastDeltaSource
      },
    },
    gateway,
    close: () => gateway.close(),
  }
}
