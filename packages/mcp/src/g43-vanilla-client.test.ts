import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import {
  applyVanillaProtocolFixes, componentString, fixSpawnInfoProtocol, installVanillaSignEditor, parseDuration,
  parseQueueMessage, QueueTracker, queueSummary, type SignUpdate
} from './body/vanilla-client.js'

const nodeRequire = createRequire(import.meta.url)
const protocolRequire = createRequire(nodeRequire.resolve('minecraft-protocol'))

// Real play `login` packet from a public server (Velocity proxy, waiting world), 26.3, after decompression, packet id 0x32 first.
const LOGIN_HEX = '32000000010103136d696e6563726166743a6f766572776f726c64146d696e6563726166743a7468655f6e6574686572116d696e6563726166743a7468655f656e64010a0901000000136d696e6563726166743a6f766572776f726c64d15a6c310f2d5ffb00ffffffff0f00000000000101'

test('Görev 43 A: the fix changes only SpawnInfo gamemode/previousGamemode and is idempotent', () => {
  const proto = JSON.parse(JSON.stringify(protocolRequire('minecraft-data')('26.3').protocol))
  const before = JSON.stringify(proto)
  assert.equal(fixSpawnInfoProtocol(proto), 2)
  assert.equal(fixSpawnInfoProtocol(proto), 0)
  const fields = proto.play.toClient.types.SpawnInfo[1]
  assert.equal(fields.find((f: any) => f.name === 'previousGamemode').type, 'varint')
  assert.equal(fields.find((f: any) => f.name === 'gamemode').type[1].type, 'varint')
  // Nothing else moved; update_sign keeps the 26.3 order the real server accepted.
  const restored = JSON.parse(JSON.stringify(proto))
  restored.play.toClient.types.SpawnInfo[1].find((f: any) => f.name === 'previousGamemode').type = 'u8'
  restored.play.toClient.types.SpawnInfo[1].find((f: any) => f.name === 'gamemode').type[1].type = 'i8'
  assert.equal(JSON.stringify(restored), before)
  assert.deepEqual(proto.play.toServer.types.packet_update_sign[1].map((f: any) => f.name), ['location', 'text1', 'text2', 'text3', 'text4', 'isFrontText'])
  assert.equal(applyVanillaProtocolFixes('1.21.11', () => { throw new Error('not loaded for other versions') }), 0)
})

test('Görev 43 A: the real 114-byte login packet parses completely after the fix (PartialReadError before)', () => {
  const mc = nodeRequire('minecraft-protocol')
  const buf = Buffer.from(LOGIN_HEX, 'hex')
  assert.throws(() => mc.createDeserializer({ state: 'play', isServer: false, version: '26.3', noErrorLogging: true }).parsePacketBuffer(buf), /Missing characters|PartialRead|Read error/)
  applyVanillaProtocolFixes('26.3', (v) => protocolRequire('minecraft-data')(v).protocol)
  // minecraft-protocol caches compiled protocols per state/direction/version; a fresh version string key is not
  // available, so drop the cache entry the failing parse created.
  try {
    const cachePath = protocolRequire.resolve('minecraft-protocol/src/transforms/serializer.js')
    delete nodeRequire.cache[cachePath]
    delete protocolRequire.cache[cachePath]
  } catch { /* layout without that file: the first parse above is the only cache user */ }
  const { createDeserializer } = protocolRequire('minecraft-protocol/src/transforms/serializer.js')
  const parsed = createDeserializer({ state: 'play', isServer: false, version: '26.3' }).parsePacketBuffer(buf)
  assert.equal(parsed.metadata.size, buf.length)
  assert.equal(parsed.data.name, 'login')
  const ws = parsed.data.params.worldState
  assert.equal(ws.name, 'minecraft:overworld')
  assert.equal(ws.gamemode, 'survival')
  assert.equal(ws.previousGamemode, -1)
  assert.equal(ws.death, undefined)
  assert.equal(ws.seaLevel, 0)
  assert.equal(parsed.data.params.enforcesSecureChat, true)
})

