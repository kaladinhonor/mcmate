// Görev 20 (W2): process management, event hub, plugin service and platform fixes. Each test reproduces one finding
// from the independent reviews (ids in the test names). Fake process tables and loopback-only hubs; nothing real is
// started or killed, no network beyond 127.0.0.1.
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter, getEventListeners } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import * as RT from '../mcmate/runtime.mjs'
const { makeRecord, readProcesses, recordProcess, stopOwned } = RT
const defaultStopGraceMs = (env) => RT.defaultStopGraceMs(env)
import { bridgePlan, servicePlan as pluginServicePlan, serviceStart, serviceStop, HUB_RECORD, VOICE_RECORD } from '../mcmate/plugin-service.mjs'
import { servicePlan, applyPlan } from '../mcmate/service.mjs'
import * as HUB from '../mcmate/event-hub.mjs'
const { KEY_HEADER, SERVICE_NAME, createEventHub, verifySender } = HUB
const chatPersonFor = (...a) => HUB.chatPersonFor(...a)
const runHubProcess = (...a) => HUB.runHubProcess(...a)
import { createCompanion } from '../mcmate/plugin-companion.mjs'
import { gatherStatus } from '../mcmate/status.mjs'
import { followFile } from '../mcmate/logs.mjs'
import { createPlatform } from '../platform.mjs'
import { buildPlugins } from '../plugin-build.mjs'
import { main } from '../cli.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..', '..')
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'mcmate-w2-'))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

/** Fake process table { pid: { name, cmd, alive } } with a kill log. */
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

const json = (body, ok = true) => ({ ok, status: ok ? 200 : 500, json: async () => body })

// ---------------------------------------------------------------- A11 + C16 (1): stop re-check is real

test('A11/C16(1): stopOwned does not kill a PID that was reused by another program while waiting', async () => {
  const root = tmp()
  const script = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
  recordProcess(root, 'supervisor', makeRecord({ pid: 4242, execPath: '/usr/bin/node', script, port: 47811 }))
  const table = { 4242: { name: 'node', cmd: `node ${script}`, alive: true } }
  const procs = fakeProcs(table)
  let healthy = true
  const fetchImpl = async (url) => {
    if (url.endsWith('/health')) { if (!healthy) throw new Error('refused'); return json({ pid: 4242 }) }
    // /shutdown: the supervisor exits, the OS hands its PID to a browser process
    healthy = false
    table[4242] = { name: 'chrome', cmd: 'chrome --type=renderer', alive: true }
    return json({})
  }
  const res = await stopOwned({ root, procs, fetchImpl, graceMs: 50, pollMs: 5 })
  assert.deepEqual(procs.killed, [], 'killTree must not run on a foreign process')
  assert.equal(res[0].result, 'notOurs')
  assert.equal(readProcesses(root).supervisor, undefined)
})

// ---------------------------------------------------------------- C17: stop waits for the supervisor's safe exit

test('C17: stopOwned default grace covers the safe exit budget (>=150 s); MCMATE_STOP_GRACE_SEC restores 20 s', async () => {
  assert.ok(defaultStopGraceMs({}) >= 150_000)
  assert.equal(defaultStopGraceMs({ MCMATE_STOP_GRACE_SEC: '20' }), 20_000)
  for (const [env, expectKill] of [[{}, false], [{ MCMATE_STOP_GRACE_SEC: '20' }, true]]) {
    const root = tmp()
    const script = path.join(root, 'sup.js')
    recordProcess(root, 'supervisor', makeRecord({ pid: 77, execPath: 'node', script, port: 47811 }))
    const table = { 77: { name: 'node', cmd: `node ${script}`, alive: true } }
    const procs = fakeProcs(table)
    let clock = 0
    // the supervisor's safe exit (combat tag) takes 60 s, then it exits
    const sleepImpl = async (ms) => { clock += ms; if (clock >= 60_000) table[77].alive = false }
    const fetchImpl = async (url) => (url.endsWith('/health') ? json({ pid: 77 }) : json({}))
    const res = await stopOwned({ root, procs, fetchImpl, env, now: () => clock, sleep: sleepImpl, pollMs: 1000 })
    assert.equal(procs.killed.length > 0, expectKill, JSON.stringify({ env, res }))
    assert.equal(res[0].result, expectKill ? 'killed' : 'stopped')
  }
})

