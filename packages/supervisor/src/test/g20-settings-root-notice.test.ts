// Görev 20 (W4, devam): bot name file follows the install root (A1), the policy gate answers a human request
// without the model, the advisor USD veto reaches the real Supervisor, and the old-behaviour switches.
// Fake people only; temp folders; no network (the voice bridge URL is a closed port).
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { kokBul, kurulumKokuBul, loadAyarlar, oyunAdiDosyasi, readBotName, settingsToAyarlar, type Ayarlar } from '../config.js'
import { Supervisor, buildMcpServers, type SupervisorConfig } from '../supervisor.js'
import { DISCORD_SERVER } from '../discord-mcp.js'
import { parseSettings } from '../settings/schema.js'
import { TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import { parseEvent } from '../event-queue.js'
import { RuntimePolicy, attachRuntimePolicy } from '../runtime-policy.js'
import { settingsMcpEnv } from '../settings/runtime.js'

const tmp = (p = 'mcmate-g20w4b-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const mk = (root: string, rel: string, body = '{}') => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), body)
}
const lines = (dir: string) =>
  fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.jsonl') && f.startsWith('supervisor-'))
    .flatMap((f) => fs.readFileSync(path.join(dir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>))

function sup(logDir: string): Supervisor {
  const a = loadAyarlar()
  const ayarlar = {
    ...a,
    sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 300 },
    otonom: { acik: false, boslukSn: 20, hedefler: [] },
    danisman: { ...(a.danisman ?? {}), acik: true, saatlikEnCok: 6, aralikSn: 120 },
  } as Ayarlar
  const cfg: SupervisorConfig = { ayarlar, mcp: null, logDir, syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, hizliIsPencereMs: 0 }
  return new Supervisor(cfg)
}

test('A1: the bot name file is read from the install root (ms-login writes there); legacy packages/gizli still read', () => {
  const root = tmp()
  mk(root, 'packages/supervisor/package.json')
  const elsewhere = path.join(tmp(), 'a', 'b', 'config.js')
  assert.equal(kurulumKokuBul({ MCMATE_ROOT: root }, elsewhere), root)
  const pkg = kokBul({ MCMATE_ROOT: root }, elsewhere)
  assert.equal(pkg, path.join(root, 'packages'))
  // Release fix 26: an open-source install with no name file yet points at the file `mcmate login` writes.
  assert.equal(oyunAdiDosyasi(root, pkg, fs.existsSync, {}), path.join(root, 'data', 'minecraft-name.txt'), 'nothing yet → the login file')
  assert.equal(oyunAdiDosyasi(root, pkg, fs.existsSync, { MCMATE_NAME_FILE_LEGACY: '1' }), path.join(root, 'gizli', 'oyun-adi.txt'), 'old order: install root path')
  mk(pkg, 'gizli/oyun-adi.txt', 'OldBot\n')
  assert.equal(oyunAdiDosyasi(root, pkg, fs.existsSync, {}), path.join(pkg, 'gizli', 'oyun-adi.txt'), 'legacy open-source place read for one release')
  mk(root, 'gizli/oyun-adi.txt', 'NewBot\n')
  assert.equal(readBotName(oyunAdiDosyasi(root, pkg, fs.existsSync, {})), 'NewBot')
})

test('policy gate (play hours / day budget): a human request gets one model-free reply; the event stays queued', async () => {
  const dir = tmp()
  const s = sup(dir)
  s.gate.blockFor(60_000, 'oyun saati')
  const e = parseEvent({ source: 'discord_voice', text: 'gel buraya' })
  ;(s as any).kotaDoluysaBildir(e)
  ;(s as any).kotaDoluysaBildir(e) // second within 10 min: silent
  await s.stop()
  const n = lines(dir).filter((l) => l.t === 'calisma_siniri_bildirimi')
  assert.equal(n.length, 1)
  assert.equal(n[0]!.neden, 'oyun saati')
  assert.equal(lines(dir).filter((l) => l.t === 'kota_doldu_bildirimi').length, 0)
})

test('advisor.maxUsdPerHour on the real Supervisor: the veto sits in front of the advisor gate; transcript filter on its log', async () => {
  const dir = tmp()
  const s = sup(dir)
  attachRuntimePolicy(s, new RuntimePolicy({ advisorUsdPerHour: 0.05, onLimit: 'pause', persistTranscripts: false, logLevel: 'normal' }), { onStop: () => {} })()
  const engel = () => (s.danisman as unknown as { o: { engel: () => string | null } }).o.engel()
  assert.equal(engel(), null)
  s.write({ t: 'danisma', ok: true, usd: 0.06 })
  assert.match(String(engel()), /^advisor_usd/)
  s.write({ t: 'metin', text: 'model text' })
  await s.stop()
  const m = lines(dir).find((l) => l.t === 'metin')
  assert.deepEqual(m && { text: m.text, textLen: m.textLen }, { text: undefined, textLen: 10 })
})

test('MCMATE_SAFE_ZONES=0 (old behaviour): safe zones are not passed to the MCP', () => {
  const cfg = { safeZones: [{ x: 1, y: 2, z: 3, radius: 4 }] }
  assert.equal(settingsMcpEnv(cfg, 'standalone', {}).PROTECTED_CENTERS, '1,2,3,4')
  assert.equal(settingsMcpEnv(cfg, 'standalone', { MCMATE_SAFE_ZONES: '0' }).PROTECTED_CENTERS, undefined)
})

test('channels.discord.mcpTools decides the Discord MCP server (standalone); unset keeps bot/ayarlar.json', () => {
  const dir = tmp()
  const profil = { ad: 'yerel', komut: 'node', argumanlar: ['x.js'], env: {} }
  const servers = (mcpTools?: boolean) => {
    const s = parseSettings({ ...TEST_SETTINGS_INPUT, channels: { ...(TEST_SETTINGS_INPUT as any).channels, discord: { ...((TEST_SETTINGS_INPUT as any).channels?.discord ?? {}), ...(mcpTools === undefined ? {} : { mcpTools }) } } }, 'test')
    return Object.keys(buildMcpServers({ ayarlar: settingsToAyarlar(s), mcp: { profil }, botDir: dir } as SupervisorConfig, { type: 'sdk', name: 'bot', instance: {} } as any))
  }
  assert.ok(servers(true).includes(DISCORD_SERVER))
  assert.ok(!servers(false).includes(DISCORD_SERVER))
  assert.ok(!servers(undefined).includes(DISCORD_SERVER), 'no bot/ayarlar.json discordMcp → off (old default)')
})
