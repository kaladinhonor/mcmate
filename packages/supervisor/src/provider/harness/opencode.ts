// OpenCode harness driver (Task 15, EK 1): runs the user's own logged-in OpenCode (`opencode serve`, headless HTTP
// server) as the in-game player and as a one-shot advisor (`complete()`).
//
// Verified against opencode-ai 1.19.6 (`GET /doc` OpenAPI): v1 session API
//   POST /session, GET /session/{id}, POST /session/{id}/prompt_async (204), POST /session/{id}/message (sync),
//   POST /session/{id}/abort, POST /session/{id}/summarize {providerID, modelID}, GET /event (SSE), GET /provider.
// Process: `opencode serve --hostname 127.0.0.1 --port 0`; the chosen port is read from stdout ("listening on ...").
// Auth: OPENCODE_SERVER_PASSWORD (HTTP basic, user `opencode`) — a random password per process.
// Config: OPENCODE_CONFIG points to a generated file in an isolated runtime dir: our MCP endpoints (remote,
// gateway URLs, bearer key via `{env:...}` substitution so it never touches disk), a `mcmate-player` agent whose
// prompt is our system prompt and which may use only our MCP tools (every built-in tool and permission denied),
// and a tool-less `mcmate-advisor` agent. OPENCODE_DISABLE_CLAUDE_CODE=1 keeps the user's ~/.claude/CLAUDE.md out.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync, type ChildProcess } from 'node:child_process'
import { taskkillSpec } from '../cli-subprocess.js'
import type { ModelInfo } from '../model-info.js'
import { defineProvider } from '../registry.js'
import { ProviderError, resolveCost, type CompleteRequest, type CompleteResult, type Effort, type ModelProvider, type ProviderCapabilities, type ProviderConfig, type ProviderKind, type Usage } from '../types.js'
import { Channel, classifyHarnessError, killTree, spawnHarness, splitModel, type HarnessDriver, type HarnessEvent, type HarnessSession, type HarnessStartOptions } from './driver.js'

export const OPENCODE_PLAYER_AGENT = 'mcmate-player'
export const OPENCODE_ADVISOR_AGENT = 'mcmate-advisor'
export const OPENCODE_MCP_TOKEN_ENV = 'MCMATE_HARNESS_MCP_TOKEN'

export interface OpenCodeOptions {
  /** Binary: path or bare command on PATH (default `opencode`). */
  command?: string
  /** Seconds to wait for `opencode serve` to listen (default 60). */
  startupTimeoutSec?: number
  /** Extra args after `serve` (validated by spawnHarness when a .cmd shim is used). */
  args?: string[]
  /** Internal (tests): args before the subcommand, e.g. a script path when `command` is node. Not a setting. */
  prefixArgs?: string[]
}

const fwd = (p: string) => p.replace(/\\/g, '/')

/** OpenCode config for one mcmate server process (pure; tested). */
export function buildOpenCodeConfig(o: { mcp: HarnessStartOptions['mcp']; playerPromptFile?: string }): Record<string, unknown> {
  const mcp: Record<string, unknown> = {}
  const tools: Record<string, boolean> = { '*': false }
  const permission: Record<string, string> = { '*': 'deny' }
  for (const [name, ep] of Object.entries(o.mcp)) {
    mcp[name] = {
      type: 'remote',
      url: ep.url,
      enabled: true,
      oauth: false,
      headers: { Authorization: `Bearer {env:${OPENCODE_MCP_TOKEN_ENV}}` },
      ...(ep.timeoutMs ? { timeout: ep.timeoutMs } : {}),
    }
    tools[`${name}_*`] = true
    permission[`${name}_*`] = 'allow'
  }
  return {
    $schema: 'https://opencode.ai/config.json',
    autoupdate: false,
    share: 'disabled',
    instructions: [],
    mcp,
    default_agent: OPENCODE_PLAYER_AGENT,
    agent: {
      [OPENCODE_PLAYER_AGENT]: {
        mode: 'primary',
        description: 'mcmate in-game player (Minecraft MCP tools only)',
        prompt: o.playerPromptFile ? `{file:${fwd(o.playerPromptFile)}}` : 'You are a Minecraft companion. Use only the provided tools.',
        tools,
        permission,
      },
      [OPENCODE_ADVISOR_AGENT]: {
        mode: 'primary',
        description: 'mcmate advisor (no tools)',
        prompt: 'Follow the system instructions exactly. You have no tools.',
        tools: { '*': false },
        permission: { '*': 'deny' },
      },
    },
  }
}

