// Görev 20 W12: cross-package contract tests. The supervisor, the voice bridge (ses), the tools (send-event.cjs,
// mcmate stop, event-hub.mjs) and the MCP hub client are separate packages with their own copies of a few rules.
// Each test imports the real modules (compiled `dist` for the supervisor / MCP) and checks that they agree.
// Offline: loopback only (127.0.0.1), temp folders only.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { MCP_DIST, importSup, importVoice } from './layout.mjs'
import { createEventHub, writeKeyFile, verifySender, chatPersonFor as hubChatPersonFor } from '../mcmate/event-hub.mjs'
import { HUB_KEY_FILE } from '../mcmate/mcp-launch.mjs'
import { makeRecord, recordProcess, stopOwned } from '../mcmate/runtime.mjs'

// Voice bridge modules: ses/src in the private repository, packages/voice/src in the open-source tree.
const { rootDir: sesRootDir } = await importVoice('settings.js')
const { olayAnahtari: sesOlayAnahtari, anahtarAdaylari: sesAnahtarAdaylari, OLAY_BASLIK: SES_HEADER, chatEventBody, olayGovdesi } = await importVoice('event.js')
const { chatIdentity } = await importVoice('channels/identity.js')
const { channelEventError } = await importVoice('channels/contract.js')

const require = createRequire(import.meta.url)
const sendEvent = require('../send-event.cjs')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-contract-'))

/** Loopback-only fetch (the tests must not reach any other address). */
const localFetch = (url, opts) => {
  if (!/^http:\/\/127\.0\.0\.1:\d+\//.test(String(url))) throw new Error(`network is not allowed in tests: ${url}`)
  // No keep-alive: a hub restarted on the same port must not meet a stale pooled socket.
  return fetch(url, { ...opts, headers: { ...(opts?.headers ?? {}), connection: 'close' } })
}

const same = (p) => path.resolve(p).toLowerCase()

// ---------------------------------------------------------------- (a) install root and key file

for (const layout of ['private', 'oss']) {
  test(`contract (a) root [${layout}]: supervisor, bridge, send-event.cjs and the CLI resolve the same MCMATE_ROOT`, async (t) => {
    const cfg = await importSup('config.js')
    if (!cfg) return t.skip('supervisor not built (supervisor/dist)')
    const root = tmp()
    if (layout === 'oss') {
      fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
      fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'package.json'), '{}')
    }
    const env = { MCMATE_ROOT: root }
    // Install root (checkout): all packages must agree.
    assert.equal(same(cfg.kurulumKokuBul(env)), same(root), 'supervisor install root')
    assert.equal(same(sesRootDir(env)), same(root), 'bridge install root')
    assert.equal(same(sendEvent.kokBul(env)), same(root), 'send-event.cjs root')
    // Package root (where .runtime lives for the supervisor) must be the same folder the others read the key from.
    const pkgRoot = cfg.kokBul(env)
    for (const [who, c] of [['bridge', sesAnahtarAdaylari(sesRootDir(env))], ['send-event.cjs', sendEvent.anahtarAdaylari(sendEvent.kokBul(env))]]) {
      assert.equal(same(c[0]), same(path.join(root, '.runtime', 'olay-anahtari')), `${who}: first candidate`)
    }
    // The supervisor writes the key under its package root; every reader must find it there, first or as a fallback.
    const api = await importSup('http-api.js')
    const wrote = api.olayAnahtariHazirla(pkgRoot, {})
    assert.ok(wrote.dosya, 'key file written')
    const readers = {
      bridge: sesAnahtarAdaylari(sesRootDir(env)),
      'send-event.cjs': sendEvent.anahtarAdaylari(sendEvent.kokBul(env)),
    }
    for (const [who, files] of Object.entries(readers)) {
      assert.ok(files.some((f) => same(f) === same(wrote.dosya)), `${who} reads the supervisor key file ${wrote.dosya} (candidates: ${files.join(', ')})`)
    }
    assert.equal(sesOlayAnahtari({ env, kok: sesRootDir(env) }), wrote.anahtar)
    assert.equal(sendEvent.anahtarBul({ env, kok: sendEvent.kokBul(env) }), wrote.anahtar)
    // The CLI (`mcmate stop`) and the MCP launcher read <root>/.runtime/olay-anahtari only.
    assert.equal(same(path.join(root, HUB_KEY_FILE)), same(path.join(root, '.runtime', 'olay-anahtari')))
    // Open-source layout: covered by the next test (fixed: index.ts writes the key under the install root).
    if (layout === 'private') assert.equal(same(wrote.dosya), same(path.join(root, HUB_KEY_FILE)), 'supervisor key file is where mcmate stop / the MCP launcher read it')
  })
}

