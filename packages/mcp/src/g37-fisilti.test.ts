// Görev 37 B3 (G36 duman testi bulgusu): fısıltıyla yazılan "dur" bota ulaşmıyordu. Canlı tanı (test-sonuclari/g37):
// offline Paper 26.3 sunucusunda `/msg <bot> dur` alıcıya `profileless_chat` paketiyle gelir (chat type
// msg_command_incoming). minecraft-protocol bunu gönderen UUID'si olmadan `playerChat` olarak yayar; mineflayer
// 'whisper' olayını çıkarır ama 'message' olayında sender yoktur. MCP gönderen kimliğini doğrulayamadığı için
// fısıltıyı identityVerified:false ile işaretliyor, bildirici de (A06-7) doğrulanmamış fısıltıyı atıyordu.
// Gönderen UUID'si paketin sunucunun yazdığı ad alanında (hover_event show_entity) durur; oyuncu bu alanı
// değiştiremez (mesaj metni ayrı alandadır). Doğrulama yine tab listesindeki hesaptan geçer.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { Vec3 } from 'vec3'
import { MineflayerBody } from './mineflayer-body.js'
import { attachEvents } from './body/events.js'
import { GameEventNotifier } from './game-events.js'
import { whisperSenderUuid } from './body/whisper-sender.js'
import type { WorldEvent } from './contracts.js'

const ALICE_UUID = 'c6fbbc16-9f3e-3d84-83f1-d193adbee13c'
// Canlıda görülen biçim (prismarine-nbt tipli bileşik): UUID dört işaretli 32 bitlik tamsayı.
const ALICE_INTS = [-956580842, -1623310972, -2081304173, -1379999428]

function adBileseni(name: string, uuidInts: number[] | null = ALICE_INTS): unknown {
  const value: Record<string, unknown> = {
    insertion: { type: 'string', value: name },
    text: { type: 'string', value: name }
  }
  if (uuidInts) {
    value.hover_event = {
      type: 'compound',
      value: {
        name: { type: 'string', value: name },
        id: { type: 'string', value: 'minecraft:player' },
        action: { type: 'string', value: 'show_entity' },
        uuid: { type: 'intArray', value: uuidInts }
      }
    }
  }
  return { type: 'compound', value }
}

const REGISTRY = {
  chatFormattingById: {
    1: { name: 'minecraft:chat' },
    2: { name: 'minecraft:msg_command_incoming' },
    3: { name: 'minecraft:msg_command_outgoing' },
    4: { name: 'minecraft:say_command' }
  }
}

function fisiltiBotu(players: Record<string, { uuid: string, username: string }>) {
  const body = new MineflayerBody({ host: '127.0.0.1', port: 1, username: 'MateG37', auth: 'offline', version: '26.3' })
  const bot: any = new EventEmitter()
  bot.username = 'MateG37'
  bot._client = Object.assign(new EventEmitter(), { write: () => undefined })
  bot.registry = REGISTRY
  bot.entity = { position: new Vec3(0.5, 64, 0.5), eyeHeight: 1.62 }
  bot.entities = {}
  bot.players = players
  bot.game = { dimension: 'overworld', minY: -64 }
  bot.inventory = { items: () => [], slots: [] }
  bot.health = 20
  bot.food = 20
  bot.blockAt = () => ({ name: 'air' })
  body.bot = bot
  // minecraft-protocol + mineflayer sırası (canlıdaki gibi): istemci oluşturulurken kaydolan dinleyici paketi
  // playerChat'e çevirir, mineflayer önce 'message' (sender yok), sonra metin kalıbıyla 'whisper' yayar.
  bot._client.on('profileless_chat', (packet: any) => {
    const ad = String(packet.name?.value?.text?.value ?? '?')
    const metin = String(packet.message?.value ?? '')
    bot.emit('message', { toString: () => `${ad} whispers to you: ${metin}` }, 'chat', undefined, false)
    if (packet.whisperText !== false) bot.emit('whisper', packet.parsedName ?? ad, metin)
  })
  bot._client.on('player_chat', (packet: any) => {
    bot.emit('message', { toString: () => `<${packet.name}> ${packet.text}` }, 'chat', packet.senderUuid, false)
    bot.emit('chat', packet.name, packet.text)
  })
  attachEvents(body, bot)
  return { body, bot }
}

const fisiltilar = (body: MineflayerBody) => body.eventBuffer.filter((e) => e.type === 'whisper')

test('G37 B3: a whisper from a player in the tab list (profileless_chat, UUID in the sender name) is verified', () => {
  const { body, bot } = fisiltiBotu({ Alice: { uuid: ALICE_UUID, username: 'Alice' } })
  bot._client.emit('profileless_chat', { message: { type: 'string', value: 'dur' }, type: { chatType: 2 }, name: adBileseni('Alice') })
  const w = fisiltilar(body)
  assert.equal(w.length, 1)
  assert.equal(w[0]!.subject, 'Alice')
  assert.equal(w[0]!.payload.message, 'dur')
  assert.equal(w[0]!.payload.identityVerified, true, 'fısıltının göndereni tab listesindeki UUID ile doğrulanmalı')
})

