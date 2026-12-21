// Görev 50 (Codex 17): resource pack downloads reach public addresses only, checked where the socket connects.
// Fake DNS + fake network layer (the fake transport resolves names through init.lookup, like net.connect), and the
// real Node http transport against a local server with a fake DNS. No real DNS query, no internet connection.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer, type IncomingHttpHeaders } from 'node:http'
import { isIP, type AddressInfo } from 'node:net'
import {
  installResourcePackHandler, isBlockedAddress, normalizeAddress, PACK_MAX_REDIRECTS,
  type PackDnsLookup, type PackFetch, type ResourcePackOptions
} from './body/resource-pack.js'

const UUID = '3f2b1c4e-5a6d-4e7f-8091-a2b3c4d5e6f7'
const PACK = Buffer.from('pack bytes, never parsed')
// RFC 5737 documentation ranges stand in for public addresses (never routed, never real servers).
const PUB = ['203', '0', '113', '10'].join('.')
const PUB2 = ['198', '51', '100', '7'].join('.')
const LAN = ['192', '168', '1', '20'].join('.')
const LAN2 = ['192', '168', '1', '21'].join('.')

function fakeClient (): any {
  return Object.assign(new EventEmitter(), {
    username: 'PackBot', uuid: '0a1b2c3d-0000-4000-8000-00000000abcd', writes: [] as any[],
    write (this: any, name: string, params: any) { this.writes.push({ name, params }) }
  })
}
const results = (client: any): number[] => client.writes.map((w: any) => w.params.result)
async function * chunks (b: Buffer) { yield new Uint8Array(b) }
const ok = (): any => ({ status: 200, headers: { get: () => null }, body: chunks(PACK) })
const redirect = (location: string, status = 302): any => ({ status, headers: { get: (n: string) => n.toLowerCase() === 'location' ? location : null }, body: null })

interface Connect { url: string; host: string; address: string; headers: Record<string, string>; redirect: string }
function fakeNet (dns: Record<string, string[]>, respond: (url: string, n: number) => any) {
  const connects: Connect[] = []
  const dnsCalls: string[] = []
  const dnsLookup: PackDnsLookup = async (h) => {
    dnsCalls.push(h)
    const list = dns[h]
    if (!list) throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' })
    return list.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }))
  }
  const fetch: PackFetch = async (url, init) => {
    const u = new URL(url)
    const host = u.hostname.replace(/^\[|\]$/g, '')
    // Like net.connect: an IP literal goes straight to the socket, a name only through init.lookup.
    const address = isIP(host)
      ? host
      : await new Promise<string>((resolve, reject) => init.lookup(host, { all: true }, (err: unknown, list: Array<{ address: string }>) => { if (err) reject(err); else resolve(list[0]!.address) }))
    connects.push({ url, host: u.host, address, headers: init.headers, redirect: init.redirect })
    return respond(url, connects.length)
  }
  return { connects, dnsCalls, dnsLookup, fetch }
}

async function run (url: string, net: ReturnType<typeof fakeNet>, extra: Partial<ResourcePackOptions> = {}) {
  const client = fakeClient()
  const logs: string[] = []
  const handle = installResourcePackHandler(client, { version: '26.3', fetch: net.fetch, dnsLookup: net.dnsLookup, log: (l) => logs.push(l), ...extra })
  client.emit('add_resource_pack', { uuid: UUID, url, hash: '' })
  await handle.idle()
  handle()
  return { results: results(client), logs: logs.join('\n') }
}

test('Görev 50: a public name connects to the vetted address, the URL keeps the name', async () => {
  const net = fakeNet({ 'cdn.example.net': [PUB] }, ok)
  const r = await run('https://cdn.example.net/p.zip?sig=opaque-q9', net)
  assert.deepEqual(r.results, [3, 4, 0])
  assert.equal(net.connects.length, 1)
  assert.equal(net.connects[0]?.address, PUB)
  assert.equal(net.connects[0]?.host, 'cdn.example.net')
  assert.equal(net.connects[0]?.redirect, 'manual')
  assert.deepEqual(net.dnsCalls, ['cdn.example.net'])
  assert.doesNotMatch(r.logs, /opaque-q9|sig=/)
})