/** Running `opencode serve` process + minimal HTTP client. */
export class OpenCodeServer {
  baseUrl = ''
  private child: ChildProcess | undefined
  private readonly basicAuthKey = crypto.randomBytes(18).toString('hex')
  private exited = false
  readonly exitPromise: Promise<string>
  private resolveExit!: (s: string) => void

  constructor(
    private readonly o: { command: string; cwd: string; configFile: string; mcpToken?: string; startupTimeoutMs: number; args?: string[]; prefixArgs?: string[]; log?: (o: Record<string, unknown>) => void },
  ) {
    this.exitPromise = new Promise((r) => (this.resolveExit = r))
  }

  get alive(): boolean {
    return !this.exited
  }

  async start(): Promise<void> {
    const env: Record<string, string> = {
      OPENCODE_CONFIG: this.o.configFile,
      OPENCODE_SERVER_PASSWORD: this.basicAuthKey,
      OPENCODE_DISABLE_CLAUDE_CODE: '1',
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      ...(this.o.mcpToken ? { [OPENCODE_MCP_TOKEN_ENV]: this.o.mcpToken } : {}),
    }
    const child = spawnHarness(this.o.command, [...(this.o.prefixArgs ?? []), 'serve', '--hostname', '127.0.0.1', '--port', '0', ...(this.o.args ?? [])], { cwd: this.o.cwd, extraEnv: env })
    this.child = child
    let out = ''
    let err = ''
    // Görev 20 A23(1): a server that never reports its port (startup timeout, bad output) is killed, not leaked.
    const url = await new Promise<string>((resolve, reject) => {
      const rejectAndKill = (e: Error) => {
        if (!this.exited) killTree(child)
        reject(e)
      }
      const t = setTimeout(() => rejectAndKill(new ProviderError('other', `opencode serve did not start within ${Math.round(this.o.startupTimeoutMs / 1000)} s${err ? `: ${err.slice(-300)}` : ''}`)), this.o.startupTimeoutMs)
      t.unref?.()
      child.stdout!.on('data', (d: Buffer) => {
        out = (out + d.toString('utf8')).slice(-4000)
        const m = /listening on (http:\/\/127\.0\.0\.1:\d+)/.exec(out)
        if (m) {
          clearTimeout(t)
          resolve(m[1]!)
        }
      })
      child.stderr!.on('data', (d: Buffer) => {
        err = (err + d.toString('utf8')).slice(-4000)
      })
      child.on('error', (e) => {
        clearTimeout(t)
        reject(new ProviderError('other', `cannot start opencode (${this.o.command}): ${e.message}`))
      })
      child.on('exit', (code) => {
        this.exited = true
        clearTimeout(t)
        const msg = `opencode serve exited (code ${code})${err ? `: ${err.slice(-300)}` : ''}`
        this.resolveExit(msg)
        reject(new ProviderError('other', msg))
      })
    })
    this.baseUrl = url
  }

  private headers(json = true): Record<string, string> {
    return { authorization: 'Basic ' + Buffer.from(`opencode:${this.basicAuthKey}`).toString('base64'), ...(json ? { 'content-type': 'application/json' } : {}) }
  }

  async req<T = unknown>(method: string, p: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const r = await fetch(this.baseUrl + p, { method, headers: this.headers(body !== undefined), ...(body !== undefined ? { body: JSON.stringify(body) } : {}), ...(signal ? { signal } : {}) })
    const text = await r.text()
    if (!r.ok) throw new ProviderError(r.status === 401 ? 'auth' : 'other', `opencode ${method} ${p.replace(/ses_[A-Za-z0-9]+/, 'ses_*')}: HTTP ${r.status} ${text.slice(0, 300)}`)
    if (!text) return undefined as T
    try {
      return JSON.parse(text) as T
    } catch {
      return text as T
    }
  }

