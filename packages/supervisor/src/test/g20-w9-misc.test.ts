// Görev 20 W9: MCP bekçisi (A25(3)), saatlik sayaç kalıcılığı (A37(1b)), notlar (A40(1)(2)), şema (A6, A41(4)).
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { TEST_SETTINGS_INPUT } from './fixtures/settings-fixture.js'
import { McpBekci } from '../mcp-watchdog.js'
import { HourlyStats } from '../gate.js'
import { notesContext, notesCreate } from '../notes.js'
import { parseSettings } from '../settings/schema.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

test('A25(3): MCP bekçisi tek uçuş (asılı SDK sorgusu tekrar başlatılmaz); asılı yeniden bağlanma zaman aşımında kilidi bırakır', async () => {
  let sdkCagri = 0
  const yaz: Record<string, unknown>[] = []
  const b = new McpBekci({ sdkDurum: () => (sdkCagri++, new Promise(() => {})), yenidenBaglan: async () => {}, yaz: (s: Record<string, unknown>) => yaz.push(s), env: {}, sdkZamanAsimiMs: 10_000 } as any, 0)
  const g = { durumUcu: null, sonCevapMs: 0 }
  for (let i = 1; i <= 5; i++) void b.kontrol(60_000 + i * 5000, g)
  await sleep(10)
  assert.equal(sdkCagri, 1, 'asılı sorgu varken yeni SDK sorgusu yok')

  const b2 = new McpBekci({ sdkDurum: async () => 'failed', yenidenBaglan: () => new Promise(() => {}), yaz: (s: Record<string, unknown>) => yaz.push(s), env: {}, baglanZamanAsimiMs: 20 } as any, 0)
  const k = await Promise.race([b2.kontrol(60_000, g), sleep(500).then(() => null)])
  assert.equal(k?.eylem, 'yeniden_baglan', 'asılı yeniden bağlanma zaman aşımında döner')
  assert.ok(yaz.some((x) => x.olay === 'zaman_asimi'))
  assert.notEqual((b2.karar(60_000 + 10 * 60_000, g, 'failed') as any).neden, 'deneme_suruyor', 'kilit kalmadı')
})

test('A37(1b): saatlik sayaçlar periyodik olarak (atomik) diske yazılır; süreç ölse de yeniden başlayınca kaybolmaz', () => {
  const dir = tmp('mcai-w9-saat-')
  let t = new Date(2026, 5, 1, 10, 0, 0).getTime()
  const now = () => new Date(t)
  const h = new HourlyStats(dir, now)
  for (let i = 0; i < 5; i++) h.recordApiCall()
  t += 61_000
  h.recordApiCall()
  // flush/stop çağrılmadı (süreç öldürüldü)
  const h2 = new HourlyStats(dir, now)
  assert.equal(h2.currentApiCalls, 6)
  assert.equal(fs.readdirSync(dir).some((f) => f.endsWith('.tmp')), false, 'geçici dosya kalmadı')
})

test('A40(1): not kökü yoksa notes_create klasörü oluşturur, notes_context boş sonuç döner (ENOENT değil)', () => {
  const root = path.join(tmp('mcai-w9-not-'), 'yok', 'notlar')
  const o = { root, maxBytes: 65536 }
  assert.deepEqual(notesContext(o, 'elmas').results, [])
  assert.equal(notesCreate(o, 'kararlar.md', '# Kararlar\n').status, 'created')
  assert.equal(notesContext(o, 'kararlar').results.length, 1)
})

test('A40(2): atomik yazım rename EPERM/EBUSY’de yeniden dener', async () => {
  const atomik: any = await import('../atomic-write.js' as string)
  const dir = tmp('mcai-w9-atom-')
  const file = path.join(dir, 'x.json')
  let n = 0
  const rename = (a: string, b: string) => {
    if (++n <= 2) throw Object.assign(new Error('busy'), { code: n === 1 ? 'EPERM' : 'EBUSY' })
    fs.renameSync(a, b)
  }
  atomik.atomicWriteFileSync(file, '{"a":1}', { renameSync: rename, delayMs: 1 })
  assert.equal(fs.readFileSync(file, 'utf8'), '{"a":1}')
  assert.equal(n, 3)
  assert.throws(() => atomik.atomicWriteFileSync(file, 'x', { renameSync: () => { throw Object.assign(new Error('no'), { code: 'EACCES' }) }, delayMs: 1, retries: 2 }), /no/)
  assert.equal(fs.readdirSync(dir).filter((f) => f.endsWith('.tmp')).length, 0, 'başarısızlıkta geçici dosya silinir')
})

test('A6: ayarlarda providers.*.baseUrl / modelsUrl yasak uç noktayı reddeder', () => {
  const p = (extra: Record<string, unknown>) => ({ ...TEST_SETTINGS_INPUT, providers: { ...TEST_SETTINGS_INPUT.providers, x: { kind: 'custom', adapter: 'openai-compatible', apiKeyEnv: 'X_KEY', baseUrl: 'https://api.example.com/v1', ...extra } } })
  assert.doesNotThrow(() => parseSettings(p({})))
  assert.throws(() => parseSettings(p({ baseUrl: 'https://cloudcode-pa.googleapis.com/v1' })), /baseUrl/)
  assert.throws(() => parseSettings(p({ modelsUrl: 'https://x.cloudcode-pa.googleapis.com/models' })), /modelsUrl/)
})

test('A41(4): people[].identities.web "panel" dışında yükleme hatası değil (doctor uyarır; eski ayarlar başlar)', () => {
  const kisi = (web: string) => ({ ...TEST_SETTINGS_INPUT, people: [{ minecraftName: 'Alice', role: 'friend', identities: { web } }] })
  assert.doesNotThrow(() => parseSettings(kisi('panel')))
  assert.doesNotThrow(() => parseSettings(kisi('alice')))
})
