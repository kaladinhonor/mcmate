import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveNotePath, notesRead, notesEdit, notesCreate, notesContext, NotYoluHatasi } from '../notes.js'
import { EventQueue, parseEvent, toUserMessage, eventStream, EventValidationError } from '../event-queue.js'
import { selectProfile, ProfilHatasi, type McpProfilDosyasi } from '../config.js'
import { decide, isToolAllowed, allowedToolList, DISALLOWED_TOOLS } from '../permissions.js'
import { buildChildEnv } from '../env.js'
import { Gate } from '../gate.js'
import { buildOptions } from '../supervisor.js'
import { startEventApi } from '../http-api.js'
import { sayViaBridge } from '../bot-tools.js'

function tmpRoot() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'mcai-notes-'))
  const root = path.join(base, 'bot')
  fs.mkdirSync(root)
  fs.writeFileSync(path.join(root, 'kisiler.md'), '# Kişiler\n\n## BOB (Bobby)\n- Beyan: elmas lazım\n')
  fs.writeFileSync(path.join(base, 'Kurallar.md'), 'gelistirici kurali')
  fs.mkdirSync(path.join(base, 'disari'))
  fs.writeFileSync(path.join(base, 'disari', 'gizli.md'), 'GIZLI')
  return { base, root, o: { root, maxBytes: 2048 } }
}

// ---- Yol kısıtı ----
test('yol: geçerli göreli yollar kabul', () => {
  const { root } = tmpRoot()
  assert.equal(resolveNotePath(root, 'kisiler.md'), path.join(root, 'kisiler.md'))
  assert.equal(resolveNotePath(root, 'projects/mc-ai/bot/kisiler.md'), path.join(root, 'kisiler.md'))
  assert.equal(resolveNotePath(root, 'alt/yeni.md'), path.join(root, 'alt', 'yeni.md'))
})

test('yol: kaçış, mutlak, sürücü, ADS, gizli, uzantı, ayrılmış ad reddedilir', () => {
  const { root } = tmpRoot()
  const bad = [
    '../Kurallar.md', '..\\Kurallar.md', 'alt/../../Kurallar.md', '/etc/x.md', 'C:/mcmate/gizli/x.md',
    'C:\\mcmate\\gizli\\discord.env', 'c:kisiler.md', 'kisiler.md:akis', '.gizli.md', 'alt/.git/x.md',
    'notlar.txt', 'kisiler', 'CON.md', 'nul.md', 'kisiler.md.', '', '   ', '~/x.md', '\\\\sunucu\\pay\\x.md',
    './kisiler.md', 'a//b.md', 'x\u0000.md',
  ]
  for (const b of bad) assert.throws(() => resolveNotePath(root, b), NotYoluHatasi, `kabul edilmemeliydi: ${JSON.stringify(b)}`)
  assert.throws(() => resolveNotePath(root, 123 as unknown), NotYoluHatasi)
})

test('yol: symlink/junction üzerinden kaçış reddedilir', () => {
  const { base, root } = tmpRoot()
  const link = path.join(root, 'baglanti')
  fs.symlinkSync(path.join(base, 'disari'), link, 'junction')
  assert.throws(() => resolveNotePath(root, 'baglanti/gizli.md'), NotYoluHatasi)
  assert.throws(() => notesRead({ root, maxBytes: 2048 }, 'baglanti/gizli.md'), NotYoluHatasi)
})

test('not araçları: oku, tekil düzenle, oluştur (üzerine yazmaz), boyut sınırı', () => {
  const { o, base } = tmpRoot()
  const r = notesRead(o, 'kisiler.md')
  assert.match(r.content, /elmas/)
  assert.equal(r.sha256.length, 64)
  const e = notesEdit(o, 'kisiler.md', '- Beyan: elmas lazım', '- Beyan: elmas lazım\n- Beyan: sandığıma dokunma')
  assert.equal(e.status, 'written')
  assert.match(notesRead(o, 'kisiler.md').content, /sandığıma dokunma/)
  assert.throws(() => notesEdit(o, 'kisiler.md', 'yok-boyle-metin', 'x'), NotYoluHatasi)
  assert.throws(() => notesEdit(o, 'kisiler.md', '- Beyan', 'x'), /birden çok/)
  assert.throws(() => notesEdit(o, 'yok.md', 'a', 'b'), NotYoluHatasi)
  assert.equal(notesCreate(o, 'olaylar.md', '# Olaylar\n').status, 'created')
  assert.throws(() => notesCreate(o, 'olaylar.md', 'ezme'), /zaten var/)
  assert.throws(() => notesCreate(o, 'buyuk.md', 'x'.repeat(5000)), /boyut/)
  assert.throws(() => notesEdit(o, 'olaylar.md', '# Olaylar', 'y'.repeat(5000)), /boyut/)
  assert.throws(() => notesCreate(o, 'a/b/c/d.md', 'x'), NotYoluHatasi)
  // kök dışı dosya değişmedi
  assert.equal(fs.readFileSync(path.join(base, 'Kurallar.md'), 'utf8'), 'gelistirici kurali')
})