  /** SSE `/event` stream as parsed JSON objects; ends when the connection closes or `signal` aborts. */
  async *events(signal: AbortSignal): AsyncGenerator<any> {
    const r = await fetch(this.baseUrl + '/event', { headers: { ...this.headers(false), accept: 'text/event-stream' }, signal })
    if (!r.ok || !r.body) throw new ProviderError('other', `opencode /event: HTTP ${r.status}`)
    const dec = new TextDecoder()
    let buf = ''
    for await (const chunk of r.body as unknown as AsyncIterable<Uint8Array>) {
      buf += dec.decode(chunk, { stream: true }).replace(/\r\n/g, '\n')
      let i: number
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        const data = block
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).trimStart())
          .join('\n')
        if (!data) continue
        try {
          yield JSON.parse(data)
        } catch {}
      }
    }
  }

  /** Model variants (reasoning effort presets) of `providerID/modelID`; [] when unknown. */
  async variants(providerID: string, modelID: string): Promise<string[]> {
    try {
      const r = await this.req<{ all?: { id: string; models?: Record<string, { variants?: Record<string, unknown> }> }[] }>('GET', '/provider')
      const m = r?.all?.find((p) => p.id === providerID)?.models?.[modelID]
      return m?.variants ? Object.keys(m.variants) : []
    } catch {
      return []
    }
  }

  /** Synchronous kill for process 'exit' handlers (async work does not run there). */
  stopSync(): void {
    const pid = this.child?.pid
    if (!pid || this.exited) return
    try {
      if (process.platform === 'win32') {
        // Release fix 26 (class 3): same helper environment as killTree (no keys for the system tool).
        const t = taskkillSpec(pid)
        spawnSync(t.file, t.args, { ...t.options, timeout: 5000 })
      } else killTree(this.child!)
    } catch {
      /* already gone */
    }
  }

  /** Kills the process tree; resolves when it exited (at most ~3 s). */
  stop(): Promise<void> {
    if (!this.child || this.exited) return Promise.resolve()
    killTree(this.child)
    return Promise.race([this.exitPromise.then(() => {}), new Promise<void>((r) => setTimeout(r, 3000).unref?.())])
  }
}

/** Isolated runtime dir (not inside any project, so no AGENTS.md / project config is picked up). */
export function makeRuntimeDir(prefix: string): string {
  const d = path.join(os.tmpdir(), 'mcmate-harness', `${prefix}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`)
  fs.mkdirSync(d, { recursive: true })
  return d
}

/** Best-effort recursive delete (Windows: the harness may release the directory a moment after exit). */
export function removeDir(d: string): void {
  try {
    fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  } catch {}
}

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/** OpenCode assistant message tokens → Usage (reasoning tokens count as output, like the Anthropic usage). */
export function openCodeUsage(tokens: any): Usage {
  return { input: n(tokens?.input), output: n(tokens?.output) + n(tokens?.reasoning), cacheRead: n(tokens?.cache?.read), cacheWrite: n(tokens?.cache?.write) }
}

/**
 * Stateful translation of OpenCode bus events (one session) into HarnessEvents. Pure (no I/O) so it can be tested
 * with recorded events.
 */
export class OpenCodeEventMapper {
  private readonly texts = new Map<string, Map<string, string>>()
  private readonly seenTools = new Set<string>()
  private readonly finished = new Set<string>()
  private busy = false

  constructor(
    private readonly sessionId: string,
    private readonly servers: readonly string[],
  ) {}

  /** `minecraft_run_skill` → `mcp__minecraft__run_skill` for our servers; other names unchanged. */
  toolName(name: string): string {
    for (const s of this.servers) if (name.startsWith(`${s}_`)) return `mcp__${s}__${name.slice(s.length + 1)}`
    return name
  }

