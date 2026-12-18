// cli-subprocess adapter (TASARIM §17.b): runs the user's own logged-in official CLI (claude, codex, agy)
// headless as a child process. complete() only (advisor / researcher roles; never the player).
//  - The prompt goes through stdin (never the command line); fixed preset args + a validated model id only.
//  - Timeout and cancellation kill the whole process tree.
//  - The child env is filtered: API keys / tokens / secrets are not passed (the CLI uses its own login).
//  - This module never reads, copies or stores the CLI's tokens or credential files.
// Presets are data: supervisor/presets/cli/<id>.json (presets.ts).
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { childEnv, stripHostMarkers } from '../child-env.js'
import { configuredSecretNames } from '../env.js'
import type { ModelInfo } from './model-info.js'
import { loadCliPreset, type CliPreset } from './presets.js'
import { defineProvider } from './registry.js'
import { ProviderError, resolveCost, type CompleteRequest, type CompleteResult, type ModelProvider, type ProviderCapabilities, type ProviderErrorKind, type ProviderKind, type TurnEnd, type Usage } from './types.js'

export type CliParserId = 'claude-json' | 'codex-jsonl' | 'text'

export interface CliParsed {
  text: string
  usage: Usage
  /** Cost reported by the CLI itself (claude json `total_cost_usd`); null otherwise. */
  costUsd: number | null
  model?: string
}

const MAX_STDOUT = 16 * 1024 * 1024
const MAX_STDERR = 64 * 1024
const ZERO: Usage = Object.freeze({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }) as Usage

const n = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0)

/** Thrown by parsers when the CLI reported an error in its structured output. */
export class CliReportedError extends Error {
  constructor(message: string, readonly kind: ProviderErrorKind = 'other') {
    super(message)
    this.name = 'CliReportedError'
  }
}

/** Error kind from free text (stderr / CLI error message). */
export function classifyCliError(text: string): ProviderErrorKind {
  if (/not logged in|please log ?in|login required|run .*login|unauthori[sz]ed|invalid api key|authentication|\b401\b|\b403\b/i.test(text)) return 'auth'
  if (/rate.?limit|usage limit|quota|too many requests|\b429\b/i.test(text)) return 'rate_limit'
  return 'other'
}

// ---------------------------------------------------------------------------------------------
// Output parsers
// ---------------------------------------------------------------------------------------------

/** `claude -p --output-format json`: one result object (tolerates extra lines before it). */
export function parseClaudeJson(stdout: string): CliParsed {
  let obj: Record<string, any> | undefined
  const whole = stdout.trim()
  try {
    obj = JSON.parse(whole)
  } catch {
    for (const line of whole.split(/\r?\n/).reverse()) {
      try {
        const o = JSON.parse(line)
        if (o && typeof o === 'object' && o.type === 'result') {
          obj = o
          break
        }
      } catch {
        /* not JSON */
      }
    }
  }
  if (!obj || typeof obj !== 'object') throw new CliReportedError('claude: no JSON result in output')
  if (Array.isArray(obj)) obj = obj.findLast((o: any) => o?.type === 'result') ?? {}
  if (obj!.is_error === true || (typeof obj!.subtype === 'string' && obj!.subtype !== 'success')) {
    const msg = typeof obj!.result === 'string' && obj!.result ? obj!.result : `claude: ${obj!.subtype ?? 'error'}`
    const status = Number(obj!.api_error_status)
    const kind: ProviderErrorKind = status === 429 ? 'rate_limit' : status === 401 || status === 403 ? 'auth' : obj!.subtype === 'error_max_turns' ? 'max_turns' : classifyCliError(msg)
    throw new CliReportedError(msg.slice(0, 500), kind)
  }
  const u = (obj!.usage ?? {}) as Record<string, unknown>
  const usage: Usage = { input: n(u.input_tokens), output: n(u.output_tokens), cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens) }
  const cost = obj!.total_cost_usd
  const mu = obj!.modelUsage && typeof obj!.modelUsage === 'object' ? Object.keys(obj!.modelUsage) : []
  return {
    text: typeof obj!.result === 'string' ? obj!.result : '',
    usage,
    costUsd: typeof cost === 'number' && Number.isFinite(cost) && cost >= 0 ? cost : null,
    ...(mu.length ? { model: mu[0] } : {}),
  }
}

