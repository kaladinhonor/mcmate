// Görev 18: the supervisor's advisor and idle-nudge logic for plugin mode (MCMATE_PLUGIN_MODE=1).
// In plugin mode there is no supervisor process: the harness (OpenCode, Claude Code, ...) runs the player model and the
// small event hub (tools/mcmate/event-hub.mjs) runs in the background. The hub imports this module from
// supervisor/dist so the advisor uses the same role/provider layer (roles.advisor -> providers -> adapter registry),
// the same advisor prompt, plan parser and plan sanitiser, and the idle nudge uses the same blocking rules
// (durtuEngeli) and hints (durtuIpucu) as the standalone supervisor. Nothing here starts a process or reads a secret:
// provider adapters read their key from the env var named by `apiKeyEnv` per request.
import { DANISMAN_SISTEM_ISTEMI, danismaIstemi, saglayiciCagirici, type Cagirici } from './advisor/prompt.js'
import { arastirIpucu, planAyristir, planTemizleAyrintili, planMetni, type Plan } from './advisor/plan.js'
import { DANISMAN_VARSAYILAN, kirp, koordinatSil } from './advisor/rules.js'
import { createProviderRegistry } from './provider/builtin.js'
import { resolveProvider } from './provider/roles.js'
import type { ProviderConfig } from './provider/types.js'
import { durtuEngeli, durtuIpucu, type McpDurum } from './status.js'
import path from 'node:path'
import { kurulumKokuBul } from './config.js'
import { policyTimeZone } from './play-hours.js'
import { SpendLedger } from './spend-ledger.js'

const HOUR_MS = 3_600_000

// ---------------------------------------------------------------- advisor

export interface PluginAdvisorSettings {
  enabled: boolean
  /** Max consultations in a rolling hour (advisor.budgetPerHour; 0 = none). */
  budgetPerHour: number
  /** Max advisor spend in a rolling hour (advisor.maxUsdPerHour); undefined = only the call budget. */
  maxUsdPerHour?: number
  /** Min seconds between two consultations (advisor.minIntervalSec). */
  minIntervalSec: number
  timeoutSec: number
  model: string
  effort: 'low' | 'medium' | 'high'
  /**
   * Release fix 26 (Y19): USD ceiling of one consultation (advisor.maxUsdPerCall, default 0.10; 0 = none). Passed to
   * the provider as maxBudgetUsd and held as a reserve against the budgets until the call's real cost is known.
   */
  maxUsdPerCall?: number
}

/** The parts of the English settings this module reads (settings/schema.ts). */
export interface CompanionSettingsSource {
  botName?: string
  language?: string
  advisor?: { enabled?: boolean; budgetPerHour?: number; maxUsdPerHour?: number; minIntervalSec?: number; timeoutSec?: number; maxUsdPerCall?: number }
  roles?: { player?: { provider: string; model?: string; effort?: string }; advisor?: { provider: string; model?: string; effort?: string } }
  providers?: Record<string, ProviderConfig>
  autonomy?: { enabled?: boolean; idleSec?: number; goals?: string[] }
  /** Görev 20 (B2): day/month budgets; plugin mode records (and enforces) only the advisor's spend. */
  budgets?: { dailyUsd?: number; monthlyUsd?: number }
}

export interface ResolvedPluginAdvisor {
  settings: PluginAdvisorSettings
  /** Provider config of the advisor role (roles.advisor, else roles.player). Absent: `problem` says why. */
  provider?: ProviderConfig & { id: string }
  problem?: string
}

const num = (v: unknown, d: number, min: number, max: number): number => (typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d)

/**
 * Settings → advisor settings + provider. Same defaults as the supervisor (DANISMAN_VARSAYILAN); MCMATE_ADVISOR=0 turns
 * it off like in standalone mode. A role with model 'auto' only works for claude-agent (the supervisor's default model).
 */
