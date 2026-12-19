// Görev 18: plugin mode has the standalone features: ask_advisor (hub advisor, budget codes), say_to_friends (channel
// bridge through the hub), reflex decisions as events, state reports for the hub's idle nudge (and the nudge back into
// the queue without an echo), plugin_status budgets and the session summary. In-memory MCP transport, fake local hub,
// no Minecraft server (MCMATE_MCP_NO_CONNECT=1).
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runMcpServer } from './mcp-server.js'
import { reportReflex } from './reflex-reports.js'
import { describeReflex, reflexPriority, SessionStats } from './plugin-mode.js'

const KEY = 'k'.repeat(32)
const PLUGIN_KEYS = ['MCMATE_PLUGIN_MODE', 'MCMATE_NOTES_DIR', 'MCMATE_PLUGIN_CHANNELS', 'MCMATE_EVENT_HUB_URL', 'MCMATE_EVENT_HUB_KEY_FILE', 'MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR', 'MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR', 'MCMATE_PLUGIN_SESSION_MAX_MIN', 'MCMATE_MCP_NO_CONNECT', 'MCMATE_BOT_NAME', 'FRIENDS', 'MCMATE_PLUGIN_STATE_MS']

interface FakeHub { url: string, posts: Array<{ path: string, body: any }>, push: (e: Record<string, unknown>) => void, answers: Record<string, (body: any) => any>, close: () => Promise<void> }

async function fakeHub (): Promise<FakeHub> {
  const events: Array<Record<string, unknown>> = []
  const waiters = new Set<() => void>()
  const posts: Array<{ path: string, body: any }> = []
  const answers: Record<string, (body: any) => any> = {}
  const server = http.createServer((req, res) => {
    const send = (code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) }
    if (req.headers['x-mcmate-event-key'] !== KEY) return send(401, { ok: false })
    const url = new URL(req.url ?? '/', 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/events') {
      const after = Number(url.searchParams.get('after') ?? 0)
      const answer = () => send(200, { events: events.filter((e) => (e.id as number) > after), last: events.length })
      if (events.some((e) => (e.id as number) > after)) return answer()
      const done = () => { clearTimeout(t); waiters.delete(done); answer() }
      const t = setTimeout(done, Math.min(500, Number(url.searchParams.get('waitMs') ?? 0)))
      waiters.add(done)
      return
    }
    if (req.method === 'GET') {
      const fn = answers[`GET ${url.pathname}`]
      return fn ? send(200, fn({})) : send(404, { ok: false })
    }
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {}
      posts.push({ path: url.pathname, body })
      if (url.pathname === '/event') {
        events.push({ id: events.length + 1, at: Date.now(), source: body.source, user: body.user ?? 'system', text: body.text, verifiedFriend: false, kind: body.kind, priority: body.priority, origin: body.origin })
        for (const w of [...waiters]) w()
        return send(202, { ok: true, id: String(events.length) })
      }
      const fn = answers[`POST ${url.pathname}`]
      return fn ? send(200, fn(body)) : send(404, { ok: false })
    })
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  const port = (server.address() as { port: number }).port
  return {
    url: `http://127.0.0.1:${port}`,
    posts,
    answers,
    push: (e) => { events.push({ id: events.length + 1, at: Date.now(), verifiedFriend: false, ...e }); for (const w of [...waiters]) w() },
    close: () => new Promise((r) => { for (const w of [...waiters]) w(); server.closeAllConnections(); server.close(() => r()) })
  }
}

async function start (env: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-g18-'))
  for (const key of [...PLUGIN_KEYS, 'MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'FORBIDDEN_ACCOUNTS']) delete process.env[key]
  Object.assign(process.env, {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'PluginProbe', MINECRAFT_VERSION: '26.3',
    SERVER_PROFILE: 'local', AGENT_DB: path.join(dir, 'agent.sqlite'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off',
    MCP_TOOL_CONNECT_WAIT_MS: '0', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0',
    MCMATE_MCP_NO_CONNECT: '1', MCMATE_PLUGIN_MODE: '1'
  }, env)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const running = await runMcpServer({ transport: serverTransport, installSignalHandlers: false, fastMode: true, fileLog: false })
  const client = new Client({ name: 'g18-test', version: '1.0.0' })
  await client.connect(clientTransport)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args })
    return { isError: r.isError === true, body: r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? '{}') }
  }
  return {
    dir, client, call, running,
    close: async () => {
      await client.close().catch(() => undefined)
      await running.shutdown()
      for (const key of PLUGIN_KEYS) delete process.env[key]
    }
  }
}

const keyFile = (): string => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'g18-key-')), 'key')
  fs.writeFileSync(f, KEY)
  return f
}
const until = async (fn: () => boolean, ms = 3_000): Promise<boolean> => {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) { if (fn()) return true; await new Promise((r) => setTimeout(r, 25)) }
  return fn()
}