test('notes_context: yalnız kök altında arar, Türkçe harf katlama', () => {
  const { o } = tmpRoot()
  const r = notesContext(o, 'SAİD elmas')
  assert.ok(r.results.length >= 1)
  assert.ok(r.results.every((x) => !x.path.includes('..')))
  assert.ok(!JSON.stringify(r).includes('GIZLI'))
  assert.ok(!JSON.stringify(r).includes('gelistirici'))
})

// ---- Olay kuyruğu ----
test('olay: varsayılan öncelikler ve doğrulama', () => {
  assert.equal(parseEvent({ source: 'discord_voice', text: 'bot gel' }).priority, 'now')
  assert.equal(parseEvent({ source: 'game', text: 'saldırı' }).priority, 'next')
  assert.equal(parseEvent({ source: 'discord_text', text: 'x' }).priority, 'next')
  const s = parseEvent({ source: 'system', text: 'durum' })
  assert.equal(s.priority, 'later')
  assert.equal(s.shouldQuery, false)
  // yalnız ses 'now' kullanabilir
  assert.equal(parseEvent({ source: 'game', text: 'x', priority: 'now' }).priority, 'next')
  assert.throws(() => parseEvent({ source: 'web', text: 'x' }), EventValidationError)
  assert.throws(() => parseEvent({ source: 'game', text: '  ' }), EventValidationError)
  assert.throws(() => parseEvent({ source: 'game', text: 'x', priority: 'hemen' }), EventValidationError)
  assert.equal(parseEvent({ source: 'game', text: '§cKırmızı\u202e' }).text, 'Kırmızı')
  assert.equal(parseEvent({ source: 'game', text: 'x'.repeat(2000) }).text.length, 600)
})

test('olay: kuyruk öncelik sırası now > next > later, eşitlikte eski önce', () => {
  const q = new EventQueue(10)
  let t = 1000
  const mk = (source: any, text: string, priority?: string) => parseEvent({ source, text, priority }, t++)
  q.push(mk('system', 'durum1'))
  q.push(mk('game', 'sohbet1'))
  q.push(mk('discord_voice', 'ses1'))
  q.push(mk('game', 'sohbet2'))
  q.push(mk('discord_voice', 'ses2'))
  const order = [q.shift(), q.shift(), q.shift(), q.shift(), q.shift()].map((e) => e!.text)
  assert.deepEqual(order, ['ses1', 'ses2', 'sohbet1', 'sohbet2', 'durum1'])
  assert.equal(q.shift(), undefined)
})

test('olay: kuyruk dolunca önce later, sonra next düşer; now düşmez; tekrar birleşir', () => {
  const q = new EventQueue(3)
  let t = 0
  const mk = (source: any, text: string) => parseEvent({ source, text }, (t += 10))
  q.push(mk('system', 'L1'))
  q.push(mk('game', 'N1'))
  q.push(mk('game', 'N2'))
  const r = q.push(mk('discord_voice', 'V1'))
  assert.equal(r.accepted, true)
  assert.ok(r.dropped)
  q.push(mk('discord_voice', 'V2'))
  q.push(mk('discord_voice', 'V3'))
  const r2 = q.push(mk('discord_voice', 'V4')) // hepsi now: yine de kabul (now düşmez)
  assert.equal(r2.accepted, true)
  const texts: string[] = []
  for (let e = q.shift(); e; e = q.shift()) texts.push(e.text)
  assert.ok(texts.includes('V1') && texts.includes('V4'))
  assert.ok(!texts.includes('L1'))
  const q2 = new EventQueue(5)
  q2.push(parseEvent({ source: 'game', text: 'aynı', user: 'a' }, 100))
  assert.equal(q2.push(parseEvent({ source: 'game', text: 'aynı', user: 'a' }, 2000)).merged, true)
  assert.equal(q2.size, 1)
})

