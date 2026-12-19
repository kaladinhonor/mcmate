// Görev 8 bağlama: supervisor.ts semaGenisletKancasi (run_skill {sema, parca} → placements), sema araçları,
// indirMesaji ve danışmanın araştırma araçlarının indirme köküne bağlanması.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import nbt from 'prismarine-nbt'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { Supervisor, indirMesaji, danismaBeklemeEki, type SupervisorConfig } from '../supervisor.js'
import { parseEvent } from '../event-queue.js'
import { loadKisiler } from '../people.js'
import { isToolAllowed } from '../permissions.js'

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p))
const AYAR = loadAyarlar()

function sup(kok: string, cagirici?: any) {
  const ayarlar = {
    ...AYAR,
    sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 500 },
    otonom: { acik: false, boslukSn: 20, hedefler: [] },
  } as Ayarlar
  const cfg: SupervisorConfig = { ayarlar, mcp: null, logDir: tmp('mcai-g8b-'), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0, hizliIsPencereMs: 0, indirmeKoku: kok }
  if (cagirici) cfg.danismanCagirici = cagirici
  return new Supervisor(cfg)
}

/** 3x1x1 taş + 1 meşale içeren vanilla yapı .nbt (gzip). */
function yapiNbt(): Buffer {
  const yazi = nbt.writeUncompressed({
    type: 'compound',
    name: '',
    value: {
      size: { type: 'list', value: { type: 'int', value: [3, 2, 1] } },
      palette: {
        type: 'list',
        value: {
          type: 'compound',
          value: [{ Name: { type: 'string', value: 'minecraft:stone' } }, { Name: { type: 'string', value: 'minecraft:torch' } }],
        },
      },
      blocks: {
        type: 'list',
        value: {
          type: 'compound',
          value: [
            { pos: { type: 'list', value: { type: 'int', value: [0, 0, 0] } }, state: { type: 'int', value: 0 } },
            { pos: { type: 'list', value: { type: 'int', value: [1, 0, 0] } }, state: { type: 'int', value: 0 } },
            { pos: { type: 'list', value: { type: 'int', value: [2, 0, 0] } }, state: { type: 'int', value: 0 } },
            { pos: { type: 'list', value: { type: 'int', value: [1, 1, 0] } }, state: { type: 'int', value: 1 } },
          ],
        },
      },
    },
  } as any)
  return zlib.gzipSync(yazi)
}

const kancaGirdisi = (tool_input: unknown) =>
  ({ hook_event_name: 'PreToolUse', tool_name: 'mcp__minecraft__run_skill', tool_input, tool_use_id: 't1', session_id: 's', transcript_path: '', cwd: '' }) as any

test('G8 bağlama: sema araçları izin listesinde; ekBotAraclari schematic_info/schematic_build içerir', () => {
  assert.equal(isToolAllowed('mcp__bot__schematic_info'), true)
  assert.equal(isToolAllowed('mcp__bot__schematic_build'), true)
  const s = sup(tmp('mcai-g8k-'))
  assert.ok(s.ekBotAraclari().some((t) => t.name === 'schematic_build'))
})

