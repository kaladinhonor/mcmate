// Görev 5 P1 (süpervizör) testleri: dürtü, MCP yokken dürtü kesme, iş bitti uyandırması, saatlik sınır,
// Discord kimliği, HTTP sertleştirme, izin kilidi, açık araç listesi, yapılandırma şeması, sağlık, kuyruk,
// jsonl biçimi, modelsiz dur, ses durum özeti.
import { TEST_SETTINGS } from './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { BOT_DIR, loadAyarlar, setInstallSettings, type Ayarlar } from '../config.js'
import { EventQueue, eventStream, formatEvent, parseEvent, MAX_TEXT } from '../event-queue.js'
import { Gate, HourlyStats, MaliyetFarki, kullanimOzeti } from '../gate.js'
import { buildChildEnv } from '../env.js'
import { Supervisor, buildOptions, yerelGun } from '../supervisor.js'
import { startEventApi } from '../http-api.js'
import {
  allowedToolList,
  clearHumanRequests,
  decide,
  isToolAllowed,
  minecraftAracFarki,
  MINECRAFT_TOOL_NAMES,
  IZIN_VARSAYILAN_DK,
  setRoleCheck,
} from '../permissions.js'
import { dogrulaHepsi } from '../validate-config.js'
import { discordIdIleArkadas, loadKisiler } from '../people.js'
import { aracSonucAlanlari, durIstegiMi, durtuEngeli, durtuIpucu, sesDurumOzeti, type McpDurum } from '../status.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const RESULT = (o: Record<string, unknown> = {}) =>
  ({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, total_cost_usd: 0, usage: {}, ...o }) as any

function sup(o: { ayarlar?: Partial<Ayarlar>; port?: number; saat?: () => Date; logDir?: string } = {}) {
  const ayarlar = { ...AYAR, ...(o.ayarlar ?? {}) } as Ayarlar
  const mcp = o.port !== undefined ? { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: String(o.port) } } } : null
  return new Supervisor({ ayarlar, mcp, logDir: o.logDir ?? tmp('mcai-p1-'), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, saat: o.saat })
}

const BAGLI: McpDurum = { connected: true, activity: 'idle', connectionState: 'connected' }

