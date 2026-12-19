// Codex harness driver (Task 15, EK 1) — EXPERIMENTAL. Drives the user's own logged-in Codex CLI through
// `codex app-server` (JSON-RPC 2.0 over stdio, one JSON object per line, the "jsonrpc" field omitted on the wire).
// Codex is not installed on the development machine: this follows the documented protocol and is tested against a
// fake app-server (test/fixtures/fake-codex-app-server.mjs).
//   initialize {clientInfo} → initialized (notification)
//   thread/start {model, cwd, approvalPolicy:'never', sandbox:'read-only', baseInstructions} → {thread:{id}}
//   thread/resume {threadId}; turn/start {threadId, input:[{type:'text',text}], effort?} → {turn:{id}}
//   turn/steer {threadId, input, expectedTurnId}; turn/interrupt {threadId, turnId}; thread/compact/start {threadId}
//   notifications: turn/started, turn/completed {turn:{id,status,error}}, item/started, item/completed
//   (agentMessage {text}, mcpToolCall {server, tool, arguments}), thread/tokenUsage/updated {tokenUsage:{total}}, error
//   server requests (approvals / elicitation) are declined: the player may only use our MCP tools.
// MCP: `-c mcp_servers.<name>.url=<gateway url>` + `bearer_token_env_var` (the key travels in the child env only).
import type { ChildProcess } from 'node:child_process'
import type { ModelInfo } from '../model-info.js'
import { defineProvider } from '../registry.js'
import { ProviderError, resolveCost, type CompleteRequest, type CompleteResult, type ModelProvider, type ProviderCapabilities, type ProviderConfig, type ProviderKind, type Usage } from '../types.js'
import { Channel, classifyHarnessError, killTree, spawnHarness, type HarnessDriver, type HarnessEvent, type HarnessSession, type HarnessStartOptions } from './driver.js'
import { harnessOptions, makeRuntimeDir, removeDir, type OpenCodeOptions } from './opencode.js'

export const CODEX_MCP_TOKEN_ENV = 'MCMATE_HARNESS_MCP_TOKEN'
const SAFE_NAME = /^[A-Za-z0-9_-]{1,40}$/

/** `-c` overrides registering our gateway endpoints (pure; tested). */
export function codexConfigArgs(mcp: HarnessStartOptions['mcp']): string[] {
  const out: string[] = []
  for (const [name, ep] of Object.entries(mcp)) {
    if (!SAFE_NAME.test(name)) throw new ProviderError('other', `codex: invalid MCP server name '${name}'`)
    out.push('-c', `mcp_servers.${name}.url=${ep.url}`)
    out.push('-c', `mcp_servers.${name}.bearer_token_env_var=${CODEX_MCP_TOKEN_ENV}`)
    if (ep.timeoutMs) out.push('-c', `mcp_servers.${name}.tool_timeout_sec=${Math.ceil(ep.timeoutMs / 1000)}`)
  }
  return out
}

type Pending = { resolve: (v: any) => void; reject: (e: Error) => void }

/** Line-delimited JSON-RPC client over a child's stdio. */
export class JsonRpcStdio {
  private seq = 0
  private readonly pending = new Map<number, Pending>()
  private buf = ''
  onNotification: (method: string, params: any) => void = () => {}
  onRequest: (method: string, params: any) => unknown = () => {
    throw Object.assign(new Error('method not found'), { code: -32601 })
  }
  onClose: (msg: string) => void = () => {}

  constructor(private readonly child: ChildProcess) {
    child.stdout!.on('data', (d: Buffer) => this.onData(d.toString('utf8')))
    // Görev 20 A23(2): writing to an app-server that just died emits EPIPE / EOF on stdin asynchronously; without a
    // listener that is an uncaught 'error' event and the whole supervisor exits. The exit handler rejects pending calls.
    child.stdin?.on('error', (e: Error) => {
      for (const p of this.pending.values()) p.reject(new ProviderError('other', `codex app-server stdin closed: ${(e as NodeJS.ErrnoException).code ?? e.message}`))
      this.pending.clear()
    })
    let err = ''
    child.stderr!.on('data', (d: Buffer) => (err = (err + d.toString('utf8')).slice(-2000)))
    child.on('exit', (code) => {
      const msg = `codex app-server exited (code ${code})${err ? `: ${err.slice(-300)}` : ''}`
      for (const p of this.pending.values()) p.reject(new ProviderError('other', msg))
      this.pending.clear()
      this.onClose(msg)
    })
    child.on('error', (e) => {
      for (const p of this.pending.values()) p.reject(new ProviderError('other', `cannot start codex: ${e.message}`))
      this.pending.clear()
      this.onClose(`cannot start codex: ${e.message}`)
    })
  }

