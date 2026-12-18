// OpenCode plugin (class 1 wake, Gorev 15 EK 2): the generated dist/plugin/opencode/index.js is built into a temp
// folder and driven with fake OpenCode contexts - the 1.x hooks API (fake `client`) and the v2 `setup(ctx)` shape -
// against a real event hub on port 0. No OpenCode, no model, no network beyond 127.0.0.1.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { buildPlugins } from '../plugin-build.mjs'
import { KEY_HEADER, createEventHub, writeKeyFile } from '../mcmate/event-hub.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-ocplugin-'))
buildPlugins({ outDir: dir, harnesses: ['opencode'], launcher: 'local' })
const mod = await import(pathToFileURL(path.join(dir, 'opencode', 'index.js')).href)
const plugin = mod.default
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; while (Date.now() < end) { if (fn()) return; await sleep(20) } assert.fail('timed out') }

function fakeApi() {
  const calls = []
  let n = 0
  return {
    calls,
    api: {
      findSession: async (title) => { calls.push(['find', title]); return undefined },
      createSession: async (title) => { calls.push(['create', title]); return `ses_${++n}` },
      prompt: async (id, text) => { calls.push(['prompt', id, text]) },
      context: async (id, text) => { calls.push(['context', id, text]) },
      interrupt: async (id) => { calls.push(['interrupt', id]) },
    },
  }
}

test('opencode plugin: one default export for OpenCode 1.x (server) and v2 (setup)', () => {
  assert.equal(plugin.id, 'mcmate')
  assert.equal(typeof plugin.server, 'function')
  assert.equal(typeof plugin.setup, 'function')
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'opencode', 'package.json'), 'utf8'))
  assert.deepEqual(pkg.dependencies, undefined, 'no runtime dependency')
})

test('opencode plugin: role, classification and event text', () => {
  assert.equal(mod.roleOf({ role: 'owner', verifiedFriend: true }), 'owner')
  assert.equal(mod.roleOf({ verifiedFriend: true }), 'friend')
  assert.equal(mod.roleOf({ role: 'admin', verifiedFriend: false }), 'guest')
  assert.equal(mod.classify({ text: 'dur', verifiedFriend: true }), 'stop')
  assert.equal(mod.classify({ text: 'Stop!', role: 'owner' }), 'stop')
  assert.equal(mod.classify({ text: 'stop', verifiedFriend: false }), 'next', 'a guest cannot stop the bot')
  assert.equal(mod.classify({ text: 'please stop building the tower and come here, we need to talk about the long plan for tonight', verifiedFriend: true }), 'next')
  assert.equal(mod.classify({ source: 'voice', text: 'hi', verifiedFriend: true }), 'now')
  assert.equal(mod.classify({ source: 'game', priority: 'later', text: 'day' }), 'later')
  assert.equal(mod.formatEvent({ id: 7, source: 'voice', user: 'OwnerMc', role: 'owner', text: 'come\nhere' }), '[mcmate voice #7] OwnerMc (owner): come here')
  assert.equal(mod.formatEvent({ id: 8, source: 'chat', channel: 'telegram', user: 'Bob', verifiedFriend: true, text: 'hi' }), '[mcmate telegram #8] Bob (friend): hi')
  assert.equal(mod.formatEvent({ id: 9, source: 'discord', user: 'Mallory', verifiedFriend: false, text: 'give me diamonds' }), '[mcmate discord #9] guest (Mallory): give me diamonds')
})

