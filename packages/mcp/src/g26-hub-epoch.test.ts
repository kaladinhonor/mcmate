// Gorev 26 (B10a, Y11, Y12 take-over, S5): the MCP side of hub protocol v2.
//   - GET /events names the epoch the cursor belongs to; a restarted hub answers `reset: true` at once and the client
//     reads it from 0 (before: the long poll was held for ids that could never come, so a voice/Discord "stop"
//     arrived up to waitMs late).
//   - POST /claim answers may name ids under another consumer's lease (`pending`); those stay queued instead of being
//     dropped as "already delivered", so this server can still deliver them when the harness plugin gives up.
//   - say_to_friends sends the epoch of the replied event (replyEpoch), so a reply to an event from before a hub
//     restart is refused by the hub instead of going to whoever got the same number afterwards.
// Fake fetch for the pure units; the real hub of this install (tools/mcmate/event-hub.mjs, loopback, random port)
// for the two-sided checks, in either layout. No Minecraft, no outside network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { HubClient, REPLY_AMBIGUOUS_MS, ReplyEpochs, type HubEvent } from './plugin-hub-client.js'
import { EventQueue, PluginGuard, pluginModeFromEnv, type QueuedEvent } from './plugin-mode.js'
import { registerPluginTools, type ClassOneDelivery, type PluginToolDeps } from './plugin-tools.js'
import { repoRoot } from './patch-integrity.js'

const KEY = 'k'.repeat(32)
function keyFile (): string {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g26-hub-')), 'key')
  fs.writeFileSync(f, KEY)
  return f
}

// ---------------------------------------------------------------- GET /events: epoch and reset (fake fetch)

interface FakeAnswer { events?: unknown[], last?: number, epoch?: string, reset?: boolean }
function client (answers: (url: URL, n: number) => FakeAnswer, legacy = false) {
  const urls: URL[] = []
  const got: HubEvent[] = []
  const c = new HubClient({
    url: 'http://127.0.0.1:1', keyFile: keyFile(), legacy, waitMs: 50, onEvent: (e) => got.push(e),
    fetch: (async (url: string) => { const u = new URL(url); urls.push(u); const body = answers(u, urls.length); return { ok: true, status: 200, json: async () => body } }) as any
  })
  return { c, urls, got }
}
const ev = (id: number, text: string): Record<string, unknown> => ({ id, at: Date.now(), source: 'voice', user: 'Alice', text, verifiedFriend: true })

test('G26 hub client: GET /events carries the known epoch (none before the first answer); events are tagged with it', async () => {
  const t = client((u) => ({ events: Number(u.searchParams.get('after')) < 1 ? [ev(1, 'hello')] : [], last: 1, epoch: 'A' }))
  assert.equal(await t.c.pollOnce(), true)
  assert.equal(t.urls[0]!.searchParams.has('epoch'), false, 'no epoch known yet: the parameter is not sent')
  assert.equal(await t.c.pollOnce(), true)
  assert.equal(t.urls[1]!.searchParams.get('epoch'), 'A')
  assert.equal(t.urls[1]!.searchParams.get('after'), '1')
  assert.deepEqual(t.got.map((e) => [e.id, e.epoch]), [[1, 'A']])
})

test('G26 hub client: reset answer = cursor back to 0, asked again at once, the new hub is read from its first event', async () => {
  // Hub A gave ids 1..3; hub B (restarted) has its own ids 1..2.
  let hub: 'A' | 'B' = 'A'
  const t = client((u) => {
    const after = Number(u.searchParams.get('after'))
    if (hub === 'A') return { events: [1, 2, 3].filter((id) => id > after).map((id) => ev(id, `a${id}`)), last: 3, epoch: 'A' }
    if (u.searchParams.get('epoch') !== 'B') return { events: [], last: 2, epoch: 'B', reset: true }
    return { events: [1, 2].filter((id) => id > after).map((id) => ev(id, `b${id}`)), last: 2, epoch: 'B' }
  })
  await t.c.pollOnce()
  assert.deepEqual(t.got.map((e) => e.text), ['a1', 'a2', 'a3'])
  hub = 'B'
  assert.equal(await t.c.pollOnce(), true)
  const [stale, again] = t.urls.slice(-2)
  assert.deepEqual([stale!.searchParams.get('after'), stale!.searchParams.get('epoch')], ['3', 'A'], 'the request names the old epoch')
  assert.deepEqual([again!.searchParams.get('after'), again!.searchParams.get('epoch')], ['0', 'B'], 'asked again at once from 0 with the new epoch')
  assert.deepEqual(t.got.map((e) => `${e.text}@${e.epoch}`), ['a1@A', 'a2@A', 'a3@A', 'b1@B', 'b2@B'])
  assert.equal(t.c.hubEpoch, 'B')
  assert.equal(t.c.stats.resets, 1)
})