  private onData(s: string): void {
    this.buf += s
    let i: number
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim()
      this.buf = this.buf.slice(i + 1)
      if (!line) continue
      let m: any
      try {
        m = JSON.parse(line)
      } catch {
        continue
      }
      if (m.id !== undefined && m.method === undefined) {
        const p = this.pending.get(m.id)
        if (!p) continue
        this.pending.delete(m.id)
        if (m.error) p.reject(new ProviderError(classifyHarnessError(String(m.error.message ?? '')) as 'other', `codex: ${String(m.error.message ?? 'error').slice(0, 300)}`))
        else p.resolve(m.result)
      } else if (m.id !== undefined && m.method) {
        void (async () => {
          try {
            const result = await this.onRequest(m.method, m.params)
            this.write({ id: m.id, result })
          } catch (e: any) {
            this.write({ id: m.id, error: { code: e?.code ?? -32603, message: String(e?.message ?? e) } })
          }
        })()
      } else if (m.method) this.onNotification(m.method, m.params)
    }
  }

  private write(o: unknown): void {
    try {
      this.child.stdin!.write(JSON.stringify(o) + '\n')
    } catch {}
  }

  request<T = any>(method: string, params: unknown, timeoutMs = 60_000): Promise<T> {
    const id = ++this.seq
    return new Promise<T>((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id)
        reject(new ProviderError('other', `codex ${method}: no answer in ${Math.round(timeoutMs / 1000)} s`))
      }, timeoutMs)
      t.unref?.()
      this.pending.set(id, {
        resolve: (v) => {
          clearTimeout(t)
          resolve(v)
        },
        reject: (e) => {
          clearTimeout(t)
          reject(e)
        },
      })
      this.write({ id, method, params })
    })
  }

  notify(method: string, params: unknown = {}): void {
    this.write({ method, params })
  }
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/** Codex token breakdown (OpenAI semantics: input includes cached) → Usage. */
export function codexUsage(b: any): Usage {
  const cached = n(b?.cachedInputTokens)
  return { input: Math.max(0, n(b?.inputTokens) - cached), output: n(b?.outputTokens), cacheRead: cached, cacheWrite: 0 }
}

/** Stateful notification → HarnessEvent mapping (pure; tested). */
export class CodexEventMapper {
  activeTurn: string | undefined
  private lastTotal: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  private usageSeq = 0
  private readonly seenTools = new Set<string>()
  constructor(
    readonly threadId: string,
    private readonly model: string,
  ) {}

  map(method: string, p: any): HarnessEvent[] {
    if (p?.threadId && p.threadId !== this.threadId) return []
    switch (method) {
      case 'turn/started':
        this.activeTurn = p?.turn?.id ?? this.activeTurn
        return []
      case 'item/started':
      case 'item/completed': {
        const it = p?.item ?? {}
        if (it.type === 'mcpToolCall' && it.id && !this.seenTools.has(it.id)) {
          this.seenTools.add(it.id)
          return [{ type: 'assistant', messageId: String(it.id), model: this.model, text: [], toolCalls: [{ id: String(it.id), name: `mcp__${it.server}__${it.tool}`, input: it.arguments ?? {} }] }]
        }
        if (method === 'item/completed' && it.type === 'agentMessage' && typeof it.text === 'string' && it.text.trim())
          return [{ type: 'assistant', messageId: String(it.id ?? `msg_${Date.now()}`), model: this.model, text: [it.text], toolCalls: [] }]
        if (method === 'item/completed' && (it.type === 'contextCompaction' || it.type === 'compaction')) return [{ type: 'compacted' }]
        return []
      }
      case 'thread/compacted':
        return [{ type: 'compacted' }]
      case 'thread/tokenUsage/updated': {
        const t = codexUsage(p?.tokenUsage?.total)
        const l = this.lastTotal
        const shrank = t.input < l.input || t.output < l.output || t.cacheRead < l.cacheRead
        const d: Usage = shrank ? t : { input: t.input - l.input, output: t.output - l.output, cacheRead: t.cacheRead - l.cacheRead, cacheWrite: 0 }
        this.lastTotal = t
        if (!d.input && !d.output && !d.cacheRead) return []
        return [{ type: 'usage', messageId: `${p?.turnId ?? this.activeTurn ?? 'turn'}:${++this.usageSeq}`, model: this.model, usage: d, costUsd: null }]
      }
      case 'error': {
        const msg = String(p?.error?.message ?? 'error')
        if (p?.willRetry) return [{ type: 'retry', attempt: 1, message: msg, delayMs: 0, kind: classifyHarnessError(msg) }]
        return [{ type: 'error', message: msg, kind: classifyHarnessError(msg) }]
      }
      case 'turn/completed': {
        const turn = p?.turn ?? {}
        if (!turn.id || turn.id === this.activeTurn) this.activeTurn = undefined
        const out: HarnessEvent[] = []
        if (turn.status === 'failed') {
          const msg = String(turn.error?.message ?? 'turn failed')
          out.push({ type: 'error', message: msg, kind: classifyHarnessError(msg) })
        } else if (turn.status === 'interrupted') out.push({ type: 'error', message: 'interrupted', kind: 'aborted' })
        out.push({ type: 'idle' })
        return out
      }
    }
    return []
  }
}

