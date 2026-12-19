// Görev 19 B: Anthropic dışı oyuncu temposu (provider/pace.ts), acil kesme (events.ts acilYukselt), tur sınırları
// (turns.ts turSiniriKontrol), danışman zaman aşımı/başarısızlık bildirimi (advisor.ts) ve OpenCode 'now' kesmesi.
// Model, ağ ve Minecraft yok (OpenCode sahte süreçle).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SDKMessage, SDKUserMessage, Options } from '@anthropic-ai/claude-agent-sdk'
import { ANTHROPIC_DISI_TEMPO, danismanZamanAsimiSn, oyuncuTemposu } from '../provider/pace.js'
import { loadProviderPresets } from '../provider/presets.js'
import { parseEvent, toUserMessage } from '../event-queue.js'
import { Supervisor } from '../supervisor.js'
import { Danisman, danismanAyari } from '../advisor.js'
import { parseSettings } from '../settings/schema.js'
import { OpenCodeDriver } from '../provider/harness/opencode.js'
import { harnessQuery } from '../provider/harness/query-adapter.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const FAKE_OC = path.resolve(HERE, '../../src/test/fixtures/fake-opencode.mjs')
const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), `mcmate-g19-${p}-`))

const ROLLER_DS = {
  roles: { player: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' }, advisor: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' } },
  providers: { commandcode: { preset: 'commandcode' } as any },
}
const ROLLER_HAIKU = { roles: { player: { provider: 'anthropic', model: 'claude-haiku-5-5' }, advisor: { provider: 'anthropic', model: 'claude-sonnet-5-5' } }, providers: { anthropic: { kind: 'anthropic', adapter: 'claude-agent' } as any } }

test('pace: Anthropic player → everything off (Haiku unchanged); no roles → off', () => {
  assert.deepEqual(oyuncuTemposu(ROLLER_HAIKU as any, {}), { kaynak: 'anthropic', acilKesme: false, turAracSiniri: 0, turSureSn: 0 })
  assert.deepEqual(oyuncuTemposu({} as any, {}), { kaynak: 'anthropic', acilKesme: false, turAracSiniri: 0, turSureSn: 0 })
  assert.equal(danismanZamanAsimiSn(ROLLER_HAIKU as any, {}), undefined, 'Anthropic advisor keeps the old 45 s default')
})

test('pace: non-Anthropic player → preset values; settings and env override; MCMATE_PACE=0', () => {
  const presets = loadProviderPresets()
  assert.deepEqual((presets.get('commandcode') as any).pace, { urgentPreempt: true, maxToolsPerTurn: 12, maxTurnSec: 150, advisorTimeoutSec: 90 })
  assert.deepEqual(oyuncuTemposu(ROLLER_DS as any, {}, presets), { kaynak: 'diger', acilKesme: true, turAracSiniri: 12, turSureSn: 150 })
  // provider without preset pace → built-in non-Anthropic defaults
  const yerel = { roles: { player: { provider: 'yerel', model: 'm' } }, providers: { yerel: { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'https://x.invalid/v1' } } }
  const t = oyuncuTemposu(yerel as any, {}, presets)
  assert.equal(t.turAracSiniri, ANTHROPIC_DISI_TEMPO.maxToolsPerTurn)
  assert.equal(danismanZamanAsimiSn(yerel as any, {}, presets), 90)
  // settings session.pace wins over the preset, env wins over settings
  const ayarli = { ...ROLLER_DS, session: { pace: { maxToolsPerTurn: 6, urgentPreempt: false, advisorTimeoutSec: 120 } } }
  assert.deepEqual(oyuncuTemposu(ayarli as any, {}, presets), { kaynak: 'diger', acilKesme: false, turAracSiniri: 6, turSureSn: 150 })
  assert.equal(danismanZamanAsimiSn(ayarli as any, {}, presets), 120)
  assert.deepEqual(oyuncuTemposu(ayarli as any, { MCMATE_URGENT_PREEMPT: '1', MCMATE_TURN_MAX_TOOLS: '0', MCMATE_TURN_MAX_SEC: '60' }, presets), { kaynak: 'diger', acilKesme: true, turAracSiniri: 0, turSureSn: 60 })
  assert.deepEqual(oyuncuTemposu(ROLLER_DS as any, { MCMATE_PACE: '0' }, presets), { kaynak: 'kapali', acilKesme: false, turAracSiniri: 0, turSureSn: 0 })
  assert.equal(danismanZamanAsimiSn(ROLLER_DS as any, { MCMATE_PACE: '0' }, presets), undefined)
  assert.equal(danismanZamanAsimiSn(ROLLER_HAIKU as any, { MCMATE_ADVISOR_TIMEOUT_SEC: '75' }, presets), 75)
  // the settings schema accepts session.pace and rejects unknown keys
  const s = parseSettings({ version: 1, session: { pace: { maxToolsPerTurn: 10, maxTurnSec: 120 } } } as any)
  assert.equal((s as any).session.pace.maxToolsPerTurn, 10)
  assert.throws(() => parseSettings({ version: 1, session: { pace: { nope: 1 } } } as any))
})