test('G26 hub client: a reset answer on the first request (cursor 0) is not read as events and not looped on', async () => {
  // A hub that answers `reset` forever: one re-ask per call, then a failure so the polling loop backs off.
  const t = client(() => ({ events: [ev(9, 'must not be read')], last: 9, epoch: 'Z', reset: true }))
  assert.equal(await t.c.pollOnce(), false)
  assert.equal(t.urls.length, 2, 'exactly one re-ask')
  assert.deepEqual(t.got, [], 'the events of a reset answer are not read')
  assert.equal(t.c.stats.failed, 1)
})

test('G26 hub client: MCMATE_PLUGIN_HUB_LEGACY=1 keeps the old requests (no epoch parameter, reset ignored)', async () => {
  const t = client((u) => ({ events: Number(u.searchParams.get('after')) < 1 ? [ev(1, 'x')] : [], last: 1, epoch: 'A', reset: Number(u.searchParams.get('after')) >= 1 }), true)
  await t.c.pollOnce()
  assert.equal(await t.c.pollOnce(), true)
  assert.equal(t.urls.length, 2)
  assert.ok(t.urls.every((u) => !u.searchParams.has('epoch')))
  assert.equal(t.c.stats.resets, 0)
  const before = process.env.MCMATE_PLUGIN_HUB_LEGACY
  try {
    process.env.MCMATE_PLUGIN_HUB_LEGACY = '1'
    assert.equal(new HubClient({ url: 'http://127.0.0.1:1', onEvent: () => undefined }).legacy, true)
    delete process.env.MCMATE_PLUGIN_HUB_LEGACY
    assert.equal(new HubClient({ url: 'http://127.0.0.1:1', onEvent: () => undefined }).legacy, false)
  } finally { if (before === undefined) delete process.env.MCMATE_PLUGIN_HUB_LEGACY; else process.env.MCMATE_PLUGIN_HUB_LEGACY = before }
})

test('G26 hub client: the old epoch rule still works against a hub that knows neither the parameter nor reset', async () => {
  let hub: 'A' | 'B' = 'A'
  const t = client((u) => {
    const after = Number(u.searchParams.get('after'))
    const ids = hub === 'A' ? [1, 2, 3] : [1]
    return { events: ids.filter((id) => id > after).map((id) => ev(id, `${hub}${id}`)), last: ids.length, epoch: hub }
  })
  await t.c.pollOnce()
  hub = 'B'
  await t.c.pollOnce()
  assert.deepEqual(t.got.map((e) => e.text), ['A1', 'A2', 'A3', 'B1'])
})

// ---------------------------------------------------------------- claim: pending ids (fake request)

function claimClient (answer: Record<string, unknown> | null, legacy = false) {
  const bodies: any[] = []
  const c = new HubClient({
    url: 'http://127.0.0.1:1', keyFile: keyFile(), legacy, onEvent: () => undefined,
    requestFetch: (async (_url: string, init: { body?: string }) => { bodies.push(JSON.parse(init.body ?? '{}')); return { ok: answer !== null, status: answer ? 200 : 404, json: async () => answer ?? {} } }) as any
  })
  return { c, bodies }
}