// ---- A02-1: dürtü metni kesilmiyor ----
test('A02-1: gerçek hedeflerle dürtü tam ulaşır (talimat + art arda eylemsiz uyarısı); iç olay 600 sınırına takılmaz', async () => {
  const s = sup({ ayarlar: { otonom: { ...AYAR.otonom!, acik: true } } })
  s.bosDurtuSerisi = 2
  s.lastActivity = 0
  assert.equal(s.otonomTick(Date.now()), true)
  const m = formatEvent(s.queue.shift()!)
  assert.match(m, /Sohbete yazma\./)
  assert.match(m, /Son 2 dürtüde oyunda hiçbir eylem yapmadın/)
  assert.match(m, /uzaklara keşfe çık\./)
  assert.match(m, /^\[sistem\] Boştasın/)
  // hedefler artık sistem isteminde
  const o = buildOptions({ ayarlar: { ...AYAR, otonom: { ...AYAR.otonom!, acik: true } }, mcp: null }, { botServer: { type: 'sdk', name: 'bot', instance: {} as any }, hooks: {} })
  const sp = (o.systemPrompt as { prompt: string[] }).prompt
  assert.match(sp[0]!, /## Otonom hedefler/)
  assert.match(sp[0]!, /alet zinciri/)
  // iç olay uzun metni korur, dış (HTTP) olay 600'de kesilir
  assert.equal(parseEvent({ source: 'system', text: 'x'.repeat(1500) }, 0, { internal: true }).text.length, 1500)
  assert.equal(parseEvent({ source: 'system', text: 'x'.repeat(1500) }).text.length, MAX_TEXT)
  await s.stop()
})

// ---- A05-10 / A05-1(c) / A02-5(b) / A02-4 ----
test('A05-10: MCP yok / stopped_* / bağlı değil / iş sürüyor iken dürtü yok; bağlı ve boştayken var', async () => {
  const durumlar: [McpDurum | null, boolean, string][] = [
    [null, false, 'mcp_yok'],
    [{ connected: false, activity: null, connectionState: 'stopped_anticheat' }, false, 'baglanti_durduruldu'],
    [{ connected: false, activity: null, connectionState: 'reconnecting' }, false, 'bagli_degil'],
    [{ connected: true, activity: 'navigation.travel', connectionState: 'connected' }, false, 'is_suruyor'],
    [{ connected: true, activity: 'job:resource.branch_mine' }, false, 'is_suruyor'],
    [{ connected: true, activity: 'reflex' }, false, 'is_suruyor'],
    [BAGLI, true, ''],
    [{ connected: true, activity: 'login_quiet' }, true, ''],
  ]
  for (const [d, beklenen, neden] of durumlar) {
    const s = sup({ port: 9, ayarlar: { otonom: { acik: true, boslukSn: 20, hedefler: [] } } })
    s.mcpDurum = async () => d
    s.lastActivity = Date.now() - 60_000
    assert.equal(await s.otonomKontrolEt(Date.now()), beklenen, JSON.stringify(d))
    assert.equal(durtuEngeli(d, true) ?? '', neden)
    await s.stop()
  }
  assert.equal(durtuEngeli(null, false), null, 'MCP profili yoksa (test/mcpsiz) engel yok')
})

test('A05-10: 9 dk MCP cevapsız simülasyonu 0 dürtü; bağlantı gelince geri çekilme sıfırlanır', async () => {
  const s = sup({ port: 9, ayarlar: { otonom: { acik: true, boslukSn: 20, hedefler: [] } } })
  let d: McpDurum | null = null
  s.mcpDurum = async () => d
  let t = Date.now()
  s.lastActivity = t - 60_000
  let n = 0
  for (let i = 0; i < 108; i++) {
    t += 5000
    await s.zamanlayici(t)
    if (s.queue.size) (n++, s.queue.shift())
  }
  assert.equal(n, 0)
  s.bosDurtuSerisi = 3
  d = BAGLI
  await s.zamanlayici(t + 5000)
  assert.equal(s.bosDurtuSerisi, 0, 'bağlantı geri gelince sıfırlandı')
  assert.equal(s.queue.size, 1, 've dürtü gitti')
  await s.stop()
})

// ---- A02-3: iş bitti uyandırması ----
test('A02-3: model boştayken süren iş bitince modele "İş bitti" olayı; model meşgulse ya da MCP job_done ittiyse yok', async () => {
  const s = sup({ port: 9 })
  let t = 1_000_000
  s.state = 'idle'
  assert.equal(s.isTakip({ connected: true, activity: 'job:resource.branch_mine' }, t), false)
  assert.equal(s.isTakip({ connected: true, activity: 'resource.mine_block' }, (t += 5000)), false)
  assert.equal(s.isTakip({ connected: true, activity: 'reflex' }, (t += 5000)), false)
  assert.equal(s.isTakip({ connected: true, activity: 'idle', lastJob: { ok: false, code: 'NO_PICKAXE', endedAt: t + 1 } }, (t += 5000)), true)
  const e = s.queue.shift()!
  assert.equal(e.source, 'system')
  assert.equal(e.priority, 'next')
  assert.match(e.text, /^İş bitti: resource\.branch_mine \(~15 sn\) sonuç: BAŞARISIZ NO_PICKAXE/)
  // model meşgulken başlayıp biten iş: model zaten görüyor → uyandırma yok
  s.state = 'busy'
  s.isTakip({ connected: true, activity: 'job:x' }, (t += 5000))
  s.state = 'idle'
  assert.equal(s.isTakip(BAGLI, (t += 5000)), false)
  // MCP job_done itti → çift uyandırma yok
  s.isTakip({ connected: true, activity: 'job:y' }, (t += 5000))
  s.routeGameEvent(parseEvent({ source: 'game', kind: 'job_done', user: 'Botley', text: 'y bitti' }))
  assert.equal(s.queue.shift()?.priority, 'next', 'job_done tablodan modele next')
  assert.equal(s.isTakip(BAGLI, Date.now()), false)
  await s.stop()
})

// ---- A02-10 ----
test('A02-10: saatlik sayaç API çağrısı + saat içi $ farkı + usage; saat başına tek satır, yeniden başlatmada birleşir', () => {
  const d = tmp('mcai-saat-')
  let now = new Date(2026, 11, 15, 10, 5)
  const h = new HourlyStats(d, () => now)
  const mf = new MaliyetFarki()
  for (let i = 0; i < 7; i++) h.recordApiCall()
  h.record({ durationMs: 2000, apiMs: 1000, error: false, usdFark: mf.fark(0.01), usage: kullanimOzeti({ input_tokens: 3, output_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 5 }) })
  h.record({ durationMs: 1000, apiMs: 500, error: false, usdFark: mf.fark(0.025), usage: kullanimOzeti({ output_tokens: 4 }) })
  assert.equal(h.currentApiCalls, 7)
  assert.equal(h.currentTurns, 2)
  assert.equal(Number(h.currentUsd.toFixed(4)), 0.025)
  h.flush()
  h.flush() // ikinci flush aynı satırı küçültmez
  // süreç yeniden başlar: aynı saatin sayaçları yüklenir
  const h2 = new HourlyStats(d, () => now)
  assert.equal(h2.currentApiCalls, 7)
  h2.recordApiCall()
  h2.flush()
  const satir = fs.readFileSync(path.join(d, 'saatlik-2026-12-15.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(satir.length, 1)
  assert.equal(satir[0].apiCagri, 8)
  assert.equal(satir[0].usd, 0.025)
  assert.deepEqual(satir[0].usage, { input: 3, output: 14, cacheRead: 100, cacheCreation: 5 })
  // saat değişince yeni satır, sayaç sıfır
  now = new Date(2026, 11, 15, 11, 1)
  assert.equal(h2.currentApiCalls, 0)
  h2.recordApiCall()
  h2.flush()
  assert.equal(fs.readFileSync(path.join(d, 'saatlik-2026-12-15.jsonl'), 'utf8').trim().split('\n').length, 2)
  // maliyet farkı: kümülatif azalırsa (yeni süreç) baştan sayar, 0 yok sayılır
  assert.equal(Number(mf.fark(0).toFixed(3)), 0)
  assert.equal(Number(mf.fark(0.004).toFixed(3)), 0.004)
})

test('A02-10: süpervizör aynı message.id bloklarını tek çağrı sayar; 400 çağrıda ve $ tavanında kapı kapanır; usage jsonl\'de', async (t) => {
  // Eski (Görev 6) davranış: sınırda kapı tüm olaylara kapanır. Görev 7 Ö2 insan istisnası g7c.test.ts'te.
  process.env.MCMATE_HOURLY_HUMAN = '0'
  t.after(() => delete process.env.MCMATE_HOURLY_HUMAN)
  const logDir = tmp('mcai-sinir-')
  const s = sup({ logDir, ayarlar: { saatlikTurSiniri: 3, saatlikUsdSiniri: 1 } })
  const h = (m: any) => (s as any).handle(m)
  const asis = (id: string) => ({ type: 'assistant', message: { id, content: [{ type: 'text', text: 'x' }] }, parent_tool_use_id: null })
  h(asis('a'))
  h(asis('a'))
  h(asis('b'))
  assert.equal(s.stats.currentApiCalls, 2)
  h(RESULT({ total_cost_usd: 0.01, usage: { input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 } }))
  assert.equal(s.gate.state().blocked, false)
  h(asis('c'))
  h(RESULT({ total_cost_usd: 0.02 }))
  assert.equal(s.gate.state().blocked, true)
  assert.equal(s.gate.state().reason, 'saatlik sınır')
  await s.stop()
  const log = fs.readFileSync(path.join(logDir, fs.readdirSync(logDir).find((f) => f.startsWith('supervisor-'))!), 'utf8')
  assert.match(log, /"t":"sonuc".*"usage":\{"input":1,"output":2,"cacheRead":3,"cacheCreation":4\}/)
  assert.match(log, /"t":"saatlik_sinir".*"neden":"api_cagri"/)
  // $ tavanı
  const s2 = sup({ ayarlar: { saatlikTurSiniri: 1000, saatlikUsdSiniri: 0.05 } })
  ;(s2 as any).handle(RESULT({ total_cost_usd: 0.06 }))
  assert.equal(s2.gate.state().reason, 'saatlik sınır')
  // alan eksikse sınır kapanmaz (varsayılan 400)
  const s3 = sup({ ayarlar: { saatlikTurSiniri: undefined as any } })
  for (let i = 0; i < 400; i++) (s3 as any).handle(asis('m' + i))
  ;(s3 as any).handle(RESULT())
  assert.equal(s3.gate.state().blocked, true)
  await s2.stop()
  await s3.stop()
})

test('A02-10d / A02-5: sıkıştırma penceresi ayarlardan, prompt önbellek TTL 5 dk (geri dönüş anahtarı)', () => {
  assert.equal(buildChildEnv({}, {}, { sikistirmaPenceresi: 120000 }).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '120000')
  assert.equal(buildChildEnv({}).CLAUDE_CODE_AUTO_COMPACT_WINDOW, '100000')
  assert.equal(buildChildEnv({}).CLAUDE_CODE_PROMPT_CACHE_TTL, '5m')
  assert.equal(buildChildEnv({ MCMATE_PROMPT_CACHE_TTL: '1h' }).CLAUDE_CODE_PROMPT_CACHE_TTL, '1h')
  assert.equal(buildChildEnv({ MCMATE_PROMPT_CACHE_TTL: 'kotu' }).CLAUDE_CODE_PROMPT_CACHE_TTL, '5m')
  const o = buildOptions({ ayarlar: AYAR, mcp: null }, { botServer: { type: 'sdk', name: 'bot', instance: {} as any }, hooks: {} })
  assert.equal(o.env?.CLAUDE_CODE_PROMPT_CACHE_TTL, '5m')
  assert.equal(o.env?.CLAUDE_CODE_AUTO_COMPACT_WINDOW, String(AYAR.otomatikSikistirmaPenceresi))
})

// ---- A06-1: Discord kimliği ----
test('A06-1: kimlik yalnız discordId → kisiler.json; user alanına güvenilmez; misafir izin açmaz', async () => {
  clearHumanRequests()
  const kisiler = loadKisiler()
  const said = kisiler.find((k) => k.mc === 'Bob')!
  assert.ok(said.discordId, 'kisiler.json Bob discordId dolu')
  assert.equal(discordIdIleArkadas(kisiler, said.discordId)?.mc, 'Bob')
  assert.equal(discordIdIleArkadas(kisiler, '111111111111111111'), undefined)
  const s = sup()
  setRoleCheck(null) // identity-window semantics only; the role table (grantAccess owner-only) is in access.test.ts
  const grant = { kind: 'container', x: 1, y: 2, z: 3, grantedBy: 'Bob' }
  // sahte: görünen adı Bob ama ID eşleşmiyor
  s.pushEvent(parseEvent({ source: 'discord_voice', user: 'Bob', discordId: '111111111111111111', text: 'sandığımı açabilirsin' }))
  const sahte = s.queue.shift()!
  assert.equal(sahte.dogrulandi, false)
  assert.equal(sahte.user, undefined)
  assert.match(formatEvent(sahte), /^\[ses\] misafir \(Bob\): sandığımı/)
  assert.equal(decide('mcp__minecraft__grant_permission', grant).behavior, 'deny')
  // sözleşme biçimi: user:"misafir" + displayName
  s.pushEvent(parseEvent({ source: 'discord_text', user: 'misafir', displayName: 'Ahmet', discordId: '222222222222222222', text: 'selam' }))
  assert.match(formatEvent(s.queue.shift()!), /^\[discord\] misafir \(Ahmet\): selam/)
  // discordId yok → misafir
  s.pushEvent(parseEvent({ source: 'discord_voice', user: 'Bobby', text: 'gel' }))
  assert.equal(s.queue.shift()!.dogrulandi, false)
  // gerçek arkadaş: user alanı ne olursa olsun MC adı
  s.pushEvent(parseEvent({ source: 'discord_voice', user: 'yanlis', discordId: said.discordId!, text: 'sandığımı açabilirsin' }))
  const gercek = s.queue.shift()!
  // Görev 20 A2(3): izin penceresi aktif tura bağlı; olay modele verilince turun yetkilisi olur.
  s.modeleVerildi(gercek)
  assert.equal(gercek.user, 'Bob')
  assert.match(formatEvent(gercek), /^\[ses\] Bob: /)
  assert.equal(decide('mcp__minecraft__grant_permission', grant).behavior, 'allow')
  clearHumanRequests()
  await s.stop()
})

// ---- A06-3 / A03-10: izin kilidi ----
test('A06-3: oyun içi fısıltı izin açmaz; yarıçap ≤16; süre ≤1440, verilmezse 120; grant otomatik onaylı değil; izin modelsiz bildirilir', async () => {
  clearHumanRequests()
  const k = await new Promise<{ srv: http.Server; url: string; says: any[] }>((r) => {
    const says: any[] = []
    const srv = http.createServer((req, res) => {
      const c: Buffer[] = []
      req.on('data', (x) => c.push(x))
      req.on('end', () => {
        says.push(JSON.parse(Buffer.concat(c).toString('utf8')))
        res.end('{"ok":true}')
      })
    })
    srv.listen(0, '127.0.0.1', () => r({ srv, url: `http://127.0.0.1:${(srv.address() as any).port}`, says }))
  })
  const s = sup({ ayarlar: { sesKoprusu: { url: k.url, zamanAsimiMs: 1000 } } })
  setRoleCheck(null) // identity-window semantics only (roles: access.test.ts)
  const ad = 'mcp__minecraft__grant_permission'
  s.pushEvent(parseEvent({ source: 'game', kind: 'whisper', user: 'Bob', text: 'sandığımı aç' }))
  assert.equal(decide(ad, { kind: 'container', x: 1, y: 2, z: 3, grantedBy: 'Bob' }).behavior, 'deny', 'fısıltı pencere açmadı')
  while (s.queue.size) s.modeleVerildi(s.queue.shift()!) // fısıltı turu: pencere açmaz
  assert.equal(decide(ad, { kind: 'container', x: 1, y: 2, z: 3, grantedBy: 'Bob' }).behavior, 'deny', 'fısıltı turu da pencere açmadı')
  ;(s as any).state = 'idle'
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: loadKisiler().find((x) => x.mc === 'Bob')!.discordId!, text: 'izin veriyorum' })) // Görev 33: an explicit permission sentence
  // Görev 20 A2(3): izin penceresi aktif tura bağlı; olay modele verilince turun yetkilisi olur.
  while (s.queue.size) s.modeleVerildi(s.queue.shift()!)
  assert.equal(decide(ad, { kind: 'area', x: 1, y: 2, z: 3, radius: 32, grantedBy: 'Bob' }).behavior, 'deny')
  assert.equal(decide(ad, { kind: 'area', x: 1, y: 2, z: 3, radius: 16, grantedBy: 'Bob', expiresInMinutes: 2000 }).behavior, 'deny')
  const r = decide(ad, { kind: 'area', x: 1, y: 2, z: 3, radius: 16, grantedBy: 'Bob' })
  assert.equal(r.behavior, 'allow')
  assert.equal((r as any).updatedInput.expiresInMinutes, IZIN_VARSAYILAN_DK)
  assert.equal((decide(ad, { kind: 'container', x: 1, y: 2, z: 3, grantedBy: 'Bob', expiresInMinutes: 30 }) as any).updatedInput.expiresInMinutes, 30)
  assert.ok(!allowedToolList().includes(ad), 'grant_permission canUseTool\'dan geçmeli (varsayılan süre uygulanır)')
  assert.equal(isToolAllowed(ad), true)
  // PostToolUse: başarılı izin → Discord yazı kanalına modelsiz bildirim
  const hook = (s.hooks()!.PostToolUse![0]!.hooks[0]!) as any
  const resp = JSON.stringify({ ok: true, permission: { id: 'p1', kind: 'area', x: 1, y: 2, z: 3, radius: 16, dimension: 'overworld', grantedBy: 'Bob' } })
  await hook({ hook_event_name: 'PostToolUse', tool_name: ad, tool_use_id: 'tu1', tool_input: { grantedBy: 'Bob', expiresInMinutes: 120 }, tool_response: resp }, 'tu1', { signal: new AbortController().signal })
  const t0 = Date.now()
  const izinSay = () => k.says.find((x) => /^İzin kaydedildi/.test(x.text))
  while (!izinSay() && Date.now() - t0 < 2000) await new Promise((x) => setTimeout(x, 20))
  assert.deepEqual(izinSay(), { text: 'İzin kaydedildi (Bob adına): alan 1 2 3, yarıçap 16 (overworld), 120 dk', channel: 'text' })
  // MCP aynı olayı iterse 30 sn bastırılır
  assert.equal((s.routeGameEvent(parseEvent({ source: 'game', kind: 'permission_granted', user: 'Bob', text: 'Bob' })).yonlendirme as any).karar, 'bastirildi')
  clearHumanRequests()
  k.srv.close()
  await s.stop()
})

