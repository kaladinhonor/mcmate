// Görev 19 B1 sözleşme testi: GERÇEK Agent SDK query() (paketli Claude Code CLI) + çeviri geçidi + sahte OpenAI
// uyumlu model. Bir tur içinde model yavaş bir aracı art arda çağırırken streaming input'a öncelikli kullanıcı mesajı
// gelir. Ölçülen SDK davranışı (süpervizörün acil olay kararı buna dayanır):
//   - priority 'next': tur KESİLMEZ; mesaj bir sonraki araç sonucuyla aynı model isteğine eklenir (tur içi).
//   - priority 'now' (origin human): süren tur hemen biter (result), mesaj yeni turun ilk isteğinde.
// SDK sürümü değişince bu test yeniden koşulmalı (docs/providers.md "Agent SDK version").
// Atlanır: MCMATE_SKIP_SDK_IT=1 ya da SDK'nın platform CLI'ı kurulu değilse (fixtures/sdk-cli.ts; açık atlama).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSdkMcpServer, query, tool, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import { buildChildEnv } from '../env.js'
import { startPlayerGateway } from '../provider/player-gateway.js'
import { FakeOpenAiServer, type RecordedRequest } from './fixtures/fake-openai-server.js'
import { removeTempDir, sdkCliSkipReason, sdkTempDir } from './fixtures/sdk-cli.js'

const skip = sdkCliSkipReason()

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const userMsg = (text: string, priority: 'now' | 'next' | 'later', human = false): SDKUserMessage => ({
  type: 'user',
  message: { role: 'user', content: text },
  parent_tool_use_id: null,
  priority,
  ...(human ? { origin: { kind: 'human' } } : {}),
})

interface Olcum {
  /** Mesajın verildiği an ile onu içeren ilk model isteği arasındaki süre (ms). */
  gorulmeMs: number
  /** Mesaj verildikten sonra, onu görmeden önce bir `result` geldi mi (tur kesildi mi). */
  turKesildi: boolean
  /** Kesilen turun result subtype'ı (süpervizör hata saymasın: success beklenir). */
  kesilenSubtype?: string
  /** Mesajı içeren istekte araç sonucu da var mı (tur içi ekleme). */
  aracSonucuylaBirlikte: boolean
}

type QueryFn = typeof query

/**
 * Tur içinde yavaş araç döngüsü; `mark` mesajı `priority` ile `afterTools` araç sonra verilir.
 * `queryImpl` / `limitMs`: test injection (the last test below proves the loop ends when the SDK fails early).
 */
