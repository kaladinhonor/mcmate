// Release fix 26 (class 8 + class 5): start/stop life cycle of the processes the CLI owns.
//   Y04/C06  foreground `mcmate start`: exit listeners before the first await, exit code kept, bridge stopped by owner
//   8a       SIGINT/SIGTERM forwarded to the supervisor (PID 1 in a container)
//   8b       the bridge this run started ends with its supervisor
//   C34      a live bridge without a /health answer is not "started"; an answer without a pid is not its answer
//   revive   `plugin service start` with a running hub starts a bridge that is gone
//   C17      `stop` waits for a closing supervisor; the wait is the sum of the configured exit steps
//   class 5  writeEnvSecrets does not overwrite an unreadable .env; `config set` does not write unchecked
//   K8       the Windows ACL step of .env takes the account from the process and is tried with the real icacls
// Fake process tables and fake children only; nothing is started or killed, no network. One test runs the real
// icacls on a file in the temp folder (Windows only).
import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { main } from '../cli.mjs'
import { defaultStopGraceMs, makeRecord, readProcesses, recordProcess, stopOwned } from '../mcmate/runtime.mjs'
import { HUB_RECORD, HUB_SCRIPT, VOICE_BRIDGE_PORT, VOICE_RECORD, bridgeHealthy, bridgePlan, serviceStart, serviceStatus, startBridge, stopBridge } from '../mcmate/plugin-service.mjs'
import { SERVICE_NAME } from '../mcmate/event-hub.mjs'
import { envAclResult, ownerAccounts, restrictToOwner, writeEnvSecrets } from '../mcmate/config-store.mjs'
import { spawnSync } from 'node:child_process'

globalThis.fetch = () => { throw new Error('network is not allowed in tests') }

const tmp = (p = 'mcmate-g26-life-') => fs.mkdtempSync(path.join(os.tmpdir(), p))
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const json = (body) => ({ ok: true, status: 200, json: async () => body })
const waitFor = async (fn, ms = 2000) => { const t0 = Date.now(); while (!fn()) { if (Date.now() - t0 > ms) throw new Error('waitFor timed out'); await sleep(2) } }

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

/** Open-source layout in a temp folder: supervisor entry, bridge script with hoisted deps, the web channel on. */
function install({ bridge = true } = {}) {
  const root = tmp()
  const sup = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
  fs.mkdirSync(path.dirname(sup), { recursive: true })
  fs.writeFileSync(sup, '')
  const script = path.join(root, 'packages', 'voice', 'src', 'bridge.js')
  if (bridge) {
    fs.mkdirSync(path.dirname(script), { recursive: true })
    fs.writeFileSync(script, '')
    fs.mkdirSync(path.join(root, 'node_modules', 'discord.js'), { recursive: true })
  }
  const cfg = path.join(root, 'config.json')
  fs.writeFileSync(cfg, JSON.stringify({ channels: { web: { enabled: true } } }))
  return { root, sup, script, cfg }
}

/**
 * Runs `mcmate start` in the foreground with a fake supervisor child (pid 500) and a fake bridge (pid 501).
 * `bridgeHealth()` is the bridge's /health body (null = no answer).
 */
function startForeground({ root, cfg, env = {}, platform = 'linux', bridgeHealth = () => null, table = {} }) {
  const child = new EventEmitter()
  child.pid = 500
  child.kills = []
  child.kill = (sig) => { child.kills.push(sig); return true }
  const procs = fakeProcs(table)
  const spawns = []
  const spawn = (cmd, args) => {
    spawns.push(String(args[0]))
    if (/bridge\.js$/.test(String(args[0]))) { table[501] = { name: 'node', cmd: `node ${args[0]}`, alive: true }; return { pid: 501, unref() {} } }
    table[500] = { name: 'node', cmd: `node ${args[0]}`, alive: true }
    return child
  }
  const signals = new EventEmitter()
  const out = []
  const fetchImpl = async (url) => {
    if (String(url).includes(`:${VOICE_BRIDGE_PORT}/`)) { const h = bridgeHealth(); if (!h) throw new Error('refused'); return json(h) }
    throw new Error('refused')
  }
  const done = main(['--root', root, '--config', cfg, 'start', '--force'], {
    env: { MCMATE_LANG: 'en', ...env }, out: (s) => out.push(s), err: (s) => out.push(s), interactive: false, delegates: null,
    spawn, fetch: fetchImpl, procs, execPath: 'node', platform, signals, pollMs: 5, now: () => new Date('2026-12-18T10:00:00Z'),
  })
  const exit = (code) => { if (table[500]) table[500].alive = false; child.emit('exit', code) }
  return { done, child, procs, spawns, signals, out, exit, table }
}

// ---------------------------------------------------------------- Y04 + C06: early exit

