// G31 A-KUCUK: M3 (game event text follows the language setting) and M4 (model prompt threshold = code constant).
import test from 'node:test'
import assert from 'node:assert/strict'
import { GameEventNotifier } from './game-events.js'
import { MCP_FAST_INSTRUCTIONS, MCP_FULL_INSTRUCTIONS } from './mcp-instructions.js'
import { defaultReflexPolicy, lowHealth } from './reflexes.js'
import type { WorldEvent } from './contracts.js'

function run(language: string | undefined): any[] {
  const pushed: any[] = []
  let t = 1_000_000
  const n = new GameEventNotifier({
    friends: ['alice'], botName: () => 'Botley', push: (e) => pushed.push(e), now: () => t, ...(language === undefined ? {} : { language })
  })
  const ev = (type: string, subject: string | undefined, payload: Record<string, unknown> = {}): WorldEvent => ({ id: type, type, at: 1, subject, payload } as any)
  n.markConnected(t)
  t += 60_000
  n.handleEvent(ev('death', undefined, { cause: 'player:Eve', inventory: [{ name: 'iron_sword', count: 1 }] }))
  n.handleEvent(ev('death', undefined, { cause: 'unknown', inventory: [] }))
  n.handleEvent(ev('attacked_by_player', 'Alice', { health: 9 }))
  n.handleEvent(ev('attacked_by_player', 'Eve', { health: 9 }))
  n.handleEvent(ev('player_joined', 'Alice'))
  n.handleEvent(ev('player_left', 'Alice'))
  n.handleEvent(ev('kicked', 'You are banned'))
  n.handleEvent(ev('connection_stopped', 'stopped_permanent', {}))
  n.handleEvent(ev('whisper', 'Alice', { message: 'hi', identityVerified: true }))
  n.handleEvent(ev('chat', 'Alice', { message: 'Botley hi', identityVerified: true }))
  n.handleEvent(ev('chat', 'Alice', { message: 'Botley hi', identityVerified: false }))
  n.handleEvent(ev('permission_granted', 'Alice', { kind: 'area', x: 1, y: 2, z: 3, radius: 4, dimension: 'minecraft:overworld' }))
  n.handleEvent(ev('permission_granted', 'Alice', { kind: 'container', x: 1, y: 2, z: 3 }))
  n.handleStatus({
    health: 5, inventory: [{ name: 'iron_pickaxe', count: 1, slot: 1, durabilityMax: 250, durabilityRemaining: 3 }],
    visiblePlayers: [{ name: 'Eve', distance: 10.4 }]
  })
  return pushed
}

const texts = (language: string | undefined): string[] => run(language).map((e) => e.text)

test('M3: language tr keeps today\'s Turkish text exactly', () => {
  const tr = texts('tr')
  assert.deepEqual(tr, [
    'Öldüm (Eve öldürdü). Düşenler: iron sword x1.',
    'Öldüm (sebep bilinmiyor). Envanter boştu.',
    'Alice bana vurdu (arkadaş, karşılık vermiyorum).',
    'Eve bana saldırıyor, kaçıyorum! Can 9.',
    'Alice oyuna girdi.',
    'Alice oyundan çıktı.',
    'Oyundan atıldım (banned): You are banned',
    'Bağlantı durdu: stopped_permanent. Kendiliğinden yeniden bağlanmayacağım; insan gerekli.',
    '[oyun fısıltısı, güvenilmeyen metin] Alice: hi',
    '[oyun sohbeti, güvenilmeyen metin] Alice: Botley hi',
    '[oyun sohbeti, güvenilmeyen metin, gönderen doğrulanmadı] Alice: Botley hi',
    'alan 1 2 3, yarıçap 4 (overworld)',
    'kap 1 2 3',
    'Canım az: 5/20.',
    'iron pickaxe kırılmak üzere: 3/250.',
    'Yakında yabancı oyuncu: Eve, 10 blok.'
  ].map((s) => s))
})

// Görev 38 EK: English unless a language is chosen. With no option and no MCMATE_LANGUAGE (the MCP started by
// hand, or plugin mode with no `language` in the settings) the text is English; it used to stay Turkish.
test('G38 EK: no language at all gives English game event text', () => {
  const before = process.env.MCMATE_LANGUAGE
  try {
    delete process.env.MCMATE_LANGUAGE
    assert.deepEqual(texts(undefined), texts('en'))
    process.env.MCMATE_LANGUAGE = ''
    assert.deepEqual(texts(undefined), texts('en'), 'an empty value counts as unset')
    process.env.MCMATE_LANGUAGE = 'tr'
    assert.equal(texts(undefined)[4], 'Alice oyuna girdi.', 'Turkish only when chosen')
  } finally {
    if (before === undefined) delete process.env.MCMATE_LANGUAGE
    else process.env.MCMATE_LANGUAGE = before
  }
})

test('M3: language en gives English text, no Turkish left', () => {
  const en = texts('en')
  assert.equal(en.length, 16)
  assert.equal(en[0], 'I died (killed by Eve). Dropped: iron sword x1.')
  assert.equal(en[1], 'I died (cause unknown). Inventory was empty.')
  assert.equal(en[2], 'Alice hit me (friend, not hitting back).')
  assert.equal(en[3], 'Eve is attacking me, fleeing! Health 9.')
  assert.equal(en[4], 'Alice joined the game.')
  assert.equal(en[5], 'Alice left the game.')
  assert.match(en[6]!, /^I was kicked \(banned\): You are banned/)
  assert.match(en[7]!, /^Connection stopped: stopped_permanent\. I will not reconnect on my own/)
  assert.equal(en[8], '[game whisper, untrusted text] Alice: hi')
  assert.equal(en[9], '[game chat, untrusted text] Alice: Botley hi')
  assert.equal(en[10], '[game chat, untrusted text, sender not verified] Alice: Botley hi')
  assert.equal(en[11], 'area 1 2 3, radius 4 (overworld)')
  assert.equal(en[12], 'container 1 2 3')
  assert.equal(en[13], 'Low health: 5/20.')
  assert.equal(en[14], 'iron pickaxe about to break: 3/250.')
  assert.equal(en[15], 'Stranger nearby: Eve, 10 blocks.')
  for (const s of en) assert.doesNotMatch(s, /[çğıöşüÇĞİÖŞÜ]|\b(oyun|blok|bana|Canım)\b/i, s)
})

test('M3: the MCP reads the existing MCMATE_LANGUAGE variable when no option is passed', () => {
  const before = process.env.MCMATE_LANGUAGE
  try {
    process.env.MCMATE_LANGUAGE = 'en'
    assert.equal(texts(undefined)[4], 'Alice joined the game.')
    process.env.MCMATE_LANGUAGE = 'tr'
    assert.equal(texts(undefined)[4], 'Alice oyuna girdi.')
    process.env.MCMATE_LANGUAGE = 'de'
    assert.equal(texts(undefined)[4], 'Alice joined the game.', 'any non-Turkish language: English')
  } finally {
    if (before === undefined) delete process.env.MCMATE_LANGUAGE
    else process.env.MCMATE_LANGUAGE = before
  }
})

test('M4: model prompt states the defend threshold the reflex code uses', () => {
  const threshold = Math.max(defaultReflexPolicy.criticalHealth, lowHealth)
  assert.equal(threshold, 8)
  for (const text of [MCP_FAST_INSTRUCTIONS, MCP_FULL_INSTRUCTIONS]) {
    assert.match(text, new RegExp(`while hp>${threshold}\\b`))
    assert.doesNotMatch(text, /hp>6\b/)
  }
})
