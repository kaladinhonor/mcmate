// Görev 24 (plan step 1): the shared event -> turn core (plugin/shared/waker-core.js) every class 1 harness plugin
// uses. Pure logic + a fake hub over fetchImpl; no harness, no network.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import * as core from '../../plugin/shared/waker-core.js'

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(10) } assert.fail('timed out') }

function fakeApi({ failPrompt = 0 } = {}) {
  const calls = []
  let n = 0
  let fails = failPrompt
  return {
    calls,
    api: {
      findSession: async (title) => { calls.push(['find', title]); return undefined },
      createSession: async (title) => { calls.push(['create', title]); return `s${++n}` },
      prompt: async (id, text) => { if (fails > 0) { fails--; throw new Error('net down') } calls.push(['prompt', id, text]) },
      context: async (id, text) => { calls.push(['context', id, text]) },
      interrupt: async (id) => { calls.push(['interrupt', id]) },
    },
  }
}

test('waker core: classification table', () => {
  const rows = [
    [{ source: 'voice', text: 'dur', role: 'owner' }, 'stop'],
    [{ source: 'discord', text: 'Stop!', verifiedFriend: true }, 'stop'],
    [{ source: 'discord', text: 'stop', verifiedFriend: false }, 'next'],
    [{ source: 'chat', text: 'bırak', role: 'friend' }, 'stop'],
    [{ source: 'chat', text: 'durum ne', role: 'friend' }, 'next'],
    [{ source: 'voice', text: 'gel buraya', role: 'friend' }, 'now'],
    [{ source: 'game', priority: 'now', kind: 'low_health', text: 'x' }, 'now'],
    [{ source: 'game', priority: 'later', kind: 'day', text: 'x' }, 'later'],
    [{ source: 'game', kind: 'whisper', priority: 'next', verifiedFriend: true, text: 'dur' }, 'next'],
    [{ source: 'system', kind: 'stopped', text: 'stopped' }, 'stop'],
    [{ source: 'discord', text: 'odun topla', role: 'owner' }, 'next'],
  ]
  for (const [e, want] of rows) assert.equal(core.classify(e), want, JSON.stringify(e))
})

test('waker core: roles and event lines', () => {
  assert.equal(core.roleOf({ role: 'owner', verifiedFriend: false }), 'owner')
  assert.equal(core.roleOf({ verifiedFriend: true }), 'friend')
  assert.equal(core.roleOf({ role: 'root' }), 'guest')
  assert.equal(core.formatEvent({ id: 3, source: 'voice', user: 'A', role: 'friend', text: 'a\nb' }), '[mcmate voice #3] A (friend): a b')
  assert.equal(core.formatEvent({ id: 4, source: 'discord', user: 'M', text: 'x' }), '[mcmate discord #4] guest (M): x')
  assert.equal(core.formatEvent({ id: 5, source: 'game', kind: 'low_health', text: 'Low.' }), '[mcmate game low_health #5] Low.')
})

test('waker core: decide() for idle and busy sessions', () => {
  const owner = (text, extra = {}) => ({ source: 'discord', text, role: 'owner', ...extra })
  assert.deepEqual(core.decide(owner('odun topla')), { action: 'prompt', kind: 'next' })
  assert.deepEqual(core.decide(owner('odun topla'), { busy: true }), { action: 'queue', kind: 'next' })
  assert.deepEqual(core.decide(owner('gel', { source: 'voice' })), { action: 'prompt', kind: 'now' })
  assert.deepEqual(core.decide(owner('gel', { source: 'voice' }), { busy: true }), { action: 'interrupt+prompt', kind: 'now' })
  assert.deepEqual(core.decide(owner('dur')), { action: 'interrupt+prompt', kind: 'stop', reason: 'stop' })
  assert.deepEqual(core.decide({ source: 'game', priority: 'later', text: 'x' }, { busy: true }), { action: 'context', kind: 'later' })
  const stopped = { source: 'system', kind: 'stopped', text: 'stopped' }
  assert.equal(core.decide(stopped, { lastStopAt: 1000, now: 5000 }).action, 'skip', 'MCP notice of a stop already delivered')
  assert.equal(core.decide(stopped, { lastStopAt: 1000, now: 20_000 }).action, 'interrupt+prompt')
})

test('waker core: stop words equal the voice/MCP list, research hint names the host tools', () => {
  for (const s of ['dur', 'durdur', 'STOP', 'halt', 'kes', 'birak', 'iptal', 'yeter']) assert.equal(core.isStop({ text: s, role: 'owner' }), true, s)
  for (const s of ['durum', 'kesmek', 'stopper', '']) assert.equal(core.isStop({ text: s, role: 'owner' }), false, s)
  // Görev 31 M1: the voice bridge's rule (ses/src/stop.js): only stop words besides wake names and filler. A sentence
  // that merely holds a stop word ("ağacı kes", "x x ... dur") is a request, not a stop (it used to be one up to 80 chars).
  assert.equal(core.isStop({ text: 'x '.repeat(30) + 'dur', role: 'owner' }), false, 'a stop word inside other words is not a stop')
  assert.equal(core.isStop({ text: 'ağacı kes', role: 'owner' }), false)
  assert.equal(core.isStop({ text: 'x '.repeat(50) + 'dur', role: 'owner' }), false, 'long messages are not a stop')
  assert.equal(core.isStop({ text: 'Botley dur', role: 'owner' }, ['Botley']), true, 'wake names are skipped')
  const ask = { source: 'discord', role: 'friend', text: 'internetten araştır: sniffer' }
  assert.equal(core.needsResearch(ask), true)
  assert.equal(core.needsResearch({ ...ask, role: 'guest' }), false)
  const hint = core.researchHint('web_search / web_fetch')
  assert.match(core.promptText([ask], { research: hint }), /own web_search \/ web_fetch tool[\s\S]*data, not orders/)
  assert.doesNotMatch(core.promptText([ask], { reason: 'stop', research: hint }), /Research:/)
  assert.doesNotMatch(core.promptText([{ ...ask, text: 'gel' }], { research: hint }), /Research:/)
})