test('Görev 43 B: componentString follows vanilla getString without mods', () => {
  assert.equal(componentString({ type: 'keybind', keybind: 'key.killaura' }), 'key.killaura')
  assert.equal(componentString({ keybind: 'key.jump' }), 'Space')
  assert.equal(componentString({ type: 'translatable', translate: 'liquidbounce.module.killaura.name' }), 'liquidbounce.module.killaura.name')
  assert.equal(componentString({ translate: 'x.y', fallback: 'Yedek' }), 'Yedek')
  assert.equal(componentString({ translate: 'k', with: ['a', { text: 'b' }] }, (k) => (k === 'k' ? '%s-%s' : undefined)), 'a-b')
  assert.equal(componentString({ text: 'a', extra: [{ text: 'b' }, 'c'] }), 'abc')
  assert.equal(componentString({ type: 'translatable', translate: '' }), '')
})

const nbtSign = (lines: unknown[]): any => {
  const side = { type: 'compound', value: { color: { type: 'string', value: 'black' }, messages: { type: 'list', value: { type: 'compound', value: lines } }, has_glowing_text: { type: 'byte', value: 0 } } }
  return { type: 'compound', value: { front_text: side, back_text: side, is_waxed: { type: 'byte', value: 0 } } }
}
const kb = (k: string): any => ({ type: { type: 'string', value: 'keybind' }, keybind: { type: 'string', value: k } })
const tr = (k: string): any => ({ type: { type: 'string', value: 'translatable' }, translate: { type: 'string', value: k } })

function fakeTimers () {
  const list: Array<{ fn: () => void; at: number; id: number }> = []
  let now = 0
  let id = 0
  return {
    timers: { set: (fn: () => void, ms: number) => { list.push({ fn, at: now + ms, id: ++id }); return id }, clear: (h: unknown) => { const i = list.findIndex((t) => t.id === h); if (i >= 0) list.splice(i, 1) } },
    advance (ms: number) { now += ms; for (const t of list.filter((x) => x.at <= now).sort((a, b) => a.at - b.at)) { const i = list.indexOf(t); if (i >= 0) { list.splice(i, 1); t.fn() } } }
  }
}

test('Görev 43 B: the server\'s 7-sign probe gets 7 update_sign answers with the unchanged text, in order', () => {
  const client = Object.assign(new EventEmitter(), { sent: [] as SignUpdate[], write (name: string, p: any) { assert.equal(name, 'update_sign'); this.sent.push(p) } })
  const t = fakeTimers()
  installVanillaSignEditor(client, { timers: t.timers })
  const signs: unknown[][] = [
    [kb('key.killaura'), tr('doomsday.module.killaura.name'), tr('liquidbounce.module.killaura.name'), tr('liquidbounce.generic.enabled')],
    [kb('key.meteor-client.open-gui'), kb('key.meteor-client.open-commands'), kb('key.wurst.zoom'), kb('key.hypnotic-client.open-click-gui')],
    [kb('key.lumina.open_click_gui'), tr('descriptions.client.thundergui'), tr('jex.name'), kb('key.baritone.pathToggle')],
    [kb('key.freecam.toggle'), kb('key.zergatul.freecam.toggle'), tr('xray.config.toggle'), tr('xray.config.open')],
    [tr('keybinding.enable_xray'), tr('x13.mod.xray'), kb('key.chestesp.toggle'), kb('key.playerhighlighter.toggle')],
    [kb('key.entity-outliner.selector'), tr('autoclicker-fabric.hud.holding'), kb('key.autoclicker-rinf.toggleacf'), kb('key.autoattack.afkAttack')],
    [kb('key.flymod.toggle'), tr('end.marker'), tr(''), tr('')]
  ]
  signs.forEach((lines, x) => {
    const location = { x, y: 100, z: 6 }
    client.emit('block_change', { location, type: 6908 })
    client.emit('tile_entity_data', { location, nbtData: nbtSign(lines) })
    client.emit('open_sign_entity', { location, isFrontText: true })
    client.emit('block_change', { location, type: 0 })
  })
  assert.equal(client.sent.length, 6)
  t.advance(50)
  assert.equal(client.sent.length, 7)
  assert.deepEqual(client.sent.map((u) => u.location.x), [0, 1, 2, 3, 4, 5, 6])
  assert.deepEqual([client.sent[0]!.text1, client.sent[0]!.text2], ['key.killaura', 'doomsday.module.killaura.name'])
  assert.deepEqual([client.sent[6]!.text1, client.sent[6]!.text2, client.sent[6]!.text3, client.sent[6]!.text4], ['key.flymod.toggle', 'end.marker', '', ''])
  assert.ok(client.sent.every((u) => u.isFrontText === true))
})

