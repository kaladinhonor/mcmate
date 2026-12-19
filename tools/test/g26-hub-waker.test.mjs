// Release fix 26 (Y11, Y12, B10): the harness plugins' shared waker (plugin/shared/waker-core.js) against the real
// event hub. What is shown here, each with the switch that restores the earlier behaviour:
//   - Y11: an id from before a hub restart neither loses its own message nor takes the new hub's event with the same
//     number away from the MCP server (MCMATE_WAKER_CLAIM_EPOCH=0 shows the loss again).
//   - B10a: an event pushed to a restarted hub before the plugin reconnects arrives at once, not after waitMs.
//   - Y12: nothing is claimed for good before the prompt went out; a failed prompt is retried without a new event;
//     a failed stop keeps its stop message; after the last retry the events are released (the MCP can deliver
//     them) but kept and tried again later, without a second delivery (MCMATE_WAKER_GIVE_UP_DROP=1 drops them);
//     a session that is gone is looked up again; the queue is bounded; failed context is released; a stop that
//     another consumer holds a lease on stays a stop.
//   - An older hub (no lease, no release, no reset) and a hub without /claim still work (fail open).
// Only 127.0.0.1, no harness, no model.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as core from '../../plugin/shared/waker-core.js'
import { KEY_HEADER, createEventHub, writeKeyFile } from '../mcmate/event-hub.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g26-waker-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 4000, what = 'condition') => { const end = Date.now() + ms; while (Date.now() < end) { if (await fn()) return; await sleep(10) } assert.fail(`timed out waiting for ${what}`) }
const FAST = { debounceMs: 5, retryBaseMs: 10, retryMaxMs: 40 }
let seq = 0

async function startHub(opts = {}) {
  const hub = createEventHub({ port: 0, env: {}, ...opts })
  const { url, port } = await hub.listen()
  const keyFile = path.join(dir, `key-${++seq}`)
  writeKeyFile(keyFile, hub.key)
  const claim = async (ids, by, extra = {}) => (await fetch(`${url}/claim`, { method: 'POST', headers: { [KEY_HEADER]: hub.key, 'content-type': 'application/json' }, body: JSON.stringify({ ids, by, ...extra }) })).json()
  const mcp = (ids, extra = {}) => claim(ids, 'mcp', { origin: 'mcp-aaaaaa', epoch: hub.epoch, ...extra })
  /** A hub event as pollHub hands it to the waker (tagged with the hub start). */
  const say = (text, extra = {}) => ({ ...hub.push({ source: 'discord', user: 'Bob', role: 'owner', verifiedFriend: true, text, ...extra }), epoch: hub.epoch })
  return { hub, url, port, keyFile, claim, mcp, say }
}

/** A harness api whose prompt()/context() fail while fail(n, kind) says so. */
function fakeApi({ fail = () => null, sessions = ['s1'] } = {}) {
  const calls = []
  const prompts = []
  let n = 0
  let created = 0
  const api = {
    findSession: async () => { calls.push(['find']); return sessions[0] },
    createSession: async () => { created++; const id = `new-${created}`; calls.push(['create', id]); return id },
    prompt: async (id, text) => { n++; calls.push(['try', id]); const e = fail(n, 'prompt', id); if (e) throw e; prompts.push({ id, text }) },
    context: async (id, text) => { n++; const e = fail(n, 'context', id); if (e) throw e; calls.push(['context', id, text]) },
    interrupt: async (id) => { calls.push(['interrupt', id]) },
  }
  return { api, calls, prompts, tries: () => calls.filter((c) => c[0] === 'try').length }
}

// ---------------------------------------------------------------- Y11

