// Görev 25: wait_for_events in class 1 harnesses (OpenCode, Command Code, DeepSeek Harness: a harness plugin turns
// mcmate events into prompts). Declared class (MCMATE_HARNESS_CLASS), effective class (a live waker on the hub, or the
// Claude Code channel push), return-fast results, claims (at least once, de-duplicated per hub start), the legacy flag, and byte-identical old
// behaviour for class 2/3/undeclared. Pure units plus an in-memory MCP server against a fake hub (no Minecraft).
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runMcpServer } from './mcp-server.js'
import { EventQueue, LOOP_PROMPTS, PLUGIN_PLAY, PluginGuard, buildPlayGuide, buildPluginInstructions, harnessClassFromEnv, pluginModeFromEnv, pluginPlay, type PluginModeConfig, type QueuedEvent } from './plugin-mode.js'
import { MCP_INSTRUCTIONS_MAX_CHARS } from './mcp-instructions.js'
import { WAIT_NOTE_EVENTS, WAIT_NOTE_NOTHING, WAIT_NOTE_OFFLINE, registerPluginTools, type ClassOneDelivery } from './plugin-tools.js'
import { HubClient } from './plugin-hub-client.js'

const sha = (s: string): string => crypto.createHash('sha256').update(s).digest('hex')

// ---------------------------------------------------------------- declared class