// ---------------------------------------------------------------- C16 (2): plugin service stop re-checks before kill

test('C16(2): plugin service stop does not kill a hub PID that was reused while waiting', async () => {
  const root = tmp()
  recordProcess(root, HUB_RECORD, makeRecord({ pid: 5151, execPath: 'node', script: path.join(ROOT, 'tools', 'mcmate', 'event-hub.mjs'), port: 47811 }))
  const table = { 5151: { name: 'node', cmd: 'node event-hub.mjs', alive: true } }
  const procs = fakeProcs(table)
  let healthy = true
  const io = {
    procs, graceMs: 30, pollMs: 5,
    fetch: async (url) => {
      if (url.endsWith('/health')) { if (!healthy) throw new Error('refused'); return json({ service: SERVICE_NAME, pid: 5151 }) }
      healthy = false
      table[5151] = { name: 'chrome', cmd: 'chrome --type=gpu', alive: true }
      return json({})
    },
  }
  const out = await serviceStop({ root, config: {}, io })
  assert.deepEqual(procs.killed, [])
  assert.equal(out[0].result, 'notOurs')
})

// ---------------------------------------------------------------- A20 / A17 (2): OS service plans

test('A20(1): the OS service runs `start --detach` on every platform (systemd oneshot does not hang)', () => {
  for (const platform of ['win32', 'linux', 'darwin']) {
    const p = servicePlan({ action: 'install', platform, root: platform === 'win32' ? 'C:\\mcmate' : '/opt/mcmate', node: 'node', home: '/home/u' })
    const text = p.files.map((f) => f.content).join('\n')
    assert.match(text, /start(<\/string>\s*<string>| )--detach/, platform)
  }
})

test('A20(2): macOS plan creates the launchd log directory', () => {
  const p = servicePlan({ action: 'install', platform: 'darwin', root: '/opt/mcmate', node: 'node', home: '/Users/u' })
  assert.ok((p.dirs ?? []).includes('/opt/mcmate/.runtime/service'))
  const made = []
  const fsImpl = { mkdirSync: (d) => made.push(d.replace(/\\/g, '/')), writeFileSync: () => {}, rmSync: () => {} }
  applyPlan(p, { run: () => {}, fsImpl })
  assert.ok(made.includes('/opt/mcmate/.runtime/service'), made.join(','))
})

test('A17(2): % in the install path is escaped for cmd and systemd; newlines are refused', () => {
  const w = servicePlan({ action: 'install', platform: 'win32', root: 'C:\\a%PATH%b', node: 'C:\\node\\node.exe', home: 'C:\\Us' + 'ers\\u' })
  assert.match(w.files[0].content, /cd \/d "C:\\a%%PATH%%b"/)
  assert.doesNotMatch(w.files[0].content.replace(/%%/g, ''), /%PATH%/)
  const l = servicePlan({ action: 'install', platform: 'linux', root: '/opt/a%hb', node: '/usr/bin/node', home: '/home/u' })
  assert.match(l.files[0].content, /WorkingDirectory=\/opt\/a%%hb/)
  assert.throws(() => servicePlan({ action: 'install', platform: 'linux', root: '/opt/a\nExecStartPre=/bin/x', node: 'node', home: '/h' }))
  assert.throws(() => servicePlan({ action: 'install', platform: 'win32', root: 'C:\\a"&calc', node: 'node', home: 'C:\\h' }))
})

// ---------------------------------------------------------------- A19: prototype keys

async function hubOn(people = [], opts = {}) {
  const hub = createEventHub({ port: 0, people, ...opts })
  const { url } = await hub.listen()
  const post = async (body) => {
    const r = await fetch(`${url}/event`, { method: 'POST', headers: { 'content-type': 'application/json', [KEY_HEADER]: hub.key }, body: JSON.stringify(body) })
    return { status: r.status, body: await r.json() }
  }
  const get = async (p) => (await fetch(`${url}${p}`, { headers: { [KEY_HEADER]: hub.key } })).json()
  return { hub, url, post, get }
}