test('Y11: an event queued before a hub restart is still prompted, and does not take the new hub\'s #1 from the MCP', async () => {
  const a = await startHub()
  let b
  try {
    const target = { url: a.url, keyFile: a.keyFile }
    const { api, prompts } = fakeApi()
    const w = core.createWaker({ api, session: 's1', ...FAST, claim: core.hubClaimer({ url: () => target.url, keyFile: () => target.keyFile }) })
    w.setBusy('s1', true)
    w.onEvent(a.say('build the bridge (old hub, #1)'))
    await sleep(30)
    assert.equal(prompts.length, 0, 'queued while the session is busy; nothing claimed yet')
    await a.hub.close()
    b = await startHub()
    Object.assign(target, { url: b.url, keyFile: b.keyFile })
    b.say('someone else, new hub #1')
    // Order 1 (the reverse of the reported loss): the MCP delivered the NEW #1 first.
    assert.deepEqual((await b.mcp([1])).claimed, [1])
    w.setBusy('s1', false)
    await until(() => prompts.length === 1, 3000, 'the old event\'s prompt')
    await w.flush()
    assert.match(prompts[0].text, /build the bridge \(old hub, #1\)/, 'the old message was not mistaken for "delivered by the MCP"')
    // Order 2: the stale claim came first and must not have recorded anything on the new hub.
    b.say('new hub #2')
    const { api: api2, prompts: p2 } = fakeApi()
    const w2 = core.createWaker({ api: api2, session: 's1', ...FAST, claim: core.hubClaimer({ url: b.url, keyFile: b.keyFile }) })
    await w2.onEvent({ id: 2, source: 'discord', role: 'owner', text: 'old hub #2', epoch: a.hub.epoch })
    await w2.flush()
    assert.equal(p2.length, 1)
    assert.deepEqual((await b.mcp([2])).claimed, [2], 'the new hub\'s #2 is still the MCP\'s to deliver')
  } finally { await a.hub.close(); await b?.hub.close() }
})

test('Y11 rollback: without the epoch (MCMATE_WAKER_CLAIM_EPOCH=0) the old message is dropped - the loss the fix closes', async () => {
  assert.equal(core.claimEpochEnabled({}), true)
  assert.equal(core.claimEpochEnabled({ MCMATE_WAKER_CLAIM_EPOCH: '0' }), false)
  const b = await startHub()
  try {
    b.say('someone else, new hub #1')
    await b.mcp([1])
    const { api, prompts } = fakeApi()
    const w = core.createWaker({ api, session: 's1', ...FAST, claim: core.hubClaimer({ url: b.url, keyFile: b.keyFile, withEpoch: false }) })
    await w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'build the bridge (old hub, #1)', epoch: 'previous-start' })
    await w.flush()
    assert.equal(prompts.length, 0, 'taken for the event the MCP delivered')
  } finally { await b.hub.close() }
})

test('Y11: the claim body names the epoch per hub start; events without one keep the earlier body', async () => {
  const bodies = []
  const fetchImpl = async (_url, init) => { const body = JSON.parse(init.body); bodies.push(body); return { ok: true, json: async () => ({ ok: true, claimed: body.ids }) } }
  const claim = core.hubClaimer({ url: 'http://127.0.0.1:1', fetchImpl })
  const events = [{ id: 1, epoch: 'A' }, { id: 2, epoch: 'B' }, { id: 3, epoch: 'A' }, { id: 4 }, { text: 'no id' }]
  assert.deepEqual(await claim(events), events)
  assert.deepEqual(bodies.map((b) => [b.epoch, b.ids, b.leaseMs, b.by]), [['A', [1, 3], core.CLAIM_LEASE_MS, 'waker'], ['B', [2], core.CLAIM_LEASE_MS, 'waker'], [undefined, [4], core.CLAIM_LEASE_MS, 'waker']])
  assert.ok(bodies.every((b) => b.claimant === claim.claimant && /^waker-[0-9a-f]{12}$/.test(b.claimant)))
  bodies.length = 0
  const legacy = core.hubClaimer({ url: 'http://127.0.0.1:1', fetchImpl, withEpoch: false, leaseMs: 0 })
  await legacy(events)
  assert.deepEqual(bodies.map((b) => Object.keys(b).sort()), [['by', 'claimant', 'ids']], 'the Görev 25 body')
  await legacy.ack(events)
  assert.equal(bodies.length, 1, 'no receipt when the claim was permanent already')
})

// ---------------------------------------------------------------- B10a

test('B10a: an event pushed to the restarted hub before the plugin reconnects is delivered at once (same cursor value too)', async () => {
  for (const before of [3, 1]) { // 1 = the case "old cursor == new last id"
    const a = await startHub()
    const keyFile = a.keyFile
    const got = []
    const urls = []
    const fetchImpl = (u, init) => { urls.push(String(u)); return fetch(u, init) }
    for (let i = 0; i < before; i++) a.say(`old ${i + 1}`)
    const stop = core.pollHub({ url: a.url, keyFile, onEvent: (e) => got.push(e), waitMs: 5000, retryMs: 150, fetchImpl })
    let b
    try {
      await until(() => got.length === before, 3000, 'the old hub\'s events')
      assert.ok(got.every((e) => e.epoch === a.hub.epoch), 'every event carries the epoch of its hub start')
      await a.hub.close()
      b = createEventHub({ port: a.port, env: {} })
      await b.listen()
      writeKeyFile(keyFile, b.key)
      b.push({ source: 'discord', user: 'Bob', verifiedFriend: true, text: 'stop' }) // before the client is back
      const t0 = Date.now()
      await until(() => got.some((e) => e.text === 'stop'), 4000, 'the event from the new hub')
      const ms = Date.now() - t0
      assert.ok(ms < 2000, `delivered ${ms} ms after the push (retry pause 150 ms), not after waitMs 5000 ms`)
      assert.equal(got.at(-1).epoch, b.epoch)
      assert.ok(urls.some((u) => u.includes(`after=${before}&`) && u.includes(`epoch=${a.hub.epoch}`)), 'the reconnect named the old epoch')
    } finally { stop(); await a.hub.close(); await b?.close() }
  }
})

