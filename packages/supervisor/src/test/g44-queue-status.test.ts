// Görev 44: the supervisor side of the join queue. A queued bot (connected false, connectionState 'queued', with the age of
// the last queue line) blocks the idle nudge; the stopped_queue_timeout stop is a stop, not a reconnecting state.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { durtuEngeli, type McpDurum } from '../status.js'

const queued = (over: Partial<McpDurum> = {}): McpDurum => ({ connected: false, activity: null, connectionState: 'queued', queue: { position: 12, total: 40, etaSec: 300, text: 'Sıran: 12/40', ageSec: 1_800 }, ...over })

test('G44: queued (also after a long silence) blocks the idle nudge as not connected', () => {
  assert.equal(durtuEngeli(queued(), true), 'bagli_degil')
  assert.equal(durtuEngeli(queued({ queue: { position: 12, ageSec: 3 * 3600 } }), true), 'bagli_degil')
})

test('G44: stopped_queue_timeout is a stopped connection (no nudge, no reconnect hope)', () => {
  assert.equal(durtuEngeli({ connected: false, activity: null, connectionState: 'stopped_queue_timeout' }, true), 'baglanti_durduruldu')
})

test('G44: once connected the queue field is gone and the bot is free for nudges', () => {
  assert.equal(durtuEngeli({ connected: true, activity: 'idle', connectionState: 'connected' }, true), null)
})
