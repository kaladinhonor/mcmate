// Görev 21 EK 2 kalanları: bütçe sınırında sahibe bildirim, yardımcı süreçlere / MCP'ye anahtar sızmaması,
// baslat.cmd anahtar yüklemesi, yarıda kalan danışma/araştırma çağrısının (tahmini) maliyeti. Ağ ve gerçek model yok.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { buildInput, toolsFile } from './fixtures/build-input.js'
import { SpendLedger } from '../spend-ledger.js'
import { RuntimePolicy, attachRuntimePolicy } from '../runtime-policy.js'
import { secretFreeEnv, modelKeyBlanks } from '../env.js'
import { Supervisor, buildMcpServers, type SupervisorConfig } from '../supervisor.js'
import { ClaudeAgentProvider, tahminiMaliyet } from '../provider/claude-agent.js'
import { DANISMAN_VARSAYILAN, Danisman, type Cagirici } from '../advisor.js'

const tmp = (p = 'mcmate-g21k-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const AYAR = loadAyarlar()
const KEYS = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY']

function fakeSup() {
  const lines: Record<string, unknown>[] = []
  const blocks: [number, string][] = []
  return { lines, blocks, write: (o: Record<string, unknown>) => void lines.push(o), gate: { blockFor: (ms: number, r: string) => void blocks.push([ms, r]) } }
}

// ---- 1. bütçe sınırında sahibe bildirim ----
test('EK2-1 pause: günlük sınır dolunca sahibe BİR kez bildirilir (tekrar eden tur/tick bildirmez); oyun saati bildirmez', async () => {
  const now = new Date('2026-12-17T10:00:00Z')
  const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', now: () => now })
  const s = fakeSup()
  const notes: string[] = []
  const p = new RuntimePolicy({ dailyUsd: 1, onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now: () => now })
  const detach = attachRuntimePolicy(s, p, { onStop: () => assert.fail('pause stop etmez'), notify: (t) => void notes.push(t), tickMs: 5 })
  s.write({ t: 'sonuc', usdFark: 0.6 })
  assert.equal(notes.length, 0)
  s.write({ t: 'sonuc', usdFark: 0.5 })
  s.write({ t: 'sonuc', usdFark: 0.1 })
  await sleep(40) // birkaç tick
  detach()
  assert.equal(notes.length, 1)
  assert.match(notes[0]!, /harcama sınır/i)
  assert.ok(s.lines.some((l) => l.t === 'calisma_siniri_bildirim' && l.neden === 'dailyUsd' && l.davranis === 'pause'))
  // Oyun saati kapısı (bütçe değil) sahibe bildirim göndermez.
  const s2 = fakeSup()
  const n2: string[] = []
  attachRuntimePolicy(s2, new RuntimePolicy({ playHours: [{ from: '00:00', to: '00:01' }], tz: 'UTC', onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', now: () => now }), { onStop: () => {}, notify: (t) => void n2.push(t), tickMs: 3600_000 })()
  assert.equal(n2.length, 0)
})

test('EK2-1 stop: önce sahibe bildirim, sonra güvenli kapanış; bildirim takılırsa zaman aşımıyla yine kapanır', async () => {
  const now = new Date('2026-12-17T10:00:00Z')
  const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', now: () => now })
  ledger.add('player', 5, now)
  const sira: string[] = []
  const s = fakeSup()
  attachRuntimePolicy(s, new RuntimePolicy({ monthlyUsd: 3, onLimit: 'stop', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now: () => now }), {
    onStop: (r) => void sira.push(`stop:${r}`),
    notify: async (t) => {
      sira.push(`bildir:${t}`)
      await sleep(5)
    },
    tickMs: 3600_000,
  })()
  s.write({ t: 'sonuc', usdFark: 0.01 })
  await sleep(30)
  assert.equal(sira.length, 2)
  // Release fix 26 (Y10): the shared-channel text names the month but carries no amount (older wording: "aylık").
  assert.match(sira[0]!, /^bildir:.*(aylık|bu ayın).*kapanıyorum/i)
  assert.match(sira[1]!, /^stop:monthlyUsd/)
  assert.equal(s.blocks.at(-1)?.[1], 'aylık bütçe', 'bildirim beklenirken kapı kapalı')
  // Takılan bildirim: notifyTimeoutMs sonra kapanış yine olur.
  const stops: string[] = []
  const s2 = fakeSup()
  attachRuntimePolicy(s2, new RuntimePolicy({ monthlyUsd: 3, onLimit: 'stop', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now: () => now }), {
    onStop: (r) => void stops.push(r),
    notify: () => new Promise<void>(() => {}),
    notifyTimeoutMs: 20,
    tickMs: 3600_000,
  })()
  assert.equal(stops.length, 0, 'bildirim beklenir')
  await sleep(60)
  assert.equal(stops.length, 1)
  // Fırlatan bildirim de kapanışı engellemez.
  const stops3: string[] = []
  attachRuntimePolicy(fakeSup(), new RuntimePolicy({ monthlyUsd: 3, onLimit: 'stop', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now: () => now }), {
    onStop: (r) => void stops3.push(r),
    notify: () => {
      throw new Error('köprü yok')
    },
    tickMs: 3600_000,
  })()
  await sleep(10)
  assert.equal(stops3.length, 1)
})

// ---- 2. yardımcı süreçlere anahtar sızmaz ----
test('EK2-2 secretFreeEnv: model anahtarları ve tokenlar süzülür, PATH kalır; HOME değişmez', () => {
  const e = secretFreeEnv({ PATH: 'p', HOME: 'h', ANTHROPIC_API_KEY: 'x', ANTHROPIC_AUTH_TOKEN: 'x', CLAUDE_CODE_OAUTH_TOKEN: 'x', OPENAI_API_KEY: 'x', DISCORD_TOKEN: 'x', MCMATE_EVENT_KEY: 'x', MCAI_OLAY_ANAHTARI: 'x' })
  assert.deepEqual(e, { PATH: 'p', HOME: 'h' })
})

function supK(ayar: Partial<Ayarlar> = {}) {
  const ayarlar = { ...AYAR, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 }, otonom: { acik: false, boslukSn: 20, hedefler: [] }, ...ayar } as Ayarlar
  return new Supervisor({ ayarlar, mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: '9' } } }, logDir: tmp('mcai-g21k-'), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0 })
}