test('B10a: MCMATE_WAKER_CLAIM_EPOCH=0 polls without the epoch and does not tag events; a hub that only resets cannot spin the loop', async () => {
  const seen = []
  let n = 0
  const got = []
  const logs = []
  const keyFile = path.join(dir, 'k-poll'); fs.writeFileSync(keyFile, 'k')
  const stop = core.pollHub({ url: 'http://hub', keyFile, withEpoch: false, waitMs: 1, retryMs: 20, onEvent: (e) => got.push(e), fetchImpl: async (u) => { seen.push(String(u)); n++; return { ok: true, json: async () => (n === 1 ? { epoch: 'A', last: 1, events: [{ id: 1, text: 'x' }] } : new Promise(() => {})) } } })
  await until(() => got.length === 1)
  stop()
  assert.equal(got[0].epoch, undefined)
  assert.ok(!seen.join(' ').includes('epoch='))
  // A hub that answers reset forever: the loop backs off (retryMs) instead of asking without a pause.
  let asks = 0
  const stop2 = core.pollHub({ url: 'http://hub', keyFile, waitMs: 1, retryMs: 60, onEvent: () => {}, log: (l) => logs.push(l), fetchImpl: async () => { asks++; return { ok: true, json: async () => ({ epoch: 'A', last: 0, events: [], reset: true }) } } })
  await sleep(200)
  stop2()
  assert.ok(asks <= 12, `${asks} requests in 200 ms`)
  assert.ok(logs.some((l) => /keeps resetting/.test(l)))
})

// ---------------------------------------------------------------- Y12

test('Y12: a failed prompt is retried without a new event; the claim is a lease until the prompt went out', async () => {
  const h = await startHub()
  try {
    let during
    const { api, prompts, tries } = fakeApi({ fail: (n) => (n === 1 ? new Error('server restarting') : null) })
    const realPrompt = api.prompt
    api.prompt = async (id, text) => { if (!during) during = await h.mcp([1], { peek: true }); return realPrompt(id, text) }
    const w = core.createWaker({ api, session: 's1', ...FAST, claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.onEvent(h.say('come here'))
    await until(() => prompts.length === 1, 3000, 'the retry')
    await w.flush()
    assert.equal(tries(), 2, 'one failure, one retry; no new event was needed')
    assert.equal(prompts.length, 1, 'the event became one prompt')
    assert.match(prompts[0].text, /come here/)
    assert.deepEqual([during.delivered, during.pending], [[], [1]], 'before the prompt: leased, not "delivered" (the MCP keeps the event)')
    assert.deepEqual((await h.mcp([1], { peek: true })).delivered, [1], 'after the prompt: the receipt made it permanent')
    assert.deepEqual((await h.mcp([1])).claimed, [], 'the MCP does not deliver it a second time')
    assert.equal(w.queued, 0)
  } finally { await h.hub.close() }
})

test('Y12 rollback: MCMATE_WAKER_RETRY=0 and MCMATE_WAKER_LEASE=0 give the earlier behaviour (no retry, permanent claim, event stuck)', async () => {
  assert.deepEqual([core.retryEnabled({}), core.retryEnabled({ MCMATE_WAKER_RETRY: '0' }), core.leaseEnabled({}), core.leaseEnabled({ MCMATE_WAKER_LEASE: '0' })], [true, false, true, false])
  const h = await startHub()
  try {
    const { api, prompts, tries } = fakeApi({ fail: (n) => (n === 1 ? new Error('server restarting') : null) })
    const w = core.createWaker({ api, session: 's1', ...FAST, retry: false, claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile, leaseMs: 0 }) })
    await w.onEvent(h.say('come here'))
    await sleep(200)
    assert.equal(tries(), 1, 'no second attempt on its own')
    assert.equal(prompts.length, 0)
    assert.equal(w.queued, 1)
    assert.deepEqual((await h.mcp([1], { peek: true })).delivered, [1], 'and the MCP was told it is delivered: the event sits only in the plugin')
  } finally { await h.hub.close() }
})