test('G37 B3: no UUID, an unknown UUID, or a chat type that is not an incoming whisper stays unverified', () => {
  const { body, bot } = fisiltiBotu({ Alice: { uuid: ALICE_UUID, username: 'Alice' } })
  // ad bileşeninde UUID yok
  bot._client.emit('profileless_chat', { message: { type: 'string', value: 'dur' }, type: { chatType: 2 }, name: adBileseni('Alice', null) })
  // tab listesinde olmayan UUID
  bot._client.emit('profileless_chat', { message: { type: 'string', value: 'dur' }, type: { chatType: 2 }, name: adBileseni('Alice', [1, 2, 3, 4]) })
  // fısıltı değil (/say): metin kalıbı fısıltıya benzese de kimlik fısıltıya taşınmaz
  bot._client.emit('profileless_chat', { message: { type: 'string', value: 'dur' }, type: { chatType: 4 }, name: adBileseni('Alice') })
  const w = fisiltilar(body)
  assert.equal(w.length, 3)
  for (const e of w) assert.equal(e.payload.identityVerified, false, JSON.stringify(e.payload))
})

test('G37 B3: the sender UUID is used only for the whisper it came with (a later system line does not inherit it)', () => {
  const { body, bot } = fisiltiBotu({ Alice: { uuid: ALICE_UUID, username: 'Alice' } })
  // a profileless packet with no whisper parse, then a plugin-formatted system line that the whisper regex parses
  bot._client.emit('profileless_chat', { message: { type: 'string', value: 'merhaba' }, type: { chatType: 2 }, name: adBileseni('Alice'), whisperText: false })
  bot.emit('message', { toString: () => 'Alice whispers to you: dur' }, 'system', null)
  bot.emit('whisper', 'Alice', 'dur')
  const w = fisiltilar(body)
  assert.equal(w.length, 1)
  assert.equal(w[0]!.payload.identityVerified, false)
})

test('G37 B3: a signed/public player_chat keeps its own sender UUID path (unchanged)', () => {
  const { body, bot } = fisiltiBotu({ Alice: { uuid: ALICE_UUID, username: 'Alice' } })
  bot._client.emit('player_chat', { senderUuid: ALICE_UUID, name: 'Alice', text: 'MateG37 dur' })
  const c = body.eventBuffer.filter((e) => e.type === 'chat')
  assert.equal(c.length, 1)
  assert.equal(c[0]!.payload.identityVerified, true)
})

test('G37 B3: whisperSenderUuid reads the typed NBT, plain JSON and string forms; refuses other chat types', () => {
  assert.equal(whisperSenderUuid(REGISTRY, { type: { chatType: 2 }, name: adBileseni('Alice') }), ALICE_UUID)
  const plain = { text: 'Alice', hover_event: { action: 'show_entity', id: 'minecraft:player', uuid: ALICE_UUID } }
  assert.equal(whisperSenderUuid(REGISTRY, { type: { chatType: 2 }, name: plain }), ALICE_UUID)
  assert.equal(whisperSenderUuid(REGISTRY, { type: { chatType: 2 }, name: JSON.stringify({ text: 'Alice', hoverEvent: { action: 'show_entity', contents: { type: 'minecraft:player', id: ALICE_UUID } } }) }), ALICE_UUID)
  assert.equal(whisperSenderUuid(REGISTRY, { type: 2, name: plain }), ALICE_UUID)
  assert.equal(whisperSenderUuid(REGISTRY, { type: { chatType: 1 }, name: plain }), undefined, 'public chat type')
  assert.equal(whisperSenderUuid(REGISTRY, { type: { chatType: 3 }, name: plain }), undefined, 'outgoing whisper (the bot wrote it)')
  assert.equal(whisperSenderUuid({}, { type: { chatType: 2 }, name: plain }), undefined, 'unknown chat type registry')
  assert.equal(whisperSenderUuid(REGISTRY, { type: { chatType: 2 }, name: { text: 'Alice', hover_event: { action: 'show_text', value: ALICE_UUID } } }), undefined)
  assert.equal(whisperSenderUuid(REGISTRY, { type: { chatType: 2 }, name: { text: 'Alice', hover_event: { action: 'show_entity', id: 'minecraft:zombie', uuid: ALICE_UUID } } }), undefined, 'not a player')
  assert.equal(whisperSenderUuid(REGISTRY, { type: { chatType: 2 }, name: 'not json' }), undefined)
})

// Bildirici: doğrulanmış arkadaşın fısıltısı (ad anılmasa da) süpervizöre gider; doğrulanmamış ya da yabancı gitmez.
function itilen(olaylar: Array<{ from: string, text: string, verified: boolean }>): Array<{ user: string, message: string }> {
  const out: Array<{ user: string, message: string }> = []
  let t = 1_000_000
  const n = new GameEventNotifier({ friends: ['Alice'], botName: () => 'MateG37', push: (e) => { if (e.kind === 'whisper') out.push({ user: e.user, message: String((e.data as any).message) }) }, now: () => t })
  n.markConnected(t)
  t += 60_000
  for (const o of olaylar) {
    n.handleEvent({ id: o.text, type: 'whisper', at: t, subject: o.from, payload: { message: o.text, identityVerified: o.verified } } as unknown as WorldEvent)
    t += 1_000
  }
  return out
}

test('G37 B3: a verified friend\'s whisper reaches the supervisor without the bot\'s name; others do not', () => {
  assert.deepEqual(itilen([
    { from: 'Alice', text: 'dur', verified: true },
    { from: 'Alice', text: 'odun topla', verified: true },
    { from: 'Alice', text: 'dur', verified: false },
    { from: 'Eve', text: 'dur', verified: true }
  ]), [{ user: 'Alice', message: 'dur' }, { user: 'Alice', message: 'odun topla' }])
})