test('A19: hub refuses prototype names as event source; companion ignores prototype kinds', async (t) => {
  const h = await hubOn()
  t.after(() => h.hub.close())
  for (const source of ['toString', '__proto__', 'constructor', 'hasOwnProperty']) {
    assert.equal((await h.post({ source, text: 'x' })).status, 400, source)
  }
  assert.equal(h.hub.events().length, 0)
  const said = []
  const c = createCompanion({ say: async (m) => { said.push(m); return { ok: true } }, bridgeState: () => ({ state: 'started' }), push: () => ({}), events: () => [], notesDir: tmp(), now: () => 1e9 })
  for (const kind of ['constructor', 'toString', '__proto__']) assert.equal(await c.notify({ source: 'system', kind, text: 'x' }), false, kind)
  assert.deepEqual(said, [])
})

// ---------------------------------------------------------------- C12: hub identity rule = supervisor rule

test('C12: hub verifies web:panel as the owner and legacy discord:<id>, like the supervisor', async () => {
  const people = [{ minecraftName: 'OwnerMc', role: 'owner', discordId: '1234567890' + '12345678' }, { minecraftName: 'Guesty', role: 'guest', identities: { telegram: 'g' } }]
  const panel = verifySender({ source: 'chat', channel: 'web', userRef: 'web:panel', text: 'stop' }, people)
  assert.deepEqual([panel.verifiedFriend, panel.role, panel.user], [true, 'owner', 'OwnerMc'])
  const legacy = verifySender({ source: 'chat', channel: 'discord', userRef: 'discord:1234567890' + '12345678', text: 'hi' }, people)
  assert.equal(legacy.verifiedFriend, true)
  // someone claims a web identity: the panel fallback is off
  const claimed = [...people, { minecraftName: 'Friend', role: 'friend', identities: { web: 'f1' } }]
  assert.equal(verifySender({ source: 'chat', channel: 'web', userRef: 'web:panel', text: 'x' }, claimed).verifiedFriend, false)
  // prototype names never match
  assert.equal(chatPersonFor([{ minecraftName: 'A', role: 'friend', identities: {} }], 'constructor:x'), undefined)
})

test('C12: hub and supervisor chat identity resolvers agree (contract)', async (t) => {
  const supDist = [path.join(ROOT, 'supervisor', 'dist', 'event-queue.js'), path.join(ROOT, 'packages', 'supervisor', 'dist', 'event-queue.js')].find((f) => fs.existsSync(f))
  if (!supDist) {
    if (process.env.MCMATE_TEST_REQUIRE_BUILD === '1') assert.fail('supervisor is not built (MCMATE_TEST_REQUIRE_BUILD=1): run npm run build')
    return t.skip('supervisor not built')
  }
  const sup = await import(pathToFileURL(supDist).href)
  const peoples = [
    [{ minecraftName: 'O', role: 'owner' }],
    [{ minecraftName: 'O', role: 'owner' }, { minecraftName: 'F', role: 'friend', identities: { web: 'w1', telegram: '42' }, discordId: '111111111111111111' }],
    [{ minecraftName: 'G', role: 'guest', identities: { web: 'panel' } }, { minecraftName: 'O', role: 'owner' }],
    [{ minecraftName: 'T', role: 'trusted', identities: { telegram: '7' } }],
  ]
  const refs = ['web:panel', 'web:w1', 'telegram:42', 'telegram:7', 'discord:111111111111111111', 'discord:2', 'x', ':a', 'web:', 'constructor:a', '__proto__:x']
  for (const people of peoples) for (const ref of refs) {
    assert.equal(chatPersonFor(people, ref)?.minecraftName, sup.chatPersonFor(people, ref)?.minecraftName, `${JSON.stringify(people)} ${ref}`)
  }
})

