// Görev 5 P7 (entegrasyon) testleri: süpervizör ↔ MCP devirleri. Gerçek model çağrısı yok, gerçek
// Minecraft sunucusu yok. Uçtan uca testte gerçek MCP (minecraft-agent-mcp/dist) sunucusuz başlatılır.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { GERCEK_IZIN_FILE, MC_AI_ROOT, kokBul, loadAyarlar, profilBotAdi, type Ayarlar } from '../config.js'
import { buildInput, mcpFile } from './fixtures/build-input.js'
import { formatEvent, parseEvent } from '../event-queue.js'
import { Supervisor, buildMcpServers, mcpEnv } from '../supervisor.js'
import { clearHumanRequests, decide, noteHumanRequest, setRoleCheck } from '../permissions.js'
import { BildirimYonlendirici, VARSAYILAN_TABLO } from '../notifications.js'
import { durtuEngeli } from '../status.js'
import { loadKisiler } from '../people.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

function sup(o: { port?: number; profil?: string; logDir?: string } = {}) {
  const ayarlar = { ...AYAR, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  const mcp = o.port !== undefined ? { profil: { ad: o.profil ?? 'yerel', komut: 'node', argumanlar: [], env: { STATUS_PORT: String(o.port) } } } : null
  return new Supervisor({ ayarlar, mcp, logDir: o.logDir ?? tmp('mcai-p7-'), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0 })
}
const satirlar = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))

test('P7 MCMATE_REAL_SERVER_PERMIT yalnız gercek profilinde MCP ortamına geçer; diğerlerinde boşaltılır', () => {
  // G31: both names are written with the same value for one release; outside gercek both are blanked.
  const both = (env: Record<string, string>) => [env.MCMATE_REAL_SERVER_PERMIT, env.MCAI_GERCEK_IZIN]
  assert.deepEqual(both(mcpEnv({ A: '1' }, undefined, undefined, 'gercek')), [GERCEK_IZIN_FILE, GERCEK_IZIN_FILE])
  assert.deepEqual(both(mcpEnv({ MCMATE_REAL_SERVER_PERMIT: '1' }, undefined, undefined, 'yerel')), ['', ''], 'profil dosyasına yazılmış olsa bile')
  assert.deepEqual(both(mcpEnv({ MCAI_GERCEK_IZIN: '1' }, undefined, undefined, 'yerel')), ['', ''], 'G31: eski adla profilde yazılmış olsa bile')
  assert.deepEqual(both(mcpEnv({}, undefined, undefined, 'yerel-strict')), ['', ''])
  assert.deepEqual(both(mcpEnv({})), ['', ''], 'profil adı yoksa kapalı')
  const s = buildMcpServers({ ayarlar: AYAR, mcp: { profil: { ad: 'gercek', komut: 'node', argumanlar: [], env: {} } } }, { type: 'sdk' } as any, 'k') as any
  assert.equal(s.minecraft.env.MCMATE_REAL_SERVER_PERMIT, GERCEK_IZIN_FILE)
  assert.equal(s.minecraft.env.MCMATE_CANCEL_KEY, 'k')
  assert.equal(s.minecraft.env.MCAI_IPTAL_ANAHTARI, 'k')
  const y = buildMcpServers({ ayarlar: AYAR, mcp: { profil: { ad: 'yerel', komut: 'node', argumanlar: [], env: {} } } }, { type: 'sdk' } as any) as any
  assert.deepEqual(both(y.minecraft.env), ['', ''])
})