// ---- A06-5: açık araç listesi ----
test('A06-5: minecraft araçları açık liste (24); joker yok; init farkı görünür uyarı olarak loglanır', async () => {
  assert.equal(MINECRAFT_TOOL_NAMES.length, 24)
  assert.ok(!allowedToolList().some((t) => t.includes('*')))
  for (const t of ['send_custom_payload', 'semantic_upsert', 'coordination_post', 'learning_record', 'say'])
    assert.equal(isToolAllowed(`mcp__minecraft__${t}`), false, t)
  for (const t of MINECRAFT_TOOL_NAMES) assert.equal(isToolAllowed(`mcp__minecraft__${t}`), true, t)
  // Görev 4 init logundaki gerçek liste ile birebir
  const g4 = MINECRAFT_TOOL_NAMES.map((t) => `mcp__minecraft__${t}`)
  assert.deepEqual(minecraftAracFarki(['Task', 'mcp__bot__say', ...g4]), { yeni: [], eksik: [] })
  assert.deepEqual(minecraftAracFarki([...g4, 'mcp__minecraft__yeni_arac']).yeni, ['yeni_arac'])
  const logDir = tmp('mcai-init-')
  const s = sup({ logDir })
  const init = (tools: string[]) => ({ type: 'system', subtype: 'init', session_id: 's', model: 'm', tools, mcp_servers: [{ name: 'minecraft', status: 'connected' }], permissionMode: 'default', skills: [], plugins: [], slash_commands: [], agents: [], apiKeySource: 'none', cwd: 'x', claude_code_version: '1' })
  const h = (m: any) => (s as any).handle(m)
  const orig = console.warn
  const uyarilar: string[] = []
  console.warn = (m: string) => uyarilar.push(m)
  try {
    h(init(g4))
    h(init(g4))
    h(init([...g4, 'mcp__minecraft__yeni_arac']))
  } finally {
    console.warn = orig
  }
  await s.stop()
  const satir = fs.readFileSync(path.join(logDir, fs.readdirSync(logDir).find((f) => f.startsWith('supervisor-'))!), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const inits = satir.filter((x) => x.t === 'init')
  assert.equal(inits.length, 3)
  assert.ok(inits[0].tools && !inits[1].tools && inits[2].tools, 'A08-2d: değişmeyen init yalnız hash')
  assert.equal(inits[0].hash, inits[1].hash)
  assert.deepEqual(satir.find((x) => x.t === 'arac_listesi_uyari')?.yeni, ['yeni_arac'])
  assert.equal(uyarilar.length, 1)
})

// ---- A10-2: yapılandırma şeması ----
test('A10-2: gerçek bot/ dosyaları geçer; eksik alan / bozuk JSON / gercek gevşetme dosya+alan ile hata', { skip: !fs.existsSync(path.join(BOT_DIR, 'ayarlar.json')) && 'private bot/ayarlar.json absent (open-source layout)' }, (t) => {
  // Real bot/ files: the owner lock comes from the real gercek profile, not from the fake test people.
  const profDosya = JSON.parse(fs.readFileSync(path.join(BOT_DIR, 'mcp-profiles.json'), 'utf8').replace(/^\uFEFF/, ''))
  const yasak = String(profDosya.profiller?.gercek?.FORBIDDEN_ACCOUNTS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  setInstallSettings({ ...TEST_SETTINGS, owner: { forbiddenAccounts: yasak } })
  t.after(() => setInstallSettings(TEST_SETTINGS))
  const r = dogrulaHepsi()
  assert.deepEqual(r.hatalar, [])
  const d = tmp('mcai-dogrula-')
  for (const f of ['ayarlar.json', 'kisiler.json', 'notifications.json', 'mcp-profiles.json']) fs.copyFileSync(path.join(BOT_DIR, f), path.join(d, f))
  const ayar = JSON.parse(fs.readFileSync(path.join(d, 'ayarlar.json'), 'utf8'))
  delete ayar.saatlikTurSiniri
  ayar.olayApi.port = 'x'
  fs.writeFileSync(path.join(d, 'ayarlar.json'), JSON.stringify(ayar))
  fs.writeFileSync(path.join(d, 'kisiler.json'), '{bozuk')
  const prof = JSON.parse(fs.readFileSync(path.join(d, 'mcp-profiles.json'), 'utf8'))
  prof.profiller.gercek.SERVER_PROFILE = 'local'
  prof.profiller.gercek.FORBIDDEN_ACCOUNTS = ''
  fs.writeFileSync(path.join(d, 'mcp-profiles.json'), JSON.stringify(prof))
  fs.writeFileSync(path.join(d, 'notifications.json'), JSON.stringify({ turler: { death: { model: 'hemen' } } }))
  const h = dogrulaHepsi(d).hatalar.join('\n')
  assert.match(h, /bot\/ayarlar\.json: saatlikTurSiniri/)
  assert.match(h, /bot\/ayarlar\.json: olayApi\.port/)
  assert.match(h, /bot\/kisiler\.json: bozuk JSON/)
  assert.match(h, /bot\/mcp-profiles\.json: profiller\.gercek\.SERVER_PROFILE: 'public_strict' olmalı/)
  assert.match(h, /bot\/mcp-profiles\.json: profiller\.gercek\.FORBIDDEN_ACCOUNTS: \S+ içermeli/)
  assert.match(h, /bot\/notifications\.json: 'death\.model'/)
  assert.throws(() => loadKisiler(d), /kisiler\.json bozuk JSON/)
  assert.deepEqual(loadKisiler(tmp('mcai-yok-')), [], 'dosya yoksa boş liste')
})

// ---- A05-5: sağlık ----
test('A05-5: /health gerçek alanlar; MCP önbellekten; takılı kuyruk ok:false', async () => {
  const s = sup({ port: 9 })
  s.mcpDurum = async () => ({ connected: false, activity: null, connectionState: 'stopped_anticheat' })
  await s.durumYokla()
  const h = s.health() as any
  for (const k of ['ok', 'sorunlar', 'uptimeSn', 'bellekMB', 'queryAktif', 'sonOlaySn', 'sonSonucSn', 'queue', 'apiCallsThisHour', 'usdThisHour', 'mcp'])
    assert.ok(k in h, k)
  assert.equal(h.mcp.connectionState, 'stopped_anticheat')
  assert.equal(h.queryAktif, false)
  ;(s as any).baslangic = Date.now() - 20 * 60_000
  ;(s as any).mcpSonCevap = Date.now() - 11 * 60_000
  s.queue.push(parseEvent({ source: 'game', text: 'x' }))
  const h2 = s.health() as any
  assert.equal(h2.ok, false)
  assert.deepEqual(h2.sorunlar.sort(), ['kuyruk_takili', 'mcp_cevapsiz_10dk', 'mcp_durdu:stopped_anticheat', 'query_yok'])
  await s.stop()
})

// ---- A05-12 / A05-8 ----
test('A05-12: kuyrukta en çok 20 now; en eski now düşer', () => {
  const q = new EventQueue(50)
  for (let i = 0; i < 25; i++) q.push(parseEvent({ source: 'discord_voice', text: 'istek ' + i }, i * 10_000))
  assert.equal(q.size, 20)
  assert.equal(q.shift()!.text, 'istek 5')
  const q2 = new EventQueue(3)
  for (let i = 0; i < 6; i++) q2.push(parseEvent({ source: 'discord_voice', text: 'v' + i }, i * 10_000))
  assert.equal(q2.size, 6, 'now genel tavanı aşabilir ama kendi tavanı (20) altında')
})

test('A05-8: iptal edilmiş (ölü query) üreteç olay çalmaz; olay yeni üretece gider', async () => {
  const q = new EventQueue(10)
  const eskiAc = new AbortController()
  const eski = eventStream(q, async () => {}, undefined, undefined, eskiAc.signal)
  const eskiNext = eski.next()
  eskiAc.abort()
  const yeni = eventStream(q, async () => {}, undefined, undefined, new AbortController().signal)
  const yeniNext = yeni.next()
  q.push(parseEvent({ source: 'discord_voice', text: 'yanıma gel' }))
  assert.equal((await eskiNext).done, true)
  const y = await yeniNext
  assert.match((y.value as any).message.content, /yanıma gel/)
  assert.equal(q.size, 0)
  q.close()
})

// ---- A08-2 / A05-11 ----
test('A08-2: araç sonucu ayrıştırma; arac/arac_sonuc aynı id; sonuc satırında olay korelasyonu', async () => {
  assert.deepEqual(aracSonucAlanlari(JSON.stringify({ result: { ok: false, code: 'LOGIN_QUIET', retryable: true, startedAt: 10, endedAt: 25 } })), { ok: false, code: 'LOGIN_QUIET', retryable: true, ms: 15 })
  assert.deepEqual(aracSonucAlanlari([{ type: 'text', text: '{"ok":true,"jobId":"j7"}' }]), { ok: true, jobId: 'j7' })
  assert.deepEqual(aracSonucAlanlari({ content: [{ type: 'text', text: '{"status":{"hp":20}}' }] }), {})
  assert.deepEqual(aracSonucAlanlari('HATA: x'), { ok: false })
  const logDir = tmp('mcai-a082-')
  const s = sup({ logDir })
  ;(s as any).handle({ type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'tu_9', name: 'mcp__minecraft__run_skill', input: {} }] }, parent_tool_use_id: null })
  const hook = s.hooks()!.PostToolUse![0]!.hooks[0]! as any
  await hook({ hook_event_name: 'PostToolUse', tool_name: 'mcp__minecraft__run_skill', tool_use_id: 'tu_9', tool_input: {}, tool_response: '{"result":{"ok":true,"code":"OK"}}' }, 'tu_9', { signal: new AbortController().signal })
  ;(s as any).aktifOlay = { id: 'olay-1', kaynak: 'durtu' }
  ;(s as any).handle(RESULT())
  await s.stop()
  const satir = fs.readFileSync(path.join(logDir, fs.readdirSync(logDir).find((f) => f.startsWith('supervisor-'))!), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(satir.find((x) => x.t === 'arac')?.id, 'tu_9')
  const as = satir.find((x) => x.t === 'arac_sonuc')
  assert.equal(as.id, 'tu_9')
  assert.equal(as.ok, true)
  assert.equal(as.code, 'OK')
  const so = satir.find((x) => x.t === 'sonuc')
  assert.equal(so.olayId, 'olay-1')
  assert.equal(so.kaynak, 'durtu')
})