/**
 * `codex exec --json`: JSONL events; the answer is the LAST agent message.
 * Current format: item.completed {item:{type:'agent_message', text}}, turn.completed {usage}, turn.failed / error.
 * Older format: {msg:{type:'agent_message', message}} / {msg:{type:'error', message}}.
 */
export function parseCodexJsonl(stdout: string): CliParsed {
  let text: string | undefined
  let error: string | undefined
  const usage: Usage = { ...ZERO }
  for (const line of stdout.split(/\r?\n/)) {
    const l = line.trim()
    if (!l.startsWith('{')) continue
    let e: Record<string, any>
    try {
      e = JSON.parse(l)
    } catch {
      continue
    }
    const item = e.item
    if (e.type === 'item.completed' && item && (item.type === 'agent_message' || item.item_type === 'assistant_message' || item.type === 'assistant_message')) {
      if (typeof item.text === 'string') text = item.text
    } else if (e.type === 'turn.completed' && e.usage) {
      const cached = n(e.usage.cached_input_tokens)
      usage.input += Math.max(0, n(e.usage.input_tokens) - cached)
      usage.cacheRead += cached
      usage.output += n(e.usage.output_tokens)
    } else if (e.type === 'turn.failed') {
      error = typeof e.error?.message === 'string' ? e.error.message : 'turn failed'
    } else if (e.type === 'error') {
      error = typeof e.message === 'string' ? e.message : 'error'
    } else if (e.msg && typeof e.msg === 'object') {
      if (e.msg.type === 'agent_message' && typeof e.msg.message === 'string') text = e.msg.message
      else if (e.msg.type === 'error' && typeof e.msg.message === 'string') error = e.msg.message
    }
  }
  if (text === undefined) throw new CliReportedError(error ? `codex: ${error.slice(0, 500)}` : 'codex: no agent message in output', error ? classifyCliError(error) : 'other')
  return { text, usage, costUsd: null }
}

/** Plain text output (unverified CLIs): stdout as-is, usage unknown. */
export function parseText(stdout: string): CliParsed {
  return { text: stdout.trim(), usage: { ...ZERO }, costUsd: null }
}

export const CLI_PARSERS: Record<CliParserId, (stdout: string) => CliParsed> = {
  'claude-json': parseClaudeJson,
  'codex-jsonl': parseCodexJsonl,
  text: parseText,
}

// ---------------------------------------------------------------------------------------------
// Process helpers
// ---------------------------------------------------------------------------------------------

/** Deny list used before release fix 26 (kept for the MCMATE_CHILD_ENV_LEGACY=1 rollback path). */
const LEGACY_BLOCKED_ENV = [/API[_-]?KEY/i, /(^|_)KEY$/i, /TOKEN/i, /SECRET/i, /PASSWORD/i, /CREDENTIAL/i, /^ANTHROPIC_/i, /^OPENAI_/i, /^CLAUDE_CODE_OAUTH/i, /^MCAI_/i, /^MCMATE_/i, /^DISCORD_/i]

/**
 * Child env of a third-party CLI / harness binary: base env minus anything that looks like a credential, minus our
 * own settings and provider endpoints. The CLI authenticates with its own login.
 *
 * Release fix 26: selection is child-env.ts role `harness-cli` (secret name shape + configured key names from the
 * settings), and host markers of whatever started the supervisor (CLAUDECODE, CLAUDE_CODE_ENTRYPOINT, session and
 * messaging names) no longer travel to the CLI. Rollback: MCMATE_CHILD_ENV_LEGACY=1 (pre-fix deny list) and
 * MCMATE_CHILD_HOST_ENV=inherit (keep host markers).
 */
export function filterCliEnv(base: NodeJS.ProcessEnv = process.env, opts: { secretNames?: readonly string[] } = {}): Record<string, string> {
  if (base.MCMATE_CHILD_ENV_LEGACY === '1') {
    const out: Record<string, string> = {}
    for (const [k, v] of Object.entries(base)) {
      if (v === undefined || LEGACY_BLOCKED_ENV.some((re) => re.test(k))) continue
      out[k] = v
    }
    // MCMATE_* never reaches `out`, so the host flag is read from `base`.
    return base.MCMATE_CHILD_HOST_ENV === 'inherit' ? out : stripHostMarkers(out)
  }
  return childEnv('harness-cli', base, { legacy: false, secretNames: opts.secretNames ?? configuredSecretNames() })
}