test('Y12: a stop whose prompt failed keeps its stop message; the MCP\'s "stopped" notice is not skipped as a duplicate', async () => {
  // (a) the retry alone carries the stop
  {
    const { api, prompts, calls } = fakeApi({ fail: (n) => (n === 1 ? new Error('down') : null) })
    const w = core.createWaker({ api, session: 's1', ...FAST })
    w.setBusy('s1', true)
    w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'mine some iron' })
    w.onEvent({ id: 2, source: 'voice', role: 'owner', text: 'dur' })
    await until(() => prompts.length === 1, 3000, 'the stop retry')
    await w.flush()
    assert.match(prompts[0].text, /^mcmate: a friend said stop\./, 'the retry is a stop prompt')
    assert.match(prompts[0].text, /mine some iron[\s\S]*: dur$/, 'the queued message and the stop itself are both there')
    assert.ok(calls.some((c) => c[0] === 'interrupt'))
  }
  // (b) the MCP's notice arrives while the stop is still undelivered: it must become a turn, not a skipped duplicate
  {
    const { api, prompts } = fakeApi({ fail: (n) => (n === 1 ? new Error('down') : null) })
    const w = core.createWaker({ api, session: 's1', debounceMs: 5, retryBaseMs: 5_000 })
    await w.onEvent({ id: 2, source: 'voice', role: 'owner', text: 'dur' })
    assert.equal(prompts.length, 0)
    await w.onEvent({ id: 3, source: 'system', kind: 'stopped', priority: 'now', text: 'Bob said stop: actions cancelled.' })
    assert.equal(prompts.length, 1, 'not skipped although it came within 15 s of the stop')
    assert.match(prompts[0].text, /^mcmate: a friend said stop\./)
    assert.match(prompts[0].text, /: dur\n\[mcmate system stopped #3\]/)
    await w.flush()
  }
  // (c) the earlier behaviour: the stop message is gone and the notice is skipped
  {
    const { api, prompts } = fakeApi({ fail: (n) => (n === 1 ? new Error('down') : null) })
    const w = core.createWaker({ api, session: 's1', debounceMs: 5, retry: false })
    await w.onEvent({ id: 2, source: 'voice', role: 'owner', text: 'dur' })
    await w.onEvent({ id: 3, source: 'system', kind: 'stopped', priority: 'now', text: 'Bob said stop: actions cancelled.' })
    await w.flush()
    assert.equal(prompts.length, 0, 'the model was never told about the stop')
    assert.equal(w.queued, 0)
  }
})

// Second round (adversarial check K7): the first form of the fix dropped the events here after the last retry. With a
// live waker the model is told not to call wait_for_events, so nobody delivered them. Now they stay queued.
const REST = { debounceMs: 5, retryBaseMs: 10, retryMaxMs: 60_000 } // 5 tries within ~150 ms, then a rest the test controls

