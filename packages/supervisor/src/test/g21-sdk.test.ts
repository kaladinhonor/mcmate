// Görev 21 EK (Claude Agent SDK kullanımının iyileştirilmesi). Gerçek model/ağ yok; sahte query() ve kayıtlı yanıtlar.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { SYSTEM_PROMPT_DYNAMIC_BOUNDARY, type Options } from '@anthropic-ai/claude-agent-sdk'
import { sdkToolGuard, systemPromptText } from '../provider/harness/query-adapter.js'
import { ClaudeAgentProvider, claudeAgentAuthFor, claudeChildExtraEnv, danismanSecenekleri, STRUCTURED_OUTPUT_TOOL } from '../provider/claude-agent.js'
import { selectAdvisorCaller } from '../advisor/caller-select.js'
import { arastirmaSecenekleri } from '../advisor-research.js'
import { Danisman, DANISMAN_VARSAYILAN, danismanAyari, PLAN_JSON_SCHEMA, sdkCagirici } from '../advisor.js'
import { parseSettings } from '../settings/schema.js'
import { settingsToAyarlar, type Ayarlar } from '../config.js'
import { buildOptions, type SupervisorConfig } from '../supervisor/setup.js'

// Release fix 26 (test hygiene): api-key / base-URL setups resolve an isolated Claude config folder; keep it in a temp
// folder instead of <install root>/.runtime/claude-config.
const CLAUDE_TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g21-claude-'))
process.env.MCMATE_CLAUDE_CONFIG_DIR = CLAUDE_TMP

function oyuncuCfg(ek: Partial<SupervisorConfig> = {}, ayar: Partial<Ayarlar> = {}): SupervisorConfig {
  const ayarlar = { ...settingsToAyarlar(parseSettings({ version: 1, roles: { player: { provider: 'fake', model: 'claude-haiku-5-5' } } })), ...ayar }
  return { ayarlar, mcp: null, botAdi: 'Bot', ...ek }
}

// ---------------------------------------------------------------------------------------------
// EK 1: dizi sistem istemi satır sonuyla birleşir (eskiden String(dizi) → virgül artığı)
// ---------------------------------------------------------------------------------------------

test('G21 EK1: systemPromptText dizi istemi (custom ve düz dizi) satırla birleştirir, sınır işaretçisi ve virgül artığı yok', () => {
  const dizi = ['statik bölüm', SYSTEM_PROMPT_DYNAMIC_BOUNDARY, 'Oturum başlangıcı: x']
  const beklenen = 'statik bölüm\nOturum başlangıcı: x'
  assert.equal(systemPromptText({ type: 'custom', prompt: dizi, snapshot: true }), beklenen)
  assert.equal(systemPromptText(dizi), beklenen)
  // Metin biçimi değişmedi.
  assert.equal(systemPromptText(`a${SYSTEM_PROMPT_DYNAMIC_BOUNDARY}b`), 'a\nb')
  assert.equal(systemPromptText({ type: 'custom', prompt: 'tek metin' }), 'tek metin')
  assert.equal(systemPromptText(undefined), '')
  // Parçanın kendi içindeki virgüller korunur.
  assert.equal(systemPromptText(['x, y', 'z']), 'x, y\nz')
})

// ---------------------------------------------------------------------------------------------
// EK 7: harness izin zinciri canUseTool'a SDK CanUseTool tipindeki alanları verir (as any yok)
// ---------------------------------------------------------------------------------------------