// FIXED (found by W12): in the open-source layout the supervisor's package root is <root>/packages, so it writes the event key to
// <root>/packages/.runtime/olay-anahtari, while `mcmate stop` (runtime.mjs) and the MCP launcher (HUB_KEY_FILE) read only
// <root>/.runtime/olay-anahtari. The bridge and send-event.cjs still find it through their legacy fallback, but
// `mcmate stop` sends /shutdown without a key (401) and falls back to killing the process. Fix belongs to the
// supervisor (index.ts: olayAnahtariHazirla(INSTALL_ROOT)) or to runtime.mjs (also read packages/.runtime), both W11's files.
test('contract (a) root [oss]: the supervisor writes the event key where `mcmate stop` reads it', async (t) => {
  const cfg = await importSup('config.js')
  const api = await importSup('http-api.js')
  if (!cfg || !api) return t.skip('supervisor not built')
  const root = tmp()
  fs.mkdirSync(path.join(root, 'packages', 'supervisor'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'supervisor', 'package.json'), '{}')
  // index.ts: olayAnahtariHazirla(INSTALL_ROOT) = kurulumKokuBul() (fixed after W12 found packages/.runtime here).
  const wrote = api.olayAnahtariHazirla(cfg.kurulumKokuBul({ MCMATE_ROOT: root }), {})
  assert.equal(same(wrote.dosya), same(path.join(root, HUB_KEY_FILE)))
})

test('contract (a): MCAI_KOK is the old name of the same root for every package; MCMATE_ROOT wins', async (t) => {
  const cfg = await importSup('config.js')
  if (!cfg) return t.skip('supervisor not built')
  const a = tmp(), b = tmp()
  assert.equal(same(cfg.kurulumKokuBul({ MCAI_KOK: a })), same(a))
  assert.equal(same(sesRootDir({ MCAI_KOK: a })), same(a))
  assert.equal(same(sendEvent.kokBul({ MCAI_KOK: a })), same(a))
  assert.equal(same(cfg.kurulumKokuBul({ MCMATE_ROOT: b, MCAI_KOK: a })), same(b))
  assert.equal(same(sesRootDir({ MCMATE_ROOT: b, MCAI_KOK: a })), same(b))
  assert.equal(same(sendEvent.kokBul({ MCMATE_ROOT: b, MCAI_KOK: a })), same(b))
})

// ---------------------------------------------------------------- (b) event key header