test('Y04: a supervisor that exits while the bridge is starting keeps its exit code; no record and no bridge stay behind', async () => {
  const { root, cfg } = install()
  const run = startForeground({ root, cfg })
  // The bridge is spawned and never answers /health; the supervisor dies 5 ms later (config, login or port error).
  await waitFor(() => run.spawns.length === 2)
  await sleep(5)
  run.exit(2)
  const code = await Promise.race([run.done, sleep(1200).then(() => 'hung')])
  assert.equal(code, 2, `the supervisor's exit code is the CLI's exit code (${run.out.join(' | ')})`)
  assert.deepEqual(readProcesses(root), {}, 'no supervisor record and no ownerless voiceBridge record')
  assert.deepEqual(run.procs.killed, [501], 'the bridge this run started is stopped, after the identity check')
  assert.equal(run.signals.listenerCount('SIGINT') + run.signals.listenerCount('SIGTERM'), 0, 'signal listeners are removed')
  assert.match(run.out.join('\n'), /exited with code 2/)
})

test('Y04: an exit in the same tick as the spawn is not missed and starts no bridge', async () => {
  const { root, cfg } = install()
  const table = {}
  const child = new EventEmitter()
  child.pid = 500
  const spawns = []
  const spawn = (cmd, args) => { spawns.push(String(args[0])); process.nextTick(() => child.emit('exit', 3)); return child }
  const code = await main(['--root', root, '--config', cfg, 'start', '--force'], {
    env: { MCMATE_LANG: 'en' }, out() {}, err() {}, interactive: false, delegates: null, spawn, procs: fakeProcs(table),
    fetch: async () => { throw new Error('refused') }, signals: new EventEmitter(), pollMs: 5,
  })
  assert.equal(code, 3)
  assert.equal(spawns.length, 1, 'no bridge for a supervisor that is already gone')
  assert.deepEqual(readProcesses(root), {})
})

// ---------------------------------------------------------------- class 8b: the bridge ends with its supervisor

test('8b: when the supervisor stops on its own later, the bridge this run started is stopped too', async () => {
  const { root, cfg } = install()
  const run = startForeground({ root, cfg, bridgeHealth: () => ({ ok: true, pid: 501 }) })
  await waitFor(() => readProcesses(root)[VOICE_RECORD]?.pid === 501 && run.out.some((l) => /bridge started/i.test(l)))
  assert.equal(readProcesses(root).supervisor.pid, 500)
  run.exit(0) // budget stop / "quit the game" / --duration-min
  assert.equal(await run.done, 0)
  assert.deepEqual(run.procs.killed, [501])
  assert.deepEqual(readProcesses(root), {})
  assert.match(run.out.join('\n'), /channel bridge this run started \(pid 501\) was stopped/)
})

test('8b: a bridge that was already running is not this run\'s bridge and is left alone', async () => {
  const { root, cfg, script } = install()
  const table = { 900: { name: 'node', cmd: `node ${script}`, alive: true } }
  recordProcess(root, VOICE_RECORD, makeRecord({ pid: 900, execPath: 'node', script, port: VOICE_BRIDGE_PORT }))
  const run = startForeground({ root, cfg, table })
  await waitFor(() => readProcesses(root).supervisor?.pid === 500)
  await sleep(20)
  run.exit(1)
  assert.equal(await run.done, 1)
  assert.deepEqual(run.spawns.filter((s) => /bridge\.js$/.test(s)), [], 'no second bridge')
  assert.deepEqual(run.procs.killed, [], 'ownership: the earlier bridge is not killed')
  assert.equal(readProcesses(root)[VOICE_RECORD].pid, 900)
})

test('8b: a newer start replaced the bridge record: the other pid is not killed', async () => {
  const { root, script } = install()
  const table = { 902: { name: 'node', cmd: `node ${script}`, alive: true } }
  recordProcess(root, VOICE_RECORD, makeRecord({ pid: 902, execPath: 'node', script, port: VOICE_BRIDGE_PORT }))
  const procs = fakeProcs(table)
  assert.equal(await stopBridge({ root, io: { procs, fetch: async () => { throw new Error('refused') } }, pid: 501 }), null)
  assert.deepEqual(procs.killed, [])
  // A pid that now belongs to another program is not ours either.
  table[902] = { name: 'chrome', cmd: 'chrome --type=renderer', alive: true }
  assert.equal((await stopBridge({ root, io: { procs, fetch: async () => { throw new Error('refused') } }, pid: 902 })).result, 'notOurs')
  assert.deepEqual(procs.killed, [])
})

test('8b rollback: MCMATE_START_KEEP_BRIDGE=1 leaves the bridge running (old behaviour)', async () => {
  const { root, cfg } = install()
  const run = startForeground({ root, cfg, env: { MCMATE_START_KEEP_BRIDGE: '1' }, bridgeHealth: () => ({ ok: true, pid: 501 }) })
  await waitFor(() => readProcesses(root)[VOICE_RECORD]?.pid === 501 && run.out.some((l) => /bridge started/i.test(l)))
  run.exit(0)
  assert.equal(await run.done, 0)
  assert.deepEqual(run.procs.killed, [])
  assert.equal(readProcesses(root)[VOICE_RECORD].pid, 501, 'still recorded, so `mcmate stop` finds it')
  assert.equal(readProcesses(root).supervisor, undefined)
})

// ---------------------------------------------------------------- class 8a: signals