test('EK2-2 hooks.onSessionEnd (beyin sync) süreci --env-file anahtarını miras almaz', async () => {
  const out = path.join(tmp(), 'env.json')
  const s = supK({ oturumSonuKancasi: { command: process.execPath, args: ['-e', 'require("fs").writeFileSync(process.argv[1], JSON.stringify(Object.keys(process.env)))', out], timeoutSec: 20 } })
  const eski = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]))
  for (const k of KEYS) process.env[k] = 'sahte-test-degeri'
  try {
    assert.equal(await s.beyinSync(), 0)
  } finally {
    for (const k of KEYS) if (eski[k] === undefined) delete process.env[k]
    else process.env[k] = eski[k]
  }
  const keys = (JSON.parse(fs.readFileSync(out, 'utf8')) as string[]).map((k) => k.toUpperCase())
  for (const k of KEYS) assert.ok(!keys.includes(k), `${k} sızdı`)
  assert.ok(keys.includes('PATH'))
  await s.stop()
})

// Release fix 26 (Y02): tools/ sits at the install root in both layouts. The test fixture used to report the package
// root (`<checkout>/packages`) as the install root, so this test skipped silently in every clean open-source clone.
const OZET_ARACI = buildInput('tools/session-summary.cjs', toolsFile('session-summary.cjs'))
test('EK2-2 oturum özeti aracı da aynı süzgeçli yardımcı süreç yolundan açılır', { skip: OZET_ARACI.skip }, async () => {
  OZET_ARACI.path()
  const s = supK()
  const cagri: { command: string; args: string[] }[] = []
  ;(s as any).yardimciSurec = (command: string, args: string[]) => {
    cagri.push({ command, args })
    const p = new EventEmitter() as any
    p.kill = () => {}
    setImmediate(() => p.emit('exit', 0))
    return p
  }
  process.env.MCMATE_SESSION_SUMMARY = '1'
  try {
    assert.equal(await s.oturumOzeti(), 0)
  } finally {
    delete process.env.MCMATE_SESSION_SUMMARY
  }
  assert.equal(cagri.length, 1)
  assert.match(cagri[0]!.args[0]!, /session-summary\.cjs$/)
  await s.stop()
})