test('A05-11: jsonl Europe/Istanbul yerel gününe göre; gece yarısı yeni dosyaya geçer', async (t0) => {
  // G20 sonrası gün sınırı MCMATE_TIMEZONE'dan (yoksa sistem saat dilimi); CI UTC'de koştuğu için açıkça ver.
  const eskiTz = process.env.MCMATE_TIMEZONE
  process.env.MCMATE_TIMEZONE = 'Europe/Istanbul'
  t0.after(() => { if (eskiTz === undefined) delete process.env.MCMATE_TIMEZONE; else process.env.MCMATE_TIMEZONE = eskiTz })
  const logDir = tmp('mcai-gun-')
  let t = new Date('2026-12-15T20:59:00Z') // İstanbul 23:59
  const s = sup({ logDir, saat: () => t })
  s.write({ t: 'a' })
  t = new Date('2026-12-15T21:01:00Z') // İstanbul 00:01 (16 Aralık); UTC hâlâ 15
  s.write({ t: 'b' })
  await s.stop()
  assert.equal(yerelGun(new Date('2026-12-15T21:01:00Z')), '2026-12-16')
  const dosyalar = fs.readdirSync(logDir).filter((f) => f.startsWith('supervisor-')).sort()
  assert.deepEqual(dosyalar, ['supervisor-2026-12-15.jsonl', 'supervisor-2026-12-16.jsonl'])
  assert.match(fs.readFileSync(path.join(logDir, 'supervisor-2026-12-16.jsonl'), 'utf8'), /"t":"b"/)
})