test('olay: SDK mesajına çevrim (priority/origin/shouldQuery)', () => {
  const v = toUserMessage(parseEvent({ source: 'discord_voice', user: 'Bobby', text: 'bot buraya gel' }))
  assert.equal(v.priority, 'now')
  assert.deepEqual(v.origin, { kind: 'human' })
  assert.match(String(v.message.content), /^\[ses\] Bobby: bot buraya gel \(saat \d\d:\d\d\)$/)
  const g = toUserMessage(parseEvent({ source: 'game', user: 'X', text: 'vurdu' }))
  assert.equal(g.priority, 'next')
  assert.equal(g.origin, undefined)
  const s = toUserMessage(parseEvent({ source: 'system', text: 'gece oldu' }))
  assert.equal(s.shouldQuery, false)
})

test('olay: akış kapı kapalıyken bekler, açılınca öncelik sırasıyla verir', async () => {
  const q = new EventQueue(10)
  let open = false
  let release!: () => void
  const gateP = new Promise<void>((r) => (release = r))
  const gate = async () => {
    if (!open) await gateP
  }
  const it = eventStream(q, gate)
  q.push(parseEvent({ source: 'game', text: 'oyun' }, 1))
  const first = it.next()
  q.push(parseEvent({ source: 'discord_voice', text: 'ses' }, 2))
  open = true
  release()
  const a = await first
  // ilk next() kapıdan önce bekliyordu; kapı açıldığında kuyrukta ikisi var → 'now' önce
  assert.match((a.value as any).message.content, /^\[ses\] ses \(saat \d\d:\d\d\)$/)
  const b = await it.next()
  assert.match((b.value as any).message.content, /^\[oyun\] oyun \(saat \d\d:\d\d\)$/)
  q.close()
  assert.equal((await it.next()).done, true)
})

// ---- Profil seçimi / gercek kilidi ----
const PROF: McpProfilDosyasi = {
  varsayilan: 'yerel',
  komut: 'node',
  argumanlar: ['C:/mcmate/minecraft-agent-mcp/dist/mcp-server.js', '--fast'],
  profiller: {
    yerel: { MINECRAFT_HOST: '127.0.0.1', SERVER_PROFILE: 'local' },
    gercek: { MINECRAFT_HOST: 'play.example.net', SERVER_PROFILE: 'public_strict' },
  },
}

test('profil: varsayılan yerel', () => {
  const p = selectProfile(PROF, { gercek: false, exists: () => true })
  assert.equal(p.ad, 'yerel')
  assert.equal(p.env.MINECRAFT_HOST, '127.0.0.1')
  assert.deepEqual(p.argumanlar.slice(-1), ['--fast'])
})

test('profil: gercek bayraksız seçilemez (dosyada varsayılan gercek olsa bile)', () => {
  assert.throws(() => selectProfile({ ...PROF, varsayilan: 'gercek' }, { gercek: false, exists: () => true }), ProfilHatasi)
})

test('profil: gercek bayrakla ama onay dosyası yoksa reddedilir', () => {
  assert.throws(() => selectProfile(PROF, { gercek: true, exists: () => false }), /onay dosyası/)
})

test('profil: gercek bayrak + onay dosyası ile seçilir', () => {
  const p = selectProfile(PROF, { gercek: true, exists: (f) => f.endsWith('GERCEK-IZIN.txt') })
  assert.equal(p.ad, 'gercek')
  assert.equal(p.env.SERVER_PROFILE, 'public_strict')
})

test('profil: gerçek bot/mcp-profiles.json yerel seçer ve gercek için GERCEK-IZIN.txt şu an yok', async () => {
  const { loadProfile, GERCEK_IZIN_FILE } = await import('../config.js')
  assert.equal(loadProfile(false).ad, 'yerel')
  if (!fs.existsSync(GERCEK_IZIN_FILE)) assert.throws(() => loadProfile(true), ProfilHatasi)
})