test('C12: the hub answers whether a chat sender was verified (panel can report an unverified stop honestly)', async (t) => {
  const h = await hubOn([{ minecraftName: 'Friend', role: 'friend', identities: { web: 'f1' } }])
  t.after(() => h.hub.close())
  const r = await h.post({ source: 'chat', channel: 'web', userRef: 'web:panel', text: 'stop' })
  assert.equal(r.status, 202)
  assert.equal(r.body.verifiedFriend, false)
})

// ---------------------------------------------------------------- C15 / A21 (2): hub epoch

test('C15: hub reports a per-start epoch on /health and /events', async (t) => {
  const a = await hubOn(), b = await hubOn()
  t.after(() => { a.hub.close(); b.hub.close() })
  const ha = await (await fetch(`${a.url}/health`)).json()
  const ea = await a.get('/events?after=0')
  assert.ok(typeof ha.epoch === 'string' && ha.epoch.length >= 8)
  assert.equal(ea.epoch, ha.epoch)
  assert.notEqual((await b.get('/events?after=0')).epoch, ha.epoch)
})

async function buildOpencode() {
  const dir = tmp()
  buildPlugins({ outDir: dir, harnesses: ['opencode'], launcher: 'local' })
  return import(pathToFileURL(path.join(dir, 'opencode', 'index.js')).href)
}

test('C15: OpenCode poller reads a restarted hub from the start (no lost "stop")', async (t) => {
  const mod = await buildOpencode()
  const keyDir = tmp()
  let current = await hubOn()
  const hubs = [current]
  t.after(() => { for (const h of hubs) h.hub.close() })
  const keyFile = path.join(keyDir, 'key')
  fs.writeFileSync(keyFile, current.hub.key)
  for (let i = 1; i <= 8; i++) current.hub.push({ source: 'chat', user: 'F', text: `old ${i}`, verifiedFriend: true })
  const got = []
  // the plugin always talks to one URL; this fetch forwards to whichever hub runs now
  const fetchImpl = (url, opts) => fetch(String(url).replace(/^http:\/\/127\.0\.0\.1:\d+/, current.url), opts)
  const stop = mod.pollHub({ url: 'http://127.0.0.1:1', keyFile, onEvent: (e) => got.push(e.text), fetchImpl, waitMs: 100, retryMs: 20 })
  t.after(stop)
  const until = async (fn) => { const end = Date.now() + 4000; while (Date.now() < end) { if (fn()) return; await sleep(20) } }
  await until(() => got.length === 8)
  assert.equal(got.length, 8)
  // hub restarts: new process, counter from 1, two commands arrive before the poller is back
  const next = await hubOn()
  hubs.push(next)
  fs.writeFileSync(keyFile, next.hub.key)
  next.hub.push({ source: 'chat', user: 'F', text: 'dur', verifiedFriend: true })
  next.hub.push({ source: 'chat', user: 'F', text: 'gel', verifiedFriend: true })
  current = next
  await until(() => got.includes('dur') && got.includes('gel'))
  assert.ok(got.includes('dur'), got.join(','))
  assert.ok(got.includes('gel'), got.join(','))
})

// ---------------------------------------------------------------- A39 (4): OpenCode busy lock after a failed prompt

test('A39(4): a failed prompt does not keep the session busy; queued events go out on the next try', async () => {
  const mod = await buildOpencode()
  const prompts = []
  let fail = true
  const api = {
    findSession: async () => 's1', createSession: async () => 's1',
    prompt: async (id, text) => { prompts.push(text); if (fail) { fail = false; throw new Error('network') } },
    context: async () => {}, interrupt: async () => {},
  }
  const w = mod.createWaker({ api, debounceMs: 1, log: () => {} })
  w.onEvent({ id: 1, source: 'chat', user: 'F', text: 'first', verifiedFriend: true })
  await w.flush()
  assert.equal(prompts.length, 1)
  w.onEvent({ id: 2, source: 'chat', user: 'F', text: 'second', verifiedFriend: true })
  await w.flush()
  assert.equal(prompts.length, 2, 'second event delivered at once, not after maxBusyMs')
  assert.match(prompts[1], /first/, 'the failed batch is retried')
  assert.match(prompts[1], /second/)
})