async function olc(priority: 'now' | 'next', human: boolean, inj: { queryImpl?: QueryFn; limitMs?: number } = {}): Promise<{ o: Olcum; diag: string }> {
  const mark = `MARK_${priority.toUpperCase()}_${human ? 'H' : 'X'}`
  const fake = await new FakeOpenAiServer().start()
  const offersTool = (r: RecordedRequest) => Array.isArray(r.body?.tools) && r.body.tools.some((t: any) => /slow_step/.test(t.function?.name ?? ''))
  const text = (r: RecordedRequest) => JSON.stringify(r.body?.messages ?? [])
  let callN = 0
  const answer = (r: RecordedRequest) => {
    const s = text(r)
    if (s.includes(mark) && !s.includes(`ACK ${mark}`)) return { text: `ACK ${mark}`, usage: { prompt_tokens: 50, completion_tokens: 3 }, delayMs: 50 }
    if (s.includes(`ACK ${mark}`)) return { text: 'ok', usage: { prompt_tokens: 5, completion_tokens: 1 } }
    if (offersTool(r) && callN < 40) {
      callN++
      const name = r.body.tools.find((t: any) => /slow_step/.test(t.function.name)).function.name
      return { toolCalls: [{ id: `call_s_${callN}`, name, arguments: { n: callN } }], usage: { prompt_tokens: 100, completion_tokens: 8 }, delayMs: 250 }
    }
    return { text: 'ok', usage: { prompt_tokens: 5, completion_tokens: 1 } }
  }
  for (let i = 0; i < 120; i++) fake.push(answer)
  const cfgDir = sdkTempDir('g19-cfg-')
  const pg = await startPlayerGateway(
    { roles: { player: { provider: 'local', model: 'fake-player-model' } }, providers: { local: { kind: 'custom', adapter: 'openai-compatible', baseUrl: fake.baseUrl } } },
    { MCMATE_CLAUDE_CONFIG_DIR: cfgDir },
  )
  let toolCalls = 0
  const server = createSdkMcpServer({
    name: 'g19',
    version: '1.0.0',
    tools: [
      tool('slow_step', 'One slow game step. Keep calling it.', {}, async () => {
        toolCalls++
        await sleep(400)
        return { content: [{ type: 'text', text: `step ${toolCalls} done` }] }
      }),
    ],
  })
  const cwd = sdkTempDir('g19-sdk-')
  const stderr: string[] = []
  const messages: Array<{ m: SDKMessage; at: number }> = []
  let verildi = 0
  // Release fix 26 (B3): `bittiMi` ends the input generator on EVERY exit path. Before, an early SDK / CLI failure
  // left `while (toolCalls < 3)` polling for ever: the test waited for its 150 s timeout and the file never exited.
  let bittiMi = false
  let bitir!: () => void
  const bitti = new Promise<void>((r) => (bitir = r))
  const bitis = (): void => {
    bittiMi = true
    bitir()
  }
  async function* prompt(): AsyncGenerator<SDKUserMessage> {
    yield userMsg('Keep calling slow_step until told otherwise.', 'next')
    while (toolCalls < 3 && !bittiMi) await sleep(50)
    if (bittiMi) return
    verildi = Date.now()
    yield userMsg(`${mark}: a friend asks what you are doing. Acknowledge it.`, priority, human)
    await bitti
  }
  let q: ReturnType<QueryFn> | undefined
  let sure: ReturnType<typeof setTimeout> | undefined
  try {
    q = (inj.queryImpl ?? query)({
      prompt: prompt(),
      options: {
        model: 'fake-player-model',
        cwd,
        settingSources: [],
        systemPrompt: 'You are a test agent.',
        tools: [],
        mcpServers: { g19: server },
        strictMcpConfig: true,
        allowedTools: ['mcp__g19__slow_step'],
        permissionMode: 'default',
        maxTurns: 60,
        persistSession: false,
        env: buildChildEnv(process.env, pg.env),
        stderr: (s) => stderr.push(s),
        title: 'g19 priority test',
      },
    })
    const calisan = q
    // At the limit the query is closed too: a CLI that neither answers nor exits cannot keep the loop waiting.
    sure = setTimeout(() => {
      bitis()
      calisan.close()
    }, inj.limitMs ?? 90_000)
    for await (const m of calisan) {
      messages.push({ m, at: Date.now() })
      if (m.type === 'assistant' && JSON.stringify(m.message.content).includes(`ACK ${mark}`)) {
        bitis()
        await sleep(200)
        calisan.interrupt().catch(() => {})
        break
      }
    }
  } catch (e) {
    // An early SDK / CLI failure is reported through the assertions below (gorulmeMs stays -1), with the reason.
    stderr.push(`\n[query failed] ${String((e as Error)?.message ?? e).slice(0, 300)}`)
  } finally {
    bitis()
    if (sure) clearTimeout(sure)
    try {
      q?.close()
    } catch {
      /* already closed */
    }
    await pg.close()
    await fake.stop()
    removeTempDir(cwd)
    removeTempDir(cfgDir)
  }
  const ilk = fake.requests.findIndex((r) => text(r).includes(mark))
  const gorulme = ilk >= 0 ? (fake.requests[ilk] as any).at ?? 0 : 0
  void gorulme
  // RecordedRequest'te zaman yok: mesajı ilk gören isteğin sırası ve araç sonucu içeriği yeterli; süreyi asistan
  // ACK mesajının zamanından ölçeriz (sahte model ACK'i 50 ms'de verir).
  const ack = messages.find((x) => x.m.type === 'assistant' && JSON.stringify((x.m as any).message.content).includes(`ACK ${mark}`))
  const resultOnce = messages.some((x) => x.m.type === 'result' && x.at >= verildi && (!ack || x.at <= ack.at))
  const req = ilk >= 0 ? fake.requests[ilk] : undefined
  const msgs: any[] = req?.body?.messages ?? []
  const markIdx = msgs.findIndex((m) => JSON.stringify(m).includes(mark))
  const aracSonucuylaBirlikte = markIdx > 0 && msgs.slice(0, markIdx + 1).some((m, i) => m.role === 'tool' && i >= markIdx - 2)
  const kesilen = messages.find((x) => x.m.type === 'result' && x.at >= verildi && (!ack || x.at <= ack.at))
  const o: Olcum = { gorulmeMs: ack ? ack.at - verildi : -1, turKesildi: resultOnce, aracSonucuylaBirlikte, ...(kesilen ? { kesilenSubtype: (kesilen.m as any).subtype + ((kesilen.m as any).is_error ? ':error' : '') } : {}) }
  const diag = `${mark} ${JSON.stringify(o)} toolCalls=${toolCalls} requests=${fake.requests.length} roles@mark=${msgs
    .slice(Math.max(0, markIdx - 3), markIdx + 1)
    .map((m) => m.role)
    .join(',')}\nstderr: ${stderr.join('').slice(-800)}`
  return { o, diag }
}