test('8a: SIGTERM and SIGINT are forwarded to the supervisor and the CLI waits for its exit (container PID 1)', async () => {
  const { root, cfg } = install({ bridge: false })
  const run = startForeground({ root, cfg, platform: 'linux' })
  await waitFor(() => run.signals.listenerCount('SIGTERM') === 1 && run.signals.listenerCount('SIGINT') === 1)
  run.signals.emit('SIGTERM')
  run.signals.emit('SIGINT')
  assert.deepEqual(run.child.kills, ['SIGTERM', 'SIGINT'])
  let settled = false
  void run.done.then(() => { settled = true })
  await sleep(30)
  assert.equal(settled, false, 'the CLI stays until the supervisor has finished its clean exit')
  run.exit(0)
  assert.equal(await run.done, 0)
  assert.equal(run.signals.listenerCount('SIGTERM') + run.signals.listenerCount('SIGINT'), 0)
})

test('8a: on Windows the signal is waited out, not turned into a hard kill of the supervisor', async () => {
  const { root, cfg } = install({ bridge: false })
  const run = startForeground({ root, cfg, platform: 'win32' })
  await waitFor(() => run.signals.listenerCount('SIGINT') === 1)
  run.signals.emit('SIGINT')
  assert.deepEqual(run.child.kills, [], 'child.kill() is TerminateProcess on Windows; Ctrl+C reaches the child by itself')
  run.exit(0)
  assert.equal(await run.done, 0)
})

// ---------------------------------------------------------------- C34: bridge health

function bridgeStart({ health, env = {} }) {
  const root = tmp()
  const table = {}
  const procs = fakeProcs(table)
  const script = path.join(root, 'bridge.js')
  const spawn = () => { table[610] = { name: 'node', cmd: `node ${script}`, alive: true }; return { pid: 610, unref() {} } }
  const plan = { bridgeEnvNames: [], bridge: { channels: ['web'], reason: 'channels: web' }, bridgeStateFile: path.join(root, '.runtime', 'plugin-bridge.json'), voice: { command: 'node', args: [script], cwd: root, env: {} } }
  const fetchImpl = async () => { const h = health(); if (!h) throw new Error('refused'); return json(h) }
  const io = { spawn, procs, fetch: fetchImpl, now: () => new Date('2026-12-18T10:00:00Z'), bridgeWaitMs: 40, pollMs: 5, env }
  return { root, procs, io, plan, run: () => startBridge({ root, plan, io }) }
}

test('C34: a live bridge that never answers /health is "starting", not "started"; it stays recorded and status says so', async () => {
  const b = bridgeStart({ health: () => null })
  const r = await b.run()
  assert.equal(r.voice, 'starting')
  assert.equal(r.bridge.state, 'starting')
  assert.match(r.bridge.reason, /no \/health answer/)
  assert.equal(r.spawned, true)
  assert.equal(r.pid, 610)
  assert.equal(readProcesses(b.root)[VOICE_RECORD].pid, 610, 'recorded: `mcmate stop` can stop it')
  assert.deepEqual(b.procs.killed, [], 'a slow bridge is not killed')
  assert.equal(JSON.parse(fs.readFileSync(b.plan.bridgeStateFile, 'utf8')).state, 'starting')
  const st = await serviceStatus({ root: b.root, config: null, io: b.io })
  assert.equal(st.voiceBridge.healthy, false)
  assert.equal(st.bridge.state, 'starting')
})

test('C34: a /health answer from another process on the bridge port does not make the bridge ready', async () => {
  const foreign = bridgeStart({ health: () => ({ ok: true, pid: 4 }) })
  assert.equal((await foreign.run()).voice, 'starting')
  const own = bridgeStart({ health: () => ({ ok: true, pid: 610 }) })
  assert.equal((await own.run()).voice, 'started')
})

test('C34: an answer without a pid is a foreign listener too (the bridge of another install on the port); only the switch accepts it', async () => {
  // Seen in the adversarial check: a bridge that never listened was "started" because an older bridge of another
  // install answered /health on the port without a pid.
  const foreign = bridgeStart({ health: () => ({ voiceConnected: false }) })
  const r = await foreign.run()
  assert.equal(r.voice, 'starting', 'not ready: nobody said it is THIS bridge')
  assert.match(r.bridge.reason, /no \/health answer/)
  const st = await serviceStatus({ root: foreign.root, config: null, io: foreign.io })
  assert.equal(st.voiceBridge.healthy, false)
  assert.equal(st.bridge.state, 'starting')
  // rollback
  const old = bridgeStart({ health: () => ({ voiceConnected: false }), env: { MCMATE_BRIDGE_HEALTH_REQUIRED: '0' } })
  assert.equal((await old.run()).voice, 'started')
  assert.equal((await serviceStatus({ root: old.root, config: null, io: old.io })).voiceBridge.healthy, true)
  // the rule itself
  assert.equal(bridgeHealthy({ pid: 610 }, 610, {}), true)
  assert.equal(bridgeHealthy({ pid: 4 }, 610, { MCMATE_BRIDGE_HEALTH_REQUIRED: '0' }), false, 'another pid is never this bridge')
  assert.equal(bridgeHealthy({}, 610, {}), false)
  assert.equal(bridgeHealthy({ pid: null }, 610, { MCMATE_BRIDGE_HEALTH_REQUIRED: '0' }), true)
  assert.equal(bridgeHealthy(null, 610, {}), false)
})