// ---------------------------------------------------------------- A39 (3): plugin build

test('A39(3a): $-patterns in plugin commands are copied literally into the OpenCode index', async () => {
  const dir = tmp()
  const { harnessFiles, readSource } = await import('../plugin-build.mjs')
  const read = (root) => { const s = readSource(root); s.source.commands = [{ name: 'x', description: 'd', prompt: "cost $& and $' and $$" }]; return s }
  const files = harnessFiles('opencode', { launcher: 'local', read })
  assert.ok(files['index.js'].includes("cost $& and $' and $$"))
  void dir
})

test('A39(3b): local hook command carries the custom config path', async () => {
  const { launchSpec, readSource } = await import('../plugin-build.mjs')
  const { source } = readSource()
  const spec = launchSpec(source, { launcher: 'local', root: '/opt/m', execPath: 'node', configFile: '/etc/mcmate/config.json' })
  const i = spec.service.args.indexOf('--config')
  assert.ok(i > 0 && spec.service.args[i + 1] === '/etc/mcmate/config.json', spec.service.args.join(' '))
})

test('A39(3c): OpenCode starts the local service without a shell (paths with spaces work)', async () => {
  const mod = await buildOpencode()
  const s = mod.serviceSpawn({ command: 'node', args: ['C:\\sp ace\\tools\\cli.mjs', 'plugin'], env: {} }, 'win32')
  assert.equal(s.options.shell, false)
  assert.deepEqual(s.args, ['C:\\sp ace\\tools\\cli.mjs', 'plugin'])
  const n = mod.serviceSpawn({ command: 'npx', args: ['-y', 'pkg name'], env: {} }, 'win32')
  assert.equal(n.options.shell, true)
  assert.ok(n.args.includes('"pkg name"'))
})

// ---------------------------------------------------------------- A21 (1) / C34: plugin service start

function serviceRoot({ webBridge = true } = {}) {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'ses', 'src'), { recursive: true })
  fs.mkdirSync(path.join(root, 'ses', 'node_modules', 'discord.js'), { recursive: true })
  fs.writeFileSync(path.join(root, 'ses', 'src', 'bridge.js'), '')
  return { root, config: webBridge ? { channels: { web: { enabled: true } } } : {} }
}

test('A21(1)a/C34: a hub that is not ready in time is killed, not left running unrecorded', async () => {
  const { root, config } = serviceRoot()
  const alive = new Set(), killed = []
  let pid = 1000
  const io = {
    execPath: process.execPath, env: {}, now: () => new Date(), waitMs: 100, pollMs: 10,
    spawn: () => { const p = ++pid; alive.add(p); return { pid: p, unref() {} } },
    procs: { isAlive: (p) => alive.has(p), listProcesses: async () => [], processInfo: () => null, sameImage: () => true, killTree: async (p) => { killed.push(p); alive.delete(p); return true } },
    fetch: async () => { throw new Error('ECONNREFUSED') },
  }
  const r = await serviceStart({ root, config, io })
  assert.equal(r.status, 'failed')
  assert.deepEqual(killed, [1001])
  assert.deepEqual(readProcesses(root), {})
})

test('A21(1): a healthy hub without a record is reported as running (no second hub)', async () => {
  const { root, config } = serviceRoot()
  let spawned = 0
  const io = {
    execPath: process.execPath, env: {}, now: () => new Date(), waitMs: 100, pollMs: 10,
    spawn: () => { spawned++; return { pid: 9, unref() {} } },
    procs: fakeProcs({}),
    fetch: async () => json({ service: SERVICE_NAME, pid: 4444 }),
  }
  const r = await serviceStart({ root, config, io })
  assert.equal(r.status, 'running')
  assert.equal(spawned, 0)
})