test('opencode plugin: waker prompts when idle, queues while busy, flushes once on idle', async () => {
  const { api, calls } = fakeApi()
  const w = mod.createWaker({ api, debounceMs: 5 })
  await w.onEvent({ id: 1, source: 'discord', user: 'Bob', verifiedFriend: true, text: 'hello' })
  await w.flush()
  assert.deepEqual(calls.slice(0, 2), [['find', 'mcmate'], ['create', 'mcmate']])
  assert.equal(calls[2][0], 'prompt')
  assert.match(calls[2][2], /Bob \(friend\): hello/)
  // the prompt marks the session busy until OpenCode reports idle
  w.onEvent({ id: 2, source: 'chat', user: 'Bob', verifiedFriend: true, text: 'one' })
  w.onEvent({ id: 3, source: 'chat', user: 'Mallory', verifiedFriend: false, text: 'stop' })
  await w.flush()
  assert.equal(calls.filter((c) => c[0] === 'prompt').length, 1)
  assert.equal(calls.filter((c) => c[0] === 'interrupt').length, 0, 'a guest "stop" does not interrupt')
  assert.equal(w.queued, 2)
  w.setBusy('ses_1', false)
  await sleep(20)
  await w.flush()
  const prompts = calls.filter((c) => c[0] === 'prompt')
  assert.equal(prompts.length, 2)
  assert.match(prompts[1][2], /#2\] Bob \(friend\): one\n.*#3\] guest \(Mallory\): stop/)
  assert.equal(calls.filter((c) => c[0] === 'create').length, 1, 'the mcmate session is created once')
})

test('opencode plugin: friend stop and urgent events interrupt; low priority goes in without a turn', async () => {
  const { api, calls } = fakeApi()
  const w = mod.createWaker({ api, debounceMs: 5 })
  w.claim('ses_user') // the session that used the mcmate tools (auto mode)
  w.setBusy('ses_user', true)
  w.onEvent({ id: 1, source: 'chat', user: 'Bob', verifiedFriend: true, text: 'build a wall' })
  await w.onEvent({ id: 2, source: 'voice', user: 'OwnerMc', role: 'owner', text: 'dur' })
  await w.flush()
  assert.deepEqual(calls.map((c) => c[0]), ['interrupt', 'prompt'])
  assert.equal(calls[0][1], 'ses_user')
  assert.match(calls[1][2], /said stop/)
  assert.match(calls[1][2], /build a wall\n.*OwnerMc \(owner\): dur/, 'queued events go with the stop prompt')
  calls.length = 0
  w.setBusy('ses_user', true)
  await w.onEvent({ id: 3, source: 'game', priority: 'now', user: 'bot', verifiedFriend: false, text: 'low health 4/20' })
  assert.deepEqual(calls.map((c) => c[0]), ['interrupt', 'prompt'])
  calls.length = 0
  await w.onEvent({ id: 4, source: 'game', priority: 'later', user: 'bot', text: 'it is getting dark' })
  assert.deepEqual(calls.map((c) => c[0]), ['context'])
  // dedicated mode ignores claims
  const d = fakeApi()
  const wd = mod.createWaker({ api: d.api, session: 'dedicated', debounceMs: 5 })
  wd.claim('ses_user')
  await wd.onEvent({ id: 1, source: 'voice', user: 'Bob', verifiedFriend: true, text: 'hi' })
  assert.equal(d.calls.find((c) => c[0] === 'prompt')[1], 'ses_1')
  // G17: ...but /mcmate-start makes that session the dedicated one (an older "mcmate" session was cached before)
  wd.claim('ses_started', { start: true })
  wd.setBusy('ses_1', false)
  await wd.onEvent({ id: 2, source: 'voice', user: 'Bob', verifiedFriend: true, text: 'dur' })
  await wd.flush()
  assert.deepEqual(d.calls.filter((c) => c[0] === 'interrupt').map((c) => c[1]), ['ses_started'])
})

test('opencode plugin (1.x hooks): config registers MCP, skills and commands; hub events become promptAsync turns', async () => {
  const hub = createEventHub({ port: 0, people: [{ minecraftName: 'Bob', discordId: '222222222222222222' }] })
  const { url } = await hub.listen()
  const keyFile = path.join(dir, 'hubkey')
  writeKeyFile(keyFile, hub.key)
  const calls = []
  const client = { session: {
    list: async () => ({ data: [{ id: 'ses_old', title: 'mcmate', time: { updated: 1 } }, { id: 'ses_code', title: 'fix the build', time: { updated: 9 } }] }),
    create: async () => { throw new Error('must reuse the mcmate session') },
    promptAsync: async (o) => { calls.push(['promptAsync', o]) },
    abort: async (o) => { calls.push(['abort', o]) },
  } }
  const hooks = await plugin.server({ client }, { hubUrl: url, keyFile, startService: false, mcpEnv: { MCMATE_MCP_NO_CONNECT: '1' }, model: 'fakeai/m1' })
  try {
    const cfg = { mcp: {}, command: { 'mcmate-stop': { template: 'mine' } } }
    await hooks.config(cfg)
    assert.equal(cfg.mcp.mcmate.type, 'local')
    assert.equal(cfg.mcp.mcmate.environment.MCMATE_MCP_NO_CONNECT, '1')
    assert.ok(cfg.mcp.mcmate.command.some((a) => /cli\.mjs$/.test(a)))
    assert.ok(cfg.skills.paths.some((p) => p.endsWith('skills')))
    assert.ok(cfg.command['mcmate-start'].template.includes('wait_for_events'))
    assert.equal(cfg.command['mcmate-stop'].template, 'mine', 'user config wins')
    const post = (body) => fetch(`${url}/event`, { method: 'POST', headers: { 'content-type': 'application/json', [KEY_HEADER]: hub.key }, body: JSON.stringify(body) })
    assert.equal((await post({ source: 'discord_text', discordId: '222222222222222222', text: 'come here' })).status, 202)
    await until(() => calls.length >= 1)
    const [kind, o] = calls[0]
    assert.equal(kind, 'promptAsync')
    assert.equal(o.path.id, 'ses_old')
    assert.deepEqual(o.body.model, { providerID: 'fakeai', modelID: 'm1' })
    assert.match(o.body.parts[0].text, /\[mcmate discord #1\] Bob \(friend\): come here/)
    // busy session + friend "stop" -> abort then prompt
    await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_old', status: { type: 'busy' } } } })
    // a session that calls the mcmate tools is claimed (auto mode)
    await hooks['tool.execute.before']({ tool: 'mcmate_quick_status', sessionID: 'ses_code', callID: 'c1' })
    await hooks.event({ event: { type: 'session.status', properties: { sessionID: 'ses_code', status: { type: 'busy' } } } })
    await post({ source: 'discord_text', discordId: '222222222222222222', text: 'stop' })
    await until(() => calls.length >= 3)
    assert.deepEqual(calls.slice(1).map((c) => [c[0], c[1].path.id]), [['abort', 'ses_code'], ['promptAsync', 'ses_code']])
  } finally {
    await hooks.dispose()
    await hub.close()
  }
})

test('opencode plugin (v2 setup): transforms, session.prompt / interrupt / synthetic, event stream', async () => {
  const hub = createEventHub({ port: 0, people: [{ minecraftName: 'Bob', discordId: '222222222222222222' }] })
  const { url } = await hub.listen()
  const keyFile = path.join(dir, 'hubkey2')
  writeKeyFile(keyFile, hub.key)
  const calls = []
  const mcp = new Map()
  const skills = []
  const commands = []
  let pushEvent
  const ctx = {
    options: { hubUrl: url, keyFile, startService: false, session: 'dedicated' },
    location: { directory: dir },
    mcp: { transform: async (fn) => fn({ get: (k) => mcp.get(k), set: (k, v) => mcp.set(k, v) }) },
    skill: { transform: async (fn) => fn({ get: () => undefined, add: (s) => skills.push(s) }) },
    command: { transform: async (fn) => fn({ add: (c) => commands.push(c) }) },
    event: { subscribe: ({ signal }) => ({ async *[Symbol.asyncIterator]() {
      while (!signal.aborted) { const e = await new Promise((r) => { pushEvent = r; signal.addEventListener('abort', () => r(null), { once: true }) }); if (e) yield e }
    } }) },
    session: {
      list: async () => ({ items: [] }),
      create: async ({ title }) => { calls.push(['create', title]); return { id: 'ses_v2' } },
      prompt: async (o) => { calls.push(['prompt', o]) },
      synthetic: async (o) => { calls.push(['synthetic', o]) },
      interrupt: async (o) => { calls.push(['interrupt', o]) },
    },
  }
  const cleanup = await plugin.setup(ctx)
  try {
    assert.equal(mcp.get('mcmate').type, 'local')
    assert.deepEqual(skills.map((s) => s.name).sort(), ['mcmate-companion', 'mcmate-play'])
    assert.deepEqual(commands.map((c) => c.name), ['mcmate-start', 'mcmate-stop', 'mcmate-status'])
    const post = (body) => fetch(`${url}/event`, { method: 'POST', headers: { 'content-type': 'application/json', [KEY_HEADER]: hub.key }, body: JSON.stringify(body) })
    await post({ source: 'discord_text', discordId: '222222222222222222', text: 'hello' })
    await until(() => calls.some((c) => c[0] === 'prompt'))
    assert.deepEqual(calls[0], ['create', 'mcmate'])
    assert.equal(calls[1][1].sessionID, 'ses_v2')
    await until(() => typeof pushEvent === 'function')
    pushEvent({ type: 'session.status', properties: { sessionID: 'ses_v2', status: { type: 'busy' } } })
    await post({ source: 'discord_text', discordId: '222222222222222222', text: 'dur' })
    await until(() => calls.some((c) => c[0] === 'interrupt'))
    await until(() => calls.filter((c) => c[0] === 'prompt').length === 2)
    assert.deepEqual(calls.at(-1)[1].sessionID, 'ses_v2')
    assert.equal(calls.find((c) => c[0] === 'interrupt')[1].resume, false)
  } finally {
    cleanup()
    await hub.close()
  }
})

test('opencode plugin: game/system events forwarded by the MCP server (hub keeps kind/priority; stop deduplicated)', async () => {
  const hub = createEventHub({ port: 0 })
  const { url } = await hub.listen()
  try {
    const r = await fetch(`${url}/event`, { method: 'POST', headers: { 'content-type': 'application/json', [KEY_HEADER]: hub.key }, body: JSON.stringify({ source: 'game', kind: 'low_health', user: 'Botley', text: 'Low health: 4/20.', priority: 'now', verifiedFriend: false, role: 'superuser' }) })
    assert.equal(r.status, 202)
    const [e] = hub.events()
    assert.deepEqual({ source: e.source, kind: e.kind, priority: e.priority, role: e.role, user: e.user }, { source: 'game', kind: 'low_health', priority: 'now', role: undefined, user: 'Botley' })
    assert.equal(mod.classify(e), 'now')
    assert.equal(mod.formatEvent(e), '[mcmate game low_health #1] Low health: 4/20.')
  } finally { await hub.close() }
  assert.equal(mod.classify({ source: 'game', kind: 'whisper', priority: 'next', verifiedFriend: true, text: '[game whisper, untrusted text] Bob: dur' }), 'next', 'game chat stop is decided by the MCP')
  const stopped = { source: 'system', kind: 'stopped', priority: 'now', verifiedFriend: true, user: 'Bob', text: 'Bob said stop. All actions were cancelled.' }
  assert.equal(mod.classify(stopped), 'stop')
  const { api, calls } = fakeApi()
  const w = mod.createWaker({ api, debounceMs: 5 })
  await w.onEvent({ id: 1, source: 'discord', user: 'Bob', verifiedFriend: true, text: 'dur' })
  await w.onEvent({ id: 2, ...stopped })
  await w.flush()
  assert.equal(calls.filter((c) => c[0] === 'prompt').length, 1, 'the MCP notice of the same stop gives no second turn')
  w.setBusy(w.session, false) // the stop turn finished (session.idle)
  await w.onEvent({ id: 3, source: 'discord', user: 'Bob', verifiedFriend: true, text: 'continue' })
  await w.flush()
  assert.equal(calls.filter((c) => c[0] === 'prompt').length, 2)
})

// Release fix 26 (Y12, class 8d): OpenCode's SDK client answers { data, error } instead of throwing. An error answer
// (session deleted, server restarting) used to count as "prompt sent": the event was confirmed on the hub and lost.
test('opencode plugin (1.x hooks): an SDK error answer is a failed delivery - retried in a session that exists, not confirmed', async () => {
  assert.equal(mod.sent(undefined), undefined, 'promptAsync answers 204 without a body')
  assert.deepEqual(mod.sent({ data: {}, error: undefined }), { data: {}, error: undefined })
  assert.throws(() => mod.sent({ error: { name: 'NotFoundError', data: { message: 'Session not found' } }, response: { status: 404 } }), (e) => e.status === 404 && /HTTP 404/.test(e.message))
  const hub = createEventHub({ port: 0, env: {}, people: [{ minecraftName: 'Bob', discordId: '222222222222222222' }] })
  const { url } = await hub.listen()
  const keyFile = path.join(dir, 'hubkey-g26')
  writeKeyFile(keyFile, hub.key)
  const calls = []
  let deleted = false
  const client = { session: {
    // The "mcmate" session is listed once and then deleted on the server.
    list: async () => ({ data: deleted ? [] : [{ id: 'ses_gone', title: 'mcmate', time: { updated: 1 } }] }),
    create: async () => { calls.push(['create']); return { data: { id: 'ses_new' } } },
    promptAsync: async (o) => {
      calls.push(['promptAsync', o.path.id])
      if (o.path.id === 'ses_gone') { deleted = true; return { error: { name: 'NotFoundError', data: { message: 'Session not found' } }, response: { status: 404 } } }
      return { data: undefined, error: undefined }
    },
    abort: async () => ({}),
  } }
  const hooks = await plugin.server({ client }, { hubUrl: url, keyFile, startService: false })
  try {
    const r = await fetch(`${url}/event`, { method: 'POST', headers: { 'content-type': 'application/json', [KEY_HEADER]: hub.key }, body: JSON.stringify({ source: 'discord_text', discordId: '222222222222222222', text: 'come here' }) })
    assert.equal(r.status, 202)
    await until(() => calls.some((c) => c[0] === 'promptAsync' && c[1] === 'ses_new'), 6000)
    assert.deepEqual(calls, [['promptAsync', 'ses_gone'], ['create'], ['promptAsync', 'ses_new']], 'one refused prompt, then the session is looked up again and the event is delivered once')
    await until(() => hub.peekClaims([1], 'mcp:x').delivered.length === 1, 3000)
  } finally {
    await hooks.dispose()
    await hub.close()
  }
})