/** Safe argument characters (also safe inside cmd.exe double quotes). Empty string allowed. */
const SAFE_ARG = /^[A-Za-z0-9._:/\\@=,+[\]-]*$/
/** Model ids / effort values substituted into `{model}` / `{effort}`. */
const SAFE_VALUE = /^[A-Za-z0-9._:/@[\]-]{1,128}$/

/**
 * Characters that change the meaning of a cmd.exe command line even inside double quotes (`"` ends the quote, `%`
 * expands variables, `!` expands with delayed expansion), the operators `& | < > ^`, and control characters.
 * A deny list on purpose: program paths legitimately contain spaces, parentheses and non-ASCII letters.
 */
const UNSAFE_SHELL_FILE = /["%!&|<>^\x00-\x1f\x7f]/

/** true when `file` can be put inside double quotes on a cmd.exe command line without changing the command. */
export function isSafeShellFile(file: string): boolean {
  return typeof file === 'string' && file.length > 0 && !UNSAFE_SHELL_FILE.test(file)
}

/**
 * Release fix 26 (B12): the one place that builds a command line for `spawn(line, { shell: true })` (Windows `.cmd` /
 * `.bat` shims). Both the program path and every argument are validated; before, only the arguments were, so a
 * path such as `x" & echo injected & "y.cmd` ran a second command. Throws ProviderError on anything unsafe.
 * No rollback flag: the rejected paths were never run as written (cmd.exe rewrote them).
 */
export function shellLine(file: string, args: readonly string[] = []): string {
  if (!isSafeShellFile(file)) throw new ProviderError('other', 'cli: unsafe character in the path of a .cmd/.bat command (not allowed: " % ! & | < > ^ and control characters)')
  for (const a of args) if (!SAFE_ARG.test(a)) throw new ProviderError('other', 'cli: unsafe argument for a .cmd/.bat command')
  return [`"${file}"`, ...args.map((a) => `"${a}"`)].join(' ')
}

export function fillArgs(template: readonly string[], values: Record<string, string>): string[] {
  return template.map((a) =>
    a.replace(/\{(\w+)\}/g, (_m, k: string) => {
      const v = values[k]
      if (v === undefined) throw new ProviderError('other', `cli preset: unknown placeholder {${k}}`)
      if (!SAFE_VALUE.test(v)) throw new ProviderError('other', `cli: invalid ${k} value`)
      return v
    }),
  )
}

/** Resolves a bare command on Windows through PATH + PATHEXT; `.cmd` / `.bat` shims need cmd.exe. */
export function resolveCommand(command: string, env: Record<string, string>, platform = process.platform): { file: string; viaShell: boolean } {
  if (platform !== 'win32') return { file: command, viaShell: false }
  const ext = path.extname(command).toLowerCase()
  if (ext) return { file: command, viaShell: ext === '.cmd' || ext === '.bat' }
  if (/[\\/]/.test(command)) {
    for (const e of ['.exe', '.cmd', '.bat', '.com']) if (existsSync(command + e)) return { file: command + e, viaShell: e === '.cmd' || e === '.bat' }
    return { file: command, viaShell: false }
  }
  const get = (k: string) => Object.entries(env).find(([key]) => key.toUpperCase() === k)?.[1]
  const exts = (get('PATHEXT') ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
  for (const dir of (get('PATH') ?? '').split(';').filter(Boolean)) {
    for (const e of exts) {
      const f = path.join(dir, command + e.toLowerCase())
      if (existsSync(f)) return { file: f, viaShell: /\.(cmd|bat)$/i.test(f) }
    }
  }
  return { file: command, viaShell: false }
}

/**
 * Release fix 26 (class 3): the Windows `taskkill` call that ends a process tree, with the environment it gets.
 * The system tool needs PATH / SystemRoot only, so it goes through the `helper` role (no model keys, no channel
 * tokens). MCMATE_CHILD_ENV_LEGACY=1 restores the full inherited environment (childEnv reads the flag). Exported so
 * the async (killTree) and sync (process exit handlers) callers share one definition, and for tests.
 */
export function taskkillSpec(pid: number, base: NodeJS.ProcessEnv = process.env): { file: string; args: string[]; options: { stdio: 'ignore'; windowsHide: true; env: NodeJS.ProcessEnv } } {
  return { file: 'taskkill', args: ['/pid', String(pid), '/T', '/F'], options: { stdio: 'ignore', windowsHide: true, env: childEnv('helper', base) } }
}

/** Kills the process and all of its children (taskkill /T on Windows, process group elsewhere). */
export function killTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid || child.exitCode !== null) return
  try {
    if (process.platform === 'win32') {
      const t = taskkillSpec(pid)
      const k = spawn(t.file, t.args, t.options)
      k.on('error', () => child.kill('SIGKILL'))
    } else {
      try {
        process.kill(-pid, 'SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }
  } catch {
    /* already gone */
  }
}

export interface RunResult {
  code: number | null
  stdout: string
  stderr: string
}

/** Runs a command with stdin input; rejects with ProviderError on timeout ('other') / abort ('aborted') / spawn failure. */
export function runCli(o: { command: string; args: string[]; stdin: string; env: Record<string, string>; timeoutMs: number; signal: AbortSignal; cwd?: string }): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (o.signal.aborted) return reject(new ProviderError('aborted', 'aborted'))
    const { file, viaShell } = resolveCommand(o.command, o.env)
    let child: ChildProcess
    try {
      if (viaShell) {
        child = spawn(shellLine(file, o.args), { shell: true, env: o.env, cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      } else {
        child = spawn(file, o.args, { env: o.env, cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: process.platform !== 'win32' })
      }
    } catch (e) {
      return reject(e instanceof ProviderError ? e : new ProviderError('other', `cli: cannot start ${path.basename(o.command)}: ${(e as Error)?.message ?? e}`))
    }
    let out = ''
    let err = ''
    let settled = false
    const finish = (fn: () => void) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      o.signal.removeEventListener('abort', onAbort)
      fn()
    }
    const timer = setTimeout(() => {
      killTree(child)
      finish(() => reject(new ProviderError('other', `cli: ${path.basename(o.command)} timed out after ${Math.round(o.timeoutMs / 1000)}s`)))
    }, o.timeoutMs)
    const onAbort = () => {
      killTree(child)
      finish(() => reject(new ProviderError('aborted', 'aborted')))
    }
    o.signal.addEventListener('abort', onAbort, { once: true })
    child.stdout!.setEncoding('utf8').on('data', (d: string) => {
      if (out.length < MAX_STDOUT) out += d
    })
    child.stderr!.setEncoding('utf8').on('data', (d: string) => {
      err = (err + d).slice(-MAX_STDERR)
    })
    child.on('error', (e: NodeJS.ErrnoException) => {
      const msg = e.code === 'ENOENT' ? `cli: command not found: ${path.basename(o.command)} (is the CLI installed and on PATH?)` : `cli: ${e.message}`
      finish(() => reject(new ProviderError('other', msg)))
    })
    child.on('close', (code) => finish(() => resolve({ code, stdout: out, stderr: err })))
    child.stdin!.on('error', () => {
      /* child exited before reading stdin; reported through close */
    })
    child.stdin!.end(o.stdin, 'utf8')
  })
}

// ---------------------------------------------------------------------------------------------
// Provider
// ---------------------------------------------------------------------------------------------

export interface CliSubprocessOptions {
  /** Config id (providers.<id>). */
  id?: string
  kind?: ProviderKind
  preset: CliPreset
  /** Base env (default process.env); filtered before use. */
  env?: NodeJS.ProcessEnv
  cwd?: string
}

/** stdin text: system instructions folded in front of the prompt (no prompt text on the command line). */
export function buildStdin(req: Pick<CompleteRequest, 'system' | 'prompt' | 'jsonSchema'>): string {
  let s = req.system?.trim() ? `<system>\n${req.system.trim()}\n</system>\n\n${req.prompt}` : req.prompt
  if (req.jsonSchema) s += `\n\nRespond with JSON only, matching this JSON Schema:\n${JSON.stringify(req.jsonSchema)}`
  return s
}

export class CliSubprocessProvider implements ModelProvider {
  readonly id = 'cli-subprocess'
  readonly kind: ProviderKind
  readonly capabilities: ProviderCapabilities

  constructor(private readonly o: CliSubprocessOptions) {
    this.kind = o.kind ?? 'custom'
    this.capabilities = { webSearch: Boolean(o.preset.webArgs?.length), promptCache: false, streamingInputPriority: false, subscriptionQuota: false }
  }

  get preset(): CliPreset {
    return this.o.preset
  }

  async complete(req: CompleteRequest): Promise<CompleteResult> {
    const p = this.o.preset
    const t0 = Date.now()
    let extra: string[] = []
    if (req.tools && req.tools !== 'none') {
      if (req.tools.web) {
        if (!p.webArgs?.length) throw new ProviderError('other', `cli-subprocess '${p.id}': web research is not supported by this CLI preset`)
        extra = [...p.webArgs]
      }
    }
    const values: Record<string, string> = { model: req.model }
    if (req.effort) values.effort = req.effort
    const args = [
      ...p.args,
      ...(req.model && req.model !== 'auto' && p.modelArgs ? fillArgs(p.modelArgs, values) : []),
      ...(req.effort && p.effortArgs ? fillArgs(p.effortArgs, values) : []),
      ...extra,
    ]
    const r = await runCli({ command: p.command, args, stdin: buildStdin(req), env: filterCliEnv(this.o.env ?? process.env), timeoutMs: (p.timeoutSec ?? 600) * 1000, signal: req.signal, cwd: this.o.cwd })
    let parsed: CliParsed
    try {
      parsed = CLI_PARSERS[p.parser](r.stdout)
    } catch (e) {
      const detail = r.stderr.trim().split(/\r?\n/).slice(-5).join(' | ').slice(0, 500)
      if (e instanceof CliReportedError) throw new ProviderError(e.kind === 'other' && detail ? classifyCliError(detail) : e.kind, e.message)
      throw new ProviderError('other', (e as Error)?.message ?? String(e))
    }
    if (r.code !== 0 && !parsed.text) {
      const detail = r.stderr.trim().split(/\r?\n/).slice(-5).join(' | ').slice(0, 500)
      throw new ProviderError(classifyCliError(detail), `cli: ${p.id} exited with code ${r.code}${detail ? `: ${detail}` : ''}`)
    }
    const end: TurnEnd = { usage: parsed.usage, ...resolveCost(parsed.usage, parsed.costUsd, null), model: parsed.model ?? req.model, apiCalls: 1, durationMs: Date.now() - t0 }
    return { text: parsed.text, end }
  }

  /** Runs the preset's `modelsCommand` (if any). No command → [] (the catalog decides). */
  async listModels(signal: AbortSignal = new AbortController().signal): Promise<ModelInfo[]> {
    const mc = this.o.preset.modelsCommand
    if (!mc) return []
    const r = await runCli({ command: this.o.preset.command, args: mc.args, stdin: '', env: filterCliEnv(this.o.env ?? process.env), timeoutMs: 60_000, signal, cwd: this.o.cwd })
    if (r.code !== 0) throw new ProviderError(classifyCliError(r.stderr), `cli: ${this.o.preset.id} models command exited with code ${r.code}`)
    const fetchedAt = new Date().toISOString()
    const provider = this.o.id ?? this.o.preset.id
    let ids: string[] = []
    if (mc.parser === 'json-ids') {
      try {
        const j = JSON.parse(r.stdout) as unknown
        const rows = Array.isArray(j) ? j : Array.isArray((j as any)?.data) ? (j as any).data : Array.isArray((j as any)?.models) ? (j as any).models : []
        ids = rows.map((x: any) => (typeof x === 'string' ? x : typeof x?.id === 'string' ? x.id : typeof x?.name === 'string' ? x.name : '')).filter(Boolean)
      } catch {
        throw new ProviderError('other', `cli: ${this.o.preset.id} models output is not JSON`)
      }
    } else {
      ids = r.stdout
        .split(/\r?\n/)
        .map((l) => l.trim().split(/\s+/)[0] ?? '')
        .filter((l) => SAFE_VALUE.test(l))
    }
    return [...new Set(ids)].filter((id) => SAFE_VALUE.test(id)).map((id) => ({ id, provider, fetchedAt }))
  }
}

export const cliSubprocessProviderPlugin = defineProvider(
  // Runs the user's own logged-in CLI headless; automation may be limited by the CLI's terms (TASARIM §17).
  { id: 'cli-subprocess', stability: 'experimental', capabilities: { complete: true, startAgent: false } },
  (cfg) => {
    const base = loadCliPreset(cfg.preset ?? cfg.id)
    const preset: CliPreset = {
      ...base,
      ...(cfg.cli?.command ? { command: cfg.cli.command } : {}),
      ...(cfg.cli?.args ? { args: cfg.cli.args } : {}),
      ...(cfg.cli?.timeoutSec ? { timeoutSec: cfg.cli.timeoutSec } : {}),
    }
    return new CliSubprocessProvider({ id: cfg.id, kind: cfg.kind, preset })
  },
)
