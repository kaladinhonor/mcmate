// Release fix 26, wave 2 (class 8b / S3 / C34 / class 8a): who ends the background processes.
//   8b   the channel bridge is told which process it serves (supervisor pid file) by `mcmate start` and by the
//        plugin service; a bridge that is reused follows the new owner
//   S3   the plugin event hub exits when no consumer has polled for MCMATE_HUB_IDLE_EXIT_MIN minutes (fake clock)
//   C34  `mcmate status` asks the recorded bridge instead of trusting the process table
//   8a   `mcmate mcp` asks the server to stop through its stdin; a hard kill only after the grace period
// Fake process tables, fake children and fake clocks; the hub listens on 127.0.0.1 only. No network.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { spawn as realSpawn } from 'node:child_process'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { main } from '../cli.mjs'
import { makeRecord, readProcesses, recordProcess } from '../mcmate/runtime.mjs'
import { BRIDGE_OWNER_FILE_NAME, HUB_RECORD, VOICE_BRIDGE_PORT, VOICE_RECORD, bridgeOwnerFileFor, bridgePlan, serviceStart, servicePlan, startBridge, voiceBridgeCandidates } from '../mcmate/plugin-service.mjs'
import { HUB_IDLE_EXIT_DEFAULT_MIN, KEY_HEADER, SERVICE_NAME, createEventHub, hubIdleExitMs, runHubProcess, watchHubIdle } from '../mcmate/event-hub.mjs'
import { formatStatus, gatherStatus } from '../mcmate/status.mjs'
import { MCP_STOP_GRACE_DEFAULT_MS, mcpStopGraceMs, runMcp } from '../mcmate/mcp-launch.mjs'
import { createI18n } from '../i18n.mjs'

