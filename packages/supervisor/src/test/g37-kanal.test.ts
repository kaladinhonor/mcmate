// Görev 37 B2 (G36 duman testi): Discord'suz kurulumda (yalnız web paneli) model `say` aracının açıklamasında
// "Discord ses kanalında konuş / yazılı kanala yaz" görüyordu ve köprü her istek kimliksiz mesajı "Discord yok" diye
// düşürünce "Discord köprüsü çalışmıyor" yazıp duruyordu. Model için kanal bilgisi kurulumla uyumlu olmalı:
// Discord açıksa eski metin aynen; Discord kapalı ve web paneli açıksa yazı panele gider; hiç yazı kanalı yoksa
// istek dışı mesaj kimseye ulaşmaz. Discord kapalıyken açıklama Discord'a göndermekten söz etmez.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import fs from 'node:fs'
import path from 'node:path'
import { SAY_DESCRIPTION_DISCORD, sayToolDescription, textChannelPromptNote } from '../bot-tools.js'
import { buildSystemPrompt } from '../supervisor/setup.js'
import { sablonDoldur } from '../notifications.js'

const discordsuzWeb = { channels: { discord: { enabled: false }, web: { enabled: true } } }
const hicKanal = { channels: { discord: { enabled: false } } }
const DISCORDA = /Discord ses|Discord'a|Discord yazı|Discord'dan/i

test('G37 B2: Discord on (default): the say description is the old text, no prompt note', () => {
  for (const s of [{}, { channels: {} }, { channels: { discord: { enabled: true }, web: { enabled: true } } }]) {
    assert.equal(sayToolDescription(s), SAY_DESCRIPTION_DISCORD)
    assert.equal(textChannelPromptNote(s), '')
  }
  assert.match(SAY_DESCRIPTION_DISCORD, /Discord ses kanalında/)
})

test('G37 B2: Discord off + web panel: say text goes to the owner\'s web panel; Discord is not offered', () => {
  const d = sayToolDescription(discordsuzWeb)
  assert.match(d, /Discord yok/)
  assert.match(d, /web panel/i)
  assert.doesNotMatch(d, DISCORDA)
  const n = textChannelPromptNote(discordsuzWeb)
  assert.match(n, /Discord yok/)
  assert.match(n, /web panel/i)
  assert.doesNotMatch(n, DISCORDA)
})

test('G37 B2: Discord off and no text channel: the description says an unrequested message reaches nobody', () => {
  const d = sayToolDescription(hicKanal)
  assert.match(d, /Discord yok/)
  assert.match(d, /kimseye ulaşmaz/)
  assert.doesNotMatch(d, DISCORDA)
  // Telegram only: answers to a Telegram request still go back there
  const t = sayToolDescription({ channels: { discord: { enabled: false }, telegram: { enabled: true } } })
  assert.match(t, /telegram/i)
  assert.match(t, /kimseye ulaşmaz/)
})

test('G37 B2: the system prompt carries the channel note only when Discord is off', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g37-istem-'))
  fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Bot\n- `say({text, channel})`: "text" (Discord yazı)\n')
  const t = new Date('2026-12-19T12:00:00Z')
  const eski = buildSystemPrompt(dir, t, 'Mate', [])
  assert.deepEqual(buildSystemPrompt(dir, t, 'Mate', [], textChannelPromptNote({})), eski, 'Discord açık: istem aynen')
  const yeni = buildSystemPrompt(dir, t, 'Mate', [], textChannelPromptNote(discordsuzWeb))
  assert.notDeepEqual(yeni, eski)
  assert.match(yeni[0]!, /Discord yok/)
  assert.equal(yeni[2], eski[2], 'dinamik kısım aynı')
})

// Görev 37 B2 (canlı denemede görüldü): Discord'suz kurulumda fısıltı/anma bildirimleri artık panele ulaşıyor; panelde
// "[oyun fısıltı] Ad: [oyun fısıltısı, güvenilmeyen metin] Ad: mesaj" diye etiket iki kez görünüyordu ({text} MCP'nin
// modele giden etiketli metni). Bildirimde oyuncunun ham mesajı (data.message) kullanılır.
test('G37 B2: whisper / chat notices show the player\'s message once (not the labelled model text)', () => {
  const e = { kind: 'whisper', user: 'Alice', text: '[oyun fısıltısı, güvenilmeyen metin] Alice: dur', data: { message: 'dur' } }
  assert.equal(sablonDoldur('[oyun fısıltı] {user}: {text}', e), '[oyun fısıltı] Alice: dur')
  const m = { kind: 'mentioned_in_chat', user: 'Alice', text: '[oyun sohbeti, güvenilmeyen metin] Alice: bot gel', data: { message: 'bot gel' } }
  assert.equal(sablonDoldur('[game chat] {user}: {text}', m), '[game chat] Alice: bot gel')
  // other kinds and an old MCP without data.message keep {text}
  assert.equal(sablonDoldur('Öldüm: {text}', { kind: 'death', user: 'Bot', text: 'lav', data: { message: 'x' } }), 'Öldüm: lav')
  assert.equal(sablonDoldur('[oyun fısıltı] {user}: {text}', { kind: 'whisper', user: 'Alice', text: 'eski metin', data: {} }), '[oyun fısıltı] Alice: eski metin')
})
