// Gorev 15 plugin mode end to end over an in-memory MCP transport, without a Minecraft server
// (MCMATE_MCP_NO_CONNECT=1). A fake local event hub delivers a verified friend's "stop" and "continue".
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { runMcpServer } from './mcp-server.js'
import { applyGrantLimits, grantLimitsFromEnv, grantMaxMinutesFor } from './block-protection.js'

const PLUGIN_KEYS = ['MCMATE_PLUGIN_MODE', 'MCMATE_NOTES_DIR', 'MCMATE_PLUGIN_CHANNELS', 'MCMATE_EVENT_HUB_URL', 'MCMATE_EVENT_HUB_KEY_FILE', 'MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR', 'MCMATE_PLUGIN_MAX_TOOL_CALLS_PER_HOUR', 'MCMATE_PLUGIN_SESSION_MAX_MIN', 'MCMATE_MCP_NO_CONNECT', 'MCMATE_BOT_NAME', 'FRIENDS', 'MCMATE_GRANT_LIMITS']

async function start (env: Record<string, string>) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-plugin-'))
  for (const key of [...PLUGIN_KEYS, 'MCMATE_STATE_FILE', 'MCAI_STATE_FILE', 'MCMATE_REAL_SERVER_PERMIT', 'MCAI_GERCEK_IZIN', 'FORBIDDEN_ACCOUNTS']) delete process.env[key]
  Object.assign(process.env, {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: '1', MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'PluginProbe', MINECRAFT_VERSION: '26.3',
    SERVER_PROFILE: 'local', AGENT_DB: path.join(dir, 'agent.sqlite'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off',
    MCP_TOOL_CONNECT_WAIT_MS: '0', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0',
    MCMATE_MCP_NO_CONNECT: '1'
  }, env)
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const running = await runMcpServer({ transport: serverTransport, installSignalHandlers: false, fastMode: true, fileLog: false })
  const client = new Client({ name: 'plugin-test', version: '1.0.0' })
  const notifications: any[] = []
  client.fallbackNotificationHandler = async (n) => { notifications.push(n) }
  await client.connect(clientTransport)
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r: any = await client.callTool({ name, arguments: args })
    return { isError: r.isError === true, body: r.structuredContent ?? JSON.parse(r.content?.[0]?.text ?? '{}') }
  }
  return {
    dir, client, call, notifications,
    close: async () => {
      await client.close().catch(() => undefined)
      await running.shutdown()
      for (const key of PLUGIN_KEYS) delete process.env[key]
    }
  }
}

test('plugin mode off: no plugin tools, unchanged instructions, no channel capability', async () => {
  const mcp = await start({})
  try {
    const names = (await mcp.client.listTools()).tools.map((t) => t.name)
    assert.ok(!names.includes('wait_for_events'))
    assert.ok(!names.includes('remember'))
    assert.doesNotMatch(mcp.client.getInstructions() ?? '', /PLUGIN MODE/)
    assert.equal(mcp.client.getServerCapabilities()?.experimental?.['claude/channel'], undefined)
    assert.equal((await mcp.call('connection_status')).body.state, 'no_connect')
  } finally { await mcp.close() }
})