test('G21 EK7: sdkToolGuard canUseTool çağrısı signal, suggestions, toolUseID ve requestId alanlarını taşır', async () => {
  const gelen: any[] = []
  const options: Options = {
    canUseTool: async (_ad, girdi, s) => {
      gelen.push(s)
      return { behavior: 'allow', updatedInput: { ...girdi, eklendi: true } }
    },
  }
  const ac = new AbortController()
  const g = sdkToolGuard(options, { sessionId: () => 's1', cwd: '.', signal: ac.signal })
  const r1 = await g.before('mcp__x__y', { a: 1 }, 'cagri-1')
  assert.deepEqual(r1, { allow: true, input: { a: 1, eklendi: true } })
  assert.equal(gelen[0].toolUseID, 'cagri-1')
  assert.equal(gelen[0].requestId, 'harness-cagri-1')
  assert.equal(gelen[0].signal, ac.signal)
  assert.deepEqual(gelen[0].suggestions, [])
})

// ---------------------------------------------------------------------------------------------
// EK 2 / EK 3: danışman query() seçenekleri (outputFormat, maxBudgetUsd) ve ayar eşlemesi
// ---------------------------------------------------------------------------------------------

test('G21 EK2/3: danismanSecenekleri outputFormat ve maxBudgetUsd; yapılandırılmış çıktıda yalnız StructuredOutput izinli', async () => {
  const ac = new AbortController()
  const sema = { type: 'json_schema' as const, schema: PLAN_JSON_SCHEMA as Record<string, unknown> }
  const duz = danismanSecenekleri({ model: 'm', effort: 'low', sistem: 'S', abortController: ac })
  assert.equal(duz.outputFormat, undefined)
  assert.equal(duz.maxBudgetUsd, undefined)
  assert.equal(duz.maxTurns, 1)
  const ctx = { signal: ac.signal, toolUseID: 't', requestId: 'r' }
  assert.equal((await duz.canUseTool!(STRUCTURED_OUTPUT_TOOL, {}, ctx))?.behavior, 'deny')
  const so = danismanSecenekleri({ model: 'm', effort: 'low', sistem: 'S', abortController: ac, outputFormat: sema, maxBudgetUsd: 0.1 })
  assert.deepEqual(so.outputFormat, sema)
  assert.equal(so.maxBudgetUsd, 0.1)
  assert.equal(so.maxTurns, 1, 'başarılı yol tek turda biter (gerçek SDK testi: g21-sdk-structured)')
  assert.deepEqual(so.tools, [])
  assert.equal((await so.canUseTool!(STRUCTURED_OUTPUT_TOOL, { hedef: 'x' }, ctx))?.behavior, 'allow')
  assert.equal((await so.canUseTool!('Bash', {}, ctx))?.behavior, 'deny')
  assert.equal((await so.canUseTool!('WebSearch', {}, ctx))?.behavior, 'deny')
  assert.equal(danismanSecenekleri({ model: 'm', effort: 'low', sistem: 'S', abortController: ac, maxBudgetUsd: 0 }).maxBudgetUsd, undefined)
  const ar = arastirmaSecenekleri({ model: 'm', effort: 'low', sistem: 'S', abortController: ac, enCokTur: 8, cozumle: null, maxBudgetUsd: 0.5 })
  assert.equal(ar.maxBudgetUsd, 0.5)
  assert.equal(ar.outputFormat, undefined)
  assert.equal(arastirmaSecenekleri({ model: 'm', effort: 'low', sistem: 'S', abortController: ac, enCokTur: 8, cozumle: null }).maxBudgetUsd, undefined)
})

test('G21 EK2/3: ayarlar → DanismanAyar (structuredOutput, maxUsdPerCall, research.maxUsdPerCall; varsayılanlar ve ortam)', () => {
  const v = danismanAyari(undefined, {})
  assert.equal(v.yapilandirilmisCikti, false)
  assert.equal(v.cagriUsdTavani, 0.1)
  assert.equal(v.arastirmaUsdTavani, 0.5)
  const s = parseSettings({ version: 1, advisor: { structuredOutput: true, maxUsdPerCall: 0.2, research: { maxUsdPerCall: 0.8 } } })
  const a = danismanAyari(settingsToAyarlar(s).danisman, {})
  assert.equal(a.yapilandirilmisCikti, true)
  assert.equal(a.cagriUsdTavani, 0.2)
  assert.equal(a.arastirmaUsdTavani, 0.8)
  assert.equal(danismanAyari(settingsToAyarlar(s).danisman, { MCMATE_ADVISOR_STRUCTURED: '0' }).yapilandirilmisCikti, false)
  assert.equal(danismanAyari(undefined, { MCMATE_ADVISOR_STRUCTURED: '1' }).yapilandirilmisCikti, true)
  assert.equal(danismanAyari({ cagriUsdTavani: 0 }, {}).cagriUsdTavani, 0, '0: tavan yok')
  assert.throws(() => parseSettings({ version: 1, advisor: { maxUsdPerCall: -1 } }))
})