// ---- İzin kilidi ----
test('izin: yalnız minecraft MCP ve bot araçları (Agent yok, Görev 7 B\')', () => {
  for (const t of ['mcp__minecraft__quick_status', 'mcp__minecraft__run_skill', 'mcp__bot__say', 'mcp__bot__notes_read', 'mcp__bot__danisman_iste'])
    assert.equal(isToolAllowed(t, {}), true, t)
  for (const t of ['Agent', 'Task']) assert.equal(isToolAllowed(t, {}), false, t)
  for (const t of ['Bash', 'Read', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Glob', 'Grep', 'PowerShell', 'NotebookEdit',
    'mcp__minecraft__', 'mcp__bot__shell', 'mcp__claude_ai_ownerpriv__terminal_exec', 'mcp__minecraftx__a', 'mcp__bot__say2'])
    assert.equal(isToolAllowed(t), false, t)
  for (const t of ['Bash', 'Read', 'Write', 'Edit', 'WebFetch', 'WebSearch', 'Glob', 'Grep'])
    assert.ok(DISALLOWED_TOOLS.includes(t))
  assert.ok(allowedToolList().every((t) => !DISALLOWED_TOOLS.includes(t)))
})

test('izin: gizli klasör yolu girdi içinde geçerse ret; sıradan "gizli" kelimesi serbest', () => {
  assert.equal(decide('mcp__bot__notes_read', { path: 'C:\\mcmate\\gizli\\discord.env' }).behavior, 'deny')
  assert.equal(decide('mcp__bot__notes_read', { path: '../../../mc-ai/gizli/oyun-adi.txt' }).behavior, 'deny')
  assert.equal(decide('mcp__minecraft__run_skill', { params: { file: 'C:/mcmate/gizli/ms-profil' } }).behavior, 'deny')
  assert.equal(decide('mcp__minecraft__run_skill', { skillId: 'social.chat', params: { message: 'gizli geçidi buldum' } }).behavior, 'allow')
  assert.equal(decide('Read', { file_path: 'C:/x.md' }).behavior, 'deny')
})

// ---- Ortam ----
test('ortam: API anahtarı/token alt sürece geçmez, Claude profili ayarlanır', () => {
  const env = buildChildEnv({ PATH: 'p', ANTHROPIC_API_KEY: 'sk-x', anthropic_auth_token: 'y', DISCORD_TOKEN: 'z', HOME: 'C:\\Users\\Baska' })
  assert.equal(env.ANTHROPIC_API_KEY, undefined)
  assert.equal(env.anthropic_auth_token, undefined)
  assert.equal(env.DISCORD_TOKEN, undefined)
  assert.equal(env.HOME, 'C:\\Users\\Public\\test-profile')
  assert.equal(env.USERPROFILE, 'C:\\Users\\Public\\test-profile')
  assert.equal(env.APPDATA, 'C:\\Users\\Public\\test-profile\\AppData\\Roaming')
  assert.equal(env.LOCALAPPDATA, 'C:\\Users\\Public\\test-profile\\AppData\\Local')
  assert.equal(env.PATH, 'p')
})

// ---- SDK seçenekleri ----
test('seçenekler: settingSources boş, özel sistem istemi, araç kilitleri, model', async () => {
  const { loadAyarlar } = await import('../config.js')
  const ayarlar = loadAyarlar()
  const o = buildOptions({ ayarlar, mcp: null }, { botServer: { type: 'sdk', name: 'bot', instance: {} as any }, hooks: {} })
  assert.deepEqual(o.settingSources, [])
  assert.equal(o.model, 'claude-haiku-5-5')
  assert.equal(o.effort, 'medium')
  assert.equal(o.permissionMode, 'default')
  assert.equal(o.strictMcpConfig, true)
  assert.deepEqual(o.tools, process.env.MCMATE_BUILDER === '1' ? ['Agent'] : [])
  assert.ok(typeof o.canUseTool === 'function')
  const { BOT_DIR } = await import('../config.js')
  assert.equal(o.cwd, BOT_DIR)
  const sp = o.systemPrompt as { type: string; prompt: string[] }
  assert.equal(sp.type, 'custom')
  assert.match(sp.prompt[0]!, /Kesin kurallar|Hard rules/)
  assert.doesNotMatch(sp.prompt.join('\n'), /Ikinci beyin|otonom Minecraft arkadaşı/)
  // Görev 7 B': insaatci alt ajanı yok (MCMATE_BUILDER=1 eski davranış); yedek model ayarda yoksa verilmez.
  if (process.env.MCMATE_BUILDER === '1') assert.equal(o.agents?.insaatci?.model, 'claude-sonnet-5-5')
  else assert.equal(o.agents, undefined)
  if (!ayarlar.yedekModel) assert.equal('fallbackModel' in o, false)
  assert.equal(o.env?.ANTHROPIC_API_KEY, undefined)
})