class CodexSession implements HarnessSession {
  private readonly ch = new Channel<HarnessEvent>()
  /** Context given with reply=false (Codex has no "append without a turn"): sent with the next turn. */
  private pendingContext: string[] = []
  private closed = false
  constructor(
    readonly sessionId: string,
    readonly model: string,
    readonly resumed: boolean,
    private readonly rpc: JsonRpcStdio,
    private readonly child: ChildProcess,
    private readonly mapper: CodexEventMapper,
    private readonly effort: string | undefined,
    private readonly runtimeDir: string | undefined,
  ) {
    rpc.onNotification = (m, p) => {
      for (const h of this.mapper.map(m, p)) this.ch.push(h)
    }
    rpc.onClose = (msg) => {
      if (!this.closed) this.ch.push({ type: 'closed', message: msg })
      this.ch.end()
    }
  }

  events(): AsyncIterable<HarnessEvent> {
    return this.ch
  }

  async send(text: string, o: { reply: boolean }): Promise<void> {
    if (!o.reply) {
      this.pendingContext.push(text)
      return
    }
    const input = [...this.pendingContext.splice(0), text].map((t) => ({ type: 'text', text: t }))
    const active = this.mapper.activeTurn
    if (active) {
      try {
        await this.rpc.request('turn/steer', { threadId: this.sessionId, input, expectedTurnId: active })
        return
      } catch {
        // The turn ended meanwhile: start a new one.
      }
    }
    const r = await this.rpc.request<{ turn?: { id?: string } }>('turn/start', { threadId: this.sessionId, input, ...(this.effort ? { effort: this.effort } : {}) })
    if (r?.turn?.id) this.mapper.activeTurn = r.turn.id
  }

  async interrupt(): Promise<void> {
    const t = this.mapper.activeTurn
    if (t) await this.rpc.request('turn/interrupt', { threadId: this.sessionId, turnId: t }, 15_000)
  }

  async compact(): Promise<void> {
    await this.rpc.request('thread/compact/start', { threadId: this.sessionId })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    const exited = this.child.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => this.child.once('exit', () => r()))
    killTree(this.child)
    await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 3000).unref?.())])
    this.ch.end()
    if (this.runtimeDir) removeDir(this.runtimeDir)
  }
}

/** Codex effort names (low/medium/high/xhigh); 'max' maps to 'xhigh'. */
const codexEffort = (e: string | undefined) => (e === 'max' ? 'xhigh' : e)

export class CodexDriver implements HarnessDriver {
  readonly id = 'codex' as const
  constructor(private readonly o: OpenCodeOptions = {}) {}