// ---------------------------------------------------------------- plugin service: hub alive, bridge gone

/** An install whose event hub (pid 700) runs and is recorded; the bridge is spawned as pid 501 when asked. */
function hubRunning({ env = {} } = {}) {
  const { root, cfg, script } = install()
  const table = { 700: { name: 'node', cmd: `node ${HUB_SCRIPT}`, alive: true } }
  const procs = fakeProcs(table)
  const port = 47811
  recordProcess(root, HUB_RECORD, makeRecord({ pid: 700, execPath: 'node', script: HUB_SCRIPT, port }))
  const spawns = []
  const spawn = (cmd, args) => { spawns.push(String(args[0])); table[501] = { name: 'node', cmd: `node ${args[0]}`, alive: true }; return { pid: 501, unref() {} } }
  const fetchImpl = async (url) => {
    if (String(url).includes(`:${VOICE_BRIDGE_PORT}/`)) { if (!table[501]?.alive) throw new Error('refused'); return json({ pid: 501 }) }
    return json({ ok: true, service: SERVICE_NAME, pid: 700, events: 0 })
  }
  const io = { spawn, procs, fetch: fetchImpl, now: () => new Date('2026-12-18T10:00:00Z'), execPath: 'node', env, pollMs: 5, waitMs: 300, bridgeWaitMs: 200 }
  const config = JSON.parse(fs.readFileSync(cfg, 'utf8'))
  return { root, cfg, script, table, procs, spawns, io, config, start: (extra = {}) => serviceStart({ root, configFile: cfg, config, io, ...extra }) }
}

test('plugin service start: the hub runs but its bridge is gone -> the bridge is started again for that hub', async () => {
  const h = hubRunning()
  const r = await h.start()
  assert.equal(r.status, 'running')
  assert.equal(r.pid, 700)
  assert.deepEqual(h.spawns, [h.script], 'only the bridge is spawned, no second hub')
  assert.equal(r.bridgeRestarted, true)
  assert.equal(r.voice, 'started')
  assert.equal(r.bridge.state, 'started')
  assert.equal(readProcesses(h.root)[VOICE_RECORD].pid, 501)
  assert.equal(fs.readFileSync(path.join(h.root, '.runtime', 'bridge-owner.pid'), 'utf8').trim(), '700', 'the bridge follows the running hub')
  // a second start finds the bridge and spawns nothing
  const again = await h.start()
  assert.equal(again.status, 'running')
  assert.equal(again.bridgeRestarted, undefined)
  assert.equal(h.spawns.length, 1)
  // the bridge dies: the next start brings it back
  h.table[501].alive = false
  assert.equal((await h.start()).bridgeRestarted, true)
  assert.equal(h.spawns.length, 2)
})

test('plugin service start: no bridge is revived when it is turned off, not wanted, or with MCMATE_PLUGIN_BRIDGE_REVIVE=0', async () => {
  const off = hubRunning()
  assert.deepEqual(await off.start({ bridge: false }), { status: 'running', port: 47811, pid: 700 })
  assert.deepEqual(off.spawns, [])
  const old = hubRunning({ env: { MCMATE_PLUGIN_BRIDGE_REVIVE: '0' } })
  assert.deepEqual(await old.start(), { status: 'running', port: 47811, pid: 700 }, 'the old answer')
  assert.deepEqual(old.spawns, [])
  const none = hubRunning()
  none.config.channels = {}
  assert.deepEqual(await none.start(), { status: 'running', port: 47811, pid: 700 }, 'no channel ready: nothing to start')
  assert.deepEqual(none.spawns, [])
})

// ---------------------------------------------------------------- bridge plan: Discord token wording

test('bridge plan: the Discord token is looked up like the bridge does (.env name first); the old token file is not named to users', () => {
  const root = tmp()
  const exists = (f) => /bridge\.js$|node_modules/.test(String(f)) // bridge installed, no .env, no old token file
  const id = '1'.repeat(18)
  const config = { channels: { discord: { guildId: id, voiceChannelId: id, textChannelId: id } } }
  const fake = ['not', 'a', 'token'].join('-')
  const none = bridgePlan({ root, config, env: {}, exists })
  assert.equal(none.start, false)
  assert.match(none.reason, /discord: no bot token \(DISCORD_TOKEN is not set; add it to \.env\)/)
  assert.doesNotMatch(none.reason, /gizli/, 'a folder of the private layout is not shown')
  // the default name works without channels.discord.tokenEnv (the bridge reads it the same way)
  assert.equal(bridgePlan({ root, config, env: { DISCORD_TOKEN: fake }, exists }).discord, true)
  // a configured name is the one that is asked for and named
  const named = { channels: { discord: { ...config.channels.discord, tokenEnv: 'MY_BOT_TOKEN' } } }
  assert.match(bridgePlan({ root, config: named, env: { DISCORD_TOKEN: fake }, exists }).reason, /MY_BOT_TOKEN is not set/)
  assert.equal(bridgePlan({ root, config: named, env: { MY_BOT_TOKEN: fake }, exists }).discord, true)
  // the token file of the older private layout still counts when it is there
  const legacy = (f) => exists(f) || String(f).endsWith(path.join('gizli', 'discord.env'))
  assert.equal(bridgePlan({ root, config, env: {}, exists: legacy }).discord, true)
})