test('Görev 50: a public name that resolves to a private address (or a mix) is refused, no connection', async () => {
  for (const answer of [['10.0.0.5'], ['127.0.0.1'], ['169.254.169.254'], ['::1'], ['fd00::5'], ['::ffff:10.0.0.5'], [PUB, '192.168.0.9']]) {
    const net = fakeNet({ 'cdn.example.net': answer }, ok)
    const r = await run('https://cdn.example.net/p.zip', net)
    assert.deepEqual(r.results, [3, 2], answer.join(','))
    assert.equal(net.connects.length, 0, answer.join(','))
    assert.match(r.logs, /failed \(private\)/)
  }
  const nx = fakeNet({}, ok)
  assert.deepEqual((await run('https://nowhere.example.net/p.zip', nx)).results, [3, 2], 'unresolvable: FAILED_DOWNLOAD')
  assert.equal(nx.connects.length, 0)
})

test('Görev 50: literal private / loopback / special addresses are refused before any connection', async () => {
  for (const host of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.0.9', ['100', '64', '0', '1'].join('.'), '169.254.169.254', '0.0.0.0', ['224', '0', '0', '1'].join('.'), ['255', '255', '255', '255'].join('.'),
    ['198', '18', '0', '1'].join('.'), '[::1]', '[::]', '[fd12:3456::1]', '[fc00::1]', '[fe80::1]', '[fec0::1]', '[ff02::1]', '[::ffff:10.0.0.1]', '[::ffff:7f00:1]',
    '[2002:c0a8:101::1]', '[64:ff9b::a00:1]', '[2001::1]', 'localhost', 'srv.localhost', '2130706433']) {
    const net = fakeNet({}, ok)
    const r = await run(`http://${host}:8080/p.zip`, net)
    assert.deepEqual(r.results, [3, 2], host)
    assert.equal(net.connects.length, 0, host)
    assert.equal(net.dnsCalls.length, 0, host)
  }
  const pub = fakeNet({}, ok)
  assert.deepEqual((await run(`http://${PUB}:8080/p.zip`, pub)).results, [3, 4, 0], 'a public literal is fine')
  assert.equal(pub.connects[0]?.address, PUB)
})

test('Görev 50: address classification (IPv4, IPv6, mapped, 6to4)', () => {
  for (const a of ['10.0.0.1', '127.8.8.8', '::1', '::', 'fd00::1', 'fe80::1%eth0', '::ffff:192.168.1.1', '::ffff:c0a8:101', '2002:7f00:1::', 'ff05::2', '100::1', 'not-an-ip', '']) {
    assert.equal(isBlockedAddress(a), true, a)
  }
  for (const a of [PUB, PUB2, '2001:db8::1', '2001:db8:0:1::2', `::ffff:${PUB}`]) assert.equal(isBlockedAddress(a), false, a)
  assert.equal(normalizeAddress('::FFFF:127.0.0.1'), '127.0.0.1')
  assert.equal(normalizeAddress('[::1]'), '0:0:0:0:0:0:0:1')
  assert.equal(normalizeAddress('fe80::1%12'), 'fe80:0:0:0:0:0:0:1')
})

test('Görev 50: redirects are followed by hand and every target is checked', async () => {
  const toLiteral = fakeNet({ 'cdn.example.net': [PUB] }, (_u, n) => n === 1 ? redirect('http://10.0.0.7/p.zip') : ok())
  assert.deepEqual((await run('https://cdn.example.net/p.zip', toLiteral)).results, [3, 2])
  assert.equal(toLiteral.connects.length, 1, 'the private literal target is never connected')

  const toName = fakeNet({ 'cdn.example.net': [PUB], 'files.example.org': ['192.168.5.5'] }, (_u, n) => n === 1 ? redirect('https://files.example.org/p.zip', 307) : ok())
  assert.deepEqual((await run('https://cdn.example.net/p.zip', toName)).results, [3, 2])
  assert.equal(toName.connects.length, 1, 'a name that resolves private is never connected')

  const bad = fakeNet({ 'cdn.example.net': [PUB] }, () => redirect('file:///C:/secret.zip'))
  assert.deepEqual((await run('https://cdn.example.net/p.zip', bad)).results, [3, 2])
  assert.equal(bad.connects.length, 1)

  const relative = fakeNet({ 'cdn.example.net': [PUB] }, (_u, n) => n === 1 ? redirect('/real/p.zip', 301) : ok())
  assert.deepEqual((await run('https://cdn.example.net/p.zip', relative)).results, [3, 4, 0])
  assert.equal(relative.connects[1]?.url, 'https://cdn.example.net/real/p.zip')
})

test('Görev 50: redirect hop limit', async () => {
  const endless = fakeNet({ 'cdn.example.net': [PUB] }, (_u, n) => redirect(`/hop${n}`))
  const r = await run('https://cdn.example.net/p.zip', endless)
  assert.deepEqual(r.results, [3, 2])
  assert.equal(endless.connects.length, PACK_MAX_REDIRECTS + 1)
  assert.match(r.logs, /redirect: too many/)

  const five = fakeNet({ 'cdn.example.net': [PUB] }, (_u, n) => n <= PACK_MAX_REDIRECTS ? redirect(`/hop${n}`) : ok())
  assert.deepEqual((await run('https://cdn.example.net/p.zip', five)).results, [3, 4, 0])
})

