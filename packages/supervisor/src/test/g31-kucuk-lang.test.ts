// G31 A-KUCUK M3: model-free game notifications follow the `language` setting (en default, tr = today's text).
import './fixtures/settings-fixture.js'
import { test, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { setEventLabelLanguage, type BotEvent } from '../event-queue.js'
import { BildirimYonlendirici, VARSAYILAN_TABLO, loadTablo, parseTablo } from '../notifications.js'

afterEach(() => { setEventLabelLanguage('tr') })

const ev = (kind: string, user: string, text: string, data: Record<string, unknown> = {}): BotEvent =>
  ({ id: kind, source: 'game', kind, user, text, priority: 'next', receivedAt: 1, shouldQuery: true, data } as BotEvent)

const KINDS: Array<[string, string, Record<string, unknown>]> = [
  ['death', 'x', {}], ['attacked_by_player', 'Eve', {}], ['low_health', 'Botley', {}], ['stranger_nearby', 'Eve', {}], ['kick', 'Botley', {}],
  ['connection_stopped', 'Botley', {}], ['whisper', 'Alice', { identityVerified: true }], ['mentioned_in_chat', 'Alice', { identityVerified: true }],
  ['permission_granted', 'Alice', {}], ['friend_joined', 'Alice', {}]
]

function says(tablo = VARSAYILAN_TABLO): string[] {
  let t = 1_000_000
  const r = new BildirimYonlendirici(tablo, new Set(['alice']), () => (t += 60_000))
  return KINDS.map(([kind, user, data]) => r.yonlendir(ev(kind, user, 'T', data)).say?.text ?? '')
}

test('M3: language tr keeps the Turkish notification text unchanged', () => {
  setEventLabelLanguage('tr')
  assert.deepEqual(says(), [
    'Öldüm: T', 'Dikkat, Eve bana saldırıyor!', 'Canım azaldı: T', 'Yakında yabancı: T', 'Oyundan atıldım: T',
    'Oyun bağlantım koptu: T', '[oyun fısıltı] Alice: T', '[oyun sohbeti] Alice: T', 'İzin kaydedildi (Alice adına): T', 'T'
  ])
})

test('M3: language en gives English notification text (default table and bot/notifications.json)', () => {
  setEventLabelLanguage('en')
  const expected = [
    'I died: T', 'Watch out, Eve is attacking me!', 'Health is low: T', 'Stranger nearby: T', 'I was kicked: T',
    'My game connection dropped: T', '[game whisper] Alice: T', '[game chat] Alice: T', 'Permission recorded (for Alice): T', 'T'
  ]
  assert.deepEqual(says(), expected)
  const { tablo, hata } = loadTablo()
  assert.equal(hata, undefined)
  assert.deepEqual(says(tablo), expected, 'the shipped Turkish-keyed file follows the language too')
})

test('M3: a custom template is the owner\'s text and is never rewritten', () => {
  setEventLabelLanguage('en')
  const tablo = parseTablo({ turler: { death: { bildirim: { kanal: 'text', sablon: 'Ölüm kaydı: {text}' }, model: 'next' } } })
  const r = new BildirimYonlendirici(tablo, new Set())
  assert.equal(r.yonlendir(ev('death', 'x', 'T')).say?.text, 'Ölüm kaydı: T')
})

test('M3: an explicit language on the router wins over the global label language', () => {
  setEventLabelLanguage('en')
  const r = new BildirimYonlendirici(VARSAYILAN_TABLO, new Set(), () => 1, () => 'tr')
  assert.equal(r.yonlendir(ev('death', 'x', 'T')).say?.text, 'Öldüm: T')
})

test('M3: settingsMcpEnv passes `language` to the MCP in both modes (default en)', async () => {
  const { settingsMcpEnv } = await import('../settings/runtime.js')
  for (const mode of ['standalone', 'plugin'] as const) {
    assert.equal(settingsMcpEnv({}, mode, {}).MCMATE_LANGUAGE, 'en', mode)
    assert.equal(settingsMcpEnv({ language: 'tr' }, mode, {}).MCMATE_LANGUAGE, 'tr', mode)
  }
})