test('C34 rollback: MCMATE_BRIDGE_HEALTH_REQUIRED=0 counts a live bridge as started again', async () => {
  const b = bridgeStart({ health: () => null, env: { MCMATE_BRIDGE_HEALTH_REQUIRED: '0' } })
  assert.equal((await b.run()).voice, 'started')
})

// ---------------------------------------------------------------- C17: stop

function closingSupervisor() {
  const root = tmp()
  const script = path.join(root, 'sup.js')
  recordProcess(root, 'supervisor', makeRecord({ pid: 77, execPath: 'node', script, port: 47811 }))
  const table = { 77: { name: 'node', cmd: `node ${script}`, alive: true } }
  return { root, table, procs: fakeProcs(table) }
}

test('C17: a second `stop` does not kill a supervisor that is closing (HTTP already closed); it waits for the exit', async () => {
  const { root, table, procs } = closingSupervisor()
  let clock = 0
  const waits = []
  // The supervisor closed its HTTP server and needs 30 more seconds for the safe exit and the summary.
  const sleepImpl = async (ms) => { clock += ms; if (clock >= 30_000) table[77].alive = false }
  const res = await stopOwned({ root, procs, fetchImpl: async () => { throw new Error('refused') }, env: {}, now: () => clock, sleep: sleepImpl, pollMs: 1000, onWait: (w) => waits.push(w) })
  assert.deepEqual(procs.killed, [], 'no tree kill in the middle of the safe exit')
  assert.equal(res[0].result, 'stopped')
  assert.equal(readProcesses(root).supervisor, undefined)
  assert.deepEqual(waits.map((w) => [w.name, w.pid, w.graceMs]), [['supervisor', 77, 150_000]])
})

test('C17: a supervisor that never exits is still killed after the wait; MCMATE_STOP_WAIT_UNHEALTHY=0 kills at once (old behaviour)', async () => {
  for (const [env, expectedWait] of [[{}, 150_000], [{ MCMATE_STOP_WAIT_UNHEALTHY: '0' }, 0], [{ MCMATE_STOP_GRACE_SEC: '20' }, 20_000]]) {
    const { root, procs } = closingSupervisor()
    let clock = 0
    const res = await stopOwned({ root, procs, fetchImpl: async () => { throw new Error('refused') }, env, now: () => clock, sleep: async (ms) => { clock += ms }, pollMs: 1000 })
    assert.equal(res[0].result, 'killed', JSON.stringify(env))
    assert.deepEqual(procs.killed, [77])
    assert.equal(clock, expectedWait, JSON.stringify(env))
  }
})

test('C17: a supervisor that was still starting gets /shutdown as soon as /health answers', async () => {
  const { root, table, procs } = closingSupervisor()
  let clock = 0
  const posts = []
  const fetchImpl = async (url, opts) => {
    if (opts?.method === 'POST') { posts.push(String(url)); table[77].alive = false; return json({}) }
    if (clock < 4_000) throw new Error('not listening yet')
    return json({ pid: 77 })
  }
  const res = await stopOwned({ root, procs, fetchImpl, env: {}, now: () => clock, sleep: async (ms) => { clock += ms }, pollMs: 1000 })
  assert.deepEqual(posts, ['http://127.0.0.1:47811/shutdown'])
  assert.equal(res[0].result, 'stopped')
  assert.deepEqual(procs.killed, [])
  assert.ok(clock < 10_000, `clean stop long before the grace (${clock} ms)`)
})

test('C17: other records keep the direct stop (only the supervisor has a clean exit to wait for)', async () => {
  const root = tmp()
  const script = path.join(root, 'bridge.js')
  recordProcess(root, VOICE_RECORD, makeRecord({ pid: 88, execPath: 'node', script, port: VOICE_BRIDGE_PORT }))
  const procs = fakeProcs({ 88: { name: 'node', cmd: `node ${script}`, alive: true } })
  let slept = 0
  const res = await stopOwned({ root, procs, fetchImpl: async () => { throw new Error('refused') }, env: {}, sleep: async (ms) => { slept += ms } })
  assert.equal(res[0].result, 'killed')
  assert.equal(slept, 0)
})