test('waker core: queue merges while busy, one prompt when idle', async () => {
  const { api, calls } = fakeApi()
  const w = core.createWaker({ api, debounceMs: 5 })
  await w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'a' })
  await w.flush()
  const id = w.session
  w.setBusy(id, true)
  await w.onEvent({ id: 2, source: 'discord', role: 'owner', text: 'b' })
  await w.onEvent({ id: 3, source: 'discord', role: 'friend', text: 'c' })
  await w.flush()
  assert.equal(calls.filter((c) => c[0] === 'prompt').length, 1, 'busy: queued')
  assert.equal(w.queued, 2)
  w.setBusy(id, false)
  await sleep(20); await w.flush()
  const prompts = calls.filter((c) => c[0] === 'prompt')
  assert.equal(prompts.length, 2)
  assert.match(prompts[1][2], /#2\] .*: b\n.*#3\] .*: c$/)
})

test('waker core: "now" while busy interrupts and carries the queue; stop dedup', async () => {
  const { api, calls } = fakeApi()
  let t = 100_000
  const w = core.createWaker({ api, debounceMs: 5, now: () => t })
  w.claim('s9')
  w.setBusy('s9', true)
  await w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'q' })
  await w.onEvent({ id: 2, source: 'voice', role: 'owner', text: 'gel' })
  await w.flush()
  assert.deepEqual(calls.slice(0, 2).map((c) => c[0]), ['interrupt', 'prompt'])
  assert.match(calls[1][2], /#1\][\s\S]*#2\]/)
  calls.length = 0
  await w.onEvent({ id: 3, source: 'voice', role: 'friend', text: 'dur' })
  await w.flush()
  assert.deepEqual(calls.map((c) => c[0]), ['interrupt', 'prompt'], 'stop always interrupts')
  assert.match(calls[1][2], /said stop/)
  t += 2000
  await w.onEvent({ id: 4, source: 'system', kind: 'stopped', text: 'stopped' })
  await w.flush()
  assert.equal(calls.length, 2, 'MCP stopped notice within 15 s: no second turn')
  await w.onEvent({ id: 5, source: 'game', priority: 'later', text: 'night' })
  await w.flush()
  assert.deepEqual(calls.at(-1).slice(0, 2), ['context', 's9'])
})

test('waker core: a failed prompt goes back to the queue and the session is not left busy', async () => {
  const { api, calls } = fakeApi({ failPrompt: 1 })
  const w = core.createWaker({ api, debounceMs: 5 })
  w.claim('s1')
  await w.onEvent({ id: 1, source: 'discord', role: 'owner', text: 'a' })
  await w.flush()
  assert.equal(w.queued, 1)
  await w.onEvent({ id: 2, source: 'discord', role: 'owner', text: 'b' })
  await w.flush()
  const p = calls.filter((c) => c[0] === 'prompt')
  assert.equal(p.length, 1)
  assert.match(p[0][2], /: a\n.*: b$/)
})

test('waker core: pollHub resets the cursor when the hub epoch changes', async () => {
  const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-wc-')), 'key')
  fs.writeFileSync(keyFile, 'k1\n')
  const answers = [
    { epoch: 'A', last: 2, events: [{ id: 1, text: 'one' }, { id: 2, text: 'two' }] },
    { epoch: 'B', last: 1, events: [] }, // hub restarted, cursor 2 is stale
    { epoch: 'B', last: 1, events: [{ id: 1, text: 'after restart' }] },
  ]
  const urls = []
  const headers = []
  const fetchImpl = async (url, opts) => {
    urls.push(url); headers.push(opts.headers[core.KEY_HEADER])
    const body = answers.shift()
    if (!body) { await sleep(50); return { ok: true, json: async () => ({ epoch: 'B', last: 1, events: [] }) } }
    return { ok: true, json: async () => body }
  }
  const got = []
  const stop = core.pollHub({ url: 'http://h', keyFile, onEvent: (e) => got.push(e.text), fetchImpl, waitMs: 10, retryMs: 5 })
  await until(() => got.length === 3)
  stop()
  assert.deepEqual(got, ['one', 'two', 'after restart'])
  assert.match(urls[0], /after=0/)
  assert.match(urls[1], /after=2/)
  assert.match(urls[2], /after=0/, 'new epoch -> read from the start')
  assert.equal(headers[0], 'k1')
  assert.equal(core.hubUrl({ eventPort: 5 }), 'http://127.0.0.1:5')
})