test('G25 class: MCMATE_HARNESS_CLASS 1|2|3 parsed, anything else absent, MCMATE_WAIT_LEGACY=1 ignores it', () => {
  assert.equal(harnessClassFromEnv({ MCMATE_HARNESS_CLASS: '1' }), 1)
  assert.equal(harnessClassFromEnv({ MCMATE_HARNESS_CLASS: ' 2 ' }), 2)
  assert.equal(harnessClassFromEnv({ MCMATE_HARNESS_CLASS: '3' }), 3)
  for (const v of ['', '0', '4', 'one', '1.5']) assert.equal(harnessClassFromEnv({ MCMATE_HARNESS_CLASS: v }), undefined, v)
  assert.equal(harnessClassFromEnv({}), undefined)
  assert.equal(harnessClassFromEnv({ MCMATE_HARNESS_CLASS: '1', MCMATE_WAIT_LEGACY: '1' }), undefined)
  assert.equal(pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1', MCMATE_HARNESS_CLASS: '1' }).harnessClass, 1)
  // Undeclared: no key at all (the config object is the same as before Görev 25).
  assert.equal('harnessClass' in pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1' }), false)
  assert.equal('harnessClass' in pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1', MCMATE_HARNESS_CLASS: '1', MCMATE_WAIT_LEGACY: 'true' }), false)
})

// ---------------------------------------------------------------- instructions and guide

type Profile = { fastMode: boolean, strict: boolean } & Pick<PluginModeConfig, 'botName' | 'persona' | 'language' | 'friends'> & { hostWebTools?: string[] }
const PROFILES: Profile[] = [
  { fastMode: true, strict: false, friends: [] },
  { fastMode: false, strict: true, friends: ['Alice', 'Bob'], botName: 'Mate', persona: 'p'.repeat(400), language: 'tr', hostWebTools: ['WebSearch', 'WebFetch'] },
  { fastMode: false, strict: false, friends: ['Alice'], botName: 'Mate' },
  { fastMode: true, strict: true, friends: Array.from({ length: 12 }, (_, i) => 'Friend' + i), persona: 'x'.repeat(400) }
]
// sha256 of the texts before Görev 25 (taken from the build before the change): class 2/3/undeclared must not change.
// Görev 28: re-pinned after the research/play lines named minecraft_lookup and minecraft_library_add (classes 2/3/undeclared still identical).
// Görev 31 (M4): re-pinned after the reflex line says the real defend threshold (hp>8 instead of hp>6); with that one
// substitution reverted the texts hash to the previous pins (checked when re-pinning).
const OLD_INSTRUCTIONS = ['3162b5d62df355fdc5839129883287b7fb2cca25a2a04b5a3309b21a6bc77d0a', '1d15e8a68c9372ea7c31c7c8356e48e8a008a748796dd84a4b937b889f14aa0e', 'e8da218238a5da82d61a00d6ba844e27f53d396739d537dabd6cb1f98d9e51d8', 'e85aeb5c2914c3d4d14d67a5af4e113e2d599b26cb74780ec67bd3b5a1a03a03']
// Görev 31 (A-YETKI, 2b): guides re-pinned after plugin rule 1 carries the one grant rule sentence (GRANT_RULE); with
// that one sentence reverted the guides hash to the previous pins (checked when re-pinning; instructions unchanged).
// Görev 33 (D01): re-pinned after GRANT_RULE names the explicit permission sentence; with the Görev 31 sentence put
// back the guides hash to the previous pins (checked when re-pinning; instructions unchanged).
const OLD_GUIDES = ['4d8a83334ef7c4678f2fbc600e363485e975542fe85d9ba775ea2076f350a361', 'abae5177bcb1a8a4c79b647372a16f7739aa58775bfaa6829e4b64b74b29923e', '84a0ecbcb810779e47f6987ead00b65ae92196ea777fafdf63b5c0a236b3743b', 'f66b972f078e4d0dba5e1b808faaa17936bee5d462ed032a4d6bedb19fab40a9']
// Görev 28: the 'Unknown skill' line of PLUGIN_PLAY names minecraft_lookup (deliberate; classes 2/3 still share it).
const OLD_PLAY = '2cb89ad286664d378b7096f0e1cae14cdb62e2dde1245ebb9ba425e36a95465e'

test('G25 instructions: undeclared, class 2 and class 3 are byte-identical to the text before Görev 25', () => {
  assert.equal(sha(PLUGIN_PLAY), OLD_PLAY)
  for (const cls of [undefined, 2, 3] as const) {
    assert.equal(sha(pluginPlay(cls)), OLD_PLAY)
    PROFILES.forEach((p, i) => {
      assert.equal(sha(buildPluginInstructions({ ...p, harnessClass: cls })), OLD_INSTRUCTIONS[i], `instructions ${i} class ${cls}`)
      assert.equal(sha(buildPlayGuide({ ...p, harnessClass: cls })), OLD_GUIDES[i], `guide ${i} class ${cls}`)
    })
  }
})

test('G25 instructions: class 1 says events arrive as prompts, end the turn, no wait loop; stays under the limit', () => {
  const big = { botName: 'M'.repeat(40), persona: 'p'.repeat(400), language: 'tr', friends: Array.from({ length: 12 }, (_, i) => 'Friend' + i), hostWebTools: ['web_search', 'web_fetch', 'a', 'b'] }
  for (const p of [...PROFILES, ...[true, false].flatMap((fastMode) => [true, false].map((strict) => ({ ...big, fastMode, strict })))]) {
    const text = buildPluginInstructions({ ...p, harnessClass: 1 })
    assert.ok(text.length <= MCP_INSTRUCTIONS_MAX_CHARS, `${text.length}`)
    assert.ok(text.includes(LOOP_PROMPTS), 'class 1 loop sentence kept whole')
    assert.doesNotMatch(text, /Loop: wait_for_events/)
    assert.match(text, /Read play_guide once/)
  }
  const play = pluginPlay(1)
  assert.doesNotMatch(play, /- Loop: wait_for_events/)
  assert.match(play, /arrive as prompts from the mcmate plugin[\s\S]*end your turn; do not call wait_for_events to wait \(it returns at once\)/)
  assert.match(play, /- Long jobs: run_skill\(\{\.\.\., background:true\}\), then end your turn; job_done\/job_failed arrive as prompts/)
  // Only the loop and long-jobs lines differ from the old guide.
  const changed = play.split('\n').filter((line, i) => line !== PLUGIN_PLAY.split('\n')[i])
  assert.equal(changed.length, 2)
  assert.ok(buildPlayGuide({ ...PROFILES[0]!, harnessClass: 1 }).includes(play))
})

// ---------------------------------------------------------------- wait_for_events (tool unit)

function tool (delivery?: ClassOneDelivery) {
  const queue = new EventQueue(50)
  const guard = new PluginGuard({ maxToolCallsPerHour: 0, maxActionsPerHour: 0, sessionMaxMin: 0 })
  const tools = new Map<string, (args: any, extra: any) => Promise<any>>()
  const cfg = pluginModeFromEnv({ MCMATE_PLUGIN_MODE: '1' })
  registerPluginTools((name, _config, cb) => { tools.set(name, cb as any) }, { cfg, strict: false, queue, guard, status: () => ({}), onStop: async () => undefined, ...(delivery ? { delivery } : {}) })
  const wait = async (args: Record<string, unknown> = {}) => {
    const t0 = Date.now()
    const r = await tools.get('wait_for_events')!({ timeout_ms: 30_000, max: 20, ...args }, undefined)
    return { ms: Date.now() - t0, body: r.structuredContent as Record<string, any> }
  }
  return { queue, wait, tools }
}
const push = (queue: EventQueue, text: string, hubEventId?: number): QueuedEvent => queue.push({ source: 'voice', kind: 'message', user: 'Alice', text, priority: 'now', verifiedFriend: true, ...(hubEventId ? { data: { hubEventId, viaHub: true } } : {}) })!

test('G25 wait_for_events: no class 1 delivery = the old blocking call and the old result keys', async () => {
  const t = tool()
  const empty = await t.wait({ timeout_ms: 200 })
  assert.ok(empty.ms >= 150, `${empty.ms}`)
  assert.deepEqual(Object.keys(empty.body), ['events', 'pending', 'dropped', 'stopped'])
  push(t.queue, 'hi', 7)
  const got = await t.wait({ timeout_ms: 5_000 })
  assert.deepEqual(Object.keys(got.body), ['events', 'pending', 'dropped', 'stopped'])
  assert.equal(got.body.events[0].data.hubEventId, 7)
})

test('G25 wait_for_events: live waker = returns at once (with and without events), endTurn, short note', async () => {
  const claims: number[][] = []
  const t = tool({ waker: async () => 'active', claim: async (events) => { claims.push(events.map((e) => Number(e.data?.hubEventId ?? 0))); return events } })
  const none = await t.wait({ timeout_ms: 30_000 })
  assert.ok(none.ms < 500, `never blocks for timeout_ms: ${none.ms}`)
  assert.deepEqual(none.body.events, [])
  assert.equal(none.body.endTurn, true)
  assert.equal(none.body.waker, 'active')
  assert.equal(none.body.note, WAIT_NOTE_NOTHING)
  assert.equal(claims.length, 0, 'nothing drained, nothing claimed')
  push(t.queue, 'come here', 3)
  const some = await t.wait({ timeout_ms: 30_000 })
  assert.ok(some.ms < 500)
  assert.equal(some.body.events.length, 1)
  assert.equal(some.body.note, WAIT_NOTE_EVENTS)
  assert.equal(some.body.endTurn, true)
  assert.deepEqual(claims, [[3]])
  const channels = tool({ waker: async () => 'channels', claim: async (e) => e })
  assert.equal((await channels.wait()).body.waker, 'channels')
})

test('G25 wait_for_events: events the harness plugin already prompted are dropped (claim answer), others stay', async () => {
  const waker = new Set([2]) // hub id 2 went out as a prompt already
  const t = tool({ waker: async () => 'active', claim: async (events) => events.filter((e) => !waker.has(Number(e.data?.hubEventId))) })
  push(t.queue, 'one', 1); push(t.queue, 'two', 2); t.queue.push({ source: 'game', kind: 'low_health', user: 'Bot', text: 'Low health: 5/20.', priority: 'next', verifiedFriend: false })
  const r = await t.wait()
  assert.deepEqual(r.body.events.map((e: any) => e.text), ['one', 'Low health: 5/20.'])
  assert.equal(r.body.alreadyDelivered, 1)
  assert.equal(t.queue.size, 0, 'the claimed-by-waker event left the queue too')
  // Everything already prompted: an empty, fast answer (not a wait).
  push(t.queue, 'again', 2)
  const r2 = await t.wait({ timeout_ms: 30_000 })
  assert.ok(r2.ms < 500)
  assert.deepEqual(r2.body.events, [])
  assert.equal(r2.body.note, WAIT_NOTE_NOTHING)
})

test('G25 wait_for_events: declared class 1 without a live waker blocks as before and says waker offline', async () => {
  const t = tool({ waker: async () => 'offline', claim: async (events) => events.filter((e) => e.data?.hubEventId !== 9) })
  const empty = await t.wait({ timeout_ms: 250 })
  assert.ok(empty.ms >= 200, `${empty.ms}`)
  assert.deepEqual(empty.body.events, [])
  assert.equal(empty.body.waker, 'offline')
  assert.equal(empty.body.note, WAIT_NOTE_OFFLINE)
  assert.equal(empty.body.endTurn, undefined)
  // A claimed-by-waker event does not end the wait early; the next new event does.
  push(t.queue, 'old', 9)
  setTimeout(() => push(t.queue, 'new', 10), 150)
  const r = await t.wait({ timeout_ms: 3_000 })
  assert.deepEqual(r.body.events.map((e: any) => e.text), ['new'])
  assert.equal(r.body.alreadyDelivered, 1)
  assert.ok(r.ms >= 100 && r.ms < 2_000, `${r.ms}`)
})

// ---------------------------------------------------------------- MCP server + fake hub

const KEY = 'k'.repeat(32)
const ENV_KEYS = ['MCMATE_PLUGIN_MODE', 'MCMATE_PLUGIN_CHANNELS', 'MCMATE_EVENT_HUB_URL', 'MCMATE_EVENT_HUB_KEY_FILE', 'MCMATE_MCP_NO_CONNECT', 'FRIENDS', 'MCMATE_HARNESS_CLASS', 'MCMATE_WAIT_LEGACY', 'MCMATE_PLUGIN_STATE_MS', 'MCMATE_BOT_NAME']

interface Hub { url: string, keyFile: string, events: any[], claims: Map<number, string>, calls: string[], states: any[], wakerActive: boolean, close: () => Promise<void> }

/** Hub with /events (long poll), POST /event ({ ok, id, epoch }), GET /wakers and POST /claim (first claimant wins). */
async function fakeHub (): Promise<Hub> {
  const epoch = 'e1'
  const state: Hub = { url: '', keyFile: '', events: [], claims: new Map(), calls: [], states: [], wakerActive: true, close: async () => undefined }
  const server = http.createServer((req, res) => {
    const send = (code: number, body: unknown) => { if (!res.writableEnded) { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) } }
    if (req.headers['x-mcmate-event-key'] !== KEY) return send(401, { ok: false })
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    state.calls.push(`${req.method} ${url.pathname}`)
    if (req.method === 'GET' && url.pathname === '/events') {
      const after = Number(url.searchParams.get('after') ?? 0)
      const list = state.events.filter((e) => e.id > after)
      if (list.length) return send(200, { events: list, last: state.events.length, epoch })
      setTimeout(() => send(200, { events: [], last: state.events.length, epoch }), 100)
      return
    }
    if (req.method === 'GET' && url.pathname === '/wakers') return send(200, { ok: true, active: state.wakerActive, harnesses: state.wakerActive ? ['opencode'] : [] })
    let raw = ''
    req.on('data', (c) => { raw += c })
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      if (url.pathname === '/event') {
        const id = state.events.length + 1
        state.events.push({ id, at: Date.now(), ...body })
        return send(202, { ok: true, id: String(id), epoch })
      }
      if (url.pathname === '/state') { state.states.push(body.state); return send(200, { ok: true }) }
      if (url.pathname === '/claim' && body.peek === true) return send(200, { ok: true, delivered: (body.ids as number[]).filter((id) => state.claims.has(id) && state.claims.get(id) !== body.by), epoch })
      if (url.pathname === '/claim') {
        const claimed = (body.ids as number[]).filter((id) => { const o = state.claims.get(id); if (o === undefined) { state.claims.set(id, body.by); return true } return o === body.by })
        return send(200, { ok: true, claimed, epoch })
      }
      send(404, { ok: false })
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  state.url = `http://127.0.0.1:${(server.address() as any).port}`
  state.keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g25-hub-')), 'key')
  fs.writeFileSync(state.keyFile, KEY)
  state.close = async () => { server.closeAllConnections(); await new Promise<void>((resolve) => server.close(() => resolve())) }
  return state
}

async function start (env: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g25-'))
  for (const key of [...ENV_KEYS, 'MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'FORBIDDEN_ACCOUNTS', 'MCMATE_NOTES_DIR', 'MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR']) delete process.env[key]
  Object.assign(process.env, {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'PluginProbe', MINECRAFT_VERSION: '26.3',
    SERVER_PROFILE: 'local', AGENT_DB: path.join(dir, 'agent.sqlite'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off',
    MCP_TOOL_CONNECT_WAIT_MS: '0', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0',
    MCMATE_MCP_NO_CONNECT: '1', MCMATE_PLUGIN_MODE: '1', MCMATE_PLUGIN_STATE_MS: '0', FRIENDS: 'Alice'
  }, env)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const running = await runMcpServer({ transport: serverTransport, installSignalHandlers: false, fastMode: true, fileLog: false })
  const client = new Client({ name: 'g25-test', version: '1.0.0' })
  await client.connect(clientTransport)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const t0 = Date.now()
    const r: any = await client.callTool({ name, arguments: args })
    return { ms: Date.now() - t0, isError: r.isError === true, body: r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? '{}') }
  }
  return {
    client, call,
    close: async () => { await client.close().catch(() => undefined); await running.shutdown(); for (const key of ENV_KEYS) delete process.env[key] }
  }
}

const until = async (fn: () => boolean | Promise<boolean>, ms = 4_000): Promise<void> => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (await fn()) return; await new Promise((resolve) => setTimeout(resolve, 25)) }
  assert.fail('timed out')
}

test('G25 MCP: declared class 1 + live waker: fast wait, hub ids claimed by mcp, waker-claimed ids skipped, own events claimed', async () => {
  const hub = await fakeHub()
  const mcp = await start({ MCMATE_HARNESS_CLASS: '1', MCMATE_EVENT_HUB_URL: hub.url, MCMATE_EVENT_HUB_KEY_FILE: hub.keyFile })
  try {
    assert.match(mcp.client.getInstructions() ?? '', /arrive as prompts from the mcmate plugin/)
    const waitTool = (await mcp.client.listTools()).tools.find((t) => t.name === 'wait_for_events')
    assert.match(waitTool?.description ?? '', /you do not need to call it/)
    assert.doesNotMatch(waitTool?.description ?? '', /Call it between actions/)
    const play: any = await mcp.client.getPrompt({ name: 'play' })
    assert.match(play.messages[0].content.text, /then act and end your turn; events arrive as prompts/)
    const empty = await mcp.call('wait_for_events', { timeout_ms: 30_000 })
    assert.ok(empty.ms < 2_000, `${empty.ms}`)
    assert.deepEqual([empty.body.endTurn, empty.body.waker, empty.body.note], [true, 'active', WAIT_NOTE_NOTHING])
    // Hub event 1 is new; hub event 2 was already prompted by the harness plugin (claimed by the waker).
    hub.claims.set(2, 'waker')
    hub.events.push({ id: 1, at: Date.now(), source: 'discord', user: 'Alice', text: 'come here', verifiedFriend: true })
    hub.events.push({ id: 2, at: Date.now(), source: 'discord', user: 'Alice', text: 'what are you doing', verifiedFriend: true })
    const texts: string[] = []
    let skipped = 0
    await until(async () => { const r = await mcp.call('wait_for_events'); texts.push(...r.body.events.map((e: any) => e.text)); skipped += r.body.alreadyDelivered ?? 0; return skipped >= 1 && texts.length >= 1 })
    assert.deepEqual(texts, ['[discord] Alice: come here'])
    assert.equal(hub.claims.get(1), 'mcp')
    // A friend's "stop" from the hub makes this server's own "stopped" notice; it is forwarded and its hub id claimed.
    hub.events.push({ id: 3, at: Date.now(), source: 'voice', user: 'Alice', text: 'stop', verifiedFriend: true })
    let stopped: any
    await until(async () => { const r = await mcp.call('wait_for_events'); stopped ??= r.body.events.find((e: any) => e.kind === 'stopped'); return Boolean(stopped) })
    const own = hub.events.find((e) => e.kind === 'stopped')
    assert.ok(own, 'forwarded to the hub')
    assert.equal(stopped.data?.hubEventId, own.id, 'the hub id from the forward answer')
    assert.equal(hub.claims.get(own.id), 'mcp')
    const status = (await mcp.call('plugin_status')).body
    assert.deepEqual(status.delivery, { harnessClass: 1, waker: 'active' })
  } finally { await mcp.close(); await hub.close() }
})

test('G25 MCP: class 1 drops queued events the harness plugin delivered, so queuePending (idle nudge) counts only new ones', async () => {
  const hub = await fakeHub()
  const mcp = await start({ MCMATE_HARNESS_CLASS: '1', MCMATE_EVENT_HUB_URL: hub.url, MCMATE_EVENT_HUB_KEY_FILE: hub.keyFile, MCMATE_PLUGIN_STATE_MS: '100' })
  try {
    hub.events.push({ id: 1, at: Date.now(), source: 'chat', user: 'Alice', text: 'prompted already', verifiedFriend: true })
    hub.events.push({ id: 2, at: Date.now(), source: 'chat', user: 'Alice', text: 'not yet', verifiedFriend: true })
    await until(async () => (await mcp.call('plugin_status')).body.queue.pending === 2)
    hub.claims.set(1, 'waker')
    await until(async () => (await mcp.call('plugin_status')).body.queue.pending === 1)
    await until(() => hub.states.at(-1)?.queuePending === 1)
    assert.ok(hub.calls.includes('POST /claim'))
    assert.ok(!hub.claims.has(2), 'a peek records nothing')
    const r = await mcp.call('wait_for_events')
    assert.deepEqual(r.body.events.map((e: any) => e.text), ['[chat] Alice: not yet'])
  } finally { await mcp.close(); await hub.close() }
})

test('G25 MCP: declared class 1 without a live waker blocks as before (waker offline); class 2 and legacy keep the old call', async () => {
  const hub = await fakeHub()
  try {
    hub.wakerActive = false
    const one = await start({ MCMATE_HARNESS_CLASS: '1', MCMATE_EVENT_HUB_URL: hub.url, MCMATE_EVENT_HUB_KEY_FILE: hub.keyFile })
    try {
      const r = await one.call('wait_for_events', { timeout_ms: 300 })
      assert.ok(r.ms >= 250, `${r.ms}`)
      assert.deepEqual([r.body.waker, r.body.note, r.body.endTurn], ['offline', WAIT_NOTE_OFFLINE, undefined])
    } finally { await one.close() }
    const undeclared = await start({ MCMATE_EVENT_HUB_URL: hub.url, MCMATE_EVENT_HUB_KEY_FILE: hub.keyFile })
    const oldInstructions = undeclared.client.getInstructions()
    await undeclared.close()
    for (const env of [{ MCMATE_HARNESS_CLASS: '2' }, { MCMATE_HARNESS_CLASS: '3' }, { MCMATE_HARNESS_CLASS: '1', MCMATE_WAIT_LEGACY: '1' }] as Array<Record<string, string>>) {
      hub.calls.length = 0
      hub.wakerActive = true
      for (const e of hub.events) e.at = 0 // earlier servers' events: a new server does not replay them
      const mcp = await start({ ...env, MCMATE_EVENT_HUB_URL: hub.url, MCMATE_EVENT_HUB_KEY_FILE: hub.keyFile })
      try {
        assert.equal(mcp.client.getInstructions(), oldInstructions, JSON.stringify(env))
      assert.match((await mcp.client.listTools()).tools.find((t) => t.name === 'wait_for_events')?.description ?? '', /^Wait for game, chat and voice events[\s\S]*Call it between actions instead of sleeping or polling quick_status\.$/)
        const r = await mcp.call('wait_for_events', { timeout_ms: 300 })
        assert.ok(r.ms >= 250, `${JSON.stringify(env)} blocks: ${r.ms}`)
        assert.deepEqual(Object.keys(r.body), ['events', 'pending', 'dropped', 'stopped'])
        hub.events.push({ id: hub.events.length + 1, at: Date.now(), source: 'chat', user: 'Alice', text: `hello ${JSON.stringify(env)}`, verifiedFriend: true })
        let got = false
        await until(async () => { got = (await mcp.call('wait_for_events', { timeout_ms: 500 })).body.events.some((e: any) => /hello/.test(e.text)); return got })
        assert.ok(!hub.calls.includes('GET /wakers') && !hub.calls.includes('POST /claim'), hub.calls.join(','))
        assert.equal((await mcp.call('plugin_status')).body.delivery, undefined)
      } finally { await mcp.close() }
    }
  } finally { await hub.close() }
})

test('G25 MCP: declared class 1 with the Claude Code channel push (user opt-in) returns at once without a hub', async () => {
  const mcp = await start({ MCMATE_HARNESS_CLASS: '1', MCMATE_PLUGIN_CHANNELS: '1' })
  try {
    const r = await mcp.call('wait_for_events', { timeout_ms: 30_000 })
    assert.ok(r.ms < 2_000)
    assert.deepEqual([r.body.waker, r.body.endTurn], ['channels', true])
  } finally { await mcp.close() }
})

// ---------------------------------------------------------------- HubClient

test('G25 HubClient: wakerActive is cached, claim fails open (null) on an old hub, forwardEvent returns the id', async () => {
  const kf = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g25-hc-')), 'key')
  fs.writeFileSync(kf, KEY)
  let asks = 0
  const answers: Record<string, () => { status: number, body: unknown }> = {
    '/wakers': () => { asks++; return { status: 200, body: { ok: true, active: true, harnesses: ['dsh'] } } },
    '/claim': () => ({ status: 404, body: { ok: false } })
  }
  const client = new HubClient({
    url: 'http://127.0.0.1:9', keyFile: kf, onEvent: () => undefined,
    requestFetch: async (url) => { const a = answers[new URL(url).pathname]!(); return { ok: a.status < 300, status: a.status, json: async () => a.body } },
    postFetch: async () => ({ ok: true, json: async () => ({ ok: true, id: '12', epoch: 'e9' }) })
  })
  assert.equal(await client.wakerActive(), true)
  assert.equal(await client.wakerActive(), true)
  assert.equal(asks, 1, 'second answer from the cache')
  assert.deepEqual(client.wakers?.harnesses, ['dsh'])
  assert.equal(await client.wakerActive(Date.now() + 6_000), true)
  assert.equal(asks, 2, 'cache expires')
  assert.equal(await client.claim([1, 2]), null, 'old hub: deliver everything')
  assert.deepEqual(await client.forwardEvent({ source: 'game', kind: 'death', user: 'Bot', text: 'I died.', priority: 'now', verifiedFriend: false }), { ok: true, id: 12, epoch: 'e9' })
  assert.equal(await client.forward({ source: 'game', kind: 'death', user: 'Bot', text: 'I died.', priority: 'now', verifiedFriend: false }), true)
  const unreachable = new HubClient({ url: 'http://127.0.0.1:9', keyFile: kf, onEvent: () => undefined, requestFetch: async () => { throw new Error('ECONNREFUSED') } })
  assert.equal(await unreachable.wakerActive(), false)
  assert.equal(await unreachable.claim([1]), null)
})
