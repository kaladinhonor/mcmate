// Local fake OpenAI-compatible HTTP server (127.0.0.1, random port) for the openai-compatible adapter tests.
// Each POST /chat/completions is answered by the next scripted step; every request is recorded.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface RecordedRequest {
  method: string
  url: string
  headers: IncomingMessage['headers']
  body: any
  /** True when the client disconnected before the answer was sent. */
  aborted: boolean
}

export interface FakeStep {
  status?: number
  headers?: Record<string, string>
  /** JSON body (default: a chat completion built from `text` / `toolCalls` / `usage`). */
  body?: unknown
  text?: string
  toolCalls?: Array<{ id?: string; name: string; arguments: unknown }>
  usage?: Record<string, unknown>
  model?: string
  delayMs?: number
}

export type StepFn = (req: RecordedRequest) => FakeStep

export class FakeOpenAiServer {
  readonly requests: RecordedRequest[] = []
  private readonly steps: Array<FakeStep | StepFn> = []
  private server!: Server
  baseUrl = ''
  /** Resolves listeners waiting for the n-th request. */
  private waiters: Array<{ n: number; resolve: () => void }> = []

  push(...steps: Array<FakeStep | StepFn>): this {
    this.steps.push(...steps)
    return this
  }

  async start(): Promise<this> {
    this.server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r))
    const a = this.server.address() as AddressInfo
    this.baseUrl = `http://127.0.0.1:${a.port}/v1`
    return this
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections?.()
    await new Promise<void>((r) => this.server.close(() => r()))
  }

  /** Waits until at least n requests have arrived. */
  waitForRequests(n: number): Promise<void> {
    if (this.requests.length >= n) return Promise.resolve()
    return new Promise((resolve) => this.waiters.push({ n, resolve }))
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = []
    for await (const c of req) chunks.push(c as Buffer)
    const raw = Buffer.concat(chunks).toString('utf8')
    const rec: RecordedRequest = { method: req.method ?? '', url: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : undefined, aborted: false }
    this.requests.push(rec)
    res.on('close', () => {
      if (!res.writableFinished) rec.aborted = true
    })
    for (const w of this.waiters.filter((w) => this.requests.length >= w.n)) {
      this.waiters.splice(this.waiters.indexOf(w), 1)
      w.resolve()
    }
    const next = this.steps.shift()
    const step: FakeStep = typeof next === 'function' ? next(rec) : (next ?? { status: 500, body: { error: { message: 'script exhausted' } } })
    if (step.delayMs) {
      await new Promise((r) => setTimeout(r, step.delayMs))
      if (rec.aborted || res.destroyed) return
    }
    const status = step.status ?? 200
    const body = step.body ?? (status === 200 ? completion(step) : { error: { message: `HTTP ${status}` } })
    res.writeHead(status, { 'content-type': 'application/json', ...step.headers })
    res.end(JSON.stringify(body))
  }
}

let seq = 0
export function completion(step: FakeStep): Record<string, unknown> {
  seq++
  const tool_calls = step.toolCalls?.map((t, i) => ({
    id: t.id ?? `call_${seq}_${i}`,
    type: 'function',
    function: { name: t.name, arguments: typeof t.arguments === 'string' ? t.arguments : JSON.stringify(t.arguments) },
  }))
  return {
    id: `chatcmpl-${seq}`,
    object: 'chat.completion',
    model: step.model ?? 'fake-model',
    choices: [{ index: 0, finish_reason: tool_calls?.length ? 'tool_calls' : 'stop', message: { role: 'assistant', content: step.text ?? null, ...(tool_calls?.length ? { tool_calls } : {}) } }],
    usage: step.usage ?? { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  }
}
