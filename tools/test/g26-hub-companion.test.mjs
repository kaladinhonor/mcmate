// Release fix 26 (A14a, class 8c/8d): the hub companion's replies to the voice/chat bridge.
//   - POST /say to the bridge carries the bridge's key header; the key comes from the same place the bridge checks
//     it against (the install's newest key file, else MCMATE_EVENT_KEY).
//   - Without a readable key the reply goes without the header; a 401 becomes a clear answer for the model and a
//     line in the hub log (never the key).
//   - reply_to names a hub event id together with the hub start (replyEpoch): an id from before a hub restart is
//     refused instead of being routed to whoever has that number now.
// Only 127.0.0.1; the "bridge" is a small local server with the bridge's key rule. Keys are made up here.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { SAY_KEY_HEADER, bridgeSayKey, bridgeSender, companionFromConfig, createCompanion } from '../mcmate/plugin-companion.mjs'
import { KEY_HEADER, createEventHub } from '../mcmate/event-hub.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-say-'))
const KEY_A = 'A'.repeat(32)
const KEY_B = 'B'.repeat(32)

/** A local stand-in for the bridge's POST /say: the key header is required and compared (the new default). */
async function fakeBridge(key) {
  const seen = []
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const given = req.headers[SAY_KEY_HEADER]
      const ok = given === key
      seen.push({ url: req.url, header: given === undefined ? 'none' : ok ? 'right' : 'wrong', body: raw ? JSON.parse(raw) : null })
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' })
      res.end(JSON.stringify(ok ? { ok: true, durum: 'kuyrukta' } : { ok: false, error: 'key required' }))
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => new Promise((resolve) => { server.closeAllConnections?.(); server.close(resolve) }) }
}

