// Görev 18: plugin-mode companion on the event hub (advisor, channel replies, idle nudge, session summary) and the
// plugin service's bridge decision. Fake advisor (supervisor FakeProvider), fake bridge HTTP server; no network.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { KEY_HEADER, createEventHub } from '../mcmate/event-hub.mjs'
import { bridgeSender, createCompanion, notesDirFor, summaryMarkdown } from '../mcmate/plugin-companion.mjs'
import { bridgePlan, servicePlan } from '../mcmate/plugin-service.mjs'
import { importSup } from './layout.mjs'

// Compiled supervisor (both layouts, tools/test/layout.mjs). Without a build only the tests that need it are skipped.
const supMods = await Promise.all(['plugin-companion.js', 'provider/fake.js', 'advisor/prompt.js'].map(importSup))
const BUILT = supMods.every(Boolean)
const NEEDS_BUILD = { skip: !BUILT && 'supervisor not built' }
const { PluginAdvisor, IdleNudger } = supMods[0] ?? {}
const { FakeProvider } = supMods[1] ?? {}
const { saglayiciCagirici } = supMods[2] ?? {}

const PLAN = JSON.stringify({ hedef: 'house', gerekce: 'friend asked', adimlar: [{ beceri: 'resource.harvest_connected_tree', parametre: {} }, { beceri: 'exploration.explore', parametre: {} }], birakma: [] })