// ---- 3. bağımsız modda MCP'ye anahtar ----
test('EK2-3 buildMcpServers: minecraft MCP env model anahtarlarını boş dizeyle ezer, kendi anahtarlarını korur', () => {
  const cfg = {
    ayarlar: { ...AYAR, discordMcpAraclari: false },
    mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: ['x.js'], env: { STATUS_PORT: '9', ANTHROPIC_API_KEY: 'profilde-olmamali' } } },
    olayAnahtari: 'olay-k',
    extraEnv: { ANTHROPIC_BASE_URL: 'http://127.0.0.1:1', ANTHROPIC_AUTH_TOKEN: 'gecit', OPENROUTER_API_KEY: 'or' },
  } as unknown as SupervisorConfig
  const s = buildMcpServers(cfg, { type: 'sdk', name: 'bot' } as any, 'iptal-k') as Record<string, any>
  const env = s.minecraft.env as Record<string, string>
  assert.equal(env.ANTHROPIC_API_KEY, '')
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, '')
  assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, '')
  assert.equal(env.OPENROUTER_API_KEY, '')
  assert.equal(env.MCMATE_CANCEL_KEY, 'iptal-k')
  assert.equal(env.MCMATE_EVENT_KEY, 'olay-k')
  // G31: the old names are written too for one release (an older MCP reads only those).
  assert.equal(env.MCAI_IPTAL_ANAHTARI, 'iptal-k')
  assert.equal(env.MCAI_OLAY_ANAHTARI, 'olay-k')
  assert.equal(env.STATUS_PORT, '9')
  assert.deepEqual(modelKeyBlanks({ X_API_KEY: 'a', PATH: 'b' }), { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', X_API_KEY: '' })
})

// ---- 4. baslat.cmd ----
const SUP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')
const CMD = path.join(SUP_DIR, 'baslat.cmd')
test('EK2-4 baslat.cmd: bot anahtar dosyasını --env-file-if-exists ile yükler, kabuktan Anthropic kimliği miras almaz; açık kaynağa gitmez', { skip: !fs.existsSync(CMD) && 'özel başlatıcı yok (açık kaynak düzeni)' }, async () => {
  const cmd = fs.readFileSync(CMD, 'utf8')
  const nodeSatiri = cmd.split(/\r?\n/).find((l) => /^\s*node\s+.*dist\\index\.js/i.test(l))
  assert.ok(nodeSatiri, 'node satırı')
  const m = /--env-file-if-exists=("?)([^"\s]+)\1/.exec(nodeSatiri!)
  assert.ok(m, 'env-file-if-exists yok')
  // Yol tek kaynaktan: tools/mcmate/private-delegates.mjs botKeyFile (özel; varsa karşılaştır).
  const pd = path.join(SUP_DIR, '..', 'tools', 'mcmate', 'private-delegates.mjs')
  if (fs.existsSync(pd)) {
    const { botKeyFile } = (await import(pd.startsWith('/') ? pd : `file:///${pd.replace(/\\/g, '/')}`)) as { botKeyFile: (r?: string) => { file: string } }
    assert.equal(path.resolve(SUP_DIR, m![2]!.replace(/\\/g, path.sep)).toLowerCase(), botKeyFile(path.join(SUP_DIR, '..')).file.toLowerCase())
  }
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']) assert.match(cmd, new RegExp(`^\\s*set "?${k}="?\\s*$`, 'im'), `${k} temizlenmiyor`)
  assert.match(cmd, /^\s*setlocal\b/im)
  const man = path.join(SUP_DIR, '..', 'oss', 'manifest.json')
  if (fs.existsSync(man)) {
    const j = JSON.parse(fs.readFileSync(man, 'utf8')) as { map: { from: string }[] }
    const rel = 'supervisor/baslat.cmd'
    assert.ok(!j.map.some((x) => rel === x.from || (x.from.endsWith('/') && rel.startsWith(x.from)) || x.from === ''), 'baslat.cmd OSS eşlemesine girmemeli')
  }
})

// ---- 5. yarıda kalan çağrının maliyeti ----
const ASIST = (id: string, model: string, usage: Record<string, number>) => ({ type: 'assistant', message: { id, model, content: [{ type: 'text', text: '...' }], usage } })

test('EK2-5 tahminiMaliyet: model ailesi fiyatı; Haiku 100K üstü 5 kat; bilinmeyen model pahalı tarafta', () => {
  assert.equal(tahminiMaliyet('claude-sonnet-5-5', { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }).usd.toFixed(6), '0.004000')
  assert.equal(tahminiMaliyet('claude-haiku-5-5', { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 }).usd.toFixed(4), '0.5000')
  assert.equal(tahminiMaliyet('claude-haiku-5-5', { input: 50_000, output: 0, cacheRead: 0, cacheWrite: 0 }).usd.toFixed(4), '0.0050')
  const b = tahminiMaliyet('yeni-model-x', { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 })
  assert.equal(b.fiyat, 'varsayilan')
  assert.ok(b.usd >= tahminiMaliyet('claude-sonnet-5-5', { input: 1000, output: 0, cacheRead: 0, cacheWrite: 0 }).usd)
})