function sup(tempo?: any) {
  const logDir = tmp('log')
  const s = new Supervisor({
    ayarlar: { model: 'm', effort: 'low', olayApi: { host: '127.0.0.1', port: 0 }, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 50 }, hafizaKlasoru: tmp('not') } as any,
    mcp: null,
    logDir,
    botAdi: 'TestBot',
    ...(tempo ? { tempo } : {}),
  })
  const yakalanan: any[] = []
  const asil = (s as any).write.bind(s)
  ;(s as any).write = (o: any) => (yakalanan.push(o), asil(o))
  const satirlar = () => yakalanan
  return { s: s as any, satirlar }
}

const arkadasYazisi = (s: any, text: string) => {
  s.kisiler = [{ mc: 'Arkadas', discordId: '123456789', arkadas: true }]
  return s.pushEvent(parseEvent({ source: 'discord_text', user: 'Arkadas', discordId: '123456789', text }, Date.now()))
}

test('urgent preempt: verified friend text during a running turn → now (+origin human); idle or Haiku → next', () => {
  const tempo = { kaynak: 'diger', acilKesme: true, turAracSiniri: 12, turSureSn: 150 }
  {
    const { s, satirlar } = sup(tempo)
    s.state = 'busy'
    s.turBaslangic = Date.now() - 40_000
    s.turArac = 7
    arkadasYazisi(s, 'ne yapıyorsun')
    const e = s.queue.snapshot().find((x: any) => x.text.includes('ne yapıyorsun'))
    assert.equal(e.priority, 'now')
    assert.equal(e.acil, true)
    const m = toUserMessage(e)
    assert.equal(m.priority, 'now')
    assert.deepEqual(m.origin, { kind: 'human' })
    const k = satirlar().find((l: any) => l.t === 'acil_kesme')
    assert.ok(k && k.turArac === 7 && k.turSn >= 39, JSON.stringify(k))
    // a guest (unverified) never preempts
    s.pushEvent(parseEvent({ source: 'discord_text', user: 'x', discordId: '999999999', text: 'misafir mesajı' }, Date.now()))
    assert.equal(s.queue.snapshot().find((x: any) => x.text.includes('misafir')).priority, 'next')
    // system events are not promoted
    s.pushEvent(parseEvent({ source: 'system', priority: 'next', text: 'iç not' }, Date.now(), { internal: true }))
    assert.equal(s.queue.snapshot().find((x: any) => x.text === 'iç not').priority, 'next')
    void s.stop()
  }
  {
    const { s } = sup(tempo)
    s.state = 'idle'
    arkadasYazisi(s, 'boştayken mesaj')
    assert.equal(s.queue.snapshot()[0].priority, 'next', 'idle: next starts a turn right away anyway')
    void s.stop()
  }
  {
    const { s } = sup() // Haiku / no tempo
    s.state = 'busy'
    arkadasYazisi(s, 'haiku turunda mesaj')
    const e = s.queue.snapshot()[0]
    assert.equal(e.priority, 'next')
    assert.equal(e.acil, undefined)
    assert.equal(toUserMessage(e).origin, undefined)
    void s.stop()
  }
})

