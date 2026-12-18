// Görev 20 W9: olay kuyruğu (C24 birleştirme anahtarı, A25(1) bekleyici sızıntısı, A46(5) ham Bidi, A40(6) saat dilimi).
import './fixtures/settings-fixture.js'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventQueue, olaySaati, parseEvent } from '../event-queue.js'
import { yerelGun } from '../supervisor/setup.js'

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const chat = (o: Record<string, unknown>) => parseEvent({ source: 'chat', text: 'merhaba', ...o })

test('C24: farklı misafirler / kanallar / hedefler aynı metinle birleşmez; aynı kişi + kanal + hedef birleşir; MCMATE_QUEUE_MERGE_LEGACY=1 eski', () => {
  const q = new EventQueue()
  q.push(chat({ channel: 'telegram', userRef: 'telegram:1', replyTo: 'telegram:1' }))
  const r2 = q.push(chat({ channel: 'telegram', userRef: 'telegram:2', replyTo: 'telegram:2' }))
  assert.notEqual(r2.merged, true, 'iki farklı Telegram misafiri ayrı')
  assert.equal(q.size, 2)
  // Aynı doğrulanmış kişi iki kanaldan (kimlik çözülmüş: user aynı)
  const web = { ...chat({ channel: 'web', userRef: 'web:panel', replyTo: 'web:panel' }), user: 'Alice' }
  const tg = { ...chat({ channel: 'telegram', userRef: 'telegram:9', replyTo: 'telegram:9' }), user: 'Alice' }
  q.push(web)
  assert.notEqual(q.push(tg).merged, true, 'aynı kişi iki kanaldan: iki cevap hedefi')
  assert.equal(q.size, 4)
  // Oyun olayı: aynı metin, farklı tür
  q.push(parseEvent({ source: 'game', kind: 'job_done', text: 'bitti' }))
  assert.notEqual(q.push(parseEvent({ source: 'game', kind: 'job_failed', text: 'bitti' })).merged, true)
  // Gerçek tekrar: aynı kişi, aynı kanal, aynı hedef
  assert.equal(q.push(chat({ channel: 'telegram', userRef: 'telegram:1', replyTo: 'telegram:1' })).merged, true)
  process.env.MCMATE_QUEUE_MERGE_LEGACY = '1'
  try {
    const q2 = new EventQueue()
    q2.push(chat({ channel: 'telegram', userRef: 'telegram:1' }))
    assert.equal(q2.push(chat({ channel: 'telegram', userRef: 'telegram:2' })).merged, true)
  } finally {
    delete process.env.MCMATE_QUEUE_MERGE_LEGACY
  }
})

test('A25(1): süzgeçli beklemede waitForPush zaman aşımında bekleyiciyi ve abort dinleyicisini bırakır', async () => {
  const q = new EventQueue()
  const ac = new AbortController()
  for (let i = 0; i < 10; i++) await Promise.race([(q as any).waitForPush(ac.signal, 5), sleep(40)])
  assert.ok((q as any).waiters.length <= 1, `bekleyici birikmez (${(q as any).waiters.length})`)
  ac.abort()
})

test('A46(5): event-queue.ts kaynağında ham Bidi / sıfır genişlikli karakter yok (\\u kaçışı)', () => {
  const src = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/event-queue.ts')
  const metin = fs.readFileSync(src, 'utf8')
  assert.equal(/[​-‏‪-‮⁦-⁩﻿]/.test(metin), false)
  // davranış aynı: Bidi denetimleri metinden silinir
  assert.equal(parseEvent({ source: 'system', text: 'a‮b⁦c​d' }).text, 'abcd')
})

test('A40(6): olay saati ve log günü MCMATE_TIMEZONE (yoksa sistem dilimi) ile; sabit İstanbul değil', () => {
  const ms = Date.UTC(2026, 0, 15, 23, 30)
  const ny = (o: Intl.DateTimeFormatOptions) => new Date(ms).toLocaleString('tr-TR', { timeZone: 'America/New_York', ...o })
  process.env.MCMATE_TIMEZONE = 'America/New_York'
  try {
    assert.equal(olaySaati(ms), ny({ hour: '2-digit', minute: '2-digit', hour12: false }))
    assert.equal(yerelGun(new Date(ms)), '2026-01-15')
  } finally {
    delete process.env.MCMATE_TIMEZONE
  }
  process.env.MCMATE_TIMEZONE = 'Europe/Istanbul'
  try {
    assert.equal(yerelGun(new Date(ms)), '2026-01-16', 'eski davranış: MCMATE_TIMEZONE=Europe/Istanbul')
  } finally {
    delete process.env.MCMATE_TIMEZONE
  }
})