  async start(s: HarnessStartOptions, extra: { ownsCwd?: boolean } = {}): Promise<HarnessSession> {
    const bearers = new Set(Object.values(s.mcp).map((e) => e.bearer))
    if (bearers.size > 1) throw new ProviderError('other', 'codex: all MCP endpoints must share one gateway key')
    const args = [...(this.o.prefixArgs ?? []), ...codexConfigArgs(s.mcp), 'app-server', ...(this.o.args ?? [])]
    const child = spawnHarness(this.o.command ?? 'codex', args, { cwd: s.cwd, stdin: 'pipe', extraEnv: bearers.size ? { [CODEX_MCP_TOKEN_ENV]: [...bearers][0]! } : {} })
    const rpc = new JsonRpcStdio(child)
    const timeout = (this.o.startupTimeoutSec ?? 60) * 1000
    try {
      rpc.onRequest = (method) => {
        if (method === 'mcpServer/elicitation/request') return { action: 'decline', content: null }
        if (/requestApproval$/.test(method)) return { decision: 'decline' }
        throw Object.assign(new Error(`unsupported request ${method}`), { code: -32601 })
      }
      await rpc.request('initialize', { clientInfo: { name: 'mcmate', title: 'mcmate', version: '1.0.0' } }, timeout)
      rpc.notify('initialized', {})
      let threadId: string | undefined
      let resumed = false
      if (s.resume) {
        try {
          const r = await rpc.request<{ thread?: { id?: string } }>('thread/resume', { threadId: s.resume }, timeout)
          if (r?.thread?.id) {
            threadId = r.thread.id
            resumed = true
          }
        } catch {
          s.log?.({ t: 'harness_resume_yok', harness: 'codex' })
        }
      }
      if (!threadId) {
        const r = await rpc.request<{ thread?: { id?: string } }>(
          'thread/start',
          { model: s.model, cwd: s.cwd, approvalPolicy: 'never', sandbox: 'read-only', baseInstructions: s.systemPrompt },
          timeout,
        )
        threadId = r?.thread?.id
        if (!threadId) throw new ProviderError('other', 'codex thread/start: no thread id')
      }
      return new CodexSession(threadId, s.model, resumed, rpc, child, new CodexEventMapper(threadId, s.model), codexEffort(s.effort), extra.ownsCwd ? s.cwd : undefined)
    } catch (e) {
      killTree(child)
      throw e
    }
  }
}

export class CodexProvider implements ModelProvider {
  readonly id = 'codex-app-server'
  readonly kind: ProviderKind
  readonly capabilities: ProviderCapabilities = { webSearch: false, promptCache: false, streamingInputPriority: false, subscriptionQuota: false }
  /** Internal (tests): extra driver options (prefixArgs). */
  testOptions: Partial<OpenCodeOptions> = {}
  constructor(private readonly cfg: ProviderConfig & { id: string }) {
    this.kind = cfg.kind
  }

  async listModels(): Promise<ModelInfo[]> {
    return []
  }

  /** One-shot: a fresh app-server + thread per call (advisor calls are rare). */
  async complete(req: CompleteRequest): Promise<CompleteResult> {
    if (req.tools && req.tools !== 'none') throw new ProviderError('other', 'codex-app-server complete(): tools are not supported')
    const t0 = Date.now()
    const cwd = makeRuntimeDir('codex-advisor')
    const sess = await new CodexDriver({ ...harnessOptions(this.cfg), ...this.testOptions }).start({ model: req.model, effort: req.effort, systemPrompt: req.system, mcp: {}, cwd }, { ownsCwd: true })
    const onAbort = () => void sess.interrupt().catch(() => {})
    req.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const text: string[] = []
      const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
      let calls = 0
      await sess.send(req.prompt, { reply: true })
      for await (const e of sess.events()) {
        if (e.type === 'assistant') text.push(...e.text)
        else if (e.type === 'usage') {
          calls++
          usage.input += e.usage.input
          usage.output += e.usage.output
          usage.cacheRead += e.usage.cacheRead
        } else if (e.type === 'error') throw new ProviderError(e.kind, `codex: ${e.message.slice(0, 300)}`)
        else if (e.type === 'closed') throw new ProviderError('other', e.message ?? 'codex closed')
        else if (e.type === 'idle') break
      }
      if (req.signal.aborted) throw new ProviderError('aborted', 'aborted')
      return { text: text.join('\n'), end: { usage, ...resolveCost(usage, null), model: req.model, apiCalls: Math.max(1, calls), durationMs: Date.now() - t0 } }
    } finally {
      req.signal.removeEventListener('abort', onAbort)
      await sess.close()
    }
  }
}

export const codexAppServerProviderPlugin = defineProvider({ id: 'codex-app-server', stability: 'experimental', capabilities: { player: 'harness' } }, (cfg) => new CodexProvider(cfg))