test('turn limits: soft hint every N tools, hard cut once after maxTurnSec (now continuation event); off for Haiku', () => {
  const { s, satirlar } = sup({ kaynak: 'diger', acilKesme: true, turAracSiniri: 3, turSureSn: 100 })
  const t0 = Date.now()
  s.modeleVerildi(parseEvent({ source: 'system', priority: 'next', text: 'dürtü' }, t0, { internal: true }))
  assert.equal(s.state, 'busy')
  assert.equal(s.turArac, 0)
  s.turArac = 2
  assert.equal(s.turSiniriKontrol(t0 + 10_000), undefined)
  s.turArac = 3
  assert.match(s.turSiniriKontrol(t0 + 20_000), /Bu turda 3 araç çağrısı oldu .*turu bitir/)
  s.turArac = 4
  assert.equal(s.turSiniriKontrol(t0 + 25_000), undefined, 'next hint only at 6')
  s.turArac = 6
  assert.match(s.turSiniriKontrol(t0 + 30_000), /6 araç/)
  // hard limit
  s.turArac = 7
  assert.equal(s.turSiniriKontrol(t0 + 101_000), undefined)
  const kes = s.queue.snapshot().find((x: any) => x.text.includes('tur sınırı'))
  assert.ok(kes, 'continuation event queued')
  assert.equal(kes.priority, 'now')
  assert.equal(toUserMessage(kes).origin, undefined, 'system event: no human origin')
  assert.equal(satirlar().filter((l: any) => l.t === 'tur_kesme').length, 1)
  s.turArac = 9
  s.turSiniriKontrol(t0 + 130_000)
  assert.equal(satirlar().filter((l: any) => l.t === 'tur_kesme').length, 1, 'once per turn')
  // the SDK result resets the counters (the next turn may start from a message given mid-turn)
  s.handle({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {} } as any)
  assert.equal(s.turArac, 0)
  assert.equal(s.turKesmeIstendi, false)
  s.turArac = 5
  // a new turn resets the counters
  s.state = 'idle'
  s.modeleVerildi(parseEvent({ source: 'system', priority: 'next', text: 'yeni tur' }, t0 + 140_000, { internal: true }))
  assert.equal(s.turArac, 0)
  assert.equal(s.turKesmeIstendi, false)
  void s.stop()
  // K4-3: a 'now' cut during an in-flight model request ends the turn with error_during_execution → not a failure
  s.state = 'busy'
  s.modeleVerildi(kes)
  s.handle({ type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, errors: [] } as any)
  assert.equal(s.gate.errors, 0, 'deliberate cut does not back off the gate')
  assert.ok(satirlar().some((l: any) => l.t === 'sonuc' && l.kasitliKesme === true))
  assert.ok(!satirlar().some((l: any) => l.t === 'bekleme'))
  // a later real error is still an error
  s.handle({ type: 'result', subtype: 'error_during_execution', is_error: true, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, errors: [] } as any)
  assert.equal(s.gate.errors, 1)
  const h = sup()
  h.s.modeleVerildi(parseEvent({ source: 'system', priority: 'next', text: 'dürtü' }, t0, { internal: true }))
  h.s.turArac = 50
  assert.equal(h.s.turSiniriKontrol(t0 + 999_000), undefined)
  assert.equal(h.s.queue.size, 0)
  void h.s.stop()
})

test('advisor: timeout/failure on a waited-for request → short note to the player; periodic triggers stay silent', async () => {
  const notlar: string[] = []
  const yaz: any[] = []
  let zamanla: (() => void) | undefined
  const d = new Danisman({
    ayar: { ...danismanAyari({ zamanAsimiSn: 90 }), acik: true },
    yaz: (o: any) => yaz.push(o),
    ilet: () => {},
    bildir: (m: string) => notlar.push(m),
    cagirici: () => new Promise(() => {}),
    zamanla: (f: () => void) => ((zamanla = f), () => {}),
  } as any)
  assert.equal(d.ayar.zamanAsimiSn, 90)
  const r = d.tetikle('haiku_istegi', 'ev planı', undefined) as any
  assert.equal(r.karar, 'cagrildi')
  zamanla!()
  const s = await r.is
  assert.equal(s.ok, false)
  assert.equal(s.hata, 'zaman_asimi')
  assert.equal(notlar.length, 1)
  assert.match(notlar[0]!, /90 sn içinde plan gelmedi \(zaman aşımı\)\. Planı bekleme/)
  assert.ok(yaz.some((o) => o.t === 'danisma_bildirim'))
  // invalid plan text → "plan alınamadı"
  const n2: string[] = []
  const d2 = new Danisman({ ayar: { ...danismanAyari({}), acik: true }, yaz: () => {}, ilet: () => {}, bildir: (m: string) => n2.push(m), cagirici: async () => ({ metin: 'plan yok', model: 'x', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usd: null }) } as any)
  const r2 = d2.tetikle('haiku_istegi', 'x') as any
  await r2.is
  assert.match(n2[0] ?? '', /plan alınamadı/)
  // MCMATE_ADVISOR_FAIL_NOTE=0 → silent
  process.env.MCMATE_ADVISOR_FAIL_NOTE = '0'
  try {
    const n3: string[] = []
    const d3 = new Danisman({ ayar: { ...danismanAyari({}), acik: true }, yaz: () => {}, ilet: () => {}, bildir: (m: string) => n3.push(m), cagirici: async () => ({ metin: 'x', model: 'x', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usd: null }) } as any)
    await (d3.tetikle('haiku_istegi', 'x') as any).is
    assert.equal(n3.length, 0)
  } finally {
    delete process.env.MCMATE_ADVISOR_FAIL_NOTE
  }
})