test('reflex reports: English one-liner without coordinates; emergencies wake (next), routine is context (later)', () => {
  const t = describeReflex({ type: 'escape_water', reason: 'air 3 at 120, 40, -300', ok: true, code: 'OK' })
  assert.match(t, /^Reflex: swam up for air \(air 3 at\s*\): ok\./)
  assert.doesNotMatch(t, /-300/)
  assert.equal(reflexPriority({ type: 'eat', reason: 'food 6', ok: true, code: 'OK', priority: 40 }), 'later')
  assert.equal(reflexPriority({ type: 'escape_hazard', reason: 'in lava', ok: true, code: 'OK', priority: 99 }), 'next')
  assert.equal(reflexPriority({ type: 'defend', reason: 'zombie', ok: true, code: 'OK', priority: 70 }), 'next')
  assert.equal(reflexPriority({ type: 'eat', reason: 'x', ok: false, code: 'NO_FOOD' }), 'next')
  assert.match(describeReflex({ type: 'eat', reason: '', ok: false, code: 'NO_FOOD' }), /ate food: failed NO_FOOD/)
})

test('SessionStats: tools, actions, refusals, idle loop tools, events, advisor cost', () => {
  let t = 1_000
  const s = new SessionStats(() => t)
  t = 2_000; s.tool('wait_for_events', false, false)
  assert.equal(s.lastBusyAt, 1_000, 'idle loop tools do not count as busy')
  t = 3_000; s.tool('run_skill', true, false)
  t = 4_000; s.tool('run_skill', true, true)
  s.event({ kind: 'death', text: 'Died at 10, 64, 20', at: 5_000, source: 'game' })
  s.event({ kind: 'reflex', text: 'Reflex: ate food', at: 6_000, source: 'system' })
  s.advisor(0.01); s.advisor(null)
  const snap = s.snapshot(61_000) as any
  assert.deepEqual([snap.toolCalls, snap.actions, snap.refused, snap.deaths, snap.reflexes], [3, 1, 1, 1, 1])
  assert.deepEqual(snap.advisor, { calls: 2, usd: 0.01, costUnknown: 1 })
  assert.equal(s.lastActionAt, 3_000)
  assert.doesNotMatch(JSON.stringify(snap.important), /64/)
})