test('Görev 50: identity headers stay with the original origin, never after a cross-origin hop', async () => {
  const net = fakeNet({ 'cdn.example.net': [PUB], 'mirror.example.org': [PUB2] }, (_u, n) =>
    n === 1 ? redirect('https://cdn.example.net/b.zip') : n === 2 ? redirect('https://mirror.example.org/c.zip') : n === 3 ? redirect('https://cdn.example.net/d.zip') : ok())
  assert.deepEqual((await run('https://cdn.example.net/a.zip', net)).results, [3, 4, 0])
  const who = net.connects.map((c) => [c.headers['X-Minecraft-Username'], c.headers['X-Minecraft-UUID']])
  assert.deepEqual(who[0], ['PackBot', '0a1b2c3d000040008000' + '00000000abcd'])
  assert.deepEqual(who[1], who[0], 'same origin: still sent')
  assert.deepEqual(who[2], [undefined, undefined], 'other host: not sent')
  assert.deepEqual(who[3], [undefined, undefined], 'not sent again after the cross-origin hop')
  assert.equal(net.connects[2]?.address, PUB2)
  assert.equal(net.connects[2]?.headers['X-Minecraft-Version'], '26.3')
  const port = fakeNet({ 'cdn.example.net': [PUB] }, (_u, n) => n === 1 ? redirect('https://cdn.example.net:8443/b.zip') : ok())
  await run('https://cdn.example.net/a.zip', port)
  assert.equal(port.connects[1]?.headers['X-Minecraft-Username'], undefined, 'another port is another origin')
})

test('Görev 50: game server on the LAN: only its own address is allowed, not every private one', async () => {
  const allowAddresses = () => [LAN]
  const own = fakeNet({}, ok)
  assert.deepEqual((await run(`http://${LAN}:8080/p.zip`, own, { allowAddresses })).results, [3, 4, 0])
  const other = fakeNet({}, ok)
  assert.deepEqual((await run(`http://${LAN2}:8080/p.zip`, other, { allowAddresses })).results, [3, 2])
  assert.equal(other.connects.length, 0)
  const byName = fakeNet({ 'mc.example.net': [LAN] }, ok)
  assert.deepEqual((await run('http://mc.example.net/p.zip', byName, { allowAddresses })).results, [3, 4, 0])
  assert.equal(byName.connects[0]?.address, LAN)
  const mixed = fakeNet({ 'mc.example.net': [LAN, LAN2] }, ok)
  assert.deepEqual((await run('http://mc.example.net/p.zip', mixed, { allowAddresses })).results, [3, 2])
  const loop = fakeNet({}, ok)
  assert.deepEqual((await run('http://127.0.0.1:8080/p.zip', loop, { allowAddresses })).results, [3, 2], 'a LAN server does not open loopback')
  // A server on this machine (mapped form as a socket reports it): loopback, `localhost` included, is the same machine.
  const local = () => ['::ffff:127.0.0.1']
  const lh = fakeNet({ localhost: ['::1', '127.0.0.1'] }, ok)
  assert.deepEqual((await run('http://localhost:8080/p.zip', lh, { allowAddresses: local })).results, [3, 4, 0])
  assert.equal(lh.connects[0]?.address, '::1')
  const lan = fakeNet({}, ok)
  assert.deepEqual((await run(`http://${LAN}/p.zip`, lan, { allowAddresses: local })).results, [3, 2], 'a local server does not open the LAN')
})

test('Görev 50: explicit allowlist of host names (MCMATE_RESOURCE_PACK_ALLOW_HOSTS)', async () => {
  const net = fakeNet({ 'packs.lan.example.net': ['10.9.9.9'] }, ok)
  assert.deepEqual((await run('http://packs.lan.example.net/p.zip', net, { allowHosts: ['Packs.Lan.Example.Net'] })).results, [3, 4, 0])
  const other = fakeNet({ 'other.example.net': ['10.9.9.9'] }, ok)
  assert.deepEqual((await run('http://other.example.net/p.zip', other, { allowHosts: ['packs.lan.example.net'] })).results, [3, 2])
})