/** Streaming input with explicit priority. */
class Input implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = []
  private waiter: (() => void) | undefined
  private done = false
  push(text: string, priority: 'now' | 'next' = 'next'): void {
    this.items.push({ type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null, shouldQuery: true, priority } as SDKUserMessage)
    this.waiter?.()
  }
  end(): void {
    this.done = true
    this.waiter?.()
  }
  async *[Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    while (true) {
      const m = this.items.shift()
      if (m) {
        yield m
        continue
      }
      if (this.done) return
      await new Promise<void>((r) => (this.waiter = r))
      this.waiter = undefined
    }
  }
}

test('OpenCode harness: a now message during a running turn aborts it first, then is sent', { timeout: 30_000 }, async () => {
  const logFile = path.join(tmp('oclog'), 'fake.log')
  process.env.FAKE_OPENCODE_LOG = logFile
  const input = new Input()
  const runtime = tmp('ocrt')
  const opts = { model: 'opencode/fake', systemPrompt: { type: 'custom', prompt: 'test' }, mcpServers: {}, allowedTools: [] } as unknown as Options
  const q = harnessQuery({ prompt: input, options: opts }, { driver: new OpenCodeDriver({ command: process.execPath, prefixArgs: [FAKE_OC] }), runtimeDir: () => runtime })
  const msgs: SDKMessage[] = []
  const done = (async () => {
    for await (const m of q) msgs.push(m)
  })()
  const bekle = async (f: () => boolean, ms = 10_000) => {
    const t0 = Date.now()
    while (!f()) {
      if (Date.now() - t0 > ms) throw new Error('timeout: ' + msgs.map((m: any) => m.type + ':' + (m.subtype ?? '')).join(','))
      await new Promise((r) => setTimeout(r, 25))
    }
  }
  try {
    await bekle(() => msgs.some((m: any) => m.type === 'system' && m.subtype === 'init'))
    input.push('SLOW')
    await new Promise((r) => setTimeout(r, 300))
    input.push('arkadaş: ne yapıyorsun', 'now')
    await bekle(() => msgs.filter((m) => m.type === 'result').length >= 2)
    const res = msgs.filter((m) => m.type === 'result') as any[]
    assert.equal(res[0].result, '[interrupted]')
    assert.equal(res[0].is_error, false)
  } finally {
    input.end()
    q.close()
    await done
    delete process.env.FAKE_OPENCODE_LOG
  }
  const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const iAbort = lines.findIndex((l) => l.t === 'abort')
  const iNow = lines.findIndex((l) => l.t === 'prompt_async' && l.body.parts?.[0]?.text === 'arkadaş: ne yapıyorsun')
  assert.ok(iAbort >= 0 && iNow > iAbort, `abort before the now prompt: ${lines.map((l) => l.t).join(',')}`)
})

test('A4: research advisor path with a non-Anthropic player (K5 shape) stays on the SDK; non-Anthropic advisor → provider path', async () => {
  const { advisorCallerKind } = await import('../advisor/caller-select.js')
  const { startPlayerGateway } = await import('../provider/player-gateway.js')
  const k5 = {
    roles: { player: { provider: 'commandcode', model: 'deepseek/deepseek-v4.1-flash' }, advisor: { provider: 'anthropic', model: 'claude-sonnet-5-5' } },
    providers: { commandcode: { preset: 'commandcode' }, anthropic: { kind: 'anthropic', adapter: 'claude-agent' } },
  }
  assert.equal(advisorCallerKind(k5 as any), 'sdk', 'Sonnet advisor keeps WebSearch/WebFetch research even when the player is DeepSeek')
  assert.equal(advisorCallerKind(ROLLER_DS as any), 'provider', 'DeepSeek advisor: complete() path (index.ts turns research off)')
  // The player gateway env goes only to the player's query (extraEnv); the advisor's SDK call never sees it.
  const once = { ...process.env }
  const pg = await startPlayerGateway({ roles: { player: { provider: 'y', model: 'm' } }, providers: { y: { kind: 'custom', adapter: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' } } } as any, { MCMATE_CLAUDE_CONFIG_DIR: 'home' }) // 'home': the test does not create <install root>/.runtime/claude-config
  try {
    assert.equal(pg.mode, 'gateway')
    assert.ok(pg.env.ANTHROPIC_BASE_URL)
    assert.equal(process.env.ANTHROPIC_BASE_URL, once.ANTHROPIC_BASE_URL)
    assert.equal(process.env.ANTHROPIC_AUTH_TOKEN, once.ANTHROPIC_AUTH_TOKEN)
  } finally {
    await pg.close()
  }
})