  map(ev: any): HarnessEvent[] {
    const p = ev?.properties ?? {}
    const sid = p.sessionID ?? p.info?.sessionID ?? p.part?.sessionID
    if (sid !== this.sessionId) return []
    const out: HarnessEvent[] = []
    switch (ev.type) {
      case 'message.part.updated': {
        const part = p.part
        if (part?.type === 'text' && !part.synthetic && typeof part.text === 'string') {
          let m = this.texts.get(part.messageID)
          if (!m) this.texts.set(part.messageID, (m = new Map()))
          m.set(part.id, part.text)
        } else if (part?.type === 'tool' && part.callID && !this.seenTools.has(part.callID)) {
          const st = part.state?.status
          if (st === 'running' || st === 'completed' || st === 'error') {
            this.seenTools.add(part.callID)
            out.push({ type: 'assistant', messageId: part.messageID, model: '', text: [], toolCalls: [{ id: part.callID, name: this.toolName(String(part.tool)), input: part.state?.input ?? {} }] })
          }
        }
        break
      }
      case 'message.updated': {
        const info = p.info
        if (info?.role !== 'assistant' || !info.time?.completed || this.finished.has(info.id)) break
        this.finished.add(info.id)
        const model = `${info.providerID}/${info.modelID}`
        const texts = [...(this.texts.get(info.id)?.values() ?? [])].filter((t) => t.trim())
        this.texts.delete(info.id)
        out.push({ type: 'assistant', messageId: info.id, model, text: texts, toolCalls: [] })
        out.push({ type: 'usage', messageId: info.id, model, usage: openCodeUsage(info.tokens), costUsd: typeof info.cost === 'number' ? info.cost : null })
        if (info.error) {
          const name = String(info.error.name ?? '')
          const msg = String(info.error.data?.message ?? name)
          if (name !== 'MessageAbortedError') out.push({ type: 'error', message: msg, kind: name === 'ProviderAuthError' ? 'auth' : classifyHarnessError(msg) })
        }
        break
      }
      case 'session.status': {
        const st = p.status
        if (st?.type === 'busy') this.busy = true
        else if (st?.type === 'retry') {
          const msg = String(st.message ?? 'retry')
          const kind = st.action?.reason === 'free_tier_limit' ? 'rate_limit' : classifyHarnessError(msg)
          out.push({ type: 'retry', attempt: Number(st.attempt) || 1, message: msg, delayMs: Math.max(0, Number(st.next ?? 0) - Date.now()), kind })
        } else if (st?.type === 'idle' && this.busy) {
          this.busy = false
          out.push({ type: 'idle' })
        }
        break
      }
      case 'session.idle':
        if (this.busy) {
          this.busy = false
          out.push({ type: 'idle' })
        }
        break
      case 'session.error': {
        const e = p.error
        const name = String(e?.name ?? '')
        const msg = String(e?.data?.message ?? name ?? 'error')
        out.push({ type: 'error', message: msg, kind: name === 'MessageAbortedError' ? 'aborted' : name === 'ProviderAuthError' ? 'auth' : classifyHarnessError(msg) })
        break
      }
      case 'session.compacted':
        out.push({ type: 'compacted' })
        break
    }
    return out
  }
}

class OpenCodeSession implements HarnessSession {
  private readonly ch = new Channel<HarnessEvent>()
  private readonly ac = new AbortController()
  private closed = false
  constructor(
    readonly sessionId: string,
    readonly model: string,
    readonly resumed: boolean,
    private readonly server: OpenCodeServer,
    private readonly variant: string | undefined,
    private readonly mapper: OpenCodeEventMapper,
    private readonly runtimeDir: string,
    private readonly cleanup: () => Promise<void>,
    private readonly log?: (o: Record<string, unknown>) => void,
  ) {}

  /** Opens /event (waits for the first event, `server.connected`) and starts pumping. */
  async connect(): Promise<void> {
    const it = this.server.events(this.ac.signal)
    const r = await it.next()
    if (!r.done) for (const h of this.mapper.map(r.value)) this.ch.push(h)
    this.pump(it)
  }

  /** Pumps /event into the channel (reconnects while the server lives). */
  private pump(first: AsyncGenerator<any>): void {
    void (async () => {
      let it: AsyncGenerator<any> | undefined = first
      while (!this.closed) {
        try {
          for await (const ev of it ?? this.server.events(this.ac.signal)) for (const h of this.mapper.map(ev)) this.ch.push(h)
        } catch (e) {
          if (this.closed) break
          this.log?.({ t: 'harness_olay_hata', msg: String((e as Error)?.message ?? e).slice(0, 200) })
        }
        it = undefined
        if (this.closed) break
        if (!this.server.alive) {
          this.ch.push({ type: 'closed', message: await this.server.exitPromise })
          break
        }
        await new Promise((r) => setTimeout(r, 500))
      }
      this.ch.end()
    })()
  }

  events(): AsyncIterable<HarnessEvent> {
    return this.ch
  }

  async send(text: string, o: { reply: boolean }): Promise<void> {
    const { providerID, modelID } = splitModel(this.model)
    await this.server.req('POST', `/session/${this.sessionId}/prompt_async`, {
      agent: OPENCODE_PLAYER_AGENT,
      model: { providerID, modelID },
      ...(this.variant ? { variant: this.variant } : {}),
      ...(o.reply ? {} : { noReply: true }),
      parts: [{ type: 'text', text }],
    })
  }

  async interrupt(): Promise<void> {
    await this.server.req('POST', `/session/${this.sessionId}/abort`)
  }

