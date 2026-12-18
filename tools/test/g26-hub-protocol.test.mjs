// Release fix 26 (Y11, Y12, B10): the event hub's side of the delivery protocol.
//   - GET /events names the client's epoch; a cursor from an earlier hub start is answered at once (`reset: true`)
//     instead of being held for waitMs, including the case "old cursor == the new hub's last id".
//   - POST /claim: a lease (`leaseMs`) is temporary and expires, a claim without it is permanent (the receipt),
//     `release: true` gives the claimant's own claims back, `pending` names ids under another claimant's live lease,
//     `peek` reports leased ids as pending, not delivered.
//   - Older clients (no epoch, no lease) keep the earlier behaviour; the switches restore it for everyone.
// Only 127.0.0.1, no model, no real service.
import test from 'node:test'
import assert from 'node:assert/strict'
import { KEY_HEADER, MAX_LEASE_MS, MIN_LEASE_MS, createEventHub } from '../mcmate/event-hub.mjs'

async function withHub(fn, opts = {}) {
  const hub = createEventHub({ port: 0, env: {}, ...opts })
  const { url, port } = await hub.listen()
  const req = (method, pathname, body) => fetch(`${url}${pathname}`, { method, headers: { [KEY_HEADER]: hub.key, ...(body ? { 'content-type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) })
  const poll = async (query) => { const t0 = Date.now(); const r = await req('GET', `/events?${query}`); return { body: await r.json(), ms: Date.now() - t0 } }
  const claim = async (ids, by, extra = {}) => (await req('POST', '/claim', { ids, by, ...extra })).json()
  const say = (text) => hub.push({ source: 'chat', user: 'Bob', text, verifiedFriend: true })
  try { return await fn({ hub, url, port, req, poll, claim, say }) } finally { await hub.close() }
}

// ---------------------------------------------------------------- B10a: GET /events and the epoch

test('B10a: a cursor from an earlier hub start is answered at once with reset, also when it equals the new last id', async () => {
  await withHub(async ({ hub, poll, say }) => {
    say('first message after the restart')
    // The client read 50 events from the previous start and reconnects only now.
    const ahead = await poll('after=50&waitMs=3000&epoch=previous-start')
    assert.deepEqual(ahead.body, { events: [], last: 1, epoch: hub.epoch, reset: true })
    assert.ok(ahead.ms < 1000, `answered in ${ahead.ms} ms, not after waitMs`)
    // The equality case a plain "after > last" check misses: old cursor 1, the new hub has exactly one event.
    const equal = await poll('after=1&waitMs=3000&epoch=previous-start')
    assert.equal(equal.body.reset, true)
    assert.ok(equal.ms < 1000, `equality case answered in ${equal.ms} ms`)
    // The client then reads this start from 0 with the new epoch and gets the event.
    const fresh = await poll(`after=0&waitMs=3000&epoch=${hub.epoch}`)
    assert.equal(fresh.body.reset, undefined)
    assert.deepEqual(fresh.body.events.map((e) => e.text), ['first message after the restart'])
  })
})

test('B10a: an older client (no epoch parameter) with a cursor past the last id is answered at once too', async () => {
  await withHub(async ({ poll, say }) => {
    say('one')
    const r = await poll('after=50&waitMs=3000')
    assert.equal(r.body.reset, true)
    assert.deepEqual(r.body.events, [])
    assert.ok(r.ms < 1000, `answered in ${r.ms} ms`)
  })
})

test('B10a: the current epoch with a current cursor still long-polls, and a push wakes it', async () => {
  await withHub(async ({ hub, poll, say }) => {
    say('one')
    const idle = await poll(`after=1&waitMs=300&epoch=${hub.epoch}`)
    assert.equal(idle.body.reset, undefined)
    assert.ok(idle.ms >= 250, `waited ${idle.ms} ms`)
    const pending = poll(`after=1&waitMs=5000&epoch=${hub.epoch}`)
    setTimeout(() => say('two'), 50)
    const woke = await pending
    assert.deepEqual(woke.body.events.map((e) => e.text), ['two'])
    assert.ok(woke.ms < 2000)
  })
})

test('B10a rollback: MCMATE_HUB_EPOCH_RESET=0 restores the wait (this is the delay the fix removes)', async () => {
  await withHub(async ({ poll, say }) => {
    say('first message after the restart')
    const r = await poll('after=50&waitMs=400&epoch=previous-start')
    assert.equal(r.body.reset, undefined)
    assert.deepEqual(r.body.events, [], 'the event that is already here is not handed over')
    assert.ok(r.ms >= 350, `held for ${r.ms} ms`)
  }, { env: { MCMATE_HUB_EPOCH_RESET: '0' } })
})

// ---------------------------------------------------------------- Y12: lease, receipt, release

test('Y12: a lease is temporary - pending for others, taken over when it expires, permanent after the receipt', async () => {
  let at = 1_000_000
  await withHub(async ({ hub, claim, say }) => {
    for (const t of ['a', 'b', 'c']) say(t)
    const W = { claimant: 'waker-1', epoch: hub.epoch }
    const M = { origin: 'mcp-aaaaaa', epoch: hub.epoch }
    // The waker leases 1 and 2 before its prompt.
    assert.deepEqual(await claim([1, 2], 'waker', { ...W, leaseMs: 60_000 }), { ok: true, claimed: [1, 2], epoch: hub.epoch })
    // The MCP: not delivered yet -> pending (peek and claim), never "delivered".
    assert.deepEqual(await claim([1, 2, 3], 'mcp', { ...M, peek: true }), { ok: true, delivered: [], pending: [1, 2], epoch: hub.epoch })
    assert.deepEqual(await claim([1, 3], 'mcp', M), { ok: true, claimed: [3], pending: [1], epoch: hub.epoch })
    // Receipt for 1 (a claim without leaseMs by the lease holder): permanent.
    assert.deepEqual((await claim([1], 'waker', W)).claimed, [1])
    at += 61_000 // the lease on 2 runs out; the receipt on 1 does not
    assert.deepEqual(await claim([1, 2], 'mcp', { ...M, peek: true }), { ok: true, delivered: [1], pending: [], epoch: hub.epoch })
    assert.deepEqual((await claim([1, 2], 'mcp', M)).claimed, [2], 'the expired lease is taken over; the delivered id is not')
    // The late waker learns it lost 2 (the event may have gone out twice: at least once, never lost).
    assert.deepEqual((await claim([2], 'waker', W)).claimed, [])
  }, { now: () => at })
})

test('Y12: the same claimant renews its lease on a retry; a permanent claim never turns back into a lease', async () => {
  let at = 5_000
  await withHub(async ({ hub, claim, say }) => {
    say('a'); say('b')
    const W = { claimant: 'waker-1', epoch: hub.epoch }
    await claim([1], 'waker', { ...W, leaseMs: 10_000 })
    at += 9_000
    assert.deepEqual((await claim([1], 'waker', { ...W, leaseMs: 10_000 })).claimed, [1], 'renewed')
    at += 9_000 // 18 s after the first lease, 9 s after the renewal: still held
    assert.deepEqual((await claim([1], 'mcp', { origin: 'mcp-aaaaaa', epoch: hub.epoch })).pending, [1])
    await claim([2], 'waker', W) // permanent
    await claim([2], 'waker', { ...W, leaseMs: 1_000 })
    at += 600_000
    assert.deepEqual((await claim([2], 'mcp', { origin: 'mcp-aaaaaa', epoch: hub.epoch, peek: true })).delivered, [2])
  }, { now: () => at })
})

test('Y12: release gives back only the caller\'s own claims; another consumer can then deliver', async () => {
  await withHub(async ({ hub, claim, say }) => {
    for (const t of ['a', 'b']) say(t)
    const W = { claimant: 'waker-1', epoch: hub.epoch }
    const M = { origin: 'mcp-aaaaaa', epoch: hub.epoch }
    await claim([1], 'waker', { ...W, leaseMs: 60_000 })
    await claim([2], 'mcp', M)
    assert.deepEqual(await claim([1, 2], 'mcp', { ...M, release: true }), { ok: true, released: [2], epoch: hub.epoch }, 'the MCP cannot release the waker\'s lease')
    assert.deepEqual((await claim([1], 'mcp', M)).claimed, [], 'the lease still holds')
    assert.deepEqual((await claim([1, 2], 'waker', { ...W, release: true })).released, [1])
    assert.deepEqual((await claim([1], 'mcp', M)).claimed, [1], 'released: the MCP takes it over')
  })
})

test('Y12: leaseMs is clamped; a wrong value is a permanent claim (the earlier behaviour), never an error', async () => {
  let at = 0
  await withHub(async ({ hub, claim, say }) => {
    for (const t of ['a', 'b', 'c']) say(t)
    const W = { claimant: 'waker-1', epoch: hub.epoch }
    const M = { origin: 'mcp-aaaaaa', epoch: hub.epoch }
    await claim([1], 'waker', { ...W, leaseMs: 1 }) // -> MIN_LEASE_MS
    await claim([2], 'waker', { ...W, leaseMs: 9e12 }) // -> MAX_LEASE_MS
    await claim([3], 'waker', { ...W, leaseMs: 'soon' }) // -> permanent
    at += MIN_LEASE_MS - 1
    assert.deepEqual((await claim([1], 'mcp', { ...M, peek: true })).pending, [1])
    at += 2
    assert.deepEqual((await claim([1, 2, 3], 'mcp', { ...M, peek: true })), { ok: true, delivered: [3], pending: [2], epoch: hub.epoch })
    at += MAX_LEASE_MS
    assert.deepEqual((await claim([2, 3], 'mcp', { ...M, peek: true })), { ok: true, delivered: [3], pending: [], epoch: hub.epoch })
  }, { now: () => at })
})

// ---------------------------------------------------------------- Y11: claims and the epoch

test('Y11: a claim, release or peek that names another hub start records nothing here', async () => {
  await withHub(async ({ hub, claim, say }) => {
    say('the new hub\'s #1')
    const old = { claimant: 'waker-1', epoch: 'previous-start' }
    assert.deepEqual(await claim([1], 'waker', { ...old, leaseMs: 60_000 }), { ok: true, claimed: [1], epoch: hub.epoch, stale: true })
    assert.deepEqual(await claim([1], 'waker', { ...old, release: true }), { ok: true, released: [], epoch: hub.epoch, stale: true })
    assert.deepEqual(await claim([1], 'waker', { ...old, peek: true }), { ok: true, delivered: [], pending: [], epoch: hub.epoch, stale: true })
    // The new hub's #1 is still free for the MCP.
    assert.deepEqual((await claim([1], 'mcp', { origin: 'mcp-aaaaaa', epoch: hub.epoch })).claimed, [1])
  })
})

test('Y11 compatibility: an older plugin\'s claim without an epoch still counts; MCMATE_HUB_CLAIM_REQUIRE_EPOCH=1 records nothing for it', async () => {
  await withHub(async ({ hub, claim, say }) => {
    say('a')
    assert.deepEqual(await claim([1], 'waker', { claimant: 'waker-old' }), { ok: true, claimed: [1], epoch: hub.epoch })
    assert.deepEqual((await claim([1], 'mcp', { origin: 'mcp-aaaaaa', epoch: hub.epoch })).claimed, [], 'first claimant wins, as before')
  })
  await withHub(async ({ hub, claim, say }) => {
    say('a')
    assert.deepEqual(await claim([1], 'waker', { claimant: 'waker-old' }), { ok: true, claimed: [1], epoch: hub.epoch, stale: true })
    assert.deepEqual((await claim([1], 'mcp', { origin: 'mcp-aaaaaa', epoch: hub.epoch })).claimed, [1], 'the epoch-less claim did not take the id')
  }, { env: { MCMATE_HUB_CLAIM_REQUIRE_EPOCH: '1' } })
})

test('the hub\'s in-process helpers follow the same rules (lease, release, peek)', async () => {
  let at = 0
  const hub = createEventHub({ port: 0, env: {}, now: () => at })
  hub.push({ source: 'chat', user: 'x', text: 'a', verifiedFriend: false })
  assert.deepEqual(hub.claim([1], 'waker:w', 5_000), [1])
  assert.deepEqual(hub.claim([1], 'mcp:m'), [])
  assert.deepEqual(hub.peekClaims([1], 'mcp:m'), { delivered: [], pending: [1] })
  assert.deepEqual(hub.release([1], 'mcp:m'), [])
  assert.deepEqual(hub.release([1], 'waker:w'), [1])
  assert.deepEqual(hub.claim([1], 'mcp:m'), [1])
  assert.deepEqual(hub.peekClaims([1], 'waker:w'), { delivered: [1], pending: [] })
})