test('G21 EK3: Danisman hızlı yolda cagriUsdTavani, araştırmada arastirmaUsdTavani verir; oyuncu seçeneklerinde maxBudgetUsd yok', async () => {
  const gelen: any[] = []
  const d = new Danisman({
    ayar: { ...DANISMAN_VARSAYILAN, acik: true, saatlikEnCok: 30, aralikSn: 0, yapilandirilmisCikti: true },
    yaz: () => {},
    ilet: () => {},
    cagirici: async (g) => {
      gelen.push(g)
      return { metin: JSON.stringify({ hedef: 'h', adimlar: [{ beceri: 'crafting.craft', basari: 'b' }] }), model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usd: 0.01 }
    },
  })
  await d.tetikle('periyodik', 'p').is
  assert.equal(gelen[0].maxBudgetUsd, 0.1)
  assert.deepEqual(gelen[0].jsonSchema, PLAN_JSON_SCHEMA)
  await d.tetikle('haiku_istegi', 'araştır', undefined, { arastirma: true }).is
  assert.equal(gelen[1].maxBudgetUsd, 0.5)
  assert.equal(gelen[1].jsonSchema, undefined, 'araştırma yolunda yapılandırılmış çıktı yok')
  assert.ok(gelen[1].arastirma)
  // Oyuncunun uzun ömürlü query'si: buildOptions maxBudgetUsd koymaz.
  const opts = buildOptions(oyuncuCfg(), { botServer: { type: 'sdk', name: 'bot', instance: {} as any }, hooks: {} })
  assert.equal(opts.maxBudgetUsd, undefined)
  assert.equal(opts.outputFormat, undefined)
})

test('G21 EK3: error_max_budget_usd sonucu (SDK ardından fırlatsa da) harcamayı kaybetmez: hata kullanım ve USD taşır', async () => {
  const queryImpl: any = () =>
    (async function* () {
      yield { type: 'assistant', message: { id: 'msg1', content: [{ type: 'text', text: 'yarım' }] } }
      yield {
        type: 'result',
        subtype: 'error_max_budget_usd',
        is_error: true,
        total_cost_usd: 0.52,
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: { 'claude-sonnet-5-5': { inputTokens: 9000, outputTokens: 4000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.52 } },
      }
      throw new Error('Claude Code returned an error result: budget')
    })()
  const c = sdkCagirici({ queryImpl })
  const hata: any = await c({ sistem: 'S', istem: 'I', model: 'm', effort: 'low', signal: new AbortController().signal, maxBudgetUsd: 0.5 }).then(
    () => null,
    (e) => e,
  )
  assert.match(String(hata?.message), /sdk_error_max_budget_usd/)
  assert.equal(hata.kullanim.usd, 0.52)
  assert.equal(hata.kullanim.usage.output, 4000)
  // Sonuç gelmeden fırlatılan hata (bağlantı/süreç) aynen geçer.
  const bos: any = () =>
    (async function* () {
      throw new Error('spawn_failed')
    })()
  await assert.rejects(sdkCagirici({ queryImpl: bos })({ sistem: 'S', istem: 'I', model: 'm', effort: 'low', signal: new AbortController().signal }), /spawn_failed/)
})