test('contract (b): the key the hub / supervisor writes is the key the bridge, send-event.cjs and `mcmate stop` send, with the same header', async (t) => {
  const api = await importSup('http-api.js')
  if (!api) return t.skip('supervisor not built')
  assert.equal(SES_HEADER, api.OLAY_BASLIK)
  assert.equal(sendEvent.BASLIK, api.OLAY_BASLIK)
  const { KEY_HEADER } = await import('../mcmate/event-hub.mjs')
  assert.equal(KEY_HEADER, api.OLAY_BASLIK)

  const root = tmp()
  const hub = createEventHub({ port: 0, people: [] })
  const { port } = await hub.listen()
  try {
    writeKeyFile(path.join(root, '.runtime', 'olay-anahtari'), hub.key)
    // send-event.cjs and the bridge find the key and the hub accepts it.
    assert.equal(sendEvent.anahtarBul({ env: {}, kok: root }), hub.key)
    assert.equal(sesOlayAnahtari({ env: {}, kok: root }), hub.key)
    const r = await sendEvent.olayGonder({ source: 'system', text: 'hello' }, { url: `http://127.0.0.1:${port}/event`, anahtar: sendEvent.anahtarBul({ env: {}, kok: root }), fetchFn: localFetch })
    assert.equal(r.status, 202, JSON.stringify(r))
    // A wrong key is refused (the header is checked, not ignored).
    const bad = await localFetch(`http://127.0.0.1:${port}/events`, { headers: { [api.OLAY_BASLIK]: 'wrong'.repeat(8) } })
    assert.equal(bad.status, 401)

    // `mcmate stop` reads <root>/.runtime/olay-anahtari and sends it in the same header to /shutdown.
    const seen = []
    const script = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
    const table = { 4242: { alive: true } }
    const procs = {
      isAlive: (pid) => Boolean(table[pid]?.alive),
      processInfo: (pid) => (table[pid]?.alive ? { pid, name: 'node.exe' } : null),
      sameImage: (a, e) => String(a).toLowerCase() === String(e).toLowerCase(),
      listProcesses: async () => [{ pid: 4242, cmd: `node ${script}` }],
      killTree: async () => true,
    }
    recordProcess(root, 'supervisor', makeRecord({ pid: 4242, execPath: 'node.exe', script, port }))
    const fetchImpl = async (url, opts) => {
      if (String(url).endsWith('/health')) return { ok: true, status: 200, json: async () => ({ ok: true, pid: 4242 }) }
      seen.push({ url: String(url), headers: opts?.headers })
      table[4242].alive = false
      return { ok: true, status: 202, json: async () => ({}) }
    }
    await stopOwned({ root, procs, fetchImpl, graceMs: 500, pollMs: 10 })
    const shutdown = seen.find((s) => s.url.endsWith('/shutdown'))
    assert.ok(shutdown, 'stop called /shutdown')
    assert.equal(shutdown.headers[api.OLAY_BASLIK], hub.key, 'mcmate stop sends the key from the key file')
    // Görev 31: and under the older header name for one release (a supervisor one release older still running).
    assert.equal(shutdown.headers[api.ESKI_OLAY_BASLIK], hub.key)
  } finally {
    await hub.close()
  }
})

// ---------------------------------------------------------------- (c) bridge -> supervisor event format