test('plugin mode + hub: ask_advisor, say_to_friends, plugin_status budgets, reflex event, state report, idle nudge, session summary', async () => {
  const hub = await fakeHub()
  let advisorCalls = 0
  hub.answers['POST /advisor'] = (b) => {
    advisorCalls++
    if (advisorCalls > 1) return { ok: false, code: 'ADVISOR_BUDGET', message: 'Hourly advisor budget (1 calls) used up.', retryAfterSec: 3500 }
    assert.equal(b.question, 'build a small house')
    assert.equal(b.from, 'Alice')
    assert.equal(b.state?.position, undefined, 'no coordinates to the advisor')
    return { ok: true, plan: { hedef: 'small house', adimlar: [{ beceri: 'resource.harvest_connected_tree', parametre: { count: 16 }, basari: '16 logs' }], birakma: ['night'] }, text: '[plan] ...', model: 'fake-advisor', usd: 0.004, usage: { callsThisHour: 1, budgetPerHour: 1 } }
  }
  hub.answers['POST /say'] = (b) => (b.replyTo === 7 ? { ok: true, channel: 'text', replyTo: 7 } : { ok: false, code: 'BRIDGE_OFF', message: 'No channel bridge is running: no channel ready' })
  hub.answers['GET /status'] = () => ({ ok: true, advisor: { callsThisHour: 1, budgetPerHour: 1, usdThisHour: 0.004, maxUsdPerHour: 0.5 }, says: { thisHour: 1, perHour: 120 }, bridge: { state: 'skipped', reason: 'no channel ready' }, nudge: { enabled: true, sent: 0 } })
  hub.answers['POST /session-end'] = () => ({ ok: true, file: 'sessions/x-plugin.md' })
  hub.answers['POST /state'] = () => ({ ok: true })
  const notes = fs.mkdtempSync(path.join(os.tmpdir(), 'g18-notes-'))
  const mcp = await start({ MCMATE_EVENT_HUB_URL: hub.url, MCMATE_EVENT_HUB_KEY_FILE: keyFile(), MCMATE_PLUGIN_STATE_MS: '150', MCMATE_NOTES_DIR: notes, FRIENDS: 'Alice' })
  try {
    const names = (await mcp.client.listTools()).tools.map((t) => t.name)
    for (const n of ['ask_advisor', 'say_to_friends']) assert.ok(names.includes(n), n)

    // Advisor through the hub: plan as skill steps; then the hub's budget code comes back as an error.
    const a = await mcp.call('ask_advisor', { question: 'build a small house', from: 'Alice' })
    assert.equal(a.isError, false)
    assert.equal(a.body.goal, 'small house')
    assert.deepEqual(a.body.steps[0], { skill: 'resource.harvest_connected_tree', params: { count: 16 }, success: '16 logs' })
    assert.equal(a.body.usd, 0.004)
    const over = await mcp.call('ask_advisor', { question: 'again' })
    assert.equal(over.isError, true)
    assert.equal(over.body.code, 'ADVISOR_BUDGET')
    assert.equal(over.body.retryAfterSec, 3500)

    // Channel reply: routed with reply_to; without a bridge a clear code.
    const said = await mcp.call('say_to_friends', { text: 'On my way!', reply_to: 7 })
    assert.equal(said.body.ok, true)
    assert.deepEqual(hub.posts.find((p) => p.path === '/say')?.body.replyTo, 7)
    const off = await mcp.call('say_to_friends', { text: 'hello' })
    assert.equal(off.body.code, 'BRIDGE_OFF')

    // State report for the idle nudge: queue, stop state, budget block, busy times; no position.
    assert.ok(await until(() => hub.posts.some((p) => p.path === '/state')))
    const st = hub.posts.filter((p) => p.path === '/state').at(-1)!.body.state
    assert.equal(st.connected, false)
    assert.equal(st.stopped, null)
    assert.equal(st.actionBlock, null)
    assert.equal(typeof st.queuePending, 'number')
    assert.equal(typeof st.lastBusyAt, 'number')

    // Reflex decision -> queue event (and forwarded to the hub for the harness plugin).
    reportReflex({ type: 'escape_hazard', reason: 'in lava', ok: true, code: 'OK', priority: 99 })
    // Hub idle nudge -> queue, keeps kind/priority, is not forwarded back to the hub.
    hub.push({ source: 'system', user: 'system', text: 'Idle: nobody needs you (nudge #1).', kind: 'idle_nudge', priority: 'next' })
    const w = await mcp.call('wait_for_events', { timeout_ms: 2_000 })
    let events = w.body.events as any[]
    if (!events.some((e) => e.kind === 'idle_nudge')) events = events.concat((await mcp.call('wait_for_events', { timeout_ms: 2_000 })).body.events)
    const reflex = events.find((e) => e.kind === 'reflex')
    assert.ok(reflex, JSON.stringify(events))
    assert.equal(reflex.priority, 'next')
    assert.match(reflex.text, /escaped a hazard/)
    const nudge = events.find((e) => e.kind === 'idle_nudge')
    assert.ok(nudge)
    assert.equal(nudge.source, 'system')
    assert.equal(nudge.data.hubEventId > 0, true)
    assert.ok(await until(() => hub.posts.some((p) => p.path === '/event' && /escaped a hazard/.test(p.body.text))))
    assert.equal(hub.posts.filter((p) => p.path === '/event' && /nudge #1/.test(p.body.text)).length, 0, 'no echo')

    // plugin_status: hourly budgets incl. the hub's advisor use, session counters, bridge reason.
    const ps = (await mcp.call('plugin_status')).body
    assert.equal(ps.budget.advisor.callsThisHour, 1)
    assert.equal(ps.budget.advisor.maxUsdPerHour, 0.5)
    assert.equal(typeof ps.budget.actions.thisHour, 'number')
    assert.equal(ps.session.advisor.calls, 1)
    assert.equal(ps.session.channelReplies, 1)
    assert.equal(ps.session.reflexes, 1)
    assert.equal(ps.session.nudges, 1)
    assert.equal(ps.bridge.reason, 'no channel ready')

    // stop_playing ends the session: one summary request with the counters; shutdown does not repeat it.
    await mcp.call('stop_playing', { reason: 'user asked' })
    const ends = hub.posts.filter((p) => p.path === '/session-end')
    assert.equal(ends.length, 1)
    assert.equal(ends[0]!.body.reason, 'stop_playing')
    assert.equal(ends[0]!.body.stats.advisor.calls, 1)
    assert.ok(ends[0]!.body.stats.toolCalls >= 5)
  } finally {
    await mcp.close()
    await hub.close()
  }
  assert.equal(hub.posts.filter((p) => p.path === '/session-end').length, 1)
})

test('plugin mode without a reachable hub: ADVISOR_NO_HUB / BRIDGE_OFF, and the session line goes to the notes', async () => {
  const notes = fs.mkdtempSync(path.join(os.tmpdir(), 'g18-notes2-'))
  const mcp = await start({ MCMATE_NOTES_DIR: notes, MCMATE_EVENT_HUB_URL: 'http://127.0.0.1:9', MCMATE_EVENT_HUB_KEY_FILE: keyFile(), MCMATE_PLUGIN_STATE_MS: '0' })
  try {
    const a = await mcp.call('ask_advisor', { question: 'plan' })
    assert.equal(a.body.code, 'ADVISOR_NO_HUB')
    assert.equal((await mcp.call('say_to_friends', { text: 'x' })).body.code, 'BRIDGE_OFF')
    assert.equal((await mcp.call('plugin_status')).body.budget.advisor.available, false)
  } finally { await mcp.close() }
  assert.match(fs.readFileSync(path.join(notes, 'sessions.md'), 'utf8'), /Session ended \(shutdown\): .* tool calls/)
})