export function resolvePluginAdvisor(s: CompanionSettingsSource, env: NodeJS.ProcessEnv = process.env): ResolvedPluginAdvisor {
  const d = DANISMAN_VARSAYILAN
  const a = s.advisor ?? {}
  const role = s.roles?.advisor ?? s.roles?.player
  const effort = role?.effort === 'low' || role?.effort === 'medium' || role?.effort === 'high' ? role.effort : d.effort
  const settings: PluginAdvisorSettings = {
    enabled: a.enabled !== false && env.MCMATE_ADVISOR !== '0',
    budgetPerHour: Math.round(num(a.budgetPerHour, d.saatlikEnCok, 0, 30)),
    ...(typeof a.maxUsdPerHour === 'number' && a.maxUsdPerHour > 0 ? { maxUsdPerHour: a.maxUsdPerHour } : {}),
    minIntervalSec: num(a.minIntervalSec, d.aralikSn, 0, 3600),
    timeoutSec: num(a.timeoutSec, d.zamanAsimiSn, 5, 180),
    maxUsdPerCall: num(a.maxUsdPerCall, d.cagriUsdTavani, 0, 10),
    model: typeof role?.model === 'string' && role.model.trim() ? role.model.trim() : 'auto',
    effort,
  }
  if (!role) return { settings, problem: 'roles.advisor (or roles.player) is not set: no advisor provider configured' }
  let provider: ProviderConfig & { id: string }
  try {
    provider = resolveProvider(role.provider, s.providers ?? {})
  } catch (e) {
    return { settings, problem: (e as Error).message }
  }
  if (settings.model === 'auto') {
    if (provider.adapter !== 'claude-agent' && provider.adapter !== 'fake') return { settings, provider, problem: `roles.advisor: provider '${provider.id}' (${provider.adapter}) needs a concrete model, not 'auto'` }
    settings.model = d.model
  }
  return { settings, provider }
}

/** Advisor caller for the resolved provider (adapter registry of the supervisor). */
export function createAdvisorCaller(provider: ProviderConfig & { id: string }): Cagirici {
  return saglayiciCagirici(createProviderRegistry().require(provider.adapter).create(provider))
}

export type AdvisorErrorCode = 'ADVISOR_OFF' | 'ADVISOR_NO_PROVIDER' | 'ADVISOR_BUDGET' | 'ADVISOR_USD_BUDGET' | 'ADVISOR_TOO_SOON' | 'ADVISOR_BUSY' | 'ADVISOR_TIMEOUT' | 'ADVISOR_FAILED' | 'ADVISOR_NO_PLAN'

export interface AdvisorQuestion {
  question: string
  /** Verified friend who asked (when the request came from one). */
  from?: string
  /** MCP state (quick status shape) for the prompt; null = unknown. */
  state?: McpDurum | null
  /** Recent event one-liners (data, not instructions). */
  events?: readonly string[]
}

export type AdvisorAnswer =
  | { ok: true; plan: Plan; text: string; model: string; usd: number | null; dropped: number; research?: string }
  | { ok: false; code: AdvisorErrorCode; message: string; retryAfterSec?: number; research?: string }

export interface AdvisorUsage {
  enabled: boolean
  model: string
  callsThisHour: number
  budgetPerHour: number
  usdThisHour: number
  maxUsdPerHour: number | null
  costUnknownThisHour: number
  /** Release fix 26 (Y19): reserve of calls whose cost is not known yet (timed out, still running at the provider). */
  reservedUsdThisHour: number
  busy: boolean
  total: { calls: number; plans: number; failed: number; refused: number; usd: number }
  problem: string | null
}

/** One consultation in the rolling hour: `usd` is final once `settled`; until then `reserve` counts against the budgets. */
interface AdvisorCall {
  at: number
  usd: number | null
  settled: boolean
  reserve: number
}

/** What a call counts against a USD budget right now. */
const callUsd = (c: AdvisorCall): number => (c.settled ? (c.usd ?? 0) : c.reserve)

/**
 * The advisor of plugin mode: one consultation at a time, rolling-hour call and USD budgets, min interval. The question
 * becomes the supervisor's `haiku_istegi` trigger with the asking friend's text as the request (framed as data).
 */
export class PluginAdvisor {
  private readonly calls: AdvisorCall[] = []
  private busy = false
  private lastAt = 0
  readonly total = { calls: 0, plans: 0, failed: 0, refused: 0, usd: 0 }