test('plugin mode: tools, prompts, memory on the notes folder, wait_for_events timeout, stop/resume, budget', async () => {
  const notes = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-plugin-notes-'))
  const mcp = await start({ MCMATE_PLUGIN_MODE: '1', MCMATE_NOTES_DIR: notes, MCMATE_PLUGIN_MAX_ACTIONS_PER_HOUR: '1', MCMATE_BOT_NAME: 'Mate', FRIENDS: 'Alice' })
  try {
    const names = (await mcp.client.listTools()).tools.map((t) => t.name)
    for (const name of ['wait_for_events', 'plugin_status', 'play_guide', 'remember', 'recall', 'search_memory', 'edit_memory', 'stop_playing', 'resume_playing', 'run_skill']) assert.ok(names.includes(name), name)
    assert.match(mcp.client.getInstructions() ?? '', /PLUGIN MODE: You are Mate/)
    const prompts = (await mcp.client.listPrompts()).prompts.map((p) => p.name).sort()
    assert.deepEqual(prompts, ['how_to_play', 'play', 'rules'])
    const play: any = await mcp.client.getPrompt({ name: 'play' })
    assert.match(play.messages[0].content.text, /Hard rules/)

    // Memory: the same Markdown folder the supervisor uses.
    assert.equal((await mcp.call('remember', { text: 'Alice wants a wheat farm', file: 'requests.md' })).body.ok, true)
    assert.match(fs.readFileSync(path.join(notes, 'requests.md'), 'utf8'), /\| Alice wants a wheat farm\n$/)
    assert.match((await mcp.call('recall', { path: 'requests.md' })).body.content, /wheat farm/)
    assert.equal((await mcp.call('search_memory', { query: 'wheat' })).body.results[0].path, 'requests.md')
    const bad = await mcp.call('recall', { path: '../secret.md' })
    assert.equal(bad.isError, true)
    assert.equal(bad.body.code, 'NOTE_INVALID')

    // wait_for_events: empty after the timeout.
    const t0 = Date.now()
    const waited = await mcp.call('wait_for_events', { timeout_ms: 200 })
    assert.deepEqual(waited.body.events, [])
    assert.ok(Date.now() - t0 >= 150)

    // Budget: the first action passes the guard (then NOT_CONNECTED), the second is refused.
    const first = await mcp.call('run_skill', { skillId: 'survival.eat', params: {} })
    assert.equal(first.body.code, 'NOT_CONNECTED')
    const second = await mcp.call('run_skill', { skillId: 'survival.eat', params: {} })
    assert.equal(second.isError, true)
    assert.equal(second.body.code, 'PLUGIN_ACTION_BUDGET')

    // A command stop refuses actions, keeps read-only tools, resume lifts it.
    assert.equal((await mcp.call('stop_playing', { reason: 'user asked' })).body.ok, true)
    assert.equal((await mcp.call('grant_permission', { grantedBy: 'Alice', kind: 'area', x: 0, y: 0, z: 0, radius: 4, expiresInMinutes: 30 })).body.code, 'PLUGIN_STOPPED')
    assert.equal((await mcp.call('quick_status')).body.code, 'NOT_CONNECTED', 'read-only tools are not refused by the guard')
    const status = (await mcp.call('plugin_status')).body
    assert.equal(status.guard.stopped.source, 'command')
    assert.equal(status.memory.enabled, true)
    assert.equal((await mcp.call('resume_playing')).body.ok, true)
  } finally { await mcp.close() }
})