// ---------------------------------------------------------------------------------------------
// EK 2 ölçümü: gecersiz_plan oranı önce/sonra, KAYITLI (sahte) yanıtlarla. Gerçek model ölçümü ana oturuma kalır.
// Kod yolu gerçektir (Danisman → sdkCagirici → ClaudeAgentProvider.complete → planAyristir + planTemizle); yalnız
// query() sahtedir. Yapılandırılmış modda sahte SDK, gerçek SDK'nın (g21-sdk-structured) davranışını taklit eder:
// geçerli nesne → structured_output; şemaya uymayan nesne → maxTurns:1 nedeniyle error_max_turns (+ fırlatma);
// araç çağrılmazsa → error_max_turns.
// ---------------------------------------------------------------------------------------------

type Vaka = { ad: string; tur: 'gecerli' | 'sozdizimi' | 'anlam'; metin: string; nesne: unknown | null }
const ADIM = { beceri: 'crafting.craft', parametre: { item: 'stone_pickaxe' }, basari: 'taş kazma envanterde' }
const PLAN = { hedef: 'taş alet', gerekce: 'kazma yok', adimlar: [ADIM], birakma: ['ağaç kesmeyi bırak'] }
const KAYITLI_VAKALAR: Vaka[] = [
  { ad: 'düz JSON', tur: 'gecerli', metin: JSON.stringify(PLAN), nesne: PLAN },
  { ad: 'kod bloğunda JSON', tur: 'gecerli', metin: '```json\n' + JSON.stringify(PLAN, null, 2) + '\n```', nesne: PLAN },
  { ad: 'önünde açıklama', tur: 'gecerli', metin: 'Plan şöyle:\n' + JSON.stringify(PLAN), nesne: PLAN },
  { ad: 'ek alanlı', tur: 'gecerli', metin: JSON.stringify({ ...PLAN, not: 'x' }), nesne: { ...PLAN, not: 'x' } },
  { ad: 'sondaki virgül', tur: 'sozdizimi', metin: JSON.stringify(PLAN).replace(/\]\}$/, '],}'), nesne: PLAN },
  { ad: 'tek tırnak', tur: 'sozdizimi', metin: JSON.stringify(PLAN).replace(/"/g, "'"), nesne: PLAN },
  { ad: 'akıllı tırnak', tur: 'sozdizimi', metin: JSON.stringify(PLAN).replace(/"/g, (_m, i) => (i % 2 ? '”' : '“')), nesne: PLAN },
  { ad: 'adimlar eksik', tur: 'anlam', metin: JSON.stringify({ hedef: 'h', gerekce: 'g' }), nesne: { hedef: 'h', gerekce: 'g' } },
  { ad: 'adimlar metin listesi', tur: 'anlam', metin: JSON.stringify({ hedef: 'h', adimlar: ['crafting.craft'] }), nesne: { hedef: 'h', adimlar: ['crafting.craft'] } },
  { ad: 'yalnız sohbet', tur: 'anlam', metin: 'Şu an plan gerekmiyor, devam et.', nesne: null },
]

function semaGecerli(o: any): boolean {
  return !!o && typeof o === 'object' && typeof o.hedef === 'string' && o.hedef.length > 0 && Array.isArray(o.adimlar) && o.adimlar.length > 0 && o.adimlar.every((a: any) => a && typeof a === 'object' && typeof a.beceri === 'string' && a.beceri.length > 0)
}

function kayitliQuery(v: Vaka): any {
  const sonucTaban = { total_cost_usd: 0.019, usage: { input_tokens: 2, output_tokens: 1200 }, modelUsage: { 'claude-sonnet-5-5': { inputTokens: 2, outputTokens: 1200, cacheReadInputTokens: 850, cacheCreationInputTokens: 2500, costUSD: 0.019 } } }
  return (p: any) =>
    (async function* () {
      if (!p.options.outputFormat) {
        yield { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: v.metin }] } }
        yield { type: 'result', subtype: 'success', is_error: false, result: v.metin, ...sonucTaban }
        return
      }
      if (v.nesne === null) {
        yield { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text: v.metin }] } }
      } else {
        yield { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'so1', name: STRUCTURED_OUTPUT_TOOL, input: v.nesne }] } }
        if (semaGecerli(v.nesne)) {
          yield { type: 'result', subtype: 'success', is_error: false, result: '', structured_output: v.nesne, ...sonucTaban }
          return
        }
      }
      yield { type: 'result', subtype: 'error_max_turns', is_error: true, ...sonucTaban }
      throw new Error('Claude Code returned an error result: Reached maximum number of turns (1)')
    })()
}