test('G26 hub client: claimDetailed separates deliverable, leased (pending) and already delivered ids; old hubs and failures unchanged', async () => {
  const v2 = claimClient({ ok: true, claimed: [1], pending: [2], epoch: 'A' })
  const r = await v2.c.claimDetailed([1, 2, 3], 'A')
  assert.deepEqual([[...r!.claimed], [...r!.pending]], [[1], [2]], 'id 3 is in neither: delivered by someone else')
  assert.deepEqual(v2.bodies[0].epoch, 'A')
  assert.equal('leaseMs' in v2.bodies[0], false, 'the MCP claim stays permanent')
  assert.deepEqual([...(await v2.c.claim([1, 2, 3], 'A'))!], [1], 'claim() keeps its old answer')
  const old = await claimClient({ ok: true, claimed: [1, 2] }).c.claimDetailed([1, 2])
  assert.deepEqual([[...old!.claimed], [...old!.pending]], [[1, 2], []], 'a hub without `pending`')
  assert.equal(await claimClient(null).c.claimDetailed([1]), null, 'an unreachable or old hub: the caller delivers everything')
  const legacy = await claimClient({ ok: true, claimed: [1], pending: [2] }, true).c.claimDetailed([1, 2])
  assert.deepEqual([...legacy!.pending], [], 'the legacy flag ignores pending (the old drop)')
})

// ---------------------------------------------------------------- wait_for_events: leased events stay queued