test('EK2-5 complete(): iptal/zaman aşımında hata nesnesi assistant usage\'ından tahmini kullanim.usd taşır', async () => {
  const queryImpl = ((o: { options: { abortController: AbortController } }) =>
    (async function* () {
      yield ASIST('m1', 'claude-sonnet-5-5', { input_tokens: 500, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
      // aynı mesajın sonraki bloğu: kullanım güncellenir (iki kez sayılmaz)
      yield ASIST('m1', 'claude-sonnet-5-5', { input_tokens: 1000, output_tokens: 200, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 })
      await new Promise<void>((_, red) => o.options.abortController.signal.addEventListener('abort', () => red(Object.assign(new Error('aborted'), { name: 'AbortError' }))))
    })()) as any
  const p = new ClaudeAgentProvider({ queryImpl, env: {} })
  const ac = new AbortController()
  const sz = p.complete({ system: 's', prompt: 'p', model: 'claude-sonnet-5-5', effort: 'low', signal: ac.signal })
  await sleep(5)
  ac.abort()
  const e = (await sz.then(() => assert.fail('fırlatmalı'), (x) => x)) as { kullanim?: { usd: number | null; tahmini?: boolean; usage: { input: number; output: number } } }
  assert.equal(e.kullanim?.tahmini, true)
  assert.equal(e.kullanim?.usd?.toFixed(6), '0.004000')
  assert.deepEqual([e.kullanim?.usage.input, e.kullanim?.usage.output], [1000, 200])
})

test('EK2-5 danışman: zaman aşımında geç gelen maliyet `danisma_maliyet` (tahmini) satırıyla yazılır ve deftere girer; kapanışta iptal danisma satırına girer', async () => {
  const loglar: Record<string, any>[] = []
  const gecHata: Cagirici = (g) =>
    new Promise((_, red) => {
      g.signal.addEventListener('abort', () => setTimeout(() => red(Object.assign(new Error('aborted'), { kullanim: { usage: { input: 1000, output: 200, cacheRead: 0, cacheWrite: 0 }, usd: 0.004, model: 'claude-sonnet-5-5', tahmini: true } })), 5))
    })
  const d = new Danisman({ ayar: { ...DANISMAN_VARSAYILAN, zamanAsimiSn: 0.02 }, yaz: (x) => loglar.push(x), ilet: () => {}, cagirici: gecHata, baglam: () => ({ durum: null }), saat: () => 1_800_000_000_000 })
  const r = await d.tetikle('olum', 'x').is!
  assert.equal(r.hata, 'zaman_asimi')
  await sleep(40)
  const dl = loglar.find((l) => l.t === 'danisma')!
  assert.equal(dl.usd, null)
  const gm = loglar.find((l) => l.t === 'danisma_maliyet')
  assert.ok(gm, 'geç maliyet satırı yok')
  assert.equal(gm.usd, 0.004)
  assert.equal(gm.tahmini, true)
  assert.equal(gm.neden, 'zaman_asimi')
  // Politika: danisma_maliyet deftere (advisor) girer.
  const now = new Date('2026-12-17T10:00:00Z')
  const ledger = new SpendLedger(path.join(tmp(), 'l.json'), { tz: 'UTC', now: () => now })
  const s = fakeSup()
  attachRuntimePolicy(s, new RuntimePolicy({ dailyUsd: 10, onLimit: 'pause', persistTranscripts: true, logLevel: 'normal', ledger, tz: 'UTC', now: () => now }), { onStop: () => {}, tickMs: 3600_000 })()
  s.write(gm)
  assert.equal(Number(ledger.today(now).toFixed(4)), 0.004)
  // Kapanış iptali: hata doğrudan maliyetle döner → danisma satırında usd + tahmini.
  const l2: Record<string, any>[] = []
  const d2 = new Danisman({ ayar: { ...DANISMAN_VARSAYILAN, zamanAsimiSn: 30 }, yaz: (x) => l2.push(x), ilet: () => {}, cagirici: gecHata, baglam: () => ({ durum: null }), saat: () => 1_800_000_000_000 })
  const is2 = d2.tetikle('olum', 'y').is!
  await sleep(5)
  d2.kapat()
  await is2
  const dl2 = l2.find((l) => l.t === 'danisma')!
  assert.equal(dl2.usd, 0.004)
  assert.equal(dl2.tahmini, true)
})

test('EK2-5 supervisor danismanYaz: danisma_maliyet saatlik danışma USD sayacına eklenir', async () => {
  const s = supK()
  ;(s as any).danismanYaz({ t: 'danisma', tetik: 'olum', ok: false, ms: 10, usd: null })
  ;(s as any).danismanYaz({ t: 'danisma_maliyet', tetik: 'olum', usd: 0.004, tahmini: true, neden: 'zaman_asimi' })
  const h = s.health().danisman as any
  assert.equal(h.bilinmeyenUsdBuSaat, 0)
  assert.equal(h.usdBuSaat, 0.004)
  await s.stop()
})
