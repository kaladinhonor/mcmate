// Görev 48: server resource pack answered like the vanilla client (accept, download, verify, load).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import {
  installResourcePack, installResourcePackHandler, isPrivateHost, parsePackHash, parsePackUrl, RESOURCE_PACK_STATUS as S,
  type PackFetch
} from './body/resource-pack.js'
import { classifyKick, isPermanentStop } from './kick-policy.js'

const nodeRequire = createRequire(import.meta.url)
const protocolRequire = createRequire(nodeRequire.resolve('minecraft-protocol'))

const UUID = '3f2b1c4e-5a6d-4e7f-8091-a2b3c4d5e6f7'
const PACK = Buffer.from('not really a zip, the bot never parses it')
const SHA1 = createHash('sha1').update(PACK).digest('hex')

function fakeClient (state = 'play') {
  const client: any = Object.assign(new EventEmitter(), {
    state, username: 'PackBot', uuid: '0a1b2c3d-0000-4000-8000-00000000abcd',
    writes: [] as Array<{ name: string; params: any }>,
    write (name: string, params: any) { this.writes.push({ name, params }) }
  })
  return client
}
const results = (client: any): number[] => client.writes.map((w: any) => w.params.result)

function fakeTimers () {
  const list: Array<{ fn: () => void; at: number; id: number }> = []
  let now = 0
  let id = 0
  return {
    timers: { set: (fn: () => void, ms: number) => { list.push({ fn, at: now + ms, id: ++id }); return id }, clear: (h: unknown) => { const i = list.findIndex((t) => t.id === h); if (i >= 0) list.splice(i, 1) } },
    advance (ms: number) { now += ms; for (const t of list.filter((x) => x.at <= now).sort((a, b) => a.at - b.at)) { const i = list.indexOf(t); if (i >= 0) { list.splice(i, 1); t.fn() } } },
    pending: () => list.length
  }
}

async function* chunks (...parts: Buffer[]) { for (const p of parts) yield new Uint8Array(p) }
function ok (body: Buffer | Buffer[], headers: Record<string, string> = {}): any {
  const parts = Array.isArray(body) ? body : [body]
  return { status: 200, headers: { get: (n: string) => headers[n.toLowerCase()] ?? null }, body: chunks(...parts) }
}

interface Rig { client: any; handle: ReturnType<typeof installResourcePackHandler>; calls: Array<{ url: string; headers: Record<string, string>; signal: AbortSignal }>; logs: string[]; t: ReturnType<typeof fakeTimers> }
function rig (fetchImpl: (url: string, n: number, signal: AbortSignal) => Promise<any> | any, extra: Record<string, unknown> = {}, state = 'play'): Rig {
  const client = fakeClient(state)
  const calls: Rig['calls'] = []
  const logs: string[] = []
  const t = fakeTimers()
  const fetch: PackFetch = async (url, init) => { calls.push({ url, headers: init.headers, signal: init.signal }); return fetchImpl(url, calls.length, init.signal) }
  const handle = installResourcePackHandler(client, { version: '26.3', fetch, timers: t.timers, log: (l) => logs.push(l), ...extra })
  return { client, handle, calls, logs, t }
}
const pack = (over: Record<string, unknown> = {}) => ({ uuid: UUID, url: 'https://cdn.example.net/packs/verify.zip?sig=opaque-q123', hash: SHA1, forced: true, promptMessage: undefined, ...over })

test('Görev 48: ACCEPTED, download, DOWNLOADED, SUCCESSFULLY_LOADED in this order, uuid echoed, vanilla headers', async () => {
  const r = rig(() => ok([PACK.subarray(0, 10), PACK.subarray(10)], { 'content-length': String(PACK.length) }))
  r.client.emit('add_resource_pack', pack())
  assert.deepEqual(results(r.client), [S.ACCEPTED], 'ACCEPTED goes out at once, before any byte arrived')
  await r.handle.idle()
  assert.deepEqual(results(r.client), [S.ACCEPTED, S.DOWNLOADED, S.SUCCESSFULLY_LOADED])
  assert.ok(r.client.writes.every((w: any) => w.name === 'resource_pack_receive' && w.params.uuid === UUID), 'the pack uuid is echoed as the wire string')
  assert.equal(r.calls.length, 1)
  assert.equal(r.calls[0]?.url, 'https://cdn.example.net/packs/verify.zip?sig=opaque-q123')
  assert.deepEqual(r.calls[0]?.headers, {
    'User-Agent': 'Minecraft Java/26.3',
    'X-Minecraft-Username': 'PackBot',
    'X-Minecraft-UUID': '0a1b2c3d000040008000' + '00000000abcd',
    'X-Minecraft-Version': '26.3',
    'X-Minecraft-Version-ID': '26.3',
    'X-Minecraft-Pack-Format': '97'
  })
  assert.equal(r.t.pending(), 0, 'no timer is left behind')
})