test('SDK priority next: injected mid-turn with the next tool result (turn not interrupted)', { skip: skip ?? false, timeout: 150_000 }, async (t) => {
  const { o, diag } = await olc('next', false)
  t.diagnostic(diag)
  assert.ok(o.gorulmeMs >= 0, diag)
  assert.equal(o.turKesildi, false, diag)
  assert.equal(o.aracSonucuylaBirlikte, true, diag)
  assert.ok(o.gorulmeMs < 5000, diag)
})

test('SDK priority now + origin human: running turn ends at once, message starts the next turn', { skip: skip ?? false, timeout: 150_000 }, async (t) => {
  const { o, diag } = await olc('now', true)
  t.diagnostic(diag)
  assert.ok(o.gorulmeMs >= 0, diag)
  assert.equal(o.turKesildi, true, diag)
  assert.equal(o.kesilenSubtype, 'success', 'an interrupted turn is not an error result (gate must not back off)')
  assert.ok(o.gorulmeMs < 5000, diag)
})

test('SDK priority now without origin (system/game event): measured, documented', { skip: skip ?? false, timeout: 150_000 }, async (t) => {
  const { o, diag } = await olc('now', false)
  t.diagnostic(diag)
  assert.ok(o.gorulmeMs >= 0, diag)
  assert.equal(o.turKesildi, true, diag)
  assert.equal(o.kesilenSubtype, 'success', diag)
  assert.ok(o.gorulmeMs < 5000, diag)
})

// Release fix 26 (B3): no CLI needed, so this one never skips. With the old loop (no end flag, no close / clearTimeout
// in `finally`) each of the three cases below waited for the 150 s test timeout and kept the process alive.
test('early SDK failure ends the measurement at once (no hang until the test timeout)', { timeout: 20_000 }, async () => {
  const closed: string[] = []
  const failing = (kind: 'throws' | 'ends' | 'silent'): QueryFn =>
    ((args: { prompt: AsyncIterable<SDKUserMessage> }) => {
      const it = (async function* (): AsyncGenerator<SDKMessage> {
        // Like the real SDK: the input stream is consumed, then the CLI fails / ends / never answers.
        void (async () => {
          for await (const _m of args.prompt) void _m
        })()
        await sleep(20)
        if (kind === 'throws') throw new Error('Claude Code process exited with code 1')
        if (kind === 'silent') await new Promise<void>((r) => stops.push(r))
      })()
      const stops: Array<() => void> = []
      return Object.assign(it, {
        interrupt: async () => {},
        close: () => {
          closed.push(kind)
          for (const r of stops.splice(0)) r()
        },
      })
    }) as unknown as QueryFn
  for (const kind of ['throws', 'ends', 'silent'] as const) {
    const t0 = Date.now()
    const { o, diag } = await olc('next', false, { queryImpl: failing(kind), limitMs: 300 })
    const ms = Date.now() - t0
    assert.ok(ms < 3000, `${kind}: took ${ms} ms`)
    assert.equal(o.gorulmeMs, -1, 'nothing was measured, and the test says so instead of hanging')
    if (kind === 'throws') assert.match(diag, /\[query failed\] Claude Code process exited with code 1/)
  }
  assert.ok(closed.includes('throws') && closed.includes('ends') && closed.includes('silent'), `query.close() runs on every path: ${closed.join(',')}`)
})
