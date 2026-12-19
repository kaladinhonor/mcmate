// Harness player → Agent SDK `Query` look-alike (Task 15, EK 1).
//
// supervisor.ts consumes `query({prompt, options})`: an async iterable of SDK messages + interrupt() / close() /
// mcpServerStatus() / reconnectMcpServer(). harnessQuery() returns the same shape but drives a logged-in harness
// (OpenCode serve, Codex app-server) instead:
//  - MCP: every server in `options.mcpServers` (stdio Minecraft MCP, the in-process bot server, Discord MCP) is put
//    behind the loopback McpGateway, which the harness reaches over Streamable HTTP with a random bearer key.
//  - Permissions: the gateway runs the same chain the SDK runs (disallowedTools → PreToolUse hooks → allowedTools
//    or canUseTool → tool → PostToolUse hooks), so permission rules, blueprint expansion and PostToolUse context
//    behave identically. The harness agent itself is limited to our MCP tools (opencode.ts / codex.ts).
//  - Messages produced (only fields supervisor.ts reads): system/init, system/api_retry, system/compact_boundary,
//    assistant (text + tool_use blocks, message.id per model call), result (per-turn usage, cumulative
//    total_cost_usd and modelUsage — like the SDK, so MaliyetFarki / ModelKullanimFarki turn them into deltas).
//  - Input: the same streaming SDKUserMessage iterable; shouldQuery=false is appended without a model turn.
//  - Compaction: harness-side; a SessionStart(source 'compact'|'resume') hook's additionalContext is sent as context,
//    and an explicit compact runs when the last call's context exceeds CLAUDE_CODE_AUTO_COMPACT_WINDOW.
import crypto from 'node:crypto'
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY, type Options, type Query, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { resolveCost, type CostSource, type Effort, type Pricing, type Usage } from '../types.js'
import { Channel, type HarnessDriver, type HarnessEvent, type HarnessSession, type HarnessToolCall } from './driver.js'
import { McpGateway, type GatewayUpstream, type ToolGuard } from './mcp-gateway.js'
import { makeRuntimeDir } from './opencode.js'

export interface HarnessQueryDeps {
  driver: HarnessDriver
  /** Defaults to options.model / options.effort. */
  model?: string
  effort?: Effort
  log?: (o: Record<string, unknown>) => void
  /** Runtime dir factory (tests). */
  runtimeDir?: () => string
  /** Görev 20 A23(4): catalog price for calls the harness reports without a cost (Codex) → 'estimated' cost. */
  pricingFor?: (model: string) => Pricing | null | undefined
}

type HookMatcher = { matcher?: string; hooks: ((input: any, toolUseID: string | undefined, opts: { signal: AbortSignal }) => Promise<any>)[] }

/** Agent SDK mcpServers → gateway upstreams (http/sse servers are not proxied). */
export function gatewayUpstreams(servers: Options['mcpServers'], log?: (o: Record<string, unknown>) => void): Record<string, GatewayUpstream> {
  const out: Record<string, GatewayUpstream> = {}
  for (const [name, s0] of Object.entries(servers ?? {})) {
    const s = s0 as any
    if (s?.type === 'sdk' && s.instance) out[name] = { type: 'in-process', instance: s.instance }
    else if ((s?.type === undefined || s?.type === 'stdio') && typeof s?.command === 'string')
      out[name] = { type: 'stdio', command: s.command, args: s.args ?? [], env: s.env ?? {}, ...(typeof s.timeout === 'number' ? { timeoutMs: s.timeout } : {}) }
    else log?.({ t: 'harness_mcp_atla', server: name, type: s?.type ?? '?' })
  }
  return out
}

function matches(m: HookMatcher, name: string): boolean {
  if (!m.matcher || m.matcher === '*') return true
  try {
    return new RegExp(`^(?:${m.matcher})$`).test(name)
  } catch {
    // Not a valid pattern: compare literally (a tool name with a regex metacharacter still selects its own hook).
    return m.matcher === name
  }
}

/** Release fix 26 (class 5): old behaviour, a throwing permission hook surfaces as an exception (MCMATE_HARNESS_HOOK_THROW=1). */
const hookThrowLegacy = (): boolean => process.env.MCMATE_HARNESS_HOOK_THROW === '1'