test('Görev 48: logs show host and status, never the query string', async () => {
  const bad = rig(() => ({ status: 403, headers: { get: () => null }, body: null }))
  bad.client.emit('add_resource_pack', pack())
  await bad.handle.idle()
  const good = rig(() => ok(PACK))
  good.client.emit('add_resource_pack', pack())
  await good.handle.idle()
  const all = [...bad.logs, ...good.logs].join('\n')
  assert.match(all, /cdn\.example\.net/)
  assert.match(all, /HTTP 200/)
  assert.match(all, /http: 403/)
  assert.doesNotMatch(all, /opaque-q123|sig=|verify.zip/)
})

test('Görev 48: SHA-1 given and right (upper case too) loads; wrong hash is FAILED_DOWNLOAD; no hash verifies nothing', async () => {
  const right = rig(() => ok(PACK))
  right.client.emit('add_resource_pack', pack({ hash: SHA1.toUpperCase() }))
  await right.handle.idle()
  assert.deepEqual(results(right.client), [3, 4, 0])

  const wrong = rig(() => ok(PACK))
  wrong.client.emit('add_resource_pack', pack({ hash: 'a'.repeat(40) }))
  await wrong.handle.idle()
  assert.deepEqual(results(wrong.client), [S.ACCEPTED, S.FAILED_DOWNLOAD])

  const none = rig(() => ok(PACK))
  none.client.emit('add_resource_pack', pack({ hash: '' }))
  await none.handle.idle()
  assert.deepEqual(results(none.client), [3, 4, 0])
  assert.equal(parsePackHash('xyz'), undefined)
  assert.equal(parsePackHash(SHA1), SHA1)
})

test('Görev 48: HTTP error, network error and timeout are FAILED_DOWNLOAD after ACCEPTED', async () => {
  const http = rig(() => ({ status: 404, headers: { get: () => null }, body: null }))
  http.client.emit('add_resource_pack', pack())
  await http.handle.idle()
  assert.deepEqual(results(http.client), [3, 2])

  const net = rig(() => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) })
  net.client.emit('add_resource_pack', pack())
  await net.handle.idle()
  assert.deepEqual(results(net.client), [3, 2])
  assert.match(net.logs.join('\n'), /ECONNREFUSED/)

  // The server never answers: the idle timeout aborts the request.
  const stuck = rig((_url, _n, signal) => new Promise((_resolve, reject) => { signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))) }), { idleTimeoutMs: 1000 })
  stuck.client.emit('add_resource_pack', pack())
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(results(stuck.client), [3])
  stuck.t.advance(1000)
  await stuck.handle.idle()
  assert.deepEqual(results(stuck.client), [3, 2])
  assert.match(stuck.logs.join('\n'), /timeout/)
  assert.equal(stuck.t.pending(), 0)
})

test('Görev 48: a URL that is not http(s) is answered INVALID_URL alone, nothing is fetched', async () => {
  for (const url of ['ftp://example.net/p.zip', 'file:///C:/secret.zip', 'not a url', '', undefined]) {
    const r = rig(() => ok(PACK))
    r.client.emit('add_resource_pack', pack({ url }))
    await r.handle.idle()
    assert.deepEqual(results(r.client), [S.INVALID_URL], String(url))
    assert.equal(r.client.writes[0].params.uuid, UUID)
    assert.equal(r.calls.length, 0)
  }
  assert.equal(parsePackUrl('https://a.b/c')?.host, 'a.b')
  assert.equal(parsePackUrl('javascript:alert(1)'), undefined)
})

test('Görev 48: size cap (declared and streamed) is FAILED_DOWNLOAD', async () => {
  const declared = rig(() => ok(PACK, { 'content-length': '5000' }), { maxBytes: 1000 })
  declared.client.emit('add_resource_pack', pack())
  await declared.handle.idle()
  assert.deepEqual(results(declared.client), [3, 2])

  const streamed = rig(() => ok([Buffer.alloc(600), Buffer.alloc(600)]), { maxBytes: 1000 })
  streamed.client.emit('add_resource_pack', pack({ hash: '' }))
  await streamed.handle.idle()
  assert.deepEqual(results(streamed.client), [3, 2])

  const exact = rig(() => ok([Buffer.alloc(500), Buffer.alloc(500)]), { maxBytes: 1000 })
  exact.client.emit('add_resource_pack', pack({ hash: '' }))
  await exact.handle.idle()
  assert.deepEqual(results(exact.client), [3, 4, 0])
})