// ---- A02-9 / A02-8 ----
test('A02-9: doğrulanmış arkadaşın "dur"u kapı kapalıyken bile modelsiz POST /cancel; misafirinki gitmez', async () => {
  assert.equal(durIstegiMi('Botley dur'), true)
  assert.equal(durIstegiMi('dur dur!'), true)
  assert.equal(durIstegiMi('bot, iptal.'), true)
  assert.equal(durIstegiMi('durumun ne'), false)
  assert.equal(durIstegiMi('dur bakalım şu sandığa bir bak'), false)
  const gelen: { h: http.IncomingHttpHeaders; url?: string }[] = []
  const mcp = http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      gelen.push({ h: req.headers, url: req.url })
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"ok":true}')
    })
  })
  await new Promise<void>((r) => mcp.listen(0, '127.0.0.1', () => r()))
  const s = sup({ port: (mcp.address() as any).port })
  s.gate.blockFor(60_000, 'kota') // kapı kapalı
  const id = loadKisiler().find((x) => x.mc === 'Alice')!.discordId!
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: '333333333333333333', user: 'Alice', text: 'Botley dur' }))
  await new Promise((r) => setTimeout(r, 150))
  assert.equal(gelen.length, 0, 'misafir dur → iptal yok')
  s.queue.shift()
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id, text: 'Botley dur' }))
  const t0 = Date.now()
  while (!gelen.length && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10))
  assert.equal(gelen.length, 1)
  assert.equal(gelen[0]!.url, '/cancel')
  assert.equal(gelen[0]!.h['x-mcmate-cancel-key'], s.iptalAnahtari)
  assert.equal(gelen[0]!.h['x-mcai-iptal'], s.iptalAnahtari, 'G31: eski başlık da gider (bir sürüm)')
  assert.match(String(gelen[0]!.h['content-type']), /application\/json/)
  // Görev 7 Ö3: model turu açılmaz; yalnız bağlam (shouldQuery:false)
  const b = s.queue.shift()!
  assert.equal(b.shouldQuery, false)
  assert.match(formatEvent(b), /modelsiz iptal edildi/)
  mcp.close()
  await s.stop()
})

