// Görev 36 (canlı duman testi bulgusu): oyun içi "dur". Doğrulanmış arkadaşın oyun sohbetindeki "dur" isteği botun
// adı geçmese de süpervizöre gider (KARARLAR: doğrulanmış arkadaşın oyun içi "dur"u modelsiz), ve botun cevap verdiği
// ad (ayarlardaki botName + uyandırma sözcükleri, MCMATE_BOT_NAMES) oyun sohbetinde anma sayılır. Canlıda kurulumun
// adı "Mate", kullanıcı adı "MateG36" idi: "dur" ve "Mate dur" hiç iletilmedi, yalnız "MateG36 dur" iletildi.
import test from 'node:test'
import assert from 'node:assert/strict'
import { GameEventNotifier } from './game-events.js'
import type { WorldEvent } from './contracts.js'

function pushed(messages: Array<{ from: string, text: string, verified?: boolean }>, callNames?: string[]): string[] {
  const out: string[] = []
  let t = 1_000_000
  const n = new GameEventNotifier({
    friends: ['Alice'], botName: () => 'MateG36', push: (e) => out.push(String((e.data as any)?.message ?? '')), now: () => t,
    ...(callNames ? { callNames: () => callNames } : {})
  })
  n.markConnected(t)
  t += 60_000
  for (const m of messages) {
    const ev = { id: m.text, type: 'chat', at: t, subject: m.from, payload: { message: m.text, identityVerified: m.verified ?? true } } as unknown as WorldEvent
    n.handleEvent(ev)
    t += 1_000
  }
  return out
}

test('G36: a verified friend\'s in-game stop goes to the supervisor without the bot\'s name', () => {
  const stops = ['dur', 'stop now', 'dur bir dakika', 'kazmayı bırak', 'stop mining']
  assert.deepEqual(pushed(stops.map((text) => ({ from: 'Alice', text }))), stops)
})

test('G36: not a stop, not verified, or not a friend: an unnamed chat line stays out', () => {
  assert.deepEqual(pushed([
    { from: 'Alice', text: 'sakın durma' },
    { from: 'Alice', text: "don't stop" },
    { from: 'Alice', text: 'güzel ev olmuş' },
    { from: 'Alice', text: 'dur', verified: false },
    { from: 'Eve', text: 'dur' }
  ]), [])
})

test('G36: the name the bot answers to (settings botName) is a mention; only as a whole word', () => {
  assert.deepEqual(pushed([
    { from: 'Alice', text: 'Mate dur' },
    { from: 'Alice', text: 'Mate, buraya gel' },
    { from: 'Alice', text: 'ultimate plan' }
  ], ['Mate']), ['Mate dur', 'Mate, buraya gel'])
  // Without call names the old rule holds: only the account name or the word "bot".
  assert.deepEqual(pushed([{ from: 'Alice', text: 'Mate, buraya gel' }, { from: 'Alice', text: 'MateG36 gel' }]), ['MateG36 gel'])
})

test('G36: MCMATE_BOT_NAMES feeds the call names when no option is given', () => {
  const eski = process.env.MCMATE_BOT_NAMES
  process.env.MCMATE_BOT_NAMES = 'Mate, Arkadaş'
  try {
    assert.deepEqual(pushed([{ from: 'Alice', text: 'Mate gel' }, { from: 'Alice', text: 'arkadaş bak' }]), ['Mate gel', 'arkadaş bak'])
  } finally {
    if (eski === undefined) delete process.env.MCMATE_BOT_NAMES
    else process.env.MCMATE_BOT_NAMES = eski
  }
})

test('Codex 8: the account name is a mention only as a whole word ("xMateG36x gel" from a stranger stays out)', () => {
  assert.deepEqual(pushed([
    { from: 'Eve', text: 'xMateG36x gel' },
    { from: 'Eve', text: 'MateG36 gel' },
    { from: 'Alice', text: 'MateG36, dur' }
  ], ['Mate']), ['MateG36 gel', 'MateG36, dur'])
})