test('C17: the stop wait is the sum of the configured exit steps, never below 150 s', () => {
  assert.equal(defaultStopGraceMs({}), 150_000)
  assert.equal(defaultStopGraceMs({}, { hooks: {} }), 150_000)
  // safe exit 60 + 5, summary 40, hook 120 (default), margin 20
  assert.equal(defaultStopGraceMs({}, { hooks: { onSessionEnd: { command: 'sync-notes' } } }), 245_000)
  assert.equal(defaultStopGraceMs({}, { hooks: { onSessionEnd: { command: 'x', timeoutSec: 600 } } }), 725_000)
  assert.equal(defaultStopGraceMs({ MCMATE_SAFE_EXIT_MAX_SEC: '120' }, { hooks: { onSessionEnd: { command: 'x' } } }), 305_000)
  assert.equal(defaultStopGraceMs({ MCMATE_SAFE_EXIT_MAX_SEC: '999' }, { hooks: { onSessionEnd: { command: 'x' } } }), 305_000, 'clamped like the supervisor')
  assert.equal(defaultStopGraceMs({ MCMATE_SAFE_EXIT_MAX_SEC: '0' }, { hooks: { onSessionEnd: { command: 'x', timeoutSec: 3600 } } }), 3_665_000)
  assert.equal(defaultStopGraceMs({ MCMATE_STOP_GRACE_SEC: '20' }, { hooks: { onSessionEnd: { command: 'x' } } }), 20_000, 'the override still wins')
})

test('C17: `mcmate stop` uses the hook time from the settings and says that it is waiting', async () => {
  const root = tmp()
  const script = path.join(root, 'packages', 'supervisor', 'dist', 'index.js')
  fs.writeFileSync(path.join(root, 'config.json'), JSON.stringify({ hooks: { onSessionEnd: { command: 'sync-notes' } } }))
  recordProcess(root, 'supervisor', makeRecord({ pid: 77, execPath: 'node', script, port: 47811 }))
  const table = { 77: { name: 'node', cmd: `node ${script}`, alive: true } }
  const out = []
  const fetchImpl = async (url, opts) => { if (opts?.method === 'POST') { table[77].alive = false; return json({}) } return json({ pid: 77 }) }
  // The process is "alive" for the first check after /shutdown, so the wait line is printed.
  const procs = fakeProcs(table)
  const isAlive = procs.isAlive
  let late = 0
  procs.isAlive = (pid) => isAlive(pid) || (pid === 77 && late++ < 1)
  const code = await main(['--root', root, 'stop'], { env: { MCMATE_LANG: 'en' }, out: (s) => out.push(s), err: (s) => out.push(s), interactive: false, delegates: null, procs, fetch: fetchImpl })
  assert.equal(code, 0, out.join('\n'))
  assert.match(out.join('\n'), /supervisor \(pid 77\): waiting up to 245 s/)
  assert.match(out.join('\n'), /stopped cleanly/)
})

// ---------------------------------------------------------------- class 5: .env and config writes fail closed

test('class 5: writeEnvSecrets does not overwrite a .env it could not read (only a missing file is empty)', () => {
  const dir = tmp()
  const file = path.join(dir, '.env')
  fs.writeFileSync(file, 'STORED_KEY=keep-me\n')
  const real = fs.readFileSync
  fs.readFileSync = (f, ...a) => { if (path.resolve(String(f)) === file) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }); return real(f, ...a) }
  try {
    assert.throws(() => writeEnvSecrets(file, { NEW_KEY: 'v' }, { platform: 'linux' }), /cannot read .*EACCES.*not changed/)
  } finally {
    fs.readFileSync = real
  }
  assert.equal(fs.readFileSync(file, 'utf8'), 'STORED_KEY=keep-me\n', 'the stored key survives')
  // A missing file is still created, an existing one is merged.
  const fresh = path.join(dir, 'new', '.env')
  assert.deepEqual(writeEnvSecrets(fresh, { A: '1' }, { platform: 'linux' }), ['A'])
  assert.deepEqual(writeEnvSecrets(file, { NEW_KEY: 'v' }, { platform: 'linux' }), ['NEW_KEY'])
  assert.equal(fs.readFileSync(file, 'utf8'), 'STORED_KEY=keep-me\nNEW_KEY=v\n')
})

test('V8: on Windows the .env ACL is reduced to the current user (icacls, no shell); the result is reported', () => {
  const calls = []
  const ok = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0 } } // whoami answers nothing useful here
  const icacls = () => calls.filter((c) => c.cmd === 'icacls')
  const env = { USERNAME: 'someone-else', USERDOMAIN: 'BOX' }
  const userInfo = () => ({ username: 'tester' })
  const canRead = () => true
  assert.equal(restrictToOwner('X:\\i\\.env', { platform: 'win32', env, run: ok, userInfo, canRead }), true)
  assert.deepEqual(icacls()[0].args, ['X:\\i\\.env', '/inheritance:r', '/grant:r', 'BOX\\tester:F'], 'the name of the process, not of the USERNAME variable')
  assert.equal(icacls()[0].opts.shell, undefined)
  assert.equal(restrictToOwner('f', { platform: 'linux', env, run: ok }), null, 'POSIX: mode 600 is enough')
  assert.equal(restrictToOwner('f', { platform: 'win32', env: { ...env, MCMATE_ENV_ACL: '0' }, run: ok }), null, 'switch')
  assert.equal(restrictToOwner('f', { platform: 'win32', env, run: () => ({ status: 5 }), userInfo, canRead }), false)
  assert.equal(restrictToOwner('f', { platform: 'win32', env, run: () => { throw new Error('no icacls') }, userInfo, canRead }), false)
  assert.equal(icacls().length, 1)
  const file = path.join(tmp(), '.env')
  writeEnvSecrets(file, { A: '1' }, { platform: 'win32', env, run: ok })
  assert.equal(envAclResult(file), true)
  assert.deepEqual(icacls()[1].args.slice(1, 3), ['/inheritance:r', '/grant:r'])
  writeEnvSecrets(file, { B: '2' }, { platform: 'win32', env, run: () => ({ status: 1 }) })
  assert.equal(envAclResult(file), false)
})