/** SDK permission chain as a gateway ToolGuard (exported for tests). */
export function sdkToolGuard(options: Options, ctx: { sessionId: () => string; cwd: string; signal: AbortSignal; log?: (o: Record<string, unknown>) => void }): ToolGuard {
  const hooks = (options.hooks ?? {}) as Record<string, HookMatcher[] | undefined>
  const allowed = new Set(options.allowedTools ?? [])
  const disallowed = new Set(options.disallowedTools ?? [])
  const base = (name: string) => ({ session_id: ctx.sessionId(), transcript_path: '', cwd: ctx.cwd, permission_mode: 'default', tool_name: name })
  return {
    async before(name, input0, callId) {
      let input = input0
      if (disallowed.has(name)) return { allow: false, reason: `Tool not allowed: ${name}` }
      let hookAllowed = false
      for (const m of hooks.PreToolUse ?? []) {
        if (!matches(m, name)) continue
        for (const h of m.hooks) {
          // Release fix 26 (class 5): a permission hook that throws has decided nothing, so the call is DENIED here
          // (fail closed) and the failure is logged. The gateway also denies on a throwing guard; this keeps the
          // guard itself safe for any other caller and keeps the reason in the model-visible refusal.
          let r: Awaited<ReturnType<typeof h>>
          try {
            r = await h({ ...base(name), hook_event_name: 'PreToolUse', tool_input: input, tool_use_id: callId }, callId, { signal: ctx.signal })
          } catch (e) {
            if (hookThrowLegacy()) throw e
            ctx.log?.({ t: 'harness_hook_hata', hook: 'PreToolUse', tool: name, msg: String((e as Error)?.message ?? e).slice(0, 200) })
            return { allow: false, reason: 'permission hook failed; the call was not allowed' }
          }
          const o = r?.hookSpecificOutput
          if (r?.decision === 'block' || r?.continue === false || o?.permissionDecision === 'deny')
            return { allow: false, reason: String(o?.permissionDecisionReason ?? r?.reason ?? r?.stopReason ?? 'denied by hook') }
          if (o?.updatedInput && typeof o.updatedInput === 'object') input = o.updatedInput
          if (o?.permissionDecision === 'allow') hookAllowed = true
        }
      }
      if (!hookAllowed && !allowed.has(name)) {
        if (!options.canUseTool) return { allow: false, reason: `Tool not allowed: ${name}` }
        // Görev 21 EK 7: fields per the SDK CanUseTool type (toolUseID and requestId are required there).
        let r: any
        try {
          r = await options.canUseTool(name, input, { signal: ctx.signal, suggestions: [], toolUseID: callId, requestId: `harness-${callId}` })
        } catch (e) {
          if (hookThrowLegacy()) throw e
          ctx.log?.({ t: 'harness_hook_hata', hook: 'canUseTool', tool: name, msg: String((e as Error)?.message ?? e).slice(0, 200) })
          return { allow: false, reason: 'permission check failed; the call was not allowed' }
        }
        if (r?.behavior !== 'allow') return { allow: false, reason: String(r?.message ?? `Tool not allowed: ${name}`) }
        if (r.updatedInput && typeof r.updatedInput === 'object') input = r.updatedInput
      }
      return { allow: true, input }
    },
    async after(name, input, result, callId) {
      const extra: string[] = []
      for (const m of hooks.PostToolUse ?? []) {
        if (!matches(m, name)) continue
        for (const h of m.hooks) {
          try {
            const r = await h({ ...base(name), hook_event_name: 'PostToolUse', tool_input: input, tool_response: result.content, tool_use_id: callId }, callId, { signal: ctx.signal })
            const c = r?.hookSpecificOutput?.additionalContext
            if (typeof c === 'string' && c) extra.push(c)
          } catch (e) {
            ctx.log?.({ t: 'harness_hook_hata', hook: 'PostToolUse', msg: String((e as Error)?.message ?? e).slice(0, 200) })
          }
        }
      }
      return extra.length ? { appendContext: extra.join('\n') } : undefined
    },
  }
}

/**
 * Options.systemPrompt → plain text for a harness. SDK forms: string | string[] | {type:'custom', prompt: string |
 * string[]} | {type:'preset', ...} (preset: '' — the harness has no Claude Code preset). Görev 21 EK 1: array parts
 * are joined with '\n' (String(array) used to join them with commas, leaving ',' on both sides of the boundary).
 */
