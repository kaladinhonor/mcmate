// Görev 13: uzaktan acil çıkış ("oyundan çık") — doğrulanmış arkadaş, modelsiz, kapanış kancası.
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cikisIstegiMi, durIstegiMi } from '../status.js'
import { parseEvent } from '../event-queue.js'
import { loadKisiler } from '../people.js'
import { sup } from './g7c.test.js'

test('Görev 13: cikisIstegiMi yalnız açık çıkış kalıpları; "sudan çık", "dışarı çık", soru ve uzun cümle değil', () => {
  for (const s of ['oyundan çık', 'Botley oyundan çık', 'hemen oyundan çık!', 'acil çıkış', 'acil durum çıkış yap', 'oyundan çıkış yap',
    'çık oyundan', 'Botley lütfen sunucudan çık', 'quit', 'logout', 'disconnect now', 'OYUNDAN ÇIKSANA'])
    assert.equal(cikisIstegiMi(s, ['Botley']), true, `çıkış olmalı: ${s}`)
  for (const s of ['çık', 'sudan çık', 'dışarı çık', 'oyundan çıkma', 'oyundan çıkacak mısın', 'evden çık', 'dur', 'bir ara oyundan çıkarız belki yarın akşam',
    'oyundan çık ama önce eşyaları sandığa koy', ''])
    assert.equal(cikisIstegiMi(s, ['Botley']), false, `çıkış DEĞİL: ${s}`)
  // dur kalıbı ayrı kalır
  assert.equal(durIstegiMi('oyundan çık', ['Botley']), false)
})

test('Görev 13: doğrulanmış Discord arkadaşının "oyundan çık"ı modelsiz kapanış kancasını çağırır; misafir ve doğrulanmamış oyun sohbeti çağırmaz', async () => {
  const s = sup()
  const nedenler: string[] = []
  s.acilCikisKancasi = (n) => nedenler.push(n)
  const id = loadKisiler().find((x) => x.mc === 'Alice')!.discordId!
  const misafir = s.pushEvent(parseEvent({ source: 'discord_text', discordId: '999999999999999999', text: 'oyundan çık' }))
  assert.notEqual((misafir as any).modelsizDur, true)
  const oyun = s.pushEvent(parseEvent({ source: 'game', kind: 'whisper', user: 'Alice', text: 'oyundan çık', data: { identityVerified: false } }))
  assert.notEqual((oyun as any).modelsizDur, true)
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(nedenler.length, 0)
  const r = s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'Botley oyundan çık' }))
  assert.equal(r.modelsizDur, true)
  for (let i = 0; i < 40 && nedenler.length === 0; i++) await new Promise((res) => setTimeout(res, 50))
  assert.equal(nedenler.length, 1)
  assert.match(nedenler[0]!, /acil çıkış \(Alice, discord_text\)/)
  // oyun içi doğrulanmış arkadaş da kullanabilir
  const r2 = s.pushEvent(parseEvent({ source: 'game', kind: 'whisper', user: 'Alice', text: 'acil çıkış', data: { identityVerified: true, friend: true } }))
  assert.equal(r2.modelsizDur, true)
  for (let i = 0; i < 40 && nedenler.length < 2; i++) await new Promise((res) => setTimeout(res, 50))
  assert.equal(nedenler.length, 2)
  // MCMATE_EMERGENCY_QUIT=0: kalıp aranmaz
  process.env.MCMATE_EMERGENCY_QUIT = '0'
  try {
    const r3 = s.pushEvent(parseEvent({ source: 'discord_text', discordId: id, text: 'oyundan çık' }))
    assert.notEqual(r3.modelsizDur, true)
  } finally { delete process.env.MCMATE_EMERGENCY_QUIT }
  await s.stop()
})

test('Görev 13: gerçek profil oyun adı bilinmeden açılmaz (MCMATE_REQUIRE_GAME_NAME=0 eski)', async () => {
  const { selectProfile, BILINMIYOR, ProfilHatasi } = await import('../config.js')
  const dosya = { varsayilan: 'yerel', komut: 'node', argumanlar: [], profiller: { yerel: { MINECRAFT_HOST: '127.0.0.1' }, gercek: { MINECRAFT_HOST: 'play.example.net', MINECRAFT_USERNAME: 'bot-key' } } } as any
  const opts = { gercek: true, izinDosyasi: 'x', exists: () => true }
  assert.throws(() => selectProfile(dosya, { ...opts, botAdi: BILINMIYOR }), (e: any) => e instanceof ProfilHatasi && e.code === 'OYUN_ADI_YOK')
  assert.equal(selectProfile(dosya, { ...opts, botAdi: 'Botley' }).ad, 'gercek')
  process.env.MCMATE_REQUIRE_GAME_NAME = '0'
  try { assert.equal(selectProfile(dosya, { ...opts, botAdi: BILINMIYOR }).ad, 'gercek') } finally { delete process.env.MCMATE_REQUIRE_GAME_NAME }
  // izin dosyası yoksa yine reddedilir (kilit)
  assert.throws(() => selectProfile(dosya, { ...opts, exists: () => false, botAdi: 'Botley' }), /onay dosyası yok/)
  // bayraksız seçim her zaman yerel varsayılan
  assert.equal(selectProfile(dosya, { gercek: false, izinDosyasi: 'x', exists: () => true, botAdi: 'Botley' }).ad, 'yerel')
})