test('K8: the ACL account comes from the process (whoami SID, os.userInfo), each tried until icacls takes one; never from a bad USERNAME', () => {
  const sid = ['S', '1', '5', '21', '111', '222', '333', '1001'].join('-')
  const whoami = (stdout, status = 0) => (cmd, args) => (/whoami(\.exe)?$/i.test(cmd) ? { status, stdout } : { status: 0 })
  const base = { platform: 'win32', userInfo: () => ({ username: 'tester' }) }
  const env = { USERNAME: 'a"b', USERDOMAIN: 'BOX', SystemRoot: 'W:\\Windows' }
  // order: token SID, the name whoami printed, os.userInfo with the domain hint, alone, then the file's owner
  assert.deepEqual(ownerAccounts({ ...base, env, run: whoami(`"box\\tester","${sid}"\r\n`) }), [`*${sid}`, 'box\\tester', 'BOX\\tester', 'tester', '*S-1-3-4'])
  // whoami is asked by its full system path (a POSIX shell on Windows has another whoami first in PATH), without secrets
  const seen = []
  ownerAccounts({ ...base, env: { ...env, PROVIDER_API_KEY: 'x' }, run: (cmd, args, opts) => { seen.push({ cmd, args, opts }); return { status: 1 } } })
  assert.equal(seen[0].cmd, 'W:\\Windows\\System32\\whoami.exe')
  assert.deepEqual(seen[0].args, ['/user', '/fo', 'csv', '/nh'])
  assert.equal(seen[0].opts.env.PROVIDER_API_KEY, undefined)
  assert.equal(seen[0].opts.shell, undefined)
  // whoami missing, failing or printing something else: the other sources still work
  for (const run of [whoami('', 1), whoami('tester\n'), () => { throw new Error('ENOENT') }]) {
    assert.deepEqual(ownerAccounts({ ...base, env, run: (cmd, ...a) => (/whoami/i.test(cmd) ? run(cmd, ...a) : { status: 0 }) }), ['BOX\\tester', 'tester', '*S-1-3-4'])
  }
  assert.deepEqual(ownerAccounts({ ...base, env: {}, userInfo: () => { throw new Error('no user') }, run: whoami('', 1) }), ['*S-1-3-4'])
  // an account icacls cannot map (the failure seen on a real machine: status 1332) is skipped, the next one is tried
  const tried = []
  const picky = (cmd, args) => { if (/whoami/i.test(cmd)) return { status: 1 }; tried.push(args[3]); return { status: args[3] === 'tester:F' ? 0 : 1332 } }
  assert.equal(restrictToOwner('f', { ...base, env, run: picky, canRead: () => true }), true)
  assert.deepEqual(tried, ['BOX\\tester:F', 'tester:F'])
  // a grant that locks this process out is undone (/reset) and the next account is tried
  const steps = []
  let readable = false
  const lockout = (cmd, args) => { if (/whoami/i.test(cmd)) return { status: 1 }; steps.push(args.slice(1).join(' ')); if (args[3] === 'tester:F') readable = true; return { status: 0 } }
  assert.equal(restrictToOwner('f', { ...base, env, run: lockout, canRead: () => readable }), true)
  assert.deepEqual(steps, ['/inheritance:r /grant:r BOX\\tester:F', '/reset', '/inheritance:r /grant:r tester:F'])
  // rollback: MCMATE_ENV_ACL_ACCOUNT=env uses USERNAME / USERDOMAIN only (and fails on a name it cannot use)
  assert.deepEqual(ownerAccounts({ ...base, env: { USERNAME: 'old', USERDOMAIN: 'BOX', MCMATE_ENV_ACL_ACCOUNT: 'env' }, run: whoami(`"box\\tester","${sid}"`) }), ['BOX\\old'])
  assert.equal(restrictToOwner('f', { ...base, env: { ...env, MCMATE_ENV_ACL_ACCOUNT: 'env' }, run: () => ({ status: 0 }), canRead: () => true }), false, 'an unsafe account name is not passed on')
})