test('A14a: the header name is the bridge\'s; the key is the newest valid key file, else the environment', () => {
  assert.equal(SAY_KEY_HEADER, 'x-mcmate-event-key')
  assert.equal(SAY_KEY_HEADER, KEY_HEADER, 'the same header the event API uses')
  const root = fs.mkdtempSync(path.join(dir, 'root-'))
  assert.equal(bridgeSayKey({ root, env: {} }), null, 'no file, no variable: no key')
  assert.equal(bridgeSayKey({ root, env: { MCMATE_EVENT_KEY: KEY_B } }), KEY_B)
  assert.equal(bridgeSayKey({ root, env: { MCAI_OLAY_ANAHTARI: KEY_B } }), KEY_B, 'Görev 31: the old name still works for one release')
  assert.equal(bridgeSayKey({ root, env: { MCMATE_EVENT_KEY: KEY_A, MCAI_OLAY_ANAHTARI: KEY_B } }), KEY_A, 'the new name wins')
  assert.equal(bridgeSayKey({ root, env: { MCMATE_EVENT_KEY: 'short' } }), null, 'a malformed value is not a key')
  const main = path.join(root, '.runtime', 'olay-anahtari')
  const legacy = path.join(root, 'packages', '.runtime', 'olay-anahtari')
  fs.mkdirSync(path.dirname(main), { recursive: true })
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, `${KEY_B}\n`)
  fs.utimesSync(legacy, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  fs.writeFileSync(main, `${KEY_A}\n`)
  assert.equal(bridgeSayKey({ root, env: { MCMATE_EVENT_KEY: KEY_B } }), KEY_A, 'the newer file wins over the older one and over the variable')
  fs.utimesSync(legacy, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
  assert.equal(bridgeSayKey({ root, env: {} }), KEY_B, 'newest by modification time, like the bridge')
  fs.writeFileSync(legacy, 'not a key\n')
  assert.equal(bridgeSayKey({ root, env: {} }), KEY_A, 'an invalid file is skipped')
  const own = path.join(dir, 'hub-key-file')
  fs.writeFileSync(own, `${KEY_B}\n`)
  fs.utimesSync(own, new Date(Date.now() + 120_000), new Date(Date.now() + 120_000))
  assert.equal(bridgeSayKey({ root, keyFile: own, env: {} }), KEY_B, 'the hub\'s own --key-file is a candidate too')
})

test('A14a: the companion\'s reply reaches a bridge that requires the key; without the header it is refused (the earlier request)', async () => {
  const bridge = await fakeBridge(KEY_A)
  try {
    const withKey = bridgeSender({ url: bridge.url, key: () => KEY_A })
    assert.deepEqual(await withKey({ text: 'hello', channel: 'text' }), { ok: true, status: 200, durum: 'kuyrukta' })
    assert.deepEqual(bridge.seen.at(-1), { url: '/say?bekle=1&ms=1500', header: 'right', body: { text: 'hello', channel: 'text' } })
    // The request as it was before the fix: no header -> the bridge's new default refuses it.
    const noKey = bridgeSender({ url: bridge.url })
    assert.deepEqual(await noKey({ text: 'hello', channel: 'text' }), { ok: false, status: 401, error: 'key', keySent: false })
    assert.equal(bridge.seen.at(-1).header, 'none')
    assert.deepEqual(await bridgeSender({ url: bridge.url, key: () => KEY_B })({ text: 'x', channel: 'text' }), { ok: false, status: 401, error: 'key', keySent: true })
    // A key reader that throws must not break the reply path: sent without the header.
    assert.equal((await bridgeSender({ url: bridge.url, key: () => { throw new Error('unreadable') } })({ text: 'x', channel: 'text' })).status, 401)
    assert.equal(bridge.seen.at(-1).header, 'none')
  } finally { await bridge.close() }
})

test('A14a: a refused key is a clear answer for the model and one log line (no key in it), not a silent failure', async () => {
  const bridge = await fakeBridge(KEY_A)
  let at = 1_000_000
  const logs = []
  try {
    const hub = createEventHub({ port: 0, env: {} })
    const companion = createCompanion({ push: hub.push, events: hub.events, epoch: hub.epoch, now: () => at, log: (l) => logs.push(l), bridgeState: () => ({ state: 'started' }), say: bridgeSender({ url: bridge.url, key: () => null }) })
    const say = companion.routes['POST /say']
    const r = await say({ text: 'hello' })
    assert.equal(r.body.ok, false)
    assert.equal(r.body.code, 'BRIDGE_FAILED')
    assert.match(r.body.message, /refused the reply key \(HTTP 401\)/)
    assert.equal(logs.length, 1)
    assert.match(logs[0], /POST \/say key could not be read, sent without it \(HTTP 401\)/)
    assert.doesNotMatch(logs[0], /REQUIRE_KEY/, 'the removed switch is not suggested')
    await say({ text: 'again' })
    assert.equal(logs.length, 1, 'at most one line a minute')
    at += 61_000
    assert.equal(await companion.notify({ source: 'game', kind: 'death', text: 'fell' }), false)
    assert.equal(logs.length, 2, 'the model-free notices report it too')
    assert.ok(companion.log().some((e) => e.kind === 'say' && e.status === 401 && e.error === 'key'), 'and it is in GET /status')
    assert.ok(!JSON.stringify([logs, companion.log(), r.body]).includes(KEY_A))
  } finally { await bridge.close() }
})

test('A14a: companionFromConfig wires the install\'s key file to the bridge sender', async () => {
  const root = fs.mkdtempSync(path.join(dir, 'install-'))
  const keyFile = path.join(root, '.runtime', 'olay-anahtari')
  fs.mkdirSync(path.dirname(keyFile), { recursive: true })
  fs.writeFileSync(keyFile, `${KEY_A}\n`)
  const state = path.join(root, '.runtime', 'plugin-bridge.json')
  fs.writeFileSync(state, JSON.stringify({ state: 'started' }))
  const sent = []
  const fetchImpl = async (url, init) => { sent.push({ url: String(url), headers: init.headers }); return { ok: true, status: 200, json: async () => ({ ok: true }) } }
  const hub = createEventHub({ port: 0, env: {} })
  const { companion } = await companionFromConfig({ root, config: {}, push: hub.push, events: hub.events, env: {}, bridgeStateFile: state, bridgeUrl: 'http://127.0.0.1:1', fetchImpl, epoch: hub.epoch, keyFile })
  const r = await companion.routes['POST /say']({ text: 'hello' })
  assert.equal(r.body.ok, true)
  assert.equal(sent[0].headers[SAY_KEY_HEADER], KEY_A)
  assert.equal(sent[0].headers['x-mcai-olay'], KEY_A, 'Görev 31: the old header name too for one release (a bridge one release older)')
  // The key file is read for each reply: after a service restart the new key is used at once.
  fs.writeFileSync(keyFile, `${KEY_B}\n`)
  await companion.routes['POST /say']({ text: 'again' })
  assert.equal(sent[1].headers[SAY_KEY_HEADER], KEY_B)
  // No key anywhere: the reply still goes out, without the header.
  fs.rmSync(keyFile)
  await companion.routes['POST /say']({ text: 'third' })
  assert.equal(SAY_KEY_HEADER in sent[2].headers, false)
  assert.equal('x-mcai-olay' in sent[2].headers, false)
})

test('8c: reply_to from before a hub restart is refused; with the current epoch (or none, as older MCP servers send) it is routed', async () => {
  const sent = []
  // The restarted hub: its #1 is another person's message in another chat.
  const hub = createEventHub({ port: 0, env: {} })
  hub.push({ source: 'chat', channel: 'telegram', user: 'Carol', text: 'hi', verifiedFriend: true, istekId: 'req-carol-1' })
  const companion = createCompanion({ push: hub.push, events: hub.events, epoch: hub.epoch, bridgeState: () => ({ state: 'started' }), say: async (b) => { sent.push(b); return { ok: true, status: 200 } } })
  const say = companion.routes['POST /say']
  // The MCP answers "its" #1, which it read from the previous hub start (Bob's message).
  const stale = await say({ text: 'here you go Bob', replyTo: 1, replyEpoch: 'previous-start' })
  assert.deepEqual([stale.body.ok, stale.body.code], [false, 'SAY_STALE_EVENT'])
  assert.match(stale.body.message, /answer without reply_to/)
  assert.equal(sent.length, 0, 'nothing went to Carol\'s chat')
  const ok = await say({ text: 'hello Carol', replyTo: 1, replyEpoch: hub.epoch })
  assert.deepEqual(ok.body, { ok: true, channel: 'text', replyTo: 1, replyEpoch: hub.epoch })
  assert.equal(sent[0].istekId, 'req-carol-1')
  // An older MCP server sends no replyEpoch: the earlier lookup by number.
  const old = await say({ text: 'hello', replyTo: 1 })
  assert.equal(old.body.ok, true)
  assert.equal(sent.length, 2)
  // Without an epoch on the hub side (a companion built without one) nothing is refused.
  const plain = createCompanion({ push: hub.push, events: hub.events, bridgeState: () => ({ state: 'started' }), say: async (b) => { sent.push(b); return { ok: true, status: 200 } } })
  assert.equal((await plain.routes['POST /say']({ text: 'x', replyTo: 1, replyEpoch: 'whatever' })).body.ok, true)
})