// Görev 20 C22c/A2(4): politika tek: oyun içi fısıltı/anma (UUID doğrulanmış olsa bile) izin/eşya penceresi AÇMAZ
// (çevrimdışı sunucuda ad taklidi; bot/CLAUDE.md ve ret mesajı da böyle diyor). Görev 31: eski davranış bayrağı
// MCMATE_GAME_GRANT_WINDOW kaldırıldı; tanımlı olsa da oyun içi hiçbir mesaj (doğrulanmış olsa bile) pencere açmaz.
test('P7 oyun içi fısıltı/anma izin penceresi açmaz; MCMATE_GAME_GRANT_WINDOW=1 tanımlı olsa da açmaz (Görev 31: kaldırıldı)', async () => {
  clearHumanRequests()
  const s = sup()
  setRoleCheck(null) // identity-window semantics only; the role table (grantAccess owner-only) is in access.test.ts
  const grant = (by: string) => decide('mcp__minecraft__grant_permission', { kind: 'container', x: 1, y: 2, z: 3, grantedBy: by }).behavior
  // Pencere aktif tura bağlı (A2(3)): her olay yeni turda modele verilir.
  const oyun = (user: string, data: Record<string, unknown>, kind = 'whisper', text = 'izin ver') => {
    ;(s as any).state = 'idle'
    s.pushEvent(parseEvent({ source: 'game', kind, user, text, data }))
    while (s.queue.size) s.modeleVerildi(s.queue.shift()!)
  }
  oyun('Alice', { identityVerified: true }, 'mentioned_in_chat')
  assert.equal(grant('Alice'), 'deny', 'yeni politika: doğrulanmış anma da açmaz')
  oyun('Bob', { identityVerified: true })
  assert.equal(grant('Bob'), 'deny', 'yeni politika: doğrulanmış fısıltı da açmaz')
  process.env.MCMATE_GAME_GRANT_WINDOW = '1'
  try {
    oyun('Bob', { identityVerified: false, friend: true }, 'whisper', 'sandığı aç')
    assert.equal(grant('Bob'), 'deny')
    oyun('Bob', { friend: true }, 'whisper', 'kapıyı aç') // alan yok: eski MCP
    assert.equal(grant('Bob'), 'deny')
    oyun('Bob', { identityVerified: 'true' }, 'whisper', 'fırını aç') // yalnız boolean true
    assert.equal(grant('Bob'), 'deny')
    oyun('Yabanci', { identityVerified: true })
    assert.equal(grant('Yabanci'), 'deny', 'kisiler.json arkadaşı değil')
    oyun('Alice', { identityVerified: true }, 'mentioned_in_chat', 'izin ver lütfen')
    assert.equal(grant('Alice'), 'deny', 'kaldırılan bayrak yok sayılır')
    oyun('Bob', { identityVerified: true }, 'whisper', 'izin ver lütfen')
    assert.equal(grant('Bob'), 'deny', 'kaldırılan bayrak yok sayılır')
  } finally {
    delete process.env.MCMATE_GAME_GRANT_WINDOW
  }
  clearHumanRequests()
  await s.stop()
})

test('P7 run_skill: give_item ve discard_junk force yalnız 5 dk içindeki doğrulanmış istekle (iç içe params, steps dahil)', () => {
  clearHumanRequests()
  const run = (input: unknown) => decide('mcp__minecraft__run_skill', input).behavior
  assert.equal(run({ skillId: 'social.give_item', params: { username: 'Bob', item: 'bread', count: 2, requestedBy: 'Bob' } }), 'deny')
  assert.equal(run({ skillId: 'storage.discard_junk', params: { force: true, requestedBy: 'Bob' } }), 'deny')
  assert.equal(run({ skillId: 'storage.discard_junk', params: {} }), 'allow', 'force olmadan serbest')
  assert.equal(run({ skillId: 'resource.branch_mine', params: {} }), 'allow')
  noteHumanRequest('Bob')
  assert.equal(run({ skillId: 'social.give_item', params: { username: 'Bob', item: 'bread', requestedBy: 'bob' } }), 'allow')
  assert.equal(run({ skillId: 'give_item', params: { username: 'Alice', item: 'bread', requestedBy: 'Alice' } }), 'deny', 'başka arkadaş adına değil')
  assert.equal(run({ skillId: 'social.give_item', params: { params: { item: 'bread', requestedBy: 'Alice' } } }), 'deny', 'iç içe params')
  assert.equal(run({ steps: [{ skillId: 'navigation.travel', params: {} }, { skillId: 'storage.discard_junk', params: { force: true } }] }), 'deny', 'steps')
  assert.equal(run({ steps: [{ skillId: 'storage.discard_junk', params: { force: true, requestedBy: 'Bob' } }] }), 'allow')
  noteHumanRequest('Alice', Date.now() - 6 * 60_000)
  assert.equal(run({ skillId: 'social.give_item', params: { item: 'bread', requestedBy: 'Alice' } }), 'deny', '5 dk geçti')
  clearHumanRequests()
})

