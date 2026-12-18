// Görev 17: HubClient must not read back its own forwarded events (echo loop seen live: 25 copies of "said stop").
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { HubClient, type HubEvent } from './plugin-hub-client.js'

function fakeHub ({ keepOrigin = true } = {}) {
  const events: Record<string, unknown>[] = []
  const postFetch = async (_url: string, init: { body: string }) => {
    const b = JSON.parse(init.body)
    events.push({ id: events.length + 1, at: Date.now(), source: b.source, user: b.source === 'system' ? 'system' : b.user, text: b.text, verifiedFriend: b.verifiedFriend === true, ...(keepOrigin && b.origin ? { origin: b.origin } : {}) })
    return { ok: true }
  }
  const fetch = async (url: string) => {
    const after = Number(new URL(url).searchParams.get('after'))
    return { ok: true, status: 200, json: async () => ({ events: events.filter((e) => (e.id as number) > after), last: events.length }) }
  }
  return { events, postFetch, fetch }
}

function keyFile (): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'hubc-'))
  const f = path.join(d, 'key')
  fs.writeFileSync(f, 'k'.repeat(32))
  return f
}

for (const keepOrigin of [true, false]) {
  test(`HubClient: own forwarded system/game events are skipped, others are delivered (hub ${keepOrigin ? 'keeps' : 'drops'} origin)`, async () => {
    const hub = fakeHub({ keepOrigin })
    const got: HubEvent[] = []
    const c = new HubClient({ url: 'http://127.0.0.1:1', keyFile: keyFile(), onEvent: (e) => got.push(e), fetch: hub.fetch as any, postFetch: hub.postFetch as any })
    const stop = 'Owner said stop. All actions were cancelled; action tools are refused until a friend says continue.'
    assert.equal(await c.forward({ source: 'system', kind: 'stopped', user: 'Owner', text: stop, priority: 'now', verifiedFriend: true }), true)
    await c.forward({ source: 'game', kind: 'job_failed', user: 'Bot', text: 'Background job failed', priority: 'next', verifiedFriend: false })
    // a system event from someone else (not forwarded by this process)
    hub.events.push({ id: hub.events.length + 1, at: Date.now(), source: 'system', user: 'system', text: 'Server restarts in 5 minutes', verifiedFriend: false })
    assert.equal(await c.pollOnce(), true)
    assert.deepEqual(got.map((e) => e.text), ['Server restarts in 5 minutes'])
    if (keepOrigin) assert.equal(c.stats.ownSkipped, 2)
    assert.equal(await c.pollOnce(), true)
    assert.equal(got.length, 1, 'cursor moved past own events')
  })
}

test('HubClient: events from before the client started (long-running hub, earlier session) are not replayed', async () => {
  const hub = fakeHub()
  const old = Date.now() - 10 * 60_000
  hub.events.push({ id: 1, at: old, source: 'voice', user: 'Owner', text: '[voice] Owner: bot dur', verifiedFriend: true })
  hub.events.push({ id: 2, at: Date.now(), source: 'voice', user: 'Owner', text: '[voice] Owner: come here', verifiedFriend: true })
  const got: HubEvent[] = []
  const c = new HubClient({ url: 'http://127.0.0.1:1', keyFile: keyFile(), onEvent: (e) => got.push(e), fetch: hub.fetch as any, postFetch: hub.postFetch as any })
  await c.pollOnce()
  assert.deepEqual(got.map((e) => e.text), ['[voice] Owner: come here'])
  assert.equal(c.stats.oldSkipped, 1)
})

// Görev 20 C15: a restarted hub counts from 1 again; with the old cursor the first commands after the restart
// ("dur") were never delivered. The hub's epoch changes per start; the client reads from 0 on a new epoch.
test('HubClient: a restarted hub (new epoch) is read from the start, no command is lost', async () => {
  let hub: { epoch: string, events: Record<string, unknown>[] } = { epoch: 'aaaa1111', events: [] }
  for (let i = 1; i <= 8; i++) hub.events.push({ id: i, at: Date.now(), source: 'chat', user: 'F', text: `old ${i}`, verifiedFriend: true })
  const fetch = async (url: string) => {
    const after = Number(new URL(url).searchParams.get('after'))
    return { ok: true, status: 200, json: async () => ({ events: hub.events.filter((e) => (e.id as number) > after), last: hub.events.length, epoch: hub.epoch }) }
  }
  const got: string[] = []
  const c = new HubClient({ url: 'http://127.0.0.1:1', keyFile: keyFile(), onEvent: (e) => got.push(e.text), fetch: fetch as any })
  assert.equal(await c.pollOnce(), true)
  assert.equal(got.length, 8)
  hub = { epoch: 'bbbb2222', events: [] }
  hub.events.push({ id: 1, at: Date.now(), source: 'chat', user: 'F', text: 'dur', verifiedFriend: true })
  hub.events.push({ id: 2, at: Date.now(), source: 'chat', user: 'F', text: 'gel', verifiedFriend: true })
  await c.pollOnce()
  await c.pollOnce()
  hub.events.push({ id: 3, at: Date.now(), source: 'chat', user: 'F', text: 'third', verifiedFriend: true })
  await c.pollOnce()
  assert.deepEqual(got.slice(8), ['dur', 'gel', 'third'])
})