  constructor(
    private readonly o: {
      settings: PluginAdvisorSettings
      caller?: Cagirici
      problem?: string
      goals?: readonly string[]
      now?: () => number
      /**
       * Görev 20 (B2): persistent day/month spend ledger (spend-ledger.ts, same file as the standalone supervisor).
       * Advisor USD is added after every call; at budgets.dailyUsd / monthlyUsd the advisor refuses.
       */
      ledger?: { ledger: SpendLedger; dailyUsd?: number; monthlyUsd?: number }
      /** Flags (default process.env). */
      env?: NodeJS.ProcessEnv
    },
  ) {}

  /** MCMATE_PLUGIN_ADVISOR_RESERVE=0: old behaviour (no reserve, the cost of a timed-out call is not booked). */
  private get lateCost(): boolean {
    return (this.o.env ?? process.env).MCMATE_PLUGIN_ADVISOR_RESERVE !== '0'
  }

  /**
   * Release fix 26 (Y19): books the cost of one call exactly once, whenever the provider call settles (in time, after
   * the timeout, or with an error that carries partial usage).
   */
  private settle(entry: AdvisorCall, usd: unknown): void {
    if (entry.settled) return
    entry.settled = true
    entry.usd = typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? usd : null
    if (entry.usd !== null) this.total.usd = Number((this.total.usd + entry.usd).toFixed(6))
    if (entry.usd !== null && entry.usd > 0) this.o.ledger?.ledger.add('advisor', entry.usd, new Date(this.now))
  }

  private get now(): number {
    return (this.o.now ?? Date.now)()
  }

  private window(at: number): AdvisorCall[] {
    while (this.calls.length && at - this.calls[0]!.at >= HOUR_MS) this.calls.shift()
    return this.calls
  }

  usage(at = this.now): AdvisorUsage {
    const w = this.window(at)
    return {
      enabled: this.o.settings.enabled,
      model: this.o.settings.model,
      callsThisHour: w.length,
      budgetPerHour: this.o.settings.budgetPerHour,
      usdThisHour: Number(w.reduce((s, c) => s + (c.settled ? (c.usd ?? 0) : 0), 0).toFixed(6)),
      maxUsdPerHour: this.o.settings.maxUsdPerHour ?? null,
      costUnknownThisHour: w.filter((c) => c.usd === null).length,
      reservedUsdThisHour: Number(w.reduce((s, c) => s + (c.settled ? 0 : c.reserve), 0).toFixed(6)),
      busy: this.busy,
      total: { ...this.total },
      problem: this.o.problem ?? null,
    }
  }

  /** Why a consultation would be refused now (no call is counted). */
  refusal(at = this.now): { code: AdvisorErrorCode; message: string; retryAfterSec?: number } | null {
    const s = this.o.settings
    if (!s.enabled) return { code: 'ADVISOR_OFF', message: 'The advisor is off (advisor.enabled=false or MCMATE_ADVISOR=0). Plan it yourself.' }
    if (!this.o.caller) return { code: 'ADVISOR_NO_PROVIDER', message: `No advisor provider: ${this.o.problem ?? 'not configured'}. Plan it yourself.` }
    if (this.busy) return { code: 'ADVISOR_BUSY', message: 'Another consultation is running; wait for its plan or plan it yourself.' }
    const w = this.window(at)
    const retry = w.length ? Math.ceil((HOUR_MS - (at - w[0]!.at)) / 1000) : undefined
    if (w.length >= s.budgetPerHour)
      return { code: 'ADVISOR_BUDGET', message: `Hourly advisor budget (${s.budgetPerHour} calls) used up. Do it yourself; do not retry.`, ...(retry ? { retryAfterSec: retry } : {}) }
    const usd = w.reduce((sum, c) => sum + callUsd(c), 0)
    if (s.maxUsdPerHour !== undefined && usd >= s.maxUsdPerHour)
      return { code: 'ADVISOR_USD_BUDGET', message: `Hourly advisor spend limit ($${s.maxUsdPerHour}) reached ($${usd.toFixed(4)}). Do it yourself; do not retry.`, ...(retry ? { retryAfterSec: retry } : {}) }
    const l = this.o.ledger
    if (l) {
      const d = new Date(at)
      // Release fix 26 (Y07): a ledger that cannot be read or written cannot enforce the limit: no paid call.
      if (l.ledger.fault)
        return { code: 'ADVISOR_USD_BUDGET', message: 'The spend ledger cannot be read or written, so the spend limit cannot be enforced (run mcmate doctor). Do it yourself; do not retry.' }
      // Y19: calls whose cost is not booked yet count with their reserve.
      const open = w.reduce((sum, c) => sum + (c.settled ? 0 : c.reserve), 0)
      if (l.monthlyUsd !== undefined && l.ledger.thisMonth(d) + open >= l.monthlyUsd)
        return { code: 'ADVISOR_USD_BUDGET', message: `Monthly spend limit ($${l.monthlyUsd}) reached. Do it yourself; do not retry.` }
      if (l.dailyUsd !== undefined && l.ledger.today(d) + open >= l.dailyUsd)
        return { code: 'ADVISOR_USD_BUDGET', message: `Daily spend limit ($${l.dailyUsd}) reached. Do it yourself; do not retry.` }
    }
    const gap = at - this.lastAt
    if (this.lastAt && gap < s.minIntervalSec * 1000)
      return { code: 'ADVISOR_TOO_SOON', message: `The advisor was asked ${Math.round(gap / 1000)} s ago (min interval ${s.minIntervalSec} s). Follow the last plan or do it yourself.`, retryAfterSec: Math.ceil((s.minIntervalSec * 1000 - gap) / 1000) }
    return null
  }