test('P7 /health: profil, mcp_durdu:<stopped_*>, süre sınırı', async () => {
  const s = sup({ port: 9, profil: 'yerel-strict' })
  s.mcpDurum = async () => ({ connected: false, activity: null, connectionState: 'stopped_real_server_locked' })
  await s.durumYokla()
  s.sureBitis = Date.now() + 60_000
  const h = s.health() as any
  assert.equal(h.profil, 'yerel-strict')
  assert.ok(h.sorunlar.includes('mcp_durdu:stopped_real_server_locked'))
  assert.ok(h.sureBitisSn > 50 && h.sureBitisSn <= 60)
  assert.equal(durtuEngeli(s.sonMcpDurum!.d, true), 'baglanti_durduruldu', 'yeni stopped_* durumunda dürtü yok')
  for (const st of ['stopped_patches_missing', 'stopped_idle', 'stopped_throttled', 'stopped_config'])
    assert.equal(durtuEngeli({ connected: false, activity: null, connectionState: st }, true), 'baglanti_durduruldu', st)
  await s.stop()
  assert.equal((sup().health() as any).profil, 'yok')
})

test('P7 iş bitti: iki ayrı iş 30 sn içinde ikisi de iletilir; itme + yoklama tek uyandırma ve tek is_sonuc', async () => {
  const r = new BildirimYonlendirici(VARSAYILAN_TABLO, new Set())
  const is = (jobId: string) => parseEvent({ source: 'game', kind: 'job_done', user: 'Botley', text: 'İş bitti', data: { jobId } })
  assert.equal(r.yonlendir(is('job-a')).karar, 'yonlendir')
  assert.equal(r.yonlendir(is('job-b')).karar, 'yonlendir')
  assert.equal(r.yonlendir(is('job-b')).karar, 'bastirildi')

  const dir = tmp('mcai-p7-is-')
  const s = sup({ port: 9, logDir: dir })
  const t0 = Date.now()
  // Model işi başlattı, turu bitirdi; yoklama işi görür.
  s.isTakip({ connected: true, activity: 'job:navigation.travel', connectionState: 'connected' }, t0)
  // MCP itmesi önce gelir: modele gider, is_sonuc yazılır.
  s.pushEvent(parseEvent({ source: 'game', kind: 'job_done', user: 'Botley', text: 'İş bitti: navigation.travel', data: { jobId: 'job-x', skillId: 'navigation.travel', ok: true, code: 'OK', seconds: 42 } }))
  assert.equal(s.queue.size, 1)
  // Yoklama 5 sn sonra bitişi görür: ikinci uyandırma yok, ikinci is_sonuc yok (aynı jobId).
  const uyandi = s.isTakip({ connected: true, activity: 'idle', connectionState: 'connected', lastJob: { id: 'job-x', skillId: 'navigation.travel', ok: true, code: 'OK', endedAt: t0 + 4000, state: 'done' } }, t0 + 5000)
  assert.equal(uyandi, false)
  assert.equal(s.queue.size, 1)
  // Tersi: yoklama önce uyandırır, sonra gelen itme modele gitmez.
  s.queue.shift()
  s.isTakip({ connected: true, activity: 'job:resource.branch_mine', connectionState: 'connected' }, t0 + 20_000)
  const uyandi2 = s.isTakip({ connected: true, activity: 'idle', connectionState: 'connected', lastJob: { id: 'job-y', skillId: 'resource.branch_mine', ok: false, code: 'TOOL_RESERVE', endedAt: t0 + 30_000, state: 'failed' } }, t0 + 40_000)
  assert.equal(uyandi2, true)
  assert.match(formatEvent(s.queue.shift()!), /İş bitti: resource\.branch_mine .*BAŞARISIZ TOOL_RESERVE/)
  s.pushEvent(parseEvent({ source: 'game', kind: 'job_failed', user: 'Botley', text: 'İş bitti', data: { jobId: 'job-y', ok: false, code: 'TOOL_RESERVE' } }))
  assert.equal(s.queue.size, 0, 'yoklama zaten uyandırdı')
  // İptal edilen iş sonuç sayılmaz.
  s.isTakip({ connected: true, activity: 'job:navigation.travel', connectionState: 'connected' }, t0 + 60_000)
  s.isTakip({ connected: true, activity: 'idle', connectionState: 'connected', lastJob: { id: 'job-z', skillId: 'navigation.travel', ok: false, code: 'OK', endedAt: t0 + 61_000, state: 'cancelled' } }, t0 + 62_000)
  await s.stop()
  const sonuc = satirlar(dir).filter((o) => o.t === 'is_sonuc')
  assert.deepEqual(
    sonuc.map((o) => [o.jobId, o.ok, o.code, o.kaynak]),
    [
      ['job-x', true, 'OK', 'mcp'],
      ['job-y', false, 'TOOL_RESERVE', 'yoklama'],
    ],
  )
})