async function olcGecersiz(yapilandirilmis: boolean): Promise<Record<Vaka['tur'], { n: number; gecersiz: number }>> {
  const out: Record<Vaka['tur'], { n: number; gecersiz: number }> = { gecerli: { n: 0, gecersiz: 0 }, sozdizimi: { n: 0, gecersiz: 0 }, anlam: { n: 0, gecersiz: 0 } }
  for (const v of KAYITLI_VAKALAR) {
    const satirlar: Record<string, unknown>[] = []
    const d = new Danisman({
      ayar: { ...DANISMAN_VARSAYILAN, acik: true, saatlikEnCok: 30, aralikSn: 0, yapilandirilmisCikti: yapilandirilmis },
      yaz: (x) => satirlar.push(x),
      ilet: () => {},
      cagirici: sdkCagirici({ queryImpl: kayitliQuery(v) }),
    })
    await d.tetikle('periyodik', 'ölçüm').is
    const s = satirlar.find((x) => x.t === 'danisma')!
    out[v.tur].n++
    if (!s.ok) out[v.tur].gecersiz++
    assert.equal(typeof s.usd, 'number', `${v.ad}: harcama kaybolmamalı`)
  }
  return out
}

test('G21 EK2 ölçüm (kayıtlı yanıtlar): yapılandırılmış çıktı sözdizimi hatalarını kapatır, anlam hatalarını değiştirmez', async (t) => {
  const once = await olcGecersiz(false)
  const sonra = await olcGecersiz(true)
  t.diagnostic(`gecersiz_plan önce (metin): ${JSON.stringify(once)}`)
  t.diagnostic(`gecersiz_plan sonra (outputFormat): ${JSON.stringify(sonra)}`)
  assert.deepEqual(once, { gecerli: { n: 4, gecersiz: 0 }, sozdizimi: { n: 3, gecersiz: 3 }, anlam: { n: 3, gecersiz: 3 } })
  assert.deepEqual(sonra, { gecerli: { n: 4, gecersiz: 0 }, sozdizimi: { n: 3, gecersiz: 0 }, anlam: { n: 3, gecersiz: 3 } })
})

// ---------------------------------------------------------------------------------------------
// EK 5 / EK 6: kimlik ortamı tek yerden (oyuncu buildOptions + danışman), 1 sa önbellek yalnız api-key'de
// ---------------------------------------------------------------------------------------------

function ayarli(provider: Record<string, unknown>, ek: Record<string, unknown> = {}): Ayarlar {
  return settingsToAyarlar(parseSettings({ version: 1, roles: { player: { provider: 'p', model: 'claude-haiku-5-5' }, advisor: { provider: 'p', model: 'claude-sonnet-5-5' } }, providers: { p: provider }, ...ek }))
}
const ABONELIK = { kind: 'anthropic', adapter: 'claude-agent', auth: 'claude-login', subscriptionLogin: { acceptedRisk: true } }
const APIKEY = { kind: 'anthropic', adapter: 'claude-agent', auth: 'api-key', apiKeyEnv: 'G21_TEST_KEY' }