test('K8: real icacls on a temp file - the inherited entries are gone and this process still reads the file, also with a wrong USERNAME', (t) => {
  if (process.platform !== 'win32') return t.skip('icacls exists on Windows only; on POSIX the file mode 600 is the protection (tested above)')
  const dir = tmp('mcmate-g26-acl-')
  // The access list as SIDs (`icacls /save` writes SDDL), so localized account names do not matter.
  // When the folder hands nothing down (GitHub's Windows runners), a new file gets the creator's default list as
  // explicit entries: the account, SYSTEM and Administrators. Windows' own two may stay; no other account may.
  // the system's whoami by full path, like config-store.mjs (in Git Bash PATH finds a POSIX whoami first)
  const whoamiExe = path.win32.join(process.env.SystemRoot ?? process.env.windir ?? 'C:\Windows', 'System32', 'whoami.exe')
  const me = /S-1-5-[0-9-]+/.exec(spawnSync(whoamiExe, ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true }).stdout ?? '')?.[0]
  assert.ok(me, 'whoami /user gives this process its SID')
  const alias = { SY: 'S-1-5-18', BA: 'S-1-5-32-544' } // SDDL writes these two well-known SIDs short
  // and the built-in Administrator account (RID 500, the account GitHub's Windows runners use) as LA
  const windowsOwn = new Set(Object.values(alias))
  const acl = (file) => {
    const out = path.join(dir, `acl-${path.basename(file)}.txt`)
    const r = spawnSync('icacls', [file, '/save', out], { encoding: 'utf8', windowsHide: true })
    assert.equal(r.status, 0, 'icacls can save the access list')
    const dacl = fs.readFileSync(out, 'utf16le').replace(/^\uFEFF/, '').split(/\r?\n/).find((l) => /^D:/.test(l)) ?? ''
    fs.rmSync(out, { force: true })
    const aces = [...dacl.matchAll(/\(([^)]*)\)/g)].map((m) => m[1].split(';')).map((a) => { a[5] = a[5] === 'LA' && /-500$/.test(me) ? me : (alias[a[5]] ?? a[5]); return a })
    return {
      inherited: aces.some((a) => /ID/.test(a[1] ?? '')),
      mine: aces.some((a) => a[5] === me),
      others: aces.map((a) => a[5]).filter((sid) => sid !== me && !windowsOwn.has(sid)),
    }
  }
  const restricted = { inherited: false, mine: true, others: [] }
  const probe = path.join(dir, 'probe.txt')
  fs.writeFileSync(probe, 'x')
  const plain = acl(probe)
  // 1. the plain case
  const file = path.join(dir, '.env')
  writeEnvSecrets(file, { A: '1' })
  assert.equal(envAclResult(file), true, 'the ACL step worked with the real tool')
  assert.deepEqual(acl(file), restricted, 'this account (and at most Windows own SYSTEM / Administrators), nothing inherited from the folder')
  assert.equal(fs.readFileSync(file, 'utf8'), 'A=1\n', 'still readable by this process')
  writeEnvSecrets(file, { B: '2' })
  assert.equal(fs.readFileSync(file, 'utf8'), 'A=1\nB=2\n', 'and writable')
  // 2. the finding: USERNAME / USERDOMAIN that name no account (the step used to fail and leave the inherited ACL)
  const wrong = { ...process.env, USERNAME: ['no', 'such', 'user', process.pid].join('-'), USERDOMAIN: ['NO', 'SUCH', 'BOX'].join('-') }
  const second = path.join(dir, 'second.env')
  writeEnvSecrets(second, { A: '1' }, { env: wrong })
  assert.equal(envAclResult(second), true)
  assert.deepEqual(acl(second), restricted)
  assert.equal(fs.readFileSync(second, 'utf8'), 'A=1\n')
  // 3. rollback shows the old failure: the same variables, account taken from them
  const third = path.join(dir, 'third.env')
  writeEnvSecrets(third, { A: '1' }, { env: { ...wrong, MCMATE_ENV_ACL_ACCOUNT: 'env' } })
  assert.equal(envAclResult(third), false, 'reported, so setup can warn')
  assert.deepEqual(acl(third), plain, 'the list stays what the folder gives a new file (what the fix closes)')
  fs.rmSync(dir, { recursive: true, force: true })
})

test('class 5: `config set` refuses to write when the settings schema cannot be loaded; MCMATE_CONFIG_UNVALIDATED=1 allows it with a notice', async () => {
  const root = tmp()
  const cfg = path.join(root, 'config.json')
  fs.writeFileSync(cfg, JSON.stringify({ version: 1 }))
  const run = async (env) => {
    const out = []
    const code = await main(['--root', root, 'config', 'set', 'server.port', '25570'], { env: { MCMATE_LANG: 'en', ...env }, out: (s) => out.push(s), err: (s) => out.push(s), interactive: false, delegates: null, loadSchema: async () => null })
    return { code, text: out.join('\n') }
  }
  const refused = await run({})
  assert.equal(refused.code, 1)
  assert.match(refused.text, /schema could not be loaded/)
  assert.deepEqual(JSON.parse(fs.readFileSync(cfg, 'utf8')), { version: 1 }, 'nothing was written')
  const allowed = await run({ MCMATE_CONFIG_UNVALIDATED: '1' })
  assert.equal(allowed.code, 0, allowed.text)
  assert.match(allowed.text, /without validation/)
  assert.equal(JSON.parse(fs.readFileSync(cfg, 'utf8')).server.port, 25570)
})