test('P7 bot name: local profile from the profile, real profile from the name file; single root', () => {
  assert.equal(profilBotAdi({ ad: 'yerel', env: { MINECRAFT_USERNAME: 'McaiTest' } }, 'bilinmiyor'), 'McaiTest')
  assert.equal(profilBotAdi({ ad: 'gercek', env: { MINECRAFT_USERNAME: 'mcai-bot' } }, 'GercekAd'), 'GercekAd')
  assert.equal(profilBotAdi({ ad: 'yerel', env: { MINECRAFT_USERNAME: 'OwnerMc' } }, 'bilinmiyor'), 'bilinmiyor', 'yasak hesap adı kullanılmaz')
  assert.equal(profilBotAdi({ ad: 'yerel', env: {} }, 'X1y'), 'X1y')
  assert.equal(profilBotAdi(null, 'X1y'), 'X1y')
  // Platform-absolute roots: 'D:kur' style drive-relative paths depend on the per-drive cwd of the CI shell.
  const kur = path.resolve('/kur')
  assert.equal(kokBul({}, path.join(kur, 'supervisor', 'dist', 'config.js')), kur)
  assert.equal(kokBul({ MCAI_KOK: path.resolve('/mc') }), path.resolve('/mc'))
  assert.ok(fs.existsSync(path.join(MC_AI_ROOT, 'bot', 'CLAUDE.md')), 'gerçek kök bulundu')
})

test('P7 ses öneki: [ses·pencere]; kaynak/neden yalnız bilinen değerler ve Discord olaylarında', () => {
  const p = parseEvent({ source: 'discord_voice', text: 'şuraya bak', kaynak: 'stt', neden: 'pencere' })
  assert.equal(p.neden, 'pencere')
  assert.equal(p.kaynak, 'stt')
  assert.match(formatEvent({ ...p, user: 'Bob' }), /^\[ses·pencere\] Bob: şuraya bak/)
  assert.match(formatEvent(parseEvent({ source: 'discord_voice', text: 'botley gel', neden: 'uyandirma' })), /^\[ses\] /)
  assert.equal(parseEvent({ source: 'discord_voice', text: 'x', neden: 'sahte', kaynak: 'baska' }).neden, undefined)
  assert.equal(parseEvent({ source: 'game', text: 'x', neden: 'pencere' }).neden, undefined)
  const misafir = { ...parseEvent({ source: 'discord_voice', text: 'selam', displayName: 'Ali', neden: 'pencere' }), dogrulandi: false }
  assert.match(formatEvent(misafir), /^\[ses·pencere\] misafir \(Ali\): selam/)
})