function waitTool (delivery: ClassOneDelivery, extra: Partial<PluginToolDeps> = {}) {
  const queue = new EventQueue(50)
  const guard = new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0 })
  const tools = new Map<string, (args: any, extra: any) => Promise<any>>()
  registerPluginTools((name, _config, cb) => { tools.set(name, cb as any) }, { cfg: pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1' }), strict: false, queue, guard, status: () => ({}), onStop: async () => undefined, delivery, ...extra })
  const call = async (name: string, args: Record<string, unknown> = {}) => (await tools.get(name)!(args, undefined)).structuredContent as Record<string, any>
  return { queue, call }
}
const push = (queue: EventQueue, text: string, hubEventId: number): QueuedEvent => queue.push({ source: 'discord', kind: 'message', user: 'Alice', text, priority: 'next', verifiedFriend: true, data: { hubEventId, viaHub: true } })!

for (const waker of ['active', 'offline'] as const) {
  test(`G26 wait_for_events (waker ${waker}): an event under the harness plugin's lease is neither delivered nor dropped; it is delivered once the lease is gone`, async () => {
    const leased = new Set([7])
    const t = waitTool({
      waker: async () => waker,
      claim: async (events) => ({ deliver: events.filter((e) => !leased.has(Number(e.data?.hubEventId))), pending: events.filter((e) => leased.has(Number(e.data?.hubEventId))) })
    })
    const first = push(t.queue, 'come here', 7)
    const held = await t.call('wait_for_events', { timeout_ms: 300, max: 20 })
    assert.deepEqual(held.events, [], 'not delivered while the plugin holds the lease')
    assert.equal(held.heldByPlugin, 1)
    assert.equal('alreadyDelivered' in held, false, 'a leased event is not counted as delivered')
    assert.equal(t.queue.size, 1, 'the event is back in the queue (before the fix it was dropped here)')
    assert.equal(held.pending, 1)
    // The plugin's prompt failed and it released the lease (or the lease ran out): the same event is delivered now.
    leased.clear()
    const taken = await t.call('wait_for_events', { timeout_ms: 300, max: 20 })
    assert.deepEqual(taken.events.map((e: any) => [e.id, e.text]), [[first.id, 'come here']], 'same queue id, delivered once')
    assert.equal(t.queue.size, 0)
    assert.deepEqual((await t.call('wait_for_events', { timeout_ms: 50, max: 20 })).events, [])
  })
}

test('G26 wait_for_events: a leased event does not hide a deliverable one behind it; a bare array answer is the old contract', async () => {
  const t = waitTool({ waker: async () => 'active', claim: async (events) => ({ deliver: events.filter((e) => e.data?.hubEventId !== 1), pending: events.filter((e) => e.data?.hubEventId === 1) }) })
  push(t.queue, 'leased', 1)
  push(t.queue, 'free', 2)
  const r = await t.call('wait_for_events', { timeout_ms: 300, max: 1 })
  assert.deepEqual(r.events.map((e: any) => e.text), ['free'], 'the second round drains past the held event')
  assert.equal(r.heldByPlugin, 1)
  assert.deepEqual(t.queue.list().map((e) => e.text), ['leased'])
  const old = waitTool({ waker: async () => 'active', claim: async (events) => events.filter((e) => e.data?.hubEventId !== 1) })
  push(old.queue, 'delivered elsewhere', 1)
  const o = await old.call('wait_for_events', { timeout_ms: 300, max: 20 })
  assert.deepEqual([o.events.length, o.alreadyDelivered, old.queue.size], [0, 1, 0])
})

test('G26 EventQueue.restore: keeps id, time and order, wakes nobody, tells no listener, never duplicates', () => {
  const queue = new EventQueue(3)
  let heard = 0
  queue.onPush(() => { heard++ })
  const a = push(queue, 'a', 1)
  const b = push(queue, 'b', 2)
  const drained = queue.drain(1)
  assert.deepEqual(drained.map((e) => e.text), ['a'])
  queue.restore(drained)
  queue.restore(drained)
  assert.deepEqual(queue.list().map((e) => [e.id, e.text]), [[a.id, 'a'], [b.id, 'b']])
  assert.equal(heard, 2, 'restore is not a new event (not forwarded, not counted again)')
})

// ---------------------------------------------------------------- say_to_friends: replyEpoch

test('G26 ReplyEpochs: the epoch that gave the id; after a restart the old id is stale; a fresh collision is refused on purpose', () => {
  let now = 1_000_000
  const r = new ReplyEpochs(3, () => now)
  assert.equal(r.get(5), undefined, 'an id this server never saw: no epoch is sent (the old request)')
  r.note(5, 'A')
  assert.equal(r.get(5), 'A')
  // The hub restarted and this server has not seen the new #5 yet: a reply to 5 still names epoch A, which the new
  // hub refuses (SAY_STALE_EVENT) instead of sending it to whoever holds number 5 now.
  now += 60_000
  assert.equal(r.get(5), 'A')
  // The new hub's #5 arrives one minute after the old one: nobody can tell which the model means, so the older epoch
  // is returned (the hub refuses, the model answers without reply_to) until the collision window has passed.
  r.note(5, 'B')
  assert.equal(r.get(5), 'A', 'ambiguous: refused rather than guessed')
  now += REPLY_AMBIGUOUS_MS
  assert.equal(r.get(5), 'B', 'after the window the newest epoch is the answer')
  // An old id whose first sighting is long ago is not ambiguous when a new hub reuses the number.
  r.note(6, 'B')
  now += REPLY_AMBIGUOUS_MS + 1
  r.note(6, 'C')
  assert.equal(r.get(6), 'C')
  // Bounded, and junk is ignored.
  r.note(7, 'C'); r.note(8, 'C'); r.note(9, 'C')
  assert.equal(r.get(5), undefined, 'oldest entry dropped at capacity')
  for (const bad of [0, -1, 1.5, '5', null, undefined]) r.note(bad, 'C')
  r.note(10, undefined)
  assert.equal(r.get(10), undefined)
})

test('G26 say_to_friends: reply_to goes out with the replied event\'s epoch; unknown ids and no reply_to send none; the hub\'s refusal reaches the model', async () => {
  const sent: any[] = []
  let answer: Record<string, unknown> = { ok: true, channel: 'text', replyTo: 4, replyEpoch: 'A' }
  const t = waitTool({ waker: async () => 'active', claim: async (e) => e }, {
    hub: { request: async (_method, pathname, body) => { sent.push({ pathname, body }); return { ok: true, status: 200, body: answer } } },
    replyEpoch: (id) => id === 4 ? 'A' : undefined
  })
  assert.equal((await t.call('say_to_friends', { text: 'on my way', reply_to: 4 })).ok, true)
  assert.deepEqual(sent[0], { pathname: '/say', body: { text: 'on my way', replyTo: 4, replyEpoch: 'A' } })
  await t.call('say_to_friends', { text: 'hello', reply_to: 99 })
  assert.deepEqual(sent[1].body, { text: 'hello', replyTo: 99 }, 'unknown id: the old request body')
  await t.call('say_to_friends', { text: 'hello all' })
  assert.deepEqual(sent[2].body, { text: 'hello all' })
  answer = { ok: false, code: 'SAY_STALE_EVENT', message: 'event 4 is from an earlier hub start; answer without reply_to.' }
  const stale = await t.call('say_to_friends', { text: 'on my way', reply_to: 4 })
  assert.deepEqual([stale.ok, stale.code], [false, 'SAY_STALE_EVENT'])
  assert.match(stale.message, /without reply_to/)
})

// ---------------------------------------------------------------- the real hub of this install (either layout)

const hubFile = [path.join(repoRoot, '..', 'tools', 'mcmate', 'event-hub.mjs'), path.join(repoRoot, '..', '..', 'tools', 'mcmate', 'event-hub.mjs')].find((f) => fs.existsSync(f))
const realHub = hubFile ? await import(pathToFileURL(hubFile).href) as { createEventHub: (o: Record<string, unknown>) => any } : undefined
// The hub is a SOURCE file of both layouts (private tree and open-source tree), so its absence is never normal:
// with MCMATE_TEST_REQUIRE_BUILD=1 (CI) the tests below FAIL instead of skipping (before: a silent skip).
function hubSkipDecision (found: boolean, env: NodeJS.ProcessEnv): { skip: false | string; fails: boolean } {
  const required = env.MCMATE_TEST_REQUIRE_BUILD === '1'
  return { skip: found || required ? false : 'tools/mcmate/event-hub.mjs is not part of this checkout (MCMATE_TEST_REQUIRE_BUILD=1 makes this a failure)', fails: !found && required }
}
const hubDecision = hubSkipDecision(Boolean(realHub), process.env)
const noHub = hubDecision.skip
const hubRequired = (decision = hubDecision): void => {
  if (decision.fails) assert.fail('tools/mcmate/event-hub.mjs not found next to this package (tried ../tools and ../../tools); MCMATE_TEST_REQUIRE_BUILD=1 requires it')
}

test('K6: a missing hub file is a skip by default and a failure with MCMATE_TEST_REQUIRE_BUILD=1', () => {
  assert.deepEqual(hubSkipDecision(true, {}), { skip: false, fails: false })
  assert.deepEqual(hubSkipDecision(true, { MCMATE_TEST_REQUIRE_BUILD: '1' }), { skip: false, fails: false })
  const soft = hubSkipDecision(false, {})
  assert.match(String(soft.skip), /MCMATE_TEST_REQUIRE_BUILD=1/, 'the skip names its reason and the switch')
  assert.equal(soft.fails, false)
  const hard = hubSkipDecision(false, { MCMATE_TEST_REQUIRE_BUILD: '1' })
  assert.deepEqual(hard, { skip: false, fails: true }, 'CI: not skipped')
  assert.throws(() => hubRequired(hard), /event-hub\.mjs not found .*MCMATE_TEST_REQUIRE_BUILD=1 requires it/, 'and the test body fails')
  assert.equal(typeof hubSkipDecision(false, { MCMATE_TEST_REQUIRE_BUILD: 'true' }).skip, 'string', 'only the exact value 1')
  assert.doesNotThrow(() => hubRequired(soft))
})

/** A HubClient whose requests go to whichever hub is "running" now (a restart = a new hub object, new epoch, ids from 1). */
function againstReal (legacy: boolean, waitMs: number) {
  const state: { url: string } = { url: '' }
  const got: Array<HubEvent & { ms: number }> = []
  const t0 = Date.now()
  const reroute = (url: string): string => state.url + url.slice('http://hub'.length)
  const c = new HubClient({
    url: 'http://hub', keyFile: keyFile(), legacy, waitMs, retryMs: 50, startedAt: 0, onEvent: (e) => got.push({ ...e, ms: Date.now() - t0 }),
    fetch: ((url: string, init: any) => fetch(reroute(url), init)) as any,
    requestFetch: ((url: string, init: any) => fetch(reroute(url), init)) as any
  })
  return { c, state, got, t0 }
}

for (const legacy of [false, true]) {
  test(`G26 real hub: after a hub restart a "stop" that is already waiting ${legacy ? 'is held for the whole long poll by the old request (MCMATE_PLUGIN_HUB_LEGACY=1)' : 'reaches the MCP at once'}`, { skip: noHub }, async () => {
    hubRequired()
    const waitMs = 2_500
    const t = againstReal(legacy, waitMs)
    const a = realHub!.createEventHub({ port: 0, key: KEY, epoch: 'aaaaaaaaaaaaaaaa', env: {} })
    t.state.url = (await a.listen()).url
    for (const text of ['one', 'two', 'three']) a.push({ source: 'voice', user: 'Alice', text, verifiedFriend: true })
    assert.equal(await t.c.pollOnce(), true)
    assert.equal(t.got.length, 3, 'cursor is at 3 on hub A')
    await a.close()
    // The hub restarts; three events (the third is the stop) arrive before this client asks again. The cursor (3)
    // equals the new hub's last id, so a request without an epoch looks up to date and is held for waitMs.
    const b = realHub!.createEventHub({ port: 0, key: KEY, epoch: 'bbbbbbbbbbbbbbbb', env: {} })
    t.state.url = (await b.listen()).url
    try {
      for (const text of ['hello', 'are you there', 'stop']) b.push({ source: 'voice', user: 'Alice', text, verifiedFriend: true })
      const asked = Date.now()
      assert.equal(await t.c.pollOnce(), true)
      const ms = Date.now() - asked
      const stop = t.got.find((e) => e.text === 'stop' && e.epoch === 'bbbbbbbbbbbbbbbb')
      assert.ok(stop, 'the stop from the new hub is delivered')
      if (legacy) assert.ok(ms >= waitMs - 200, `old request: held for the long poll (${ms} ms)`)
      else assert.ok(ms < 1_000, `no wait for ids that cannot come (${ms} ms, long poll is ${waitMs} ms)`)
      assert.equal(t.c.hubEpoch, 'bbbbbbbbbbbbbbbb')
    } finally { await b.close() }
  })
}

test('G26 real hub: an id under the harness plugin\'s lease is pending for the MCP, claimable after release; a stale epoch records nothing', { skip: noHub }, async () => {
  hubRequired()
  const t = againstReal(false, 200)
  const hub = realHub!.createEventHub({ port: 0, key: KEY, epoch: 'cccccccccccccccc', env: {} })
  t.state.url = (await hub.listen()).url
  try {
    hub.push({ source: 'discord', user: 'Alice', text: 'come here', verifiedFriend: true })
    hub.push({ source: 'discord', user: 'Alice', text: 'bring wood', verifiedFriend: true })
    assert.equal(await t.c.pollOnce(), true)
    assert.equal(t.c.hubEpoch, 'cccccccccccccccc')
    // The harness plugin leases #1 before prompting the model (its prompt has not succeeded yet).
    const lease = await fetch(`${t.state.url}/claim`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mcmate-event-key': KEY }, body: JSON.stringify({ ids: [1], by: 'waker', claimant: 'opencode-1', epoch: 'cccccccccccccccc', leaseMs: 60_000 }) })
    assert.deepEqual((await lease.json() as any).claimed, [1])
    const during = await t.c.claimDetailed([1, 2])
    assert.deepEqual([[...during!.claimed], [...during!.pending]], [[2], [1]], '#1 is not the MCP\'s to deliver yet, and not delivered either')
    assert.deepEqual([...(await t.c.delivered([1, 2]))!], [], 'a lease is not a delivery: pruneDelivered keeps #1 queued')
    // The prompt failed for good: the plugin gives the event back, the MCP takes it over.
    const release = await fetch(`${t.state.url}/claim`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mcmate-event-key': KEY }, body: JSON.stringify({ ids: [1], by: 'waker', claimant: 'opencode-1', epoch: 'cccccccccccccccc', release: true }) })
    assert.deepEqual((await release.json() as any).released, [1])
    const after = await t.c.claimDetailed([1])
    assert.deepEqual([[...after!.claimed], [...after!.pending]], [[1], []])
    // An id from an earlier hub start: deliverable, and it must not close this hub's own #3 for anyone.
    hub.push({ source: 'discord', user: 'Alice', text: 'third', verifiedFriend: true })
    assert.deepEqual([...(await t.c.claimDetailed([3], 'an-older-epoch'))!.claimed], [3])
    assert.deepEqual(hub.peekClaims([3], 'someone-else'), { delivered: [], pending: [] }, 'nothing was recorded for the stale claim')
  } finally { await hub.close() }
})