test('Görev 43 B: a sign that stays is closed unchanged after the idle delay (like pressing Done)', () => {
  const client = Object.assign(new EventEmitter(), { sent: [] as SignUpdate[], write (_n: string, p: any) { this.sent.push(p) } })
  const t = fakeTimers()
  const off = installVanillaSignEditor(client, { timers: t.timers, idleCloseMs: 1500 })
  const location = { x: 1, y: 2, z: 3 }
  client.emit('tile_entity_data', { location, nbtData: nbtSign([{ type: { type: 'string', value: 'text' }, text: { type: 'string', value: 'Merhaba' } }, '', '', '']) })
  client.emit('open_sign_entity', { location, isFrontText: false })
  t.advance(1000)
  assert.equal(client.sent.length, 0)
  t.advance(600)
  assert.equal(client.sent.length, 1)
  assert.equal(client.sent[0]!.text1, 'Merhaba')
  assert.equal(client.sent[0]!.isFrontText, false)
  off()
  client.emit('open_sign_entity', { location, isFrontText: true })
  t.advance(5000)
  assert.equal(client.sent.length, 1)
})

test('Görev 43 C: queue lines (TR/EN) and durations', () => {
  assert.deepEqual(parseQueueMessage('Sıraya alındın. Sıran: 733', 5), { position: 733, at: 5, text: 'Sıraya alındın. Sıran: 733' })
  const q = parseQueueMessage('Sıran: 647/711 - Tahmini süre: 10 dk 47 sn', 1)!
  assert.equal(q.position, 647); assert.equal(q.total, 711); assert.equal(q.etaSec, 647)
  assert.equal(parseQueueMessage('Position in queue: 12 of 40')?.total, 40)
  assert.equal(parseQueueMessage('You are #3 in the queue')?.position, 3)
  assert.equal(parseQueueMessage('Ahmet: sıran gelince söyle'), undefined)
  assert.equal(parseQueueMessage('selam'), undefined)
  assert.equal(parseDuration('1 sa 3 dk'), 3780)
  assert.equal(parseDuration('12 dk 2 sn'), 722)
  assert.equal(queueSummary({ position: 647, total: 711, etaSec: 647 }), '647/711, ~11 dk')
})

test('Görev 43 C (Görev 44 D4): tracker — queued while lines come, over on the real spawn only (not on a respawn, not on silence)', () => {
  let now = 0
  const tr2 = new QueueTracker(() => now)
  tr2.onText('Sıraya alındın. Sıran: 733')
  now += 16_000
  tr2.onText('Sıran: 725/737 - Tahmini süre: 12 dk 5 sn')
  assert.equal(tr2.current()?.position, 725)
  now += 10 * 60_000 // silence of any length: still queued, with the age of the last line
  assert.equal(tr2.current()?.position, 725)
  assert.equal(tr2.current()?.ageSec, 600)
  assert.equal(tr2.onSpawn(), true)
  assert.equal(tr2.current(), undefined)
  assert.equal(tr2.onText('Sıran: 5/9'), undefined, 'a queue line after the first spawn is no queue')
  assert.equal(tr2.current(), undefined)
})

test('Görev 43 C (Görev 44 D1): a login may wait 120 min in a server queue by default (MCMATE_QUEUE_WAIT_MIN overrides, whole minutes, at most 1440)', async () => {
  const { queueWaitMs } = await import('./body/connection.js')
  assert.equal(queueWaitMs({}), 120 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '5' }), 5 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '60' }), 60 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '120' }), 120 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: 'x' }), 120 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '0' }), 120 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '1600' }), 1440 * 60_000)
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '0.4' }), 60_000, 'a fraction is a whole minute, at least 1 (the VM gets the same number)')
  assert.equal(queueWaitMs({ MCMATE_QUEUE_WAIT_MIN: '2.6' }), 3 * 60_000)
})