test('A21(1)b: two concurrent starts leave one recorded, listening hub', async () => {
  const { root, config } = serviceRoot({ webBridge: false })
  const alive = new Set()
  let pid = 3000, listening = null
  const io = {
    execPath: process.execPath, env: {}, now: () => new Date(), waitMs: 1500, pollMs: 10, bridgeWaitMs: 0,
    spawn: (cmd, args) => {
      const p = ++pid; alive.add(p)
      if (/event-hub/.test(args[0])) setTimeout(() => { if (listening === null) listening = p; else alive.delete(p) }, 40)
      return { pid: p, unref() {} }
    },
    procs: { isAlive: (p) => alive.has(p), listProcesses: async () => [...alive].map((p) => ({ pid: p, cmd: `node ${path.join(ROOT, 'tools', 'mcmate', 'event-hub.mjs')}` })), processInfo: (p) => (alive.has(p) ? { name: path.basename(process.execPath) } : null), sameImage: (a, b) => a.toLowerCase() === b.toLowerCase(), killTree: async (p) => { alive.delete(p); return true } },
    fetch: async () => { if (listening === null) throw new Error('refused'); return json({ service: SERVICE_NAME, pid: listening }) },
  }
  const [a, b] = await Promise.all([serviceStart({ root, config, io }), serviceStart({ root, config, io })])
  assert.deepEqual([a.status, b.status].sort(), ['running', 'started'])
  assert.equal(readProcesses(root)[HUB_RECORD]?.pid, listening)
})

test('A21(1)c/C34: a bridge that exits at once is reported as failed, not started', async () => {
  const { root, config } = serviceRoot()
  const alive = new Set()
  let pid = 2000, hubPid
  const io = {
    execPath: process.execPath, env: {}, now: () => new Date(), waitMs: 500, pollMs: 10, bridgeWaitMs: 60,
    spawn: (cmd, args) => { const p = ++pid; if (/event-hub/.test(args[0])) { alive.add(p); hubPid = p } return { pid: p, unref() {} } },
    procs: { isAlive: (p) => alive.has(p), listProcesses: async () => [], processInfo: () => null, sameImage: () => true, killTree: async () => true },
    fetch: async (url) => { if (url.includes(':47812/')) throw new Error('refused'); if (!hubPid) throw new Error('refused'); return json({ service: SERVICE_NAME, pid: hubPid }) },
  }
  const r = await serviceStart({ root, config, io })
  assert.equal(r.status, 'started')
  assert.equal(r.bridge.state, 'failed')
  assert.equal(readProcesses(root)[VOICE_RECORD], undefined)
  const state = JSON.parse(fs.readFileSync(path.join(root, '.runtime', 'plugin-bridge.json'), 'utf8'))
  assert.equal(state.state, 'failed')
})

test('A21(1)d: hub process removes its key file on SIGTERM/SIGINT too', async () => {
  const dir = tmp()
  const keyFile = path.join(dir, 'key')
  const signals = new EventEmitter()
  let exited = null
  const done = new Promise((resolve) => {
    runHubProcess(['--port', '0', '--key-file', keyFile], { signals, exit: (c) => { exited = c; resolve() }, stderr: () => {} })
  })
  const end = Date.now() + 3000
  while (!fs.existsSync(keyFile) && Date.now() < end) await sleep(10)
  assert.ok(fs.existsSync(keyFile), 'key written after listen')
  signals.emit('SIGTERM')
  await done
  assert.equal(exited, 0)
  assert.equal(fs.existsSync(keyFile), false)
})

test('A21(1)e: status does not report the event hub as the supervisor', async () => {
  const root = tmp()
  const s = await gatherStatus({ root, configFile: path.join(root, 'none.json'), procs: fakeProcs({}), fetchImpl: async () => json({ ok: true, service: SERVICE_NAME, pid: 1, events: 3 }) })
  assert.equal(s.supervisor.up, false)
  assert.equal(s.eventHub?.up, true)
})

// ---------------------------------------------------------------- C07: hoisted dependencies, bridge env