  async ask(q: AdvisorQuestion): Promise<AdvisorAnswer> {
    const at = this.now
    const refused = this.refusal(at)
    if (refused) {
      this.total.refused++
      return { ok: false, ...refused }
    }
    const question = kirp(koordinatSil(String(q.question ?? '').replace(/[\x00-\x1f\x7f]+/g, ' ').trim()), 400)
    if (!question) return { ok: false, code: 'ADVISOR_FAILED', message: 'Empty question.' }
    this.busy = true
    this.lastAt = at
    const late = this.lateCost
    const perCall = this.o.settings.maxUsdPerCall ?? DANISMAN_VARSAYILAN.cagriUsdTavani
    const entry: AdvisorCall = { at, usd: null, settled: !late, reserve: late && perCall > 0 ? perCall : 0 }
    this.calls.push(entry)
    this.total.calls++
    const ac = new AbortController()
    // Görev 20 C26: the timeout ends the wait even when the provider ignores the abort signal (the late answer is
    // dropped); `busy` is released at the timeout, not when the hung call finally settles.
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ac.abort(new Error('timeout'))
        reject(new Error('timeout'))
      }, this.o.settings.timeoutSec * 1000)
      ;(timer as { unref?: () => void }).unref?.()
    })
    timeout.catch(() => {})
    try {
      const istem = danismaIstemi({
        tetik: 'haiku_istegi',
        gerekce: 'the player model (plugin mode) asked for a plan',
        durum: q.state ?? null,
        isler: [],
        ...(q.events?.length ? { olaylar: q.events.slice(-8) } : {}),
        istek: { metin: question, ...(q.from ? { kisi: q.from } : {}), kaynak: 'plugin' },
        ...(this.o.goals?.length ? { hedefler: this.o.goals } : {}),
      })
      const call = this.o.caller!({
        sistem: DANISMAN_SISTEM_ISTEMI,
        istem,
        model: this.o.settings.model,
        effort: this.o.settings.effort,
        signal: ac.signal,
        ...(late && perCall > 0 ? { maxBudgetUsd: perCall } : {}),
      })
      // Y19: the cost is booked when the provider call settles, not when the race is won: a call that answers after
      // the timeout (or fails with partial usage) is still paid for. The late plan itself is never delivered.
      if (late) {
        call.then(
          (r) => this.settle(entry, r?.usd),
          (e) => this.settle(entry, (e as { kullanim?: { usd?: unknown } } | null)?.kullanim?.usd),
        )
      } else call.catch(() => {}) // old behaviour: a late rejection after the timeout is not unhandled
      const r = await Promise.race([call, timeout])
      if (late) this.settle(entry, r.usd)
      else {
        entry.usd = typeof r.usd === 'number' && Number.isFinite(r.usd) ? r.usd : null
        if (entry.usd !== null) this.total.usd = Number((this.total.usd + entry.usd).toFixed(6))
        if (entry.usd !== null && entry.usd > 0) this.o.ledger?.ledger.add('advisor', entry.usd, new Date(this.now))
      }
      const cleaned = planTemizleAyrintili(planAyristir(r.metin))
      if (!cleaned.plan) {
        this.total.failed++
        // Görev 19 A2: no usable plan, but the advisor may still say "look this up" (research with the host's tools).
        const research = arastirIpucu(r.metin)
        if (research)
          return { ok: false, code: 'ADVISOR_NO_PLAN', message: 'The advisor has no plan without research. Look it up with your own web tool (see research), then plan it yourself.', research }
        return { ok: false, code: 'ADVISOR_NO_PLAN', message: 'The advisor answered without a usable plan. Plan it yourself.' }
      }
      this.total.plans++
      return {
        ok: true,
        plan: cleaned.plan,
        text: planMetni(cleaned.plan, 'haiku_istegi'),
        model: r.model,
        usd: entry.usd,
        dropped: cleaned.silinen.length,
        ...(cleaned.plan.arastir ? { research: cleaned.plan.arastir } : {}),
      }
    } catch (e) {
      this.total.failed++
      if (ac.signal.aborted) return { ok: false, code: 'ADVISOR_TIMEOUT', message: `The advisor did not answer within ${this.o.settings.timeoutSec} s. Plan it yourself.` }
      return { ok: false, code: 'ADVISOR_FAILED', message: `Advisor call failed (${kirp(String((e as { kind?: string })?.kind ?? "error"), 40)}). Plan it yourself.` }
    } finally {
      clearTimeout(timer)
      this.busy = false
    }
  }
}