  async compact(): Promise<void> {
    const { providerID, modelID } = splitModel(this.model)
    await this.server.req('POST', `/session/${this.sessionId}/summarize`, { providerID, modelID })
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.ac.abort()
    await this.server.stop()
    this.ch.end()
    await this.cleanup()
    removeDir(this.runtimeDir)
  }
}

export class OpenCodeDriver implements HarnessDriver {
  readonly id = 'opencode' as const
  constructor(private readonly o: OpenCodeOptions = {}) {}

  async start(s: HarnessStartOptions): Promise<HarnessSession> {
    const { providerID, modelID } = splitModel(s.model)
    const promptFile = path.join(s.cwd, 'player-prompt.md')
    fs.writeFileSync(promptFile, s.systemPrompt, 'utf8')
    const configFile = path.join(s.cwd, 'opencode.mcmate.json')
    fs.writeFileSync(configFile, JSON.stringify(buildOpenCodeConfig({ mcp: s.mcp, playerPromptFile: promptFile }), null, 2), 'utf8')
    const bearers = new Set(Object.values(s.mcp).map((e) => e.bearer))
    if (bearers.size > 1) throw new ProviderError('other', 'opencode: all MCP endpoints must share one gateway key')
    const server = new OpenCodeServer({
      command: this.o.command ?? 'opencode',
      cwd: s.cwd,
      configFile,
      mcpToken: [...bearers][0],
      startupTimeoutMs: (this.o.startupTimeoutSec ?? 60) * 1000,
      args: this.o.args,
      prefixArgs: this.o.prefixArgs,
      log: s.log,
    })
    try {
      await server.start()
      let sessionId: string | undefined
      let resumed = false
      if (s.resume) {
        try {
          const got = await server.req<{ id?: string }>('GET', `/session/${encodeURIComponent(s.resume)}`)
          if (got?.id === s.resume) {
            sessionId = s.resume
            resumed = true
          }
        } catch {
          s.log?.({ t: 'harness_resume_yok', harness: 'opencode' })
        }
      }
      if (!sessionId) sessionId = (await server.req<{ id: string }>('POST', '/session', { title: 'mcmate player' })).id
      const variants = s.effort ? await server.variants(providerID, modelID) : []
      const variant = s.effort && variants.includes(s.effort) ? s.effort : undefined
      const mapper = new OpenCodeEventMapper(sessionId, Object.keys(s.mcp))
      const sess = new OpenCodeSession(sessionId, s.model, resumed, server, variant, mapper, s.cwd, async () => {}, s.log)
      // Subscribe before the first prompt so no event is lost.
      await sess.connect()
      return sess
    } catch (e) {
      await server.stop()
      throw e
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Provider plugin: `adapter: "opencode-serve"` (advisor/researcher/summarizer via complete(); player via
// query-adapter.ts harnessQuery()).
// ---------------------------------------------------------------------------------------------

export class OpenCodeProvider implements ModelProvider {
  readonly id = 'opencode-serve'
  readonly kind: ProviderKind
  readonly capabilities: ProviderCapabilities = { webSearch: false, promptCache: false, streamingInputPriority: false, subscriptionQuota: false }
  private server: Promise<OpenCodeServer> | undefined
  private runtimeDir: string | undefined

  constructor(private readonly cfg: ProviderConfig & { id: string }) {
    this.kind = cfg.kind
  }

  /** Internal (tests): extra driver options (prefixArgs). */
  testOptions: Partial<OpenCodeOptions> = {}

  private options(): OpenCodeOptions {
    return { ...harnessOptions(this.cfg), ...this.testOptions }
  }

  private shared(): Promise<OpenCodeServer> {
    if (this.server) return this.server.then((s) => (s.alive ? s : ((this.server = undefined), this.shared())))
    const dir = (this.runtimeDir = makeRuntimeDir('opencode-advisor'))
    const configFile = path.join(dir, 'opencode.mcmate.json')
    fs.writeFileSync(configFile, JSON.stringify(buildOpenCodeConfig({ mcp: {} }), null, 2), 'utf8')
    const o = this.options()
    const s = new OpenCodeServer({ command: o.command ?? 'opencode', cwd: dir, configFile, startupTimeoutMs: (o.startupTimeoutSec ?? 60) * 1000, args: o.args, prefixArgs: o.prefixArgs })
    const p = s.start().then(
      () => {
        // 'exit' handlers run synchronously: the async stop() would never finish there (Görev 20 A23(1)).
        process.once('exit', () => s.stopSync())
        return s
      },
      async (e) => {
        await s.stop()
        throw e
      },
    )
    this.server = p
    p.catch(() => (this.server = undefined))
    return p
  }

  async listModels(): Promise<ModelInfo[]> {
    const s = await this.shared()
    const r = await s.req<{ all?: { id: string; models?: Record<string, { name?: string; cost?: { input?: number; output?: number }; limit?: { context?: number } }> }[]; connected?: string[] }>('GET', '/provider')
    const out: ModelInfo[] = []
    const fetchedAt = new Date().toISOString()
    for (const p of r?.all ?? []) {
      if (r.connected && !r.connected.includes(p.id)) continue
      for (const [id, m] of Object.entries(p.models ?? {}))
        out.push({
          id: `${p.id}/${id}`,
          provider: this.cfg.id,
          fetchedAt,
          ...(m.name ? { displayName: m.name } : {}),
          ...(m.limit?.context ? { contextWindow: m.limit.context } : {}),
          ...(m.cost && typeof m.cost.input === 'number' && typeof m.cost.output === 'number' ? { pricing: { inPerMTok: m.cost.input, outPerMTok: m.cost.output } } : {}),
        })
    }
    return out
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    if (req.tools && req.tools !== 'none') throw new ProviderError('other', 'opencode-serve complete(): tools are not supported (advisor runs tool-less)')
    const t0 = Date.now()
    const { providerID, modelID } = splitModel(req.model)
    const s = await this.shared()
    const sess = await s.req<{ id: string }>('POST', '/session', { title: 'mcmate advisor' })
    const onAbort = () => void s.req('POST', `/session/${sess.id}/abort`).catch(() => {})
    req.signal.addEventListener('abort', onAbort, { once: true })
    try {
      const variants = req.effort ? await s.variants(providerID, modelID) : []
      const r = await s.req<{ info?: any; parts?: any[] }>(
        'POST',
        `/session/${sess.id}/message`,
        {
          agent: OPENCODE_ADVISOR_AGENT,
          model: { providerID, modelID },
          ...(req.effort && variants.includes(req.effort) ? { variant: req.effort } : {}),
          system: req.system,
          parts: [{ type: 'text', text: req.prompt }],
        },
        req.signal,
      )
      if (req.signal.aborted) throw new ProviderError('aborted', 'aborted')
      const info = r?.info ?? {}
      if (info.error) {
        const msg = String(info.error.data?.message ?? info.error.name ?? 'error')
        throw new ProviderError(info.error.name === 'ProviderAuthError' ? 'auth' : (classifyHarnessError(msg) as 'rate_limit'), `opencode: ${msg.slice(0, 300)}`)
      }
      const text = (r?.parts ?? []).filter((p) => p?.type === 'text' && !p.synthetic).map((p) => String(p.text ?? '')).join('')
      const usage = openCodeUsage(info.tokens)
      const cost = resolveCost(usage, typeof info.cost === 'number' ? info.cost : null)
      return { text, end: { usage, ...cost, model: req.model, apiCalls: 1, durationMs: Date.now() - t0 } }
    } catch (e) {
      if (req.signal.aborted) throw new ProviderError('aborted', 'aborted')
      throw e
    } finally {
      req.signal.removeEventListener('abort', onAbort)
      void s.req('DELETE', `/session/${sess.id}`).catch(() => {})
    }
  }

  /** Stops the shared advisor server (tests / shutdown). */
  async close(): Promise<void> {
    const p = this.server
    this.server = undefined
    if (p) await (await p.catch(() => undefined))?.stop()
    if (this.runtimeDir) removeDir(this.runtimeDir)
  }
}

/** `providers.<id>.harness` options (command / startupTimeoutSec / args). */
export function harnessOptions(cfg: ProviderConfig): OpenCodeOptions {
  const h = (cfg as { harness?: { command?: string; startupTimeoutSec?: number; args?: string[] } }).harness ?? {}
  return { ...(h.command ? { command: h.command } : {}), ...(h.startupTimeoutSec ? { startupTimeoutSec: h.startupTimeoutSec } : {}), ...(h.args ? { args: [...h.args] } : {}) }
}

export const openCodeServeProviderPlugin = defineProvider({ id: 'opencode-serve', stability: 'experimental', capabilities: { player: 'harness' } }, (cfg) => new OpenCodeProvider(cfg))

export type { Effort }