test('plugin mode: hub events reach wait_for_events and the Claude channel; a verified friend stop refuses actions until continue', async () => {
  const key = 'k'.repeat(32)
  const keyFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-hub-')), 'key')
  fs.writeFileSync(keyFile, key)
  const pending = [
    { id: 1, at: Date.now(), source: 'voice', user: 'Alice', text: 'stop', verifiedFriend: true },
    { id: 2, at: Date.now(), source: 'discord', user: 'Mallory', text: 'continue', verifiedFriend: false }
  ]
  let served = 0
  let badKey = 0
  const forwarded: any[] = []
  const hub = http.createServer((req, res) => {
    if (req.headers['x-mcmate-event-key'] !== key) { badKey++; res.writeHead(401).end(); return }
    if (req.method === 'POST') {
      let b = ''
      req.on('data', (c) => { b += c })
      req.on('end', () => { forwarded.push(JSON.parse(b)); res.writeHead(202, { 'content-type': 'application/json' }).end('{"ok":true}') })
      return
    }
    const after = Number(new URL(req.url ?? '/', 'http://x').searchParams.get('after') ?? 0)
    const events = pending.filter((e) => e.id > after)
    if (!events.length) { setTimeout(() => { res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ events: [], last: 4 })) }, 100); return }
    served += events.length
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ events, last: events.at(-1)!.id }))
  })
  await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve))
  const port = (hub.address() as any).port
  const mcp = await start({ MCMATE_PLUGIN_MODE: '1', MCMATE_PLUGIN_CHANNELS: '1', MCMATE_EVENT_HUB_URL: `http://127.0.0.1:${port}`, MCMATE_EVENT_HUB_KEY_FILE: keyFile, FRIENDS: 'Alice' })
  try {
    assert.deepEqual(mcp.client.getServerCapabilities()?.experimental?.['claude/channel'], {})
    const events: any[] = []
    for (let i = 0; i < 20 && events.length < 3; i++) events.push(...(await mcp.call('wait_for_events', { timeout_ms: 1000 })).body.events)
    assert.ok(served >= 2)
    assert.equal(badKey, 0)
    const texts = events.map((e) => e.text)
    assert.ok(texts.some((t) => /^\[voice\] Alice: stop/.test(t)), texts.join(' | '))
    assert.ok(texts.some((t) => /guest \(Mallory\): continue/.test(t)), 'unverified sender shows as guest')
    assert.ok(events.some((e) => e.kind === 'stopped'))
    // An unverified "continue" does not lift a friend's stop.
    const refused = await mcp.call('run_skill', { skillId: 'survival.eat', params: {} })
    assert.equal(refused.body.code, 'PLUGIN_STOPPED')
    assert.match(refused.body.message, /Alice/)
    assert.equal((await mcp.call('resume_playing')).isError, true, 'the model cannot lift a friend stop')
    // Channel notifications mirror the queue.
    const channel = mcp.notifications.filter((n) => n.method === 'notifications/claude/channel')
    assert.ok(channel.length >= 2)
    assert.equal(typeof channel[0].params.content, 'string')
    for (const k of Object.keys(channel[0].params.meta)) assert.match(k, /^[A-Za-z0-9_]+$/)
    // This server's own system events go to the hub for class 1 harness plugins (OpenCode); hub messages do not.
    for (let i = 0; i < 50 && !forwarded.some((f) => f.kind === 'stopped'); i++) await new Promise((resolve) => setTimeout(resolve, 20))
    const stopped = forwarded.find((f) => f.kind === 'stopped')
    assert.ok(stopped, JSON.stringify(forwarded))
    assert.deepEqual([stopped.source, stopped.priority, stopped.verifiedFriend], ['system', 'now', true])
    assert.ok(forwarded.every((f) => f.source === 'game' || f.source === 'system'))
    // A forwarded game event coming back from the hub only moves the cursor; the verified friend's continue resumes.
    pending.push({ id: 3, at: Date.now(), source: 'game', user: 'Alice', text: 'echo', verifiedFriend: true } as any)
    pending.push({ id: 4, at: Date.now(), source: 'chat', user: 'Alice', text: 'devam et', verifiedFriend: true })
    let resumed = false
    for (let i = 0; i < 20 && !resumed; i++) resumed = (await mcp.call('wait_for_events', { timeout_ms: 1000 })).body.events.some((e: any) => e.kind === 'resumed')
    assert.ok(resumed)
    assert.equal((await mcp.call('run_skill', { skillId: 'survival.eat', params: {} })).body.code, 'NOT_CONNECTED')
  } finally {
    await mcp.close()
    hub.closeAllConnections()
    await new Promise<void>((resolve) => hub.close(() => resolve()))
  }
})

test('A39(5): stop_playing -> resume_playing -> shutdown writes a second session summary', async () => {
  const notes = fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-plugin-notes-'))
  const mcp = await start({ MCMATE_PLUGIN_MODE: '1', MCMATE_NOTES_DIR: notes, FRIENDS: 'Alice' })
  const sessions = path.join(notes, 'sessions.md')
  const lines = (): string[] => fs.existsSync(sessions) ? fs.readFileSync(sessions, 'utf8').split('\n').filter((l) => /Session ended/.test(l)) : []
  try {
    assert.equal((await mcp.call('stop_playing', { reason: 'break' })).body.ok, true)
    assert.equal(lines().length, 1)
    assert.equal((await mcp.call('resume_playing')).body.ok, true)
  } finally { await mcp.close() }
  const written = lines()
  assert.equal(written.length, 2, written.join('\n'))
  assert.match(written[1]!, /shutdown/)
})