test('P7 --sure-dk geçersizse süpervizör hiçbir şey başlatmadan çıkış 2', () => {
  const giris = path.join(MC_AI_ROOT, 'supervisor', 'dist', 'index.js')
  for (const v of ['0', '2000', 'abc']) {
    const r = spawnSync(process.execPath, [giris, '--mcpsiz', '--sure-dk', v], { encoding: 'utf8', timeout: 20_000, input: '' })
    assert.equal(r.status, 2, `${v}: ${r.stderr}`)
    assert.match(r.stderr, /--sure-dk/)
  }
})

// ---- Uçtan uca (sunucusuz): gerçek MCP süreci + süpervizör ----
// Private layout: minecraft-agent-mcp/; open-source layout: packages/mcp/.
// Release fix 26 (C35): with MCMATE_TEST_REQUIRE_BUILD=1 a missing MCP build fails the test instead of skipping it.
const MCP_GIRDI = buildInput('compiled MCP server (dist/mcp-server.js)', mcpFile(path.join('dist', 'mcp-server.js')))
const MCP_GIRIS = MCP_GIRDI.file ?? ''

function bosPort(): Promise<number> {
  return new Promise((r) => {
    const s = net.createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as net.AddressInfo).port
      s.close(() => r(p))
    })
  })
}
/** Her bağlantıyı hemen düşüren tutulan port: oyun sunucusu yok, port başka sürece de geçmez. */
function dusurenPort(): Promise<{ port: number; kapat: () => Promise<void> }> {
  const s = net.createServer((sock) => sock.destroy())
  return new Promise((r) =>
    s.listen(0, '127.0.0.1', () =>
      r({ port: (s.address() as net.AddressInfo).port, kapat: () => new Promise<void>((d) => s.close(() => d())) }),
    ),
  )
}