test('contract (c): events built by the bridge (chat, discord) are accepted by the supervisor parseEvent and the hub', async (t) => {
  const eq = await importSup('event-queue.js')
  if (!eq) return t.skip('supervisor not built')
  const chatEvent = { channel: 'telegram', route: 'telegram', userRef: 'telegram:555', text: ' bot, hello\u0007 ', isDirect: true, displayName: 'Some One', replyTo: 'telegram:555' }
  assert.equal(channelEventError(chatEvent, 'telegram'), null, 'channel contract accepts the event')
  const body = chatEventBody({ ...chatEvent, user: 'misafir', kaynak: 'yazi', neden: 'mention' })
  const e = eq.parseEvent(body, 1000)
  assert.equal(e.source, 'chat')
  assert.equal(e.channel, 'telegram')
  assert.equal(e.userRef, 'telegram:555')
  assert.equal(e.replyTo, 'telegram:555')
  assert.equal(e.route, 'telegram')
  assert.equal(e.kaynak, 'yazi')
  assert.equal(e.neden, 'mention')
  assert.equal(e.displayName, 'Some One')
  // The longest legal replyTo and an invalid one agree on both sides.
  assert.throws(() => chatEventBody({ ...chatEvent, replyTo: 'x'.repeat(300) }), /replyTo/)
  assert.throws(() => eq.parseEvent({ ...body, replyTo: 'x'.repeat(300) }), /replyTo/)
  assert.throws(() => chatEventBody({ ...chatEvent, channel: 'discord', userRef: 'discord:1' }), /channel/)
  assert.throws(() => eq.parseEvent({ ...body, channel: 'discord', userRef: 'discord:1' }), /discord/)
  // Discord events (voice / text) with the optional istekId.
  for (const source of ['discord_voice', 'discord_text']) {
    const d = olayGovdesi({ source, user: 'misafir', discordId: '100000000000001', text: 'hi', priority: source === 'discord_voice' ? 'now' : 'next', displayName: 'Dee', kaynak: 'stt', neden: 'uyandirma' })
    const p = eq.parseEvent({ ...d, istekId: 'req-1234' }, 1000)
    assert.equal(p.source, source)
    assert.equal(p.discordId, '100000000000001')
    assert.equal(p.istekId, 'req-1234')
    assert.equal(p.neden, 'uyandirma')
  }
  // The hub (plugin mode) accepts the same chat body and keeps channel + istekId.
  const hub = createEventHub({ port: 0, people: [] })
  const { port } = await hub.listen()
  try {
    const r = await localFetch(`http://127.0.0.1:${port}/event`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mcmate-event-key': hub.key }, body: JSON.stringify({ ...body, istekId: 'req-1234' }) })
    assert.equal(r.status, 202)
    const ev = hub.events()[0]
    assert.equal(ev.source, 'chat')
    assert.equal(ev.channel, 'telegram')
    assert.equal(ev.istekId, 'req-1234')
  } finally { await hub.close() }
})

// ---------------------------------------------------------------- (d) hub epoch / cursor contract

test('contract (d): the MCP HubClient follows the hub epoch; the first message after a hub restart is delivered', async (t) => {
  const file = path.join(MCP_DIST, 'plugin-hub-client.js')
  if (!fs.existsSync(file)) {
    if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') throw new Error(`compiled MCP file missing: ${file} (run npm run build)`)
    return t.skip(`MCP server not built (${MCP_DIST})`)
  }
  const { HubClient } = await import(pathToFileURL(file).href)
  const root = tmp()
  const keyFile = path.join(root, '.runtime', 'olay-anahtari')
  const post = (port, key, text) => localFetch(`http://127.0.0.1:${port}/event`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mcmate-event-key': key }, body: JSON.stringify({ source: 'chat', channel: 'web', userRef: 'web:panel', text }) })

  const hub1 = createEventHub({ port: 0, people: [] })
  const { port } = await hub1.listen()
  writeKeyFile(keyFile, hub1.key)
  const got = []
  const client = new HubClient({ url: `http://127.0.0.1:${port}`, keyFile, waitMs: 0, onEvent: (e) => got.push(e.text), fetch: localFetch })
  try {
    for (const s of ['one', 'two', 'three']) await post(port, hub1.key, s)
    assert.equal(await client.pollOnce(), true)
    assert.deepEqual(got, ['one', 'two', 'three'])
  } finally { await hub1.close() }

  // New hub on the same port: new epoch, ids start at 1 again. Two events are already there (ids 1, 2 are <= the
  // client's cursor 3), so a client that only moved its cursor down would lose the first message of the new session.
  const hub2 = createEventHub({ port, people: [] })
  await hub2.listen()
  writeKeyFile(keyFile, hub2.key)
  try {
    assert.notEqual(hub2.epoch, hub1.epoch)
    await post(port, hub2.key, 'new-session-first')
    await post(port, hub2.key, 'new-session-second')
    assert.equal(await client.pollOnce(), true)
    assert.deepEqual(got.slice(3), ['new-session-first', 'new-session-second'])
    // Same events are not delivered twice.
    assert.equal(await client.pollOnce(), true)
    assert.equal(got.length, 5)
    // Hub health reports the epoch the client keys on.
    const h = await (await localFetch(`http://127.0.0.1:${port}/health`)).json()
    assert.equal(h.epoch, hub2.epoch)
    assert.equal(typeof h.last, 'number')
  } finally { await hub2.close() }
})

// ---------------------------------------------------------------- (e) identity resolver

const PEOPLE = [
  { minecraftName: 'Owner', role: 'owner', discordId: '100000000000001', identities: { telegram: '555' } },
  { minecraftName: 'Alice', role: 'friend', identities: { telegram: '556', matrix: '@alice' } },
  { minecraftName: 'Trent', role: 'trusted', identities: { telegram: '558' } },
  { minecraftName: 'Mallory', role: 'guest', identities: { telegram: '777' } },
  { minecraftName: 'Legacy', discordId: '100000000000009' },
]
const REFS = ['telegram:555', 'telegram:556', 'telegram:558', 'telegram:777', 'telegram:999', 'telegram:5555', 'matrix:@alice', 'web:panel', 'web:other', 'telegram:Owner', 'telegram:__proto__']

async function decisions(settings, eq) {
  const rows = []
  for (const ref of REFS) {
    const channel = ref.slice(0, ref.indexOf(':'))
    const bridge = chatIdentity(settings, ref, 'Display')
    const body = chatEventBody({ channel, userRef: ref, text: 'hi', replyTo: ref, displayName: 'Display' })
    const sup = eq.resolveChatIdentity(eq.parseEvent(body, 1000), settings.people)
    const hub = verifySender(body, settings.people)
    rows.push({
      ref,
      bridge: bridge.arkadas ? bridge.user : null,
      supervisor: sup.dogrulandi ? sup.user : null,
      hub: hub.verifiedFriend ? hub.user : null,
    })
  }
  return rows
}

test('contract (e): bridge identity, supervisor resolveChatIdentity and hub verifySender give the same person for every userRef', async (t) => {
  const eq = await importSup('event-queue.js')
  if (!eq) return t.skip('supervisor not built')
  const rows = await decisions({ people: PEOPLE }, eq)
  const byRef = Object.fromEntries(rows.map((r) => [r.ref, r]))
  // Expected truth table (exact identity match, guests never verified, display names never used).
  assert.equal(byRef['telegram:555'].supervisor, 'Owner')
  assert.equal(byRef['telegram:558'].supervisor, 'Trent')
  assert.equal(byRef['telegram:777'].supervisor, null, 'guest')
  assert.equal(byRef['telegram:999'].supervisor, null)
  assert.equal(byRef['telegram:5555'].supervisor, null, 'prefix is not a match')
  assert.equal(byRef['telegram:Owner'].supervisor, null, 'a display/minecraft name is not an identity')
  assert.equal(byRef['telegram:__proto__'].supervisor, null)
  for (const r of rows.filter((x) => x.ref !== 'web:panel' && x.ref !== 'web:other')) {
    assert.deepEqual({ b: r.bridge, h: r.hub }, { b: r.supervisor, h: r.supervisor }, `${r.ref}: bridge / hub differ from the supervisor`)
  }
})

test('contract (e): web:panel is decided the same way by bridge, supervisor and hub (explicit identities.web "panel")', async (t) => {
  const eq = await importSup('event-queue.js')
  if (!eq) return t.skip('supervisor not built')
  const people = [{ minecraftName: 'Owner', role: 'owner' }, { minecraftName: 'Alice', role: 'friend', identities: { web: 'panel' } }]
  const r = (await decisions({ people }, eq)).find((x) => x.ref === 'web:panel')
  assert.deepEqual(r, { ref: 'web:panel', bridge: 'Alice', supervisor: 'Alice', hub: 'Alice' })
  assert.equal((await decisions({ people }, eq)).find((x) => x.ref === 'web:other').supervisor, null)
})

// FOUND BUG (W12): W1's C12 made the bridge strict (web:panel is a person only with identities.web "panel";
// MCMATE_WEB_PANEL_OWNER_FALLBACK=1 restores the owner fallback), but the supervisor (event-queue.ts chatPersonFor) and
// the hub (event-hub.mjs chatPersonFor) still fall back to the owner. The bridge says "guest" for the modelless stop
// while the supervisor verifies the same panel message as the owner. One side has to move; both other files are W11's.
test('contract (e): web:panel when nobody claims a web identity is decided the same way by bridge, supervisor and hub', async (t) => {
  const eq = await importSup('event-queue.js')
  if (!eq) return t.skip('supervisor not built')
  const people = [{ minecraftName: 'Owner', role: 'owner' }, { minecraftName: 'Alice', role: 'friend' }]
  const r = (await decisions({ people }, eq)).find((x) => x.ref === 'web:panel')
  // Whatever the decision is (owner or guest), all three must make the same one: the bridge uses it for the modelless
  // stop path and the panel's "not verified" message, the supervisor / hub for permissions.
  assert.deepEqual({ b: r.bridge, h: r.hub }, { b: r.supervisor, h: r.supervisor }, `web:panel owner fallback differs: ${JSON.stringify(r)}`)
})

// Görev 31 (2c): a role that is not owner, trusted or friend (a typo such as "Guest", or "admin") is a guest everywhere;
// the bridge already used this allow list, the hub, mcmate mcp and the supervisor counted such a person as a friend.
test('contract (e) G31 2c: a wrong role is a guest for bridge, supervisor and hub (Discord too)', async (t) => {
  const eq = await importSup('event-queue.js')
  if (!eq) return t.skip('supervisor not built')
  const people = [
    { minecraftName: 'Owner', role: 'owner', identities: { telegram: '555' } },
    { minecraftName: 'Typo', role: 'Guest', discordId: '100000000000002', identities: { telegram: '556' } },
    { minecraftName: 'Admin', role: 'admin', identities: { telegram: '558' } },
    { minecraftName: 'NoRole', discordId: '100000000000003', identities: { telegram: '777' } },
  ]
  const rows = await decisions({ people }, eq)
  const by = Object.fromEntries(rows.map((r) => [r.ref, r]))
  assert.deepEqual(by['telegram:556'], { ref: 'telegram:556', bridge: null, supervisor: null, hub: null })
  assert.deepEqual(by['telegram:558'], { ref: 'telegram:558', bridge: null, supervisor: null, hub: null })
  assert.deepEqual(by['telegram:777'], { ref: 'telegram:777', bridge: 'NoRole', supervisor: 'NoRole', hub: 'NoRole' })
  assert.equal(verifySender({ source: 'discord_text', discordId: '100000000000002', text: 'hi' }, people).verifiedFriend, false, 'Discord: a wrong role is a guest')
  assert.equal(verifySender({ source: 'discord_text', discordId: '100000000000003', text: 'hi' }, people).verifiedFriend, true, 'no role = friend')
})

// Görev 31 (7e): MCMATE_WEB_PANEL_OWNER_FALLBACK=0 was read by the bridge only; the supervisor and the hub kept the
// owner fallback, so the same panel message was a guest for one and the owner for the others.
test('contract (e) G31 7e: MCMATE_WEB_PANEL_OWNER_FALLBACK=0 is applied by bridge, supervisor and hub alike', async (t) => {
  const eq = await importSup('event-queue.js')
  if (!eq) return t.skip('supervisor not built')
  const people = [{ minecraftName: 'Owner', role: 'owner' }, { minecraftName: 'Alice', role: 'friend' }]
  const saved = process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK
  try {
    delete process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK
    assert.deepEqual((await decisions({ people }, eq)).find((x) => x.ref === 'web:panel'), { ref: 'web:panel', bridge: 'Owner', supervisor: 'Owner', hub: 'Owner' })
    process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK = '0'
    assert.deepEqual((await decisions({ people }, eq)).find((x) => x.ref === 'web:panel'), { ref: 'web:panel', bridge: null, supervisor: null, hub: null })
  } finally {
    if (saved === undefined) delete process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK
    else process.env.MCMATE_WEB_PANEL_OWNER_FALLBACK = saved
  }
})

test('contract (e): the hub chatPersonFor export is the rule verifySender uses', () => {
  assert.equal(hubChatPersonFor(PEOPLE, 'telegram:555')?.minecraftName, 'Owner')
  assert.equal(hubChatPersonFor(PEOPLE, 'telegram:777'), undefined)
})