test('G8 bağlama: semaGenisletKancasi {sema, parca} → mutlak placements (updatedInput), köken yoksa deny, semasız dokunmaz', async () => {
  const kok = tmp('mcai-g8k-')
  fs.writeFileSync(path.join(kok, 'ev.nbt'), yapiNbt())
  const s = sup(kok)
  // Köken yokken genişletme reddedilir
  const r0: any = await s.semaGenisletKancasi(kancaGirdisi({ skillId: 'building.place_blueprint_resilient', params: { sema: 'ev.nbt', parca: 1 } }), 't1', { signal: new AbortController().signal })
  assert.equal(r0.hookSpecificOutput.permissionDecision, 'deny')
  // Durum (konum) verilip schematic_build parca 1 çağrılınca köken kurulur
  s.sonMcpDurum = { ts: Date.now(), d: { connected: true, activity: 'idle', position: { x: 100.4, y: 64, z: 200.9 }, inventorySummary: [] } }
  const arac = s.ekBotAraclari().find((t) => t.name === 'schematic_build')!
  const cevap: any = await (arac as any).handler({ file: 'ev.nbt', part: 1 }, {})
  assert.match(cevap.content[0].text, /run_skill/)
  const r: any = await s.semaGenisletKancasi(kancaGirdisi({ skillId: 'building.place_blueprint_resilient', params: { sema: 'ev.nbt', parca: 1 } }), 't1', { signal: new AbortController().signal })
  assert.equal(r.hookSpecificOutput.permissionDecision, 'allow')
  const p = r.hookSpecificOutput.updatedInput.params.placements as { item: string; x: number; y: number; z: number }[]
  assert.equal(p.length, 4)
  assert.deepEqual(p[0], { item: 'stone', x: 102, y: 64, z: 200 })
  assert.equal(p.at(-1)!.item, 'torch') // destek isteyen en sonda
  assert.equal(r.hookSpecificOutput.updatedInput.params.sema, undefined)
  // sema alanı olmayan run_skill: eski kural yolu (izinli → boş nesne)
  const r2: any = await s.semaGenisletKancasi(kancaGirdisi({ skillId: 'resource.mine_block', params: { block: 'stone' } }), 't1', { signal: new AbortController().signal })
  assert.deepEqual(r2, {})
  // Genişletilmiş girdi de gizli yol taramasından geçer (semasız yol: deny)
  const r3: any = await s.semaGenisletKancasi(kancaGirdisi({ skillId: 'resource.mine_block', params: { not: 'gizli/ms-profil' } }), 't1', { signal: new AbortController().signal })
  assert.equal(r3.hookSpecificOutput.permissionDecision, 'deny')
  await new Promise((r) => setTimeout(r, 200)) // jsonl akışı boşalsın
  const satirlar = fs
    .readdirSync(s.logDir)
    .flatMap((f) => fs.readFileSync(path.join(s.logDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)))
  assert.ok(satirlar.some((l) => l.t === 'sema_insa' && l.dosya === 'ev.nbt' && l.blok === 4))
})

test('G8 bağlama: indirMesaji başarı/zip/hata metinleri', () => {
  assert.deepEqual(indirMesaji({ ok: false, hata: 'uzanti_yasak', mesaj: 'exe yasak' }), { ok: false, mesaj: 'İndirilmedi (uzanti_yasak): exe yasak' })
  const m = indirMesaji({ ok: true, dosya: 'ev.zip', boyut: 2048, sha256: 'a'.repeat(64), zip: { klasor: 'ev', cikarilan: [{ ad: 'ev/ev.nbt', boyut: 10, sha256: 'b' }], atlanan: [{ ad: 'x.exe', neden: 'uzanti_yasak' }] } })
  assert.equal(m.ok, true)
  assert.match(m.mesaj, /ev\/ev\.nbt/)
  assert.match(m.mesaj, /1 atlandı/)
})

test('G8 bağlama: danışmayı başlatan arkadaş isteğine bekleme eki (araştırmalı/hızlı); danışma yoksa ek yok', async () => {
  const yavas = async () => {
    await new Promise((r) => setTimeout(r, 50))
    return { metin: '{}', model: 'm', usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usd: null }
  }
  const s = sup(tmp('mcai-g8k-'), yavas)
  // Görev 20 A2(1)/C20: araştırmalı danışma 'research' izni ister (owner/trusted).
  const id = loadKisiler().find((x) => x.mc === 'OwnerMc')!.discordId!
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'Botley küçük bir ev planı bul ve yap' }))
  const olay = s.queue.snapshot().at(-1)!
  assert.ok(olay.ek?.includes(danismaBeklemeEki(true)), olay.ek)
  // danışman meşgulken ikinci istek danışma başlatmaz → ek yok
  s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'odun getir' }))
  assert.equal(s.queue.snapshot().at(-1)!.ek ?? '', '')
  assert.match(danismaBeklemeEki(false), /plan hazırlıyor/)
  await s.stop()
})
