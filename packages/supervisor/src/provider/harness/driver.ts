// Harness driver contract (Task 15, EK 1): a logged-in coding-agent harness (OpenCode serve, Codex app-server) run
// headless as the in-game player. query-adapter.ts turns a HarnessSession into Agent SDK shaped messages for
// supervisor.ts; the drivers only speak their harness's protocol.
import { spawn, type ChildProcess } from 'node:child_process'
import path from 'node:path'
import { filterCliEnv, killTree, resolveCommand, shellLine } from '../cli-subprocess.js'
import type { Effort, Usage } from '../types.js'

/** One MCP endpoint served by the loopback gateway (mcp-gateway.ts). */
export interface HarnessMcpEndpoint {
  url: string
  /** Bearer key for the gateway. */
  bearer: string
  timeoutMs?: number
}

export interface HarnessStartOptions {
  /** Model id in the harness's own notation (OpenCode: `<providerID>/<modelID>`, Codex: model slug). */
  model: string
  effort?: Effort
  systemPrompt: string
  /** Server name → gateway endpoint. Tool names come back as `mcp__<server>__<tool>`. */
  mcp: Record<string, HarnessMcpEndpoint>
  /** Harness session/thread id to continue. */
  resume?: string
  /** Isolated working directory (no project instructions are picked up from it). */
  cwd: string
  log?: (o: Record<string, unknown>) => void
}

export interface HarnessToolCall {
  id: string
  /** Agent SDK form: `mcp__<server>__<tool>` (other harness tools keep their own name). */
  name: string
  input: unknown
}

export type HarnessEvent =
  /** One assistant step (one model API call): text and the tool calls it made. */
  | { type: 'assistant'; messageId: string; model: string; text: string[]; toolCalls: HarnessToolCall[] }
  /** Final usage of one assistant message (DELTA, not cumulative). costUsd null = unknown. */
  | { type: 'usage'; messageId: string; model: string; usage: Usage; costUsd: number | null }
  /** The harness finished processing everything it was given (end of a turn). */
  | { type: 'idle' }
  | { type: 'retry'; attempt: number; message: string; delayMs: number; kind: 'rate_limit' | 'auth' | 'billing' | 'other' }
  | { type: 'error'; message: string; kind: 'rate_limit' | 'auth' | 'billing' | 'aborted' | 'other' }
  | { type: 'compacted' }
  /** Harness process / connection ended. */
  | { type: 'closed'; message?: string }

export interface HarnessSession {
  readonly sessionId: string
  readonly model: string
  readonly resumed: boolean
  events(): AsyncIterable<HarnessEvent>
  /** reply=false: append to the conversation without starting a model turn. */
  send(text: string, o: { reply: boolean; priority?: 'now' | 'next' | 'later' }): Promise<void>
  interrupt(): Promise<void>
  compact(): Promise<void>
  close(): Promise<void>
}

export interface HarnessDriver {
  readonly id: 'opencode' | 'codex'
  start(o: HarnessStartOptions): Promise<HarnessSession>
}

/** Small async queue: push from callbacks, consume with for-await. */
export class Channel<T> implements AsyncIterable<T> {
  private items: T[] = []
  private waiters: ((r: IteratorResult<T>) => void)[] = []
  private done = false
  push(v: T): void {
    if (this.done) return
    const w = this.waiters.shift()
    if (w) w({ value: v, done: false })
    else this.items.push(v)
  }
  end(): void {
    this.done = true
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true })
  }
  get ended(): boolean {
    return this.done
  }
  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const v = this.items.shift()
        if (v !== undefined) return Promise.resolve({ value: v, done: false })
        if (this.done) return Promise.resolve({ value: undefined as never, done: true })
        return new Promise((r) => this.waiters.push(r))
      },
      return: () => {
        this.end()
        return Promise.resolve({ value: undefined as never, done: true })
      },
    }
  }
}

/** Retry/error text → kind. */
export function classifyHarnessError(text: string): 'rate_limit' | 'auth' | 'billing' | 'other' {
  if (/free usage exceeded|free.?tier|rate.?limit|usage limit|quota|too many requests|\b429\b/i.test(text)) return 'rate_limit'
  if (/credit|billing|payment|insufficient.?(funds|balance)|\b402\b/i.test(text)) return 'billing'
  if (/not logged in|login required|unauthori[sz]ed|invalid api key|authentication|\b401\b|\b403\b/i.test(text)) return 'auth'
  return 'other'
}

/**
 * Spawns a harness binary. Env: the caller's env minus credentials (filterCliEnv: the harness uses its own login)
 * plus `extraEnv` (our own per-process keys). `.cmd` shims (npm global installs on Windows) go through cmd.exe with a
 * validated program path and validated arguments only (shellLine; release fix 26 B12).
 */
export function spawnHarness(command: string, args: string[], o: { cwd: string; extraEnv?: Record<string, string>; stdin?: 'pipe' | 'ignore' }): ChildProcess {
  const env = { ...filterCliEnv(process.env), ...(o.extraEnv ?? {}) }
  const { file, viaShell } = resolveCommand(command, env)
  const stdio: ['pipe' | 'ignore', 'pipe', 'pipe'] = [o.stdin ?? 'ignore', 'pipe', 'pipe']
  if (viaShell) {
    let line: string
    try {
      line = shellLine(file, args)
    } catch (e) {
      throw new Error(`harness: ${String((e as Error)?.message ?? e).replace(/^cli: /, '')}`)
    }
    return spawn(line, { shell: true, env, cwd: o.cwd, stdio, windowsHide: true })
  }
  return spawn(file, args, { env, cwd: o.cwd, stdio, windowsHide: true, detached: process.platform !== 'win32' })
}

export { killTree }

/** `opencode/big-pickle` → { providerID: 'opencode', modelID: 'big-pickle' } (model ids may contain more slashes). */
export function splitModel(model: string): { providerID: string; modelID: string } {
  const i = model.indexOf('/')
  if (i <= 0 || i === model.length - 1) throw new Error(`harness model '${model}' must be '<provider>/<model>' (e.g. opencode/big-pickle)`)
  return { providerID: model.slice(0, i), modelID: model.slice(i + 1) }
}

export const basenameNoExt = (p: string) => path.basename(p).replace(/\.(exe|cmd|bat)$/i, '')