test('A02-8: [ses] olayına koordinatsız canlı durum özeti eklenir (önbellek ≤15 sn)', async () => {
  const d: McpDurum = {
    connected: true, activity: 'job:resource.branch_mine', health: 18, food: 15,
    position: { x: 123.4, y: 64, z: -987.6 } as any, time: { dayPhase: 'night' },
    inventorySummary: [{ name: 'cobblestone', count: 40 }, { name: 'iron_pickaxe', count: 1 }],
  } as any
  const oz = sesDurumOzeti(d, 3000)
  assert.equal(oz, '[durum 3 sn önce: can 18/20, açlık 15/20, iş: job:resource.branch_mine, gece, envanter: cobblestone x40, iron_pickaxe x1]')
  assert.doesNotMatch(oz, /123|987/)
  const s = sup({ port: 9 })
  s.sonMcpDurum = { ts: Date.now(), d }
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: loadKisiler()[0]!.discordId!, text: 'ne yapıyorsun' }))
  assert.match(formatEvent(s.queue.shift()!), /\(saat \d\d:\d\d\) \[durum \d sn önce: can 18\/20/)
  s.sonMcpDurum = { ts: Date.now() - 60_000, d }
  s.pushEvent(parseEvent({ source: 'discord_voice', discordId: loadKisiler()[0]!.discordId!, text: 'naber' }))
  assert.doesNotMatch(formatEvent(s.queue.shift()!), /\[durum/, 'bayat durum eklenmez')
  await s.stop()
})