const realFetch = globalThis.fetch
globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const tmp = (p = 'mcmate-g26-owner-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const json = (body) => ({ ok: true, status: 200, json: async () => body })
const waitFor = async (fn, ms = 3000) => { const t0 = Date.now(); while (!(await fn())) { if (Date.now() - t0 > ms) throw new Error('waitFor timed out'); await sleep(5) } }
const NOW = () => new Date('2026-12-18T10:00:00Z')

function fakeProcs(table) {
  const killed = []
  return {
    killed,
    isAlive: (pid) => Boolean(table[pid]?.alive),
    processInfo: (pid) => (table[pid]?.alive ? { pid, name: table[pid].name } : null),
    sameImage: (a, e) => String(a).toLowerCase() === String(e).toLowerCase(),
    listProcesses: async () => Object.entries(table).filter(([, p]) => p.alive).map(([pid, p]) => ({ pid: Number(pid), cmd: p.cmd })),
    killTree: async (pid) => { killed.push(pid); if (table[pid]) table[pid].alive = false; return true },
  }
}

/** Open-source layout in a temp folder: supervisor entry, bridge script with hoisted deps, the web channel on. */
function install() {
  const root = tmp()
  const sup = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
  fs.mkdirSync(path.dirname(sup), { recursive: true })
  fs.writeFileSync(sup, '')
  const script = path.join(root, 'packages', 'voice', 'src', 'bridge.js')
  fs.mkdirSync(path.dirname(script), { recursive: true })
  fs.writeFileSync(script, '')
  fs.mkdirSync(path.join(root, 'node_modules', 'discord.js'), { recursive: true })
  const cfg = path.join(root, 'config.json')
  const config = { channels: { web: { enabled: true } } }
  fs.writeFileSync(cfg, JSON.stringify(config))
  return { root, sup, script, cfg, config }
}

const ownerFile = (root) => path.join(root, '.runtime', BRIDGE_OWNER_FILE_NAME)
const readOwner = (root) => { try { return Number(fs.readFileSync(ownerFile(root), 'utf8').trim()) } catch { return null } }

/** io for startBridge / serviceStart with a recording fake spawn. Bridge pid 501, hub pid 600. */
function serviceIo({ table = {}, env = {}, health = {} } = {}) {
  const spawns = []
  const spawn = (cmd, args, opts) => {
    const isBridge = /bridge\.js$/.test(String(args[0]))
    const pid = isBridge ? 501 : 600
    spawns.push({ script: String(args[0]), env: opts?.env ?? null, pid })
    table[pid] = { name: 'node', cmd: `node ${args.join(' ')}`, alive: true }
    return { pid, unref() {} }
  }
  const fetchImpl = async (url) => {
    const port = Number(new URL(String(url)).port)
    const h = typeof health[port] === 'function' ? health[port]() : health[port]
    if (!h) throw new Error('refused')
    return json(h)
  }
  return { io: { spawn, procs: fakeProcs(table), fetch: fetchImpl, now: NOW, execPath: 'node', env, pollMs: 2, bridgeWaitMs: 30, waitMs: 300 }, spawns, table }
}

// ---------------------------------------------------------------- class 8b: the bridge knows its owner

test('8b: startBridge records the owner pid and tells the bridge to watch it; the flag restores the old start', async () => {
  const { root, cfg, config } = install()
  const plan = servicePlan({ root, configFile: cfg, config, execPath: 'node', env: {} })
  assert.equal(plan.bridgeOwnerFile, bridgeOwnerFileFor(plan.bridgeStateFile))
  assert.equal(plan.bridgeOwnerFile, ownerFile(root), 'next to the bridge state file, under the install root')
  const a = serviceIo({ health: { [VOICE_BRIDGE_PORT]: { ok: true, pid: 501 } } })
  const r = await startBridge({ root, plan, io: a.io, ownerPid: 4242 })
  assert.equal(r.voice, 'started')
  assert.equal(readOwner(root), 4242)
  assert.equal(a.spawns[0].env.MCMATE_SUPERVISOR_PID_FILE, ownerFile(root), 'the bridge is started with the pid file to watch')
  // Before the fix (and with the flag) the bridge had no owner: nothing ended it when its supervisor went away.
  const old = install()
  const b = serviceIo({ env: { MCMATE_BRIDGE_OWNER_WATCH: '0' }, health: { [VOICE_BRIDGE_PORT]: { ok: true, pid: 501 } } })
  await startBridge({ root: old.root, plan: servicePlan({ root: old.root, configFile: old.cfg, config: old.config, execPath: 'node', env: {} }), io: b.io, ownerPid: 4242 })
  assert.equal(readOwner(old.root), null, 'no owner file')
  assert.equal(b.spawns[0].env.MCMATE_SUPERVISOR_PID_FILE, undefined)
  // A caller that names no owner (older code path) starts a bridge without a watch, as before.
  const none = install()
  const c = serviceIo({ health: { [VOICE_BRIDGE_PORT]: { ok: true, pid: 501 } } })
  await startBridge({ root: none.root, plan: servicePlan({ root: none.root, configFile: none.cfg, config: none.config, execPath: 'node', env: {} }), io: c.io })
  assert.equal(c.spawns[0].env.MCMATE_SUPERVISOR_PID_FILE, undefined)
})

test('8b: a bridge that is already running is not respawned; the owner file is rewritten so it follows the new supervisor', async () => {
  const { root, cfg, config, script } = install()
  const plan = servicePlan({ root, configFile: cfg, config, execPath: 'node', env: {} })
  const a = serviceIo({ table: { 501: { name: 'node', cmd: `node ${script}`, alive: true } }, health: { [VOICE_BRIDGE_PORT]: { ok: true, pid: 501 } } })
  recordProcess(root, VOICE_RECORD, makeRecord({ pid: 501, execPath: 'node', script, port: VOICE_BRIDGE_PORT, now: NOW() }))
  fs.mkdirSync(path.dirname(ownerFile(root)), { recursive: true })
  fs.writeFileSync(ownerFile(root), '1111\n') // the supervisor of the earlier start, now gone
  const r = await startBridge({ root, plan, io: a.io, ownerPid: 2222 })
  assert.equal(r.voice, 'started')
  assert.equal(r.spawned, undefined)
  assert.equal(a.spawns.length, 0)
  assert.equal(readOwner(root), 2222, 'without this the reused bridge would close itself for the dead pid 1111')
})

test('8b: `mcmate start --detach` names the supervisor it started as the bridge owner', async () => {
  const { root, cfg } = install()
  const table = {}
  const spawns = []
  const spawn = (cmd, args, opts) => {
    const isBridge = /bridge\.js$/.test(String(args[0]))
    const pid = isBridge ? 501 : 500
    spawns.push({ script: String(args[0]), env: opts?.env ?? null, pid })
    table[pid] = { name: 'node', cmd: `node ${args.join(' ')}`, alive: true }
    return { pid, unref() {} }
  }
  const out = []
  const fetchImpl = async (url) => {
    const u = String(url)
    if (u.includes(`:${VOICE_BRIDGE_PORT}/`)) return json({ ok: true, pid: 501 })
    if (u.endsWith('/health')) { if (!table[500]) throw new Error('refused'); return json({ ok: true, pid: 500 }) }
    throw new Error('refused')
  }
  const code = await main(['--root', root, '--config', cfg, 'start', '--force', '--detach'], {
    env: { MCMATE_LANG: 'en' }, out: (s) => out.push(s), err: (s) => out.push(s), interactive: false, delegates: null,
    spawn, fetch: fetchImpl, procs: fakeProcs(table), execPath: 'node', platform: 'linux', signals: new EventEmitter(), pollMs: 5, now: NOW,
  })
  assert.equal(code, 0, out.join(' | '))
  const bridge = spawns.find((s) => /bridge\.js$/.test(s.script))
  assert.ok(bridge, 'the bridge is started')
  assert.equal(readOwner(root), 500, 'the detached supervisor is the owner: when it stops on its own the bridge closes itself')
  assert.equal(bridge.env.MCMATE_SUPERVISOR_PID_FILE, ownerFile(root))
})

test('S3: the plugin service names the event hub as the owner of the bridge it starts', async () => {
  const { root, cfg, config } = install()
  const a = serviceIo({ health: { 47811: () => (a.table[600] ? { ok: true, service: SERVICE_NAME, pid: 600 } : null), [VOICE_BRIDGE_PORT]: () => (a.table[501] ? { ok: true, pid: 501 } : null) } })
  const r = await serviceStart({ root, configFile: cfg, config, io: a.io })
  assert.equal(r.status, 'started')
  assert.equal(r.voice, 'started')
  assert.equal(readProcesses(root)[HUB_RECORD].pid, 600)
  assert.equal(readOwner(root), 600, 'the bridge ends with the hub (idle exit, stop or crash)')
  assert.equal(a.spawns.find((s) => s.pid === 501).env.MCMATE_SUPERVISOR_PID_FILE, ownerFile(root))
})

test('bridge plan: the "not installed" reasons name the paths of this install, not another layout\'s folder', () => {
  const root = tmp()
  const missing = bridgePlan({ root, config: { channels: { web: { enabled: true } } }, env: {}, exists: () => false })
  assert.equal(missing.start, false)
  assert.ok(missing.reason.includes(voiceBridgeCandidates(root)[0]), missing.reason)
  assert.ok(missing.reason.includes(path.join('packages', 'voice', 'src', 'bridge.js')))
  const script = voiceBridgeCandidates(root)[0]
  const noDeps = bridgePlan({ root, config: { channels: { web: { enabled: true } } }, env: {}, exists: (p) => p === script })
  assert.match(noDeps.reason, /dependencies not installed/)
  assert.ok(noDeps.reason.includes(path.join(root, 'packages', 'voice', 'node_modules')), noDeps.reason)
})

// ---------------------------------------------------------------- S3: hub idle exit

test('S3: MCMATE_HUB_IDLE_EXIT_MIN: default 30 min, 0 turns it off, nonsense falls back to the default', () => {
  assert.equal(HUB_IDLE_EXIT_DEFAULT_MIN, 30)
  assert.equal(hubIdleExitMs({}), 30 * 60_000)
  assert.equal(hubIdleExitMs({ MCMATE_HUB_IDLE_EXIT_MIN: '0' }), 0)
  assert.equal(hubIdleExitMs({ MCMATE_HUB_IDLE_EXIT_MIN: '5' }), 5 * 60_000)
  assert.equal(hubIdleExitMs({ MCMATE_HUB_IDLE_EXIT_MIN: '0.5' }), 30_000)
  for (const bad of ['', '  ', 'soon', '-3', 'NaN']) assert.equal(hubIdleExitMs({ MCMATE_HUB_IDLE_EXIT_MIN: bad }), 30 * 60_000, JSON.stringify(bad))
})

test('S3: hub idle time counts from the last /events poll; a pending long poll is activity; other requests are not', async () => {
  let clock = 1_000_000
  const hub = createEventHub({ port: 0, now: () => clock, env: {} })
  const { url } = await hub.listen()
  const get = (p, headers = {}) => realFetch(`${url}${p}`, { headers: { [KEY_HEADER]: hub.key, ...headers } })
  try {
    assert.equal(hub.idleMs(), 0)
    clock += 10 * 60_000
    assert.equal(hub.idleMs(), 10 * 60_000, 'nobody has polled since the hub started')
    // /health, /wakers and a posted event are not a consumer: the bridge alone must not keep the hub alive
    await (await realFetch(`${url}/health`)).json()
    await (await get('/wakers')).json()
    hub.push({ source: 'chat', user: 'x', text: 'hello', verifiedFriend: false })
    assert.equal(hub.idleMs(), 10 * 60_000)
    // an immediate poll (an event is waiting) resets the idle time
    await (await get('/events?after=0&waitMs=0')).json()
    assert.equal(hub.idleMs(), 0)
    clock += 60_000
    assert.equal(hub.idleMs(), 60_000)
    // a long poll that is waiting: the consumer is there, however long it waits
    const ac = new AbortController()
    const pending = realFetch(`${url}/events?after=1&waitMs=50000`, { headers: { [KEY_HEADER]: hub.key }, signal: ac.signal }).catch(() => null)
    await waitFor(() => hub.idleMs() === 0)
    clock += 45 * 60_000
    assert.equal(hub.idleMs(), 0, 'pending poll = not idle')
    ac.abort()
    await pending
    await waitFor(() => { clock += 1; return hub.idleMs() > 0 })
    clock += 31 * 60_000
    assert.ok(hub.idleMs() >= 31 * 60_000, 'the idle time restarts when the consumer goes away')
  } finally { await hub.close() }
})

test('S3: watchHubIdle fires once at the limit; a limit of 0 never fires', () => {
  let idle = 0
  const fired = []
  const timers = { handles: [], setInterval(fn, ms) { const h = { fn, ms, cleared: false }; this.handles.push(h); return h }, clearInterval(h) { h.cleared = true } }
  const w = watchHubIdle({ hub: { idleMs: () => idle }, limitMs: 30 * 60_000, onIdle: (ms) => fired.push(ms), timers })
  assert.equal(timers.handles[0].ms, 30_000, 'checked every 30 s')
  assert.equal(w.check(), false)
  idle = 29 * 60_000 + 59_000
  timers.handles[0].fn()
  assert.deepEqual(fired, [])
  idle = 30 * 60_000
  timers.handles[0].fn()
  assert.deepEqual(fired, [30 * 60_000])
  assert.equal(timers.handles[0].cleared, true)
  timers.handles[0].fn()
  assert.equal(fired.length, 1, 'only once')
  const off = watchHubIdle({ hub: { idleMs: () => 10 ** 9 }, limitMs: 0, onIdle: () => fired.push('off'), timers })
  assert.equal(off.check(), false)
  assert.equal(timers.handles.length, 1, 'no timer at all when the idle exit is off')
  assert.equal(fired.length, 1)
})

/** Starts the real hub process function on a free port with a fake clock and captured timers. */
async function runHub(env) {
  const dir = tmp('mcmate-g26-hub-')
  const keyFile = path.join(dir, '.runtime', 'event-key')
  let clock = 5_000_000
  const exits = []
  const log = []
  const idleTimers = []
  const timers = { setInterval: (fn, ms) => { const h = { fn, ms, cleared: false }; idleTimers.push(h); return h }, clearInterval: (h) => { h.cleared = true } }
  const hub = await runHubProcess(['--port', '0', '--key-file', keyFile], { signals: new EventEmitter(), exit: (c) => exits.push(c), stderr: (s) => log.push(s), env, now: () => clock, timers })
  return { hub, keyFile, exits, log, idleTimers, advance: (ms) => { clock += ms } }
}

test('S3: the hub process shuts itself down after the idle limit (fake clock) and removes its key file', async () => {
  const h = await runHub({})
  try {
    assert.ok(fs.existsSync(h.keyFile))
    assert.equal(h.idleTimers.length, 1)
    h.advance(29 * 60_000)
    h.idleTimers[0].fn()
    assert.deepEqual(h.exits, [], 'not yet')
    h.advance(60_000)
    h.idleTimers[0].fn()
    await waitFor(() => h.exits.length === 1)
    assert.deepEqual(h.exits, [0], 'the same clean exit as POST /shutdown')
    assert.equal(fs.existsSync(h.keyFile), false, 'the key file is removed on this exit path too')
    assert.match(h.log.join(''), /no harness has polled for events for 30 min .*MCMATE_HUB_IDLE_EXIT_MIN/)
  } finally { await h.hub.close() }
})

test('S3 rollback: MCMATE_HUB_IDLE_EXIT_MIN=0 keeps the hub running however long it is idle (the old behaviour)', async () => {
  const h = await runHub({ MCMATE_HUB_IDLE_EXIT_MIN: '0' })
  try {
    assert.equal(h.idleTimers.length, 0, 'no idle watch')
    h.advance(48 * 3_600_000)
    await sleep(20)
    assert.deepEqual(h.exits, [])
    assert.ok(fs.existsSync(h.keyFile))
  } finally { await h.hub.close() }
})

// ---------------------------------------------------------------- C34: mcmate status

test('C34: `mcmate status` shows a recorded bridge that does not answer /health (or a foreign answer) as not healthy', async () => {
  const { root, cfg, script } = install()
  const table = { 501: { name: 'node', cmd: `node ${script}`, alive: true } }
  recordProcess(root, VOICE_RECORD, makeRecord({ pid: 501, execPath: 'node', script, log: path.join(root, '.runtime', 'logs', 'voice-bridge.log'), port: VOICE_BRIDGE_PORT, now: NOW() }))
  const t = createI18n('en')
  const status = async (bridgeHealth) => gatherStatus({
    root, configFile: cfg, procs: fakeProcs(table),
    fetchImpl: async (url) => { if (String(url).includes(`:${VOICE_BRIDGE_PORT}/`) && bridgeHealth) return json(bridgeHealth); throw new Error('refused') },
  })
  // alive, never answered: before the fix this printed "running"
  const silent = await status(null)
  const p = silent.processes.find((x) => x.name === VOICE_RECORD)
  assert.equal(p.running, true)
  assert.equal(p.healthy, false)
  const line = formatStatus(t, silent).find((l) => l.includes(VOICE_RECORD))
  assert.match(line, /does not answer \/health/)
  assert.match(line, /voice-bridge\.log/, 'the line says where to look')
  // another program answers on the bridge port with its own pid
  assert.equal((await status({ ok: true, pid: 999 })).processes[0].healthy, false)
  // the bridge itself answers
  const up = await status({ ok: true, pid: 501 })
  assert.equal(up.processes[0].healthy, true)
  assert.match(formatStatus(t, up).find((l) => l.includes(VOICE_RECORD)), /running \(pid 501/)
  // an older bridge without a pid in /health is accepted (no regression for a running install)
  assert.equal((await status({ ok: true })).processes[0].healthy, true)
  // the Turkish line exists too
  assert.match(formatStatus(createI18n('tr'), silent).find((l) => l.includes(VOICE_RECORD)), /\/health yanıtı vermiyor/)
})

// ---------------------------------------------------------------- class 8a: mcmate mcp stop path

function fakeMcpChild() {
  const child = new EventEmitter()
  child.pid = 700
  child.stdin = new PassThrough()
  child.kills = []
  child.kill = (sig) => { child.kills.push(sig ?? 'default'); return true }
  child.received = []
  child.stdin.on('data', (c) => child.received.push(String(c)))
  child.stdinEnded = false
  child.stdin.on('end', () => { child.stdinEnded = true })
  return child
}
const PLAN = { command: 'node', args: ['server.js'], cwd: '.', env: {}, warnings: [] }

test('8a: `mcmate mcp` on Windows asks the server to stop by closing its stdin; no hard kill before the grace period', async () => {
  const child = fakeMcpChild()
  const signals = new EventEmitter()
  const stdin = new PassThrough()
  let stdio
  const done = runMcp(PLAN, { spawn: (c, a, o) => { stdio = o.stdio; return child }, signals, stdin, stderr: { write() {} }, platform: 'win32', env: {}, graceMs: 60 })
  assert.deepEqual(stdio, ['pipe', 'inherit', 'inherit'], 'stdout stays the MCP stream; stdin goes through our pipe')
  stdin.write('{"jsonrpc":"2.0"}\n')
  await waitFor(() => child.received.join('').includes('jsonrpc'))
  signals.emit('SIGINT')
  await waitFor(() => child.stdinEnded)
  assert.deepEqual(child.kills, [], 'before the fix child.kill("SIGINT") ran here: on Windows that is TerminateProcess, the server never shut down')
  // the server closes on its own within the grace period: never killed
  child.emit('exit', 0)
  assert.equal(await done, 0)
  await sleep(90)
  assert.deepEqual(child.kills, [])
  assert.equal(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM'), 0)
})

test('8a: a server that ignores the request is killed after the grace period; POSIX also gets the signal at once', async () => {
  const stuck = fakeMcpChild()
  const sigW = new EventEmitter()
  const doneW = runMcp(PLAN, { spawn: () => stuck, signals: sigW, stdin: new PassThrough(), stderr: { write() {} }, platform: 'win32', env: {}, graceMs: 40 })
  sigW.emit('SIGTERM')
  sigW.emit('SIGTERM') // a second signal does not restart the timer or kill early
  assert.deepEqual(stuck.kills, [])
  await waitFor(() => stuck.kills.length === 1)
  assert.deepEqual(stuck.kills, ['default'])
  stuck.emit('exit', null)
  assert.equal(await doneW, 1)

  const posix = fakeMcpChild()
  const sigP = new EventEmitter()
  const doneP = runMcp(PLAN, { spawn: () => posix, signals: sigP, stdin: new PassThrough(), stderr: { write() {} }, platform: 'linux', env: {}, graceMs: 40 })
  sigP.emit('SIGTERM')
  assert.deepEqual(posix.kills, ['SIGTERM'], 'the server handles SIGTERM itself')
  await waitFor(() => posix.stdinEnded)
  await waitFor(() => posix.kills.length === 2)
  assert.equal(posix.kills[1], 'SIGKILL')
  posix.emit('exit', 0)
  assert.equal(await doneP, 0)
})

test('8a rollback: MCMATE_MCP_STDIN_PIPE=0 restores inherited stdin and the immediate child.kill', async () => {
  const child = fakeMcpChild()
  const signals = new EventEmitter()
  let stdio
  const done = runMcp(PLAN, { spawn: (c, a, o) => { stdio = o.stdio; return child }, signals, stdin: new PassThrough(), stderr: { write() {} }, platform: 'win32', env: { MCMATE_MCP_STDIN_PIPE: '0' } })
  assert.equal(stdio, 'inherit')
  signals.emit('SIGINT')
  assert.deepEqual(child.kills, ['SIGINT'], 'the behaviour before the fix')
  child.emit('exit', 0)
  assert.equal(await done, 0)
  assert.equal(mcpStopGraceMs({}), MCP_STOP_GRACE_DEFAULT_MS)
  assert.equal(mcpStopGraceMs({ MCMATE_MCP_STOP_GRACE_SEC: '3' }), 3000)
  assert.equal(mcpStopGraceMs({ MCMATE_MCP_STOP_GRACE_SEC: 'x' }), MCP_STOP_GRACE_DEFAULT_MS)
  assert.equal(mcpStopGraceMs({ MCMATE_MCP_STOP_GRACE_SEC: '' }), MCP_STOP_GRACE_DEFAULT_MS, 'empty is not 0 seconds')
  assert.equal(mcpStopGraceMs({ MCMATE_MCP_STOP_GRACE_SEC: '  ' }), MCP_STOP_GRACE_DEFAULT_MS)
  assert.equal(mcpStopGraceMs({ MCMATE_MCP_STOP_GRACE_SEC: '0' }), 0, 'an explicit 0 still means no wait')
})

test('8a: a real child process sees the end of its stdin when the launcher is asked to stop, and when the launcher\'s own stdin ends', async () => {
  // Launcher half only: the child is a stand-in that ends (code 7) when its stdin closes. Whether the REAL server
  // does that is the next test (the SDK transport does not report the end of stdin; the server watches it itself).
  const script = "process.stdin.on('data',()=>{});process.stdin.on('end',()=>process.exit(7));setTimeout(()=>process.exit(9),20000)"
  const plan = { command: process.execPath, args: ['-e', script], cwd: os.tmpdir(), env: process.env, warnings: [] }
  const signals = new EventEmitter()
  const bySignal = runMcp(plan, { spawn: realSpawn, signals, stdin: new PassThrough(), stderr: { write() {} }, platform: 'win32', env: {}, graceMs: 15_000 })
  await sleep(300)
  signals.emit('SIGINT')
  assert.equal(await bySignal, 7, 'a clean exit of its own, not a kill')
  const stdin = new PassThrough()
  const byEof = runMcp(plan, { spawn: realSpawn, signals: new EventEmitter(), stdin, stderr: { write() {} }, env: {}, graceMs: 15_000 })
  stdin.end()
  assert.equal(await byEof, 7, 'the harness closing the stream still reaches the server')
})

// ---- 8a, server half: the compiled MCP server of this install (either layout), not a stand-in ----
const MCP_SERVER = ['minecraft-agent-mcp', path.join('packages', 'mcp')]
  .map((d) => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', d, 'dist', 'mcp-server.js'))
  .find((f) => fs.existsSync(f))
const MCP_REQUIRED = process.env.MCMATE_TEST_REQUIRE_BUILD === '1'
const noMcpBuild = MCP_SERVER || MCP_REQUIRED ? false : 'compiled MCP server not found (build it, or set MCMATE_TEST_REQUIRE_BUILD=1 to make this a failure)'

/** Runs the real server under runMcp against a loopback listener that accepts and never answers ("in the game"). */
async function realServerUnderLauncher(t, extraEnv) {
  if (!MCP_SERVER) assert.fail('compiled MCP server not found (dist/mcp-server.js); MCMATE_TEST_REQUIRE_BUILD=1 requires it')
  const sockets = new Set()
  const game = net.createServer((s) => { sockets.add(s); s.resume(); s.on('error', () => {}); s.on('close', () => sockets.delete(s)) })
  await new Promise((r) => game.listen(0, '127.0.0.1', r))
  const dir = tmp('mcmate-g26-mcp-real-')
  const env = {}
  for (const k of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'PATHEXT', 'TEMP', 'TMP', 'TMPDIR', 'HOME', 'LANG']) if (process.env[k]) env[k] = process.env[k]
  Object.assign(env, {
    MINECRAFT_HOST: '127.0.0.1', MINECRAFT_PORT: String(game.address().port), MINECRAFT_AUTH: 'offline', MINECRAFT_USERNAME: 'LauncherProbe', MINECRAFT_VERSION: '1.21.4', SERVER_PROFILE: 'local',
    AGENT_DB: path.join(dir, 'agent.sqlite'), MCMATE_STATE_FILE: path.join(dir, 'state.json'), STATUS_PORT: '0', MCMATE_LOG_DIR: 'off', MCP_REFLEX_SUPERVISOR: '0', EVENT_PUSH_URL: '', MCMATE_SAFE_QUIT: '0',
    ...extraEnv,
  })
  const plan = { command: process.execPath, args: [MCP_SERVER, '--fast'], cwd: path.dirname(path.dirname(MCP_SERVER)), env, warnings: [] }
  let child = null
  let err = ''
  // the launcher lets the server inherit stdout/stderr; here they are captured so the protocol stream stays out of the test output
  const spawn = (c, a, o) => { child = realSpawn(c, a, { ...o, stdio: ['pipe', 'pipe', 'pipe'] }); child.stdout.resume(); child.stderr.on('data', (d) => { err += d }); return child }
  const signals = new EventEmitter()
  const stdin = new PassThrough()
  let code
  // platform win32: the launcher's stop is ONLY the end of the server's stdin (no signal is sent to it)
  const done = runMcp(plan, { spawn, signals, stdin, stderr: { write() {} }, platform: 'win32', env: {}, graceMs: 45_000 }).then((c) => { code = c; return c })
  t.after(async () => {
    if (code === undefined) { try { child?.kill() } catch {} ; await done }
    for (const s of sockets) s.destroy()
    await new Promise((r) => game.close(r))
    try { fs.rmSync(dir, { recursive: true, force: true }) } catch {}
  })
  await waitFor(() => /MCP server connected/.test(err) || code !== undefined, 40_000)
  assert.equal(code, undefined, `the server exited while starting: ${err.slice(-300)}`)
  await waitFor(() => sockets.size > 0, 15_000)
  return { signals, stdin, done, err: () => err, code: () => code, child: () => child }
}

test('8a: the REAL MCP server, in the game, ends with code 0 on its own when the launcher is asked to stop (stdin closed, no kill)', { skip: noMcpBuild, timeout: 120_000 }, async (t) => {
  const r = await realServerUnderLauncher(t, {})
  const kills = []
  const kill = r.child().kill.bind(r.child())
  r.child().kill = (sig) => { kills.push(sig ?? 'default'); return kill(sig) }
  r.signals.emit('SIGINT')
  assert.equal(await r.done, 0, 'a clean exit of its own')
  assert.deepEqual(kills, [], 'the launcher never had to kill it (before the server fix: killed after the grace period)')
  assert.match(r.err(), /stdin closed \(the client is gone\): shutting down/)
})

test('8a: the REAL MCP server with MCMATE_MCP_STDIN_EXIT=0 ignores the end of stdin (old behaviour: only the grace kill ends it)', { skip: noMcpBuild, timeout: 120_000 }, async (t) => {
  const r = await realServerUnderLauncher(t, { MCMATE_MCP_STDIN_EXIT: '0' })
  r.signals.emit('SIGINT')
  await sleep(4_000)
  assert.equal(r.code(), undefined, 'still running after its stdin closed')
  assert.doesNotMatch(r.err(), /stdin closed/)
})