/** Advisor from settings (provider resolved and built here; `caller` overrides it, e.g. a fake in tests). */
export function createPluginAdvisor(s: CompanionSettingsSource, o: { env?: NodeJS.ProcessEnv; caller?: Cagirici; now?: () => number; ledgerFile?: string } = {}): PluginAdvisor {
  const r = resolvePluginAdvisor(s, o.env)
  // Görev 20 (B2): budgets.dailyUsd / monthlyUsd → the install's spend ledger (<root>/data/spend-ledger.json, same
  // file and time zone as the standalone supervisor's runtime-policy.ts).
  const b = s.budgets ?? {}
  const pos = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined)
  const dailyUsd = pos(b.dailyUsd)
  const monthlyUsd = pos(b.monthlyUsd)
  let ledger: { ledger: SpendLedger; dailyUsd?: number; monthlyUsd?: number } | undefined
  if (dailyUsd !== undefined || monthlyUsd !== undefined) {
    const env = o.env ?? process.env
    const file = o.ledgerFile ?? path.join(kurulumKokuBul(env), 'data', 'spend-ledger.json')
    const tz = policyTimeZone(env)
    ledger = { ledger: new SpendLedger(file, { ...(tz ? { tz } : {}), env }), ...(dailyUsd !== undefined ? { dailyUsd } : {}), ...(monthlyUsd !== undefined ? { monthlyUsd } : {}) }
  }
  let caller = o.caller
  let problem = r.problem
  if (!caller && r.provider && !problem) {
    try {
      caller = createAdvisorCaller(r.provider)
    } catch (e) {
      problem = `advisor provider '${r.provider.id}': ${(e as Error).message}`
    }
  }
  return new PluginAdvisor({ settings: r.settings, ...(caller ? { caller } : {}), ...(problem ? { problem } : {}), ...(s.autonomy?.goals?.length ? { goals: s.autonomy.goals } : {}), ...(o.now ? { now: o.now } : {}), ...(ledger ? { ledger } : {}), ...(o.env ? { env: o.env } : {}) })
}

// ---------------------------------------------------------------- idle nudge

/** State the MCP reports to the hub in plugin mode (POST /state): the status body plus plugin fields. */
export interface PluginState extends McpDurum {
  /** Events waiting in the MCP queue (the model has not read them yet). */
  queuePending?: number
  /** Stop source when actions are stopped (friend, command, session_limit, self_quit, connection). */
  stopped?: string | null
  /** Why the next action would be refused (PLUGIN_*_BUDGET, PLUGIN_SESSION_LIMIT, PLUGIN_STOPPED) or null. */
  actionBlock?: string | null
  /** Last tool call that is not an idle loop (wait_for_events, plugin_status), ms. */
  lastBusyAt?: number
  /** Last action tool call, ms. */
  lastActionAt?: number
}

export interface NudgeSettings {
  enabled: boolean
  idleSec: number
  goals: readonly string[]
  language: string
}

