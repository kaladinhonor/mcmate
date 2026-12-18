// Görev 21 EK 2 sözleşme testi: GERÇEK Agent SDK query() (paketli Claude Code CLI) + çeviri geçidi + sahte OpenAI
// uyumlu model (yerel; ağ ve gerçek model yok). Danışmanın hızlı yol seçenekleri (tools: [], deny-all canUseTool,
// maxTurns: 1) + outputFormat ile:
//   - StructuredOutput aracı tools: [] olsa da modele sunulur,
//   - başarılı yolda tek model çağrısıyla result.structured_output gelir (maxTurns:1 yeter),
//   - şema uyuşmazlığında yeniden deneme ek tur ister: maxTurns:1'de hata ile biter ve complete() modelin girdisini
//     yedek metin olarak döner (plan sonra planAyristir + planTemizle'den geçer).
// SDK sürümü değişince yeniden koşulmalı. Atlanır: MCMATE_SKIP_SDK_IT=1 ya da platform CLI'ı yoksa.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { startPlayerGateway } from '../provider/player-gateway.js'
import { ClaudeAgentProvider } from '../provider/claude-agent.js'
import { PLAN_JSON_SCHEMA, planAyristir } from '../advisor/plan.js'
import { FakeOpenAiServer, type RecordedRequest } from './fixtures/fake-openai-server.js'
import { removeTempDir, sdkCliSkipReason, sdkTempDir } from './fixtures/sdk-cli.js'

const skip = sdkCliSkipReason()

const GECERLI = { hedef: 'taş alet yap', gerekce: 'kazma yok', adimlar: [{ beceri: 'crafting.craft', basari: 'taş kazma' }], birakma: [] }
const GECERSIZ = { gerekce: 'hedef ve adimlar eksik' }

const soTool = (r: RecordedRequest) => (Array.isArray(r.body?.tools) ? r.body.tools.find((t: any) => /StructuredOutput/.test(t.function?.name ?? '')) : undefined)

async function kos(cevap: object): Promise<{ text?: string; hata?: string; requests: RecordedRequest[]; toolAdlari: string[] }> {
  const fake = await new FakeOpenAiServer().start()
  let n = 0
  const step = (r: RecordedRequest) => {
    const t = soTool(r)
    if (t) return { toolCalls: [{ id: `call_so_${++n}`, name: t.function.name, arguments: cevap }], usage: { prompt_tokens: 80, completion_tokens: 20 } }
    return { text: JSON.stringify(cevap), usage: { prompt_tokens: 80, completion_tokens: 20 } }
  }
  for (let i = 0; i < 8; i++) fake.push(step)
  const cfgDir = sdkTempDir('g21-so-cfg-')
  const pg = await startPlayerGateway(
    { roles: { player: { provider: 'local', model: 'fake-advisor-model' } }, providers: { local: { kind: 'custom', adapter: 'openai-compatible', baseUrl: fake.baseUrl } } },
    { MCMATE_CLAUDE_CONFIG_DIR: cfgDir },
  )
  const cwd = sdkTempDir('g21-so-')
  try {
    const p = new ClaudeAgentProvider({ cwd, extraEnv: pg.env, env: {} })
    try {
      const r = await p.complete({ system: 'Plan ver.', prompt: 'Plan?', model: 'fake-advisor-model', signal: new AbortController().signal, jsonSchema: PLAN_JSON_SCHEMA })
      return { text: r.text, requests: fake.requests, toolAdlari: (fake.requests[0]?.body?.tools ?? []).map((t: any) => t.function?.name) }
    } catch (e) {
      return { hata: String((e as Error).message), requests: fake.requests, toolAdlari: (fake.requests[0]?.body?.tools ?? []).map((t: any) => t.function?.name) }
    }
  } finally {
    await pg.close()
    await fake.stop()
    removeTempDir(cwd)
    removeTempDir(cfgDir)
  }
}

test('G21 EK2 (gerçek SDK): tools:[] + maxTurns:1 + outputFormat → StructuredOutput sunulur, geçerli plan tek çağrıda gelir', { skip: skip ?? false, timeout: 120_000 }, async () => {
  const r = await kos(GECERLI)
  const modelIstekleri = r.requests.filter((q) => Array.isArray(q.body?.messages))
  // Not: CLI başlangıçta model dışı yan istek yapmasın diye sayım tüm isteklerden; StructuredOutput ilk istekte olmalı.
  assert.ok(r.toolAdlari.some((a) => /StructuredOutput/.test(a ?? '')), `StructuredOutput sunulmadı: ${JSON.stringify(r.toolAdlari)}`)
  assert.equal(r.hata, undefined, `hata: ${r.hata}`)
  assert.deepEqual(JSON.parse(r.text!), GECERLI)
  assert.ok(planAyristir(r.text!))
  assert.equal(modelIstekleri.filter((q) => soTool(q)).length, 1, 'başarılı yolda ek model çağrısı olmamalı')
})

test('G21 EK2 (gerçek SDK): şema uyuşmazlığında maxTurns:1 yeniden denemeye izin vermez; modelin girdisi yedek metin olur', { skip: skip ?? false, timeout: 120_000 }, async () => {
  const r = await kos(GECERSIZ)
  // Yedek metin: modelin StructuredOutput girdisi; plan ayrıştırması onu geçersiz sayar (gecersiz_plan yolu aynı kalır).
  assert.equal(r.hata, undefined, `hata: ${r.hata}`)
  assert.deepEqual(JSON.parse(r.text!), GECERSIZ)
  assert.equal(planAyristir(r.text!), null)
  const soIstek = r.requests.filter((q) => soTool(q)).length
  assert.ok(soIstek <= 2, `beklenmeyen yeniden deneme sayısı: ${soIstek}`)
})
