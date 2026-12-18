// Görev 22 C: voice.provider / voice.wake / voice.idleUnloadMin / voice.cloud ve budgets.voiceUsd şeması.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { defaultSettings, parseSettings } from '../settings/schema.js'

const taban = () => JSON.parse(JSON.stringify(defaultSettings())) as Record<string, any>
const dene = (degis: (s: Record<string, any>) => void) => { const s = taban(); degis(s); return parseSettings(s) }

test('G22 şema: ses varsayılanları bugünkü davranış (local, kws, 10 dk, bulut kapalı)', () => {
  const d = defaultSettings() as any
  assert.equal(d.voice.provider, 'local')
  assert.equal(d.voice.idleUnloadMin, 10)
  assert.equal(d.voice.wake.mode, 'kws')
  assert.equal(d.voice.wake.model, 'seda-v0.2')
  assert.equal(d.voice.cloud.acceptFreeTierDataUse, false)
  assert.equal(d.budgets.voiceUsd, undefined)
})

test('G22 şema: geçerli bulut ayarı kabul edilir', () => {
  const s = dene((x) => {
    x.voice = { provider: 'cloud-free', idleUnloadMin: 0, wake: { mode: 'both', threshold: 0.3, score: 2 },
      cloud: { acceptFreeTierDataUse: true, sttModel: 'gemini-3.5-flash-lite', ttsVoice: 'Aoede', timeouts: { sttMs: 5000 }, pricing: { elevenlabsSttUsdPerHour: 0.25 }, endpoints: { gemini: 'http://127.0.0.1:1' } } }
    x.budgets = { voiceUsd: 3.5 }
  }) as any
  assert.equal(s.voice.provider, 'cloud-free')
  assert.equal(s.budgets.voiceUsd, 3.5)
  assert.equal(s.voice.cloud.timeouts.sttMs, 5000)
})

test('G22 şema: geçersiz değerler reddedilir', () => {
  assert.throws(() => dene((x) => { x.voice = { provider: 'cloud-gizli' } }))
  assert.throws(() => dene((x) => { x.voice = { idleUnloadMin: 1441 } }))
  assert.throws(() => dene((x) => { x.voice = { idleUnloadMin: 1.5 } }))
  assert.throws(() => dene((x) => { x.voice = { wake: { mode: 'x' } } }))
  assert.throws(() => dene((x) => { x.voice = { wake: { threshold: 2 } } }))
  assert.throws(() => dene((x) => { x.voice = { wake: { score: 11 } } }))
  assert.throws(() => dene((x) => { x.voice = { cloud: { bilinmeyen: 1 } } }))
  assert.throws(() => dene((x) => { x.voice = { cloud: { elevenlabsOutputFormat: 'mp3_44100' } } }))
  assert.throws(() => dene((x) => { x.budgets = { voiceUsd: 0 } }))
  assert.throws(() => dene((x) => { x.budgets = { voiceUsd: -1 } }))
})

test('G22 şema: anahtar alanı yok (anahtarlar ayarda değil, ortamda/gizli dosyada)', () => {
  assert.throws(() => dene((x) => { x.voice = { cloud: { apiKey: 'x' } } }))
})