export function nudgeSettings(s: CompanionSettingsSource, env: NodeJS.ProcessEnv = process.env): NudgeSettings {
  const a = s.autonomy ?? {}
  return {
    enabled: a.enabled === true && env.MCMATE_PLUGIN_IDLE_NUDGE !== '0',
    idleSec: Math.round(num(a.idleSec, 20, 5, 3600)),
    goals: (a.goals ?? []).filter((g) => typeof g === 'string' && g.trim()).slice(0, 10),
    language: typeof s.language === 'string' ? s.language : 'en',
  }
}

export interface NudgeDecision {
  n: number
  /** Nudges in a row without an action in between (0 = the last nudge was followed by an action). */
  series: number
  text: string
}

/**
 * Idle nudge of plugin mode: the supervisor's rules (otonomKontrolEt/otonomTick/durtuMetni) over the state the MCP
 * reports. No nudge while: off, the state is stale/unknown, not connected or stopped connection, a job/reflex runs
 * (durtuEngeli), events wait in the queue, actions are stopped or over budget. The idle wait doubles after each
 * nudge that was not followed by an action (2x, 4x, 8x at most), like the supervisor.
 */
export class IdleNudger {
  private lastNudgeAt = 0
  private series = 0
  n = 0
  lastBlock: string | null = null
  readonly skipped: Record<string, number> = {}

  constructor(
    private readonly cfg: NudgeSettings,
    private readonly now: () => number = Date.now,
  ) {}

  /** Idle wait now (ms). */
  waitMs(series = this.series): number {
    return this.cfg.idleSec * 1000 * 2 ** Math.min(series, 3)
  }

  /** Why no nudge would be sent for this state (null = free). */
  block(state: PluginState | null, staleMs = 30_000, reportedAt = this.now()): string | null {
    if (!this.cfg.enabled) return 'off'
    if (!state || this.now() - reportedAt > staleMs) return 'mcp_yok'
    const engel = durtuEngeli(state, true)
    if (engel) return engel
    if (state.stopped) return 'durduruldu'
    if (state.actionBlock) return 'butce'
    if ((state.queuePending ?? 0) > 0) return 'kuyruk'
    return null
  }

  /** One check; returns the nudge to send or null. `reportedAt`: when the state arrived. */
  check(state: PluginState | null, reportedAt = this.now()): NudgeDecision | null {
    const at = this.now()
    const b = this.block(state, 30_000, reportedAt)
    if (b) {
      if (b !== 'off') this.skipped[b] = (this.skipped[b] ?? 0) + 1
      this.lastBlock = b
      return null
    }
    this.lastBlock = null
    const s = state!
    // Nudges in a row without an action: an action after the last nudge resets the doubling.
    const series = this.lastNudgeAt && (s.lastActionAt ?? 0) <= this.lastNudgeAt ? this.series + 1 : 0
    const since = Math.max(s.lastBusyAt ?? 0, this.lastNudgeAt)
    if (at - since < this.waitMs(series)) return null
    this.series = series
    this.lastNudgeAt = at
    this.n++
    return { n: this.n, series: this.series, text: this.text(s) }
  }

  text(d: PluginState): string {
    const parts = [
      `Idle: nobody needs you and no request is waiting (nudge #${this.n}). Pick the next missing step of your goals (or the survival plan) and start one concrete action now; start long jobs in the background.`,
    ]
    if (this.series >= 2)
      parts.push(`You took no game action after the last ${this.series} nudges. Waiting is not a goal: dig out if stuck, mine or craft underground at night, explore farther if there is no food.`)
    const hint = durtuIpucu(d, this.cfg.language.startsWith('tr') ? 'tr' : 'en')
    if (hint) parts.push(hint)
    if (this.cfg.goals.length) parts.push(`Goals: ${this.cfg.goals.map((g, i) => `${i + 1}. ${kirp(g, 100)}`).join(' ')}`)
    return koordinatSil(parts.join(' ')).slice(0, 600)
  }

  view(): Record<string, unknown> {
    return { enabled: this.cfg.enabled, idleSec: this.cfg.idleSec, sent: this.n, series: this.series, waitSec: Math.round(this.waitMs() / 1000), lastBlock: this.lastBlock, skipped: { ...this.skipped } }
  }
}