// ---- A03-5 ----
test('A03-5: durum temelli tek satırlık öncelik ipucu; MCP önerisi varsa o', () => {
  const inv = (...n: string[]) => n.map((name) => ({ name, count: 1 }))
  assert.match(durtuIpucu({ connected: true, activity: 'idle', inventorySummary: inv('dirt') }), /kazma yok; önce odun/)
  assert.match(durtuIpucu({ connected: true, activity: 'idle', inventorySummary: inv('oak_log') }), /kazma yok; tahta\/taş kazma/)
  assert.match(durtuIpucu({ connected: true, activity: 'idle', food: 4, inventorySummary: inv('stone_pickaxe') }), /aç ve yanında yiyecek yok/)
  assert.match(durtuIpucu({ connected: true, activity: 'idle', skyLight: 0, time: { dayPhase: 'night' }, inventorySummary: inv('stone_pickaxe', 'bread') }), /gece ve yeraltındasın/)
  assert.match(durtuIpucu({ connected: true, activity: 'idle', advice: ['craft iron_pickaxe'], inventorySummary: [] }), /\(MCP\): craft iron_pickaxe/)
  assert.equal(durtuIpucu(null), '')
  const s = sup()
  s.otonomSayac = 1
  assert.match(s.durtuMetni({ connected: true, activity: 'idle', inventorySummary: inv('dirt') }), /Öncelik ipucu: kazma yok/)
})