test('C07: bridge dependencies hoisted to the root node_modules are accepted; bridge env carries MCMATE_ROOT/CONFIG', () => {
  const root = tmp()
  fs.mkdirSync(path.join(root, 'packages', 'voice', 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'voice', 'src', 'bridge.js'), '')
  fs.mkdirSync(path.join(root, 'node_modules', 'discord.js'), { recursive: true })
  const config = { channels: { web: { enabled: true } } }
  const bp = bridgePlan({ root, config, env: {} })
  assert.equal(bp.start, true, bp.reason)
  const cfg = path.join(root, 'config.json')
  const plan = pluginServicePlan({ root, configFile: cfg, config, env: {} })
  assert.equal(plan.voice.env.MCMATE_ROOT, root)
  assert.equal(plan.voice.env.MCMATE_CONFIG, cfg)
  // nothing installed anywhere: still refused
  const bare = tmp()
  fs.mkdirSync(path.join(bare, 'ses', 'src'), { recursive: true })
  fs.writeFileSync(path.join(bare, 'ses', 'src', 'bridge.js'), '')
  assert.equal(bridgePlan({ root: bare, config, env: {} }).start, false)
})

// ---------------------------------------------------------------- C06: standalone start also starts the bridge

test('C06: `mcmate start --detach` (open-source layout) also starts the channel bridge', async () => {
  const root = tmp()
  const sup = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
  fs.mkdirSync(path.dirname(sup), { recursive: true })
  fs.writeFileSync(sup, '')
  fs.mkdirSync(path.join(root, 'packages', 'voice', 'src'), { recursive: true })
  fs.writeFileSync(path.join(root, 'packages', 'voice', 'src', 'bridge.js'), '')
  fs.mkdirSync(path.join(root, 'node_modules', 'discord.js'), { recursive: true })
  const cfg = path.join(root, 'config.json')
  fs.writeFileSync(cfg, JSON.stringify({ channels: { web: { enabled: true } } }))
  const spawns = []
  let pid = 600
  const alive = new Set()
  const out = []
  const code = await main(['--root', root, '--config', cfg, 'start', '--detach', '--force'], {
    env: { MCMATE_LANG: 'en' }, out: (s) => out.push(s), err: (s) => out.push(s), interactive: false, delegates: null,
    spawn: (cmd, args, opts) => { const p = ++pid; alive.add(p); spawns.push({ cmd, args, env: opts?.env }); return { pid: p, unref() {}, on() {} } },
    fetch: async (url) => { if (url.includes(':47812/')) return json({ ok: true, pid: 602 }); return json({ pid: 601 }) },
    procs: { isAlive: (p) => alive.has(p), listProcesses: async () => [], processInfo: () => null, sameImage: () => true, killTree: async () => true },
    portCheck: async () => true, pollMs: 5, now: () => new Date('2026-12-17T10:00:00Z'),
  })
  assert.equal(code, 0, out.join('\n'))
  const bridge = spawns.find((s) => /bridge\.js$/.test(String(s.args[0])))
  assert.ok(bridge, `bridge not spawned: ${JSON.stringify(spawns.map((s) => s.args[0]))}`)
  assert.equal(bridge.env.MCMATE_ROOT, root)
  assert.ok(readProcesses(root)[VOICE_RECORD], 'bridge recorded so `mcmate stop` stops it')
})

// ---------------------------------------------------------------- A17 (1): PowerShell notify quoting

test('A17(1): typographic quotes cannot close the PowerShell string in notify', () => {
  const calls = []
  const P = createPlatform({ platform: 'win32', env: {}, spawn: (f, a, o) => { calls.push(a); return { on() {}, unref() {} } }, which: () => null, warn: () => {} })
  P.notify('t', 'x\u2019; Write-Output INJECTED; \u2018')
  const ps = calls[0][5]
  assert.doesNotMatch(ps, /[\u2018-\u201B]/)
  assert.doesNotMatch(ps, /'x'; Write-Output/)
})

// ---------------------------------------------------------------- A45 (2): followFile listener leak

test('A45(2): followFile does not pile up abort listeners', async () => {
  const dir = tmp()
  const file = path.join(dir, 'a.log')
  fs.writeFileSync(file, '')
  const ac = new AbortController()
  const p = followFile(file, { onLine: () => {}, signal: ac.signal, intervalMs: 2 })
  await sleep(120)
  const n = getEventListeners(ac.signal, 'abort').length
  ac.abort()
  await p
  assert.ok(n <= 1, `listeners: ${n}`)
})