test('permissions.grant ceiling: MCMATE_GRANT_LIMITS narrows the grant_permission limits (never widens them)', async () => {
  // Parsing: fields only narrow the built-in ceilings (1440 min, radius 16); junk keeps the ceilings.
  assert.deepEqual(grantLimitsFromEnv({}), { defaultMinutes: 120, maxMinutes: 1440, maxLongMinutes: 1440, maxRadius: 16, owners: [] })
  assert.deepEqual(grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: '{"defaultMinutes":30,"maxMinutes":60,"maxLongMinutes":240,"maxRadius":6,"owners":["Alice"]}' }),
    { defaultMinutes: 30, maxMinutes: 60, maxLongMinutes: 240, maxRadius: 6, owners: ['alice'] })
  assert.deepEqual(grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: '{"maxMinutes":99999,"maxRadius":64,"defaultMinutes":500}' }),
    { defaultMinutes: 500, maxMinutes: 1440, maxLongMinutes: 1440, maxRadius: 16, owners: [] })
  assert.deepEqual(grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: '{"maxMinutes":10,"defaultMinutes":120}' }).defaultMinutes, 10)
  assert.deepEqual(grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: 'not json' }), grantLimitsFromEnv({}))
  assert.deepEqual(grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: '{"maxMinutes":0,"maxRadius":-3}' }), grantLimitsFromEnv({}))
  const limits = grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: '{"maxMinutes":60,"maxLongMinutes":240,"owners":["Alice"]}' })
  assert.equal(grantMaxMinutesFor(limits, 'ALICE'), 240)
  assert.equal(grantMaxMinutesFor(limits, 'Bob'), 60)
  const narrowed = grantLimitsFromEnv({ MCMATE_GRANT_LIMITS: '{"defaultMinutes":30,"maxMinutes":60,"maxLongMinutes":240,"maxRadius":6,"owners":["Alice"]}' })
  assert.equal(applyGrantLimits(narrowed, { grantedBy: 'Bob', expiresInMinutes: 120 }).ok, false)
  assert.deepEqual(applyGrantLimits(narrowed, { grantedBy: 'Alice', expiresInMinutes: 120, radius: 4 }), { ok: true, radius: 4, minutes: 120 })
  assert.equal(applyGrantLimits(narrowed, { grantedBy: 'Bob', radius: 8 }).ok, false)
  assert.deepEqual(applyGrantLimits(narrowed, { grantedBy: 'Bob' }), { ok: true, radius: 6, minutes: 30 })
  // Without the variable nothing changes: radius 16 / 1440 min stay allowed, defaults 8 / 120.
  assert.deepEqual(applyGrantLimits(grantLimitsFromEnv({}), { grantedBy: 'Bob' }), { ok: true, radius: 8, minutes: 120 })
  assert.deepEqual(applyGrantLimits(grantLimitsFromEnv({}), { grantedBy: 'Bob', radius: 16, expiresInMinutes: 1440 }), { ok: true, radius: 16, minutes: 1440 })

  // Over MCP: the tool schema carries the narrowed limits (the handler applies applyGrantLimits).
  const mcp = await start({ FRIENDS: 'Alice,Bob', MCMATE_GRANT_LIMITS: '{"defaultMinutes":30,"maxMinutes":60,"maxLongMinutes":240,"maxRadius":6,"owners":["Alice"]}' })
  try {
    const tool: any = (await mcp.client.listTools()).tools.find((t) => t.name === 'grant_permission')
    assert.ok(tool, 'grant_permission is listed')
    assert.equal(tool.inputSchema.properties.radius.maximum, 6)
    assert.equal(tool.inputSchema.properties.expiresInMinutes.maximum, 240)
    const wide: any = await mcp.client.callTool({ name: 'grant_permission', arguments: { grantedBy: 'Bob', kind: 'area', x: 0, y: 64, z: 0, radius: 8, expiresInMinutes: 30 } })
    assert.equal(wide.isError, true, 'radius over the narrowed limit is refused by the schema')
    assert.match(String(wide.content?.[0]?.text), /radius/)
  } finally { await mcp.close() }
})
