import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { GAME_WATCH, queueText, queueEtaMin, queueWaitMs } from '../mcmate/colab-remote.mjs'
import { queueFields } from '../mcmate/colab-remote-agent.mjs'

test('Görev 43 C (Görev 44 D1): colab remote start waits up to 120 min (MCMATE_QUEUE_WAIT_MIN) while the bot is in a server queue', () => {
  assert.equal(GAME_WATCH.queueWaitMs, 120 * 60_000)
  assert.equal(queueWaitMs({}), 120 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '5' }), 5 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '60' }), 60 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '120' }), 120 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '1600' }), 1440 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '0.4' }), 60_000)
  assert.equal(GAME_WATCH.waitMs, 3 * 60_000)
  assert.equal(queueText({ position: 647, total: 711, etaSec: 647 }), '647/711')
  assert.equal(queueText({ position: 733 }), '733')
  assert.equal(queueText(null), null)
  assert.equal(queueEtaMin({ position: 1, etaSec: 647 }), '11')
  assert.equal(queueEtaMin({ position: 1 }), '?')
})

test('Görev 43 C: gameQueued text exists in both languages with the same placeholders', () => {
  for (const lang of ['tr', 'en']) {
    const j = JSON.parse(fs.readFileSync(new URL(`../../locales/${lang}.json`, import.meta.url), 'utf8'))
    const s = j['colabRemote.gameQueued']
    assert.ok(s, lang)
    for (const p of ['{queue}', '{eta}', '{minutes}']) assert.ok(s.includes(p), `${lang} ${p}`)
  }
})

test('Görev 43 C: the VM agent passes the queue numbers of /health back to the device (real-Colab bug: they were dropped)', () => {
  assert.deepEqual(queueFields({ position: 576, total: 701, etaSec: 576, text: 'Sıran: 576/701' }), { position: 576, total: 701, etaSec: 576 })
  assert.deepEqual(queueFields({ position: 3 }), { position: 3 })
  assert.equal(queueFields(null), null)
  assert.equal(queueFields({ text: 'x' }), null)
})