async function startHub(companionDeps) {
  const hub = createEventHub({ port: 0, people: [{ minecraftName: 'OwnerMc', role: 'owner', identities: { telegram: '42' } }] })
  const companion = createCompanion({ push: hub.push, events: hub.events, ...companionDeps })
  hub.setRoutes(companion.routes)
  const { url } = await hub.listen()
  const call = async (method, p, body) => {
    const r = await fetch(url + p, { method, headers: { [KEY_HEADER]: hub.key, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
    return { status: r.status, body: await r.json() }
  }
  return { hub, companion, url, call }
}

test('hub /advisor: configured (fake) advisor, budget code after the hourly limit, needs the key', NEEDS_BUILD, async () => {
  const fake = new FakeProvider({ script: [{ text: PLAN, costUsd: 0.002 }] })
  const advisor = new PluginAdvisor({ settings: { enabled: true, budgetPerHour: 1, minIntervalSec: 0, timeoutSec: 5, model: 'fake-m', effort: 'medium' }, caller: saglayiciCagirici(fake) })
  const { hub, url, call } = await startHub({ advisor })
  try {
    const noKey = await fetch(url + '/advisor', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
    assert.equal(noKey.status, 401)
    const r = await call('POST', '/advisor', { question: 'build a house please', from: 'OwnerMc', state: { connected: true, activity: 'idle' }, events: ['OwnerMc joined'] })
    assert.equal(r.body.ok, true)
    assert.equal(r.body.plan.adimlar.length, 2)
    assert.equal(r.body.usd, 0.002)
    assert.equal(r.body.usage.callsThisHour, 1)
    assert.match(r.body.text, /exploration\.explore/)
    const over = await call('POST', '/advisor', { question: 'again' })
    assert.equal(over.body.ok, false)
    assert.equal(over.body.code, 'ADVISOR_BUDGET')
    const st = await call('GET', '/status')
    assert.equal(st.body.advisor.callsThisHour, 1)
    assert.equal(st.body.advisor.total.refused, 1)
  } finally { await hub.close() }
})

test('hub /advisor without a provider: ADVISOR_NO_PROVIDER', async () => {
  const { hub, call } = await startHub({ advisor: null, advisorProblem: 'roles.advisor is not set' })
  try {
    const r = await call('POST', '/advisor', { question: 'q' })
    assert.equal(r.status, 503)
    assert.equal(r.body.code, 'ADVISOR_NO_PROVIDER')
    assert.match(r.body.message, /roles\.advisor/)
  } finally { await hub.close() }
})

test('hub /say: reply goes to the fake bridge with the chat request id; BRIDGE_OFF when the service skipped it', async () => {
  const got = []
  const bridge = http.createServer((req, res) => {
    let b = ''
    req.on('data', (c) => (b += c))
    req.on('end', () => { got.push({ url: req.url, body: JSON.parse(b) }); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, durum: 'yazildi' })) })
  })
  await new Promise((r) => bridge.listen(0, '127.0.0.1', r))
  let bridgeState = { state: 'started', channels: ['telegram'], reason: 'channels: telegram' }
  const { hub, call } = await startHub({ say: bridgeSender({ url: `http://127.0.0.1:${bridge.address().port}` }), bridgeState: () => bridgeState, sayPerHour: 2 })
  try {
    // A Telegram message from the voice bridge (verified through people[].identities) with its request id.
    const ev = await call('POST', '/event', { source: 'chat', channel: 'telegram', userRef: 'telegram:42', user: 'owner', text: 'Mate ne yapıyorsun?', istekId: 'req-1234' })
    const id = Number(ev.body.id)
    assert.equal(hub.events().find((e) => e.id === id).istekId, 'req-1234')
    const r = await call('POST', '/say', { text: 'Collecting wood, back soon.', replyTo: id })
    assert.equal(r.body.ok, true)
    assert.equal(got.length, 1)
    assert.match(got[0].url, /^\/say\?bekle=1/)
    assert.deepEqual(got[0].body, { text: 'Collecting wood, back soon.', channel: 'text', istekId: 'req-1234' })
    // Voice event -> channel voice; unknown event id -> clear code.
    const v = await call('POST', '/event', { source: 'discord_voice', discordId: '111111111111111111', user: 'x', text: 'hello', istekId: 'req-5678' })
    assert.equal((await call('POST', '/say', { text: 'hi', replyTo: Number(v.body.id) })).body.channel, 'voice')
    assert.equal((await call('POST', '/say', { text: 'hi', replyTo: 99999 })).body.code, 'SAY_UNKNOWN_EVENT')
    assert.equal((await call('POST', '/say', { text: 'third' })).body.code, 'SAY_BUDGET')
    bridgeState = { state: 'skipped', reason: 'no channel ready: telegram: MCMATE_TELEGRAM_TOKEN not set' }
    const off = await call('POST', '/say', { text: 'x' })
    assert.equal(off.body.code, 'BRIDGE_OFF')
    assert.match(off.body.message, /MCMATE_TELEGRAM_TOKEN not set/)
  } finally { await hub.close(); bridge.close() }
})

test('hub /state: idle nudge event when idle; none while stopped, busy or with queued events', NEEDS_BUILD, async () => {
  let t = 1_000_000
  const nudger = new IdleNudger({ enabled: true, idleSec: 20, goals: ['iron tools'], language: 'en' }, () => t)
  const { hub, companion, call } = await startHub({ nudger, now: () => t })
  const idle = { connected: true, activity: 'idle', health: 20, food: 20, inventorySummary: [], queuePending: 0, stopped: null, actionBlock: null, lastBusyAt: t - 30_000, lastActionAt: t - 30_000 }
  try {
    assert.equal((await call('POST', '/state', { state: { ...idle, stopped: 'friend' } })).body.nudged, undefined)
    assert.equal((await call('POST', '/state', { state: { ...idle, activity: 'resource.mine_block' } })).body.nudged, undefined)
    assert.equal((await call('POST', '/state', { state: { ...idle, queuePending: 1 } })).body.nudged, undefined)
    assert.equal((await call('POST', '/state', { state: { ...idle, actionBlock: 'PLUGIN_ACTION_BUDGET' } })).body.nudged, undefined)
    const r = await call('POST', '/state', { state: idle })
    assert.equal(r.body.nudged, 1)
    const e = hub.events().find((x) => x.kind === 'idle_nudge')
    assert.equal(e.source, 'system')
    assert.equal(e.priority, 'next')
    assert.match(e.text, /Goals: 1\. iron tools/)
    // The periodic tick does not repeat it before the (doubled) idle wait.
    t += 10_000
    assert.equal(companion.tick(), null)
    const st = (await call('GET', '/status')).body
    assert.equal(st.nudge.sent, 1)
    assert.equal(st.nudge.skipped.durduruldu, 1)
    assert.equal(st.state.connected, true)
  } finally { await hub.close() }
})

test('hub /session-end: summary note in <notes>/sessions and a session_summary event, once per session', async () => {
  const notes = fs.mkdtempSync(path.join(os.tmpdir(), 'g18-notes-'))
  const { hub, call } = await startHub({ notesDir: notes, bridgeState: () => ({ state: 'skipped', reason: 'no channel ready' }) })
  try {
    const stats = { startedAt: new Date(Date.now() - 12 * 60_000).toISOString(), toolCalls: 40, actions: 12, refused: 1, deaths: 1, reflexes: 2, nudges: 3, advisor: { calls: 1, usd: 0.0021, costUnknown: 0 }, channelReplies: 2, important: [{ at: new Date().toISOString(), kind: 'death', text: 'Died at 120, 64, -340 (zombie)' }] }
    const r = await call('POST', '/session-end', { reason: 'stop_playing', stats, origin: 'mcp-abc123' })
    assert.equal(r.body.ok, true)
    assert.match(r.body.file, /^sessions\/.*-plugin\.md$/)
    const md = fs.readFileSync(path.join(notes, r.body.file), 'utf8')
    assert.match(md, /Tool calls: 40, actions: 12/)
    assert.match(md, /Advisor: 1 calls, \$0\.0021/)
    assert.match(md, /Deaths: 1, reflexes: 2, idle nudges: 3/)
    assert.match(md, /Bridge: skipped/)
    assert.doesNotMatch(md, /-340/, 'coordinates scrubbed')
    const e = hub.events().find((x) => x.kind === 'session_summary')
    assert.equal(e.priority, 'later')
    assert.match(e.text, /Session ended \(stop_playing\): 12 min, 40 tool calls, 12 actions, advisor 1 calls/)
    const again = await call('POST', '/session-end', { reason: 'shutdown', stats, origin: 'mcp-abc123' })
    assert.equal(again.body.duplicate, true)
    assert.equal(hub.events().filter((x) => x.kind === 'session_summary').length, 1)
  } finally { await hub.close(); fs.rmSync(notes, { recursive: true, force: true }) }
})

test('summaryMarkdown + notesDirFor', () => {
  const md = summaryMarkdown({ reason: 'session_limit', stats: {}, startedAt: 0, endedAt: 60_000 })
  assert.match(md, /End: session_limit/)
  assert.equal(notesDirFor('/r', { memory: { localNotesDir: 'x/notes', notesDir: 'y' } }), path.resolve('/r', 'x/notes'))
  assert.equal(notesDirFor('/r', {}), path.join('/r', 'data', 'notes'))
})

const BRIDGE_ROOT = path.resolve('/inst')
const has = (...files) => (p) => files.some((f) => path.resolve(p) === path.resolve(BRIDGE_ROOT, f))
const installed = ['ses/src/bridge.js', 'ses/node_modules']

test('bridgePlan: starts for a ready channel, otherwise skipped with the reason', () => {
  const ids = { guildId: '111111111111111111', voiceChannelId: '222222222222222222', textChannelId: '333333333333333333' }
  const none = bridgePlan({ root: BRIDGE_ROOT, config: {}, env: {}, exists: has(...installed) })
  assert.equal(none.start, false)
  assert.match(none.reason, /no channel ready: discord: not configured; telegram: not enabled/)
  const tgNoToken = bridgePlan({ root: BRIDGE_ROOT, config: { channels: { telegram: { enabled: true } } }, env: {}, exists: has(...installed) })
  assert.equal(tgNoToken.start, false)
  assert.match(tgNoToken.reason, /telegram: MCMATE_TELEGRAM_TOKEN not set/)
  const tg = bridgePlan({ root: BRIDGE_ROOT, config: { channels: { telegram: { enabled: true } } }, env: { MCMATE_TELEGRAM_TOKEN: 'x' }, exists: has(...installed) })
  assert.deepEqual([tg.start, tg.channels, tg.discord], [true, ['telegram'], false])
  const dcNoToken = bridgePlan({ root: BRIDGE_ROOT, config: { channels: { discord: ids } }, env: {}, exists: has(...installed) })
  assert.match(dcNoToken.reason, /discord: no bot token/)
  const dc = bridgePlan({ root: BRIDGE_ROOT, config: { channels: { discord: ids } }, env: {}, exists: has(...installed, 'gizli/discord.env') })
  assert.deepEqual([dc.start, dc.channels, dc.discord], [true, ['discord'], true])
  assert.equal(bridgePlan({ root: BRIDGE_ROOT, config: { channels: { web: { enabled: true } } }, env: { MCMATE_PLUGIN_BRIDGE: '0' }, exists: has(...installed) }).start, false)
  assert.equal(bridgePlan({ root: BRIDGE_ROOT, config: { channels: { web: { enabled: true } } }, bridge: false, env: {}, exists: has(...installed) }).start, false)
  assert.match(bridgePlan({ root: BRIDGE_ROOT, config: { channels: { web: { enabled: true } } }, env: {}, exists: has('ses/src/bridge.js') }).reason, /dependencies not installed/)
})

test('servicePlan: hub gets the companion args; bridge without Discord runs --discordsuz', () => {
  const p = servicePlan({ root: BRIDGE_ROOT, configFile: path.join(BRIDGE_ROOT, 'config.json'), config: { channels: { web: { enabled: true } } }, execPath: 'node', env: {}, exists: has(...installed, 'config.json', '.env') })
  assert.ok(p.hub.args.includes('--root'))
  assert.ok(p.hub.args.includes('--bridge-state'))
  assert.equal(p.hub.args[p.hub.args.indexOf('--env-file') + 1], path.join(BRIDGE_ROOT, '.env'))
  assert.ok(p.voice.args.includes('--discordsuz'))
  const off = servicePlan({ root: BRIDGE_ROOT, config: {}, execPath: 'node', env: {}, exists: has(...installed) })
  assert.equal(off.voice, null)
  assert.equal(off.bridge.start, false)
})

test('hub notify: death/low health go to the bridge without a model (30 s per kind); nothing without a running bridge', async () => {
  const sent = []
  let t = 1_000_000
  let state = { state: 'started' }
  const hub = createEventHub({ port: 0 })
  const companion = createCompanion({ push: hub.push, events: hub.events, say: async (b) => { sent.push(b); return { ok: true } }, bridgeState: () => state, now: () => t })
  hub.onPush((e) => { void companion.notify(e) })
  hub.push({ source: 'game', kind: 'death', user: 'Bot', text: 'Died at 10, 64, -20 (zombie)', verifiedFriend: false })
  hub.push({ source: 'game', kind: 'death', user: 'Bot', text: 'Died again', verifiedFriend: false })
  hub.push({ source: 'game', kind: 'attacked_by_player', user: 'Alice', text: 'Alice hit me', verifiedFriend: true })
  hub.push({ source: 'game', kind: 'job_done', user: 'Bot', text: 'done', verifiedFriend: false })
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].channel, 'text')
  assert.match(sent[0].text, /^I died: /)
  assert.doesNotMatch(sent[0].text, /-20/)
  t += 31_000
  hub.push({ source: 'game', kind: 'low_health', user: 'Bot', text: 'health 4/20', verifiedFriend: false })
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.at(-1).channel, 'both')
  state = { state: 'skipped' }
  t += 31_000
  hub.push({ source: 'game', kind: 'kick', user: 'Bot', text: 'kicked', verifiedFriend: false })
  await new Promise((r) => setImmediate(r))
  assert.equal(sent.length, 2)
})