test('Y12: after the last retry the events are released on the hub but kept; a new event delivers both in one prompt', async () => {
  const h = await startHub()
  try {
    const logs = []
    let down = true
    const { api, prompts, tries } = fakeApi({ fail: () => (down ? new Error('prompt rejected') : null) })
    const w = core.createWaker({ api, session: 's1', ...REST, log: (l) => logs.push(l), claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.onEvent(h.say('are you there'))
    await until(() => logs.some((l) => /1 event\(s\) not delivered after 5 tries; kept/.test(l)), 4000, 'the waker to rest')
    await sleep(150)
    assert.equal(tries(), 5, 'five attempts, then a rest (no busy retry loop)')
    assert.equal(prompts.length, 0)
    assert.equal(w.queued, 1, 'the event is still the waker\'s to deliver')
    const peek = await h.mcp([1], { peek: true })
    assert.deepEqual([peek.delivered, peek.pending], [[], []], 'released on the hub: wait_for_events could take it')
    // The harness is back; the next event arrives.
    down = false
    w.onEvent(h.say('second message'))
    await until(() => prompts.length === 1, 3000, 'the prompt after the outage')
    await w.flush()
    assert.match(prompts[0].text, /are you there/, 'the event from before the outage reached the model')
    assert.match(prompts[0].text, /second message/)
    await sleep(120)
    assert.equal(prompts.length, 1, 'one prompt, nothing twice')
    assert.equal(w.queued, 0)
    assert.deepEqual((await h.mcp([1, 2], { peek: true })).delivered, [1, 2], 'confirmed on the hub: the MCP drops both')
  } finally { await h.hub.close() }
})

test('Y12: while the waker rests it tries again by itself every retryMaxMs (no new event needed)', async () => {
  const h = await startHub()
  try {
    const logs = []
    const { api, prompts, tries } = fakeApi({ fail: (n) => (n <= 6 ? new Error('down') : null) })
    const w = core.createWaker({ api, session: 's1', debounceMs: 5, retryBaseMs: 5, retryMaxMs: 60, log: (l) => logs.push(l), claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.onEvent(h.say('still here'))
    await until(() => prompts.length === 1, 4000, 'the delivery after the rest')
    await w.flush()
    assert.equal(tries(), 7, '5 tries, one failed try in the rest, then the delivery')
    assert.equal(logs.filter((l) => /not delivered after 5 tries/.test(l)).length, 1, 'said once, not at every try of the rest')
    assert.match(prompts[0].text, /still here/)
    assert.deepEqual((await h.mcp([1], { peek: true })).delivered, [1])
  } finally { await h.hub.close() }
})

test('second review: a rest creates at most one session when the host cannot find it again (it used to create one per try)', async () => {
  const h = await startHub()
  try {
    const { api, calls, prompts } = fakeApi({ sessions: [], fail: (n) => (n <= 12 ? new Error('down') : null) })
    const w = core.createWaker({ api, session: 'dedicated', debounceMs: 5, retryBaseMs: 5, retryMaxMs: 30, log: () => {}, claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.onEvent(h.say('hello'))
    await until(() => prompts.length === 1, 6000, 'the delivery after the rest')
    await w.flush()
    const tries = calls.filter((c) => c[0] === 'try')
    assert.equal(tries.length, 13)
    // Tries 1-5 come before the rest (the session is looked up again from the third failure on); tries 6-13 are the rest.
    const restIds = new Set(tries.slice(5).map((c) => c[1]))
    assert.equal(restIds.size, 1, 'one session for the whole rest')
    assert.ok(calls.filter((c) => c[0] === 'create').length <= 4, 'the number of sessions does not grow with the tries')
    assert.equal(prompts[0].id, [...restIds][0], 'the delivery goes to that session')
  } finally { await h.hub.close() }
})

test('Y12: an event the MCP delivered while the waker rested is not prompted again', async () => {
  const h = await startHub()
  try {
    const logs = []
    let down = true
    const { api, prompts } = fakeApi({ fail: () => (down ? new Error('down') : null) })
    const w = core.createWaker({ api, session: 's1', ...REST, log: (l) => logs.push(l), claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.onEvent(h.say('taken by wait_for_events'))
    await until(() => logs.some((l) => /not delivered after 5 tries/.test(l)), 4000, 'the waker to rest')
    await sleep(30)
    assert.deepEqual((await h.mcp([1])).claimed, [1], 'released, so wait_for_events hands the event to the model')
    down = false
    w.onEvent(h.say('fresh one'))
    await until(() => prompts.length === 1, 3000, 'the prompt')
    await w.flush()
    assert.doesNotMatch(prompts[0].text, /taken by wait_for_events/, 'no double delivery')
    assert.match(prompts[0].text, /fresh one/)
    assert.equal(w.queued, 0)
  } finally { await h.hub.close() }
})

test('Y12: new events during the rest do not turn into a busy loop (one try per event, retryBaseMs apart)', async () => {
  const { api, tries } = fakeApi({ fail: () => new Error('down') })
  // Görev 33: the gap is measured from the try times, not with a 60 ms sleep (a slow macOS runner let the sleep run past
  // the 80 ms retry and failed the old check although the waker waited correctly).
  const at = []
  const prompt = api.prompt
  api.prompt = async (...a) => { at.push(Date.now()); return prompt(...a) }
  const logs = []
  const w = core.createWaker({ api, session: 's1', debounceMs: 5, retryBaseMs: 80, retryMaxMs: 60_000, maxAttempts: 2, log: (l) => logs.push(l) })
  w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'a' })
  await until(() => logs.some((l) => /not delivered after 2 tries/.test(l)), 3000, 'the rest')
  const before = tries()
  for (let i = 2; i < 12; i++) w.onEvent({ id: i, source: 'discord', role: 'owner', text: `m${i}` })
  await until(() => tries() === before + 1, 2000, 'one try for the burst')
  assert.ok(at[before] - at[before - 1] >= 75, `not before retryBaseMs after the last failure (${at[before] - at[before - 1]} ms)`)
  await sleep(120)
  assert.equal(tries(), before + 1, 'then the long rest again')
  assert.equal(w.queued, 11, 'everything kept')
})

test('Y12 rollback: MCMATE_WAKER_GIVE_UP_DROP=1 drops the events after the last retry (the first form of the fix)', async () => {
  assert.equal(core.giveUpDropEnabled({}), false)
  assert.equal(core.giveUpDropEnabled({ MCMATE_WAKER_GIVE_UP_DROP: '1' }), true)
  const h = await startHub()
  try {
    const logs = []
    let down = true
    const { api, prompts, tries } = fakeApi({ fail: () => (down ? new Error('prompt rejected') : null) })
    const w = core.createWaker({ api, session: 's1', ...FAST, giveUpDrop: true, log: (l) => logs.push(l), claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.onEvent(h.say('are you there'))
    await until(() => logs.some((l) => /gave up on 1 event/.test(l)), 4000, 'the waker to give up')
    await w.flush()
    assert.equal(tries(), 5)
    assert.equal(w.queued, 0)
    down = false
    w.onEvent(h.say('second message'))
    await until(() => prompts.length === 1, 3000, 'the prompt')
    assert.doesNotMatch(prompts[0].text, /are you there/, 'the loss the second round closes')
    assert.deepEqual((await h.mcp([1])).claimed, [1], 'only wait_for_events could still deliver it')
  } finally { await h.hub.close() }
})

test('a stop another consumer holds a lease on stays urgent: delivered as a stop when that lease ends, the turn is interrupted', async () => {
  let at = Date.now()
  const h = await startHub({ now: () => at })
  try {
    const stop = h.say('dur', { source: 'voice' })
    assert.deepEqual((await h.claim([stop.id], 'waker', { claimant: 'waker-other', epoch: h.hub.epoch, leaseMs: 30_000 })).claimed, [stop.id])
    const { api, prompts, calls } = fakeApi()
    const w = core.createWaker({ api, session: 's1', ...FAST, recheckMs: 30, claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.setBusy('s1', true) // a long turn is running
    w.onEvent(stop)
    await sleep(120)
    assert.equal(prompts.length, 0, 'the other consumer has it for now')
    at += 31_000 // it never confirmed
    await until(() => prompts.length === 1, 3000, 'the stop prompt without waiting for the session to go idle')
    await w.flush()
    assert.match(prompts[0].text, /a friend said stop/)
    assert.ok(calls.some((c) => c[0] === 'interrupt'), 'the running turn was interrupted')
  } finally { await h.hub.close() }
})

test('a parked urgent event the other consumer did deliver does not interrupt the turn for the ordinary events left', async () => {
  let at = Date.now()
  const h = await startHub({ now: () => at })
  try {
    const stop = h.say('dur', { source: 'voice' })
    const other = { claimant: 'waker-other', epoch: h.hub.epoch }
    await h.claim([stop.id], 'waker', { ...other, leaseMs: 30_000 })
    const { api, prompts, calls } = fakeApi()
    const w = core.createWaker({ api, session: 's1', ...FAST, recheckMs: 40, claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.setBusy('s1', true)
    w.onEvent(stop)
    w.onEvent(h.say('by the way'))
    await sleep(20)
    await h.claim([stop.id], 'waker', other) // the other consumer's receipt
    await sleep(200)
    assert.equal(calls.filter((c) => c[0] === 'interrupt').length, 0)
    assert.equal(prompts.length, 0, 'the ordinary event waits for the session to go idle')
    w.setBusy('s1', false)
    await until(() => prompts.length === 1, 3000, 'the ordinary prompt')
    assert.doesNotMatch(prompts[0].text, /a friend said stop/)
    assert.match(prompts[0].text, /by the way/)
  } finally { await h.hub.close() }
})

test('Y12: a session that is gone is looked up again instead of failing forever (the fixed session of a mod is kept)', async () => {
  const gone = Object.assign(new Error('session not found'), { status: 404 })
  {
    const { api, prompts, calls } = fakeApi({ sessions: ['dead'], fail: (_n, _k, id) => (id === 'dead' ? gone : null) })
    const realFind = api.findSession
    let finds = 0
    api.findSession = async (t) => { finds++; await realFind(t); return finds === 1 ? 'dead' : undefined } // deleted: not listed any more
    const w = core.createWaker({ api, session: 'dedicated', ...FAST })
    w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'hello' })
    await until(() => prompts.length === 1, 3000, 'the prompt in the new session')
    assert.equal(prompts[0].id, 'new-1')
    assert.equal(w.session, 'new-1')
    assert.deepEqual(calls.filter((c) => c[0] === 'try').map((c) => c[1]), ['dead', 'new-1'], 'one failure, then the new session')
  }
  {
    // auto mode: the session that used the tools is gone -> the "mcmate" session is found or created
    const { api, prompts } = fakeApi({ sessions: [], fail: (_n, _k, id) => (id === 'tool-session' ? gone : null) })
    const w = core.createWaker({ api, session: 'auto', ...FAST })
    w.claim('tool-session')
    w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'hello' })
    await until(() => prompts.length === 1, 3000, 'the prompt')
    assert.equal(prompts[0].id, 'new-1')
  }
  {
    const { api, prompts, tries } = fakeApi({ fail: () => gone })
    const logs = []
    const w = core.createWaker({ api, session: 'fixed-id', ...REST, log: (l) => logs.push(l) })
    w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'hello' })
    await until(() => logs.some((l) => /not delivered after 5 tries/.test(l)), 4000, 'the rest')
    assert.equal(tries(), 5)
    assert.equal(prompts.length, 0)
    assert.equal(w.session, 'fixed-id')
  }
  assert.equal(core.sessionGone(new Error('fetch failed')), false)
  assert.equal(core.sessionGone(new Error('session abc has no live agent (open it, or run /mcmate-start there)')), true)
})

test('Y12: a session lookup that throws no longer loses the urgent event', async () => {
  let lookups = 0
  const { api, prompts } = fakeApi()
  api.findSession = async () => { if (++lookups === 1) throw new Error('server not ready'); return 's9' }
  const w = core.createWaker({ api, session: 'dedicated', ...FAST })
  w.onEvent({ id: 1, source: 'voice', role: 'owner', text: 'come here' })
  await until(() => prompts.length === 1, 3000, 'the prompt after the lookup worked')
  assert.match(prompts[0].text, /come here/)
})

test('Y12: failed low-priority context is released on the hub, not lost', async () => {
  const h = await startHub()
  try {
    const { api } = fakeApi({ fail: (_n, kind) => (kind === 'context' ? new Error('inject failed') : null) })
    const w = core.createWaker({ api, session: 's1', ...FAST, claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    const e = { ...h.hub.push({ source: 'game', kind: 'chat_overheard', priority: 'later', user: 'x', text: 'someone said hi', verifiedFriend: false }), epoch: h.hub.epoch }
    await w.onEvent(e)
    await w.flush()
    const peek = await h.mcp([e.id], { peek: true })
    assert.deepEqual([peek.delivered, peek.pending], [[], []], 'the claim was given back')
    assert.deepEqual((await h.mcp([e.id])).claimed, [e.id])
  } finally { await h.hub.close() }
})

test('Y12: the queue is bounded; the oldest events are released for wait_for_events', async () => {
  const h = await startHub()
  try {
    const logs = []
    const { api, prompts } = fakeApi()
    const w = core.createWaker({ api, session: 's1', ...FAST, maxQueue: 5, log: (l) => logs.push(l), claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.setBusy('s1', true)
    for (let i = 1; i <= 8; i++) w.onEvent(h.say(`message ${i}`))
    assert.equal(w.queued, 5)
    assert.ok(logs.some((l) => /event queue full \(5\)/.test(l)))
    w.setBusy('s1', false)
    await until(() => prompts.length === 1, 3000, 'the prompt')
    await w.flush()
    assert.doesNotMatch(prompts[0].text, /message [123]\b/)
    assert.match(prompts[0].text, /message 4[\s\S]*message 8/)
    assert.deepEqual((await h.mcp([1, 2, 3, 4])).claimed, [1, 2, 3], 'the dropped ones are the MCP\'s to deliver; the prompted one is not')
  } finally { await h.hub.close() }
})

test('Y12: an event another consumer is delivering (live lease) is asked for again and delivered when that lease ends', async () => {
  let at = Date.now()
  const h = await startHub({ now: () => at })
  try {
    const e = h.say('who has this one')
    assert.deepEqual((await h.claim([e.id], 'waker', { claimant: 'waker-other', epoch: h.hub.epoch, leaseMs: 30_000 })).claimed, [e.id])
    const { api, prompts } = fakeApi()
    const w = core.createWaker({ api, session: 's1', ...FAST, recheckMs: 30, claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile }) })
    w.onEvent(e)
    await sleep(120)
    assert.equal(prompts.length, 0, 'not delivered while the other consumer holds the lease')
    at += 31_000 // that consumer never confirmed
    await until(() => prompts.length === 1, 3000, 'the takeover')
    await w.flush()
    assert.match(prompts[0].text, /who has this one/)
  } finally { await h.hub.close() }
})

// ---------------------------------------------------------------- older hubs

/** The hub as it was before this fix: permanent claims only, unknown fields ignored, no reset, no release. */
function oldHubFetch() {
  const claims = new Map()
  const bodies = []
  const fetchImpl = async (_url, init) => {
    const body = JSON.parse(init.body)
    bodies.push(body)
    const claimant = `${body.by}:${body.claimant ?? ''}`
    const claimed = []
    for (const id of body.ids) { const o = claims.get(id); if (o === undefined) { claims.set(id, claimant); claimed.push(id) } else if (o === claimant) claimed.push(id) }
    return { ok: true, json: async () => ({ ok: true, claimed, epoch: 'old-hub' }) }
  }
  return { fetchImpl, claims, bodies }
}

test('compatibility: the new waker against an older hub - de-duplication, retry and give-up all work; release is a logged no-op', async () => {
  const old = oldHubFetch()
  old.claims.set(1, 'mcp:mcp-aaaaaa')
  const logs = []
  const { api, prompts, tries } = fakeApi({ fail: (n) => (n === 1 ? new Error('down') : null) })
  const claim = core.hubClaimer({ url: 'http://127.0.0.1:1', fetchImpl: old.fetchImpl, log: (l) => logs.push(l) })
  const w = core.createWaker({ api, session: 's1', ...FAST, claim, log: (l) => logs.push(l) })
  w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'the MCP had this', epoch: 'old-hub' })
  w.onEvent({ id: 2, source: 'discord', role: 'owner', text: 'this one is ours', epoch: 'old-hub' })
  await until(() => prompts.length === 1, 3000, 'the retry against the old hub')
  await w.flush()
  assert.equal(tries(), 2)
  assert.doesNotMatch(prompts[0].text, /the MCP had this/)
  assert.match(prompts[0].text, /this one is ours/)
  await claim.release([{ id: 2, epoch: 'old-hub' }])
  assert.ok(logs.some((l) => /cannot release claims \(older version\)/.test(l)), 'said, not swallowed')
  assert.equal(old.claims.get(2), `waker:${claim.claimant}`, 'still held on the old hub (its behaviour before the fix)')
})

test('compatibility: no /claim (404), unreachable hub, bad answer -> everything is delivered (fail open); receipts never throw', async () => {
  const events = [{ id: 1, source: 'discord', role: 'owner', text: 'a', epoch: 'E' }]
  for (const fetchImpl of [
    async () => ({ ok: false, status: 404, json: async () => ({}) }),
    async () => { throw new Error('ECONNREFUSED') },
    async () => ({ ok: true, json: async () => 'nonsense' }),
    async () => ({ ok: true, json: async () => ({ ok: true }) }),
  ]) {
    const claim = core.hubClaimer({ url: 'http://127.0.0.1:1', fetchImpl })
    assert.deepEqual(await claim(events), events)
    await claim.ack(events)
    await claim.release(events)
    const { api, prompts } = fakeApi()
    const w = core.createWaker({ api, session: 's1', ...FAST, claim })
    await w.onEvent(events[0])
    await w.flush()
    assert.equal(prompts.length, 1)
  }
})

test('compatibility: an older waker (permanent claim, no epoch, no receipt) against the new hub behaves as before', async () => {
  const h = await startHub()
  try {
    h.say('a'); h.say('b')
    assert.deepEqual((await h.mcp([1])).claimed, [1])
    const r = await h.claim([1, 2], 'waker', { claimant: 'waker-old' }) // the Görev 25 body
    assert.deepEqual(r.claimed, [2])
    assert.equal(r.pending, undefined)
    assert.deepEqual((await h.mcp([2], { peek: true })).delivered, [2], 'permanent at once, as before')
  } finally { await h.hub.close() }
})

test('a plain claim function (no ack/release) still works as the waker\'s claim', async () => {
  const { api, prompts } = fakeApi({ fail: (n) => (n <= 5 ? new Error('down') : null) })
  const logs = []
  const w = core.createWaker({ api, session: 's1', ...FAST, log: (l) => logs.push(l), claim: async (events) => events.filter((e) => e.id !== 7) })
  w.onEvent({ id: 7, source: 'discord', role: 'owner', text: 'delivered elsewhere' })
  w.onEvent({ id: 8, source: 'discord', role: 'owner', text: 'ours' })
  await until(() => logs.some((l) => /not delivered after 5 tries/.test(l)), 4000, 'the rest without a release function')
  await until(() => prompts.length === 1, 3000, 'the try after the rest')
  await w.flush()
  assert.doesNotMatch(prompts[0].text, /delivered elsewhere/)
  assert.match(prompts[0].text, /ours/)
})

test('a duplicate stopped notice is marked delivered on the hub (a permanent claim), with leases on and off', async () => {
  for (const leaseMs of [core.CLAIM_LEASE_MS, 0]) {
    const h = await startHub()
    try {
      const { api, prompts } = fakeApi()
      const w = core.createWaker({ api, session: 's1', ...FAST, claim: core.hubClaimer({ url: h.url, keyFile: h.keyFile, leaseMs }) })
      await w.onEvent(h.say('dur', { source: 'voice' }))
      const notice = { ...h.hub.push({ source: 'system', kind: 'stopped', priority: 'now', user: 'system', text: 'Bob said stop: actions cancelled.', verifiedFriend: false }), epoch: h.hub.epoch }
      await w.onEvent(notice)
      await w.flush()
      assert.equal(prompts.length, 1, 'one stop prompt; the notice is not a second turn')
      assert.deepEqual((await h.mcp([1, notice.id], { peek: true })).delivered, [1, notice.id], `leaseMs ${leaseMs}: the MCP drops both from its queue`)
    } finally { await h.hub.close() }
  }
})
