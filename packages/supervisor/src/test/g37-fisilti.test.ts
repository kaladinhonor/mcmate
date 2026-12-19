// Görev 37 B3: oyun içi fısıltı, oyun sohbetiyle aynı kurallardan geçer (süpervizör tarafı). MCP tarafındaki asıl
// düzeltme (fısıltının gönderenini doğrulamak) minecraft-agent-mcp/src/g37-fisilti.test.ts'te. Burada: doğrulanmış
// arkadaşın adsız fısıltı "dur"u modelsiz durdurur, başka fısıltı modele gider (bota yazılmış sayılır), izin cümlesi
// izin açmaz, doğrulanmamış ya da yabancı fısıltı durdurmaz. Gerçek model, sunucu ya da ağ yok.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { loadAyarlar, type Ayarlar } from '../config.js'
import { parseEvent, type BotEvent } from '../event-queue.js'
import { clearHumanRequests, decide } from '../permissions.js'
import { Supervisor } from '../supervisor.js'

const AYAR = loadAyarlar()

function sup(): Supervisor {
  const ayarlar = { ...AYAR, sesKoprusu: { url: 'http://127.0.0.1:9', zamanAsimiMs: 200 }, otonom: { acik: false, boslukSn: 20, hedefler: [] } } as Ayarlar
  return new Supervisor({ ayarlar, mcp: null, logDir: fs.mkdtempSync(path.join(os.tmpdir(), 'g37-')), syncOnExit: false, botAdi: 'Botley', yerlerAraligiMs: 0 })
}

/** minecraft-agent-mcp GameEventNotifier'ın fısıltı olayı (birebir biçim). */
const fisilti = (user: string, message: string, verified: boolean) => ({
  source: 'game', kind: 'whisper', user, text: `[oyun fısıltısı, güvenilmeyen metin] ${user}: ${message}`, priority: 'next',
  data: { message, untrusted: true, friend: verified, identityVerified: verified }
})

test('G37 B3: a verified friend\'s unnamed whisper "dur" / stop phrase stops without a model turn', () => {
  const s = sup()
  for (const m of ['dur', 'stop', 'kazmayı bırak', 'stop mining']) {
    const r = s.pushEvent(parseEvent(fisilti('Alice', m, true)))
    assert.equal(r.modelsizDur, true, m)
  }
})

test('G37 B3: an unverified or unknown sender\'s whisper does not stop; "sakın durma" is not a stop', () => {
  const s = sup()
  assert.notEqual(s.pushEvent(parseEvent(fisilti('Alice', 'dur', false))).modelsizDur, true, 'doğrulanmamış')
  assert.notEqual(s.pushEvent(parseEvent(fisilti('Eve', 'dur', true))).modelsizDur, true, 'listede yok')
  assert.notEqual(s.pushEvent(parseEvent(fisilti('Alice', 'sakın durma', true))).modelsizDur, true, 'olumsuz')
})

test('G37 B3: another whisper goes to the model (counts as written to the bot); a grant sentence opens no grant', () => {
  clearHumanRequests()
  const s = sup()
  ;(s as any).state = 'idle'
  s.pushEvent(parseEvent(fisilti('OwnerMc', 'sandığı kullanabilirsin', true)))
  s.pushEvent(parseEvent(fisilti('Alice', 'odun topla', true)))
  const verilen: BotEvent[] = []
  let e: BotEvent | undefined
  while ((e = s.queue.shift())) { verilen.push(e); s.modeleVerildi(e) }
  assert.ok(verilen.some((x) => x.kind === 'whisper' && x.user === 'Alice'), 'fısıltı modele gitmeli')
  const r = decide('mcp__minecraft__grant_permission', { kind: 'container', x: 1, y: 2, z: 3, grantedBy: 'OwnerMc' })
  assert.equal(r.behavior, 'deny', 'fısıltıdaki izin cümlesi izin açmaz')
})