export function systemPromptText(sp: Options['systemPrompt']): string {
  const prompt: unknown = Array.isArray(sp) || typeof sp === 'string' ? sp : sp && typeof sp === 'object' && 'prompt' in sp ? (sp as { prompt?: unknown }).prompt : ''
  const parts = Array.isArray(prompt) ? prompt.map((p) => String(p ?? '')) : [String(prompt ?? '')]
  return parts
    .flatMap((p) => p.split(SYSTEM_PROMPT_DYNAMIC_BOUNDARY))
    .map((p) => p.trim())
    .filter(Boolean)
    .join('\n')
}

function userText(m: SDKUserMessage): string {
  const c = (m.message as { content?: unknown }).content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((b: any) => (b?.type === 'text' ? String(b.text ?? '') : '')).filter(Boolean).join('\n')
  return ''
}

const ZERO = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 })

/**
 * Per-turn accounting → SDK result message (exported for tests). Görev 20 A23(4): each call's cost goes through
 * resolveCost (harness-reported USD, else catalog estimate, else unknown); the result carries `cost_source` (worst of
 * the turn: unknown > estimated > provider) so a USD budget can tell "free" from "not known".
 */
export class TurnAccounting {
  constructor(private readonly o: { pricingFor?: (model: string) => Pricing | null | undefined } = {}) {}
  private totalCost = 0
  private sources = new Set<CostSource>()
  private readonly modelUsage: Record<string, { inputTokens: number; outputTokens: number; cacheReadInputTokens: number; cacheCreationInputTokens: number; costUSD: number; webSearchRequests: number; contextWindow: number; maxOutputTokens: number }> = {}
  private usage = ZERO()
  private calls = new Set<string>()
  private steps = 0
  private texts: string[] = []
  private errors: string[] = []
  private aborted = false
  private started = 0
  open = false
  /** input + cache tokens of the latest call (context size). */
  lastContext = 0

  begin(now = Date.now()): void {
    if (!this.open) {
      this.open = true
      this.started = now
    }
  }
  step(e: Extract<HarnessEvent, { type: 'assistant' }>): void {
    this.begin()
    if (!this.calls.has(e.messageId)) this.steps++
    this.calls.add(e.messageId)
    this.texts.push(...e.text)
  }
  addUsage(e: Extract<HarnessEvent, { type: 'usage' }>): void {
    this.begin()
    this.calls.add(e.messageId)
    const u = e.usage
    this.usage.input += u.input
    this.usage.output += u.output
    this.usage.cacheRead += u.cacheRead
    this.usage.cacheWrite += u.cacheWrite
    this.lastContext = u.input + u.cacheRead + u.cacheWrite
    let pricing: Pricing | null = null
    try {
      pricing = this.o.pricingFor?.(e.model) ?? null
    } catch {
      // A failing price lookup is "price not known", never "free": resolveCost then marks the call `unknown` unless
      // the harness reported its own USD, and the result's cost_source carries that to the supervisor's warning.
      pricing = null
    }
    const rc = resolveCost(u, e.costUsd, pricing)
    this.sources.add(rc.costSource)
    const cost = typeof rc.costUsd === 'number' && Number.isFinite(rc.costUsd) && rc.costUsd > 0 ? rc.costUsd : 0
    this.totalCost += cost
    const m = (this.modelUsage[e.model || 'unknown'] ??= { inputTokens: 0, outputTokens: 0, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0, webSearchRequests: 0, contextWindow: 0, maxOutputTokens: 0 })
    m.inputTokens += u.input
    m.outputTokens += u.output
    m.cacheReadInputTokens += u.cacheRead
    m.cacheCreationInputTokens += u.cacheWrite
    m.costUSD = Number((m.costUSD + cost).toFixed(8))
  }
  error(message: string, aborted = false): void {
    this.begin()
    if (aborted) this.aborted = true
    else this.errors.push(message)
  }
  get hasActivity(): boolean {
    return this.open
  }
  finish(sessionId: string, now = Date.now()): SDKMessage {
    const isErr = this.errors.length > 0
    const ms = this.started ? now - this.started : 0
    const msg: Record<string, unknown> = {
      type: 'result',
      subtype: isErr ? 'error_during_execution' : 'success',
      is_error: isErr,
      duration_ms: ms,
      duration_api_ms: ms,
      num_turns: this.steps,
      ...(isErr ? { errors: [...this.errors] } : { result: this.aborted ? '[interrupted]' : this.texts.join('\n') }),
      session_id: sessionId,
      total_cost_usd: Number(this.totalCost.toFixed(8)),
      ...(this.sources.size ? { cost_source: this.sources.has('unknown') ? 'unknown' : this.sources.has('estimated') ? 'estimated' : 'provider' } : {}),
      usage: {
        input_tokens: this.usage.input,
        output_tokens: this.usage.output,
        cache_read_input_tokens: this.usage.cacheRead,
        cache_creation_input_tokens: this.usage.cacheWrite,
      },
      modelUsage: JSON.parse(JSON.stringify(this.modelUsage)),
      permission_denials: [],
      uuid: crypto.randomUUID(),
    }
    this.usage = ZERO()
    this.sources = new Set()
    this.calls = new Set()
    this.steps = 0
    this.texts = []
    this.errors = []
    this.aborted = false
    this.started = 0
    this.open = false
    return msg as unknown as SDKMessage
  }
}