// ---- Kapı ----
test('kapı: üstel bekleme ve başarıda sıfırlama', () => {
  let now = 0
  const g = new Gate(1000, 8000, () => now)
  assert.equal(g.failure('a'), 1000)
  assert.equal(g.failure('a'), 2000)
  assert.equal(g.failure('a'), 4000)
  assert.equal(g.failure('a'), 8000)
  assert.equal(g.failure('a'), 8000)
  assert.equal(g.state().blocked, true)
  now += 9000
  assert.equal(g.state().blocked, false)
  g.success()
  assert.equal(g.failure('a'), 1000)
  now += 2000
  const ms = g.rateLimited(now / 1000 + 60, 'kota')
  assert.ok(ms >= 60000 && ms <= 66000)
})

// ---- HTTP API ve say ----
test('HTTP: /event 202, geçersiz 400, /health', async () => {
  const got: any[] = []
  const srv = await startEventApi('127.0.0.1', 0, {
    onEvent: (e) => (got.push(e), { accepted: true }),
    health: () => ({ ok: true, state: 'idle', model: 'm' }),
  })
  const port = (srv.address() as any).port
  const base = `http://127.0.0.1:${port}`
  const J = { 'content-type': 'application/json' }
  const r1 = await fetch(`${base}/event`, { method: 'POST', headers: J, body: JSON.stringify({ source: 'discord_voice', user: 'Bobby', text: 'bot selam' }) })
  assert.equal(r1.status, 202)
  assert.equal((await r1.json()).ok, true)
  const r2 = await fetch(`${base}/event`, { method: 'POST', headers: J, body: '{bozuk' })
  assert.equal(r2.status, 400)
  const r3 = await fetch(`${base}/event`, { method: 'POST', headers: J, body: JSON.stringify({ source: 'x', text: 'a' }) })
  assert.equal(r3.status, 400)
  const h = await (await fetch(`${base}/health`)).json()
  assert.deepEqual(h, { ok: true, state: 'idle', model: 'm' })
  assert.equal(got.length, 1)
  assert.equal(got[0].priority, 'now')
  srv.close()
})

test('say: köprü kapalıysa hata döner', async () => {
  await assert.rejects(sayViaBridge({ url: 'http://127.0.0.1:9', timeoutMs: 500 }, 'selam', 'voice'), /ulaşılamadı/)
})

test('izin: Agent varsayılan kapalı (insaatci dahil); MCMATE_BUILDER=1 eski: yalnız insaatci; e-posta içeren girdi reddedilir', () => {
  for (const t of ['insaatci', 'general-purpose', 'Explore', undefined]) {
    assert.equal(decide('Agent', { subagent_type: t, prompt: 'ev yap' }, {}).behavior, 'deny', String(t))
    assert.equal(decide('Task', { subagent_type: t, prompt: 'ev yap' }, {}).behavior, 'deny', String(t))
  }
  assert.ok(!allowedToolList({}).includes('Agent'))
  assert.ok(DISALLOWED_TOOLS.includes('Agent') || process.env.MCMATE_BUILDER === '1')
  const eski = { MCMATE_BUILDER: '1' }
  assert.equal(decide('Agent', { subagent_type: 'insaatci', prompt: 'ev yap', description: 'ev' }, eski).behavior, 'allow')
  assert.equal(decide('Task', { subagent_type: 'insaatci', prompt: 'ev yap' }, eski).behavior, 'allow')
  assert.ok(allowedToolList(eski).includes('Agent'))
  for (const t of ['general-purpose', 'Explore', 'claude', 'Plan', 'fork', undefined])
    assert.equal(decide('Agent', { subagent_type: t, prompt: 'x' }, eski).behavior, 'deny', String(t))
  assert.equal(decide('mcp__bot__say', { text: 'e-postam ornek@alan.com', channel: 'voice' }).behavior, 'deny')
  assert.equal(decide('mcp__minecraft__run_skill', { skillId: 'social.chat', params: { message: 'a@b.co' } }).behavior, 'deny')
  assert.equal(decide('mcp__bot__say', { text: 'tamam geliyorum', channel: 'voice' }).behavior, 'allow')
})