test('Görev 50: an early refusal releases the response body (HTTP error, declared size)', async () => {
  let destroyed = 0
  const nodeBody = { destroy: () => { destroyed++ } }
  const http = fakeNet({ 'cdn.example.net': [PUB] }, () => ({ status: 403, headers: { get: () => null }, body: nodeBody }))
  assert.deepEqual((await run('https://cdn.example.net/p.zip', http)).results, [3, 2])
  assert.equal(destroyed, 1)
  let cancelled = 0
  const big = fakeNet({ 'cdn.example.net': [PUB] }, () => ({ status: 200, headers: { get: (n: string) => n === 'content-length' ? '5000' : null }, body: { cancel: async () => { cancelled++ } } }))
  assert.deepEqual((await run('https://cdn.example.net/p.zip', big, { maxBytes: 1000 })).results, [3, 2])
  assert.equal(cancelled, 1)
})

// ------------------------------------------------------------- the real Node transport (local server, fake DNS)

async function localServer (handler: (path: string, headers: IncomingHttpHeaders) => { status: number; headers?: Record<string, string>; body?: Buffer }) {
  const seen: Array<{ path: string; headers: IncomingHttpHeaders }> = []
  let sockets = 0
  const server = createServer((req, res) => {
    seen.push({ path: req.url ?? '', headers: req.headers })
    const r = handler(req.url ?? '', req.headers)
    res.writeHead(r.status, r.headers ?? {})
    res.end(r.body ?? '')
  })
  server.on('connection', () => { sockets++ })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as AddressInfo).port
  return { port, seen, sockets: () => sockets, close: () => new Promise<void>((resolve) => server.close(() => resolve())) }
}
const fakeDns = (map: Record<string, string>): PackDnsLookup => async (h) => { const a = map[h]; if (!a) throw Object.assign(new Error('nx'), { code: 'ENOTFOUND' }); return [{ address: a, family: 4 }] }

async function realRun (url: string, extra: Partial<ResourcePackOptions>) {
  const client = fakeClient()
  const logs: string[] = []
  const handle = installResourcePackHandler(client, { version: '26.3', log: (l) => logs.push(l), ...extra })
  client.emit('add_resource_pack', { uuid: UUID, url, hash: '' })
  await handle.idle()
  handle()
  return { results: results(client), logs: logs.join('\n') }
}

test('Görev 50: real transport: a name resolving to loopback is refused and the server sees no connection', async () => {
  const s = await localServer(() => ({ status: 200, body: PACK }))
  try {
    const r = await realRun(`http://pack.example.net:${s.port}/p.zip`, { dnsLookup: fakeDns({ 'pack.example.net': '127.0.0.1' }) })
    assert.deepEqual(r.results, [3, 2])
    assert.match(r.logs, /private/)
    const lit = await realRun(`http://127.0.0.1:${s.port}/p.zip`, {})
    assert.deepEqual(lit.results, [3, 2])
    assert.equal(s.sockets(), 0, 'no TCP connection was made')
  } finally { await s.close() }
})

test('Görev 50: real transport: the socket goes to the vetted address, Host keeps the name, cross-host redirect drops identity', async () => {
  const s = await localServer(() => ({ status: 200, body: PACK }))
  try {
    const dnsLookup = fakeDns({ 'pack.example.net': '127.0.0.1', 'other.example.org': '127.0.0.1' })
    const r = await realRun(`http://pack.example.net:${s.port}/p.zip`, { dnsLookup, allowAddresses: () => ['127.0.0.1'] })
    assert.deepEqual(r.results, [3, 4, 0], r.logs)
    assert.equal(s.seen[0]?.headers.host, `pack.example.net:${s.port}`)
    assert.equal(s.seen[0]?.headers['x-minecraft-username'], 'PackBot')
  } finally { await s.close() }
  const t = await localServer((path) => path === '/start' ? { status: 302, headers: { location: `http://other.example.org:${tPort()}/x` } } : { status: 200, body: PACK })
  function tPort (): number { return t.port }
  try {
    const dnsLookup = fakeDns({ 'pack.example.net': '127.0.0.1', 'other.example.org': '127.0.0.1' })
    const r = await realRun(`http://pack.example.net:${t.port}/start`, { dnsLookup, allowAddresses: () => ['127.0.0.1'] })
    assert.deepEqual(r.results, [3, 4, 0], r.logs)
    assert.equal(t.seen.length, 2)
    assert.equal(t.seen[0]?.headers['x-minecraft-uuid'], '0a1b2c3d000040008000' + '00000000abcd')
    assert.equal(t.seen[1]?.headers.host, `other.example.org:${t.port}`)
    assert.equal(t.seen[1]?.headers['x-minecraft-username'], undefined)
    assert.equal(t.seen[1]?.headers['x-minecraft-uuid'], undefined)
  } finally { await t.close() }
})
