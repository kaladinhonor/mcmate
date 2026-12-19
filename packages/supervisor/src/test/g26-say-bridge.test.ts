// Task 26 (A14a + C23 + Y10): the supervisor's /say client sends the bridge key header, reads the key from the same
// source the bridge validates against, reports a 401 instead of swallowing it, and can address one Discord user
// (dmUserId). Loopback only; keys are synthetic values in a temporary directory.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { bridgeSayKey, resetSayKeyWarning, sayViaBridge, SAY_KEY_HEADER } from '../bot-tools.js'

const KEY = 'synthetic-say-key-'.padEnd(40, 'k')
/** Synthetic Discord user id (18 digits), built at run time so that no id-shaped literal is in the source. */
const DM_ID = '1'.repeat(18)
const OTHER = 'synthetic-old-key-'.padEnd(40, 'o')

interface Seen {
  key: string | undefined
  body: any
}

/** Fake bridge with the real contract: 401 without / with a wrong key, dmUserId -> ozel / ozel_basarisiz. */
async function fakeBridge(o: { expect?: string; dmOk?: boolean } = {}) {
  const seen: Seen[] = []
  const srv = http.createServer((req, res) => {
    const parts: Buffer[] = []
    req.on('data', (c) => parts.push(c))
    req.on('end', () => {
      const body = JSON.parse(Buffer.concat(parts).toString('utf8') || '{}')
      const key = req.headers[SAY_KEY_HEADER] as string | undefined
      seen.push({ key, body })
      const send = (code: number, j: unknown) => {
        res.writeHead(code, { 'content-type': 'application/json' })
        res.end(JSON.stringify(j))
      }
      if (o.expect !== undefined && key !== o.expect) return send(401, { ok: false, error: key ? 'anahtar geçersiz' : 'anahtar gerekli' })
      if (body.dmUserId) return send(200, o.dmOk === false ? { ok: false, durum: 'ozel_basarisiz', hata: 'Discord 50007' } : { ok: true, durum: 'ozel' })
      send(200, { ok: true, durum: 'caliyor' })
    })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as { port: number }).port
  return { seen, url: `http://127.0.0.1:${port}`, close: () => new Promise<void>((r) => srv.close(() => r())) }
}

test('A14a: sayViaBridge sends the key header; a bridge that requires the key accepts the call', async () => {
  const b = await fakeBridge({ expect: KEY })
  try {
    const r = await sayViaBridge({ url: b.url, timeoutMs: 2000, key: KEY }, 'hello', 'voice', { bekle: true })
    assert.equal(r.durum, 'caliyor')
    assert.equal(b.seen[0]!.key, KEY, 'before Task 26 no header was sent, so a strict bridge answered 401')
    // resolver form, read on every call
    let n = 0
    await sayViaBridge({ url: b.url, timeoutMs: 2000, key: () => (++n, KEY) }, 'a', 'text')
    await sayViaBridge({ url: b.url, timeoutMs: 2000, key: () => (++n, KEY) }, 'b', 'text')
    assert.equal(n, 2)
  } finally {
    await b.close()
  }
})

test('A14a: no key or a wrong key -> the 401 is reported with the reason (not swallowed), nothing else is tried', async () => {
  const b = await fakeBridge({ expect: KEY })
  try {
    const warned: string[] = []
    await assert.rejects(sayViaBridge({ url: b.url, timeoutMs: 2000, key: null, warn: (m) => warned.push(m) }, 'x', 'voice'), /HTTP 401 .*requires a \/say key/)
    assert.equal(b.seen[0]!.key, undefined, 'no key available: the request goes without the header')
    assert.equal(warned.length, 1)
    assert.doesNotMatch(warned[0]!, /REQUIRE_KEY/, 'the removed switch is not suggested')
    await assert.rejects(sayViaBridge({ url: b.url, timeoutMs: 2000, key: OTHER, warn: (m) => warned.push(m) }, 'x', 'voice'), /HTTP 401 .*refused the \/say key/)
    assert.equal(warned.length, 2)
    for (const m of warned) assert.ok(!m.includes(KEY) && !m.includes(OTHER), 'key values are never in the message')
    // default reporter: one console warning per process
    const lines: string[] = []
    const eski = console.warn
    console.warn = (...a: unknown[]) => void lines.push(a.join(' '))
    try {
      resetSayKeyWarning()
      await assert.rejects(sayViaBridge({ url: b.url, timeoutMs: 2000, key: null }, 'x', 'voice'))
      await assert.rejects(sayViaBridge({ url: b.url, timeoutMs: 2000, key: null }, 'x', 'voice'))
    } finally {
      console.warn = eski
    }
    assert.equal(lines.length, 1)
    assert.match(lines[0]!, /^\[say\] /)
  } finally {
    await b.close()
  }
})

test('A14a: bridgeSayKey reads what the bridge validates against (newest valid key file, then MCMATE_EVENT_KEY)', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'g26-saykey-'))
  assert.equal(bridgeSayKey(root, {}), null)
  assert.equal(bridgeSayKey(root, { MCMATE_EVENT_KEY: KEY }), KEY)
  assert.equal(bridgeSayKey(root, { MCMATE_EVENT_KEY: 'short' }), null, 'malformed value is not a key')
  assert.equal(bridgeSayKey(root, { MCAI_OLAY_ANAHTARI: KEY }), KEY, 'G31: the old name still works')
  assert.equal(bridgeSayKey(root, { MCAI_OLAY_ANAHTARI: KEY, MCMATE_EVENT_KEY: 'short' }), null, 'G31: the new name wins, even when malformed')
  const eski = path.join(root, 'packages', '.runtime', 'olay-anahtari')
  const yeni = path.join(root, '.runtime', 'olay-anahtari')
  fs.mkdirSync(path.dirname(eski), { recursive: true })
  fs.writeFileSync(eski, OTHER + '\n')
  fs.utimesSync(eski, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000))
  assert.equal(bridgeSayKey(root, { MCMATE_EVENT_KEY: KEY }), OTHER, 'a key file wins over the environment, as in the bridge')
  fs.mkdirSync(path.dirname(yeni), { recursive: true })
  fs.writeFileSync(yeni, KEY + '\n')
  assert.equal(bridgeSayKey(root, {}), KEY, 'the newest valid file wins')
  fs.writeFileSync(yeni, 'not a key')
  assert.equal(bridgeSayKey(root, {}), OTHER, 'an invalid file is skipped')
})