const SDK_RETRY_ERROR: Record<string, string> = { rate_limit: 'rate_limit', auth: 'authentication_failed', billing: 'billing_error', other: 'unknown' }
/** Harness retries longer than this are stopped: the turn fails with a quota error and the supervisor gate waits. */
const MAX_HARNESS_RETRY_MS = 120_000

/**
 * Agent SDK `query()` replacement for harness players. Returns an object usable wherever supervisor.ts uses Query
 * (async iteration, interrupt, close, mcpServerStatus, reconnectMcpServer).
 */
export function harnessQuery(args: { prompt: AsyncIterable<SDKUserMessage> | string; options?: Options }, deps: HarnessQueryDeps): Query {
  const options = args.options ?? {}
  const log = deps.log
  const out = new Channel<SDKMessage>()
  const ac = new AbortController()
  const cwd = (deps.runtimeDir ?? (() => makeRuntimeDir(`${deps.driver.id}-player`)))()
  let session: HarnessSession | undefined
  let sessionId = ''
  const harnessCalls: HarnessToolCall[] = []
  const gateway = new McpGateway({
    upstreams: gatewayUpstreams(options.mcpServers, log),
    guard: sdkToolGuard(options, { sessionId: () => sessionId, cwd, signal: ac.signal, log }),
    callId: (name, input) => {
      const s = JSON.stringify(input)
      const i = harnessCalls.findIndex((c) => c.name === name && JSON.stringify(c.input) === s)
      const j = i >= 0 ? i : harnessCalls.findIndex((c) => c.name === name)
      return j >= 0 ? harnessCalls.splice(j, 1)[0]!.id : undefined
    },
    log,
  })
  const acct = new TurnAccounting(deps.pricingFor ? { pricingFor: deps.pricingFor } : {})
  const compactWindow = Number(options.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW ?? 0) || 0
  let closed = false
  let failure: Error | undefined
  let compacting = false

  const hooks = (options.hooks ?? {}) as Record<string, HookMatcher[] | undefined>
  async function runSessionHooks(event: 'SessionStart' | 'PreCompact', extra: Record<string, unknown>): Promise<string[]> {
    const ctxs: string[] = []
    for (const m of hooks[event] ?? [])
      for (const h of m.hooks) {
        try {
          const r = await h({ session_id: sessionId, transcript_path: '', cwd, hook_event_name: event, ...extra }, undefined, { signal: ac.signal })
          const c = r?.hookSpecificOutput?.additionalContext
          if (typeof c === 'string' && c) ctxs.push(c)
        } catch (e) {
          log?.({ t: 'harness_hook_hata', hook: event, msg: String((e as Error)?.message ?? e).slice(0, 200) })
        }
      }
    return ctxs
  }

  let idleTimer: NodeJS.Timeout | undefined
  /** A reply prompt was sent and its result is not out yet. */
  let expectingTurn = false
  const IDLE_SETTLE_MS = 250
  async function settle(): Promise<void> {
    if (idleTimer) clearTimeout(idleTimer)
    idleTimer = undefined
    if (acct.hasActivity) out.push(acct.finish(sessionId))
    expectingTurn = false
    if (!compacting && compactWindow > 0 && acct.lastContext > compactWindow && session && !closed) {
      compacting = true
      await runSessionHooks('PreCompact', { trigger: 'auto', custom_instructions: null })
      void session.compact().catch((err) => {
        compacting = false
        log?.({ t: 'harness_compact_hata', msg: String(err?.message ?? err).slice(0, 200) })
      })
    }
  }

  const sdkBase = () => ({ session_id: sessionId, uuid: crypto.randomUUID() })

  async function onHarnessEvent(e: HarnessEvent): Promise<void> {
    switch (e.type) {
      case 'assistant': {
        const trailing = !expectingTurn && !acct.open && !e.toolCalls.length
        // Text published after the turn's result (e.g. the partial answer of an interrupted turn) is not replayed:
        // supervisor.ts would flip to 'busy' without a following result. Görev 20 A23(3): it is not counted either
        // (acct.step would open a new turn and the text would leak into the next result; usage events count tokens).
        if (trailing) return
        acct.step(e)
        harnessCalls.push(...e.toolCalls)
        if (harnessCalls.length > 200) harnessCalls.splice(0, harnessCalls.length - 200)
        const content = [
          ...e.text.map((t) => ({ type: 'text', text: t })),
          ...e.toolCalls.map((c) => ({ type: 'tool_use', id: c.id, name: c.name, input: c.input })),
        ]
        if (!content.length) return
        out.push({ type: 'assistant', message: { id: e.messageId, model: e.model || options.model || '', role: 'assistant', type: 'message', content }, parent_tool_use_id: null, ...sdkBase() } as unknown as SDKMessage)
        return
      }
      case 'usage':
        acct.addUsage(e)
        return
      case 'retry': {
        out.push({ type: 'system', subtype: 'api_retry', attempt: e.attempt, max_retries: e.attempt, retry_delay_ms: e.delayMs, error_status: null, error: SDK_RETRY_ERROR[e.kind] ?? 'unknown', ...sdkBase() } as unknown as SDKMessage)
        if (e.kind !== 'other' && e.delayMs > MAX_HARNESS_RETRY_MS) {
          acct.error(`${e.kind === 'rate_limit' ? 'rate limit' : e.kind}: ${e.message}`)
          log?.({ t: 'harness_retry_durdur', harness: deps.driver.id, ms: e.delayMs, kind: e.kind, msg: e.message.slice(0, 200) })
          await session?.interrupt().catch(() => { /* interrupt: the turn may already be over; the error is already reported above */ })
        }
        return
      }
      case 'error':
        acct.error(e.kind === 'rate_limit' && !/rate.?limit|quota|usage limit/i.test(e.message) ? `rate limit: ${e.message}` : e.message, e.kind === 'aborted')
        return
      case 'compacted': {
        compacting = false
        out.push({ type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: acct.lastContext }, ...sdkBase() } as unknown as SDKMessage)
        acct.lastContext = 0
        const ctx = await runSessionHooks('SessionStart', { source: 'compact' })
        if (ctx.length) await session?.send(ctx.join('\n'), { reply: false }).catch((e) => log?.({ t: 'harness_hook_hata', hook: 'SessionStart', msg: String((e as Error)?.message ?? e).slice(0, 200) }))
        return
      }
      case 'idle': {
        // Settle briefly: a harness may publish the last message update just after going idle (seen after abort).
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => void settle(), IDLE_SETTLE_MS)
        idleTimer.unref?.()
        return
      }
      case 'closed':
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = undefined
        if (acct.hasActivity) {
          acct.error(e.message ?? 'harness closed')
          out.push(acct.finish(sessionId))
        }
        if (!closed) failure = new Error(e.message ?? 'harness closed')
        return
    }
  }

  async function main(): Promise<void> {
    try {
      await gateway.start()
      const model = deps.model ?? options.model
      if (!model) throw new Error('harness player: model is not set (roles.player.model)')
      const mcp = Object.fromEntries(
        gateway.names().map((n) => {
          const up = (options.mcpServers as Record<string, any> | undefined)?.[n]
          return [n, { url: gateway.url(n), bearer: gateway.key, ...(typeof up?.timeout === 'number' ? { timeoutMs: up.timeout + 10_000 } : {}) }]
        }),
      )
      session = await deps.driver.start({
        model,
        effort: deps.effort ?? (options.effort as Effort | undefined),
        systemPrompt: systemPromptText(options.systemPrompt),
        mcp,
        ...(options.resume ? { resume: options.resume } : {}),
        cwd,
        log,
      })
      if (closed) {
        // close() raced the start: shutdown() ran without a session.
        await session.close().catch(() => { /* shutdown: the session may already be closed; the caller only waits for the process to exit */ })
        return
      }
      sessionId = session.sessionId
      out.push({
        type: 'system',
        subtype: 'init',
        model,
        tools: gateway.toolNames(),
        mcp_servers: gateway.status().map((s) => ({ name: s.name, status: s.status })),
        permissionMode: 'default',
        cwd,
        claude_code_version: `harness:${deps.driver.id}`,
        apiKeySource: 'none',
        skills: [],
        plugins: [],
        slash_commands: [],
        agents: [],
        ...sdkBase(),
      } as unknown as SDKMessage)
      if (session.resumed) {
        const ctx = await runSessionHooks('SessionStart', { source: 'resume' })
        if (ctx.length) await session.send(ctx.join('\n'), { reply: false })
      } else await runSessionHooks('SessionStart', { source: 'startup' })
      const s = session
      const pumpEvents = (async () => {
        for await (const e of s.events()) {
          await onHarnessEvent(e)
          if (failure) break
        }
        if (!closed && !failure) failure = new Error('harness event stream ended')
      })()
      const pumpInput = (async () => {
        if (typeof args.prompt === 'string') {
          expectingTurn = true
          acct.begin()
          await s.send(args.prompt, { reply: true })
          return
        }
        for await (const m of args.prompt) {
          if (closed || failure) break
          const text = userText(m)
          if (!text) continue
          const reply = m.shouldQuery !== false
          // Görev 19 B1: OpenCode prompt_async süren turun SONUNA sıralar (tur içi ekleme yok; Codex turn/steer ile
          // tur içine ekler). 'now' (ses, acil kesme, tur sınırı) süren turu keser, sonuç gelince gönderilir.
          // Kapatma: MCMATE_HARNESS_NOW_INTERRUPT=0.
          if (reply && m.priority === 'now' && expectingTurn && deps.driver.id === 'opencode' && process.env.MCMATE_HARNESS_NOW_INTERRUPT !== '0') {
            log?.({ t: 'harness_now_kesme', harness: deps.driver.id })
            await s.interrupt().catch(() => { /* interrupt: the turn may already be over; the loop below waits for it to end either way */ })
            const t0 = Date.now()
            while (expectingTurn && !closed && Date.now() - t0 < 5000) await new Promise((r) => setTimeout(r, 25))
          }
          if (reply) {
            if (idleTimer) await settle()
            expectingTurn = true
            acct.begin()
          }
          await s.send(text, { reply, priority: m.priority })
        }
        // Görev 20 A23(3): a finite prompt stream ends the query only after its last turn's result (the supervisor's
        // own stream never ends; before, the race below closed the session before the answer came back).
        while (expectingTurn && !closed && !failure) await new Promise((r) => setTimeout(r, 25))
      })()
      pumpEvents.catch(() => { /* race loser: rejection is observed by Promise.race below; this only silences the unhandled-rejection warning */ })
      pumpInput.catch(() => { /* race loser: rejection is observed by Promise.race below; this only silences the unhandled-rejection warning */ })
      await Promise.race([pumpEvents, pumpInput.then(() => (typeof args.prompt === 'string' ? pumpEvents : undefined))])
      if (failure) throw failure
    } catch (e) {
      if (!closed) failure = e instanceof Error ? e : new Error(String(e))
    } finally {
      await shutdown()
    }
  }

  let shutdownP: Promise<void> | undefined
  function shutdown(): Promise<void> {
    if (shutdownP) return shutdownP
    closed = true
    ac.abort()
    if (idleTimer) clearTimeout(idleTimer)
    shutdownP = (async () => {
      try {
        await session?.close()
      } catch { /* shutdown: the session may already be closed; the caller only waits for the process to exit */ }
      try {
        await gateway.close()
      } catch { /* shutdown: the gateway may already be closed; the caller only waits for the process to exit */ }
      out.end()
    })()
    return shutdownP
  }

  const started = main()
  void started

  const iterator = async function* () {
    for await (const m of out) yield m
    if (failure) throw failure
  }

  const q = iterator() as unknown as Query & Record<string, unknown>
  Object.assign(q, {
    interrupt: async () => {
      await session?.interrupt()
    },
    close: () => {
      void shutdown()
    },
    mcpServerStatus: async () => gateway.status().map((s) => ({ name: s.name, status: s.status, ...(s.error ? { error: s.error } : {}) })),
    reconnectMcpServer: async (name: string) => gateway.reconnect(name),
    /** Test hook: the gateway (base URL, key, guarded callTool). */
    harnessGateway: gateway,
  })
  return q
}