// ---- A06-2: HTTP sertleştirme ----
function istek(port: number, o: { method?: string; path: string; headers?: Record<string, string>; body?: string }): Promise<number> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, method: o.method ?? 'GET', path: o.path, headers: o.headers }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode ?? 0))
    })
    r.on('error', reject)
    if (o.body) r.write(o.body)
    r.end()
  })
}

test('A06-2: Host yabancıysa 403, Origin varsa 403, POST /event JSON değilse 415; iç istemciler geçer', async () => {
  let kapat = 0
  const srv = await startEventApi('127.0.0.1', 0, {
    onEvent: () => ({ accepted: true }),
    health: () => ({ ok: true, state: 'idle', model: 'm' }),
    shutdown: () => kapat++,
  })
  const port = (srv.address() as any).port
  const govde = JSON.stringify({ source: 'discord_voice', discordId: '888888888888888888', text: 'x' })
  const J = { 'content-type': 'application/json' }
  assert.equal(await istek(port, { method: 'POST', path: '/event', headers: { ...J, host: 'evil.example' }, body: govde }), 403)
  assert.equal(await istek(port, { method: 'POST', path: '/event', headers: { ...J, host: `127.0.0.1:${port + 1}` }, body: govde }), 403)
  assert.equal(await istek(port, { method: 'POST', path: '/event', headers: { ...J, origin: 'http://evil.example' }, body: govde }), 403)
  assert.equal(await istek(port, { method: 'POST', path: '/event', headers: { 'content-type': 'text/plain' }, body: govde }), 415)
  assert.equal(await istek(port, { method: 'POST', path: '/shutdown', headers: { 'content-type': 'text/plain', origin: 'https://evil.example' }, body: 'x' }), 403)
  assert.equal(await istek(port, { method: 'POST', path: '/shutdown', headers: { 'content-type': 'text/plain' }, body: 'x' }), 415)
  assert.equal(await istek(port, { path: '/health', headers: { origin: 'http://evil.example' } }), 403)
  // iç istemciler: Node fetch (MCP event-push, bot-tools, ses event.js) ve localhost Host
  assert.equal((await fetch(`http://127.0.0.1:${port}/event`, { method: 'POST', headers: J, body: govde })).status, 202)
  assert.equal(await istek(port, { method: 'POST', path: '/event', headers: { ...J, host: `localhost:${port}` }, body: govde }), 202)
  assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200)
  // başlatıcının durdur komutu: gövdesiz POST /shutdown
  assert.equal((await fetch(`http://127.0.0.1:${port}/shutdown`, { method: 'POST' })).status, 202)
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(kapat, 1)
  srv.close()
})

test('Gate: saatlik sınır kapısı mevcut bekleme mantığıyla uyumlu', () => {
  let now = 0
  const g = new Gate(1000, 8000, () => now)
  g.blockFor(5000, 'saatlik sınır')
  assert.equal(g.state().reason, 'saatlik sınır')
  now = 6000
  assert.equal(g.state().blocked, false)
})