test('Y10: dmUserId goes into the body; durum ozel / ozel_basarisiz comes back without an exception', async () => {
  const ok = await fakeBridge({ expect: KEY })
  const fail = await fakeBridge({ expect: KEY, dmOk: false })
  try {
    const r = await sayViaBridge({ url: ok.url, timeoutMs: 2000, key: KEY }, 'limit reached', 'text', { dmUserId: DM_ID })
    assert.deepEqual(r, { durum: 'ozel' })
    assert.equal(ok.seen[0]!.body.dmUserId, DM_ID)
    const f = await sayViaBridge({ url: fail.url, timeoutMs: 2000, key: KEY }, 'limit reached', 'text', { dmUserId: DM_ID })
    assert.equal(f.durum, 'ozel_basarisiz', 'the caller decides what to do; the bridge did not fall back to the channel')
    assert.match(f.uyari!, /private message was not delivered \(Discord 50007\)/)
    // a malformed id never turns into a channel message
    await assert.rejects(sayViaBridge({ url: ok.url, timeoutMs: 2000, key: KEY }, 'x', 'text', { dmUserId: 'everyone' }), /dmUserId must be a Discord user id/)
    assert.equal(ok.seen.length, 1, 'nothing was sent for the malformed id')
    // without dmUserId the body is unchanged
    await sayViaBridge({ url: ok.url, timeoutMs: 2000, key: KEY }, 'normal', 'voice')
    assert.equal('dmUserId' in ok.seen[1]!.body, false)
  } finally {
    await ok.close()
    await fail.close()
  }
})

// K5: voice.bridge.url accepted any URL, and sayViaBridge added the key header for whatever address it was given.
// A bridge address on another machine over plain http got the /say key in clear text.
test('bridge address: the key header goes only to an https or loopback address', async (t) => {
  const old = process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP
  t.after(() => {
    if (old === undefined) delete process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP
    else process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP = old
  })
  delete process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP
  const calls: { url: string; key: string | null }[] = []
  // No network: the request is answered here.
  const fetchImpl = (async (input: unknown, init?: { headers?: Record<string, string> }) => {
    const key = init?.headers?.[SAY_KEY_HEADER] ?? null
    calls.push({ url: String(input), key })
    return new Response(JSON.stringify(key ? { ok: true, durum: 'caliyor' } : { ok: false, error: 'anahtar gerekli' }), { status: key ? 200 : 401, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  const say = (url: string, warned: string[]) => sayViaBridge({ url, timeoutMs: 1000, key: KEY, fetchImpl, warn: (m) => warned.push(m) }, 'hello', 'text')
  const remote = ['http', '://', 'bridge.example.invalid', ':47812'].join('')

  // plain http to another machine: the request carries no key and the refusal names the reason
  const warned: string[] = []
  await assert.rejects(say(remote, warned), /HTTP 401 .*key was withheld: plain http is only allowed for loopback/)
  assert.equal(calls.at(-1)!.key, null, 'the /say key must not travel in clear text to another machine')
  assert.equal(warned.length, 2, 'one warning for the withheld key, one for the 401')
  assert.match(warned[0]!, /not sent to this voice bridge address/)
  assert.ok(!warned.join(' ').includes('bridge.example.invalid'), 'the address is not echoed')
  // looks like loopback but is not; credentials in the URL
  for (const bad of ['http://127.0.0.1.example.invalid:1', 'http://10.0.0.5:47812', `https://${['user', 'pw'].join(':')}@bridge.example.invalid`]) {
    await assert.rejects(say(bad, []), /HTTP 401/, bad)
    assert.equal(calls.at(-1)!.key, null, bad)
  }
  // https and every loopback form carry the key
  for (const ok of ['https://bridge.example.invalid', 'http://127.0.0.1:47812', 'http://localhost:47812', 'http://[::1]:47812']) {
    const w: string[] = []
    assert.equal((await say(ok, w)).durum, 'caliyor', ok)
    assert.equal(calls.at(-1)!.key, KEY, ok)
    assert.deepEqual(w, [], ok)
  }
  // rollback: MCMATE_BRIDGE_URL_ALLOW_HTTP=1 (exact value) restores the old behaviour
  process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP = 'true'
  await assert.rejects(say(remote, []), /HTTP 401/)
  process.env.MCMATE_BRIDGE_URL_ALLOW_HTTP = '1'
  assert.equal((await say(remote, [])).durum, 'caliyor')
  assert.equal(calls.at(-1)!.key, KEY)
})