test(
  'P7 uçtan uca: gerçek MCP sunucusuz → /status bağlı değil (dürtü yok), arkadaşın "dur"u POST /cancel 200, /health',
  { skip: MCP_GIRDI.skip },
  async () => {
    MCP_GIRDI.path()
    const oyun = await dusurenPort()
    const statusPort = await bosPort()
    const dir = tmp('mcai-p7-e2e-')
    const s = sup({ port: statusPort, logDir: dir })
    const env: Record<string, string> = {
      ...(process.env as Record<string, string>),
      ...mcpEnv(
        {
          MINECRAFT_HOST: '127.0.0.1',
          MINECRAFT_PORT: String(oyun.port),
          MINECRAFT_AUTH: 'offline',
          MINECRAFT_USERNAME: 'P7Uctan',
          MINECRAFT_VERSION: '26.3',
          SERVER_PROFILE: 'local',
          STATUS_PORT: String(statusPort),
          AGENT_DB: path.join(dir, 'agent.sqlite'),
          MCMATE_LOG_DIR: path.join(dir, 'mcp-log'),
          EVENT_PUSH_URL: '',
          MCP_RECONNECT_BASE_MS: '600000',
          MCP_REFLEX_SUPERVISOR: '0',
        },
        undefined,
        s.iptalAnahtari,
        'yerel',
      ),
    }
    let mcp: ChildProcess | undefined
    let stderr = ''
    try {
      mcp = spawn(process.execPath, [MCP_GIRIS, '--fast'], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
      mcp.stderr!.on('data', (b) => (stderr += String(b)))
      // Durum ucu girişi beklemeden açılır (A05-1a).
      let d = null
      for (let i = 0; i < 100 && !d; i++) {
        d = await s.durumYokla()
        if (!d) await sleep(100)
      }
      assert.ok(d, `durum ucu açılmadı: ${stderr.slice(-400)}`)
      assert.equal(d!.connected, false)
      assert.equal(durtuEngeli(d, true), d!.connectionState?.startsWith('stopped') ? 'baglanti_durduruldu' : 'bagli_degil')
      const h = s.health() as any
      assert.equal(h.mcp.connected, false)
      assert.equal(h.profil, 'yerel')
      // Doğrulanmış Discord arkadaşı "Botley dur" der: model yok, MCP'ye anahtarlı POST /cancel.
      const id = loadKisiler().find((k) => k.arkadas !== false && k.discordId)?.discordId
      assert.ok(id, 'kisiler.json discordId')
      s.gate.blockFor(60_000, 'kota') // kapı kapalıyken bile
      s.pushEvent(parseEvent({ source: 'discord_voice', discordId: id!, text: 'Botley dur' }))
      let iptal: any
      for (let i = 0; i < 40 && !iptal; i++) {
        await sleep(50)
        iptal = satirlar(dir).find((o) => o.t === 'modelsiz_iptal')
      }
      assert.ok(iptal, 'modelsiz_iptal satırı')
      assert.equal(iptal.ok, true, JSON.stringify(iptal))
      assert.equal(iptal.durum, 200, 'P1 raporunda 404 dönüyordu')
      for (let i = 0; i < 40 && !/\[status\] \/cancel/.test(stderr); i++) await sleep(50)
      assert.match(stderr, /\[status\] \/cancel: job=- action=/)
    } finally {
      mcp?.stdin?.end()
      mcp?.kill()
      await new Promise((r) => (mcp && mcp.exitCode === null ? mcp.once('exit', r) : r(null)))
      await s.stop()
      await oyun.kapat()
    }
  },
)

test("P7 yerler.md: P2b'nin kendiliğinden yazdığı yerler (base üs/yatak, poi masa/fırın/sığınak, chest) dışa aktarılır", async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { yerlerDisaAktar } = await import('../places.js')
  const dir = tmp('mcai-p7-yer-')
  const db = new DatabaseSync(path.join(dir, 'agent.sqlite'))
  db.exec('CREATE TABLE locations (id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL, dimension TEXT NOT NULL, x INTEGER NOT NULL, y INTEGER NOT NULL, z INTEGER NOT NULL, owner TEXT, note TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)')
  const ekle = db.prepare('INSERT INTO locations VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, 0, 0)')
  ekle.run('1', 'üs', 'base', 'overworld', 10, 64, 10, 'oto: building.build_house')
  ekle.run('2', 'yatak', 'base', 'overworld', 11, 64, 10, 'oto: survival.place_bed')
  ekle.run('3', 'masa', 'poi', 'overworld', 12, 64, 10, 'oto: crafting.craft keepTable')
  ekle.run('4', 'fırın', 'poi', 'overworld', 13, 64, 10, 'oto: processing.smelt')
  ekle.run('5', 'sığınak', 'poi', 'overworld', 14, 60, 10, 'oto: survival.build_emergency_shelter')
  ekle.run('6', 'sandık 15,64,10', 'chest', 'overworld', 15, 64, 10, 'oto: storage.deposit')
  db.close()
  const hedef = path.join(dir, 'yerler-yerel.md')
  const r = yerlerDisaAktar({ dbYolu: path.join(dir, 'agent.sqlite'), hedef, profil: 'yerel' })
  assert.deepEqual(r, { durum: 'yazildi', sayi: 6 })
  const md = fs.readFileSync(hedef, 'utf8')
  for (const s of ['## Üsler', '| yatak |', '## Diğer yerler', '| masa |', '| fırın |', '| sığınak |', '## Sandıklar / depolar', '| sandık 15,64,10 |', 'oto: survival.place_bed'])
    assert.ok(md.includes(s), s)
})