test('Görev 48: configuration state: same answers, and mineflayer\'s own instant auto-answer is taken away', async () => {
  const r = rig(() => ok(PACK), {}, 'configuration')
  r.client.emit('add_resource_pack', pack())
  await r.handle.idle()
  assert.deepEqual(results(r.client), [3, 4, 0])

  // The real mineflayer plugin, injected on a fake bot: in the configuration state it writes ACCEPTED + LOADED at once.
  const inject = nodeRequire('mineflayer/lib/plugins/resource_pack.js')
  const client = fakeClient('configuration')
  const bot: any = Object.assign(new EventEmitter(), { _client: client, supportFeature: (f: string) => f === 'resourcePackUsesUUID' })
  inject(bot)
  assert.equal(typeof bot.acceptResourcePack, 'function')
  client.emit('add_resource_pack', pack())
  assert.deepEqual(results(client), [3, 0], 'mineflayer alone answers 3, 0 with no download (the bug)')
  client.writes.length = 0
  client.removeAllListeners('add_resource_pack')

  // Same order as connection.ts: our handler first, mineflayer's plugin on `inject_allowed` after it.
  const client2 = fakeClient('configuration')
  const bot2: any = Object.assign(new EventEmitter(), { _client: client2, supportFeature: (f: string) => f === 'resourcePackUsesUUID' })
  const t = fakeTimers()
  // mineflayer's plugin_loader registers its `inject_allowed` listener inside createBot, before connection.ts installs ours.
  bot2.once('inject_allowed', () => inject(bot2))
  const handle = installResourcePack(bot2, client2, { version: '26.3', fetch: async () => ok(PACK), timers: t.timers })
  bot2.emit('inject_allowed')
  assert.equal(client2.listenerCount('add_resource_pack'), 1, 'only our listener is left on add_resource_pack')
  client2.emit('add_resource_pack', pack())
  await handle.idle()
  assert.deepEqual(results(client2), [3, 4, 0], 'one set of answers, in the vanilla order')
})

test('Görev 48: mineflayer already injected: its listeners are removed at install, a manual bot.acceptResourcePack stays', async () => {
  const inject = nodeRequire('mineflayer/lib/plugins/resource_pack.js')
  const client = fakeClient('configuration')
  const bot: any = Object.assign(new EventEmitter(), { _client: client, supportFeature: (f: string) => f === 'resourcePackUsesUUID' })
  inject(bot)
  const t = fakeTimers()
  const handle = installResourcePack(bot, client, { version: '26.3', fetch: async () => ok(PACK), timers: t.timers })
  assert.equal(client.listenerCount('add_resource_pack'), 1)
  assert.equal(client.listenerCount('resource_pack_send'), 1)
  client.emit('add_resource_pack', pack())
  await handle.idle()
  assert.deepEqual(results(client), [3, 4, 0])
  assert.equal(typeof bot.acceptResourcePack, 'function')
})

test('Görev 48: remove_resource_pack during a download cancels it: no further answers', async () => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  async function* slow () { await gate; yield new Uint8Array(PACK) }
  const r = rig(() => ({ status: 200, headers: { get: () => null }, body: slow() }))
  r.client.emit('add_resource_pack', pack({ hash: '' }))
  r.client.emit('remove_resource_pack', { uuid: UUID })
  finish()
  await r.handle.idle()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(results(r.client), [S.ACCEPTED])
  assert.equal(r.calls[0]?.signal.aborted, true)
})

test('Görev 48: two packs are answered separately, each with its own uuid', async () => {
  const other = '9c8d7e6f-1111-4222-8333-444455556666'
  const r = rig((url) => ok(url.includes('two') ? Buffer.from('second') : PACK))
  r.client.emit('add_resource_pack', pack())
  r.client.emit('add_resource_pack', pack({ uuid: other, url: 'https://cdn.example.net/two.zip', hash: createHash('sha1').update('second').digest('hex') }))
  await r.handle.idle()
  const of = (u: string) => r.client.writes.filter((w: any) => w.params.uuid === u).map((w: any) => w.params.result)
  assert.deepEqual(of(UUID), [3, 4, 0])
  assert.deepEqual(of(other), [3, 4, 0])
})

test('Görev 48: legacy resource_pack_send (no uuid) is answered with the hash', async () => {
  const r = rig(() => ok(PACK))
  r.client.emit('resource_pack_send', { url: 'https://cdn.example.net/old.zip', hash: SHA1 })
  await r.handle.idle()
  assert.deepEqual(results(r.client), [3, 4, 0])
  assert.ok(r.client.writes.every((w: any) => w.params.hash === SHA1 && w.params.uuid === undefined))
})