async function ortamla<T>(ek: Record<string, string | undefined>, f: () => T | Promise<T>): Promise<T> {
  const eski: Record<string, string | undefined> = {}
  for (const k of Object.keys(ek)) {
    eski[k] = process.env[k]
    if (ek[k] === undefined) delete process.env[k]
    else process.env[k] = ek[k]
  }
  try {
    return await f()
  } finally {
    for (const [k, v] of Object.entries(eski)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}
const botServer = { type: 'sdk' as const, name: 'bot', instance: {} as any }

test('G21 EK5: abonelik modunda ANTHROPIC_API_KEY ne miras ortamdan ne extraEnv’den oyuncu çocuğuna geçer', async () => {
  await ortamla({ ANTHROPIC_API_KEY: 'test-anahtar-miras-0000000000', G21_TEST_KEY: 'test-anahtar-g21-1111111111' }, () => {
    const env = buildOptions({ ayarlar: ayarli(ABONELIK), mcp: null, botAdi: 'Bot', extraEnv: { ANTHROPIC_API_KEY: 'test-anahtar-ekstra-2222222', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9' } }, { botServer, hooks: {} }).env!
    assert.equal(env.ANTHROPIC_API_KEY, undefined)
    assert.equal(env.G21_TEST_KEY, undefined)
    assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:9', 'extraEnv’in anahtar dışı alanları korunur (sızıntı testi)')
    // roles yok (eski ayarlar): claude-login sayılır, anahtar yine geçmez.
    const eski = buildOptions({ ayarlar: { ...ayarli(ABONELIK), roles: undefined, providers: undefined }, mcp: null, botAdi: 'Bot', extraEnv: { ANTHROPIC_API_KEY: 'test-anahtar-ekstra-2222222' } }, { botServer, hooks: {} }).env!
    assert.equal(eski.ANTHROPIC_API_KEY, undefined)
  })
})

test('G21 EK5: api-key modunda anahtar apiKeyEnv’den oyuncuya geçer; boşsa hata (sessizce aboneliğe düşmez)', async () => {
  await ortamla({ ANTHROPIC_API_KEY: undefined, G21_TEST_KEY: 'test-anahtar-g21-1111111111' }, () => {
    const env = buildOptions({ ayarlar: ayarli(APIKEY), mcp: null, botAdi: 'Bot', extraEnv: { ANTHROPIC_API_KEY: 'eski-kopya' } }, { botServer, hooks: {} }).env!
    assert.equal(env.ANTHROPIC_API_KEY, 'test-anahtar-g21-1111111111')
    assert.equal(env.G21_TEST_KEY, undefined, 'kaynak değişken adı çocuğa geçmez')
  })
  await ortamla({ G21_TEST_KEY: undefined }, () => {
    assert.throws(() => buildOptions({ ayarlar: ayarli(APIKEY), mcp: null, botAdi: 'Bot' }, { botServer, hooks: {} }), /G21_TEST_KEY is empty/)
  })
})

test('G21 EK5: danışman (ClaudeAgentProvider) aynı kuralı izler; çeviri geçidi ortamı (BASE_URL + AUTH_TOKEN) korunur', async () => {
  const envler: Record<string, string>[] = []
  const queryImpl: any = (p: any) => {
    envler.push(p.options.env)
    return (async function* () {
      yield { type: 'result', subtype: 'success', is_error: false, result: '{}', total_cost_usd: 0.001, usage: {} }
    })()
  }
  const req = { system: 'S', prompt: 'P', model: 'm', signal: new AbortController().signal }
  await new ClaudeAgentProvider({ auth: 'claude-login', extraEnv: { ANTHROPIC_API_KEY: 'test-anahtar-x' }, env: { ANTHROPIC_API_KEY: 'test-anahtar-y' }, queryImpl }).complete(req)
  assert.equal(envler[0]!.ANTHROPIC_API_KEY, undefined)
  await new ClaudeAgentProvider({ auth: 'api-key', apiKeyEnv: 'K', env: { K: 'test-anahtar-z', MCMATE_CLAUDE_CONFIG_DIR: CLAUDE_TMP }, queryImpl }).complete(req)
  assert.equal(envler[1]!.ANTHROPIC_API_KEY, 'test-anahtar-z')
  const gecit = claudeChildExtraEnv(undefined, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN: 'gw', ANTHROPIC_API_KEY: 'sk' }, {})
  assert.deepEqual(gecit, { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN: 'gw' })
  assert.deepEqual(claudeAgentAuthFor(ayarli(APIKEY)), { kind: 'anthropic', auth: 'api-key', apiKeyEnv: 'G21_TEST_KEY' })
  assert.equal(claudeAgentAuthFor({ roles: { player: { provider: 'x' } }, providers: { x: { adapter: 'openai-compatible' } } }), undefined)
})

test('G21 EK6: session.promptCache1h yalnız api-key modunda 1 sa önbellek ortamı verir (oyuncu + danışman); varsayılan 5 dk', async () => {
  await ortamla({ G21_TEST_KEY: 'test-anahtar-g21-1111111111', MCMATE_PROMPT_CACHE_TTL: undefined, CLAUDE_CODE_PROMPT_CACHE_TTL: undefined, ENABLE_PROMPT_CACHING_1H: undefined }, () => {
    const acik = { session: { promptCache1h: true } }
    const api1h = buildOptions({ ayarlar: ayarli(APIKEY, acik), mcp: null, botAdi: 'Bot' }, { botServer, hooks: {} }).env!
    assert.equal(api1h.CLAUDE_CODE_PROMPT_CACHE_TTL, '1h')
    assert.equal(api1h.ENABLE_PROMPT_CACHING_1H, '1')
    const api = buildOptions({ ayarlar: ayarli(APIKEY), mcp: null, botAdi: 'Bot' }, { botServer, hooks: {} }).env!
    assert.equal(api.CLAUDE_CODE_PROMPT_CACHE_TTL, '5m')
    assert.equal(api.ENABLE_PROMPT_CACHING_1H, undefined)
    const abo = buildOptions({ ayarlar: ayarli(ABONELIK, acik), mcp: null, botAdi: 'Bot' }, { botServer, hooks: {} }).env!
    assert.equal(abo.CLAUDE_CODE_PROMPT_CACHE_TTL, '5m', 'abonelikte etkisiz')
    assert.equal(abo.ENABLE_PROMPT_CACHING_1H, undefined)
  })
  assert.equal(settingsToAyarlar(parseSettings({ version: 1 })).promptOnbellek1sa, undefined)
  // Danışman: selectAdvisorCaller aynı ayarı api-key danışmana uygular.
  const envler: Record<string, string>[] = []
  const queryImpl: any = (p: any) => {
    envler.push(p.options.env)
    return (async function* () {
      yield { type: 'result', subtype: 'success', is_error: false, result: '{"hedef":"h","adimlar":[{"beceri":"crafting.craft"}]}', total_cost_usd: 0.001, usage: {} }
    })()
  }
  const kaynak = { roles: { player: { provider: 'p', model: 'h' }, advisor: { provider: 'p', model: 's' } }, providers: { p: APIKEY }, session: { promptCache1h: true } } as any
  const sec = selectAdvisorCaller(kaynak, { env: { G21_TEST_KEY: 'test-anahtar-g21-1111111111', MCMATE_CLAUDE_CONFIG_DIR: CLAUDE_TMP }, queryImpl })
  await sec.caller({ sistem: 'S', istem: 'I', model: 's', effort: 'low', signal: new AbortController().signal })
  assert.equal(envler[0]!.CLAUDE_CODE_PROMPT_CACHE_TTL, '1h')
  assert.equal(envler[0]!.ENABLE_PROMPT_CACHING_1H, '1')
  assert.equal(envler[0]!.ANTHROPIC_API_KEY, 'test-anahtar-g21-1111111111')
})