test('Görev 48: pack URLs on loopback / private hosts are refused unless it is the address of the game server', async () => {
  for (const host of ['127.0.0.1', 'localhost', '10.1.2.3', '192.168.0.9', '172.20.0.1', '169.254.169.254', '[::1]', '[fd00::1]', 'srv.localhost']) {
    const r = rig(() => ok(PACK))
    r.client.emit('add_resource_pack', pack({ url: `http://${host}:8080/p.zip` }))
    await r.handle.idle()
    assert.deepEqual(results(r.client), [3, 2], host)
    assert.equal(r.calls.length, 0, host)
  }
  // Görev 50: besides public addresses, only the game server's own address (here loopback) is allowed.
  const allowed = rig(() => ok(PACK), { allowAddresses: () => ['127.0.0.1'] })
  allowed.client.emit('add_resource_pack', pack({ url: 'http://127.0.0.1:8080/p.zip' }))
  await allowed.handle.idle()
  assert.deepEqual(results(allowed.client), [3, 4, 0])
  assert.equal(isPrivateHost('play.example.net'), false)
  assert.equal(isPrivateHost(['8', '8', '8', '8'].join('.')), false)
  assert.equal(isPrivateHost(['172', '32', '0', '1'].join('.')), false)
  assert.equal(isPrivateHost(new URL('http://[::ffff:127.0.0.1]/').hostname), true)
  assert.equal(isPrivateHost(new URL('http://2130706433/').hostname), true)
})

test('Görev 48: uninstall aborts a running download and stops answering', async () => {
  let finish!: () => void
  const gate = new Promise<void>((resolve) => { finish = resolve })
  async function* slow () { await gate; yield new Uint8Array(PACK) }
  const r = rig(() => ({ status: 200, headers: { get: () => null }, body: slow() }))
  r.client.emit('add_resource_pack', pack({ hash: '' }))
  r.handle()
  finish()
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(results(r.client), [S.ACCEPTED])
  assert.equal(r.client.listenerCount('add_resource_pack'), 0)
})

test('Görev 48: 26.3 protocol has the pack packets in both states, and they serialize with the uuid', () => {
  const protocol = protocolRequire('minecraft-data')('26.3').protocol
  for (const state of ['configuration', 'play']) {
    const toClient = protocol[state].toClient.types.packet[1].find((f: any) => f.name === 'name').type[1].mappings
    assert.ok(Object.values(toClient).includes('add_resource_pack'), `${state}: add_resource_pack`)
    assert.ok(Object.values(toClient).includes('remove_resource_pack'), `${state}: remove_resource_pack`)
    const toServer = protocol[state].toServer.types.packet[1].find((f: any) => f.name === 'name').type[1].mappings
    assert.ok(Object.values(toServer).includes('resource_pack_receive'), `${state}: resource_pack_receive`)
    assert.deepEqual(protocol[state].toServer.types.packet_resource_pack_receive?.[1] ?? protocol.configuration.toServer.types.packet_resource_pack_receive[1], [{ name: 'uuid', type: 'UUID' }, { name: 'result', type: 'varint' }])
  }
  const { createSerializer, createDeserializer } = protocolRequire('minecraft-protocol/src/transforms/serializer.js')
  for (const state of ['configuration', 'play']) {
    const out = createSerializer({ state, isServer: false, version: '26.3' }).createPacketBuffer({ name: 'resource_pack_receive', params: { uuid: UUID, result: S.ACCEPTED } })
    const back = createDeserializer({ state, isServer: true, version: '26.3' }).parsePacketBuffer(out)
    assert.equal(back.data.params.uuid, UUID, `${state}: uuid survives (not 16 zero bytes)`)
    assert.equal(back.data.params.result, 3)
    const add = createSerializer({ state, isServer: true, version: '26.3' }).createPacketBuffer({ name: 'add_resource_pack', params: { uuid: UUID, url: 'https://x.y/p.zip', hash: SHA1, forced: true } })
    const parsed = createDeserializer({ state, isServer: false, version: '26.3' }).parsePacketBuffer(add)
    assert.equal(parsed.data.params.uuid, UUID)
    assert.equal(parsed.data.params.hash, SHA1)
  }
})

test('Görev 48: the pack-verification kick stays a verification stop (policy unchanged; the answer above prevents it)', () => {
  const kick = classifyKick('Kaynak paketi doğrulanamadı. Değiştirilmiş istemciler desteklenmez.')
  assert.equal(kick.category, 'verification')
  assert.equal(kick.reconnect, false)
  assert.equal(kick.stopState, 'stopped_verification')
  assert.equal(isPermanentStop(kick.stopState), true)
})
